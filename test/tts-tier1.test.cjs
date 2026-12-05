'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ttsSettings = require('../src/tts-settings.cjs');
const profileApi = require('../src/pc/profile.cjs');
const { makeEngine } = require('../src/pc/engine-factory.cjs');
const { NativeSpeechEngine } = require('../src/service/native-engine.cjs');
const { LazySpeechEngine } = require('../src/pc/lazy-engine.cjs');
const { PcController } = require('../src/pc/controller.cjs');
const { spokenReply } = require('../src/pc/reply-text.cjs');

test('tts-settings resolves Piper voice names, falls back on legacy/unknown voices, clamps speed/silenceScale, and round-trips env', () => {
  assert.deepEqual(ttsSettings.resolve(), { voice: 'ljspeech', sid: 0, speed: 1.0, silenceScale: 0.2 });
  assert.deepEqual(ttsSettings.resolve({ voice: 'CORI', speed: 1.25, silenceScale: 0.15 }), {
    voice: 'cori',
    sid: 0,
    speed: 1.25,
    silenceScale: 0.15
  });
  assert.deepEqual(ttsSettings.resolve({ voice: 'en_GB-cori-high', speed: 9.0, silenceScale: 0.001 }), {
    voice: 'cori',
    sid: 0,
    speed: 2.0,
    silenceScale: 0.05
  });
  assert.deepEqual(ttsSettings.resolve({ voice: 'af_heart', speed: -1 }), {
    voice: 'ljspeech',
    sid: 0,
    speed: 0.5,
    silenceScale: 0.2
  });
  const env = ttsSettings.toEnv({ voice: 'cori', speed: 1.15, silenceScale: 0.25 });
  assert.deepEqual(ttsSettings.fromEnv(env), { voice: 'cori', sid: 0, speed: 1.15, silenceScale: 0.25 });
  assert.notEqual(
    ttsSettings.cacheKeyPrefix({ voice: 'ljspeech', speed: 1.0 }),
    ttsSettings.cacheKeyPrefix({ voice: 'cori', speed: 1.0 })
  );
  assert.notEqual(
    ttsSettings.cacheKeyPrefix({ voice: 'ljspeech', speed: 1.0 }),
    ttsSettings.cacheKeyPrefix({ voice: 'ljspeech', speed: 1.2 })
  );
});

test('profile settings and makeEngine honour tts voice/speed/silenceScale from settings.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-tts-cfg-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        speech: { ttsThreads: 4, speed: 1.1 },
        tts: { voice: 'cori', silenceScale: 0.3 }
      })
    );
    const s = profileApi.settings(dir);
    assert.deepEqual(s.tts, { voice: 'cori', sid: 0, speed: 1.1, silenceScale: 0.3 });
    const engine = makeEngine(process.cwd(), { profile: dir });
    assert.deepEqual(engine.tts, { voice: 'cori', sid: 0, speed: 1.1, silenceScale: 0.3 });
    engine.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('NativeSpeechEngine passes voice/speed/silenceScale to worker and isolates AudioCache by config', async t => {
  const engine = new NativeSpeechEngine({
    normalizer: { normalize: async x => x, close() {} },
    tts: { voice: 'ljspeech', speed: 1.2, silenceScale: 0.15 }
  });
  t.after(() => engine.close());
  const sent = [];
  engine.worker = async () => ({
    connected: true,
    send(msg) {
      sent.push(msg);
      if (msg.type === 'speak') {
        queueMicrotask(() => {
          engine.ttsJob.onChunk({ jobId: msg.jobId, samples: new Float32Array([0.1, 0.2]).buffer, sampleRate: 22050 });
          // Worker omits duplicate samples when streamed:true
          engine.ttsJob.resolve({ jobId: msg.jobId, streamed: true, sampleRate: 22050 });
        });
      }
    }
  });
  const first = await engine.synthesize('Hello world.');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].voice, 'ljspeech');
  assert.equal(sent[0].sid, 0);
  assert.equal(sent[0].speed, 1.2);
  assert.equal(sent[0].silenceScale, 0.15);
  assert.equal(first.length, 1);

  // Cache hit with same settings (replays streamed audio without duplicate IPC payload)
  const replay = await engine.synthesize('Hello world.');
  assert.equal(sent.length, 1, 'streamed audio without final samples is still cached');
  assert.deepEqual(replay[0], first[0]);

  // Different speed override misses cache and forwards new speed
  await engine.synthesize('Hello world.', { tts: { speed: 1.4 } });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].speed, 1.4);

  // Live setTts updates subsequent synthesis without worker restart and isolates cache
  engine.setTts({ voice: 'cori', speed: 1.5 });
  await engine.synthesize('Hello world.');
  assert.equal(sent.length, 3);
  assert.equal(sent[2].voice, 'cori');
  assert.equal(sent[2].speed, 1.5);
});

test('tray menu IDs map cleanly to Voice dialog and all 7 speed presets', () => {
  const { SPEED_ITEMS, actionForMenuId } = require('../src/pc/windows-tray-native.cjs');
  assert.equal(actionForMenuId(18), 'voice');
  assert.deepEqual(
    SPEED_ITEMS.map(s => s.speed),
    [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
  );
  assert.equal(actionForMenuId(SPEED_ITEMS[0].menuId), 'speed:0.5');
  assert.equal(actionForMenuId(SPEED_ITEMS[3].menuId), 'speed:1.25');
  assert.equal(actionForMenuId(SPEED_ITEMS[6].menuId), 'speed:2');
});

test('scripts/voice.cjs saves voice/speed cleanly and dialogs.ps1 parses without errors', () => {
  const voiceScript = require('../scripts/voice.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-voice-cli-'));
  try {
    const initial = voiceScript.getVoiceConfig(dir);
    assert.deepEqual(
      initial.voices.map(v => v.id),
      ['ljspeech', 'cori']
    );
    assert.deepEqual(initial.speeds, [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
    assert.equal(initial.tts.voice, 'ljspeech');
    const saved = voiceScript.saveVoiceConfig({ voice: 'cori', speed: 1.5 }, dir);
    assert.deepEqual(saved, { voice: 'cori', sid: 0, speed: 1.5, silenceScale: 0.2 });
    assert.deepEqual(profileApi.settings(dir).tts, saved);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (process.platform === 'win32') {
    const { execFileSync } = require('node:child_process');
    const ps = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    const scriptPath = path.resolve(__dirname, '../src/ui/dialogs.ps1');
    const out = execFileSync(
      ps,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(scriptPath)},[ref]$null,[ref]$e);if($e.Count){$e|ForEach-Object{$_.Message};exit 1}`
      ],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(out.trim(), '');
  }
});

test('NativeSpeechEngine does not re-split a unit that was within partLimit before normalization expanded it', async t => {
  const engine = new NativeSpeechEngine({
    normalizer: { normalize: async () => 'one thousand two hundred thirty four '.repeat(6).trim(), close() {} }
  });
  t.after(() => engine.close());
  const sent = [];
  engine.worker = async () => ({
    connected: true,
    send(msg) {
      sent.push(msg);
      queueMicrotask(() =>
        engine.ttsJob.resolve({ jobId: msg.jobId, samples: new Float32Array(20).buffer, sampleRate: 24000 })
      );
    }
  });
  // Input is 40 chars (<= partLimit 160), normalized is 215 chars (<= 400): stays one Kokoro call.
  await engine.synthesize('Values: 1234, 1234, 1234, 1234, 1234.', { partLimit: 160, maxChunkSamples: Infinity });
  assert.equal(sent.length, 1);
});

test('NativeSpeechEngine cancelSpeech immediately unblocks synthesis and sends cancel with jobId to worker', async t => {
  const engine = new NativeSpeechEngine({ normalizer: { normalize: async x => x, close() {} } });
  t.after(() => engine.close());
  const sent = [];
  const fakeChild = {
    connected: true,
    send(msg) {
      sent.push(msg);
    },
    kill() {}
  };
  engine.workers.tts = { child: fakeChild, ready: Promise.resolve(fakeChild) };

  let cancelled = false;
  const chunks = [];
  const p = engine.synthesize('First reply sentence.', { onChunk: c => chunks.push(c), isCancelled: () => cancelled });
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'speak');
  const jobId = sent[0].jobId;
  assert.ok(Number.isInteger(jobId) && jobId > 0);

  cancelled = true;
  engine.cancelSpeech();
  const res = await p;
  assert.deepEqual(res, []);
  assert.deepEqual(sent[1], { type: 'cancel', jobId });
  assert.equal(engine.ttsJob, null);
});

test('ASR and TTS warmup are decoupled: plain dictation loads only ASR, direct reply loads only TTS, talk-back prewarms TTS', async t => {
  const warmed = [];
  const makePartialEngine = () => ({
    supportsPartialWarmup: true,
    async warmup(target) {
      warmed.push(target);
    },
    async start(id, emit) {
      this.emit = emit;
    },
    audio() {},
    end() {
      this.emit({ type: 'final', text: 'hello agent' });
      this.emit({ type: 'capture-done' });
    },
    cancel() {},
    cancelSpeech() {},
    close() {},
    async synthesize(text, { onChunk } = {}) {
      onChunk?.(Buffer.from('wav'));
      return [];
    }
  });

  // 1. Plain dictation via LazySpeechEngine -> only 'asr' warms
  const lazyAsr = new LazySpeechEngine(makePartialEngine, { idleMs: 60000 });
  t.after(() => lazyAsr.close());
  const ev = [];
  await lazyAsr.start('c1', e => ev.push(e));
  lazyAsr.end('c1');
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(warmed, ['asr'], 'plain dictation must not load TTS');

  // 2. Direct synthesis via LazySpeechEngine -> only 'tts' warms
  warmed.length = 0;
  const lazyTts = new LazySpeechEngine(makePartialEngine, { idleMs: 60000 });
  t.after(() => lazyTts.close());
  await lazyTts.synthesize('Direct reply.');
  assert.deepEqual(warmed, ['tts'], 'direct reply must not load ASR');

  // 3. Talk-back dictation via PcController -> prewarms TTS once dictation finishes
  warmed.length = 0;
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    request: async () => {},
    close() {},
    api: { setClipboard() {} },
    insert: async () => ({ status: 'inserted', clipboardRestored: true })
  });
  const audio = new EventEmitter();
  Object.assign(audio, {
    probe: async () => {},
    cue: async () => {},
    tick: async () => {},
    errorCue: async () => {},
    start() {},
    stop() {},
    stopPlayback() {},
    playWav: async () => {},
    close: async () => {}
  });
  const lazyCtrl = new LazySpeechEngine(makePartialEngine, { idleMs: 60000 });
  const c = new PcController({
    engine: lazyCtrl,
    audio,
    input,
    lazy: true,
    notify: { failure() {}, badge() {}, close: async () => {} },
    saveDraft() {},
    clearDraft() {}
  });
  t.after(() => c.close());
  await c.ready();

  // Plain dictation: only 'asr'
  await c.startCapture({ talkback: false });
  await c.endCapture();
  c.endedAt = 0;
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(warmed, ['asr'], 'plain dictation in controller does not prewarm TTS');

  // Talk-back dictation: prewarms 'tts' right after draft is recorded
  await c.startCapture({ talkback: true });
  await c.endCapture();
  c.endedAt = 0;
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(warmed, ['asr', 'tts'], 'talk-back dictation prewarms TTS while waiting for agent reply');
});

test('spokenReply handles colon lead-in and list-first coding-agent replies cleanly', () => {
  const leadList = spokenReply(
    'I made four changes:\n- Fixed the parser.\n- Updated the config.\n- Added tests.\n- Cleaned docs.',
    { sentences: 3, chars: 400 }
  );
  assert.deepEqual(leadList, {
    ok: true,
    text: 'I made four changes: Fixed the parser. Updated the config. Added tests. Full reply on screen.',
    opening: true
  });

  const shortLeadList = spokenReply('Done:\n- **Fixed** the bug\n- **Added** tests', { sentences: 3, chars: 400 });
  assert.deepEqual(shortLeadList, {
    ok: true,
    text: 'Done: Fixed the bug. Added tests.',
    opening: true
  });

  const listFirst = spokenReply('## Changes\n\n1. First item\n2. Second item\n3. Third item\n4. Fourth item', {
    sentences: 2,
    chars: 400
  });
  assert.deepEqual(listFirst, {
    ok: true,
    text: 'First item. Second item. Full reply on screen.',
    opening: true
  });
});

test(
  'real Piper speech-worker honours ljspeech/cori voices, speed settings, and AudioCache without duplicate samples',
  {
    skip:
      !fs.existsSync(
        path.resolve(__dirname, '../assets/models/vits-piper-en_US-ljspeech-high/en_US-ljspeech-high.onnx')
      ) || !fs.existsSync(path.resolve(__dirname, '../assets/models/vits-piper-en_GB-cori-high/en_GB-cori-high.onnx'))
  },
  async t => {
    const engine = new NativeSpeechEngine({
      ttsThreads: 4,
      tts: { voice: 'ljspeech', speed: 1.1, silenceScale: 0.2 }
    });
    t.after(() => engine.close());
    await engine.warmup('tts');
    assert.equal(engine.workers['asr-manual'], undefined, 'warmup("tts") must not spawn ASR worker');
    assert.ok(engine.workers.tts, 'warmup("tts") spawns TTS worker');
    const ljChunks = [];
    await engine.synthesize('Done.', { onChunk: w => ljChunks.push(w), partLimit: 160, maxChunkSamples: Infinity });
    assert.ok(ljChunks.length >= 1, 'ljspeech produced streamed WAV audio');
    assert.equal(ljChunks[0].toString('ascii', 0, 4), 'RIFF');
    assert.equal(ljChunks[0].readUInt32LE(24), 22050, 'Piper outputs native 22,050 Hz WAV');
    assert.ok(ljChunks[0].length > 44);
    // Second call hits AudioCache with zero extra synthesis
    const t0 = performance.now();
    const cached = [];
    await engine.synthesize('Done.', { onChunk: w => cached.push(w), partLimit: 160, maxChunkSamples: Infinity });
    assert.equal(cached.length, 1);
    assert.ok(performance.now() - t0 < 50, 'cached replay returns immediately');
    // Live switch to UK Cori voice (sharing espeak-ng-data from ljspeech)
    engine.setTts({ voice: 'cori', speed: 1.0 });
    const coriChunks = [];
    await engine.synthesize('Done.', { onChunk: w => coriChunks.push(w), partLimit: 160, maxChunkSamples: Infinity });
    assert.ok(coriChunks.length >= 1, 'cori produced streamed WAV audio');
    assert.equal(coriChunks[0].readUInt32LE(24), 22050);
    assert.notEqual(Buffer.compare(ljChunks[0], coriChunks[0]), 0, 'cori produces distinct audio from ljspeech');
  }
);
