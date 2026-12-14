'use strict';
// Voice mode's self-recognition: telling the user's voice from Confab's own reply coming back through the microphone.
// Confab knows exactly what it plays, so it does not need a profile of its voice. It keeps the loudness of its own
// output over time (20 ms frames) and learns, from the start of each reply, how long that sound takes to come back
// into the microphone (delay) and how loud it arrives (gain). A microphone frame counts as the user only when it is
// clearly louder than the echo the playback predicts for that moment, and louder than the room's background. Barge-in
// needs enough such frames in a short window (VoiceMeter.voiced).
//
// - FRAME_MS: loudness frame length, for the microphone and the output alike.
// - CALIBRATE_MS: at the start of each reply, frames are used to learn delay and gain and never count as the user.
//   Delay and gain are kept from reply to reply; each reply refreshes them (the volume may have changed).
// - DELAYS_MS: echo delays tried (output handed over -> heard by the microphone), up to MAX_DELAY_MS (1 s: measured
//   delays on laptop speakers reach ~460 ms before buffering jitter).
// - SPREAD_MS: the prediction for a moment is the loudest output frame within this distance of the delayed time, so
//   small timing jitter between playback and capture does not make echo look unexplained.
// - ECHO_MARGIN: a frame is the user only when it is at least this many times the predicted echo.
// - TAIL_MS: after the last output frame, echo (room reverberation, buffered audio) is still predicted this long.
// - MIN_CALIBRATION_FRAMES: loud output frames needed to learn delay and gain; with fewer, the previous values stay.
const FRAME_MS = 20,
  CALIBRATE_MS = 600,
  MAX_DELAY_MS = 1000,
  DELAYS_MS = Array.from({ length: MAX_DELAY_MS / 20 + 1 }, (_, i) => i * 20),
  SHORT_MARGIN_MS = 200,
  DELAY_SHIFT_MAX_MS = 100,
  GAIN_OUTLIER_RATIO = 3,
  SPREAD_MS = 20,
  ECHO_MARGIN = 2,
  TAIL_MS = 300,
  MIN_CALIBRATION_FRAMES = 12;
// - GAIN_PERCENTILE: the echo's gain is this percentile of microphone/output ratios where the output is loud. The
//   median learnt it 25-30% low for some replies, so the loud end of a syllable could look like the user (4 of 120
//   simulated replies interrupted themselves); 0.65 removed that (0 of 360) with no slower interruptions.
// - AUDIBLE_RMS / AUDIBLE_TAIL_MS: output louder than this can be heard, and its reverberation lasts this much longer
//   (SelfEcho.audible).
// - SURE_CORRELATION: below this the learnt echo does not follow what was played, so loudness cannot tell it from the
//   user (SelfEcho.sure): headphones, or Windows' echo cancelling silencing the start of a reply and leaking later.
// - SPEAKER_ECHO_GAIN / SPEAKER_ECHO_CORRELATION / SPEAKER_ECHO_LIFT: minimum learnt acoustic coupling (gain,
//   correlation, and mic level lift during loud playback vs quiet room) that distinguishes speakers from
//   earphones/headphones (SelfEcho.hasSpeakerEcho), used to keep barge-in clean on speakers without affecting earphones.
const HISTORY_MS = 10000,
  GAIN_PERCENTILE = 0.65,
  DELAY_TIE = 0.05,
  AUDIBLE_RMS = 0.01,
  AUDIBLE_TAIL_MS = 200,
  SURE_CORRELATION = 0.6,
  SPEAKER_ECHO_GAIN = 0.03,
  SPEAKER_ECHO_CORRELATION = 0.25,
  SPEAKER_ECHO_LIFT = 1.5;
function rmsFrames(pcm, rate, ms = FRAME_MS) {
  const per = Math.max(1, Math.round((rate * ms) / 1000)),
    out = [];
  for (let off = 0; off + 1 < pcm.length; off += per * 2) {
    const end = Math.min(pcm.length, off + per * 2);
    let s = 0,
      n = 0;
    for (let i = off; i + 1 < end; i += 2) {
      const v = pcm.readInt16LE(i) / 32768;
      s += v * v;
      n++;
    }
    out.push({ rms: Math.sqrt(s / n), ms: (n / rate) * 1000 });
  }
  return out;
}
class SelfEcho {
  constructor({ clock = Date.now } = {}) {
    this.clock = clock;
    this.out = [];
    this.end = 0;
    this.gain = null;
    this.delayMs = null;
    this.correlation = null;
    this.echoLift = null;
    this.unsure = false;
    this.replyFrom = null;
    this.mic = [];
    this.calibration = null;
    this.calibrations = 0;
  }
  // A reply starts playing: its first CALIBRATE_MS teach delay and gain. Once a delay is known with a good fit, later
  // replies use a shorter window (CALIBRATE_MS + delay + SHORT_MARGIN_MS); a poor fit brings back the full window.
  startReply() {
    const now = this.clock();
    this.replyFrom = now;
    this.unsure = false;
    const short = this.sure() && this.delayMs !== null,
      delayBudget = short ? Math.min(MAX_DELAY_MS, this.delayMs + SHORT_MARGIN_MS) : MAX_DELAY_MS;
    this.calibration = { from: now, until: now + CALIBRATE_MS + delayBudget, short };
  }
  // Playback actually began `deltaMs` later than `startReply()` / `play()` stamped on the main thread (for example
  // waiting behind a queued cue or opening a WASAPI render stream): shift the current reply's timeline forward to match.
  shiftReply(deltaMs) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0 || this.replyFrom === null) return;
    for (const f of this.out) if (f.t >= this.replyFrom) f.t += deltaMs;
    if (this.end >= this.replyFrom) this.end += deltaMs;
    if (this.calibration && this.calibration.from === this.replyFrom) {
      this.calibration.from += deltaMs;
      this.calibration.until += deltaMs;
    }
    this.replyFrom += deltaMs;
  }
  // Output PCM16 mono at `rate` handed to the speakers now. It plays after what is already queued.
  play(pcm, rate) {
    const now = this.clock();
    let t = Math.max(now, this.end);
    for (const f of rmsFrames(pcm, rate)) {
      this.out.push({ t, rms: f.rms });
      t += f.ms;
    }
    this.end = t;
    this.trim(now);
  }
  // Playback drained normally: no further audio is coming for this reply, so cap any open calibration window
  // instead of letting a short reply ("Done.") keep calibrating into the user's next turn.
  endReply() {
    const now = this.clock();
    this.end = Math.min(this.end, now);
    if (this.calibration && this.calibration.until > now + TAIL_MS) this.calibration.until = now + TAIL_MS;
    this.replyFrom = null;
  }
  // Playback drained normally and its acoustic tail has passed (normal playback gate open): clear leftover output
  // frames so the user's immediate next answer is judged at normal turn sensitivity instead of phantom echo.
  clearTail() {
    this.out = [];
    this.end = 0;
    this.calibration = null;
    this.unsure = false;
    this.replyFrom = null;
  }
  // Playback stopped: queued output that has not played yet will never be heard.
  // When stopped by barge-in, discard any open calibration so the user's interrupting voice never corrupts gain.
  stop({ bargeIn = false } = {}) {
    const now = this.clock();
    this.out = this.out.filter(f => f.t < now);
    this.end = Math.min(this.end, now);
    if (!bargeIn && this.calibration && this.calibration.until > now) this.finishCalibration(now);
    this.calibration = null;
    this.replyFrom = null;
  }
  trim(now) {
    while (this.out.length && this.out[0].t < now - HISTORY_MS) this.out.shift();
    while (this.mic.length && this.mic[0].t < now - HISTORY_MS) this.mic.shift();
  }
  // Loudest output frame around time `t` (ms), the moment heard `delay` ms later.
  output(t) {
    let max = 0;
    for (let i = this.out.length - 1; i >= 0; i--) {
      const f = this.out[i];
      if (f.t + FRAME_MS < t - SPREAD_MS) break;
      if (f.t <= t + SPREAD_MS && f.rms > max) max = f.rms;
    }
    return max;
  }
  // Whether the speakers may be sounding at microphone time `t`.
  sounding(t) {
    const delay = this.unsure || this.delayMs === null ? MAX_DELAY_MS : this.delayMs;
    return this.out.length > 0 && t >= this.out[0].t && t <= this.end + delay + TAIL_MS;
  }
  // Whether the microphone may hear Confab's own sound at time `t`: something was playing then, allowing for its
  // reverberation. Before the echo is learnt, any sound played within the longest delay counts.
  audible(t) {
    if (!this.sounding(t)) return false;
    const delay = this.unsure ? null : this.delayMs,
      from = t - (delay ?? MAX_DELAY_MS) - AUDIBLE_TAIL_MS,
      to = t - (delay ?? 0) + SPREAD_MS;
    for (let i = this.out.length - 1; i >= 0; i--) {
      const f = this.out[i];
      if (f.t + FRAME_MS < from) break;
      if (f.t <= to && f.rms > AUDIBLE_RMS) return true;
    }
    return false;
  }
  // Whether the echo is known well enough for loudness to tell it from the user.
  sure() {
    return !this.unsure && this.gain !== null && this.correlation >= SURE_CORRELATION;
  }
  // Whether Confab hears its own playback coming back through the microphone (speakers, not earphones/headphones).
  // Requires both gain/correlation and a real mic level lift over the quiet room floor (so noisy rooms on earphones
  // stay full-duplex). When no quiet baseline frames were available, falls back to SURE_CORRELATION.
  hasSpeakerEcho() {
    if (this.gain === null || this.gain < SPEAKER_ECHO_GAIN) return false;
    const r = this.correlation ?? 0;
    if (this.echoLift === null) return r >= SURE_CORRELATION;
    return r >= SPEAKER_ECHO_CORRELATION && this.echoLift >= SPEAKER_ECHO_LIFT;
  }
  // Predicted echo at microphone time `t`, or null when it cannot be predicted (not learnt yet).
  predicted(t) {
    if (this.unsure || this.gain === null || this.delayMs === null) return null;
    return this.gain * this.output(t - this.delayMs);
  }
  // One microphone frame (RMS) that ended at time `t`. Returns {echo, user}: echo = playback could explain it.
  // `limit`: the room's background limit from VoiceMeter (a frame below it is never the user).
  hear(t, rms, limit) {
    this.mic.push({ t, rms });
    if (this.calibration && t > this.calibration.until) this.finishCalibration(t);
    if (!this.sounding(t)) {
      this.unsure = false;
      return { echo: false, user: rms >= limit };
    }
    if (this.unsure || (this.calibration && t >= this.calibration.from)) return { echo: true, user: false };
    const p = this.predicted(t);
    if (p === null) return { echo: true, user: false };
    return { echo: true, user: rms >= limit && rms >= ECHO_MARGIN * p };
  }
  // Learns delay and gain from the reply's opening: the delay whose delayed output best follows the microphone's
  // loudness (correlation of log levels over every frame of the window, with pre-reply silence counted as 0), then
  // the gain as the GAIN_PERCENTILE ratio microphone/output where the output is loud.
  finishCalibration(now) {
    const c = this.calibration;
    this.calibration = null;
    if (!c) return;
    const mic = this.mic.filter(f => f.t >= c.from && f.t <= Math.min(now, c.until));
    // If a shortened re-calibration fails and the reply is still playing, extend to the full 1.6 s window on this
    // same reply; if the reply is already too short to extend, mark unsure so the next reply uses the full window.
    const extendOrUnsure = () => {
      if (!c.short) return;
      const fullUntil = c.from + CALIBRATE_MS + MAX_DELAY_MS;
      if (now < fullUntil && this.end > c.from + CALIBRATE_MS) {
        this.calibration = { from: c.from, until: fullUntil, short: false };
      } else {
        this.correlation = 0;
        this.unsure = true;
      }
    };
    if (mic.length < MIN_CALIBRATION_FRAMES) {
      extendOrUnsure();
      return;
    }
    const maxDelay =
      c.short && this.delayMs !== null ? Math.min(MAX_DELAY_MS, this.delayMs + SHORT_MARGIN_MS) : MAX_DELAY_MS;
    const fits = [];
    for (const d of DELAYS_MS) {
      if (d > maxDelay) break;
      const xs = [],
        ys = [];
      let loudFrames = 0;
      for (const f of mic) {
        const o = this.output(f.t - d);
        if (o > 0) loudFrames++;
        xs.push(Math.log(o + 1e-4));
        ys.push(Math.log(f.rms + 1e-4));
      }
      if (loudFrames < MIN_CALIBRATION_FRAMES) continue;
      fits.push({ d, r: correlation(xs, ys) });
    }
    if (!fits.length) {
      extendOrUnsure();
      return;
    }
    // A reply with a steady rhythm fits almost as well one beat late (a syllable every 0.4 s matched at 460 ms when the
    // echo came back after 50 ms). Real echo returns within a fraction of a beat, so the shortest delay that fits within
    // DELAY_TIE of the best one is taken.
    const top = Math.max(...fits.map(f => f.r)),
      best = fits.find(f => f.r >= top - DELAY_TIE);
    // If a shortened re-calibration finds no good fit or a delay shifted by more than DELAY_SHIFT_MAX_MS, extend to
    // the full 1 s delay search on this reply so a device change or opening pause recovers immediately.
    if (c.short && (best.r < SURE_CORRELATION || Math.abs(best.d - this.delayMs) > DELAY_SHIFT_MAX_MS)) {
      extendOrUnsure();
      return;
    }
    const pairs = mic.map(f => ({ m: f.rms, o: this.output(f.t - best.d) })).filter(p => p.o > 0),
      loud = median(pairs.map(p => p.o)),
      loudPairs = pairs.filter(p => p.o >= loud),
      allRatios = loudPairs.map(p => p.m / p.o);
    if (allRatios.length < MIN_CALIBRATION_FRAMES / 2) {
      extendOrUnsure();
      return;
    }
    // Once a gain is known, exclude frames > 3x it (e.g. a brief word during re-calibration), unless fewer than
    // half remain (so turning speaker volume up 3x between replies is still learnt).
    let ratios = allRatios;
    if (this.gain !== null && this.gain > 0) {
      const kept = allRatios.filter(r => r <= GAIN_OUTLIER_RATIO * this.gain);
      if (kept.length >= allRatios.length / 2) ratios = kept;
    }
    const loudMic = median(loudPairs.map(p => p.m)),
      quietPre = this.mic.filter(f => f.t < c.from && f.t >= c.from - 3000 && !this.sounding(f.t)).map(f => f.rms),
      quietIn = mic.filter(f => this.output(f.t - best.d) < AUDIBLE_RMS).map(f => f.rms),
      quiet = quietPre.length >= 10 ? quietPre : [...quietPre, ...quietIn],
      quietMic = quiet.length >= 5 ? median(quiet) : null;
    this.delayMs = best.d;
    this.gain = percentile(ratios, GAIN_PERCENTILE);
    this.correlation = Math.round(best.r * 100) / 100;
    this.echoLift = quietMic === null ? null : quietMic > 1e-5 ? Math.round((loudMic / quietMic) * 100) / 100 : 99;
    this.unsure = false;
    this.calibrations++;
  }
  status() {
    return {
      learnt: this.gain !== null,
      delayMs: this.delayMs,
      gain: this.gain === null ? null : Math.round(this.gain * 1000) / 1000,
      correlation: this.correlation ?? null,
      echoLift: this.echoLift,
      speakerEcho: this.hasSpeakerEcho(),
      unsure: this.unsure,
      calibrations: this.calibrations
    };
  }
}
function percentile(v, p) {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}
function median(v) {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function correlation(x, y) {
  const n = x.length,
    mx = x.reduce((a, b) => a + b, 0) / n,
    my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0,
    sxx = 0,
    syy = 0;
  for (let i = 0; i < n; i++) {
    const a = x[i] - mx,
      b = y[i] - my;
    sxy += a * b;
    sxx += a * a;
    syy += b * b;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

// Whether a stretch of audio has a pitch, as voiced speech does: the strongest normalised autocorrelation at a lag of
// 2.5-12.5 ms (a pitch of 80-400 Hz). A cough, a click, a clap or breath is noise and scores low; a vowel scores high.
const PITCH_MIN_LAG = 40,
  PITCH_MAX_LAG = 200,
  PITCHED = 0.45;
function pitchStrength(x, maxLag = PITCH_MAX_LAG) {
  const n = x.length,
    sq = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) sq[i + 1] = sq[i] + x[i] * x[i];
  let best = 0;
  for (let lag = PITCH_MIN_LAG; lag <= maxLag && lag < n - 40; lag++) {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag];
    const e0 = sq[n - lag],
      e1 = sq[n] - sq[lag];
    if (e0 > 0 && e1 > 0) {
      const r = s / Math.sqrt(e0 * e1);
      if (r > best) best = r;
    }
  }
  return best;
}

// Voice-mode microphone: RMS of each 20 ms frame with the time it ended, and for each frame whether it is the user.
// A frame is the user when it is louder than the room's background (RATIO times the quietest fifth of the frames heard
// while Confab was silent, and at least MIN_RMS), clearly louder than Confab's own echo (SelfEcho), and pitched (its
// last 40 ms have a pitch, see pitchStrength). Barge-in: at least LOUD_FRAMES of the last WINDOW_FRAMES frames are
// the user (about 0.24 s within 0.6 s). Coughs, clicks and claps are mostly unpitched: a stray slice of one may pass
// the pitch test, or a short voiced grunt at a cough's start, but not 0.24 s of it.
// The 40 ms pitch window reaches back one frame, so the first frames of a cough after a voiced grunt borrowed the
// grunt's pitch (a 0.2 s grunt then a cough interrupted 34 of 648 simulated replies). Each frame must also be pitched
// within its own 20 ms (OWN_PITCHED, lags up to OWN_MAX_LAG = 100 Hz): 6 of 648, with no slower interruptions.
//
// How loud the user must be. Someone talking to voice mode speaks up, so quiet sounds and leftover echo are ignored:
// - MIN_RMS: no frame quieter than this is ever the user, however quiet the room.
// - RATIO: to interrupt a reply, a frame must also be this many times the room's background.
// - TURN_RATIO / TURN_FRAMES: a turn is sent only if it has at least TURN_FRAMES (0.08 s) frames of the user, so a short
//   "no" or "stop" counts. These need only TURN_RATIO times the background, so a noisy room does not silence the user.
//   The start of a reply, which never interrupts (CALIBRATE_MS), counts here: it is judged by the echo already learnt.
// - TURN_MIN_RMS: in place of MIN_RMS for a turn, except over echo that is known. A soft voice, or a quiet earphone
//   microphone, must not lose words.
// - BACKGROUND_FRAMES: the background is unknown until this many frames (1 s) were heard; only MIN_RMS applies until
//   then, so someone who talks as soon as voice mode starts is not taken for the room's noise.
// - FRAME_HISTORY: how many frames are remembered for judging turns and their words (10 minutes).
const OWN_PITCHED = 0.35,
  OWN_MAX_LAG = 160;
const LEVEL_HISTORY = 1000,
  WINDOW_FRAMES = 30,
  LOUD_FRAMES = 12,
  RATIO = 3,
  MIN_RMS = 0.015,
  TURN_RATIO = 1.6,
  TURN_MIN_RMS = 0.007,
  TURN_FRAMES = 4,
  BACKGROUND_FRAMES = 50,
  FRAME_HISTORY = 30000,
  PITCH_WINDOW = 640;
// What a remembered frame holds: loud enough to be the user; Confab's own sound may be heard, and is known well enough to
// tell apart (ECHO) or not (UNSURE).
const USER = 1,
  ECHO = 2,
  UNSURE = 4;
class VoiceMeter {
  constructor({ selfEcho = new SelfEcho(), rate = 16000 } = {}) {
    this.selfEcho = selfEcho;
    this.rate = rate;
    this.frame = Math.round((rate * FRAME_MS) / 1000);
    this.quiet = [];
    this.user = [];
    this.loose = [];
    this.frames = [];
    this.calibrating = [];
    this.forgotten = 0;
    this.sum = 0;
    this.n = 0;
    this.recent = new Float32Array(PITCH_WINDOW);
    this.recentAt = 0;
  }
  // The room's background loudness, or 0 while it is unknown.
  background() {
    return this.quiet.length < BACKGROUND_FRAMES ? 0 : percentile(this.quiet, 0.2);
  }
  // Seconds of microphone audio heard so far: the same timeline as the detector's turns.
  seconds() {
    return this.recentAt / this.rate;
  }
  // The last PITCH_WINDOW samples, oldest first.
  window() {
    const w = new Float32Array(PITCH_WINDOW),
      k = this.recentAt % PITCH_WINDOW;
    w.set(this.recent.subarray(k));
    w.set(this.recent.subarray(0, k), PITCH_WINDOW - k);
    return w;
  }
  // Microphone PCM16 that arrived at time `now` (its last sample was captured about then).
  push(pcm, now = this.selfEcho.clock()) {
    const total = pcm.length >> 1;
    for (let i = 0; i < total; i++) {
      const v = pcm.readInt16LE(i * 2) / 32768;
      this.recent[this.recentAt++ % PITCH_WINDOW] = v;
      this.sum += v * v;
      if (++this.n === this.frame) {
        const rms = Math.sqrt(this.sum / this.frame);
        this.sum = 0;
        this.n = 0;
        const t = now - ((total - 1 - i) / this.rate) * 1000,
          background = this.background(),
          prevCalibrations = this.selfEcho.calibrations,
          limit = Math.max(MIN_RMS, RATIO * background),
          heard = this.selfEcho.hear(t, rms, limit);
        if (this.selfEcho.calibrations !== prevCalibrations) {
          // Calibration just finished: if echo is now known with a good fit, reclassify frames from the calibration
          // window against the learnt delay/gain so opening echo frames don't stay marked USER|UNSURE and hide talkedFrom.
          if (this.selfEcho.sure()) {
            for (const e of this.calibrating) {
              const idx = e.index - this.forgotten;
              if (idx < 0 || idx >= this.frames.length) continue;
              const p = this.selfEcho.sounding(e.t) ? this.selfEcho.predicted(e.t) : 0,
                aud = this.selfEcho.audible(e.t),
                kn = aud && this.selfEcho.sure(),
                ld = e.rms >= Math.max(kn ? MIN_RMS : TURN_MIN_RMS, TURN_RATIO * e.background, ECHO_MARGIN * (p || 0));
              this.frames[idx] = (ld && e.pitched ? USER : 0) | (kn ? ECHO : aud ? UNSURE : 0);
            }
          }
          this.calibrating = [];
        } else if (!this.selfEcho.calibration && this.calibrating.length) {
          this.calibrating = [];
        }
        const predicted = this.selfEcho.sounding(t) ? this.selfEcho.predicted(t) : 0,
          audible = this.selfEcho.audible(t),
          known = audible && this.selfEcho.sure(),
          loud =
            rms >= Math.max(known ? MIN_RMS : TURN_MIN_RMS, TURN_RATIO * background, ECHO_MARGIN * (predicted || 0));
        // The pitch is computed only for frames that are loud enough to count, so quiet audio costs nothing.
        const w = loud && this.recentAt >= PITCH_WINDOW ? this.window() : null,
          pitched =
            !!w &&
            pitchStrength(w) >= PITCHED &&
            (OWN_PITCHED <= 0 || pitchStrength(w.subarray(PITCH_WINDOW - this.frame), OWN_MAX_LAG) >= OWN_PITCHED);
        // Only track non-echo, non-user-speech frames in the room background floor so speaking for several seconds
        // does not raise the background estimate and force the user to shout on the next turn or interruption.
        if (!heard.echo && !(loud && pitched)) {
          this.quiet.push(rms);
          if (this.quiet.length > LEVEL_HISTORY) this.quiet.shift();
        }
        this.user.push(heard.user && pitched);
        if (this.user.length > WINDOW_FRAMES) this.user.shift();
        this.loose.push(rms >= limit && pitched);
        if (this.loose.length > WINDOW_FRAMES) this.loose.shift();
        const frameIndex = this.forgotten + this.frames.length;
        this.frames.push((pitched ? USER : 0) | (known ? ECHO : audible ? UNSURE : 0));
        if (this.selfEcho.calibration) this.calibrating.push({ index: frameIndex, t, rms, pitched, background });
        if (this.frames.length > FRAME_HISTORY + 1000) this.forgotten += this.frames.splice(0, 1000).length;
      }
    }
  }
  voiced() {
    return this.user.length >= WINDOW_FRAMES && this.user.filter(Boolean).length >= LOUD_FRAMES;
  }
  // As voiced(), without telling the user from Confab's own echo: a loud, pitched voice, whoever's it is. For speakers
  // whose echo is not known well enough to tell apart (controller-voice.cjs voiceVoiced), where the reply's own echo
  // may then count as the user.
  voicedLoose() {
    return this.loose.length >= WINDOW_FRAMES && this.loose.filter(Boolean).length >= LOUD_FRAMES;
  }
  // The remembered frames between two moments (seconds of microphone audio).
  between(from, to) {
    const second = 1000 / FRAME_MS;
    return this.frames.slice(
      Math.max(0, Math.floor(from * second) - this.forgotten),
      Math.max(0, Math.ceil(to * second) - this.forgotten)
    );
  }
  // Whether only Confab's own sound was heard between two moments, and none of it could be the user.
  onlyEcho(from, to) {
    const frames = this.between(from, to);
    return frames.includes(ECHO) && !frames.some(f => f & USER);
  }
  // Whether Confab's own sound was heard, and known well enough to tell apart, between two moments.
  knownEcho(from, to) {
    return this.between(from, to).some(f => f & ECHO);
  }
  // How many frames between two times are the user.
  userFrames(from, to) {
    return this.between(from, to).filter(f => f & USER).length;
  }
  // When the user started talking, in a stretch with a known echo: the first moment from which TURN_FRAMES of the next
  // 0.3 s are the user. Null when they did not, the echo is not known, or they started while it was not yet known (the
  // echo may then have looked like them).
  talkedFrom(from, to) {
    const frames = this.between(from, to);
    if (!frames.some(f => f & ECHO)) return null;
    const i = frames.findIndex(
      (f, i) => f & USER && frames.slice(i, i + 15).filter(f => f & USER).length >= TURN_FRAMES
    );
    return i < 0 || frames[i] & UNSURE ? null : from + (i * FRAME_MS) / 1000;
  }
  // When the user was last heard, in a stretch with a known echo, or null.
  talkedUntil(from, to) {
    const frames = this.between(from, to),
      i = frames.findLastIndex(f => (f & (USER | UNSURE)) === USER);
    return i < 0 || !frames.some(f => f & ECHO) ? null : from + ((i + 1) * FRAME_MS) / 1000;
  }
  // Whether the user spoke loud enough between two moments (seconds of microphone audio) for it to be a turn. A stretch
  // this meter has not heard cannot be judged and counts as spoken.
  spokeBetween(from, to) {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to > this.seconds()) return true;
    return this.between(from, to).filter(f => f & USER).length >= TURN_FRAMES;
  }
  // Whether the user is speaking now (the last 0.6 s).
  speaking() {
    const now = this.seconds();
    return this.spokeBetween(now - (WINDOW_FRAMES * FRAME_MS) / 1000, now);
  }
}
module.exports = {
  SelfEcho,
  VoiceMeter,
  rmsFrames,
  pitchStrength,
  FRAME_MS,
  CALIBRATE_MS,
  MAX_DELAY_MS,
  TAIL_MS,
  ECHO_MARGIN,
  WINDOW_FRAMES,
  LOUD_FRAMES
};
