'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const vocab = require('../src/asr-vocabulary.cjs');
const { createParakeet } = require('../src/parakeet.cjs');
const { readWave } = require('../src/wav.cjs');
const { contextualResult } = require('../src/overlap-text.cjs');
const profileApi = require('../src/pc/profile.cjs');
const { makeEngine } = require('../src/pc/engine-factory.cjs');

const MODEL_ROOT = path.resolve(__dirname, '../assets/models');
const TOKENS_FILE = path.join(MODEL_ROOT, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', 'tokens.txt');
const HAS_PARAKEET = fs.existsSync(TOKENS_FILE);

test('vocabulary settings resolve defaults, clamp boost, sanitize delimiters and round-trip through env', () => {
  const def = vocab.resolve();
  assert.equal(def.enabled, true);
  assert.equal(def.builtins, true);
  assert.equal(def.boost, vocab.DEFAULT_BOOST);
  assert.deepEqual(def.terms, []);
  assert.deepEqual(def.replacements, {});

  const custom = vocab.resolve({
    enabled: true,
    builtins: false,
    boost: 99,
    terms: ['MyApp', 'myapp', 'Bad:Term/Here\n', '   ', 123],
    replacements: { 'my app': 'MyApp', '': 'skip', bad: 42 }
  });
  assert.equal(custom.builtins, false);
  assert.equal(custom.boost, vocab.BOOST_RANGE[1]);
  assert.deepEqual(custom.terms, ['MyApp', 'Bad Term Here']);
  assert.deepEqual(custom.replacements, { 'my app': 'MyApp' });
  assert.deepEqual(vocab.fromEnv(vocab.toEnv(custom)), custom);

  // User casing overrides built-in term with same lowercase spelling.
  const merged = vocab.effectiveTerms({ terms: ['confab'] });
  assert.equal(merged[0], 'confab');
  assert.equal(merged.filter(t => t.toLowerCase() === 'confab').length, 1);
  assert.deepEqual(vocab.effectiveTerms({ enabled: false, terms: ['Claude'] }), []);

  // Everyday English words are not boosted, so ordinary speech is not capitalized into product names.
  const everyday = ['pandas', 'playwright', 'copilot', 'tailwind', 'parakeet', 'cursor', 'prettier', 'gemini', 'drizzle', 'mistral', 'windsurf', 'perplexity'];
  const builtin = new Set(vocab.DEFAULT_TERMS.map(t => t.toLowerCase()));
  assert.deepEqual(everyday.filter(w => builtin.has(w)), []);
});

test('profile settings pass vocabulary through engine-factory to NativeSpeechEngine', () => {
  const dir = fs.mkdtempSync(path.resolve('test-output/vocab-settings-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      vocabulary: { terms: ['KubeVirt'], replacements: { 'cube vert': 'KubeVirt' }, boost: 6 }
    }));
    const settings = profileApi.settings(dir);
    assert.deepEqual(settings.vocabulary.terms, ['KubeVirt']);
    assert.deepEqual(settings.vocabulary.replacements, { 'cube vert': 'KubeVirt' });
    assert.equal(settings.vocabulary.boost, 6);

    const engine = makeEngine(path.resolve('.'), { profile: dir });
    try {
      assert.deepEqual(engine.vocabulary.terms, ['KubeVirt']);
      assert.equal(engine.capabilities.keyterms.supported, true);
      assert.ok(engine.capabilities.keyterms.count > vocab.DEFAULT_TERMS.length);
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('post-recognition replacements fix unambiguous coding/agentic mishearings without touching normal English', () => {
  assert.equal(vocab.applyReplacements('Open clawed code and check the agentic floor.'), 'Open Claude Code and check the agentic workflow.');
  assert.equal(vocab.applyReplacements('Words like claud code and agentic work flow.'), 'Words like Claude Code and agentic workflow.');
  assert.equal(vocab.applyReplacements('Use clawed desktop or clawed opus for this.'), 'Use Claude desktop or Claude opus for this.');
  assert.equal(vocab.applyReplacements('Add it to con fab and deploy on superbase.'), 'Add it to Confab and deploy on Supabase.');
  assert.equal(vocab.applyReplacements('Use lang graph and type script in the code base.'), 'Use LangGraph and TypeScript in the codebase.');
  assert.equal(vocab.applyReplacements('Sub agent updated the docker file, git ignore, and ts config.'), 'Subagent updated the Dockerfile, gitignore, and tsconfig.');
  assert.equal(vocab.applyReplacements('Use shadkin, low-ra, and jubiter with asinka weight and ask key to fix the raise condition.'), 'Use shadcn, LoRA, and Jupyter with async await and ASCII to fix the race condition.');
  assert.equal(vocab.DEFAULT_TERMS.includes('SciPy'), false, 'SciPy stays off the default list');
  for (const term of ['shadcn', 'LoRA', 'Jupyter', 'Qwen', 'async await', 'race condition', 'ASCII']) {
    assert.ok(vocab.DEFAULT_TERMS.includes(term), term + ' is in DEFAULT_TERMS');
  }

  // Normal English sentences must remain completely untouched.
  const normal = [
    'The cat clawed the sofa yesterday.',
    'Sweep the floor before lunch.',
    'There is a merge conflict in the config file.',
    'I caught a cold and stayed home.',
    'Open the settings file and change the port to eight thousand.',
    'We need a fast API response from the server.',
    'They want an open AI ecosystem, not a closed one.',
    'The army built a super base in the desert.'
  ];
  for (const s of normal) {
    assert.equal(vocab.applyReplacements(s), s);
  }

  // Respects user replacements and disable switches.
  assert.equal(
    vocab.applyReplacements('Check cube vert status.', { replacements: { 'cube vert': 'KubeVirt' } }),
    'Check KubeVirt status.'
  );
  assert.equal(
    vocab.applyReplacements('Open clawed code.', { enabled: false }),
    'Open clawed code.'
  );
  assert.equal(
    vocab.applyReplacements('Open clawed code in cube vert.', { builtins: false, replacements: { 'cube vert': 'KubeVirt' } }),
    'Open clawed code in KubeVirt.'
  );
});

test('every built-in vocabulary term encodes cleanly against Parakeet tokens.txt with bounded per-token boost', { skip: !HAS_PARAKEET }, () => {
  const { tokenRank } = vocab.parseTokensFile(TOKENS_FILE);
  const failed = vocab.DEFAULT_TERMS.filter(t => !vocab.encodeBpe(t, tokenRank));
  assert.deepEqual(failed, [], 'Every built-in term must be representable in tokens.txt');

  // Unsupported characters (e.g. emoji) are skipped instead of failing.
  const hw = vocab.formatHotwords(['Claude Code', '🚀invalid', 'Confab'], tokenRank, { boost: 5.0 });
  assert.equal(hw.count, 2);
  for (const line of hw.text.trim().split('\n')) {
    const score = Number(line.split(' :').pop());
    assert.ok(score > 0 && score <= vocab.MAX_PER_TOKEN_SCORE, `score ${score} out of safe bounds for ${line}`);
  }
});

test('Parakeet decoder enables modified_beam_search hotwords, handles silence cleanly, preserves overlap timestamps, and leaves no temp dirs', { skip: !HAS_PARAKEET }, () => {
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('confab-asr-')));
  const rec = createParakeet(MODEL_ROOT, 'tdt-v2');
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('confab-asr-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], 'Temporary BPE/hotword files must be deleted after recognizer init');
  assert.equal(rec.info.decodingMethod, 'modified_beam_search');
  assert.equal(rec.info.hotwordsCount, vocab.DEFAULT_TERMS.length);

  // Digital silence returns empty result without hallucination.
  const silent = rec.details(new Float32Array(16000));
  assert.equal(silent.text, '');
  assert.deepEqual(silent.tokens, []);

  // Real speech fixture decodes accurately with valid timestamps for overlap-text.cjs.
  const wav = readWave(path.resolve(__dirname, 'fixtures/speech-sample.wav'));
  const res = rec.details(wav.samples);
  assert.match(res.text, /Sitara.*start the next set/i);
  const overlap = contextualResult(res, { contextSeconds: 0.5, audioSeconds: wav.samples.length / 16000, previousText: '' });
  assert.ok(overlap.text.length > 0);

  // Disabling vocabulary reverts to greedy_search.
  const greedy = createParakeet(MODEL_ROOT, 'tdt-v2', { vocabulary: { enabled: false } });
  assert.equal(greedy.info.decodingMethod, 'greedy_search');
  assert.equal(greedy.info.hotwordsCount, 0);
});

test('vocabulary CLI helper reads and saves custom terms while preserving unrelated settings', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.resolve('test-output/vocab-cli-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ readMode: 'off', badge: false }));
    const payloadFile = path.join(dir, 'payload.json');
    fs.writeFileSync(payloadFile, JSON.stringify({
      enabled: true,
      builtins: false,
      terms: ['MyProject', 'Swapnil'],
      replacements: { 'my project': 'MyProject' }
    }));
    const setRes = spawnSync(process.execPath, [path.resolve('scripts/vocabulary.cjs'), 'set', '--file', payloadFile, '--profile', dir, '--json'], { encoding: 'utf8' });
    assert.equal(setRes.status, 0, setRes.stderr);
    const saved = JSON.parse(setRes.stdout);
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.vocabulary.terms, ['MyProject', 'Swapnil']);
    assert.deepEqual(saved.vocabulary.replacements, { 'my project': 'MyProject' });
    assert.equal(saved.vocabulary.builtins, false);

    // Other settings in settings.json must remain intact.
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(raw.readMode, 'off');
    assert.equal(raw.badge, false);

    const getRes = spawnSync(process.execPath, [path.resolve('scripts/vocabulary.cjs'), 'get', '--profile', dir, '--json'], { encoding: 'utf8' });
    assert.equal(getRes.status, 0, getRes.stderr);
    const got = JSON.parse(getRes.stdout);
    assert.deepEqual(got.terms, ['MyProject', 'Swapnil']);
    assert.equal(got.builtinCount, vocab.DEFAULT_TERMS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
