'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prepare, align, policy } = require('../src/recognition-padding.cjs');
const { contextualResult } = require('../src/overlap-text.cjs');

const env = { CONFAB_ASR: 'tdt-v2', VOICE_MANUAL_ROUTING: '1' };

test('short final padding preserves every captured sample with exact reproducible silence when no VAD timing is given', () => {
  const source = Float32Array.from({ length: 32000 }, (_, i) => Math.sin(i) * 0.1);
  const before = source.slice();
  const out = prepare(source, { env });
  const lead = Math.round(policy(env).leadingSeconds * 16000);
  const trail = Math.round(policy(env).trailingSeconds * 16000);
  assert.deepEqual(source, before);
  assert.equal(out.samples.length, 32000 + lead + trail);
  assert.ok(out.samples.slice(0, lead).every(x => x === 0));
  assert.deepEqual(out.samples.slice(lead, lead + 32000), source);
  assert.ok(out.samples.slice(lead + 32000).every(x => x === 0));
  assert.equal(out.padding.sha256, prepare(source, { env }).padding.sha256);
});

test('padding is bounded to short single-Parakeet manual finals and can be disabled', () => {
  const s = new Float32Array(16000);
  for (const extra of [
    { CONFAB_ASR: 'whisper' },
    { CONFAB_ASR: 'ctc-110m' },
    { CONFAB_COMPARE: '1' },
    { VOICE_MANUAL_ROUTING: '0' },
    { VOICE_SHORT_PHRASE_PADDING: '0' }
  ]) {
    assert.equal(prepare(s, { env: { ...env, ...extra } }).samples, s);
  }
  assert.equal(prepare(s, { env, preview: true }).samples, s);
  for (const timing of [{ overlapSeconds: 3 }, { reason: 'length-limit' }]) {
    assert.equal(prepare(s, { env, timing }).samples, s);
  }
  for (const n of [0, 128001, 384000]) {
    const long = new Float32Array(n);
    assert.equal(prepare(long, { env }).samples, long);
  }
  const extraSamples = Math.round((policy(env).leadingSeconds + policy(env).trailingSeconds) * 16000);
  assert.equal(prepare(new Float32Array(128000), { env }).samples.length, 128000 + extraSamples);
  assert.equal(policy(env).enabled, true);
});

test('excess VAD leading/trailing non-speech is trimmed to tight margins while immediate speech is padded without trimming', () => {
  const rate = 16000;
  // 0.75 s leading quiet + 0.50 s speech + 0.65 s trailing quiet = 1.90 s
  const longEdges = new Float32Array(Math.round(1.9 * rate));
  // Simulated 880 Hz start beep in leading region at 0.05 s (before nativeStart 0.75 s)
  for (let i = 800; i < 2240; i++) longEdges[i] = 0.15 * Math.sin((2 * Math.PI * 880 * i) / rate);
  // Active speech at [0.75 s .. 1.25 s]
  for (let i = 12000; i < 20000; i++) longEdges[i] = 0.25 * Math.sin((2 * Math.PI * 300 * i) / rate);
  const timing = { start: 0, end: 1.9, parts: [{ start: 0, end: 1.9, nativeStart: 0.75 }] };
  const trimmed = prepare(longEdges, { env, timing });
  assert.equal(trimmed.padding.leadingSamples, 0);
  assert.equal(
    trimmed.padding.leadingTrimSamples,
    Math.round(0.55 * rate),
    'trims 0.75s pre-speech down to 0.20s (removes start beep)'
  );
  assert.equal(trimmed.padding.trailingSamples, 0);
  assert.ok(
    trimmed.padding.trailingTrimSamples >= Math.round(0.25 * rate),
    'trims 0.65s trailing silence down to 0.35s'
  );

  // Immediate speaker: speech starts at 0.05 s and stops at 0.45 s (no trailing silence)
  const tight = new Float32Array(Math.round(0.45 * rate));
  for (let i = 800; i < tight.length; i++) tight[i] = 0.25 * Math.sin((2 * Math.PI * 300 * i) / rate);
  const tightTiming = { start: 0, end: 0.45, parts: [{ start: 0, end: 0.45, nativeStart: 0.05 }] };
  const padded = prepare(tight, { env, timing: tightTiming });
  assert.equal(padded.padding.leadingTrimSamples, 0, 'never trims immediate speech');
  assert.equal(padded.padding.trailingTrimSamples, 0, 'never trims immediate stop');
  assert.equal(padded.padding.leadingSamples, Math.round(0.15 * rate), 'pads leading silence up to 0.20s');
  assert.equal(padded.padding.trailingSamples, Math.round(0.35 * rate), 'pads trailing silence up to 0.35s');
});

test('native alignment is preserved while derived times stay in captured-audio coordinates for both padding and trimming', () => {
  const leadSec = policy(env).leadingSeconds;
  const raw = {
    text: ' One two three',
    tokens: [' One', ' two', ' three'],
    timestamps: [0.1, 0.5 + leadSec, 2.0 + leadSec],
    durations: [0.32, 0.4, 0.4]
  };
  const snapshot = structuredClone(raw);
  const padding = prepare(new Float32Array(32000), { env }).padding;
  const adjusted = align(raw, padding);
  assert.deepEqual(raw, snapshot);
  assert.equal(adjusted.timestamps[0], 0);
  assert.ok(Math.abs(adjusted.timestamps[1] - 0.5) < 1e-10);
  assert.equal(adjusted.timestamps[2], 2);
  assert.equal(adjusted.durations[2], 0);
  assert.equal(adjusted.text, raw.text);
  assert.equal(align(raw), raw);

  // When leading samples are trimmed by 0.55 s, decoder t=0.20 s maps back to source t=0.75 s.
  const trimmedAligned = align(
    { text: ' Word', tokens: [' Word'], timestamps: [0.2], durations: [0.3] },
    {
      leadingSamples: 0,
      leadingTrimSamples: Math.round(0.55 * 16000),
      sampleRate: 16000,
      sourceSamples: Math.round(1.9 * 16000)
    }
  );
  assert.ok(Math.abs(trimmedAligned.timestamps[0] - 0.75) < 1e-10);
  assert.ok(Math.abs(trimmedAligned.durations[0] - 0.3) < 1e-10);
});

test('overlap trims preceding context using shifted times without dropping the successor word', () => {
  const leadSec = policy(env).leadingSeconds;
  const raw = {
    text: ' Old word new ending.',
    tokens: [' Old', ' word', ' new', ' ending', '.'],
    timestamps: [leadSec, 0.4 + leadSec, 1.1 + leadSec, 1.4 + leadSec, 1.7 + leadSec],
    durations: [0.2, 0.2, 0.2, 0.2, 0.1]
  };
  const padding = prepare(new Float32Array(32000), { env }).padding;
  const result = contextualResult(align(raw, padding), {
    contextSeconds: 1.2,
    holdSeconds: 0,
    audioSeconds: 2,
    previousText: 'Old word',
    overlapSeconds: 3
  });
  assert.equal(result.text, 'new ending.');
  assert.equal(result.commitSeconds, 2);
});
