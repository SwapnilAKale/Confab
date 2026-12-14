'use strict';
// Pure-JS camera gate (CI-testable without hardware).
// Stage 3: frame timeline in capture-audio seconds, shutter-blocked & no-face live badge states,
// and retroactive startup gating ("no one on screen" -> rejected).
// Stage 4: user-relative facing-the-screen head pose baseline, ±25° yaw / keyboard-friendly pitch cone,
// asymmetric glance-away grace (0 s to start an utterance, 1.5 s mid-utterance), tight spoken-word bounds,
// post-facing face loss treated as looking away, and away-speech trimming at T_away with tight pause snap.
const MAX_HISTORY_SEC = 120;
const ABSENT_DEBOUNCE_MS = 400;
const AWAY_DEBOUNCE_MS = 400;
const SHUTTER_BLOCKED_MS = 1800;
const SHUTTER_MIN_FRAMES = 5;
const FIRST_FRAME_WAIT_MS = 1500;
const FRAME_TOL_SEC = 0.05;
const STARTUP_GRACE_SEC = 0.6;
const MAX_PRE_FRAME_GAP_SEC = 1.5;
const MIN_PRESENT_SHARE = 0.4;

// Stage 4 head-pose defaults (all angles relative to the user's own facing-the-screen baseline).
const {
  GLANCE_GRACE_SEC,
  LIP_RANGE_MIN,
  LIP_VEL_MIN,
  LIP_WINDOW_SEC,
  LIP_START_PAD_SEC,
  LIP_END_PAD_SEC,
  LIP_MIN_FRAMES,
  LIP_LIVE_WINDOW_SEC,
  LIVE_FRAME_MAX_AGE_SEC
} = require('./controller-constants.cjs');
const MAX_YAW_DEG = 25;
const MAX_PITCH_UP_DEG = 25;
const MAX_PITCH_DOWN_DEG = 22;
const START_OPENING_SEC = 0.5;
const BASELINE_MAX_RAW_DEG = 35;
const BASELINE_LOCK_FRAMES = 5;
const BASELINE_INNER_DEG = 12;
const BASELINE_EMA_ALPHA = 0.02;

// Cut-point parameters when user keeps talking past GLANCE_GRACE_SEC after turning away.
const CUT_PAUSE_BEFORE_SEC = 0.35;
const CUT_PAUSE_AFTER_SEC = 0.25;
const CUT_PAUSE_MIN_GAP_SEC = 0.25;
const CUT_SILERO_PART_TOL_SEC = 0.2;

function isShutterFrame(frame) {
  if (frame.present) return false;
  const dark = typeof frame.maxVal === 'number' && frame.maxVal < 12;
  const flatGrey = typeof frame.meanChroma === 'number' && frame.meanChroma < 0.5;
  return dark || flatGrey;
}

function isUsableFrame(frame) {
  if (frame.present) return true;
  if (typeof frame.maxVal === 'number') return frame.maxVal >= 12;
  return true;
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// Decides how many leading words to keep when the user turned away at tAway and kept talking past GLANCE_GRACE_SEC.
// Snaps tAway to a natural pause (inter-word gap >= 0.25 s, sentence-ending punctuation, or a Silero segment onset
// in parts[1..]) within [tAway - 0.35 s, tAway + 0.25 s] if one exists; otherwise hard-cuts using word midpoint <= tAway
// so Parakeet's ~73-112 ms post-pause early word-start bias cannot leak an away word through.
function computeAwayCut(words, tAway, parts = null) {
  if (!Array.isArray(words) || !words.length || !Number.isFinite(tAway)) return null;
  const sileroOnsets = Array.isArray(parts)
    ? parts
        .slice(1)
        .map(p => (Number.isFinite(p?.nativeStart) ? p.nativeStart : p?.start))
        .filter(Number.isFinite)
    : [];
  let bestIdx = null;
  let bestDist = Infinity;
  const lo = tAway - CUT_PAUSE_BEFORE_SEC;
  const hi = tAway + CUT_PAUSE_AFTER_SEC;
  for (let i = 1; i < words.length; i++) {
    const prev = words[i - 1],
      next = words[i];
    const gap = next.start - prev.end;
    const isSentenceEnd = /[.!?]["')\]]*$/.test(prev.text || prev.raw?.trim() || '');
    const matchingOnset = sileroOnsets.find(
      onset => Math.abs(onset - next.start) <= CUT_SILERO_PART_TOL_SEC && prev.start < onset - 0.15
    );
    if (gap < CUT_PAUSE_MIN_GAP_SEC && !isSentenceEnd && matchingOnset === undefined) continue;
    const boundaryT = matchingOnset !== undefined ? matchingOnset : gap > 0 ? (prev.end + next.start) / 2 : prev.end;
    if (boundaryT >= lo && boundaryT <= hi) {
      const d = Math.abs(boundaryT - tAway);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
  }
  if (bestIdx !== null) return { keepWords: bestIdx, method: 'pause-snap' };
  let keepWords = 0;
  for (let i = 0; i < words.length; i++) {
    const mid = (words[i].start + words[i].end) / 2;
    if (mid <= tAway) keepWords = i + 1;
    else break;
  }
  return { keepWords, method: 'look-away' };
}

function lipVelocityBetween(prev, cur) {
  const dt = Math.max(0.02, cur.t - prev.t || 0.1);
  const dInner = Math.abs(cur.lipGap - prev.lipGap);
  const dOuter =
    Number.isFinite(cur.outerLip) && Number.isFinite(prev.outerLip) ? Math.abs(cur.outerLip - prev.outerLip) : 0;
  const dW = Number.isFinite(cur.mouthW) && Number.isFinite(prev.mouthW) ? Math.abs(cur.mouthW - prev.mouthW) : 0;
  return (dInner + 0.4 * dOuter + 0.25 * dW) / dt;
}

// Evaluates lip range and velocity over sliding LIP_WINDOW_SEC windows strictly within `frames`
// (never borrowing frames from before the piece's judged window).
function evaluateLipSequence(frames, windowSec = LIP_WINDOW_SEC) {
  const vels = new Array(frames.length).fill(null);
  for (let i = 1; i < frames.length; i++) {
    const dt = frames[i].t - frames[i - 1].t;
    if (dt > 0 && dt <= windowSec) vels[i] = lipVelocityBetween(frames[i - 1], frames[i]);
  }
  let maxLipRange = 0;
  let maxLipVel = 0;
  for (let i = 0; i < frames.length; i++) {
    const tEnd = frames[i].t;
    let minGap = frames[i].lipGap,
      maxGap = frames[i].lipGap;
    let count = 0,
      velSum = 0,
      velCount = 0;
    for (let j = i; j >= 0 && tEnd - frames[j].t <= windowSec + 1e-6; j--) {
      count++;
      const g = frames[j].lipGap;
      if (g < minGap) minGap = g;
      if (g > maxGap) maxGap = g;
      if (vels[j] !== null) {
        velSum += vels[j];
        velCount++;
      }
    }
    if (count >= 2) {
      const r = maxGap - minGap;
      const v = velCount > 0 ? velSum / velCount : 0;
      if (r > maxLipRange) maxLipRange = r;
      if (v > maxLipVel) maxLipVel = v;
    }
  }
  return { maxLipRange: +maxLipRange.toFixed(3), maxLipVel: +maxLipVel.toFixed(2) };
}

class CameraGate {
  constructor({
    onState = () => {},
    clock = Date.now,
    firstFrameWaitMs = FIRST_FRAME_WAIT_MS,
    absentDebounceMs = ABSENT_DEBOUNCE_MS,
    awayDebounceMs = AWAY_DEBOUNCE_MS,
    shutterBlockedMs = SHUTTER_BLOCKED_MS,
    maxYawDeg = MAX_YAW_DEG,
    maxPitchUpDeg = MAX_PITCH_UP_DEG,
    maxPitchDownDeg = MAX_PITCH_DOWN_DEG,
    glanceGraceSec = GLANCE_GRACE_SEC,
    lipRangeMin = LIP_RANGE_MIN,
    lipVelMin = LIP_VEL_MIN,
    lipWindowSec = LIP_WINDOW_SEC,
    lipStartPadSec = LIP_START_PAD_SEC,
    lipEndPadSec = LIP_END_PAD_SEC,
    lipMinFrames = LIP_MIN_FRAMES
  } = {}) {
    this.onState = onState;
    this.clock = clock;
    this.firstFrameWaitMs = firstFrameWaitMs;
    this.absentDebounceMs = absentDebounceMs;
    this.awayDebounceMs = awayDebounceMs;
    this.shutterBlockedMs = shutterBlockedMs;
    this.maxYawDeg = maxYawDeg;
    this.maxPitchUpDeg = maxPitchUpDeg;
    this.maxPitchDownDeg = maxPitchDownDeg;
    this.glanceGraceSec = glanceGraceSec;
    this.lipRangeMin = lipRangeMin;
    this.lipVelMin = lipVelMin;
    this.lipWindowSec = lipWindowSec;
    this.lipStartPadSec = lipStartPadSec;
    this.lipEndPadSec = lipEndPadSec;
    this.lipMinFrames = lipMinFrames;
    this.frames = [];
    this.state = 'starting';
    this.firstFrameT = null;
    this.firstUsableT = null;
    this.absentSince = null;
    this.awaySince = null;
    this.notFacingSinceT = null;
    this.lastFacingT = null;
    this.hadFacing = false;
    this._prevLipFrame = null;
    this.shutterSince = null;
    this.shutterFrames = 0;
    this.baselineSamples = [];
    this.baseline = null; // { yaw, pitch, locked }
    this.stopped = false;
    this.failed = null;
    this._waiters = [];
  }
  _setState(next) {
    if (next === this.state) return;
    this.state = next;
    try {
      this.onState(next);
    } catch {}
  }
  _notifyWaiters() {
    if (!this._waiters.length) return;
    const list = this._waiters.splice(0);
    for (const fn of list) fn();
  }
  // Learns the user's own facing-the-screen pose from the first plausible frontal frames (rejecting extreme side turns
  // so starting turned away never poisons the baseline), then gently adapts to slow posture drift within the inner cone.
  _evaluatePose(frame) {
    if (!frame.present) return { facing: false, relYaw: null, relPitch: null };
    if (!Number.isFinite(frame.yawDeg) || !Number.isFinite(frame.pitchDeg)) {
      return { facing: true, relYaw: 0, relPitch: 0 };
    }
    const rawYaw = frame.yawDeg;
    const rawPitch = frame.pitchDeg;
    const plausibleFrontal = Math.abs(rawYaw) <= BASELINE_MAX_RAW_DEG && Math.abs(rawPitch) <= BASELINE_MAX_RAW_DEG;

    if (!this.baseline?.locked && plausibleFrontal) {
      this.baselineSamples.push({ yaw: rawYaw, pitch: rawPitch });
      this.baseline = {
        yaw: median(this.baselineSamples.map(s => s.yaw)),
        pitch: median(this.baselineSamples.map(s => s.pitch)),
        locked: this.baselineSamples.length >= BASELINE_LOCK_FRAMES
      };
    }

    const baseYaw = this.baseline ? this.baseline.yaw : 0;
    const basePitch = this.baseline ? this.baseline.pitch : 0;
    const relYaw = rawYaw - baseYaw;
    const relPitch = rawPitch - basePitch;
    const facing =
      Math.abs(relYaw) <= this.maxYawDeg && relPitch >= -this.maxPitchDownDeg && relPitch <= this.maxPitchUpDeg;

    // Gentle drift adaptation only when locked and firmly inside the inner frontal cone.
    if (
      this.baseline?.locked &&
      plausibleFrontal &&
      Math.abs(relYaw) <= BASELINE_INNER_DEG &&
      Math.abs(relPitch) <= BASELINE_INNER_DEG
    ) {
      this.baseline.yaw = this.baseline.yaw * (1 - BASELINE_EMA_ALPHA) + rawYaw * BASELINE_EMA_ALPHA;
      this.baseline.pitch = this.baseline.pitch * (1 - BASELINE_EMA_ALPHA) + rawPitch * BASELINE_EMA_ALPHA;
    }

    return { facing, relYaw: +relYaw.toFixed(1), relPitch: +relPitch.toFixed(1) };
  }
  // Updates live lip velocity/range over the trailing LIP_WINDOW_SEC for the preview lipStyle hook.
  _evaluateLiveLips(entry) {
    const measurable = entry.present && entry.lipsMeasurable !== false && Number.isFinite(entry.lipGap);
    if (!measurable) {
      this._prevLipFrame = null;
      return { lipMeasurable: false, lipVel: 0, lipRange500: 0, lipVel500: 0, lipsMoving: false };
    }
    let lipVel = 0;
    if (this._prevLipFrame && entry.t - this._prevLipFrame.t <= this.lipWindowSec) {
      lipVel = lipVelocityBetween(this._prevLipFrame, entry);
    }
    this._prevLipFrame = entry;
    let minGap = entry.lipGap,
      maxGap = entry.lipGap;
    let count = 1,
      velSum = lipVel,
      velCount = lipVel > 0 ? 1 : 0;
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i];
      if (entry.t - f.t > this.lipWindowSec + 1e-6) break;
      if (!f.lipMeasurable) continue;
      count++;
      if (f.lipGap < minGap) minGap = f.lipGap;
      if (f.lipGap > maxGap) maxGap = f.lipGap;
      if (Number.isFinite(f.lipVel)) {
        velSum += f.lipVel;
        velCount++;
      }
    }
    const lipRange500 = count >= 2 ? +(maxGap - minGap).toFixed(4) : 0;
    const lipVel500 = count >= 2 && velCount > 0 ? +(velSum / velCount).toFixed(4) : 0;
    const lipsMoving = entry.facing === true && lipRange500 >= this.lipRangeMin && lipVel500 >= this.lipVelMin;
    return { lipMeasurable: true, lipVel: +lipVel.toFixed(4), lipRange500, lipVel500, lipsMoving };
  }
  push(frame) {
    const now = typeof frame.wallMs === 'number' ? frame.wallMs : this.clock();
    const t = Number.isFinite(frame.t) ? frame.t : 0;
    const pose = this._evaluatePose(frame);
    const entry = { ...frame, t, wallMs: now, ...pose };
    Object.assign(entry, this._evaluateLiveLips(entry));
    this.frames.push(entry);
    // Keep bounded history in RAM for long sessions.
    const cutoff = t - MAX_HISTORY_SEC;
    while (this.frames.length > 20 && this.frames[0].t < cutoff) this.frames.shift();

    if (this.firstFrameT === null) this.firstFrameT = t;
    if (this.firstUsableT === null && isUsableFrame(entry)) {
      this.firstUsableT = t;
      this._notifyWaiters();
    }

    if (entry.present) {
      this.absentSince = null;
      this.shutterSince = null;
      this.shutterFrames = 0;
      if (entry.facing) {
        this.hadFacing = true;
        this.lastFacingT = t;
        this.awaySince = null;
        this.notFacingSinceT = null;
        this._setState('ready');
      } else {
        if (this.awaySince === null) this.awaySince = now;
        if (this.notFacingSinceT === null) this.notFacingSinceT = t;
        if (now - this.awaySince >= this.awayDebounceMs) this._setState('looking-away');
      }
      return entry;
    }

    if (this.firstUsableT !== null && this.notFacingSinceT === null) this.notFacingSinceT = t;
    this.awaySince = null;
    if (isShutterFrame(entry)) {
      if (this.shutterSince === null) this.shutterSince = now;
      this.shutterFrames++;
      if (this.shutterFrames >= SHUTTER_MIN_FRAMES && now - this.shutterSince >= this.shutterBlockedMs) {
        this._setState('blocked');
        this._notifyWaiters();
        return entry;
      }
    } else {
      this.shutterSince = null;
      this.shutterFrames = 0;
    }

    if (this.firstUsableT !== null) {
      if (this.absentSince === null) this.absentSince = now;
      if (now - this.absentSince >= this.absentDebounceMs) this._setState('no-face');
    }
    return entry;
  }
  // Live verdict for voice mode's interruptions (a reply stops for the user's voice only when this says so), at capture
  // audio time `t`: facing the screen on a recent frame, and lips moving on a frame within the last LIP_LIVE_WINDOW_SEC.
  // Lips that cannot be measured (mouth covered, no lip metrics) while the user faces the screen count as speaking, as
  // acceptTurn accepts such a piece; too few frames yet to tell does not. Returns {speaking, reason?, lipSkipped?}.
  speakingNow(t, { windowSec = LIP_LIVE_WINDOW_SEC, maxAgeSec = LIVE_FRAME_MAX_AGE_SEC } = {}) {
    if (this.failed) return { speaking: false, reason: 'camera_error' };
    const last = this.frames.at(-1);
    if (this.firstUsableT === null || !last) return { speaking: false, reason: 'no_frames' };
    if (Number.isFinite(t) && t - last.t > maxAgeSec) return { speaking: false, reason: 'no_frames' };
    if (this.state === 'blocked' && !last.present) return { speaking: false, reason: 'blocked' };
    if (!last.present) return { speaking: false, reason: 'no_face' };
    if (!last.facing) return { speaking: false, reason: 'looking_away' };
    const recent = this.frames.filter(f => f.t >= last.t - windowSec - 1e-6 && f.present && f.facing);
    if (recent.some(f => f.lipsMoving === true)) return { speaking: true };
    if (recent.length >= this.lipMinFrames && recent.filter(f => f.lipMeasurable).length < this.lipMinFrames)
      return { speaking: true, lipSkipped: true, reason: 'lips_unmeasurable' };
    return { speaking: false, reason: recent.length < this.lipMinFrames ? 'too_few_frames' : 'no_lip_motion' };
  }
  markStopped() {
    this.stopped = true;
    this._notifyWaiters();
  }
  markFailed(error) {
    this.failed = error || Error('Camera failed.');
    this._notifyWaiters();
  }
  _waitForFirstUsable() {
    if (this.firstUsableT !== null || this.state === 'blocked' || this.stopped || this.failed) return Promise.resolve();
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, this.firstFrameWaitMs);
      timer.unref?.();
      this._waiters.push(finish);
    });
  }
  async acceptTurn(timing) {
    const emptyDrop = reason => ({
      accept: false,
      reason,
      presentShare: null,
      facingShare: null,
      maxAwaySec: null
    });
    if (this.failed) return emptyDrop('camera_error');
    if (this.firstUsableT === null && this.state !== 'blocked') await this._waitForFirstUsable();
    if (this.failed) return emptyDrop('camera_error');
    if (this.state === 'blocked' && !this.frames.some(f => f.present)) return emptyDrop('blocked');
    if (this.firstUsableT === null || !this.frames.length) return emptyDrop('no_frames');

    const words = Array.isArray(timing?.words) && timing.words.length ? timing.words : null;
    const parts = Array.isArray(timing?.parts) && timing.parts.length ? timing.parts : null;
    const nativeStart = Number.isFinite(timing?.nativeStart)
      ? timing.nativeStart
      : Number.isFinite(parts?.[0]?.nativeStart)
        ? parts[0].nativeStart
        : null;
    let rawStart, rawEnd;
    if (words) {
      // Parakeet TDT often places token 0 160-230 ms into pre-speech silence; clamp up to Silero's acoustic nativeStart
      // when available (falling back to words[0].start when nativeStart is missing).
      rawStart = nativeStart !== null ? Math.max(words[0].start, nativeStart) : words[0].start;
      rawEnd = Math.max(rawStart, words[words.length - 1].end);
    } else if (parts) {
      rawStart =
        nativeStart !== null ? nativeStart : Number.isFinite(parts[0].start) ? parts[0].start : this.firstUsableT;
      rawEnd = Math.max(rawStart, parts[parts.length - 1].end);
    } else {
      rawStart = nativeStart !== null ? nativeStart : Number.isFinite(timing?.start) ? timing.start : this.firstUsableT;
      rawEnd = Number.isFinite(timing?.end) ? Math.max(rawStart, timing.end) : rawStart;
    }
    const usableT = this.firstUsableT;

    let speechStart, speechEnd;
    if (rawStart < usableT) {
      // Decision 2: retroactive evaluation for speech that began before the camera's first usable frame.
      if (rawEnd < usableT && usableT - rawEnd > MAX_PRE_FRAME_GAP_SEC) return emptyDrop('no_frames');
      speechStart = usableT;
      speechEnd = rawEnd < usableT + 0.2 ? Math.max(rawEnd, usableT + STARTUP_GRACE_SEC) : rawEnd;
    } else {
      speechStart = rawStart;
      speechEnd = rawEnd;
    }

    let evalFrames = this.frames.filter(
      f => f.t >= speechStart - FRAME_TOL_SEC && f.t <= speechEnd + FRAME_TOL_SEC && isUsableFrame(f)
    );
    if (!evalFrames.length && rawStart < usableT) {
      evalFrames = this.frames.filter(f => f.t >= usableT && f.t <= usableT + STARTUP_GRACE_SEC && isUsableFrame(f));
    }
    if (!evalFrames.length) {
      let nearest = null,
        bestDist = Infinity;
      for (const f of this.frames) {
        if (!isUsableFrame(f)) continue;
        const d = f.t < speechStart ? speechStart - f.t : f.t > speechEnd ? f.t - speechEnd : 0;
        if (d < bestDist) {
          bestDist = d;
          nearest = f;
        }
      }
      if (nearest && bestDist <= 1.0) evalFrames = [nearest];
    }
    if (!evalFrames.length) return emptyDrop(this.state === 'blocked' ? 'blocked' : 'no_frames');

    const presentShare = +(evalFrames.filter(f => f.present).length / evalFrames.length).toFixed(2);
    const facingShare = +(evalFrames.filter(f => f.facing).length / evalFrames.length).toFixed(2);

    // Measure continuous away runs across evalFrames (!facing includes present:false when turned far away).
    let awayStartT = null;
    let maxAwaySec = 0;
    let exceedRunStartT = null;
    for (const f of evalFrames) {
      if (!f.facing) {
        if (awayStartT === null) awayStartT = f.t;
        const span = f.t - awayStartT;
        if (span > maxAwaySec) maxAwaySec = span;
        if (exceedRunStartT === null && span > this.glanceGraceSec) exceedRunStartT = awayStartT;
      } else {
        awayStartT = null;
      }
    }
    maxAwaySec = +maxAwaySec.toFixed(2);

    // 1) Opening check (0 s start grace): must be present and facing at the start of the piece.
    //    If the user opened facing the screen and later turned so far away that face detection lost them,
    //    those trailing absent frames count as looking away — never as "no one on screen".
    const openEnd = evalFrames[0].t + START_OPENING_SEC;
    const opening = evalFrames.filter(f => f.t <= openEnd);
    const openPresentShare = opening.filter(f => f.present).length / opening.length;
    const openFacingShare = opening.filter(f => f.facing).length / opening.length;

    if (openPresentShare < 0.5 && presentShare < MIN_PRESENT_SHARE) {
      return {
        accept: false,
        reason: this.state === 'blocked' ? 'blocked' : 'no_face',
        presentShare,
        facingShare,
        maxAwaySec
      };
    }

    if (openFacingShare < 0.5) {
      return {
        accept: false,
        reason: openPresentShare < 0.5 ? (this.state === 'blocked' ? 'blocked' : 'no_face') : 'looking_away',
        presentShare,
        facingShare,
        maxAwaySec
      };
    }

    // Stage 5: per-piece lip motion verdict over [speechStart - LIP_START_PAD_SEC, keptEnd + LIP_END_PAD_SEC].
    // Verdict only (no live PCM muting). If lips cannot be measured (mouth covered / too few usable frames),
    // accept the piece and record that the lip check was skipped.
    const checkLips = (verdict, lipAudioStart, lipAudioEnd) => {
      const lipWinStart = Math.max(usableT, lipAudioStart - this.lipStartPadSec);
      const lipWinEnd = lipAudioEnd + this.lipEndPadSec;
      const inSpan = this.frames.filter(
        f => f.t >= lipWinStart - FRAME_TOL_SEC && f.t <= lipWinEnd + FRAME_TOL_SEC && f.present && f.facing
      );
      const measurable = inSpan.filter(f => f.lipMeasurable);
      if (measurable.length < this.lipMinFrames) {
        let lipSkipReason = 'too_few_frames';
        if (inSpan.some(f => f.lipsMeasurable === false)) lipSkipReason = 'mouth_unmeasurable';
        else if (inSpan.length >= this.lipMinFrames && inSpan.every(f => !Number.isFinite(f.lipGap)))
          lipSkipReason = 'no_lip_metrics';
        return { ...verdict, lipSkipped: true, lipSkipReason, lipFrames: measurable.length };
      }
      const { maxLipRange, maxLipVel } = evaluateLipSequence(measurable, this.lipWindowSec);
      if (maxLipRange < this.lipRangeMin || maxLipVel < this.lipVelMin) {
        return {
          accept: false,
          reason: 'no_lip_motion',
          presentShare,
          facingShare,
          maxAwaySec,
          lipRange: maxLipRange,
          lipVel: maxLipVel
        };
      }
      return { ...verdict, lipRange: maxLipRange, lipVel: maxLipVel };
    };

    // 2) Forced grace-expiry cut from controller (notFacingSinceT) OR mid/tail away run > glanceGraceSec:
    //    keep facing prefix and drop trailing away speech when words exist.
    const forcedCutAt = Number.isFinite(timing?.forcedCutAt) ? timing.forcedCutAt : null;
    const cutTarget = forcedCutAt !== null ? forcedCutAt : maxAwaySec > this.glanceGraceSec ? exceedRunStartT : null;
    if (cutTarget !== null) {
      if (words) {
        const cut = computeAwayCut(words, cutTarget, parts);
        if (!cut || cut.keepWords <= 0) {
          return { accept: false, reason: 'looking_away', presentShare, facingShare, maxAwaySec };
        }
        if (cut.keepWords < words.length) {
          const keptEnd = words[cut.keepWords - 1].end;
          const totalEnd = words[words.length - 1].end;
          return checkLips(
            {
              accept: true,
              trimmed: true,
              keepWords: cut.keepWords,
              cutAt: +cutTarget.toFixed(2),
              cutMethod: cut.method,
              trimmedWords: words.length - cut.keepWords,
              trimmedSec: +Math.max(0, totalEnd - keptEnd).toFixed(2),
              presentShare,
              facingShare,
              maxAwaySec
            },
            speechStart,
            keptEnd
          );
        }
        return checkLips({ accept: true, presentShare, facingShare, maxAwaySec }, speechStart, speechEnd);
      }
      return { accept: false, reason: 'looking_away', presentShare, facingShare, maxAwaySec };
    }

    return checkLips({ accept: true, presentShare, facingShare, maxAwaySec }, speechStart, speechEnd);
  }
}

module.exports = {
  CameraGate,
  computeAwayCut,
  evaluateLipSequence,
  isShutterFrame,
  isUsableFrame,
  MAX_YAW_DEG,
  MAX_PITCH_UP_DEG,
  MAX_PITCH_DOWN_DEG,
  GLANCE_GRACE_SEC,
  LIP_RANGE_MIN,
  LIP_VEL_MIN
};
