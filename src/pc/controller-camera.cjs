'use strict';
// Camera-mode dictation: PcController methods (attached to its prototype in controller.cjs; `this` is the controller).
// Keeps one dictation session open (plain or talk-back), pastes each accepted pause piece right away without Enter,
// accumulates the whole session's text for talk-back matching, and ends on a second hotkey press or after 10 minutes
// with no accepted speech. Never runs when cameraMode is off.
const crypto = require('node:crypto');
const { delay, wordIntervals } = require('./controller-helpers.cjs');
const {
  CAMERA_AUDIO_DELAY_MS,
  LOOK_AWAY_FLUSH_DELAY_MS,
  GLANCE_GRACE_SEC,
  PLAYBACK_GATE_TAIL_MS
} = require('./controller-constants.cjs');

// Short quiet-detection window after the last Silero activity event before treating speech as silent.
const ACTIVITY_QUIET_MS = 200;

// Stage 2 stub: accepts every turn immediately and touches no hardware. Later stages inject a real camera session.
function createStubCameraSession() {
  return {
    start({ onState } = {}) {
      onState?.('ready');
    },
    acceptTurn() {
      return { accept: true };
    },
    speakingNow() {
      return { speaking: true };
    },
    stop() {},
    close() {}
  };
}

function sliceKeptText(text, words, keepWords) {
  const textTokens = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (Array.isArray(words) && textTokens.length === words.length) {
    return textTokens.slice(0, keepWords).join(' ');
  }
  if (Array.isArray(words) && words.length) {
    return words
      .slice(0, keepWords)
      .map(w => w.raw)
      .join('')
      .trim();
  }
  return textTokens.slice(0, keepWords).join(' ');
}

function isAwayState(state) {
  return state === 'looking-away' || state === 'no-face' || state === 'blocked';
}

class CameraMode {
  setCameraMode(enabled) {
    this.cameraMode = enabled === true;
  }
  clearCameraTimers(capture) {
    if (!capture) return;
    clearTimeout(capture.awayFlushTimer);
    capture.awayFlushTimer = null;
    clearTimeout(capture.activityTimer);
    capture.activityTimer = null;
  }
  discardCameraFifo(capture) {
    if (!capture) return;
    capture.audioFifo = [];
    capture.audioFifoSamples = 0;
  }
  // A reply read aloud while a camera-mode session is open (the session stays open after every paste, so replies are
  // not held until it ends: see reply in controller-speech.cjs). What the microphone does meanwhile follows Speaker mode
  // (speakerMode, the tray's "Speaker mode (prevent echo)"), as in voice mode:
  // - On (speakers): the microphone is not echo-cancelled here, so its samples are zeroed from the moment the reply
  //   starts playing until PLAYBACK_GATE_TAIL_MS after it ends. The reply is never recognised or pasted, and nothing
  //   said over it is either; Cancel (Ctrl+Shift+0) stops the reply and opens the microphone (cancelCameraOnly).
  // - Off (earphones): the microphone stays open and dictation goes on over the reply.
  // Spans are in mic-side sample counts, like muteFromSample; unlike it, ending a span never un-mutes samples already
  // in the delay line.
  cameraReplyMuted(capture) {
    return capture?.replyMutes?.at(-1)?.to === Infinity;
  }
  cameraReplyMute(capture) {
    if (this.speakerMode !== true) return;
    if (!capture?.camera || this.capture !== capture || this.closed) return;
    clearTimeout(capture.replyUnmuteTimer);
    capture.replyUnmuteTimer = null;
    if (this.cameraReplyMuted(capture)) return;
    capture.replyMutes.push({ from: capture.samples, to: Infinity });
    this.refreshBadge();
  }
  scheduleCameraReplyUnmute(capture, tailMs = PLAYBACK_GATE_TAIL_MS) {
    if (!capture?.camera || !this.cameraReplyMuted(capture)) return;
    clearTimeout(capture.replyUnmuteTimer);
    capture.replyUnmuteTimer = setTimeout(() => {
      capture.replyUnmuteTimer = null;
      // Another reply started playing in the meantime: stay muted until that one ends.
      if (this.lastSpeech?.state === 'playing' || !this.cameraReplyMuted(capture)) return;
      capture.replyMutes.at(-1).to = capture.samples;
      if (this.capture === capture && !this.closed) this.refreshBadge();
    }, tailMs);
    capture.replyUnmuteTimer.unref?.();
  }
  // Cancel / Resume (Ctrl+Shift+0) never ends a camera-mode session: only Ctrl+Shift+8 or 7, or 10 minutes without
  // accepted speech, do. One thing per press, in this order: a reply being prepared or read is stopped (it can be
  // resumed); else what was dictated but is not pasted yet is discarded; else a stopped reply is resumed. Text already
  // pasted and a waiting talk-back are left alone. Returns whether a camera session took the press.
  cancelCameraOnly() {
    const c = this.capture;
    if (!c?.camera || c.ending) return false;
    const wasSpeaking = !!(this.lastSpeech && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech.state));
    this.flash = null;
    if (wasSpeaking) {
      this.cancelSpeech();
      void this.cue('tick');
    } else if (this.discardCameraPending(c)) void this.cue('disarmCue');
    else {
      void this.cue('tick');
      if (this.stoppedReply?.length && !this.paused) this.resumeStopped();
    }
    this.refreshBadge();
    return true;
  }
  // Throws away what was dictated in this session but is not pasted yet: pieces waiting to be judged or pasted
  // (discardGeneration), and the turn still being spoken or settling, which is ended at its next pause and dropped whole
  // (discardBeforeSample: it started before this mic-side sample). Returns whether there was anything.
  discardCameraPending(capture) {
    if (!capture.speechPending && !capture.parts.length && !capture.unpastedPieces) return false;
    capture.discardGeneration++;
    capture.discardBeforeSample = capture.samples;
    capture.parts = [];
    this.engine.flushTurn?.(capture.id);
    return true;
  }
  // Releases chunks from the 250 ms PCM delay line in exact 1-in-1-out order, zeroing only samples at/after
  // muteFromSample (mic-side sample count) and samples inside a reply span (replyMutes). Unmuting resets muteFromSample
  // to Infinity so any first word still in the FIFO passes through unclipped.
  drainCameraFifo(capture, drainAll = false) {
    if (!capture?.audioFifo?.length) return;
    const delaySamples = capture.audioDelaySamples || 0;
    while (
      capture.audioFifo.length &&
      (drainAll ||
        capture.audioFifoSamples - (capture.audioFifo[0].endSample - capture.audioFifo[0].startSample) >= delaySamples)
    ) {
      const item = capture.audioFifo.shift();
      const len = item.endSample - item.startSample;
      capture.audioFifoSamples -= len;
      let out = item.pcm;
      if (item.startSample >= capture.muteFromSample) {
        out = Buffer.alloc(item.pcm.length);
      } else if (item.endSample > capture.muteFromSample) {
        const keepBytes = (capture.muteFromSample - item.startSample) * 2;
        out = Buffer.alloc(item.pcm.length);
        item.pcm.copy(out, 0, 0, keepBytes);
      }
      for (const span of capture.replyMutes || []) {
        const from = Math.max(span.from, item.startSample),
          to = Math.min(span.to, item.endSample);
        if (from >= to) continue;
        if (out === item.pcm) out = Buffer.from(item.pcm);
        out.fill(0, (from - item.startSample) * 2, (to - item.startSample) * 2);
      }
      this.engine.audio(capture.id, out);
    }
    // Spans that ended before everything still in the delay line are done.
    if (capture.replyMutes?.length) {
      const oldest = capture.audioFifo.length ? capture.audioFifo[0].startSample : capture.samples;
      capture.replyMutes = capture.replyMutes.filter(span => span.to > oldest);
    }
  }
  // Re-evaluates real-time PCM muting and early look-away turn-flush from the latest camera & VAD state.
  updateCameraAwayGate(capture) {
    if (!capture?.camera || capture.ending || this.capture !== capture || this.closed) return;
    const info = capture.cameraInfo;
    if (!info || info.firstUsableT === null) return;

    // First facing frame unmutes immediately (0 ms debounce) so the 250 ms FIFO preserves the first word intact.
    if (info.facing === true || info.state === 'ready') {
      capture.muteFromSample = Infinity;
      clearTimeout(capture.awayFlushTimer);
      capture.awayFlushTimer = null;
      return;
    }

    const away = isAwayState(info.state);

    // Mid-sentence speech while continuously away longer than GLANCE_GRACE_SEC: record exact look-away time,
    // mute now, and flush turn so CameraGate cuts right at notFacingSinceT without re-deriving it.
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
      if (capture.muteFromSample === Infinity) capture.muteFromSample = capture.samples;
      this.engine.flushTurn?.(capture.id);
      return;
    }

    if (!away) return;

    // Idle & away: mute immediately so speech or room noise while away is never sent to Silero/Parakeet.
    if (!capture.speechPending) {
      clearTimeout(capture.awayFlushTimer);
      capture.awayFlushTimer = null;
      if (capture.muteFromSample === Infinity) capture.muteFromSample = capture.samples;
      return;
    }

    // Finished speaking (Silero silent) while debounced away: wait LOOK_AWAY_FLUSH_DELAY_MS, then mute & flush early.
    if (!capture.speechActive && !capture.awayFlushedTurn && !capture.awayFlushTimer) {
      const waitMs = Number.isFinite(this.lookAwayFlushDelayMs) ? this.lookAwayFlushDelayMs : LOOK_AWAY_FLUSH_DELAY_MS;
      capture.awayFlushTimer = setTimeout(() => {
        capture.awayFlushTimer = null;
        if (this.capture !== capture || capture.ending || this.closed) return;
        const cur = capture.cameraInfo;
        if (!cur || !isAwayState(cur.state) || cur.facing === true) return;
        if (capture.speechActive || !capture.speechPending || capture.awayFlushedTurn) return;
        capture.awayFlushedTurn = true;
        if (capture.muteFromSample === Infinity) capture.muteFromSample = capture.samples;
        this.engine.flushTurn?.(capture.id);
      }, waitMs);
      capture.awayFlushTimer.unref?.();
    }
  }
  async startCameraCapture({ talkback = false } = {}) {
    if (this.state === 'loading' && this.readying) await this.readying.catch(() => {});
    if (this.closed || this.paused) {
      await this.input.request('capture-reset');
      return;
    }
    if (this.state !== 'ready') {
      await this.input.request('capture-reset');
      this.rejectPress(
        this.state === 'transcribing'
          ? 'Still transcribing the previous dictation. Try again in a moment.'
          : 'Confab is busy. Try again in a moment.'
      );
      return;
    }
    this.cancelSpeech();
    const delayMs = Number.isFinite(this.cameraAudioDelayMs) ? this.cameraAudioDelayMs : CAMERA_AUDIO_DELAY_MS;
    const capture = (this.capture = {
      id: crypto.randomUUID(),
      parts: [],
      sessionParts: [],
      pastedCount: 0,
      samples: 0,
      peak: 0,
      sumSquares: 0,
      talkback,
      camera: true,
      cameraState: 'starting',
      cameraInfo: null,
      audioDelaySamples: Math.max(0, Math.round(delayMs * 16)),
      audioFifo: [],
      audioFifoSamples: 0,
      muteFromSample: Infinity,
      replyMutes: [],
      replyUnmuteTimer: null,
      discardGeneration: 0,
      discardBeforeSample: 0,
      unpastedPieces: 0,
      speechPending: false,
      speechActive: false,
      awayFlushedTurn: false,
      graceCutAt: null,
      awayFlushTimer: null,
      activityTimer: null,
      pressedAt: Date.now(),
      turns: Promise.resolve()
    });
    this.state = 'recording';
    this.metrics.captures++;
    this.flash = null;
    this.refreshBadge();
    const session = this.cameraFactory ? this.cameraFactory({ capture }) : createStubCameraSession();
    capture.cameraSession = session;
    // Start the camera in parallel without delaying the microphone or start beep.
    let cameraFailed = null;
    const onCameraError = error => {
      if (this.capture !== capture || this.closed) return;
      if (!capture.live) {
        cameraFailed = error;
        return;
      }
      this.actions = this.actions.then(() => this.failCameraSession(capture, error)).catch(e => this.failCapture(e));
    };
    const startCamera = () => {
      try {
        const p = session.start?.({
          talkback: capture.talkback,
          // Always use mic-side sample count (samples received), never the count forwarded out of the FIFO.
          audioTime: () => capture.samples / 16000,
          onState: next => {
            if (this.capture !== capture || this.closed) return;
            capture.cameraState = next;
            this.refreshBadge();
          },
          onFrame: info => {
            if (this.capture !== capture || this.closed) return;
            capture.cameraInfo = info;
            this.updateCameraAwayGate(capture);
          },
          getDiagnostics: () => ({
            muted: Number.isFinite(capture.muteFromSample) || this.cameraReplyMuted(capture),
            lastDrop: this.lastCameraDrop || null,
            lastTrim: this.lastCameraTrim || null
          }),
          onError: onCameraError
        });
        Promise.resolve(p).catch(onCameraError);
      } catch (error) {
        onCameraError(error);
      }
    };
    try {
      await this.engine.start(capture.id, e => this.receiveCamera(capture, e), { camera: true });
      if (this.closed || this.capture !== capture) {
        this.closeCameraSession(session);
        return;
      }
      startCamera();
      await this.audio.start(pcm => {
        if (this.capture !== capture) return;
        this.metrics.frames++;
        const startSample = capture.samples;
        const n = pcm.length >> 1;
        for (let i = 0; i + 1 < pcm.length; i += 2) {
          const sample = pcm.readInt16LE(i) / 32768;
          capture.samples++;
          capture.peak = Math.max(capture.peak, Math.abs(sample));
          capture.sumSquares += sample * sample;
        }
        capture.audioFifo.push({ pcm, startSample, endSample: capture.samples });
        capture.audioFifoSamples += n;
        this.drainCameraFifo(capture, false);
      });
      if (this.closed || this.capture !== capture) {
        this.closeCameraSession(session);
        return;
      }
      if (cameraFailed) {
        await this.failCameraSession(capture, cameraFailed);
        return;
      }
      capture.live = true;
      capture.liveAt = Date.now();
      void this.cue('cue', true);
      this.refreshBadge();
      this.lastMicStartMs = Date.now() - capture.pressedAt;
    } catch (error) {
      this.clearCameraTimers(capture);
      this.discardCameraFifo(capture);
      this.closeCameraSession(session);
      if (this.capture !== capture) return;
      this.capture = null;
      this.state = 'ready';
      try {
        this.engine.cancel(capture.id);
      } catch {}
      await this.input.request('capture-reset');
      this.rejectPress(
        'Microphone unavailable, so nothing was recorded: ' +
          (error.message || 'it could not be opened') +
          ' Check that a microphone is connected, enabled and allowed for desktop apps.'
      );
      return;
    }
    this.cameraIdle(capture);
  }
  closeCameraSession(session) {
    if (!session) return;
    try {
      Promise.resolve(session.stop?.()).catch(() => {});
    } catch {}
    try {
      Promise.resolve(session.close?.()).catch(() => {});
    } catch {}
  }
  // Fail-closed camera error (busy, denied, missing): end the session without transcribing and notify the user.
  async failCameraSession(capture, error) {
    if (this.capture !== capture) return;
    this.capture = null;
    clearTimeout(capture.limit);
    clearTimeout(capture.deadline);
    this.clearCameraTimers(capture);
    this.discardCameraFifo(capture);
    try {
      await Promise.resolve(this.audio.stop()).catch(() => {});
    } catch {}
    this.closeCameraSession(capture.cameraSession);
    try {
      this.engine.cancel(capture.id);
    } catch {}
    await this.input.request('capture-reset');
    if (!this.closed) {
      this.state = 'ready';
      this.rejectPress(
        'Camera unavailable: ' +
          (error?.message || 'the camera could not be opened.') +
          ' Turn off Camera mode in the tray to dictate with the microphone only.'
      );
    }
  }
  // (Re)starts the no-accepted-speech timer that ends an idle camera-mode session.
  cameraIdle(capture) {
    clearTimeout(capture.limit);
    capture.limit = setTimeout(() => {
      this.actions = this.actions.then(() => this.stopCameraCapture({ idle: true })).catch(e => this.failCapture(e));
    }, this.cameraIdleMs);
    capture.limit.unref?.();
  }
  async stopCameraCapture({ idle = false } = {}) {
    const capture = this.capture;
    if (!capture?.camera || capture.ending) return;
    clearTimeout(capture.limit);
    this.clearCameraTimers(capture);
    capture.ending = true;
    capture.idleEnded = idle;
    this.endedAt = Date.now();
    this.refreshBadge();
    await Promise.resolve(this.audio.stop()).catch(() => {});
    // Drain the remaining <= 250 ms FIFO into the speech engine on hotkey stop so tail words are never lost.
    this.drainCameraFifo(capture, true);
    try {
      await Promise.resolve(capture.cameraSession?.stop?.()).catch(() => {});
    } catch {}
    await this.input.request('capture-reset');
    this.engine.end(capture.id);
    void Promise.resolve()
      .then(() => (idle ? this.audio.limitCue() : this.audio.cue(false)))
      .catch(() => this.failure('Recording stopped, but the speaker cue failed. Check your speakers.'));
    if (idle)
      this.failure(
        'Camera dictation stopped after ' + Math.round(this.cameraIdleMs / 60000) + ' minutes without speech.'
      );
    capture.deadline = setTimeout(() => this.endCameraCapture(capture), this.lazy ? 180000 : 90000);
    capture.deadline.unref?.();
  }
  async endCameraCapture(capture) {
    if (this.capture !== capture) return;
    clearTimeout(capture.deadline);
    clearTimeout(capture.limit);
    this.clearCameraTimers(capture);
    await capture.turns.catch(() => {});
    if (this.capture !== capture) return;
    this.closeCameraSession(capture.cameraSession);
    this.capture = null;
    this.state = 'ready';
    this.lastCapture = {
      samples: capture.samples,
      peak: capture.peak,
      rms: capture.samples ? Math.sqrt(capture.sumSquares / capture.samples) : 0,
      recognized: capture.heard === true
    };
    this.refreshBadge();
  }
  recordCameraDrop(verdict) {
    this.metrics.cameraDropped = (this.metrics.cameraDropped || 0) + 1;
    this.lastCameraDrop = {
      at: Date.now(),
      reason: verdict?.reason || 'unknown',
      presentShare: Number.isFinite(verdict?.presentShare) ? verdict.presentShare : null,
      facingShare: Number.isFinite(verdict?.facingShare) ? verdict.facingShare : null,
      maxAwaySec: Number.isFinite(verdict?.maxAwaySec) ? verdict.maxAwaySec : null,
      ...(Number.isFinite(verdict?.lipRange) ? { lipRange: verdict.lipRange } : {}),
      ...(Number.isFinite(verdict?.lipVel) ? { lipVel: verdict.lipVel } : {})
    };
  }
  recordCameraLipSkip(verdict) {
    this.metrics.cameraLipSkipped = (this.metrics.cameraLipSkipped || 0) + 1;
    this.lastCameraLipSkip = {
      at: Date.now(),
      reason: verdict?.lipSkipReason || 'too_few_frames',
      frames: Number.isFinite(verdict?.lipFrames) ? verdict.lipFrames : 0
    };
  }
  recordCameraTrim(verdict) {
    this.metrics.cameraTrimmed = (this.metrics.cameraTrimmed || 0) + 1;
    this.lastCameraTrim = {
      at: Date.now(),
      trimmedWords: verdict.trimmedWords,
      trimmedSec: verdict.trimmedSec,
      maxAwaySec: Number.isFinite(verdict.maxAwaySec) ? verdict.maxAwaySec : null
    };
  }
  receiveCamera(capture, event) {
    if (this.capture !== capture || this.closed) return;
    if (event.type === 'activity') {
      capture.speechPending = true;
      capture.speechActive = true;
      clearTimeout(capture.awayFlushTimer);
      capture.awayFlushTimer = null;
      clearTimeout(capture.activityTimer);
      capture.activityTimer = setTimeout(() => {
        capture.activityTimer = null;
        if (this.capture !== capture || this.closed) return;
        capture.speechActive = false;
        this.updateCameraAwayGate(capture);
      }, ACTIVITY_QUIET_MS);
      capture.activityTimer.unref?.();
      this.updateCameraAwayGate(capture);
      return;
    }
    if (event.type === 'final') {
      const trimmedText = typeof event.text === 'string' ? event.text.trim() : '';
      if (trimmedText) {
        capture.parts.push({
          text: trimmedText,
          timing: event.timing,
          words: wordIntervals(event)
        });
      }
      // A turn longer than the 24 s decode window arrives in pieces; join until its real end.
      if (event.timing?.reason === 'length-limit') return;
      capture.speechPending = false;
      capture.speechActive = false;
      capture.awayFlushedTurn = false;
      const forcedCutAt = capture.graceCutAt;
      capture.graceCutAt = null;
      this.clearCameraTimers(capture);
      this.updateCameraAwayGate(capture);
      const parts = capture.parts.splice(0);
      if (!parts.length) return;
      const firstTiming = parts[0].timing,
        nativeStart = firstTiming?.parts?.[0]?.nativeStart ?? firstTiming?.nativeStart;
      // Discarded with Cancel while it was being spoken or settling (discardCameraPending).
      if (Number.isFinite(firstTiming?.start) && firstTiming.start * 16000 < capture.discardBeforeSample) return;
      const allParts = parts.flatMap(p => (Array.isArray(p.timing?.parts) ? p.timing.parts : []));
      const allWords = parts.every(p => Array.isArray(p.words) && p.words.length) ? parts.flatMap(p => p.words) : null;
      const text = parts.map(p => p.text).join(' '),
        timing = {
          start: firstTiming?.start,
          ...(Number.isFinite(nativeStart) ? { nativeStart } : {}),
          end: parts[parts.length - 1].timing?.end,
          reason: parts[parts.length - 1].timing?.reason,
          ...(allParts.length ? { parts: allParts } : {}),
          ...(allWords ? { words: allWords } : {}),
          ...(Number.isFinite(forcedCutAt) ? { forcedCutAt } : {})
        };
      // A piece counts as not pasted yet (unpastedPieces) until its paste begins or it is dropped.
      const piece = { generation: capture.discardGeneration, unpasted: true };
      capture.unpastedPieces++;
      capture.turns = capture.turns
        .then(() => this.cameraPiece(capture, text, timing, piece))
        .catch(e => this.failure('Camera dictation paste failed: ' + (e.message || 'unknown error')))
        .then(() => this.cameraPieceLeft(capture, piece));
      return;
    }
    if (event.type === 'capture-done') {
      void capture.turns.then(() => this.endCameraCapture(capture));
      return;
    }
    if (event.type === 'error') this.failCapture(Error(event.message || 'Speech recognition failed.'));
  }
  cameraPieceLeft(capture, piece) {
    if (!piece?.unpasted) return;
    piece.unpasted = false;
    capture.unpastedPieces--;
  }
  async cameraPiece(capture, text, timing, piece = null) {
    if (this.closed || this.capture !== capture) return;
    const verdict = capture.cameraSession?.acceptTurn
      ? await capture.cameraSession.acceptTurn(timing, capture)
      : { accept: true };
    if (this.closed || this.capture !== capture) return;
    // Discarded with Cancel while it waited to be judged or pasted.
    if (piece && piece.generation !== capture.discardGeneration) return;
    if (!verdict || verdict.accept !== true) {
      this.recordCameraDrop(verdict);
      return;
    }
    if (verdict.lipSkipped === true) this.recordCameraLipSkip(verdict);
    if (verdict.trimmed === true && Number.isInteger(verdict.keepWords)) {
      const kept = sliceKeptText(text, timing?.words, verdict.keepWords);
      if (!kept) {
        this.recordCameraDrop({ ...verdict, reason: 'looking_away' });
        return;
      }
      text = kept;
      this.recordCameraTrim(verdict);
    }
    capture.heard = true;
    this.metrics.transcripts++;
    if (!capture.ending) this.cameraIdle(capture);
    // Talk-back matches against the whole session's draft, not just the latest piece.
    capture.sessionParts.push(text);
    if (capture.talkback) {
      try {
        this.onTalkback(capture.sessionParts.join(' '));
      } catch {}
      if (this.readAloud && !capture.ttsPrewarmed) {
        capture.ttsPrewarmed = true;
        this.engine.prewarm?.('tts');
      }
    }
    this.pendingDraft = text;
    try {
      this.saveDraft(text);
    } catch {}
    // Only wait for hotkey modifier release on a final piece flushed by hotkey stop (never mid-session).
    if (capture.ending && !capture.idleEnded && this.endedAt) {
      await delay(Math.max(0, 800 - (Date.now() - this.endedAt)));
      if (this.closed || this.capture !== capture) return;
    }
    // Camera mode never sends Enter, in plain or talk-back dictation.
    this.cameraPieceLeft(capture, piece);
    const result = await this.input.insert(text, false, { separate: capture.pastedCount > 0 });
    this.lastInsertion = result;
    if (this.closed || this.capture !== capture) return;
    if (result.status !== 'inserted')
      this.lastRefusal = {
        at: Date.now(),
        status: result.status,
        reason: result.reason || null,
        detail: result.detail || null,
        armedAtStart: this.input.lastArm ? this.input.lastArm.status === 'armed' : null,
        armDetail:
          this.input.lastArm && this.input.lastArm.status !== 'armed'
            ? [this.input.lastArm.reason, this.input.lastArm.detail].filter(Boolean).join(': ')
            : null
      };
    if (result.status === 'inserted') {
      this.metrics.insertions++;
      capture.pastedCount++;
      // If the user cleared or sent the target box between pieces, start a fresh talk-back draft from this piece.
      if (result.wasEmpty === true && capture.sessionParts.length > 1) {
        capture.sessionParts = [text];
        if (capture.talkback) {
          try {
            this.onTalkback(text);
          } catch {}
        }
      }
      this.clearDraft(text);
      this.pendingDraft = null;
      this.flashBadge('pasted', 1200);
      if (result.clipboardRestored === false)
        this.failure('Text was inserted, but the previous clipboard could not be restored. Check your clipboard.');
    } else
      await this.fallback(
        text,
        result.status === 'uncertain'
          ? 'Insertion could not be verified. Check the input box before pasting.'
          : ['focus_changed', 'field_changed', 'not_editable', 'not_armed'].includes(result.reason)
            ? 'Not pasted: focus was not in the box where you started dictating.'
            : 'Draft was not inserted.'
      );
    this.refreshBadge();
  }
}

module.exports = { CameraMode, createStubCameraSession, sliceKeptText, isAwayState, ACTIVITY_QUIET_MS };
