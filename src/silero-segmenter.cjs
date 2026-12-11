'use strict';
// Speech segmenter: Silero VAD (assets/models/silero-vad) run by sherpa-onnx. It only marks where speech is; turns,
// pauses and decode windows are decided by context-turns.cjs. Events:
//   {type:'segment', utteranceId, samples, timing:{start,end,nativeStart,onsetMs}}  finished speech, with pre-speech audio
//   {type:'activity', utteranceId, timing:{start,end}, strong}                      speech still going on (keeps a turn open)
// With `interruptThreshold`, a second detector runs at that threshold: `strong` says whether it hears speech too (voice
// mode stops a reply only then).
// Times are seconds since this segmenter started; samples are exact slices of the input.
const path = require('node:path');
const { PcmWindow } = require('./pcm-window.cjs');
const RATE = 16000;
function createSegmenter(modelRoot, settings = require('./vad-settings.cjs').resolve(), { interruptThreshold } = {}) {
  const sherpa = require('sherpa-onnx-node');
  const { threshold, preSpeechSeconds, minSilenceSeconds } = require('./vad-settings.cjs').resolve(settings);
  const minSpeech = 0.1,
    pre = Math.round(preSpeechSeconds * RATE);
  const config = {
    sileroVad: {
      model: path.join(modelRoot, 'silero-vad', 'silero_vad.onnx'),
      threshold,
      minSilenceDuration: minSilenceSeconds,
      minSpeechDuration: minSpeech,
      maxSpeechDuration: 15,
      windowSize: 512
    },
    sampleRate: RATE,
    debug: false,
    numThreads: 1
  };
  let vad = new sherpa.Vad(config, 60);
  const strictConfig = interruptThreshold
    ? { ...config, sileroVad: { ...config.sileroVad, threshold: interruptThreshold } }
    : null;
  let strict = strictConfig ? new sherpa.Vad(strictConfig, 60) : null;
  const input = new PcmWindow();
  let deliveredEnd = 0,
    nextId = 0,
    openSince = null,
    vadOffset = 0,
    gated = false,
    gateStart = 0;
  function acceptSamples(detector, samples) {
    for (let i = 0; i < samples.length; i += 512)
      detector.acceptWaveform(samples.subarray(i, Math.min(i + 512, samples.length)));
  }
  function drain() {
    const events = [];
    // The strict detector's segments are not needed: only whether it hears speech now.
    while (strict && !strict.isEmpty()) strict.pop();
    while (!vad.isEmpty()) {
      const f = vad.front(false);
      vad.pop();
      const nativeStart = vadOffset + f.start,
        cap = gated ? Math.min(input.end, gateStart) : input.end,
        end = Math.min(cap, nativeStart + f.samples.length);
      if (end <= deliveredEnd) {
        openSince = null;
        continue;
      }
      // Keep audio from before the detected start, but never audio already given to the previous segment.
      const begin = Math.max(input.start, deliveredEnd, nativeStart - pre);
      if (end <= begin) {
        openSince = null;
        continue;
      }
      deliveredEnd = end;
      events.push({
        type: 'segment',
        utteranceId: String(nextId++),
        samples: input.slice(begin, end).buffer,
        timing: {
          start: begin / RATE,
          end: end / RATE,
          nativeStart: nativeStart / RATE,
          onsetMs: Math.max(0, nativeStart - begin) / 16
        }
      });
      openSince = null;
    }
    if (gated) {
      // While playback is gated, capture VAD receives silence so reply echo never opens a turn.
      // The strict detector still monitors live audio and emits gated activity so barge-in can trigger.
      if (strict && strict.isDetected()) {
        events.push({
          type: 'activity',
          utteranceId: 'gate',
          timing: { start: Math.max(input.start, gateStart) / RATE, end: input.end / RATE },
          strong: true,
          gated: true
        });
      }
      return events;
    }
    // sherpa reports a segment's start only when it ends: while speech goes on, report activity from an estimate.
    if (vad.isDetected()) {
      if (openSince === null)
        openSince = Math.max(deliveredEnd, input.end - Math.round((minSpeech + 0.1) * RATE) - pre);
      events.push({
        type: 'activity',
        utteranceId: String(nextId),
        timing: { start: Math.max(input.start, openSince) / RATE, end: input.end / RATE },
        ...(strict ? { strong: strict.isDetected() } : {})
      });
    }
    return events;
  }
  return {
    push(samples) {
      input.push(samples);
      acceptSamples(vad, gated ? new Float32Array(samples.length) : samples);
      if (strict) acceptSamples(strict, samples);
      return drain();
    },
    // Gates capture VAD off during reply playback while keeping the sample timeline and strict barge-in detector live.
    // On normal un-gate, deliveredEnd advances to input.end so pre-speech cannot reach back into the reply's tail.
    // On barge-in un-gate, capture VAD resets at replayStart and replays the pre-roll from PcmWindow with exact offsets.
    setGate(active, { bargeIn = false, prerollSeconds = 0.7 } = {}) {
      const next = active === true;
      if (next === gated) return [];
      if (next) {
        gated = true;
        gateStart = input.end;
        openSince = null;
        return [];
      }
      gated = false;
      openSince = null;
      if (!bargeIn) {
        deliveredEnd = Math.max(deliveredEnd, input.end);
        vad.reset();
        vadOffset = input.end;
        return [{ type: 'gate-open' }];
      }
      const preroll = Number.isFinite(prerollSeconds) && prerollSeconds > 0 ? Math.round(prerollSeconds * RATE) : 0,
        replayStart = Math.max(input.start, deliveredEnd, gateStart, input.end - preroll);
      deliveredEnd = Math.max(deliveredEnd, replayStart);
      vad.reset();
      vadOffset = replayStart;
      if (replayStart < input.end) acceptSamples(vad, input.slice(replayStart, input.end));
      return [{ type: 'gate-open' }, ...drain()];
    },
    flush() {
      vad.flush();
      strict?.flush();
      return drain().filter(e => e.type === 'segment');
    },
    reset() {
      vad = new sherpa.Vad(config, 60);
      if (strict) strict = new sherpa.Vad(strictConfig, 60);
      input.reset();
      deliveredEnd = 0;
      nextId = 0;
      openSince = null;
      vadOffset = 0;
      gated = false;
      gateStart = 0;
    },
    close() {
      vad = null;
      strict = null;
    }
  };
}
module.exports = { createSegmenter };
