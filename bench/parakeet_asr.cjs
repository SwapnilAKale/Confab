'use strict';
// Transcribes WAV files with Confab's own Parakeet TDT 0.6B v2 (src/parakeet.cjs)
// and computes WER against the reference text using Confab's spoken-form normalizer.
const fs = require('node:fs');
const path = require('node:path');
require('../src/power.cjs').optOutOfPowerThrottling();
const {createParakeet} = require('../src/parakeet.cjs');
const {readWave} = require('../src/wav.cjs');
const {normalize: spokenForm} = require('../src/pc/spoken-normalizer.cjs');
const {speechUnits} = require('../src/pc/reply-text.cjs');

function resample(samples, from, to) {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor(samples.length * to / from));
  for (let i = 0; i < out.length; i++) {
    const x = i * from / to;
    const k = Math.floor(x);
    const f = x - k;
    out[i] = (samples[k] || 0) * (1 - f) + (samples[k + 1] || 0) * f;
  }
  return out;
}

function wordsRaw(text) {
  return String(text)
    .toLowerCase()
    .replace(/[_/.-]+/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function wordsSpoken(text) {
  // Expand numbers/paths/versions into spoken words via Confab's spoken-normalizer
  // so punctuation read aloud ("slash", "dot", "point") matches ASR output fairly.
  const pre = String(text)
    .replace(/(\d)\.(\d)/g, '$1 point $2')
    .replace(/(\d)\.(\d)/g, '$1 point $2')
    .replace(/([A-Za-z0-9])\/([A-Za-z0-9])/g, '$1 slash $2')
    .replace(/([A-Za-z0-9])\/([A-Za-z0-9])/g, '$1 slash $2')
    .replace(/([A-Za-z0-9])\.([A-Za-z]{2,5})\b/g, '$1 dot $2')
    .replace(/_/g, ' ');
  return spokenForm(pre)
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function editDistance(a, b) {
  let prev = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const mode = process.argv[2];
if (mode === '--first-units') {
  const texts = JSON.parse(fs.readFileSync(0, 'utf8'));
  const units = texts.map(t => {
    const u = speechUnits(t);
    return {first: u[0] || t, count: u.length, units: u};
  });
  process.stdout.write(JSON.stringify(units));
  process.exit(0);
}

const modelRoot = path.resolve(process.argv[2] || path.join(__dirname, '..', 'assets', 'models'));
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
const recognize = createParakeet(modelRoot, 'tdt-v2');

const results = [];
let totalErrSpoken = 0, totalRefSpoken = 0;
let totalErrRaw = 0, totalRefRaw = 0;

for (const item of items) {
  const {samples, sampleRate} = readWave(item.wav);
  const speech = resample(samples, sampleRate, 16000);
  // 0.5 s leading + 0.8 s trailing silence (matches scripts/benchmark.cjs)
  const clip = new Float32Array(8000 + speech.length + 12800);
  clip.set(speech, 8000);
  const hyp = recognize(clip).trim();

  const refS = wordsSpoken(item.reference);
  const hypS = wordsSpoken(hyp);
  const errS = editDistance(refS, hypS);

  const refR = wordsRaw(item.reference);
  const hypR = wordsRaw(hyp);
  const errR = editDistance(refR, hypR);

  totalErrSpoken += errS;
  totalRefSpoken += refS.length;
  totalErrRaw += errR;
  totalRefRaw += refR.length;

  results.push({
    id: item.id,
    wav: item.wav,
    reference: item.reference,
    hypothesis: hyp,
    spokenRefWords: refS.length,
    spokenWordErrors: errS,
    spokenWer: refS.length ? errS / refS.length : 0,
    rawRefWords: refR.length,
    rawWordErrors: errR,
    rawWer: refR.length ? errR / refR.length : 0,
  });
}

process.stdout.write(JSON.stringify({
  totalSpokenWordErrors: totalErrSpoken,
  totalSpokenRefWords: totalRefSpoken,
  spokenWer: totalRefSpoken ? totalErrSpoken / totalRefSpoken : 0,
  totalRawWordErrors: totalErrRaw,
  totalRawRefWords: totalRefRaw,
  rawWer: totalRefRaw ? totalErrRaw / totalRefRaw : 0,
  items: results,
}));
