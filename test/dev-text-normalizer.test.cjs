'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalize } = require('../src/pc/spoken-normalizer.cjs');
const { normalizeDevText, segmentWord, isAcronymPiece, loadLexicon } = require('../src/pc/dev-text.cjs');
const { makeEngine } = require('../src/pc/engine-factory.cjs');

// Synthetic minimal lexicon to prove every rule is completely general (zero hardcoded words).
const MINI_GOLD = [
  'runtime',
  'safe',
  'local',
  'app',
  'data',
  'python',
  'parse',
  'audio',
  'chunk',
  'decode',
  'frame',
  'build',
  'speech',
  'flush',
  'queue',
  'retry',
  'with',
  'client',
  'class',
  'wraps',
  'config',
  'engine',
  'sample',
  'rate',
  'fast',
  'lib',
  'schema',
  'flat',
  'cache',
  'max',
  'workers',
  'node',
  'hub',
  'offline',
  'proxy',
  'threads',
  'serialize',
  'controller',
  'install',
  'resident',
  'scripts',
  'assets',
  'models',
  'to',
  'and',
  'set',
  'tests',
  'pass',
  'run',
  'no',
  'the',
  'in',
  'on',
  'at',
  'for',
  'of',
  'it',
  'costs',
  'rest',
  'between',
  'sets',
  'reps',
  'renamed',
  'call',
  'check',
  'updated',
  'bumped',
  'version',
  'over',
  'done',
  'tra'
];
const MINI_LEX = {
  gold: new Set(MINI_GOLD),
  goldAny: new Set([...MINI_GOLD, 'ali']),
  silver: new Set(['tensors', 'buffers', 'units', 'backoff', 'chars', 'zer']),
  silverAny: new Set(['tensors', 'buffers', 'units', 'backoff', 'chars', 'zer', 'wer', 'env']),
  espeak: new Set([
    'onnx',
    'http',
    'uv',
    'json',
    'pcm',
    'tts',
    'utf',
    'src',
    'pc',
    'cjs',
    'ps',
    'hf',
    'grpc',
    'asr',
    'rtf',
    'cpu',
    'ipc',
    'tls',
    'sdk',
    'dir'
  ])
};

test('structural splitting: snake_case, kebab-case, camelCase, PascalCase, dotted names, paths, CLI flags, letter/digit', () => {
  const n = s => normalize(s, { devText: true, lexicon: MINI_LEX });
  assert.equal(n('Renamed parse_audio_chunk to decode_pcm_frame.'), 'Renamed parse audio chunk to decode P-C-M frame.');
  assert.equal(n('Call buildSpeechUnits and flushAudioQueue.'), 'Call build speech units and flush audio queue.');
  assert.equal(
    n('The HttpClientV2 class wraps retryWithBackoff.'),
    'The H-T-T-P client V two class wraps retry with backoff.'
  );
  assert.equal(
    n('Check config.ttsEngine and audio.sampleRate.'),
    'Check config dot T-T-S engine and audio dot sample rate.'
  );
  assert.equal(n('Run with --no-cache and --max-workers=4.'), 'Run with no cache and max workers equals four.');
  assert.equal(
    n('Updated src/pc/controller.cjs and scripts/install-resident.ps1.'),
    'Updated S-R-C slash P-C slash controller dot C-J-S and scripts slash install resident dot P-S one.'
  );
  assert.equal(
    n('Bumped version to 3.12.8-rc1 and v24.14.0.'),
    'Bumped version to three point twelve point eight R-C one and version twenty four point fourteen point zero.'
  );
});

test('DP word segmentation: fewest pieces, prefers longer dictionary words, guards derivations and non-compounds', () => {
  assert.deepEqual(segmentWord('onnxruntime', MINI_LEX), ['onnx', 'runtime']);
  assert.deepEqual(segmentWord('safetensors', MINI_LEX), ['safe', 'tensors']);
  assert.deepEqual(segmentWord('fasthttp', MINI_LEX), ['fast', 'http']);
  assert.deepEqual(segmentWord('libuv', MINI_LEX), ['lib', 'uv']);
  assert.deepEqual(segmentWord('LOCALAPPDATA', MINI_LEX), ['LOCAL', 'APP', 'DATA']);
  assert.deepEqual(segmentWord('PYTHONUTF', MINI_LEX), ['PYTHON', 'UTF']);
  // Guards: regular derivation and non-compound OOV words (even with "in"+"tra" in gold) must not be chopped.
  assert.equal(segmentWord('serializer', MINI_LEX), null);
  assert.equal(segmentWord('intra', MINI_LEX), null);
  assert.equal(segmentWord('cuda', MINI_LEX), null);
  assert.equal(segmentWord('silero', MINI_LEX), null);
});

test('acronym rule: spells non-lexicon acronyms with hyphens, keeps gold all-caps words and pronounceable OOVs', () => {
  assert.equal(isAcronymPiece('onnx', MINI_LEX), true);
  assert.equal(isAcronymPiece('http', MINI_LEX), true);
  assert.equal(isAcronymPiece('CLI', MINI_LEX), true);
  assert.equal(isAcronymPiece('VAD', MINI_LEX), true);
  assert.equal(isAcronymPiece('ENV', MINI_LEX), true);
  assert.equal(isAcronymPiece('HUB', MINI_LEX), false);
  assert.equal(isAcronymPiece('OFFLINE', MINI_LEX), false);
  assert.equal(isAcronymPiece('cuda', MINI_LEX), false);
  assert.equal(isAcronymPiece('silero', MINI_LEX), false);
  assert.equal(isAcronymPiece('dir', MINI_LEX), false);

  const out = normalizeDevText('Set HF_HUB_OFFLINE, NODE_ENV, and CLI over gRPC.', { lexicon: MINI_LEX });
  assert.equal(out, 'Set H-F hub offline, node E-N-V, and C-L-I over G-R-P-C.');
});

test('plain prose, dates, times, money, and units stay intact when devText is enabled', () => {
  const n = s => normalize(s, { devText: true, lexicon: MINI_LEX });
  assert.equal(n('Done, tests pass.'), 'Done, tests pass.');
  assert.equal(
    n('It costs $12.50 for 20 kg on 2026-04-10 at 6:30 PM.'),
    'It costs twelve dollars fifty cents for twenty kilograms on April tenth twenty twenty six at six thirty PM'
  );
  assert.equal(
    n('Rest 1:30 between sets, 8-12 reps at 12 km/h.'),
    'Rest one minute thirty between sets, eight to twelve reps at twelve kilometers per hour.'
  );
});

test('bundled English word list loads standalone and segments compound developer tokens without hardcoding', () => {
  const lex = loadLexicon();
  assert.ok(lex.gold.size > 100000);
  assert.equal(
    normalize('Upgraded onnxruntime to 2.1.317.', { devText: true }),
    'Upgraded O-N-N-X runtime to two point one point three hundred seventeen.'
  );
  assert.equal(
    normalize('Check LOCALAPPDATA and PYTHONUTF8.', { devText: true }),
    'Check local app data and python U-T-F eight.'
  );
  assert.equal(
    normalize('Use --intra-op-threads=1 instead of --use-cuda.', { devText: true }),
    'Use intra op threads equals one instead of use cuda.'
  );
  assert.equal(
    normalize('The config file points to an old path.', { devText: true }),
    'The config file points to an old path.'
  );
});

test('the -s form of a known word is read as a word, abbreviations are still spelled out', () => {
  const { normalizeDevText } = require('../src/pc/dev-text.cjs');
  assert.equal(
    normalizeDevText('He wants it. It puts fonts in apps and blogs. That gets it. Gets.'),
    'He wants it. It puts fonts in apps and blogs. That gets it. Gets.'
  );
  assert.equal(
    normalizeDevText('urls, pcs, ids, dbs, SDKs, the HTTP API'),
    'U-R-L-S, P-C-S, I-D-S, D-B-S, S-D-K-S, the H-T-T-P A-P-I'
  );
});
test('missing word list degrades safely without spelling out ordinary English words', () => {
  const sample = "Hello, this is Confab reading your agent's reply aloud.";
  assert.equal(
    normalize(sample, { devText: true, lexiconPath: path.join(os.tmpdir(), 'confab-missing-lexicon.gz') }),
    sample
  );
});

test('makeEngine enables devText normalization by default and respects speech.devText: false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-devtext-'));
  try {
    const def = makeEngine(process.cwd(), { profile: dir });
    assert.equal(def.normalizer.devText, true);
    def.close();

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ speech: { devText: false } }));
    const off = makeEngine(process.cwd(), { profile: dir });
    assert.equal(off.normalizer.devText, false);
    off.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
