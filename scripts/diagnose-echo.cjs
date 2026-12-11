'use strict';
// Acoustic echo diagnostic tool for Confab voice mode (Windows WASAPI).
// Records two ~15-second passes on the local PC — once in Windows communications mode (current voice-mode default) and
// once in raw capture mode — capturing microphone audio alongside a hardware-QPC-synced WASAPI loopback reference while
// playing real Piper TTS through the speakers. Saves WAVs and summary.json into git-ignored test-output/ and prints a
// zero-PII acoustic report (delay, correlation, clock drift, per-band speaker resonance, and SelfEcho / Silero behavior).
//
// Usage:
//   node scripts/diagnose-echo.cjs                  interactive 2-pass capture + analysis
//   node scripts/diagnose-echo.cjs --pass raw       single pass ('comm' or 'raw')
//   node scripts/diagnose-echo.cjs --analyze <dir>  re-analyze an existing capture directory offline
const fs = require('node:fs'),
  path = require('node:path'),
  readline = require('node:readline'),
  os = require('node:os');
const { encodeFloatWave, readWave } = require('../src/wav.cjs'),
  { SelfEcho, VoiceMeter, pitchStrength } = require('../src/pc/self-echo.cjs');

const ROOT = path.resolve(__dirname, '..'),
  OUT_ROOT = path.join(ROOT, 'test-output'),
  RATE = 16000;

const TEST_TEXT =
  'Here is how everything fits together. The audio pipeline streams each sentence continuously while monitoring the ' +
  'microphone for your voice, so even a short interruption should stop playback cleanly without any echo leaking back.';

const BANDS = [
  ['80-300Hz', 80, 300],
  ['300-700Hz', 300, 700],
  ['700-1500Hz', 700, 1500],
  ['1500-3000Hz', 1500, 3000],
  ['3000-5500Hz', 3000, 5500],
  ['5500-8000Hz', 5500, 8000]
];

function floatToPcm16(samples) {
  const b = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++)
    b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  return b;
}

function resampleLinear(samples, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(samples);
  const n = Math.max(1, Math.round((samples.length * toRate) / fromRate)),
    out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = (i * fromRate) / toRate,
      k = Math.floor(pos),
      f = pos - k;
    const a = samples[k] || 0,
      b = k + 1 < samples.length ? samples[k + 1] : a;
    out[i] = a * (1 - f) + b * f;
  }
  return out;
}

function rmsSlice(x, from = 0, to = x.length) {
  const a = Math.max(0, Math.floor(from)),
    b = Math.min(x.length, Math.floor(to));
  if (b <= a) return 0;
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / (b - a));
}

function peakSlice(x, from = 0, to = x.length) {
  const a = Math.max(0, Math.floor(from)),
    b = Math.min(x.length, Math.floor(to));
  let p = 0;
  for (let i = a; i < b; i++) {
    const v = Math.abs(x[i]);
    if (v > p) p = v;
  }
  return p;
}

function round(v, d = 3) {
  if (!Number.isFinite(v)) return null;
  const k = Math.pow(10, d);
  return Math.round(v * k) / k;
}

function db(ratio) {
  return ratio > 1e-9 ? round(20 * Math.log10(ratio), 1) : -120;
}

// Radix-2 in-place FFT (n must be a power of 2).
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len,
      wRe = Math.cos(ang),
      wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1,
        cIm = 0;
      for (let j = 0; j < len >> 1; j++) {
        const uRe = re[i + j],
          uIm = im[i + j],
          vRe = re[i + j + (len >> 1)] * cRe - im[i + j + (len >> 1)] * cIm,
          vIm = re[i + j + (len >> 1)] * cIm + im[i + j + (len >> 1)] * cRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + (len >> 1)] = uRe - vRe;
        im[i + j + (len >> 1)] = uIm - vIm;
        const nRe = cRe * wRe - cIm * wIm;
        cIm = cRe * wIm + cIm * wRe;
        cRe = nRe;
      }
    }
  }
}

// Band RMS over [from, to) using 512-point Hann-windowed STFT (hop 256).
function bandRms(samples, from, to) {
  const N = 512,
    hop = 256,
    win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
  const sums = new Float64Array(BANDS.length);
  let frames = 0;
  const re = new Float64Array(N),
    im = new Float64Array(N);
  const start = Math.max(0, Math.floor(from)),
    end = Math.min(samples.length, Math.floor(to));
  for (let off = start; off + N <= end; off += hop) {
    for (let i = 0; i < N; i++) {
      re[i] = samples[off + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let b = 0; b < BANDS.length; b++) {
      const k0 = Math.max(1, Math.floor((BANDS[b][1] * N) / RATE)),
        k1 = Math.min(N / 2, Math.ceil((BANDS[b][2] * N) / RATE));
      let e = 0;
      for (let k = k0; k <= k1; k++) e += re[k] * re[k] + im[k] * im[k];
      sums[b] += e / (N * N);
    }
    frames++;
  }
  const out = {};
  for (let b = 0; b < BANDS.length; b++) out[BANDS[b][0]] = frames ? Math.sqrt(sums[b] / frames) : 0;
  return out;
}

// Envelope correlation (10 ms frames) between ref and mic across [minLagMs, maxLagMs] (mic delayed by lag relative to ref).
function envelopeCorrelation(ref, mic, { fromSec, toSec, minLagMs = -100, maxLagMs = 600 }) {
  const step = 160; // 10 ms
  const toEnv = x => {
    const n = Math.floor(x.length / step),
      e = new Float64Array(n);
    for (let i = 0; i < n; i++) e[i] = Math.log(rmsSlice(x, i * step, (i + 1) * step) + 1e-4);
    return e;
  };
  const er = toEnv(ref),
    em = toEnv(mic),
    i0 = Math.max(0, Math.floor((fromSec * RATE) / step)),
    i1 = Math.min(er.length, em.length, Math.floor((toSec * RATE) / step));
  let best = { lagMs: 0, r: -1 };
  for (let lag = Math.round(minLagMs / 10); lag <= Math.round(maxLagMs / 10); lag++) {
    let sx = 0,
      sy = 0,
      n = 0;
    for (let i = i0; i < i1; i++) {
      const rIdx = i - lag;
      if (rIdx < 0 || rIdx >= er.length) continue;
      sx += er[rIdx];
      sy += em[i];
      n++;
    }
    if (n < 20) continue;
    const mx = sx / n,
      my = sy / n;
    let sxy = 0,
      sxx = 0,
      syy = 0;
    for (let i = i0; i < i1; i++) {
      const rIdx = i - lag;
      if (rIdx < 0 || rIdx >= er.length) continue;
      const a = er[rIdx] - mx,
        b = em[i] - my;
      sxy += a * b;
      sxx += a * a;
      syy += b * b;
    }
    const r = sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
    if (r > best.r) best = { lagMs: lag * 10, r };
  }
  return { lagMs: best.lagMs, r: round(best.r, 3) };
}

// Sample-level waveform cross-correlation around centerLagMs +/- searchMs (reveals linearity & sample-clock drift).
function waveformCorrelation(ref, mic, { fromSec, toSec, centerLagMs, searchMs = 35 }) {
  const i0 = Math.max(0, Math.floor(fromSec * RATE)),
    i1 = Math.min(mic.length, Math.floor(toSec * RATE)),
    center = Math.round((centerLagMs / 1000) * RATE),
    span = Math.round((searchMs / 1000) * RATE);
  let best = { lagSamples: center, lagMs: centerLagMs, r: 0 };
  for (let lag = center - span; lag <= center + span; lag += 2) {
    let sxy = 0,
      sxx = 0,
      syy = 0;
    for (let i = i0; i < i1; i += 2) {
      const rIdx = i - lag;
      if (rIdx < 0 || rIdx >= ref.length) continue;
      const a = ref[rIdx],
        b = mic[i];
      sxy += a * b;
      sxx += a * a;
      syy += b * b;
    }
    const r = sxx > 1e-9 && syy > 1e-9 ? Math.abs(sxy) / Math.sqrt(sxx * syy) : 0;
    if (r > best.r) best = { lagSamples: lag, lagMs: round((lag / RATE) * 1000, 2), r: round(r, 3) };
  }
  // Refine +/-2 samples around best
  const coarse = best.lagSamples;
  for (let lag = coarse - 2; lag <= coarse + 2; lag++) {
    let sxy = 0,
      sxx = 0,
      syy = 0;
    for (let i = i0; i < i1; i++) {
      const rIdx = i - lag;
      if (rIdx < 0 || rIdx >= ref.length) continue;
      const a = ref[rIdx],
        b = mic[i];
      sxy += a * b;
      sxx += a * a;
      syy += b * b;
    }
    const r = sxx > 1e-9 && syy > 1e-9 ? Math.abs(sxy) / Math.sqrt(sxx * syy) : 0;
    if (r > best.r) best = { lagSamples: lag, lagMs: round((lag / RATE) * 1000, 2), r: round(r, 3) };
  }
  return best;
}

// Replays production SelfEcho + VoiceMeter on a recorded (ref16k, mic16k) pair.
function replaySelfEcho(ref16k, mic16k, playStartSec) {
  let now = 100000;
  const se = new SelfEcho({ clock: () => now }),
    vm = new VoiceMeter({ selfEcho: se });
  const startSample = Math.max(0, Math.round(playStartSec * RATE));
  let started = false,
    firstVoicedSec = null,
    maxW20 = 0,
    maxW16 = 0;
  const w16 = [];
  for (let i = 0; i + 320 <= mic16k.length; i += 320) {
    if (!started && i >= startSample) {
      started = true;
      se.startReply();
      se.play(floatToPcm16(ref16k.subarray(startSample)), RATE);
    }
    now += 20;
    const seg = mic16k.subarray(i, i + 320),
      fr = rmsSlice(seg),
      bg = vm.background();
    vm.push(floatToPcm16(seg), now);
    if (started) {
      if (firstVoicedSec === null && vm.voiced()) firstVoicedSec = round(i / RATE, 2);
      maxW20 = Math.max(maxW20, vm.user.filter(Boolean).length);
      if (se.sounding(now) && !se.calibration && !se.unsure) {
        const p = se.predicted(now);
        if (p !== null && fr >= Math.max(0.015, 3 * bg)) {
          const w = vm.window(),
            pitched = vm.recentAt >= 640 && pitchStrength(w) >= 0.45 && pitchStrength(w.subarray(320), 160) >= 0.35;
          w16.push(pitched && fr >= 1.6 * p ? 1 : 0);
        } else w16.push(0);
        if (w16.length > 30) w16.shift();
        maxW16 = Math.max(
          maxW16,
          w16.reduce((a, b) => a + b, 0)
        );
      }
    }
  }
  return { status: se.status(), firstVoicedSec, maxFrames20x: maxW20, maxFrames16x: maxW16 };
}

function sileroStrictRatio(samples, fromSec, toSec) {
  try {
    const { createSegmenter } = require('../src/silero-segmenter.cjs');
    const seg = createSegmenter(path.join(ROOT, 'assets', 'models'), undefined, { interruptThreshold: 0.5 });
    const start = Math.max(0, Math.floor(fromSec * RATE)),
      end = Math.min(samples.length, Math.floor(toSec * RATE));
    let total = 0,
      strong = 0;
    for (let i = start; i + 320 <= end; i += 320) {
      const evs = seg.push(samples.subarray(i, i + 320));
      total++;
      if (evs.some(e => e.type === 'activity' && e.strong)) strong++;
    }
    seg.close();
    return total ? round(strong / total, 2) : 0;
  } catch {
    return null;
  }
}

// Analyzes one pass ('comm' or 'raw') from saved WAVs + metadata.
function analyzePass(dir, prefix, metaPass) {
  const sMic = readWave(path.join(dir, prefix + '-silent-mic.wav')).samples,
    sLoop = readWave(path.join(dir, prefix + '-silent-loopback.wav')).samples,
    sRef = readWave(path.join(dir, prefix + '-silent-ref.wav')).samples;
  const playStart = metaPass.silent.playStartSec ?? 2.0,
    playDur = metaPass.silent.playDurSec ?? Math.max(4, sMic.length / RATE - playStart - 1),
    playEnd = Math.min(sMic.length / RATE, playStart + playDur);
  const noiseRms = rmsSlice(sMic, 0.2 * RATE, Math.max(0.4, playStart - 0.1) * RATE),
    echoRms = rmsSlice(sMic, (playStart + 0.5) * RATE, playEnd * RATE),
    echoPeak = peakSlice(sMic, (playStart + 0.5) * RATE, playEnd * RATE),
    loopRms = rmsSlice(sLoop, (playStart + 0.2) * RATE, playEnd * RATE),
    refRms = rmsSlice(sRef, (playStart + 0.2) * RATE, playEnd * RATE);

  const refEnv = envelopeCorrelation(sRef, sMic, { fromSec: playStart, toSec: playEnd, minLagMs: -50, maxLagMs: 900 });
  const loopActive = loopRms > 1e-4;
  const loopEnv = loopActive
    ? envelopeCorrelation(sLoop, sMic, { fromSec: playStart, toSec: playEnd, minLagMs: -100, maxLagMs: 500 })
    : null;
  const waveAll = loopActive
    ? waveformCorrelation(sLoop, sMic, {
        fromSec: playStart + 0.8,
        toSec: playEnd - 0.5,
        centerLagMs: loopEnv.lagMs,
        searchMs: 40
      })
    : null;
  const mid = (playStart + 0.8 + (playEnd - 0.5)) / 2;
  const waveFirst =
    loopActive && mid - (playStart + 0.8) >= 2
      ? waveformCorrelation(sLoop, sMic, {
          fromSec: playStart + 0.8,
          toSec: mid,
          centerLagMs: waveAll.lagMs,
          searchMs: 25
        })
      : null;
  const waveSecond =
    loopActive && playEnd - 0.5 - mid >= 2
      ? waveformCorrelation(sLoop, sMic, {
          fromSec: mid,
          toSec: playEnd - 0.5,
          centerLagMs: waveAll.lagMs,
          searchMs: 25
        })
      : null;
  const spanSec = waveFirst && waveSecond ? (playEnd - 0.5 - (playStart + 0.8)) / 2 : 0;
  const driftPpm =
    waveFirst && waveSecond && spanSec > 0
      ? round(((waveSecond.lagSamples - waveFirst.lagSamples) / (spanSec * RATE)) * 1e6, 0)
      : null;

  const refBands = bandRms(loopActive ? sLoop : sRef, (playStart + 0.5) * RATE, playEnd * RATE),
    echoBands = bandRms(sMic, (playStart + 0.5) * RATE, playEnd * RATE),
    broadbandGain = (loopActive ? loopRms : refRms) > 1e-5 ? echoRms / (loopActive ? loopRms : refRms) : 0,
    bandResponseDb = {};
  for (const [name] of BANDS) {
    const g = refBands[name] > 1e-6 ? echoBands[name] / refBands[name] : 0;
    bandResponseDb[name] = broadbandGain > 1e-6 && g > 0 ? db(g / broadbandGain) : null;
  }

  const selfEchoSilent = replaySelfEcho(sRef, sMic, playStart);
  const sileroSilent = sileroStrictRatio(sMic, playStart + 0.5, playEnd);

  let talk = null;
  const talkMicPath = path.join(dir, prefix + '-talk-mic.wav');
  if (fs.existsSync(talkMicPath)) {
    const tMic = readWave(talkMicPath).samples,
      tRef = readWave(path.join(dir, prefix + '-talk-ref.wav')).samples,
      tPlayStart = metaPass.talk?.playStartSec ?? 1.0,
      tPlayEnd = Math.min(tMic.length / RATE, tPlayStart + (metaPass.talk?.playDurSec ?? playDur));
    const talkRms = rmsSlice(tMic, (tPlayStart + 1.5) * RATE, tPlayEnd * RATE),
      talkPeak = peakSlice(tMic, (tPlayStart + 1.5) * RATE, tPlayEnd * RATE),
      talkBands = bandRms(tMic, (tPlayStart + 1.5) * RATE, tPlayEnd * RATE),
      talkVsEchoBandDb = {};
    for (const [name] of BANDS)
      talkVsEchoBandDb[name] = echoBands[name] > 1e-6 ? db(talkBands[name] / echoBands[name]) : null;
    talk = {
      rms: round(talkRms, 4),
      peak: round(talkPeak, 4),
      talkToEchoRatio: echoRms > 1e-5 ? round(talkRms / echoRms, 2) : null,
      talkVsEchoBandDb,
      selfEcho: replaySelfEcho(tRef, tMic, tPlayStart),
      sileroStrictRatio: sileroStrictRatio(tMic, tPlayStart + 1.5, tPlayEnd)
    };
  }

  return {
    capture: {
      communicationsAccepted: metaPass.silent.communicationsAccepted ?? null,
      rawAccepted: metaPass.silent.rawAccepted ?? null,
      loopbackMode: metaPass.silent.loopbackMode ?? null,
      loopbackActive: loopActive,
      micDrops: metaPass.silent.micDrops ?? null
    },
    levels: {
      roomNoiseRms: round(noiseRms, 5),
      roomNoiseDb: db(noiseRms),
      echoRms: round(echoRms, 4),
      echoPeak: round(echoPeak, 4),
      echoToNoiseDb: noiseRms > 1e-6 ? db(echoRms / noiseRms) : null,
      broadbandEchoGain: round(broadbandGain, 3)
    },
    timingAndLinearity: {
      renderedRefEnv: refEnv,
      loopbackEnv: loopEnv,
      loopbackWaveform: waveAll,
      firstHalfLagMs: waveFirst?.lagMs ?? null,
      secondHalfLagMs: waveSecond?.lagMs ?? null,
      estimatedDriftPpm: driftPpm
    },
    bandResponseRelBroadbandDb: bandResponseDb,
    selfEchoSilent,
    sileroStrictSilentRatio: sileroSilent,
    talk
  };
}

// Reconstructs a QPC-aligned 16 kHz timeline for mic and loopback packets.
function alignQpcStreams(micPackets, loopPackets) {
  let totalMic = 0;
  for (const p of micPackets) totalMic += p.samples.length;
  const mic = new Float32Array(totalMic),
    loop = new Float32Array(totalMic);
  if (!totalMic) return { mic, loop, originQpc: 0n, micDrops: 0 };
  const originQpc = micPackets[0].qpc100ns;
  let off = 0,
    micDrops = 0,
    prevEndQpc = null;
  for (const p of micPackets) {
    if (prevEndQpc !== null && p.qpc100ns > 0n) {
      const gapMs = Number(p.qpc100ns - prevEndQpc) / 10000;
      if (gapMs > 15) micDrops++;
    }
    mic.set(p.samples, off);
    off += p.samples.length;
    if (p.qpc100ns > 0n) prevEndQpc = p.qpc100ns + BigInt(Math.round((p.samples.length / RATE) * 1e7));
  }
  for (const p of loopPackets) {
    if (!p.samples.length || p.qpc100ns === 0n) continue;
    const samplePos = Math.round((Number(p.qpc100ns - originQpc) / 1e7) * RATE);
    for (let i = 0; i < p.samples.length; i++) {
      const idx = samplePos + i;
      if (idx >= 0 && idx < loop.length) loop[idx] = p.samples[i];
    }
  }
  return { mic, loop, originQpc, micDrops };
}

// WASAPI mic + loopback capture with hardware QPC timestamps (Windows-only, lazy-loaded when recording).
function createWasapiRecorder() {
  const k = require('koffi'),
    ole = k.load('ole32.dll');
  const GUID = k.struct('DIAG_GUID', { a: 'uint32', b: 'uint16', c: 'uint16', d: k.array('uint8', 8) });
  const WFX = k.struct('DIAG_WFX', {
    tag: 'uint16',
    channels: 'uint16',
    rate: 'uint32',
    byteRate: 'uint32',
    align: 'uint16',
    bits: 'uint16',
    extra: 'uint16'
  });
  const PROPS = k.struct('DIAG_PROPS', { size: 'uint32', offload: 'int32', category: 'int32', options: 'int32' });
  const P = {
    getDefault: k.proto('int __stdcall DIAG_GetDefault(void *self, int flow, int role, _Out_ void **device)'),
    activate: k.proto(
      'int __stdcall DIAG_Activate(void *self, DIAG_GUID *iid, uint32 context, void *params, _Out_ void **out)'
    ),
    initialize: k.proto(
      'int __stdcall DIAG_Initialize(void *self, int mode, uint32 flags, int64 duration, int64 period, DIAG_WFX *format, void *session)'
    ),
    initializePtr: k.proto(
      'int __stdcall DIAG_InitializePtr(void *self, int mode, uint32 flags, int64 duration, int64 period, void *format, void *session)'
    ),
    getMixFormat: k.proto('int __stdcall DIAG_GetMixFormat(void *self, _Out_ void **format)'),
    count: k.proto('int __stdcall DIAG_Count(void *self, _Out_ uint32 *value)'),
    getService: k.proto('int __stdcall DIAG_GetService(void *self, DIAG_GUID *iid, _Out_ void **out)'),
    simple: k.proto('int __stdcall DIAG_Simple(void *self)'),
    captureGetQpc: k.proto(
      'int __stdcall DIAG_CaptureGetQpc(void *self, _Out_ void **data, _Out_ uint32 *frames, _Out_ uint32 *flags, _Out_ uint64 *position, _Out_ uint64 *qpc)'
    ),
    captureRelease: k.proto('int __stdcall DIAG_CaptureRelease(void *self, uint32 frames)'),
    release: k.proto('uint32 __stdcall DIAG_Release(void *self)'),
    query: k.proto('int __stdcall DIAG_Query(void *self, DIAG_GUID *iid, _Out_ void **out)'),
    setProperties: k.proto('int __stdcall DIAG_SetProperties(void *self, DIAG_PROPS *props)'),
    setDucking: k.proto('int __stdcall DIAG_SetDucking(void *self, int optOut)')
  };
  const fn = {
    coInit: ole.func('int __stdcall CoInitializeEx(void *reserved, uint32 model)'),
    create: ole.func('__stdcall', 'CoCreateInstance', 'int', [
      k.pointer(GUID),
      'void *',
      'uint32',
      k.pointer(GUID),
      k.out(k.pointer('void *'))
    ]),
    free: ole.func('void __stdcall CoTaskMemFree(void *p)')
  };
  const guid = s => {
    const h = s.replace(/[{}-]/g, '');
    return {
      a: parseInt(h.slice(0, 8), 16),
      b: parseInt(h.slice(8, 12), 16),
      c: parseInt(h.slice(12, 16), 16),
      d: [...Array(8)].map((_, i) => parseInt(h.slice(16 + i * 2, 18 + i * 2), 16))
    };
  };
  const IID = {
      enumerator: guid('A95664D2-9614-4F35-A746-DE8DB63617E6'),
      audioClient: guid('1CB9AD4C-DBFA-4c32-B178-C2F568A703B2'),
      audioClient2: guid('726778CD-F60A-4EDA-82DE-E47610CD78AA'),
      capture: guid('C8ADBD64-E71E-48a0-A4DE-185C395CD317'),
      session: guid('F4B1A599-7266-4319-A8CA-E70ACB11E8CD'),
      session2: guid('BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D')
    },
    CLSID_ENUM = guid('BCDE0395-E52F-467C-8E3D-C4579291692E'),
    AUTOCONVERT = 0x80000000 | 0x08000000,
    LOOPBACK = 0x00020000,
    CLSCTX_ALL = 23,
    RENDER = 0,
    CAPTURE = 1,
    SILENT = 2;
  const vtable = (obj, idx) => k.decode(k.decode(obj, 'void *'), idx * k.sizeof('void *'), 'void *');
  const call = (obj, idx, proto, ...args) => k.call(vtable(obj, idx), proto, obj, ...args);
  const release = obj => {
    if (obj) call(obj, 2, P.release);
  };
  const check = (hr, what) => {
    if (hr < 0) throw Error(what + ' failed (WASAPI 0x' + (hr >>> 0).toString(16) + ')');
  };
  const pcmFormat = rate => ({ tag: 1, channels: 1, rate, byteRate: rate * 2, align: 2, bits: 16, extra: 0 });

  fn.coInit(null, 0);
  const enumOut = [null];
  check(fn.create(CLSID_ENUM, null, CLSCTX_ALL, IID.enumerator, enumOut), 'Audio enumerator');
  const enumerator = enumOut[0];

  function openMic({ communications }) {
    const dev = [null];
    check(call(enumerator, 4, P.getDefault, CAPTURE, 0, dev), 'Default mic');
    let client = [null],
      service = [null],
      communicationsAccepted = false,
      rawAccepted = false;
    try {
      if (call(dev[0], 3, P.activate, IID.audioClient2, CLSCTX_ALL, null, client) >= 0 && client[0]) {
        if (communications) {
          communicationsAccepted =
            call(client[0], 16, P.setProperties, { size: k.sizeof(PROPS), offload: 0, category: 3, options: 0 }) >= 0;
        } else {
          // Request RAW capture (AUDCLNT_STREAMOPTIONS_RAW = 1) to bypass OEM APOs if supported by the driver.
          rawAccepted =
            call(client[0], 16, P.setProperties, { size: k.sizeof(PROPS), offload: 0, category: 0, options: 1 }) >= 0;
        }
      }
      if (!client[0]) check(call(dev[0], 3, P.activate, IID.audioClient, CLSCTX_ALL, null, client), 'Activate mic');
      check(call(client[0], 3, P.initialize, 0, AUTOCONVERT, 1000 * 10000, 0, pcmFormat(RATE), null), 'Init mic');
      if (communicationsAccepted) {
        const s1 = [null],
          s2 = [null];
        try {
          if (call(client[0], 14, P.getService, IID.session, s1) >= 0 && s1[0])
            if (call(s1[0], 0, P.query, IID.session2, s2) >= 0 && s2[0]) call(s2[0], 16, P.setDucking, 1);
        } catch {
        } finally {
          release(s2[0]);
          release(s1[0]);
        }
      }
      check(call(client[0], 14, P.getService, IID.capture, service), 'Mic capture service');
      return {
        client: client[0],
        service: service[0],
        format: { rate: RATE, channels: 1, isFloat: false, bits: 16, blockAlign: 2 },
        communicationsAccepted,
        rawAccepted
      };
    } catch (e) {
      release(service[0]);
      release(client[0]);
      throw e;
    } finally {
      release(dev[0]);
    }
  }

  function openLoopback() {
    const dev = [null];
    check(call(enumerator, 4, P.getDefault, RENDER, 0, dev), 'Default render device');
    let client = [null],
      service = [null];
    try {
      check(call(dev[0], 3, P.activate, IID.audioClient, CLSCTX_ALL, null, client), 'Activate loopback');
      let format = { rate: RATE, channels: 1, isFloat: false, bits: 16, blockAlign: 2 },
        mode = 'autoconvert-16k-pcm16';
      const hrAuto = call(
        client[0],
        3,
        P.initialize,
        0,
        AUTOCONVERT | LOOPBACK,
        1000 * 10000,
        0,
        pcmFormat(RATE),
        null
      );
      if (hrAuto < 0) {
        // Fallback: native mix format + software downmix/resample to 16 kHz mono.
        release(client[0]);
        client = [null];
        check(call(dev[0], 3, P.activate, IID.audioClient, CLSCTX_ALL, null, client), 'Re-activate loopback');
        const fmtPtr = [null];
        check(call(client[0], 8, P.getMixFormat, fmtPtr), 'GetMixFormat');
        try {
          const raw = Buffer.from(k.view(fmtPtr[0], 40));
          const tag = raw.readUInt16LE(0),
            channels = raw.readUInt16LE(2),
            rate = raw.readUInt32LE(4),
            blockAlign = raw.readUInt16LE(12),
            bits = raw.readUInt16LE(14),
            subTag = tag === 0xfffe ? raw.readUInt32LE(24) : tag;
          format = { rate, channels, isFloat: subTag === 3, bits, blockAlign };
          mode = `mix-${rate}Hz-${channels}ch-${format.isFloat ? 'f32' : 'pcm' + bits}`;
          check(
            call(client[0], 3, P.initializePtr, 0, LOOPBACK, 1000 * 10000, 0, fmtPtr[0], null),
            'Init loopback mix'
          );
        } finally {
          fn.free(fmtPtr[0]);
        }
      }
      check(call(client[0], 14, P.getService, IID.capture, service), 'Loopback capture service');
      return { client: client[0], service: service[0], format, mode };
    } catch (e) {
      release(service[0]);
      release(client[0]);
      return { error: e.message, mode: 'unavailable' };
    } finally {
      release(dev[0]);
    }
  }

  function drainStream(s, packets) {
    if (!s?.service) return;
    const { rate, channels, isFloat, bits, blockAlign } = s.format;
    for (;;) {
      const nextSize = [0];
      check(call(s.service, 5, P.count, nextSize), 'GetNextPacketSize');
      if (!nextSize[0]) return;
      const data = [null],
        frames = [0],
        flags = [0],
        pos = [0n],
        qpc = [0n];
      check(call(s.service, 3, P.captureGetQpc, data, frames, flags, pos, qpc), 'GetBuffer');
      const n = frames[0],
        bytes = n * blockAlign;
      let mono = new Float32Array(n);
      if (!(flags[0] & SILENT) && bytes > 0) {
        const buf = Buffer.from(k.view(data[0], bytes));
        for (let i = 0; i < n; i++) {
          let sum = 0;
          for (let ch = 0; ch < channels; ch++) {
            const o = i * blockAlign + ch * (bits / 8);
            if (isFloat && bits === 32) sum += buf.readFloatLE(o);
            else if (bits === 16) sum += buf.readInt16LE(o) / 32768;
            else if (bits === 32) sum += buf.readInt32LE(o) / 2147483648;
          }
          mono[i] = sum / Math.max(1, channels);
        }
      }
      check(call(s.service, 4, P.captureRelease, n), 'ReleaseBuffer');
      if (n > 0) {
        const samples = rate === RATE ? mono : resampleLinear(mono, rate, RATE);
        packets.push({ samples, qpc100ns: BigInt(qpc[0]), wallMs: Date.now(), silent: !!(flags[0] & SILENT) });
      }
    }
  }

  function closeStream(s) {
    if (!s?.client) return;
    try {
      call(s.client, 11, P.simple);
    } catch {}
    release(s.service);
    release(s.client);
  }

  return {
    start({ communications }) {
      const mic = openMic({ communications }),
        loop = openLoopback();
      const micPackets = [],
        loopPackets = [];
      check(call(mic.client, 10, P.simple), 'Start mic');
      if (loop.client) {
        try {
          check(call(loop.client, 10, P.simple), 'Start loopback');
        } catch (e) {
          closeStream(loop);
          loop.client = null;
          loop.service = null;
          loop.mode = 'start-failed: ' + e.message;
        }
      }
      const timer = setInterval(() => {
        try {
          drainStream(mic, micPackets);
          if (loop.client) drainStream(loop, loopPackets);
        } catch {}
      }, 10);
      return {
        communicationsAccepted: mic.communicationsAccepted,
        rawAccepted: mic.rawAccepted,
        loopbackMode: loop.mode,
        stop() {
          clearInterval(timer);
          try {
            drainStream(mic, micPackets);
            if (loop.client) drainStream(loop, loopPackets);
          } catch {}
          closeStream(mic);
          closeStream(loop);
          return { micPackets, loopPackets };
        }
      };
    },
    close() {
      release(enumerator);
    }
  };
}

function formatSummary(summary) {
  const lines = ['\n================ CONFAB ECHO DIAGNOSTIC REPORT ================'];
  lines.push(`Platform: ${summary.platform} | Node: ${summary.node} | Saved: ${summary.dir}`);
  for (const [label, p] of Object.entries(summary.passes)) {
    lines.push(`\n--- PASS: ${label.toUpperCase()} ---`);
    lines.push(
      `Capture: commAccepted=${p.capture.communicationsAccepted} rawAccepted=${p.capture.rawAccepted} ` +
        `loopback=${p.capture.loopbackMode} (active=${p.capture.loopbackActive}) micDrops=${p.capture.micDrops}`
    );
    lines.push(
      `Levels:  roomNoise=${p.levels.roomNoiseRms} (${p.levels.roomNoiseDb} dBFS) | ` +
        `echo=${p.levels.echoRms} (peak ${p.levels.echoPeak}, +${p.levels.echoToNoiseDb} dB over noise, gain=${p.levels.broadbandEchoGain})`
    );
    const tl = p.timingAndLinearity;
    lines.push(
      `Timing:  renderedRef env lag=${tl.renderedRefEnv.lagMs}ms (r=${tl.renderedRefEnv.r}) | ` +
        `loopback env lag=${tl.loopbackEnv ? tl.loopbackEnv.lagMs + 'ms (r=' + tl.loopbackEnv.r + ')' : 'n/a'}`
    );
    if (tl.loopbackWaveform) {
      lines.push(
        `Linear:  loopback waveform lag=${tl.loopbackWaveform.lagMs}ms (r_wave=${tl.loopbackWaveform.r}) | ` +
          `1stHalf=${tl.firstHalfLagMs}ms 2ndHalf=${tl.secondHalfLagMs}ms drift=${tl.estimatedDriftPpm} ppm`
      );
    }
    const bandStr = Object.entries(p.bandResponseRelBroadbandDb)
      .map(([k, v]) => `${k}:${v === null ? 'n/a' : (v >= 0 ? '+' : '') + v + 'dB'}`)
      .join('  ');
    lines.push(`Bands (rel broadband): ${bandStr}`);
    const se = p.selfEchoSilent;
    lines.push(
      `SelfEcho (silent): delay=${se.status.delayMs}ms gain=${se.status.gain} r=${se.status.correlation} lift=${se.status.echoLift} speakerEcho=${se.status.speakerEcho} unsure=${se.status.unsure} ` +
        `| falseTrigger=${se.firstVoicedSec !== null ? 'YES @ ' + se.firstVoicedSec + 's' : 'no'} maxW(2x)=${se.maxFrames20x} maxW(1.6x)=${se.maxFrames16x} ` +
        `| SileroStrict=${p.sileroStrictSilentRatio}`
    );
    if (p.talk) {
      const t = p.talk,
        tb = Object.entries(t.talkVsEchoBandDb)
          .map(([k, v]) => `${k}:${v === null ? 'n/a' : (v >= 0 ? '+' : '') + v + 'dB'}`)
          .join('  ');
      lines.push(
        `Talk over echo: rms=${t.rms} peak=${t.peak} (${t.talkToEchoRatio}x echo) | ` +
          `SelfEcho=${t.selfEcho.firstVoicedSec !== null ? 'TRIGGERED @ ' + t.selfEcho.firstVoicedSec + 's' : 'NO TRIGGER'} ` +
          `maxW(2x)=${t.selfEcho.maxFrames20x} maxW(1.6x)=${t.selfEcho.maxFrames16x} | SileroStrict=${t.sileroStrictRatio}`
      );
      lines.push(`Talk/Echo SNR by band: ${tb}`);
    }
  }
  lines.push('===============================================================\n');
  return lines.join('\n');
}

async function runInteractive() {
  const args = process.argv.slice(2);
  const analyzeIdx = args.indexOf('--analyze');
  if (analyzeIdx >= 0 && args[analyzeIdx + 1]) {
    const dir = path.resolve(args[analyzeIdx + 1]),
      meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    const passes = {};
    for (const name of Object.keys(meta.passes)) passes[name] = analyzePass(dir, name, meta.passes[name]);
    const summary = { platform: meta.platform, node: meta.node, dir, passes };
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(formatSummary(summary));
    return;
  }

  const passIdx = args.indexOf('--pass'),
    selected = passIdx >= 0 && ['comm', 'raw'].includes(args[passIdx + 1]) ? [args[passIdx + 1]] : ['comm', 'raw'];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19),
    dir = path.join(OUT_ROOT, 'echo-diag-' + stamp);
  fs.mkdirSync(dir, { recursive: true });

  console.log('Synthesizing test speech clip with local Piper TTS...');
  const { createTTS, generate } = require('../src/speech.cjs'),
    { WasapiAudio } = require('../src/pc/wasapi-audio.cjs');
  const tts = createTTS(path.join(ROOT, 'assets', 'models'), 4),
    clip = generate(tts, TEST_TEXT, { sid: 0, speed: 1, silenceScale: 0.2 }),
    playPcm = floatToPcm16(clip.samples),
    ref16k = resampleLinear(clip.samples, clip.sampleRate, RATE),
    playDurSec = clip.samples.length / clip.sampleRate;
  console.log(`Prepared ${playDurSec.toFixed(1)} s Piper clip (${clip.sampleRate} Hz).`);
  console.log('Pause Confab first (tray > Pause hotkeys) so it does not compete for the microphone.');
  console.log('Output folder (git-ignored): ' + dir + '\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout }),
    ask = q => new Promise(r => rl.question(q, r)),
    sleep = ms => new Promise(r => setTimeout(r, ms));
  const player = new WasapiAudio(),
    recorder = createWasapiRecorder();
  const meta = {
    platform: `${os.platform()} ${os.release()}`,
    node: process.version,
    clipRate: clip.sampleRate,
    playDurSec,
    passes: {}
  };

  async function recordTake(prefix, kind, { communications, leadSec, tailSec }) {
    const rec = recorder.start({ communications }),
      micStartWallMs = Date.now();
    await sleep(leadSec * 1000);
    const playStartWallMs = Date.now();
    await player.play(playPcm, clip.sampleRate);
    const playEndWallMs = Date.now();
    await sleep(tailSec * 1000);
    const { micPackets, loopPackets } = rec.stop();
    const { mic, loop, micDrops } = alignQpcStreams(micPackets, loopPackets);
    const playStartSec = (playStartWallMs - micStartWallMs) / 1000,
      refAligned = new Float32Array(mic.length),
      startSample = Math.max(0, Math.round(playStartSec * RATE));
    for (let i = 0; i < ref16k.length && startSample + i < refAligned.length; i++)
      refAligned[startSample + i] = ref16k[i];
    fs.writeFileSync(path.join(dir, `${prefix}-${kind}-mic.wav`), encodeFloatWave(mic, RATE));
    fs.writeFileSync(path.join(dir, `${prefix}-${kind}-loopback.wav`), encodeFloatWave(loop, RATE));
    fs.writeFileSync(path.join(dir, `${prefix}-${kind}-ref.wav`), encodeFloatWave(refAligned, RATE));
    return {
      communicationsAccepted: rec.communicationsAccepted,
      rawAccepted: rec.rawAccepted,
      loopbackMode: rec.loopbackMode,
      micDrops,
      playStartSec: round(playStartSec, 3),
      playDurSec: round((playEndWallMs - playStartWallMs) / 1000, 3),
      micPackets: micPackets.length,
      loopPackets: loopPackets.length
    };
  }

  try {
    for (let idx = 0; idx < selected.length; idx++) {
      const name = selected[idx],
        communications = name === 'comm',
        label = communications ? 'Windows communications mode (current Confab)' : 'Raw microphone mode (no OS AEC)';
      console.log(`\n[Pass ${idx + 1}/${selected.length}: ${label}]`);
      await ask('  1) Stay SILENT while Confab plays (~14 s). Press Enter to start... ');
      console.log('     Recording 2 s room silence, then playing...');
      const silent = await recordTake(name, 'silent', { communications, leadSec: 2, tailSec: 1 });
      console.log(
        `     Done (${silent.micPackets} mic / ${silent.loopPackets} loopback packets, ${silent.loopbackMode}).`
      );
      await ask(
        '  2) Interrupt test: wait ~2 s after speech starts, then say "no", "yes", "wait" (1 s apart) and a short normal sentence. Press Enter to start... '
      );
      console.log('     Playing — interrupt naturally at your comfortable volume...');
      const talk = await recordTake(name, 'talk', { communications, leadSec: 1, tailSec: 1 });
      console.log('     Done.');
      meta.passes[name] = { silent, talk };
    }
  } finally {
    rl.close();
    recorder.close();
    await player.close();
  }

  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  const passes = {};
  for (const name of Object.keys(meta.passes)) passes[name] = analyzePass(dir, name, meta.passes[name]);
  const summary = { platform: meta.platform, node: meta.node, dir, passes };
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(formatSummary(summary));
  console.log('Summary JSON saved to: ' + path.join(dir, 'summary.json'));
}

module.exports = { analyzePass, alignQpcStreams, envelopeCorrelation, waveformCorrelation, bandRms, formatSummary };
if (require.main === module) {
  runInteractive().catch(e => {
    console.error('Echo diagnostic failed:', e.message || e);
    process.exit(1);
  });
}
