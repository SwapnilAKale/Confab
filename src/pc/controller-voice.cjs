'use strict';
// Voice mode with mute, barge-in, echo filtering and resume: PcController methods (attached to its prototype in
// controller.cjs; `this` is the controller). The constants are explained in controller-constants.cjs.
const crypto = require('node:crypto');
const { normalize: normalizeText } = require('./talkback.cjs');
const { VoiceMeter } = require('./self-echo.cjs');
const {
  ECHO_SHARE,
  OWN_RUN,
  ECHO_DELAY_MS,
  LAST_ECHO_MS,
  UNKNOWN_LAST_ECHO_MS,
  ECHO_OPENING,
  UNKNOWN_ECHO_SHARE,
  READ_SLACK_MS,
  OWN_LEAD_MS,
  OWN_TAIL_MS,
  FILLERS,
  SHORT_ANSWERS,
  BARGE_IN_LEAD_MS,
  PLAYBACK_GATE_TAIL_MS,
  BARGE_IN_PREROLL_S,
  BARGE_IN_PREROLL_MIN_S,
  BARGE_IN_PREROLL_MAX_S,
  BARGE_IN_ONSET_MARGIN_S,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS,
  LISTENING_QUIET_MS,
  GLANCE_GRACE_SEC,
  LOOK_AWAY_FLUSH_DELAY_MS,
  BARGE_IN_PREROLL_CAMERA_MAX_S,
  BARGE_IN_BURST_GAP_MS
} = require('./controller-constants.cjs');
const { wordStarts, wordsOf, evenStarts, alike, wordIntervals } = require('./controller-helpers.cjs');
const { createStubCameraSession, sliceKeptText, isAwayState, ACTIVITY_QUIET_MS } = require('./controller-camera.cjs');
// The notification shown once per voice mode session when replies come back through speakers (voiceSpeakerHint).
const SPEAKER_ECHO_HINT =
  'Confab hears its replies through your speakers, so their echo can interrupt them. To stop echoes, switch on Speaker mode: tray → Read-aloud → Speaker mode (prevent echo).';
// Share of `own` words that appear in order in `spoken` (allowing small skips/mishearings), plus the longest run of
// non-matching words: catches echoed replies even when per-word proportional timing inside a long unit drifted.
function orderedEchoMatch(own, spoken) {
  if (!own.length || !spoken.length) return { share: 0, maxNonEchoRun: own.length };
  let pos = 0,
    matched = 0,
    run = 0,
    maxRun = 0;
  for (const w of own) {
    const parts = normalizeText(w.word).split(' ').filter(Boolean);
    if (!parts.length) continue;
    const limit = pos === 0 ? spoken.length : Math.min(spoken.length, pos + 25);
    let found = -1;
    for (let j = pos; j < limit; j++) {
      if (alike(parts[0], spoken[j])) {
        let ok = true;
        for (let k = 1; k < parts.length; k++)
          if (j + k >= spoken.length || !alike(parts[k], spoken[j + k])) ok = false;
        if (ok) {
          found = j + parts.length;
          break;
        }
      }
    }
    if (found >= 0) {
      pos = found;
      matched++;
      run = 0;
    } else {
      run++;
      if (run > maxRun) maxRun = run;
    }
  }
  return { share: matched / own.length, maxNonEchoRun: maxRun };
}
class VoiceMode {
  // Voice mode starts: the input has already checked the focused box (the target for every turn). One long capture
  // on the echo-cancelled microphone stream; turns arrive from the speech detector as 'final' events.
  async startVoice() {
    this.voiceStarting = false;
    if (this.state === 'loading' && this.readying) await this.readying.catch(() => {});
    if (this.closed || this.paused) {
      await this.input.request('voice-reset');
      return;
    }
    if (this.state !== 'ready') {
      await this.input.request('voice-reset');
      this.rejectPress(
        this.state === 'transcribing'
          ? 'Still transcribing the previous dictation. Try again in a moment.'
          : 'Confab is busy. Try again in a moment.'
      );
      return;
    }
    this.cancelSpeech();
    // Camera mode covers voice mode too: the camera judges every turn (as a camera dictation piece) and whether speech may
    // interrupt a reply. The microphone, playback gate and echo handling stay exactly as without it.
    const withCamera = this.cameraMode === true;
    const capture = (this.capture = {
      id: crypto.randomUUID(),
      parts: [],
      samples: 0,
      peak: 0,
      sumSquares: 0,
      talkback: true,
      voice: true,
      pressedAt: Date.now(),
      turns: Promise.resolve(),
      meter: new VoiceMeter({ selfEcho: this.selfEcho }),
      playbackGated: false,
      gateDiscardTail: false,
      gateStartedAt: null,
      gateTimer: null,
      gateSpans: [],
      clockOrigin: null,
      lastAudioAt: null,
      strongStreak: 0,
      ...(withCamera
        ? {
            voiceCamera: true,
            cameraState: 'starting',
            cameraInfo: null,
            speechPending: false,
            speechActive: false,
            awayFlushedTurn: false,
            graceCutAt: null,
            awayFlushTimer: null,
            activityTimer: null,
            bargeAudioAt: null,
            bargeWantedAt: null,
            bargeRefusalCounted: false
          }
        : {})
    });
    this.state = 'recording';
    this.metrics.captures++;
    this.flash = null;
    this.refreshBadge();
    let cameraFailed = null;
    try {
      await this.engine.start(
        capture.id,
        e => this.receiveVoice(capture, e),
        withCamera ? { voice: true, camera: true } : { voice: true }
      );
      if (this.closed || this.capture !== capture) return;
      if (withCamera)
        this.startVoiceCamera(capture, error => {
          if (this.capture !== capture || this.closed) return;
          if (!capture.live) cameraFailed = error;
          else
            this.actions = this.actions
              .then(() => this.failVoiceCamera(capture, error))
              .catch(e => this.failCapture(e));
        });
      const mode = await this.audio.start(
        pcm => {
          if (this.capture !== capture) return;
          this.metrics.frames++;
          if (capture.muted) pcm = Buffer.alloc(pcm.length);
          const chunkSamples = pcm.length >> 1;
          for (let i = 0; i + 1 < pcm.length; i += 2) {
            const sample = pcm.readInt16LE(i) / 32768;
            capture.samples++;
            capture.peak = Math.max(capture.peak, Math.abs(sample));
            capture.sumSquares += sample * sample;
          }
          const now = this.clock();
          if (capture.clockOrigin !== null && capture.lastAudioAt !== null) {
            const dt = now - capture.lastAudioAt,
              da = (chunkSamples / 16000) * 1000;
            // Track gradual wall-clock vs sample-clock drift on real-time audio (never on synchronous test feeds).
            if (dt > 0 && dt >= 0.5 * da && dt <= 5 * da) {
              const implied = now - (capture.samples / 16000) * 1000;
              capture.clockOrigin += 0.02 * (implied - capture.clockOrigin);
            }
          }
          capture.lastAudioAt = now;
          const prevCalibrations = this.selfEcho.calibrations;
          capture.meter.push(pcm, now);
          if (this.selfEcho.calibrations !== prevCalibrations) this.refreshBadge();
          if (!capture.speakerHinted && this.lastSpeech?.state === 'playing') this.voiceSpeakerHint(capture);
          // Update the listening badge directly from live microphone speech too, so cold-start model loading or VAD
          // worker startup lag never leaves the badge stuck on "waiting" while the user is already speaking.
          if (
            capture.live &&
            !capture.muted &&
            !capture.ending &&
            !capture.playbackGated &&
            !['queued', 'synthesizing', 'playing'].includes(this.lastSpeech?.state) &&
            capture.meter.speaking()
          ) {
            this.hearing(capture);
            this.refreshBadge();
          }
          this.engine.audio(capture.id, pcm);
        },
        { communications: true }
      );
      if (this.closed || this.capture !== capture) return;
      if (cameraFailed) {
        await this.failVoiceCamera(capture, cameraFailed);
        return;
      }
      capture.live = true;
      capture.liveAt = this.clock();
      capture.clockOrigin = capture.liveAt;
      capture.echoCancel = (mode?.communications ?? this.audio.captureMode?.communications) === true;
      this.lastVoice = { echoCancel: capture.echoCancel, startedAt: capture.liveAt };
      if (this.readAloud) this.engine.prewarm?.('tts');
      void this.cue('cue', true);
      this.refreshBadge();
      this.lastMicStartMs = Date.now() - capture.pressedAt;
    } catch (error) {
      if (capture.cameraSession) {
        this.clearCameraTimers(capture);
        this.closeCameraSession(capture.cameraSession);
      }
      if (this.capture !== capture) return;
      this.capture = null;
      this.state = 'ready';
      try {
        this.engine.cancel(capture.id);
      } catch {}
      await this.input.request('voice-reset');
      this.rejectPress(
        'Microphone unavailable, so voice mode did not start: ' +
          (error.message || 'it could not be opened') +
          ' Check that a microphone is connected, enabled and allowed for desktop apps.'
      );
      return;
    }
    this.voiceIdle(capture);
  }
  // Voice mode with Camera mode on: opens the camera session (the same pool and CameraGate as camera dictation) without
  // delaying the microphone. Camera frames are timed in microphone samples, the timeline of voice turns.
  startVoiceCamera(capture, onError) {
    const session = this.cameraFactory ? this.cameraFactory({ capture }) : createStubCameraSession();
    capture.cameraSession = session;
    try {
      const p = session.start?.({
        voice: true,
        audioTime: () => capture.samples / 16000,
        onState: next => {
          if (this.capture !== capture || this.closed) return;
          capture.cameraState = next;
          this.refreshBadge();
        },
        onFrame: info => {
          if (this.capture !== capture || this.closed) return;
          capture.cameraInfo = info;
          this.updateVoiceCameraAway(capture);
        },
        getDiagnostics: () => ({
          muted: capture.muted === true,
          lastDrop: this.lastCameraDrop || null,
          lastTrim: this.lastCameraTrim || null
        }),
        onError
      });
      Promise.resolve(p).catch(onError);
    } catch (error) {
      onError(error);
    }
  }
  // The camera failed (busy, denied, unplugged): voice mode ends at once, fail-closed. Turns not yet judged are dropped,
  // so nothing the camera did not check is sent.
  async failVoiceCamera(capture, error) {
    if (this.capture !== capture) return;
    this.capture = null;
    clearTimeout(capture.limit);
    clearTimeout(capture.deadline);
    clearTimeout(capture.gateTimer);
    clearTimeout(capture.listeningTimer);
    this.clearCameraTimers(capture);
    this.dropResume(capture);
    this.cancelSpeech();
    try {
      this.onDisarm();
    } catch {}
    try {
      await Promise.resolve(this.audio.stop()).catch(() => {});
    } catch {}
    this.closeCameraSession(capture.cameraSession);
    try {
      this.engine.cancel(capture.id);
    } catch {}
    await this.input.request('voice-reset');
    if (!this.closed) {
      this.state = 'ready';
      this.rejectPress(
        'Camera unavailable: ' +
          (error?.message || 'the camera could not be opened.') +
          ' Voice mode stopped. Turn off Camera mode in the tray to use voice mode with the microphone only.'
      );
    }
  }
  // Whether the camera says the user is speaking to the screen now (CameraGate.speakingNow); a session that cannot tell
  // says no.
  voiceCameraLive(capture) {
    try {
      return capture.cameraSession?.speakingNow?.() || { speaking: false, reason: 'no_frames' };
    } catch {
      return { speaking: false, reason: 'camera_error' };
    }
  }
  // The voice wants to interrupt a reply (the audio checks passed): with Camera mode on, it may only while the user faces
  // the screen and their lips move. Remembers when the voice first wanted to, for the resume point and the pre-roll, and
  // counts a refused interruption once per burst of speech.
  voiceCameraAllowsInterrupt(capture) {
    const now = this.clock();
    if (
      capture.bargeAudioAt === null ||
      capture.bargeWantedAt === null ||
      now - capture.bargeWantedAt > BARGE_IN_BURST_GAP_MS
    ) {
      capture.bargeAudioAt = now;
      capture.bargeRefusalCounted = false;
    }
    capture.bargeWantedAt = now;
    const live = this.voiceCameraLive(capture);
    if (live.speaking === true) {
      capture.cameraLive = live;
      return true;
    }
    if (!capture.bargeRefusalCounted) {
      capture.bargeRefusalCounted = true;
      this.metrics.cameraRefusedInterrupts = (this.metrics.cameraRefusedInterrupts || 0) + 1;
    }
    this.lastCameraRefusal = { at: Date.now(), reason: live.reason || 'unknown' };
    return false;
  }
  // Speech heard outside the playback gate keeps a turn open (speechPending) and, until ACTIVITY_QUIET_MS without it,
  // going on (speechActive): the early send on look-away needs both.
  voiceCameraActivity(capture) {
    capture.speechPending = true;
    capture.speechActive = true;
    clearTimeout(capture.awayFlushTimer);
    capture.awayFlushTimer = null;
    clearTimeout(capture.activityTimer);
    capture.activityTimer = setTimeout(() => {
      capture.activityTimer = null;
      if (this.capture !== capture || this.closed) return;
      capture.speechActive = false;
      this.updateVoiceCameraAway(capture);
    }, ACTIVITY_QUIET_MS);
    capture.activityTimer.unref?.();
    this.updateVoiceCameraAway(capture);
  }
  // Early send on look-away, as in camera dictation but without muting the microphone: a turn is ended (flushTurn) when
  // the user has spoken on while turned away for longer than GLANCE_GRACE_SEC (the words from then on are cut from it,
  // graceCutAt), or LOOK_AWAY_FLUSH_DELAY_MS after they stopped speaking while turned away. What they say after that, still
  // turned away, starts a new turn that the camera drops.
  updateVoiceCameraAway(capture) {
    if (!capture?.cameraSession || capture.ending || this.capture !== capture || this.closed) return;
    const info = capture.cameraInfo;
    if (!info || info.firstUsableT === null) return;
    if (info.facing === true || info.state === 'ready') {
      clearTimeout(capture.awayFlushTimer);
      capture.awayFlushTimer = null;
      return;
    }
    if (
      capture.speechPending &&
      Number.isFinite(info.notFacingSinceT) &&
      info.t - info.notFacingSinceT > GLANCE_GRACE_SEC &&
      !capture.awayFlushedTurn
    ) {
      capture.graceCutAt = info.notFacingSinceT;
      capture.awayFlushedTurn = true;
      clearTimeout(capture.awayFlushTimer);
      capture.awayFlushTimer = null;
      this.engine.flushTurn?.(capture.id);
      return;
    }
    if (!isAwayState(info.state) || !capture.speechPending) return;
    if (!capture.speechActive && !capture.awayFlushedTurn && !capture.awayFlushTimer) {
      const waitMs = Number.isFinite(this.lookAwayFlushDelayMs) ? this.lookAwayFlushDelayMs : LOOK_AWAY_FLUSH_DELAY_MS;
      capture.awayFlushTimer = setTimeout(() => {
        capture.awayFlushTimer = null;
        if (this.capture !== capture || capture.ending || this.closed) return;
        const cur = capture.cameraInfo;
        if (!cur || !isAwayState(cur.state) || cur.facing === true) return;
        if (capture.speechActive || !capture.speechPending || capture.awayFlushedTurn) return;
        capture.awayFlushedTurn = true;
        this.engine.flushTurn?.(capture.id);
      }, waitMs);
      capture.awayFlushTimer.unref?.();
    }
  }
  // The camera's verdict on a finished voice turn, the same as on a camera dictation piece (CameraGate.acceptTurn): null
  // when it is dropped (no face, looking away, no lip movement), else its text and timing, cut where the user turned away.
  async judgeVoiceTurn(capture, text, timing, cameraTiming) {
    let verdict;
    try {
      verdict = await capture.cameraSession.acceptTurn(cameraTiming, capture);
    } catch {
      verdict = { accept: false, reason: 'camera_error' };
    }
    if (this.closed || this.capture !== capture) return null;
    if (!verdict || verdict.accept !== true) {
      this.recordCameraDrop(verdict);
      return null;
    }
    if (verdict.lipSkipped === true) this.recordCameraLipSkip(verdict);
    if (verdict.trimmed === true && Number.isInteger(verdict.keepWords)) {
      const kept = sliceKeptText(text, cameraTiming.words, verdict.keepWords);
      if (!kept) {
        this.recordCameraDrop({ ...verdict, reason: 'looking_away' });
        return null;
      }
      this.recordCameraTrim(verdict);
      const keptEnd = cameraTiming.words?.[verdict.keepWords - 1]?.end;
      return {
        text: kept,
        timing: {
          ...timing,
          starts: timing.starts.slice(0, wordsOf(kept).length),
          ...(Number.isFinite(keptEnd) ? { end: keptEnd } : {})
        }
      };
    }
    return { text, timing };
  }
  // While voice barge-in is off during reply playback or its gate ("Speaking — muted"), the mic is already gated off
  // for the read-aloud, so muting or unmuting is locked until playback ends or is cancelled.
  muteLocked(capture = this.capture) {
    return !!(
      capture?.voice &&
      !capture.ending &&
      (this.lastSpeech?.state === 'playing' || capture.playbackGated) &&
      !this.voiceBargeIn()
    );
  }
  // Voice mode's mute (a Ctrl+Shift tap, or the tray): the microphone's audio becomes silence until unmuted, so nothing
  // said meanwhile interrupts a reply or is sent; a turn being spoken when muting is dropped; replies are still read.
  // Mute periods are kept in capture audio time (seconds) so turns that overlap one can be recognised.
  toggleMute() {
    const c = this.capture;
    if (!c?.voice || c.ending || !c.live) {
      void this.cue('tick');
      return false;
    }
    if (this.muteLocked(c)) return c.muted === true;
    const now = c.samples / 16000;
    c.muted = !c.muted;
    c.muteSpans = c.muteSpans || [];
    if (c.muted) {
      c.muteSpans.push({ from: now, to: null });
      c.parts = [];
      c.listening = false;
      c.strongStreak = 0;
    } else {
      const open = c.muteSpans.at(-1);
      if (open && open.to === null) open.to = now;
    }
    void Promise.resolve()
      .then(() => (c.muted ? this.audio.cue(false) : this.audio.cue(true)))
      .catch(() => {});
    this.refreshBadge();
    return c.muted;
  }
  // Whether a turn's audio overlaps a muted period (or the microphone is muted now).
  duringMute(capture, timing) {
    if (capture.muted) return true;
    if (!capture.muteSpans?.length || !timing) return false;
    const start = Number.isFinite(timing.start) ? timing.start : 0,
      end = Number.isFinite(timing.end) ? timing.end : start;
    return capture.muteSpans.some(m => start < (m.to ?? Infinity) && end > m.from);
  }
  // Playback gate (1B): while Confab speaks on speakers (+ acoustic tail), capture VAD/ASR is gated off so reply echo
  // and non-interrupting sounds never enter transcription; only barge-in monitoring stays awake.
  closePlaybackGate(capture) {
    if (!capture?.voice || capture.ending || this.capture !== capture) return;
    clearTimeout(capture.gateTimer);
    capture.gateTimer = null;
    if (capture.playbackGated) return;
    capture.playbackGated = true;
    capture.gateDiscardTail = false;
    const nowSec = capture.samples / 16000;
    capture.gateStartedAt = nowSec;
    capture.gateSpans.push({ from: nowSec, to: null });
    capture.listening = false;
    capture.strongStreak = 0;
    clearTimeout(capture.listeningTimer);
    this.engine.playbackGate?.(capture.id, true);
  }
  schedulePlaybackGateOpen(capture, tailMs = PLAYBACK_GATE_TAIL_MS, { discard = false } = {}) {
    if (!capture?.voice || capture.ending || this.capture !== capture || !capture.playbackGated) return;
    clearTimeout(capture.gateTimer);
    capture.gateDiscardTail = discard === true;
    capture.gateTimer = setTimeout(() => {
      capture.gateTimer = null;
      this.openPlaybackGate(capture, { bargeIn: false });
    }, tailMs);
    capture.gateTimer.unref?.();
  }
  openPlaybackGate(capture, { bargeIn = false } = {}) {
    if (!capture?.voice || this.capture !== capture) return;
    clearTimeout(capture.gateTimer);
    capture.gateTimer = null;
    capture.gateDiscardTail = false;
    if (!capture.playbackGated) return;
    capture.playbackGated = false;
    const nowSec = capture.samples / 16000;
    let prerollSeconds;
    if (bargeIn) {
      // With Camera mode on, the interruption may have waited for the camera to see the lips move: the pre-roll reaches
      // back to when the voice first wanted to interrupt (bargeAudioAt), up to BARGE_IN_PREROLL_CAMERA_MAX_S.
      const camera = capture.voiceCamera === true,
        maxPreroll = camera ? BARGE_IN_PREROLL_CAMERA_MAX_S : BARGE_IN_PREROLL_MAX_S,
        lateSec =
          camera && Number.isFinite(capture.bargeAudioAt)
            ? Math.max(0, (this.clock() - capture.bargeAudioAt) / 1000)
            : 0;
      const searchFrom = capture.gateStartedAt !== null ? Math.max(capture.gateStartedAt, nowSec - maxPreroll) : null;
      const talked = searchFrom !== null ? capture.meter.talkedFrom(searchFrom, nowSec) : null;
      const raw = talked !== null ? nowSec - talked + BARGE_IN_ONSET_MARGIN_S : BARGE_IN_PREROLL_S + lateSec;
      prerollSeconds = Math.max(BARGE_IN_PREROLL_MIN_S, Math.min(maxPreroll, raw));
    }
    const openSpan = capture.gateSpans.at(-1);
    if (openSpan && openSpan.to === null)
      openSpan.to = bargeIn ? Math.max(openSpan.from, nowSec - prerollSeconds) : nowSec;
    capture.gateStartedAt = null;
    if (!bargeIn) this.selfEcho.clearTail();
    this.engine.playbackGate?.(capture.id, false, { bargeIn, ...(prerollSeconds ? { prerollSeconds } : {}) });
  }
  // Whether a turn's audio fell entirely inside a closed playback gate (guards mock engines and any IPC race at gate start).
  duringPlaybackGate(capture, timing) {
    if (!capture.gateSpans?.length || !timing || !Number.isFinite(timing.start)) return false;
    const start = timing.start,
      end = Number.isFinite(timing.end) ? timing.end : start;
    return capture.gateSpans.some(g => start >= g.from && end <= (g.to ?? Infinity));
  }
  // Wall-clock origin corresponding to sample 0 of the voice capture.
  audioOrigin(capture) {
    return capture.clockOrigin ?? capture.liveAt;
  }
  // The detector reports speech: once it is loud enough to be the user, the badge shows that Confab is listening to it,
  // until the turn ends (receiveVoice) or nothing more is heard (LISTENING_QUIET_MS). While a reply plays or its acoustic
  // tail drains, it takes as much as an interruption does, so the reply's own echo is not shown as the user.
  hearing(capture) {
    const gated = this.lastSpeech?.state === 'playing' || capture.playbackGated;
    if (gated && !this.voiceBargeIn()) return;
    // Over a reply, with Camera mode on, only speech that could interrupt it is shown as heard.
    if (gated && capture.voiceCamera && this.voiceCameraLive(capture).speaking !== true) return;
    const heard = gated ? this.voiceVoiced(capture) : capture.meter.speaking() || (capture.strongStreak || 0) >= 4;
    if (!capture.listening && !heard) return;
    capture.listening = true;
    clearTimeout(capture.listeningTimer);
    capture.listeningTimer = setTimeout(() => {
      capture.listening = false;
      capture.strongStreak = 0;
      if (this.capture === capture) this.refreshBadge();
    }, LISTENING_QUIET_MS);
    capture.listeningTimer.unref?.();
  }
  // (Re)starts the silence timer that ends a forgotten voice mode.
  voiceIdle(capture) {
    clearTimeout(capture.limit);
    capture.limit = setTimeout(() => {
      this.actions = this.actions.then(() => this.stopVoice({ idle: true })).catch(e => this.failCapture(e));
    }, this.voiceIdleMs);
    capture.limit.unref?.();
  }
  // Voice mode ends (the voice key, or idle): the microphone closes, speech already heard is pasted but not sent, and voice
  // mode is over once the detector has finished. Cancel (disarm) discards instead, through cancelCapture.
  async stopVoice({ idle = false } = {}) {
    const capture = this.capture;
    if (!capture?.voice || capture.ending) return;
    // Ending voice mode also ends the conversation: the reply being read stops, and the reply still awaited is not read.
    clearTimeout(capture.limit);
    clearTimeout(capture.gateTimer);
    clearTimeout(capture.listeningTimer);
    capture.gateTimer = null;
    capture.ending = true;
    this.endedAt = Date.now();
    this.dropResume(capture);
    this.cancelSpeech();
    try {
      this.onDisarm();
    } catch {}
    this.refreshBadge();
    await Promise.resolve(this.audio.stop()).catch(() => {});
    this.engine.end(capture.id);
    // The camera closes with the microphone; the turns still to come are judged on the frames already seen.
    if (capture.cameraSession) {
      this.clearCameraTimers(capture);
      try {
        Promise.resolve(capture.cameraSession.stop?.()).catch(() => {});
      } catch {}
    }
    void Promise.resolve()
      .then(() => (idle ? this.audio.limitCue() : this.audio.cue(false)))
      .catch(() => {});
    if (idle)
      this.failure(
        'Voice mode stopped after ' +
          Math.round(this.voiceIdleMs / 60000) +
          ' minutes without speech. Press ' +
          this.voiceKey() +
          ' to start it again.'
      );
    capture.deadline = setTimeout(() => this.endVoice(capture), this.lazy ? 180000 : 90000);
    capture.deadline.unref?.();
  }
  // Voice mode is over: the last turn has been handled (or the detector timed out).
  async endVoice(capture) {
    if (this.capture !== capture) return;
    clearTimeout(capture.deadline);
    clearTimeout(capture.limit);
    clearTimeout(capture.gateTimer);
    clearTimeout(capture.listeningTimer);
    await capture.turns.catch(() => {});
    if (this.capture !== capture) return;
    if (capture.cameraSession) {
      this.clearCameraTimers(capture);
      this.closeCameraSession(capture.cameraSession);
    }
    this.capture = null;
    this.state = 'ready';
    this.lastCapture = {
      samples: capture.samples,
      peak: capture.peak,
      rms: capture.samples ? Math.sqrt(capture.sumSquares / capture.samples) : 0,
      recognized: capture.heard === true
    };
    await this.input.request('voice-reset');
    this.refreshBadge();
  }
  // Speaking stops a reply unless voiceInterrupt is off or Speaker mode is on. On speakers it stays on even when SelfEcho
  // cannot tell the reply's echo from the user (voiceVoiced): the echo may then stop the reply, and voiceSpeakerHint
  // says to tick Speaker mode.
  voiceBargeIn() {
    return this.bargeIn !== false && this.speakerMode !== true;
  }
  // Whether the user's voice is heard over a reply (or its acoustic tail) loudly enough to interrupt it. On speakers whose
  // echo SelfEcho does not know well enough (a non-linear driver AEC leaking bursts, a failed re-calibration), loudness
  // cannot tell the two apart, so any loud pitched voice counts, the reply's own echo included.
  voiceVoiced(capture) {
    if (capture.meter.voiced()) return true;
    return this.selfEcho.hasSpeakerEcho() && !this.selfEcho.sure() && capture.meter.voicedLoose();
  }
  // Confab hears its replies through speakers and Speaker mode is off: once per voice mode session, a notification says
  // how to stop the echo interrupting replies (the badge also says it while a reply plays, badgeState).
  voiceSpeakerHint(capture) {
    if (capture.speakerHinted || !this.voiceBargeIn() || !this.selfEcho.hasSpeakerEcho()) return;
    capture.speakerHinted = true;
    this.notify.info?.(SPEAKER_ECHO_HINT);
  }
  receiveVoice(capture, event) {
    if (this.capture !== capture || this.closed) return;
    if (event.type === 'activity') {
      if (capture.muted) return;
      const gated = this.lastSpeech?.state === 'playing' || capture.playbackGated;
      capture.strongStreak = !gated && event.strong === true ? (capture.strongStreak || 0) + 1 : 0;
      this.hearing(capture);
      if (capture.resume) {
        capture.resume.lastActivity = Date.now();
        this.resumeLater(capture);
      }
      // Camera mode: speech outside the playback gate is a turn in progress (for the early send on look-away).
      if (capture.voiceCamera && !event.gated && !capture.playbackGated) this.voiceCameraActivity(capture);
      // Speech is going on. While a reply is being read or prepared, or its post-playback acoustic tail is draining,
      // speaking up stops the reply / opens the playback gate when the stricter detector hears speech too (`strong`)
      // and the microphone's loudness says it is the user, not the reply's own echo (VoiceMeter, SelfEcho).
      // With Camera mode on, only a turn sent or an interruption keeps voice mode open (see voiceTurn), not any speech.
      if (
        !capture.ending &&
        !capture.voiceCamera &&
        (!event.gated || (this.voiceBargeIn() && this.voiceVoiced(capture)))
      )
        this.voiceIdle(capture);
      const speaking = ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech?.state),
        canOpenTailEarly = capture.playbackGated && !capture.gateDiscardTail;
      if (
        this.voiceBargeIn() &&
        (speaking || canOpenTailEarly) &&
        event.strong !== false &&
        this.voiceVoiced(capture)
      ) {
        // Camera mode: the user's voice interrupts only while they face the screen and their lips move. Until the camera
        // sees that, the reply goes on and nothing said over it is sent (the playback gate stays closed).
        if (capture.voiceCamera && !this.voiceCameraAllowsInterrupt(capture)) {
          this.refreshBadge();
          return;
        }
        // When the voice first wanted to interrupt: now, or earlier while the camera had not yet seen the lips move.
        const wantedAt =
          capture.voiceCamera && Number.isFinite(capture.bargeAudioAt) ? capture.bargeAudioAt : this.clock();
        if (capture.voiceCamera && !capture.ending) this.voiceIdle(capture);
        if (speaking) {
          this.metrics.interruptions++;
          this.lastVoice = {
            ...this.lastVoice,
            interruptedAt: this.clock(),
            selfEcho: this.selfEcho.status(),
            ...(capture.voiceCamera
              ? {
                  cameraWaitMs: Math.max(0, this.clock() - wantedAt),
                  cameraLipSkipped: capture.cameraLive?.lipSkipped === true
                }
              : {})
          };
          capture.interruptions = [...(capture.interruptions || []).slice(-4), this.clock()];
          // Where the reply was when the user started talking, so it can go on if they said nothing.
          const replies = this.resumePoint(wantedAt - BARGE_IN_LEAD_MS);
          const speakerBargeIn = this.selfEcho.hasSpeakerEcho();
          this.cancelSpeech({ bargeIn: true, speakerBargeIn });
          if (speakerBargeIn) void this.cue('tick');
          // On earphones, auto-resume if the interruption turned out to be nothing. On speakers (Fix B), the trigger
          // burst is intentionally discarded, so auto-resuming after 2.5 s would replay the reply in a loop on leaks.
          if (replies.length && !speakerBargeIn) {
            capture.resume = { replies, generation: this.generation, lastActivity: Date.now(), timer: null };
            this.resumeLater(capture);
          }
        } else {
          // User spoke up during the short post-playback acoustic tail: open the gate early with pre-roll.
          this.openPlaybackGate(capture, { bargeIn: true });
        }
        if (capture.voiceCamera) capture.bargeAudioAt = null;
      }
      this.refreshBadge();
      return;
    }
    if (event.type === 'final') {
      // The turn is over, unless the user is already saying the next one.
      let forcedCutAt = null;
      if (event.timing?.reason !== 'length-limit') {
        capture.strongStreak = 0;
        capture.listening = capture.listening && capture.meter.speaking();
        if (capture.voiceCamera) {
          forcedCutAt = capture.graceCutAt;
          capture.graceCutAt = null;
          capture.speechPending = false;
          capture.speechActive = false;
          capture.awayFlushedTurn = false;
          this.clearCameraTimers(capture);
          this.updateVoiceCameraAway(capture);
        }
      }
      // Speech from while the microphone was muted, or cut off by muting, is never sent.
      if (this.duringMute(capture, event.timing)) {
        capture.parts = [];
        this.metrics.mutedDropped = (this.metrics.mutedDropped || 0) + 1;
        this.turnHeard(capture, false);
        return;
      }
      // Speech captured entirely inside a closed playback gate (without barge-in) is never sent.
      if (this.duringPlaybackGate(capture, event.timing)) {
        capture.parts = [];
        this.metrics.echoDropped++;
        this.turnHeard(capture, false);
        return;
      }
      if (typeof event.text === 'string' && event.text.trim())
        capture.parts.push({
          text: event.text.trim(),
          timing: event.timing,
          words: wordStarts(event),
          ...(capture.voiceCamera ? { intervals: wordIntervals(event) } : {})
        });
      // A turn longer than the detector's 24 s window arrives in pieces; only its real end sends it.
      if (event.timing?.reason === 'length-limit') return;
      const parts = capture.parts.splice(0);
      if (!parts.length) {
        this.turnHeard(capture, false);
        return;
      }
      const text = parts.map(p => p.text).join(' '),
        start = parts[0].timing?.start,
        end = parts[parts.length - 1].timing?.end,
        starts = parts.flatMap(p => p.words || evenStarts(p));
      const cameraTiming = capture.voiceCamera ? this.voiceCameraTiming(parts, forcedCutAt) : null;
      capture.turns = capture.turns
        .then(() => this.voiceTurn(capture, text, { start, end, starts }, cameraTiming))
        .catch(e => this.failure('Voice turn failed: ' + (e.message || 'unknown error')));
      return;
    }
    if (event.type === 'capture-done') {
      void capture.turns.then(() => this.endVoice(capture));
      return;
    }
    if (event.type === 'error') {
      this.failCapture(Error(event.message || 'Speech recognition failed.'));
    }
  }
  // What is left to read of the replies an interruption stopped: the one being read, from the start of the sentence
  // heard at `heardAt` (when the user started talking), and any waiting after it, whole. A reply not yet playing is
  // read again from its start.
  resumePoint(heardAt) {
    const out = [];
    for (const [k, e] of this.replies.filter(e => e.generation === this.generation).entries()) {
      let text = e.text;
      if (k === 0 && e.units && e.marks.length && e.marks[0].at !== null) {
        const joined = e.units.join(' ');
        let offset = 0,
          pos = 0;
        for (const m of e.marks) {
          const len = e.units[m.index].length;
          if (m.at !== null && m.at <= heardAt)
            pos = offset + Math.min(len, Math.floor((len * (heardAt - m.at)) / Math.max(1, m.sec * 1000)));
          offset += len + 1;
        }
        let from = 0;
        for (const m of joined.matchAll(/[.!?]["'”)\]]*\s+/g)) {
          if (m.index < pos) from = m.index + m[0].length;
          else break;
        }
        text = joined.slice(from).trim();
      }
      if (text) out.push({ text, raw: e.raw });
    }
    return out;
  }
  // (Re)starts the wait after which a stopped reply goes on when no turn came back (RESUME_QUIET_MS).
  resumeLater(capture) {
    const r = capture.resume;
    clearTimeout(r.timer);
    r.timer = setTimeout(() => this.resumeReply(capture), RESUME_QUIET_MS);
    r.timer.unref?.();
  }
  // A turn ended: `said` when it is being pasted. Something said keeps a stopped reply stopped (and stops one that went
  // on meanwhile); nothing said lets it go on, once the user is quiet.
  turnHeard(capture, said) {
    const r = capture.resume;
    if (said) {
      if (r) {
        clearTimeout(r.timer);
        capture.resume = null;
      }
      if (capture.resumed === this.generation && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech?.state))
        this.cancelSpeech();
      capture.resumed = null;
      return;
    }
    if (r && Date.now() - r.lastActivity >= RESUME_ACTIVE_MS) this.resumeReply(capture);
    this.refreshBadge();
  }
  resumeReply(capture) {
    const r = capture.resume;
    if (!r) return;
    clearTimeout(r.timer);
    capture.resume = null;
    if (this.capture !== capture || capture.ending || this.closed || r.generation !== this.generation) return;
    let any = false;
    for (const e of r.replies) any = this.reply(e.text, { resume: true, raw: e.raw }) || any;
    if (any) {
      this.metrics.resumed = (this.metrics.resumed || 0) + 1;
      capture.resumed = this.generation;
      this.lastVoice = { ...this.lastVoice, resumedAt: Date.now() };
    }
  }
  dropResume(capture) {
    if (capture.resume) {
      clearTimeout(capture.resume.timer);
      capture.resume = null;
    }
    capture.resumed = null;
  }
  // When the user interrupted a reply during this turn (from 1 s before it began to its end), or null.
  bargeInDuring(capture, timing) {
    const origin = this.audioOrigin(capture);
    if (!capture.interruptions?.length || !origin || !Number.isFinite(timing?.start)) return null;
    const start = origin + timing.start * 1000,
      end = origin + (Number.isFinite(timing.end) ? timing.end : timing.start) * 1000;
    return capture.interruptions.find(at => at >= start - 1000 && at <= end + 1500) ?? null;
  }
  // Spoken words and end time of one reply entry, using post-normalization spoken text when available and cut at stoppedAt.
  replyWords(entry) {
    const said = [],
      stop = entry.stoppedAt ?? Infinity;
    let endAt = -Infinity;
    for (const m of entry.marks) {
      if (m.at === null || m.at > stop) continue;
      const unit = (entry.spokenUnits?.[m.index] || entry.units?.[m.index] || '').trim();
      if (!unit) continue;
      const unitEnd = Math.min(m.at + m.sec * 1000, stop);
      if (unitEnd > endAt) endAt = unitEnd;
      let offset = 0;
      for (const word of unit.split(/\s+/)) {
        const at = m.at + (m.sec * 1000 * offset) / unit.length;
        // Proportional character-position estimates can sit slightly past stoppedAt for a word that already played.
        if (at <= stop + READ_SLACK_MS) said.push({ word, at });
        offset += word.length + 1;
      }
    }
    return { said, endAt };
  }
  // The words of replies whose echo could be heard as a word that starts and ends at these moments (seconds of microphone
  // audio). None once its last word is over (LAST_ECHO_MS plus the echo delay), so an answer that repeats that word is the user's.
  readDuring(capture, from, to) {
    const origin = this.audioOrigin(capture),
      heard = origin + from * 1000,
      earliest = heard - ECHO_DELAY_MS - READ_SLACK_MS,
      latest = origin + to * 1000 + READ_SLACK_MS,
      delay = this.selfEcho.sure() ? this.selfEcho.delayMs : UNKNOWN_LAST_ECHO_MS,
      over = heard - LAST_ECHO_MS - delay,
      out = [];
    for (const e of this.read) {
      const { said, endAt } = this.replyWords(e);
      if (!said.length || endAt < over) continue;
      for (const w of said)
        if (w.at >= earliest && w.at <= latest) out.push(...normalizeText(w.word).split(' ').filter(Boolean));
    }
    return out;
  }
  // Ordered spoken words of replies overlapping a turn (seconds of microphone audio), as a backstop when per-word
  // proportional timing inside a long unit drifts past READ_SLACK_MS.
  spokenOverlapping(capture, from, to) {
    const origin = this.audioOrigin(capture),
      turnStart = origin + from * 1000,
      turnEnd = origin + to * 1000,
      delay = this.selfEcho.sure() ? this.selfEcho.delayMs : UNKNOWN_LAST_ECHO_MS,
      out = [];
    for (const e of this.read) {
      const { said, endAt } = this.replyWords(e);
      if (!said.length) continue;
      if (endAt < turnStart - LAST_ECHO_MS - delay || said[0].at > turnEnd + READ_SLACK_MS) continue;
      for (const w of said) out.push(...normalizeText(w.word).split(' ').filter(Boolean));
    }
    return out;
  }
  // What the user said in a turn: all of it, unless it was heard over a reply (see ECHO_SHARE). Then the reply's echo is cut
  // from its start, up to where the user started talking; '' when there is nothing of the user's.
  ownWords(capture, text, timing) {
    const { meter } = capture,
      origin = this.audioOrigin(capture),
      spoke = meter.spokeBetween(timing.start, timing.end),
      words = wordsOf(text).map((word, i, all) => {
        // A word lasts until the next one starts, at most 0.6 s.
        const from = timing.starts[i],
          to = Math.min(i + 1 < all.length ? Math.max(timing.starts[i + 1], from + 0.08) : from + 0.5, from + 0.6),
          read = this.readDuring(capture, from, to),
          parts = normalizeText(word).split(' ').filter(Boolean);
        return {
          word,
          from,
          to,
          over: read.length > 0,
          echo: read.length > 0 && parts.every(p => read.some(r => alike(p, r))),
          onlyEcho: meter.onlyEcho(from, to),
          user: meter.userFrames(from, to)
        };
      }),
      plain = list => list.map(w => w.word.toLowerCase().replace(/[^a-z']/g, '')).join(' ');
    // One or two words made out of a sound too quiet to be a voice. More than that is speech, however soft.
    if (!words.some(w => w.over)) return spoke || words.length > 2 ? text : '';
    const barge = this.bargeInDuring(capture, timing),
      talked = meter.talkedFrom(timing.start, timing.end),
      // Where the echo is not known, an interruption is the only sign of the user. It comes up to about 1 s after they start.
      from = talked ?? (barge === null ? null : (barge - origin) / 1000 - (2 * BARGE_IN_LEAD_MS) / 1000);
    let own = words;
    if (from !== null) {
      const lead = from - OWN_LEAD_MS / 1000;
      let cut = words.findLastIndex(w => (w.echo && w.to <= from) || (w.onlyEcho && w.to <= lead)) + 1;
      if (talked !== null) {
        // Over a known echo, a word that is not the reply's and has the user's voice in it is never cut.
        const mine = words.findIndex((w, i) => i < cut && !w.echo && !w.onlyEcho && w.user >= 3);
        own = words.slice(mine < 0 ? cut : mine);
      } else if (words.some((_, i) => i + ECHO_OPENING <= cut && words.slice(i, i + ECHO_OPENING).every(w => w.echo)))
        own = words.slice(cut);
    }
    const until = meter.talkedUntil(timing.start, timing.end);
    if (talked !== null && until !== null) {
      const end = own.findLastIndex(w => !w.onlyEcho || w.from <= until + OWN_TAIL_MS / 1000);
      own = own.slice(0, end + 1);
    }
    if (SHORT_ANSWERS.has(plain(own)) && spoke) return own.map(w => w.word).join(' ');
    // Every word is what the reply was saying as it was heard: the echo leaked through (Windows' echo cancelling) and
    // stopped the reply, or a "hmm" (not a word to the recogniser) was heard as the one or two reply words under it. One
    // other word and the turn is sent.
    if ((talked === null || own.length <= 2) && own.every(w => w.over && w.echo)) return '';
    // Even if loudness thought the user spoke (false SelfEcho spike or Windows AEC leak), a turn whose words
    // overwhelmingly match what the reply was saying is still echo.
    if (own.length >= 3 && own.filter(w => w.over && w.echo).length >= UNKNOWN_ECHO_SHARE * own.length) return '';
    if (own.length >= 4) {
      const seq = orderedEchoMatch(own, this.spokenOverlapping(capture, timing.start, timing.end));
      if (seq.share >= UNKNOWN_ECHO_SHARE && seq.maxNonEchoRun < OWN_RUN) return '';
    }
    // Nothing but a "hmm", and words that began as echo well before it.
    const said = own.filter(w => !w.onlyEcho && !(talked !== null && w.from <= talked - 0.2));
    if (!said.length || FILLERS.test(plain(said))) return '';
    if (!spoke && words.length <= 2) return '';
    // Once it is known where the user started, the rest is theirs, even words the reply was saying too.
    if (from !== null) return own.map(w => w.word).join(' ');
    // Otherwise what was heard over the reply is the user's unless it is what the reply was saying. Several other words in a
    // row are the user's, unless the echo is known and there was nothing else to hear. What comes after the reply is theirs.
    const after = own.length - [...own].reverse().findIndex(w => w.over),
      over = own.slice(0, after),
      run =
        !over.every(w => w.onlyEcho) &&
        over.some((_, i) => i + OWN_RUN <= over.length && over.slice(i, i + OWN_RUN).every(w => !w.echo));
    if (!run && over.filter(w => w.echo).length >= ECHO_SHARE * over.length) own = own.slice(after);
    return own.map(w => w.word).join(' ');
  }
  // The timing CameraGate.acceptTurn judges a turn by, built as for a camera dictation piece (receiveCamera).
  voiceCameraTiming(parts, forcedCutAt) {
    const firstTiming = parts[0].timing,
      nativeStart = firstTiming?.parts?.[0]?.nativeStart ?? firstTiming?.nativeStart,
      allParts = parts.flatMap(p => (Array.isArray(p.timing?.parts) ? p.timing.parts : [])),
      allWords = parts.every(p => Array.isArray(p.intervals) && p.intervals.length)
        ? parts.flatMap(p => p.intervals)
        : null;
    return {
      start: firstTiming?.start,
      ...(Number.isFinite(nativeStart) ? { nativeStart } : {}),
      end: parts[parts.length - 1].timing?.end,
      reason: parts[parts.length - 1].timing?.reason,
      ...(allParts.length ? { parts: allParts } : {}),
      ...(allWords ? { words: allWords } : {}),
      ...(Number.isFinite(forcedCutAt) ? { forcedCutAt } : {})
    };
  }
  // One voice turn: dropped by the camera (Camera mode) or as echo, or recorded as the talk-back dictation, pasted into
  // the voice box and sent.
  async voiceTurn(capture, text, timing, cameraTiming = null) {
    if (this.closed || this.capture !== capture) return;
    capture.heard = true;
    this.metrics.transcripts++;
    // Camera mode: speech while the user looks away, or without their lips moving, is not sent (as in camera dictation).
    if (cameraTiming && capture.cameraSession) {
      const judged = await this.judgeVoiceTurn(capture, text, timing, cameraTiming);
      if (this.closed || this.capture !== capture) return;
      if (!judged) {
        this.turnHeard(capture, false);
        return;
      }
      ({ text, timing } = judged);
    }
    const own = this.ownWords(capture, text, timing);
    if (!own) {
      if (capture.meter.spokeBetween(timing.start, timing.end)) this.metrics.echoDropped++;
      else this.metrics.quietDropped = (this.metrics.quietDropped || 0) + 1;
      this.turnHeard(capture, false);
      return;
    }
    if (own !== text) this.metrics.echoTrimmed = (this.metrics.echoTrimmed || 0) + 1;
    text = own;
    this.turnHeard(capture, true);
    // Camera mode: only speech that is sent keeps voice mode open (VOICE_IDLE_MS).
    if (capture.voiceCamera && !capture.ending) this.voiceIdle(capture);
    // After voice mode was ended, speech already heard is only pasted (no Enter, no talk-back), as a dictation: the user
    // reviews it and sends it, or not (stopVoice).
    const final = capture.ending === true;
    this.metrics.voiceTurns++;
    if (!final) {
      try {
        this.onTalkback(text);
      } catch {}
    }
    this.pendingDraft = text;
    try {
      this.saveDraft(text);
    } catch {}
    // The paste waits for any dictation key action in progress; voice-mode turns go one at a time.
    const result = await this.input.insert(text, !final);
    this.lastInsertion = result;
    // Cancelled while pasting: nothing more happens (Cancel cleared the target box, so Enter was not pressed after it).
    if (this.capture !== capture) return;
    if (result.status !== 'inserted')
      this.lastRefusal = {
        at: Date.now(),
        status: result.status,
        reason: result.reason || null,
        detail: result.detail || null,
        armedAtStart: true,
        armDetail: null
      };
    if (result.status === 'inserted') {
      this.metrics.insertions++;
      this.clearDraft(text);
      this.pendingDraft = null;
      if (result.submitted) {
        this.metrics.voiceSent++;
        void this.cue('tick');
        this.flashBadge('sent', 1200);
      } else {
        this.flashBadge('pasted', 1500);
        if (!final && !capture.ending && result.reason !== 'voice_ended' && !capture.unsentNoticed) {
          capture.unsentNoticed = true;
          this.failure(
            result.reason === 'box_unreadable'
              ? "Voice mode pasted your words, but this box cannot be checked, so Confab does not press Enter here. Press Enter to send, or use the agent's app or chat panel."
              : 'Voice mode pasted your words but did not send them: a key was held down or focus moved. Press Enter to send.'
          );
        }
      }
      if (result.clipboardRestored === false)
        this.failure('Text was inserted, but the previous clipboard could not be restored. Check your clipboard.');
    } else
      await this.fallback(
        text,
        result.status === 'uncertain'
          ? 'Voice mode could not confirm the paste, so nothing was sent.'
          : ['focus_changed', 'field_changed', 'not_editable', 'not_armed'].includes(result.reason)
            ? 'Not sent: focus was not in the box where voice mode started. Click back into it.'
            : 'Voice turn was not sent.'
      );
    this.refreshBadge();
  }
}
module.exports = { SPEAKER_ECHO_HINT, VoiceMode };
