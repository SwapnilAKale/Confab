'use strict';
// Dictation capture: PcController methods (attached to its prototype in controller.cjs; `this` is the controller).
const crypto = require('node:crypto');
const { delay } = require('./controller-helpers.cjs');
const latency = require('../latency-timing.cjs');
class DictationCapture {
  async startCapture({ talkback = false, prompt = false } = {}) {
    if (this.cameraMode && !prompt) return this.startCameraCapture({ talkback });
    // A press during startup waits for it instead of being dropped.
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
          : this.state === 'refining'
            ? 'Still refining the previous prompt. Try again in a moment.'
            : 'Confab is busy. Try again in a moment.'
      );
      return;
    }
    this.cancelSpeech();
    const capture = (this.capture = {
      id: crypto.randomUUID(),
      parts: [],
      samples: 0,
      peak: 0,
      sumSquares: 0,
      talkback,
      prompt,
      pressedAt: Date.now()
    });
    this.state = 'recording';
    this.metrics.captures++;
    this.flash = null;
    this.refreshBadge();
    // The badge shows Starting at once. The microphone opens now; the recording colour and the start
    // cue come together when capture is really live. Audio is buffered while models load and the
    // focused box is checked in the background.
    try {
      await this.engine.start(capture.id, e => this.receive(capture, e));
      if (this.closed || this.capture !== capture) return;
      // Resolves once the microphone records (the threaded audio opens it off the main thread).
      await this.audio.start(pcm => {
        if (this.capture !== capture) return;
        this.metrics.frames++;
        for (let i = 0; i + 1 < pcm.length; i += 2) {
          const sample = pcm.readInt16LE(i) / 32768;
          capture.samples++;
          capture.peak = Math.max(capture.peak, Math.abs(sample));
          capture.sumSquares += sample * sample;
        }
        this.engine.audio(capture.id, pcm);
      });
      if (this.closed || this.capture !== capture) return;
      capture.live = true;
      void this.cue('cue', true);
      this.refreshBadge();
      this.lastMicStartMs = Date.now() - capture.pressedAt;
    } catch (error) {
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
    capture.limit = setTimeout(() => {
      this.actions = this.actions.then(() => this.endCapture({ limit: true })).catch(e => this.failCapture(e));
    }, this.maxRecordingMs);
  }
  // limit: stopped by maxRecordingMs, not by a press; the limit cue replaces the stop cue.
  async endCapture({ limit = false } = {}) {
    const capture = this.capture;
    if (capture?.camera) return this.stopCameraCapture();
    if (!capture || capture.voice || this.state !== 'recording') return;
    if (latency.enabled) {
      // A stop key seen during this recording; a time-limit stop starts the clock now.
      const keyAt = this.stopKeyAt;
      capture.timing = {
        stop: !limit && keyAt >= capture.pressedAt ? keyAt : latency.now(),
        ...(limit ? { limit: true } : {})
      };
      this.stopKeyAt = null;
    }
    clearTimeout(capture.limit);
    this.state = 'transcribing';
    this.endedAt = Date.now();
    // Watches the stop hotkey's keys until the paste, which starts once they are released (see finish).
    this.input.watchKeysAfterStop?.();
    this.refreshBadge();
    await Promise.resolve(this.audio.stop()).catch(() => {});
    if (capture.timing) capture.timing.captureEnd = latency.now();
    await this.input.request('capture-reset');
    capture.deadline = setTimeout(
      () => this.failCapture(Error('Transcription timed out.')),
      this.lazy ? 180000 : 90000
    );
    capture.deadline.unref?.();
    this.engine.end(capture.id);
    void Promise.resolve()
      .then(() => (limit ? this.audio.limitCue() : this.audio.cue(false)))
      .catch(() => this.failure('Recording stopped, but the speaker cue failed. Check your speakers.'));
  }
  receive(capture, event) {
    if (this.capture !== capture || this.closed) return;
    if (event.type === 'final' && typeof event.text === 'string' && event.text.trim())
      capture.parts.push(event.text.trim());
    else if (event.type === 'capture-done') {
      if (capture.timing && event.timing) Object.assign(capture.timing, event.timing);
      void this.finish(capture).catch(e => this.failCapture(e));
    } else if (event.type === 'error') this.failCapture(Error(event.message || 'Speech recognition failed.'));
  }
  async finish(capture) {
    clearTimeout(capture.deadline);
    clearTimeout(capture.limit);
    let text = capture.parts.join(' ');
    this.metrics.transcripts++;
    this.lastCapture = {
      samples: capture.samples,
      peak: capture.peak,
      rms: capture.samples ? Math.sqrt(capture.sumSquares / capture.samples) : 0,
      recognized: !!text
    };
    // Talk-back drafts are recorded in memory for turn matching whether pasted or left on the clipboard.
    if (text && capture.talkback) {
      try {
        this.onTalkback(text);
      } catch {}
      if (this.readAloud) this.engine.prewarm?.('tts');
    }
    if (text) {
      let multiline = false,
        promptWarnings = [];
      if (capture.prompt) {
        if (typeof this.refinePrompt === 'function') {
          this.state = 'refining';
          capture.refineAbort = new AbortController();
          this.refreshBadge();
          if (capture.timing) capture.timing.refineStart = latency.now();
          try {
            const refined = await this.refinePrompt(text, {
              signal: capture.refineAbort.signal
            });
            if (capture.timing) capture.timing.refineEnd = latency.now();
            if (this.closed || this.capture !== capture) return;
            if (refined?.discard) {
              this.input.unwatchKeysAfterStop?.();
              latency.print(capture.timing, 'discarded by prompt mode');
              this.capture = null;
              this.state = 'ready';
              this.refreshBadge();
              this.notify.info?.('Nothing pasted — dictation sounded like fillers or "never mind".');
              return;
            }
            if (refined?.ok && typeof refined.text === 'string' && refined.text.trim()) {
              text = refined.text.trim();
              multiline = true;
              this.metrics.promptsRefined++;
              if (Array.isArray(refined.warnings) && refined.warnings.length) promptWarnings = refined.warnings;
            } else if (!refined?.cancelled) {
              this.failure(
                'Prompt refinement failed (' + (refined?.error || 'unknown error') + '). Pasting raw dictation.'
              );
            }
          } catch (error) {
            if (capture.timing) capture.timing.refineEnd = latency.now();
            if (this.closed || this.capture !== capture) return;
            this.failure(
              'Prompt refinement failed (' + (error?.message || 'unknown error') + '). Pasting raw dictation.'
            );
          } finally {
            capture.refineAbort = null;
          }
        } else {
          this.failure('Prompt mode is not configured. Open tray → Prompt mode… Pasting raw dictation.');
        }
      }
      this.pendingDraft = text;
      try {
        this.saveDraft(text);
      } catch {}
      if (capture.timing) capture.timing.readyToPaste = latency.now();
      // Paste once the stop hotkey's keys are released, checked every 10 ms and never later than 800 ms after the
      // stop: a paste while they are held is refused as typing (or would land as Ctrl+Shift+V). An input that cannot
      // tell waits the full 800 ms.
      const pasteBy = this.endedAt + 800;
      if (typeof this.input.keysReleasedSinceStop === 'function')
        while (Date.now() < pasteBy && !this.input.keysReleasedSinceStop()) await delay(10);
      else await delay(Math.max(0, pasteBy - Date.now()));
      if (this.closed || this.capture !== capture) return;
      // No key went down since the hotkey was released: the paste skips its wait for typing in the box.
      const quiet = this.input.quietSinceStop?.() === true;
      if (capture.timing) {
        const releasedAt = this.input.stopKeys?.releasedAt;
        if (Number.isFinite(releasedAt)) capture.timing.keysReleased = releasedAt;
        capture.timing.typingCheck = quiet ? 'skipped' : 'full';
      }
      this.input.unwatchKeysAfterStop?.();
      if (capture.timing) {
        capture.timing.injectStart = latency.now();
        this.input.insertTiming = null;
      }
      const options = { ...(multiline ? { multiline: true } : {}), ...(quiet ? { quiet: true } : {}) };
      const result = Object.keys(options).length
        ? await this.input.insert(text, this.autoSend, options)
        : await this.input.insert(text, this.autoSend);
      if (capture.timing) {
        capture.timing.injectEnd = latency.now();
        const stamps = this.input.insertTiming;
        if (stamps) {
          if (Number.isFinite(stamps.clipboardSet)) capture.timing.clipboardSet = stamps.clipboardSet;
          if (Number.isFinite(stamps.pasteSent)) capture.timing.pasteSent = stamps.pasteSent;
        }
        latency.print(capture.timing, result.status + (result.reason ? ' (' + result.reason + ')' : ''));
      }
      this.lastInsertion = result;
      // Why a dictation was not pasted (codes only): the refusal, the check that failed, and whether the box was
      // confirmed when recording started. Kept until the next refusal, so a later successful paste does not hide it.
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
        this.clearDraft(text);
        this.pendingDraft = null;
        this.capture = null;
        this.state = 'ready';
        this.flashBadge('pasted', 1500);
        if (promptWarnings.length) this.notify.info?.('Prompt pasted — ' + promptWarnings.join(' '));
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
    } else {
      this.input.unwatchKeysAfterStop?.();
      latency.print(capture.timing, 'no speech recognized');
      this.capture = null;
      this.state = 'ready';
      this.rejectPress(
        capture.peak === 0
          ? 'The microphone returned silent audio. Check that it is unmuted and the correct default device is selected.'
          : 'No speech was recognized. Check your microphone and try again.'
      );
    }
    if (this.capture === capture) {
      this.capture = null;
      this.state = 'ready';
    }
    this.refreshBadge();
  }
  async fallback(text, prefix = 'Draft was not inserted.') {
    this.pendingDraft = text;
    let saved = false;
    try {
      this.saveDraft(text);
      saved = true;
    } catch {}
    this.metrics.fallbacks++;
    let copied = false;
    for (let i = 0; i < 5 && !copied; i++) {
      try {
        this.input.api.setClipboard(text);
        copied = true;
      } catch {
        await delay(100);
      }
    }
    if (
      this.capture &&
      !this.capture.voice &&
      !this.capture.camera &&
      (this.state === 'transcribing' || this.state === 'refining')
    ) {
      this.capture = null;
      this.state = 'ready';
    }
    void this.cue('errorCue');
    this.flashBadge('not-pasted', 3000);
    this.failure(
      prefix +
        (copied
          ? ' It is on the clipboard, ready to paste.'
          : saved
            ? ' Clipboard is busy. Your draft is saved in your Confab profile drafts folder.'
            : ' Clipboard and draft storage both failed. Keep Confab running and check disk space.')
    );
  }
  failCapture(error) {
    const capture = this.capture;
    this.capture = null;
    this.input?.unwatchKeysAfterStop?.();
    clearTimeout(capture?.limit);
    clearTimeout(capture?.deadline);
    capture?.refineAbort?.abort();
    if (capture?.camera) {
      this.clearCameraTimers(capture);
      this.discardCameraFifo(capture);
    } else if (capture?.voiceCamera) this.clearCameraTimers(capture);
    clearTimeout(capture?.gateTimer);
    clearTimeout(capture?.listeningTimer);
    try {
      Promise.resolve(this.audio.stop()).catch(() => {});
    } catch {}
    if (capture?.cameraSession) this.closeCameraSession(capture.cameraSession);
    if (capture) this.engine.cancel(capture.id);
    void this.input.request('capture-reset');
    if (capture?.voice) void this.input.request('voice-reset');
    if (!this.closed) this.state = 'ready';
    const partial = capture?.voice || capture?.camera ? capture.parts.map(p => p.text) : capture?.parts || [];
    if (partial.length)
      void this.fallback(
        partial.join(' '),
        capture.voice
          ? 'Voice mode stopped: ' + (error.message || 'recording failed') + ' Your unsent words were saved.'
          : 'Recording failed; the partial draft was saved.'
      );
    else if (!this.closed) this.rejectPress(error.message || 'Recording failed. Check your microphone.');
  }
  // discard (Disarm): drop the audio and any partial text; otherwise a partial draft is kept.
  async cancelCapture({ discard = false } = {}) {
    const capture = this.capture;
    this.capture = null;
    this.input?.unwatchKeysAfterStop?.();
    clearTimeout(capture?.limit);
    clearTimeout(capture?.deadline);
    capture?.refineAbort?.abort();
    if (capture?.camera) {
      this.clearCameraTimers(capture);
      this.discardCameraFifo(capture);
    } else if (capture?.voiceCamera) this.clearCameraTimers(capture);
    clearTimeout(capture?.gateTimer);
    clearTimeout(capture?.listeningTimer);
    try {
      await this.audio.stop();
    } catch {}
    if (capture?.cameraSession) this.closeCameraSession(capture.cameraSession);
    this.refreshBadge();
    if (capture) {
      this.engine.cancel(capture.id);
      const partial = capture.voice || capture.camera ? capture.parts.map(p => p.text) : capture.parts;
      if (partial.length && !discard)
        await this.fallback(partial.join(' '), 'Recording cancelled; partial draft saved.');
    }
    if (!this.closed) this.state = 'ready';
    await this.input.request('capture-reset');
    if (capture?.voice) await this.input.request('voice-reset');
  }
}
module.exports = { DictationCapture };
