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

test('nano worker noise-shaping is bit-identical at default (1.0) and shapes bands/voicing cleanly', {skip: !HAS_NANO_MODEL}, () => {
  const {execFileSync} = require('node:child_process');
  const script = `
import importlib.util, numpy as np
spec = importlib.util.spec_from_file_location('w', 'src/nano-tts-worker.py')
w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
mod, tts, sr = w.load_onnx_tts('assets/models/nano-edge-tts-standalone', 1)
ref = tts('Six fresh fish shift.', 'af_heart', 1.0, 0)
got = w.synthesize_onnx(mod, tts, 'Six fresh fish shift.', 'af_heart', 1.0, 0, sr)
assert np.array_equal(ref, got), 'baseline not bit-identical'
# Verify voicing_mask leaves unvoiced frames near 0 and voiced frames near 1 with smooth transitions
f0 = np.array([-0.5]*10 + [180.0]*10 + [2.0]*10, dtype=np.float32)
mask = w.voicing_mask_from_f0(f0, hop=300, threshold_hz=10.0, fade_samples=300)
assert mask.shape == (9000,)
assert float(mask[:2400].max()) == 0.0
assert float(mask[3600:5400].min()) > 0.9999
assert float(mask[6600:].max()) == 0.0
# Verify band attenuation reduces 2-8 kHz energy in noise while keeping <1.8 kHz and >8.2 kHz close to 0 dB
rng = np.random.default_rng(0)
raw = rng.standard_normal((1, 24000)).astype(np.float32)
shaped = w.shape_noise(raw, np.ones(80, np.float32)*200.0, 24000, noise_mode='band', noise_atten_db=6.0)
f = np.fft.rfftfreq(24000, 1.0/24000)
p_raw = np.abs(np.fft.rfft(raw[0]))**2
p_sh = np.abs(np.fft.rfft(shaped[0]))**2
r_lo = p_sh[(f>=100)&(f<=1800)].sum() / p_raw[(f>=100)&(f<=1800)].sum()
r_mid = p_sh[(f>=2200)&(f<=7800)].sum() / p_raw[(f>=2200)&(f<=7800)].sum()
r_hi = p_sh[(f>=8200)&(f<=11800)].sum() / p_raw[(f>=8200)&(f<=11800)].sum()
assert 0.98 < r_lo < 1.02, r_lo
assert 0.23 < r_mid < 0.27, r_mid  # -6 dB power ~ 0.251
assert 0.98 < r_hi < 1.02, r_hi
print('OK')
`;
  const out = execFileSync(process.env.CONFAB_PYTHON || 'python', ['-c', script], {
    cwd: process.cwd(),
    env: {...process.env, HF_HUB_OFFLINE: '1', PYTHONUTF8: '1'},
    encoding: 'utf8',
  });
  assert.equal(out.trim(), 'OK');
});
