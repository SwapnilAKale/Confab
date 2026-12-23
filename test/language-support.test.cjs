'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const languageSettings = require('../src/language-settings.cjs');
const ttsSettings = require('../src/tts-settings.cjs');
const parakeet = require('../src/parakeet.cjs');
const recognitionEngine = require('../src/recognition-engine.cjs');
const turnSettings = require('../src/turn-settings.cjs');
const recognitionPadding = require('../src/recognition-padding.cjs');
const asrVocabulary = require('../src/asr-vocabulary.cjs');
const spokenNormalizer = require('../src/pc/spoken-normalizer.cjs');
const replyText = require('../src/pc/reply-text.cjs');
const models = require('../src/setup/models.cjs');
const profileApi = require('../src/pc/profile.cjs');
const { makeEngine } = require('../src/pc/engine-factory.cjs');
const languageScript = require('../scripts/language.cjs');
const voiceScript = require('../scripts/voice.cjs');
const resident = require('../src/pc/resident.cjs');

const sha = b => crypto.createHash('sha256').update(b).digest('hex');

test('language-settings resolves English and Portuguese, shares Parakeet v3 pack, and syncs default voices', () => {
  assert.equal(languageSettings.resolve(), 'en');
  assert.equal(languageSettings.resolve('pt-BR'), 'pt');
  assert.equal(languageSettings.resolve('pt_PT'), 'pt');
  assert.equal(languageSettings.resolve('Português'), 'pt');
  assert.equal(languageSettings.resolve('unknown'), 'en');

  assert.equal(languageSettings.asrVariant('en'), 'tdt-v2');
  assert.equal(languageSettings.asrVariant('pt'), 'tdt-v3');
  assert.equal(languageSettings.spec('pt').sttPack, 'parakeet-tdt-v3');
  assert.equal(
    languageSettings.STT_PACKS['parakeet-tdt-v3'].path,
    'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8'
  );

  assert.equal(languageSettings.preferredVoiceForLanguage('pt', 'ljspeech'), 'faber');
  assert.equal(languageSettings.preferredVoiceForLanguage('pt', 'tugao'), 'tugao');
  assert.equal(languageSettings.preferredVoiceForLanguage('en', 'faber'), 'ljspeech');
  assert.equal(languageSettings.preferredVoiceForLanguage('en', 'cori'), 'cori');

  const env = languageSettings.toEnv('pt');
  assert.equal(languageSettings.fromEnv(env), 'pt');
});

test('tts-settings resolves pt_BR faber and pt_PT tugao voices and separates voices by language', () => {
  assert.equal(ttsSettings.resolve({ voice: 'faber' }).voice, 'faber');
  assert.equal(ttsSettings.resolve({ voice: 'pt_BR-faber-medium' }).voice, 'faber');
  assert.equal(ttsSettings.resolve({ voice: 'tugão' }).voice, 'tugao');
  assert.equal(ttsSettings.resolve({ voice: 'pt_PT-tugao-medium' }).voice, 'tugao');
  assert.equal(ttsSettings.voiceSpec('faber').language, 'pt');
  assert.equal(ttsSettings.voiceSpec('tugao').language, 'pt');
  assert.deepEqual(
    ttsSettings.voicesForLanguage('en').map(v => v.id),
    ['ljspeech', 'cori']
  );
  assert.deepEqual(
    ttsSettings.voicesForLanguage('pt').map(v => v.id),
    ['faber', 'tugao']
  );
  assert.notEqual(
    ttsSettings.cacheKeyPrefix({ voice: 'faber', speed: 1.0 }),
    ttsSettings.cacheKeyPrefix({ voice: 'tugao', speed: 1.0 })
  );
});

test('Parakeet v3 variant is registered for STT, overlap, padding, Unicode loop stripping and replacements', () => {
  assert.equal(parakeet.variants['tdt-v3'].directory, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8');
  assert.equal(parakeet.variants['tdt-v3'].kind, 'transducer');
  assert.equal(recognitionEngine.infoFor('tdt-v3').id, 'tdt-v3');
  assert.equal(recognitionEngine.infoFor('tdt-v3').language, 'multi');
  assert.equal(
    turnSettings.resolveOverlap({ VOICE_CONTEXT_OVERLAP: '1', VOICE_MANUAL_ROUTING: '1', CONFAB_ASR: 'tdt-v3' }),
    3
  );
  assert.equal(recognitionPadding.policy({ VOICE_MANUAL_ROUTING: '1', CONFAB_ASR: 'tdt-v3' }).enabled, true);

  // Unicode accented Portuguese words in stripHallucinationLoops are kept intact when spoken normally
  // and stripped when zero-duration low-confidence hallucinated.
  const normalPt = {
    text: 'configuração ok',
    tokens: [' config', 'uração', ' ok'],
    timestamps: [0.1, 0.25, 0.5],
    durations: [0.15, 0.25, 0.2],
    ys_log_probs: [-0.1, -0.1, -0.1]
  };
  assert.equal(parakeet.stripHallucinationLoops(normalPt).text, 'configuração ok');

  const halluPt = {
    text: 'ação ação',
    tokens: [' a', 'ç', 'ão', ' a', 'ç', 'ão'],
    timestamps: [0.1, 0.1, 0.12, 0.2, 0.2, 0.22],
    durations: [0, 0, 0.04, 0, 0, 0.04],
    ys_log_probs: [-1.2, -1.2, -1.2, -1.2, -1.2, -1.2]
  };
  assert.equal(parakeet.stripHallucinationLoops(halluPt).text, '');

  // Accented Portuguese user replacements work cleanly.
  const replaced = asrVocabulary.applyReplacements('Vou testar a configuracao em sao paulo com Claude Code.', {
    replacements: { 'sao paulo': 'São Paulo', configuracao: 'configuração' }
  });
  assert.equal(replaced, 'Vou testar a configuração em São Paulo com Claude Code.');
});

test('Portuguese read-aloud normalizer and reply-text never leak English words for numbers, dates, slashes or code', () => {
  // spoken-normalizer must leave Portuguese numbers, dates, currency, percentages and words untouched for eSpeak-ng
  const ptText = 'Em 10/04/2026 o custo foi R$ 50,00 (25%) com 3,14 km e 1.200 linhas de configuração.';
  const normPt = spokenNormalizer.normalize(ptText, { language: 'pt', devText: true });
  assert.equal(normPt, ptText);
  assert.doesNotMatch(normPt, /\b(percent|dollars|point|thousand|April|the tenth|and)\b/i);

  // Portuguese code operators & filenames use Portuguese, not English
  const normCodePt = spokenNormalizer.normalize('Atualizei resident.cjs com a === b && c != d ≈ 10', {
    language: 'pt',
    devText: true
  });
  assert.match(normCodePt, /resident ponto c j s/);
  assert.match(normCodePt, /igual a/);
  assert.match(normCodePt, /diferente de/);
  assert.match(normCodePt, /aproximadamente 10/);
  assert.doesNotMatch(normCodePt, /\b(dot|equals|strictly|approximately|and)\b/i);

  // reply-text must not inject English "times", "to", "milliseconds", "seconds", "per", "or", "without", "and or", "not applicable"
  const speakPt = replyText.speakable(
    'Use 3 × 10 repetições, 50 ms, 2 s, 10–20 dias, sim/não, e/ou n/a, 100 km/h, entrada -> saída.',
    { language: 'pt' }
  );
  assert.match(speakPt, /3 vezes 10/);
  assert.match(speakPt, /50 milissegundos/);
  assert.match(speakPt, /2 segundos/);
  assert.match(speakPt, /10 a 20 dias/);
  assert.match(speakPt, /sim ou não/);
  assert.match(speakPt, /e ou não aplicável/);
  assert.match(speakPt, /100 km por hora/);
  assert.match(speakPt, /entrada para saída/);
  assert.doesNotMatch(speakPt, /\b(times|milliseconds|seconds|per|or|without|not applicable|to)\b/i);

  // Code blocks, links, paths, and truncation notices are Portuguese in pt mode
  const replyPt = replyText.spokenReply(
    'Veja https://example.com e o arquivo `src/app.cjs`.\n\n```js\nfunction oi() { return 1; }\n```',
    { sentences: 1, chars: 120, language: 'pt' }
  );
  assert.equal(replyPt.ok, true);
  assert.match(replyPt.text, /um link/);
  assert.match(replyPt.text, /app ponto cjs/);
  assert.match(replyPt.text, /Resposta completa na tela\./);
  assert.doesNotMatch(replyPt.text, /\b(a link|dot|Full reply on screen|Code on screen)\b/);

  // Code-only reply in Portuguese
  const codeOnlyPt = replyText.prepareReply('const x = 1;', { language: 'pt' });
  assert.equal(codeOnlyPt.text, 'A resposta está na tela.');

  // Generic future non-English language (e.g. 'es') must also not inject English rewrites
  const speakEs = replyText.speakable('Use 3 × 10, w/o, and/or, n/a, 10 km/h, 50 ms.', { language: 'es' });
  assert.equal(speakEs, 'Use 3 × 10, w/o, and/or, n/a, 10 km/h, 50 ms.');
  const normEs = spokenNormalizer.normalize('Total 42% en 10/04/2026', { language: 'es', devText: true });
  assert.equal(normEs, 'Total 42% en 10/04/2026');
});

test('models.ensure keeps default setup lean and downloads optional language packs on demand (reusing shared STT)', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-lang-models-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = {
    '/v2.onnx': Buffer.from('v2-bytes'),
    '/v3.onnx': Buffer.from('v3-shared-multilingual-bytes'),
    '/en.onnx': Buffer.from('en-tts'),
    '/cori.onnx': Buffer.from('cori-tts'),
    '/faber.onnx': Buffer.from('pt-br-faber'),
    '/tugao.onnx': Buffer.from('pt-pt-tugao')
  };
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    const body = files[req.url];
    if (!body) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const base = 'http://127.0.0.1:' + srv.address().port;
  const entry = (p, urlPath) => ({ path: p, size: files[urlPath].length, sha256: sha(files[urlPath]) });

  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'assets', 'live-models.json'),
    JSON.stringify({
      pieces: [
        {
          name: 'Parakeet v2',
          path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
          totalBytes: files['/v2.onnx'].length,
          download: { extra: { 'encoder.int8.onnx': base + '/v2.onnx' } },
          files: [entry('encoder.int8.onnx', '/v2.onnx')]
        },
        {
          name: 'Piper en_US',
          path: 'assets/models/vits-piper-en_US-ljspeech-high',
          totalBytes: files['/en.onnx'].length,
          download: { extra: { 'en_US-ljspeech-high.onnx': base + '/en.onnx' } },
          files: [entry('en_US-ljspeech-high.onnx', '/en.onnx')]
        },
        {
          name: 'Piper en_GB',
          path: 'assets/models/vits-piper-en_GB-cori-high',
          totalBytes: files['/cori.onnx'].length,
          download: { extra: { 'en_GB-cori-high.onnx': base + '/cori.onnx' } },
          files: [entry('en_GB-cori-high.onnx', '/cori.onnx')]
        },
        {
          name: 'Parakeet v3',
          path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
          optional: true,
          pack: 'parakeet-tdt-v3',
          totalBytes: files['/v3.onnx'].length,
          download: { extra: { 'encoder.int8.onnx': base + '/v3.onnx' } },
          files: [entry('encoder.int8.onnx', '/v3.onnx')]
        },
        {
          name: 'Piper pt_BR faber',
          path: 'assets/models/vits-piper-pt_BR-faber-medium',
          optional: true,
          pack: 'pt-tts',
          totalBytes: files['/faber.onnx'].length,
          download: { extra: { 'pt_BR-faber-medium.onnx': base + '/faber.onnx' } },
          files: [entry('pt_BR-faber-medium.onnx', '/faber.onnx')]
        },
        {
          name: 'Piper pt_PT tugao',
          path: 'assets/models/vits-piper-pt_PT-tugao-medium',
          optional: true,
          pack: 'pt-tts',
          totalBytes: files['/tugao.onnx'].length,
          download: { extra: { 'pt_PT-tugao-medium.onnx': base + '/tugao.onnx' } },
          files: [entry('pt_PT-tugao-medium.onnx', '/tugao.onnx')]
        }
      ]
    })
  );

  // Default ensure downloads ONLY required (English) pieces.
  const downloads = path.join(root, 'downloads');
  await models.ensure(root, { downloads });
  assert.deepEqual(seen.sort(), ['/cori.onnx', '/en.onnx', '/v2.onnx']);
  assert.equal(models.checkLanguage(root, 'en').installed, true);
  assert.equal(models.checkLanguage(root, 'pt').installed, false);

  // Saving Portuguese fails cleanly before download.
  const profile = path.join(root, 'profile');
  const blocked = languageScript.saveLanguageConfig(root, 'pt', { profile });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.missingModels, true);

  // On-demand download of Portuguese fetches Parakeet v3 + Faber + Tugao.
  seen.length = 0;
  await models.ensureLanguage(root, 'pt', { downloads });
  assert.deepEqual(seen.sort(), ['/faber.onnx', '/tugao.onnx', '/v3.onnx']);
  assert.equal(models.checkLanguage(root, 'pt').installed, true);

  // Second call downloads nothing (shared Parakeet v3 + voices already verified).
  seen.length = 0;
  await models.ensureLanguage(root, 'pt', { downloads });
  assert.deepEqual(seen, []);

  // Switching to Portuguese now succeeds, syncs voice to faber, and voiceScript returns pt voices + sample.
  const saved = languageScript.saveLanguageConfig(root, 'pt', { profile });
  assert.equal(saved.ok, true);
  assert.equal(saved.language, 'pt');
  assert.equal(saved.tts.voice, 'faber');
  const voiceCfg = voiceScript.getVoiceConfig(profile);
  assert.equal(voiceCfg.language, 'pt');
  assert.deepEqual(
    voiceCfg.voices.map(v => v.id),
    ['faber', 'tugao']
  );
  assert.match(voiceCfg.sampleText, /Olá/);

  // makeEngine picks up tdt-v3 and pt normalizer from profile settings.
  const engine = makeEngine(root, { profile });
  t.after(() => engine.close());
  assert.equal(engine.language, 'pt');
  assert.equal(engine.asrVariant, 'tdt-v3');
  assert.equal(engine.tts.voice, 'faber');
  assert.equal(engine.normalizer.language, 'pt');
});

test('resident handles tray language switching, missing-model dialog fallback, and /language-settings HTTP route', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-res-lang-'));
  const profile = path.join(root, 'profile');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const v2 = Buffer.from('v2'),
    v3 = Buffer.from('v3'),
    en = Buffer.from('en'),
    cori = Buffer.from('cori'),
    faber = Buffer.from('faber'),
    tugao = Buffer.from('tugao');
  const writeModel = (relDir, file, buf) => {
    const p = path.join(root, relDir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buf);
  };
  writeModel('assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', 'encoder.int8.onnx', v2);
  writeModel('assets/models/vits-piper-en_US-ljspeech-high', 'en_US-ljspeech-high.onnx', en);
  writeModel('assets/models/vits-piper-en_GB-cori-high', 'en_GB-cori-high.onnx', cori);
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'assets', 'live-models.json'),
    JSON.stringify({
      pieces: [
        {
          name: 'v2',
          path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
          totalBytes: v2.length,
          files: [{ path: 'encoder.int8.onnx', size: v2.length, sha256: sha(v2) }]
        },
        {
          name: 'en',
          path: 'assets/models/vits-piper-en_US-ljspeech-high',
          totalBytes: en.length,
          files: [{ path: 'en_US-ljspeech-high.onnx', size: en.length, sha256: sha(en) }]
        },
        {
          name: 'cori',
          path: 'assets/models/vits-piper-en_GB-cori-high',
          totalBytes: cori.length,
          files: [{ path: 'en_GB-cori-high.onnx', size: cori.length, sha256: sha(cori) }]
        },
        {
          name: 'v3',
          path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
          optional: true,
          pack: 'parakeet-tdt-v3',
          totalBytes: v3.length,
          files: [{ path: 'encoder.int8.onnx', size: v3.length, sha256: sha(v3) }]
        },
        {
          name: 'faber',
          path: 'assets/models/vits-piper-pt_BR-faber-medium',
          optional: true,
          pack: 'pt-tts',
          totalBytes: faber.length,
          files: [{ path: 'pt_BR-faber-medium.onnx', size: faber.length, sha256: sha(faber) }]
        },
        {
          name: 'tugao',
          path: 'assets/models/vits-piper-pt_PT-tugao-medium',
          optional: true,
          pack: 'pt-tts',
          totalBytes: tugao.length,
          files: [{ path: 'pt_PT-tugao-medium.onnx', size: tugao.length, sha256: sha(tugao) }]
        }
      ]
    })
  );

  const tray = Object.assign(new EventEmitter(), {
    ready: Promise.resolve(),
    updates: [],
    infos: [],
    update(s) {
      this.updates.push(s);
    },
    info(m) {
      this.infos.push(m);
    },
    badge() {},
    failure() {},
    async close() {}
  });
  const input = Object.assign(new EventEmitter(), {
    hotkeys: { capture: { label: 'Ctrl+Shift+8' } },
    missing: [],
    ready: Promise.resolve({}),
    request: async () => {},
    setPaused: () => true,
    close() {}
  });
  const audio = Object.assign(new EventEmitter(), {
    start: async () => {},
    stop: async () => {},
    playWav: async () => {},
    stopPlayback() {},
    close: async () => {}
  });
  const dialogsOpened = [];
  let reloads = 0;
  const fakeEngine = {
    supportsPartialWarmup: true,
    warmup: async () => {},
    synthesize: async () => [],
    setTts() {},
    close() {}
  };

  const svc = await resident.run(root, {
    profile,
    createTray: () => tray,
    createInput: () => input,
    createAudio: () => audio,
    engineFactory: () => fakeEngine,
    dialog: (r, mode) => dialogsOpened.push(mode),
    updateCheck: false
  });
  t.after(() => svc.close());
  const origReload = svc.engine.reload.bind(svc.engine);
  svc.engine.reload = () => {
    reloads++;
    return origReload();
  };

  // Initially English is active and Portuguese is not installed.
  assert.equal(svc.state().language, 'en');
  assert.equal(svc.state().languagesInstalled.en, true);
  assert.equal(svc.state().languagesInstalled.pt, false);

  // Clicking Portuguese in tray when models are missing opens the Language download dialog instead of switching.
  await svc.control('language:pt');
  assert.deepEqual(dialogsOpened, ['language']);
  assert.equal(svc.state().language, 'en');

  // Install Portuguese models on disk, then switch via tray action.
  writeModel('assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8', 'encoder.int8.onnx', v3);
  writeModel('assets/models/vits-piper-pt_BR-faber-medium', 'pt_BR-faber-medium.onnx', faber);
  writeModel('assets/models/vits-piper-pt_PT-tugao-medium', 'pt_PT-tugao-medium.onnx', tugao);

  await svc.control('language:pt');
  assert.equal(svc.state().language, 'pt');
  assert.equal(svc.state().tts.voice, 'faber');
  assert.equal(svc.controller.spoken.language, 'pt');
  assert.equal(reloads, 1);
  assert.equal(profileApi.settings(profile).language, 'pt');
  assert.equal(profileApi.settings(profile).tts.voice, 'faber');

  // Switch back to English via /language-settings HTTP route.
  const res = await voiceScript.postResident('/language-settings', { language: 'en' }, profile);
  assert.equal(res.ok, true);
  assert.equal(res.language, 'en');
  assert.equal(res.tts.voice, 'ljspeech');
  assert.equal(svc.state().language, 'en');
  assert.equal(svc.controller.spoken.language, 'en');
  assert.equal(reloads, 2);

  // Switch back to Portuguese, verify busy-refusal, then remove Portuguese completely while active.
  await svc.control('language:pt');
  assert.equal(svc.state().language, 'pt');

  // Cannot remove default English language.
  const rmEn = await languageScript.removeLanguagePack(root, 'en', { profile });
  assert.equal(rmEn.ok, false);

  // While busy, removeLanguagePack refuses without deleting files.
  svc.controller.pendingReplies = 1;
  const rmBusy = await languageScript.removeLanguagePack(root, 'pt', { profile });
  svc.controller.pendingReplies = 0;
  assert.equal(rmBusy.ok, false);
  assert.equal(rmBusy.busy, true);
  assert.equal(fs.existsSync(path.join(root, 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8')), true);

  // When idle, removing active Portuguese switches back to English, unloads engine, deletes all 3 pt folders, and refreshes tray state.
  const rmPt = await languageScript.removeLanguagePack(root, 'pt', { profile });
  assert.equal(rmPt.ok, true);
  assert.equal(rmPt.switchedTo, 'en');
  assert.equal(rmPt.tts.voice, 'ljspeech');
  assert.equal(rmPt.freedBytes, v3.length + faber.length + tugao.length);
  assert.deepEqual(rmPt.removed.sort(), [
    'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    'assets/models/vits-piper-pt_BR-faber-medium',
    'assets/models/vits-piper-pt_PT-tugao-medium'
  ]);
  assert.equal(fs.existsSync(path.join(root, 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8')), false);
  assert.equal(fs.existsSync(path.join(root, 'assets/models/vits-piper-pt_BR-faber-medium')), false);
  assert.equal(fs.existsSync(path.join(root, 'assets/models/vits-piper-pt_PT-tugao-medium')), false);
  assert.equal(
    fs.existsSync(path.join(root, 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8')),
    true,
    'English v2 kept'
  );
  assert.equal(svc.state().language, 'en');
  assert.equal(svc.state().languagesInstalled.pt, false);
  assert.equal(profileApi.settings(profile).language, 'en');
  assert.equal(profileApi.settings(profile).tts.voice, 'ljspeech');
});

test('tray menu IDs map cleanly to Language submenu items and Manage languages dialog', () => {
  const { LANGUAGE_ITEMS, actionForMenuId, shouldKeepMenuOpen } = require('../src/pc/windows-tray-native.cjs');
  assert.equal(actionForMenuId(28), 'language');
  assert.equal(shouldKeepMenuOpen('language'), false);
  assert.deepEqual(
    LANGUAGE_ITEMS.map(l => l.id),
    ['en', 'pt']
  );
  assert.equal(actionForMenuId(LANGUAGE_ITEMS[0].menuId), 'language:en');
  assert.equal(actionForMenuId(LANGUAGE_ITEMS[1].menuId), 'language:pt');
  assert.equal(shouldKeepMenuOpen('language:en'), false);
  assert.equal(shouldKeepMenuOpen('language:pt'), false);
  const psText = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'dialogs.ps1'), 'utf8');
  assert.match(psText, /\[System\.Windows\.Forms\.MessageBoxButtons\]::YesNo/);
  assert.match(psText, /\[System\.Windows\.Forms\.MessageBoxDefaultButton\]::Button2/);
});
