'use strict';
// Bounded silence margins for short final utterances; captured PCM is never mutated.
// Parakeet TDT loses alignment and hallucinates repeated tokens when short clips are wrapped
// in long leading/trailing silence (e.g. 0.75 s VAD pre-speech + 0.5 s trailing silence + extra
// padding). When VAD timing is present, excess non-speech at the edges is trimmed down to tight
// margins (0.20 s leading, 0.25 s trailing), while clips with little or no edge silence (e.g.
// speaking immediately or stopping right after the last syllable) are padded up to those margins.
const SAMPLE_RATE = 16000;
const LEADING_SECONDS = 0.2;
const TRAILING_SECONDS = 0.35;
const MAX_SECONDS = 8;
const FRAME_SAMPLES = 320; // 20 ms at 16 kHz
const MIN_CORE_AFTER_ONSET = 1600; // 100 ms floor so speech core is never collapsed

const PARAKEET_TDT = new Set(['tdt-v2', 'tdt-v3']);

function policy(env = process.env) {
  return {
    enabled:
      PARAKEET_TDT.has(env.CONFAB_ASR || 'tdt-v2') &&
      env.VOICE_MANUAL_ROUTING === '1' &&
      env.CONFAB_COMPARE !== '1' &&
      env.VOICE_SHORT_PHRASE_PADDING !== '0',
    leadingSeconds: LEADING_SECONDS,
    trailingSeconds: TRAILING_SECONDS,
    maxSeconds: MAX_SECONDS
  };
}

function prepare(samples, { env = process.env, preview = false, timing } = {}) {
  const settings = policy(env);
  if (
    !settings.enabled ||
    preview ||
    timing?.overlapSeconds > 0 ||
    timing?.reason === 'length-limit' ||
    !samples.length ||
    samples.length > MAX_SECONDS * SAMPLE_RATE
  ) {
    return { samples };
  }

  const targetLead = Math.round(LEADING_SECONDS * SAMPLE_RATE);
  const targetTrail = Math.round(TRAILING_SECONDS * SAMPLE_RATE);
  let leadingTrimSamples = 0;
  let trailingTrimSamples = 0;
  let leadingSamples = targetLead;
  let trailingSamples = targetTrail;

  let onsetSamples = null;
  if (timing?.parts?.length && Number.isFinite(timing.start) && Number.isFinite(timing.parts[0].nativeStart)) {
    onsetSamples = Math.max(
      0,
      Math.min(samples.length, Math.round((timing.parts[0].nativeStart - timing.start) * SAMPLE_RATE))
    );
    if (onsetSamples > targetLead) {
      leadingTrimSamples = Math.min(samples.length - 1, onsetSamples - targetLead);
      leadingSamples = 0;
    } else {
      leadingSamples = targetLead - onsetSamples;
    }
  }

  let endIdx = samples.length;
  if (timing) {
    let peak = 0;
    for (let i = leadingTrimSamples; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    if (peak > 0) {
      let noiseRms = 0;
      if (leadingTrimSamples >= FRAME_SAMPLES) {
        let sum = 0;
        for (let i = 0; i < leadingTrimSamples; i++) sum += samples[i] * samples[i];
        noiseRms = Math.sqrt(sum / leadingTrimSamples);
      }
      const threshold = Math.max(0.004, peak * 0.03, noiseRms * 2.5);
      let lastActive = samples.length;
      for (let pos = samples.length; pos > leadingTrimSamples; pos -= FRAME_SAMPLES) {
        const from = Math.max(leadingTrimSamples, pos - FRAME_SAMPLES);
        let sum = 0;
        for (let i = from; i < pos; i++) sum += samples[i] * samples[i];
        if (Math.sqrt(sum / (pos - from)) >= threshold) {
          lastActive = pos;
          break;
        }
        lastActive = from;
      }
      const minEnd = Math.min(
        samples.length,
        (onsetSamples !== null ? onsetSamples : leadingTrimSamples) + MIN_CORE_AFTER_ONSET
      );
      lastActive = Math.max(lastActive, minEnd);
      const trailingQuiet = samples.length - lastActive;
      if (trailingQuiet > targetTrail) {
        endIdx = Math.max(leadingTrimSamples + 1, lastActive + targetTrail);
        trailingTrimSamples = samples.length - endIdx;
        trailingSamples = 0;
      } else {
        trailingSamples = targetTrail - trailingQuiet;
      }
    }
  }

  const core =
    leadingTrimSamples > 0 || endIdx < samples.length ? samples.subarray(leadingTrimSamples, endIdx) : samples;
  const padded = new Float32Array(leadingSamples + core.length + trailingSamples);
  padded.set(core, leadingSamples);

  return {
    samples: padded,
    padding: {
      leadingSamples,
      trailingSamples,
      leadingTrimSamples,
      trailingTrimSamples,
      sampleRate: SAMPLE_RATE,
      sourceSamples: samples.length,
      decoderSamples: padded.length,
      sha256: require('node:crypto').createHash('sha256').update(Buffer.from(padded.buffer)).digest('hex')
    }
  };
}

function align(result, padding) {
  if (!padding) return result;
  const offset = (padding.leadingSamples - (padding.leadingTrimSamples || 0)) / padding.sampleRate;
  const end = padding.sourceSamples / padding.sampleRate;
  const clamp = t => Math.max(0, Math.min(end, t - offset));
  // Keep the native result separately. These derived times address captured PCM,
  // so synthetic leading silence or edge trimming cannot shift overlap ownership.
  return {
    ...result,
    timestamps: result.timestamps?.map(clamp),
    durations: result.durations?.map(
      (duration, i) => clamp(result.timestamps?.[i] + duration) - clamp(result.timestamps?.[i])
    )
  };
}

module.exports = { policy, prepare, align };
