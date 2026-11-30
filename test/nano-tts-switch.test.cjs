'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {makeEngine} = require('../src/pc/engine-factory.cjs');
const profileApi = require('../src/pc/profile.cjs');
const {NanoOnnxSynthesizer, createNanoSynthesizer} = require('../src/nano-tts.cjs');

const NANO_MODEL_DIR = path.resolve(__dirname, '../assets/models/nano-edge-tts-standalone');
const HAS_NANO_MODEL = fs.existsSync(path.join(NANO_MODEL_DIR, 'onnx', 'decoder.onnx'));

test('tts_engine defaults to kokoro with no synthesizer and no Python', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-tts-default-'));
  try {
    assert.equal(profileApi.settings(dir).tts_engine, 'kokoro');
    const engine = makeEngine(process.cwd(), {profile: dir});
    try {
      assert.equal(engine.ttsEngine, 'kokoro');
      assert.equal(engine.synthesizer, undefined);
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('tts_engine="nano" selects NanoOnnxSynthesizer via top-level or speech config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-tts-nano-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({tts_engine: 'nano'}));
    assert.equal(profileApi.settings(dir).tts_engine, 'nano');
    const e1 = makeEngine(process.cwd(), {profile: dir});
    try {
      assert.equal(e1.ttsEngine, 'nano');
      assert.ok(e1.synthesizer instanceof NanoOnnxSynthesizer);
      assert.equal(e1.synthesizer.threads, 6);
      assert.equal(e1.synthesizer.voice, 'af_heart');
    } finally {
      e1.close();
    }

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({speech: {tts_engine: 'nano', ttsThreads: 2}}));
    assert.equal(profileApi.settings(dir).tts_engine, 'nano');
    const e2 = makeEngine(process.cwd(), {profile: dir});
    try {
      assert.equal(e2.ttsEngine, 'nano');
      assert.equal(e2.synthesizer.threads, 2);
    } finally {
      e2.close();
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('invalid tts_engine throws an error', () => {
  assert.throws(() => makeEngine(process.cwd(), {tts_engine: 'bogus'}), /Unknown tts_engine/);
});

test('NanoOnnxSynthesizer synthesizes valid 24 kHz PCM16 WAV offline', {skip: !HAS_NANO_MODEL}, async t => {
  const synth = createNanoSynthesizer({modelDir: NANO_MODEL_DIR, threads: 6, voice: 'af_heart'});
  t.after(() => synth.close());
  await synth.warmup();
  if (process.platform === 'win32') {
    assert.equal(synth.powerThrottlingOff, true);
  }
  const chunks = [];
  const rest = await synth.synthesize('Done, tests pass.', {onChunk: w => chunks.push(w), partLimit: 160});
  assert.equal(rest.length, 0);
  assert.ok(chunks.length >= 1, 'at least one WAV chunk streamed');
  const wav = chunks[0];
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 24000); // 24 kHz
  assert.equal(wav.readUInt16LE(34), 16); // 16-bit
  assert.ok(wav.length > 44 + 2400, 'non-trivial audio generated');
});

test('nano worker output is bit-identical to OnnxTTS.__call__', {skip: !HAS_NANO_MODEL}, async t => {
  const {execFileSync} = require('node:child_process');
  const synth = createNanoSynthesizer({modelDir: NANO_MODEL_DIR, threads: 1, voice: 'af_heart'});
  t.after(() => synth.close());
  await synth.warmup();
  const res = await synth._speakOne('Six fresh fish shift.');
  const refBuf = execFileSync(
    process.env.CONFAB_PYTHON || 'python',
    [
      '-c',
      "import importlib.util, sys, numpy as np; spec=importlib.util.spec_from_file_location('m','assets/models/nano-edge-tts-standalone/onnx_tts.py'); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m); y=m.OnnxTTS('assets/models/nano-edge-tts-standalone',threads=1)('Six fresh fish shift.','af_heart',1.0,0); sys.stdout.buffer.write(np.ascontiguousarray(y,dtype='<f4').tobytes())",
    ],
    {cwd: process.cwd(), env: {...process.env, HF_HUB_OFFLINE: '1', PYTHONUTF8: '1'}, maxBuffer: 16 * 1024 * 1024}
  );
  const gotBuf = Buffer.from(res.samples.buffer, res.samples.byteOffset, res.samples.byteLength);
  assert.equal(gotBuf.length, refBuf.length, 'sample count must match OnnxTTS.__call__');
  assert.equal(Buffer.compare(gotBuf, refBuf), 0, 'float32 samples must be bit-identical to OnnxTTS.__call__');
});
