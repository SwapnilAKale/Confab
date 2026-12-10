'use strict';
const { MAX_RECORDING_MS, VOICE_IDLE_MS } = require('./controller-constants.cjs'),
  { shortReason, joinWavs, pauseExpected, voiceUnits } = require('./controller-helpers.cjs');
const { DictationCapture } = require('./controller-capture.cjs'),
  { VoiceMode } = require('./controller-voice.cjs'),
  { ReplySpeech } = require('./controller-speech.cjs');
const { SelfEcho } = require('./self-echo.cjs');
// Copies the methods of each group onto `target` as non-enumerable properties, like methods declared in a class.
function addMethods(target, ...groups) {
  for (const group of groups)
    for (const name of Object.getOwnPropertyNames(group.prototype)) {
      if (name === 'constructor') continue;
      Object.defineProperty(target, name, {
        ...Object.getOwnPropertyDescriptor(group.prototype, name),
        enumerable: false
      });
    }
}
// Generic native dictation. No agent-specific dependency.
class PcController {
  // onTalkback(text): talk-back dictation produced this draft. onDisarm(): cancel the pending talk-back; returns whether one was pending.
  // spoken: how much of a reply is read aloud ({sentences, chars}; 0 and 0 = the full reply).
  // maxRecordingMs: a dictation still recording after this long stops with the limit cue and is pasted as usual,
  // so a forgotten recording cannot keep the microphone open.
  constructor({
    engine,
    audio,
    input,
    notify,
    saveDraft,
    clearDraft,
    autoSend = false,
    lazy = false,
    onTalkback = () => {},
    onDisarm = () => false,
    spoken = { sentences: 0, chars: 0 },
    maxRecordingMs = MAX_RECORDING_MS,
    voiceIdleMs = VOICE_IDLE_MS,
    bargeIn = true,
    speakerMode = false,
    clock = Date.now
  }) {
    // bargeIn: speaking stops a reply in voice mode (settings voiceInterrupt). Off, only the keys stop it.
    // speakerMode: user-selected speaker mode (settings speakerMode): keeps voice barge-in off so speakers never echo-cut.
    Object.assign(this, {
      engine,
      audio,
      input,
      notify,
      saveDraft,
      clearDraft,
      autoSend,
      lazy,
      onTalkback,
      onDisarm,
      spoken,
      maxRecordingMs,
      voiceIdleMs,
      bargeIn,
      speakerMode
    });
    this.readAloud = true;
    this.pendingReplies = 0;
    this.replies = [];
    this.read = [];
    // clock: time for the voice-mode loudness and self-echo timeline (tests use a simulated one).
    this.clock = clock;
    this.selfEcho = new SelfEcho({ clock });
    this.state = 'loading';
    this.metrics = {
      captures: 0,
      frames: 0,
      transcripts: 0,
      insertions: 0,
      fallbacks: 0,
      replies: 0,
      suppressed: 0,
      played: 0,
      voiceTurns: 0,
      voiceSent: 0,
      interruptions: 0,
      echoDropped: 0
    };
    this.speech = Promise.resolve();
    this.actions = Promise.resolve();
    this.generation = 0;
    input.on('capture', e => {
      this.actions = this.actions
        .then(() => (e.action === 'start' ? this.startCapture({ talkback: e.talkback === true }) : this.endCapture()))
        .catch(e => this.failCapture(e));
    });
    input.on('mute', () => this.toggleMute());
    input.on('voice', e => {
      this.actions = this.actions
        .then(() => (e.action === 'start' ? this.startVoice() : this.stopVoice()))
        .catch(e => this.failCapture(e));
    });
    // Background checks of the focused box during a recording are resolved at paste time.
    input.on('arm', e => {
      if (e.background) return;
      if (e.result.status === 'armed') {
        if (!e.acknowledged) void this.cue('tick');
      } else this.rejectPress('Click an editable input box first. ' + (e.result.reason || ''));
    });
    input.on('press', e => {
      if (e.action === 'arm') void this.cue('tick');
      else if (e.ignored === 'insertion_busy')
        this.rejectPress('Still pasting the previous dictation. Try again in a moment.');
      else if (e.ignored === 'voice_active')
        this.rejectPress('Voice mode is on. Press ' + this.voiceKey() + ' to end it, or just speak.');
      else if (e.ignored === 'recording') this.rejectPress('Finish the dictation first, then start voice mode.');
    });
    input.on('disarmed', e => this.disarm(e));
    input.voiceSpeechCancel = () => this.cancelVoiceSpeechOnly();
    // Focus left (or returned to) the box where dictation started; recording continues either way.
    input.on('focus', e => {
      const c = this.capture;
      if (c && this.state === 'recording') {
        c.focusMoved = !e.inTarget;
        this.refreshBadge();
      }
    });
    engine.on?.('state', () => this.refreshBadge());
    input.on('error', () => this.failure('Dictation input failed. Quit and reopen Confab from Windows Startup.'));
    input.on('hotkeys', e => {
      if (e.missing?.length) this.shortcutConflict(e.missing);
      else if (e.restored?.length) this.failure('Confab shortcut available again: ' + e.restored.join(', ') + '.');
    });
    audio.on('error', e => this.failCapture(e));
  }
  async ready() {
    return this.readying || (this.readying = this.start());
  }
  async start() {
    const started = await this.input.ready;
    if (started.failed)
      throw Object.assign(Error('Windows dictation input unavailable'), {
        code: started.conflicts?.length ? 'shortcut_conflict' : 'native_input_failed'
      });
    if (started.conflicts?.length) this.shortcutConflict(started.conflicts);
    if (!this.lazy) {
      await this.audio.probe();
      try {
        await this.engine.warmup();
      } catch (error) {
        throw Object.assign(error, { code: 'native_models_failed' });
      }
    }
    if (!this.closed) this.state = 'ready';
  }
  // In voice mode, pressing Cancel (Ctrl+Shift+0) while a reply is queued/synthesizing/playing stops only the
  // read-aloud and keeps voice mode open, discarding the short speaker decay before reopening the mic.
  cancelVoiceSpeechOnly() {
    const c = this.capture;
    const wasSpeaking = !!(this.lastSpeech && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech.state));
    if (!c?.voice || c.ending || !wasSpeaking) return false;
    this.dropResume(c);
    this.cancelSpeech({ discardTail: true });
    void this.cue('tick');
    this.flash = null;
    this.refreshBadge();
    return true;
  }
  // Disarm: stop playback, clear queued replies, discard any recording (nothing is pasted) and cancel
  // the pending talk-back. In voice mode while a reply is actively playing/preparing, stops only the reply and stays
  // in voice mode. When nothing is active and a stopped reply is waiting, resumes it instead.
  // The disarm cue plays when a recording or talk-back was cancelled; otherwise a soft tick acknowledges the press.
  disarm() {
    if (this.cancelVoiceSpeechOnly()) return false;
    const cancelled = !!this.capture;
    const wasSpeaking = !!(this.lastSpeech && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech.state));
    this.actions = this.actions.then(() => this.cancelCapture({ discard: true })).catch(e => this.failCapture(e));
    this.cancelSpeech();
    let pending = false;
    try {
      pending = this.onDisarm() === true;
    } catch {}
    if (!cancelled && !wasSpeaking && !pending && this.stoppedReply?.length && !this.paused) {
      this.flash = null;
      void this.cue('tick');
      this.resumeStopped();
      return false;
    }
    void this.cue(pending || cancelled ? 'disarmCue' : 'tick');
    this.flash = null;
    this.refreshBadge();
    return pending;
  }
  // Every press gets audible feedback; a press that cannot be carried out also flashes the badge.
  cue(name, ...args) {
    try {
      return Promise.resolve(this.audio[name]?.(...args)).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }
  // The badge shows the reason's first sentence; the notification carries the whole message.
  rejectPress(message) {
    this.failure(message);
    void this.cue('errorCue');
    this.flashBadge('failed', 4000, shortReason(message));
  }
  // Badge: Starting (until the microphone is live) -> Dictating/Talk-back, or Focus moved while focus is
  // away from the target box -> Transcribing (with a note while models still load) -> brief Pasted /
  // Not pasted / Failed; Speaking during reply playback; hidden otherwise. Model loading is never
  // shown during recording because the audio is buffered.
  badgeState() {
    const c = this.capture,
      loading = this.lazy && this.engine.state !== 'loaded';
    if (c?.voice) {
      if (!c.live) return { name: 'starting' };
      if (c.ending) return { name: loading ? 'transcribing-loading' : 'transcribing' };
      if (c.focusMoved) return { name: 'voice-focus-moved' };
      if (this.flash) return { name: this.flash, ...(this.flashReason ? { reason: this.flashReason } : {}) };
      if (this.lastSpeech?.state === 'playing')
        return {
          name: c.muted ? 'voice-speaking-muted' : this.voiceBargeIn() ? 'voice-speaking' : 'voice-speaking-keys'
        };
      if (['queued', 'synthesizing'].includes(this.lastSpeech?.state)) return { name: 'preparing' };
      // Open and waiting for speech, or listening to speech it hears (hearing in controller-voice.cjs).
      return { name: c.muted ? 'voice-muted' : c.listening ? 'voice-listening' : 'voice' };
    }
    if (c && this.state === 'recording') {
      if (!c.live) return { name: 'starting' };
      if (c.focusMoved) return { name: 'focus-moved' };
      return { name: c.talkback ? 'recording-talkback' : 'recording' };
    }
    if (c && this.state === 'transcribing') return { name: loading ? 'transcribing-loading' : 'transcribing' };
    if (this.flash) return { name: this.flash, ...(this.flashReason ? { reason: this.flashReason } : {}) };
    if (this.lastSpeech?.state === 'playing') return { name: 'speaking' };
    if (['queued', 'synthesizing'].includes(this.lastSpeech?.state)) return { name: 'preparing' };
    return { name: 'idle' };
  }
  refreshBadge() {
    const state = this.badgeState(),
      key = JSON.stringify(state);
    if (key === this.badgeKey) return;
    this.badgeKey = key;
    try {
      this.notify.badge?.(state);
    } catch {}
  }
  flashBadge(name, ms, reason = null) {
    clearTimeout(this.flashTimer);
    this.flash = name;
    this.flashReason = reason;
    this.refreshBadge();
    this.flashTimer = setTimeout(() => {
      this.flash = null;
      this.flashReason = null;
      this.refreshBadge();
    }, ms);
    this.flashTimer.unref?.();
  }
  // Another process holds these global shortcuts.
  shortcutConflict(labels) {
    this.failure(
      'Confab could not register ' +
        labels.join(', ') +
        ': another program is using ' +
        (labels.length > 1 ? 'them' : 'it') +
        ', for example another dictation tool. Confab takes ' +
        (labels.length > 1 ? 'them' : 'it') +
        ' back automatically when free.'
    );
  }
  failure(message) {
    this.lastError = message;
    this.notificationAccepted = this.notify.failure(message);
  }
  // The voice key's label for messages, from the input's hotkeys.
  voiceKey() {
    return this.input.hotkeys?.voice?.label || 'the voice mode key';
  }
  status() {
    return {
      badgeState: this.badgeState().name,
      lastMicStartMs: this.lastMicStartMs,
      lastReply: this.lastReply,
      hasLastReply: !!this.lastSpokenReply,
      canResumeReply: !!this.stoppedReply?.length,
      state: this.state,
      metrics: { ...this.metrics },
      lastInsertion: this.lastInsertion,
      lastRefusal: this.lastRefusal || null,
      lastCapture: this.lastCapture,
      lastSpeech: this.lastSpeech,
      voice: this.capture?.voice
        ? {
            on: true,
            muted: this.capture.muted === true,
            muteLocked: this.muteLocked(this.capture),
            playbackGated: this.capture.playbackGated === true,
            echoCancel: this.capture.echoCancel === true,
            speakerMode: this.speakerMode === true,
            interrupt: this.voiceBargeIn(),
            resumePending: !!this.capture.resume,
            selfEcho: this.selfEcho.status()
          }
        : { on: false },
      lastVoice: this.lastVoice || null,
      // Voice mode: the last time focus left its box: what changed, and whether it was followed (an app's own change).
      lastFocusChange: this.input?.lastFocusChange ?? null,
      lastError: this.lastError,
      notificationAccepted: this.notificationAccepted
    };
  }
  async setPaused(paused) {
    this.paused = paused;
    this.cancelSpeech();
    if (paused) await this.cancelCapture();
    if (this.input.setPaused?.(paused) === false) {
      this.paused = true;
      this.failure('Dictation shortcut is in use. Close the other dictation instance before resuming.');
      return false;
    }
    return true;
  }
  setReadAloud(enabled) {
    this.readAloud = enabled;
    if (!enabled) this.cancelSpeech();
  }
  setSpeakerMode(enabled) {
    this.speakerMode = enabled === true;
    this.refreshBadge();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.state = 'stopping';
    clearTimeout(this.flashTimer);
    this.flash = null;
    this.cancelSpeech();
    try {
      await this.cancelCapture();
    } finally {
      try {
        this.input.close();
      } finally {
        try {
          this.engine.close();
        } finally {
          try {
            await this.audio.close();
          } finally {
            await this.notify.close();
          }
        }
      }
    }
  }
  // The methods of dictation capture (controller-capture.cjs), voice mode (controller-voice.cjs) and the reply/speech
  // pipeline (controller-speech.cjs) are PcController methods too, kept in their own modules.
  static {
    addMethods(this.prototype, DictationCapture, VoiceMode, ReplySpeech);
  }
}
module.exports = { PcController, joinWavs, pauseExpected, voiceUnits };
