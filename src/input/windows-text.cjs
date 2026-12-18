'use strict';
const { EventEmitter } = require('node:events');
const latency = require('../latency-timing.cjs');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// Voice mode: how long after a send a changed window title is taken as the app naming the chat (see boxDifference).
// Apps name a new chat within a few seconds; only the first title change after each send is accepted.
const RETITLE_MS = 15000;
// Voice mode's mute key: a tap of Ctrl+Shift on their own. RegisterHotKey cannot register modifiers alone, so the key
// states are sampled every TAP_POLL_MS while voice mode is on (no keyboard hook). A tap: Ctrl and Shift both held, then
// both released within TAP_MAX_MS of being held together, with no other key or mouse button in between (so every
// Ctrl+Shift+key shortcut, Ctrl+Shift+click and Ctrl+Shift+arrow selection is not a tap).
const TAP_POLL_MS = 20,
  TAP_MAX_MS = 800;
// Voice mode, and a dictation or talk-back while it records, follow focus the app moved by itself (a new chat opening its
// conversation, a message box rebuilt after a send), never focus the user moved (see following). INPUT_POLL_MS: how often mouse buttons and focus-moving keys are sampled
// (WindowsApi.userInput). OWN_KEYS_MS: keys sampled this soon after Confab's own paste are its own Ctrl+V. FOLLOW_LEAD_MS:
// input this long before the box was last seen in place still counts, as the focus check can lag the click.
const INPUT_POLL_MS = 30,
  OWN_KEYS_MS = 400,
  FOLLOW_LEAD_MS = 300;
// From a dictation's stop key until its paste (watchKeysAfterStop): whether any key is held, sampled every KEYS_POLL_MS
// (yes or no only; which key is never read or kept). The sampling ends by itself after KEYS_WATCH_MAX_MS.
const KEYS_POLL_MS = 10,
  KEYS_WATCH_MAX_MS = 10000;
function normalizePasteText(value) {
  return String(value || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '\n')
    .trim();
}
function stripMarkdownTokens(value) {
  return normalizePasteText(value)
    .replace(/^(?:[-*\u2022]\s+|\d+[.)]\s+|#{1,6}\s+|>\s+)/gm, '')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0,
    pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}
function fieldChangedWithText(beforeVal, afterVal, text) {
  if (typeof afterVal !== 'string' || afterVal === beforeVal) return false;
  const expEol = String(text || '').replace(/\r\n?/g, '\n');
  const afterEol = afterVal.replace(/\r\n?/g, '\n');
  if (afterEol.includes(expEol)) return true;
  const normExp = normalizePasteText(text);
  const normAfter = normalizePasteText(afterVal);
  const normBefore = normalizePasteText(beforeVal);
  if (
    normExp.length > 0 &&
    normAfter !== normBefore &&
    normAfter.includes(normExp) &&
    (normAfter === normExp || countOccurrences(normAfter, normExp) > countOccurrences(normBefore, normExp))
  )
    return true;
  const plainExp = stripMarkdownTokens(text);
  const plainAfter = stripMarkdownTokens(afterVal);
  const plainBefore = stripMarkdownTokens(beforeVal);
  if (
    plainExp.length >= 4 &&
    plainAfter !== plainBefore &&
    plainAfter.includes(plainExp) &&
    (plainAfter === plainExp || countOccurrences(plainAfter, plainExp) > countOccurrences(plainBefore, plainExp))
  )
    return true;
  return false;
}
function pasteVerified(before, after, text) {
  if (fieldChangedWithText(before?.value, after?.value, text)) return true;
  if (typeof after?.textValue === 'string') {
    const beforeTxt = typeof before?.textValue === 'string' ? before.textValue : before?.value;
    if (fieldChangedWithText(beforeTxt, after.textValue, text)) return true;
  }
  return false;
}
class ChordTap {
  constructor() {
    this.reset();
  }
  reset() {
    this.since = null;
    this.spoiled = false;
    this.any = false;
  }
  // One sample {ctrl,shift,other} at time `now`; returns true when it completes a tap.
  sample({ ctrl, shift, other }, now) {
    if (!ctrl && !shift) {
      const tap = this.since !== null && !this.spoiled && now - this.since <= TAP_MAX_MS;
      this.reset();
      return tap;
    }
    if (other) this.spoiled = true;
    if (ctrl && shift && this.since === null) this.since = now;
    if (this.since !== null && now - this.since > TAP_MAX_MS) this.spoiled = true;
    return false;
  }
}
class WindowsTextInput extends EventEmitter {
  // partial (resident only): keep the shortcuts that registered, report the rest in 'hotkeys'
  // events, and retry them with retryHotkeys(). Without it any conflict closes the input, as before.
  // immediate (resident only): a dictation key starts recording at once; the focused box is
  // checked in the background and again before pasting, instead of blocking the start.
  // muteTap (resident only): in voice mode, a tap of Ctrl+Shift emits 'mute' (see ChordTap).
  constructor({
    api,
    accessibility,
    shortcuts = true,
    hotkeys,
    talkback = false,
    prompt = false,
    partial = false,
    immediate = false,
    restoreClipboard = false,
    wait = delay,
    muteTap = false
  } = {}) {
    super();
    this.muteTap = muteTap;
    this.restoreClipboard = restoreClipboard;
    this.partial = partial;
    this.immediate = immediate;
    this.talkbackEnabled = talkback;
    this.shortcutsEnabled = shortcuts;
    this.missing = [];
    this.on('error', () => {});
    this.hotkeys = require('./hotkeys.cjs').parseHotkeys(hotkeys, { talkback, prompt });
    this.wait = wait;
    this.shortcutQueue = Promise.resolve();
    if (!api && process.platform !== 'win32') throw Error('Focused-app dictation currently requires Windows.');
    this.api = api || require('./windows-api.cjs').createWindowsApi();
    try {
      this.accessibility = accessibility || new (require('./accessibility.cjs').Accessibility)();
    } catch (error) {
      this.api.close();
      throw error;
    }
    this.ready = this.start(shortcuts).catch(() => {
      this.close();
      return { failed: true, reason: 'native_api_unavailable' };
    });
  }
  async start(shortcuts) {
    const available = await this.accessibility.ready;
    if (!available || this.closed) {
      this.close();
      return { failed: true };
    }
    const keys = shortcuts ? this.api.registerHotkeys(this.hotkeys) : Object.keys(this.hotkeys).map(() => true);
    const started = {
      eventName: 'started',
      armHotkey: keys[0],
      captureHotkey: keys[1],
      disarmHotkey: keys[2],
      ...(this.hotkeys.talkback ? { talkbackHotkey: keys[3] } : {}),
      ...(this.hotkeys.voice ? { voiceHotkey: keys[4] } : {}),
      ...(this.hotkeys.prompt ? { promptHotkey: keys[5] } : {})
    };
    const conflicts = Object.values(this.hotkeys)
      .filter((_, i) => !keys[i])
      .map(item => item.label);
    if (conflicts.length && !this.partial) {
      this.close();
      return { ...started, failed: true, reason: 'shortcut_conflict', conflicts };
    }
    if (conflicts.length) {
      this.missing = Object.keys(this.hotkeys).filter((_, i) => !keys[i]);
      started.conflicts = conflicts;
    }
    if (shortcuts) {
      this.poll = setInterval(() => {
        for (const id of this.api.pollHotkeys())
          this.shortcutQueue = this.shortcutQueue
            .then(() => this.hotkey(id))
            .catch(() => this.emit('error', Error('Dictation shortcut failed.')));
      }, 25);
      this.poll.unref();
    }
    this.emit('started', started);
    return started;
  }
  async hotkey(id) {
    if (this.closed || this.paused) return;
    // Voice mode (resident only): the voice key toggles hands-free turns in the focused box. Stopping is always
    // possible, even while a turn is being pasted.
    const voiceKey = id === 5 && this.immediate && this.hotkeys.voice && !this.hotkeys.voice.off;
    const promptKey = id === 6 && this.hotkeys.prompt && !this.hotkeys.prompt.off;
    // In voice mode any dictation key ends it (the voice key, or 8, 7 and 9, which a user may press out of habit), even
    // while a turn is being pasted.
    if (this.voice && (voiceKey || id === 2 || (id === 4 && this.hotkeys.talkback) || promptKey)) {
      this.voice = false;
      this.unwatchFocus();
      this.emit('voice', { action: 'stop' });
      return;
    }
    // Cancel never drops voice mode: it stops read-aloud / clears pending speech in the controller while keeping voice mode open.
    if (id === 3 && this.immediate && this.voice) {
      this.emit('disarmed', { recording: false, voice: true });
      return;
    }
    // Nor does Cancel end a camera-mode session (sessionKept, set by the controller): there it stops or resumes a reply,
    // or discards what is not pasted yet. The recording, its target box and the focus watch stay, also mid-paste.
    if (id === 3 && this.immediate && this.recording && this.sessionKept?.()) {
      this.emit('disarmed', { recording: false, voice: false, kept: true });
      return;
    }
    // Stopping or cancelling an active recording (e.g. camera mode pasting a piece mid-session) must always work,
    // even while a paste is running.
    if (this.immediate && this.recording && (id === 2 || (id === 4 && this.hotkeys.talkback) || promptKey)) {
      this.recording = false;
      this.unwatchFocus();
      this.emit('capture', { action: 'end' });
      return;
    }
    if (this.immediate && id === 3 && this.recording) {
      this.unwatchFocus();
      this.target = null;
      this.recording = false;
      this.emit('disarmed', { recording: true, voice: false });
      return;
    }
    if (this.busy) {
      if (this.immediate) this.emit('press', { ignored: 'insertion_busy' });
      return;
    }
    if (voiceKey) {
      if (this.recording) {
        this.emit('press', { ignored: 'recording' });
        return;
      }
      if (this.voiceArming) return;
      this.voiceArming = true;
      this.onVoiceStarting?.(true);
      let result;
      try {
        result = await this.arm();
      } finally {
        this.voiceArming = false;
      }
      if (this.closed || this.paused) {
        this.onVoiceStarting?.(false);
        return;
      }
      if (result.status !== 'armed') {
        this.onVoiceStarting?.(false);
        this.emit('arm', { result });
        return;
      }
      this.voice = true;
      this.voiceSentAt = null;
      this.watchFocus();
      this.watchMuteTap();
      this.watchUserInput();
      this.emit('voice', { action: 'start' });
      return;
    }
    if (this.immediate && (id === 2 || (id === 4 && this.hotkeys.talkback) || promptKey)) {
      // Start (or stop) now; never wait for UI Automation before giving feedback.
      this.recording = !this.recording;
      if (this.recording) {
        this.target = null;
        this.emit('capture', { action: 'start', talkback: id === 4, ...(promptKey ? { prompt: true } : {}) });
        this.watchUserInput();
        this.armed = this.arm().then(
          result => {
            this.emit('arm', { result, background: true });
            if (this.recording && result.status === 'armed') this.watchFocus();
            return result;
          },
          () => ({ status: 'rejected', reason: 'accessibility_unavailable' })
        );
      } else {
        this.unwatchFocus();
        this.emit('capture', { action: 'end' });
      }
      return;
    }
    if (this.immediate && id === 3) {
      const recording = this.recording,
        voice = !!this.voice;
      this.unwatchFocus();
      this.target = null;
      this.recording = false;
      this.voice = false;
      this.emit('disarmed', { recording, voice });
      return;
    }
    if (id === 1) {
      if (this.immediate) this.emit('press', { action: 'arm' });
      this.emit('arm', { result: await this.arm(), ...(this.immediate ? { acknowledged: true } : {}) });
    } else if (id === 2 || (id === 4 && this.hotkeys.talkback) || promptKey) {
      // Any dictation key stops an active recording; the key that started it sets its mode.
      if (!this.recording) {
        const result = await this.arm();
        if (result.status !== 'armed') {
          this.emit('arm', { result });
          return;
        }
      }
      this.recording = !this.recording;
      this.emit('capture', {
        action: this.recording ? 'start' : 'end',
        talkback: this.recording ? id === 4 : undefined,
        ...(this.recording && promptKey ? { prompt: true } : {})
      });
    } else if (id === 3) {
      this.target = null;
      this.recording = false;
      this.emit('disarmed');
    }
  }
  // Updates registered hotkeys live (for example when optional Prompt Mode is enabled or disabled in the tray).
  updateHotkeys(overrides = {}, { prompt = false } = {}) {
    if (this.closed) return false;
    const next = require('./hotkeys.cjs').parseHotkeys(overrides, { talkback: this.talkbackEnabled, prompt });
    this.hotkeys = next;
    if (!this.shortcutsEnabled || this.paused) return true;
    this.api.unregisterHotkeys();
    this.api.pollHotkeys();
    const keys = this.api.registerHotkeys(this.hotkeys);
    this.missing = Object.keys(this.hotkeys).filter((_, i) => !keys[i]);
    if (this.missing.length)
      this.emit('hotkeys', { missing: this.missing.map(a => this.hotkeys[a].label), restored: [] });
    return this.missing.length === 0;
  }
  // Retries shortcuts another process held. Returns the labels registered by this call.
  retryHotkeys() {
    if (this.closed || this.paused || !this.missing.length) return [];
    const actions = Object.keys(this.hotkeys),
      restored = this.missing.filter(action => this.api.registerHotkey(actions.indexOf(action), this.hotkeys[action]));
    this.missing = this.missing.filter(action => !restored.includes(action));
    if (restored.length)
      this.emit('hotkeys', {
        missing: this.missing.map(a => this.hotkeys[a].label),
        restored: restored.map(a => this.hotkeys[a].label)
      });
    return restored.map(a => this.hotkeys[a].label);
  }
  setPaused(paused) {
    if (this.closed) return false;
    if (this.paused === paused) return true;
    if (paused) {
      this.paused = true;
      this.voice = false;
      this.unwatchFocus();
      this.missing = [];
      this.api.unregisterHotkeys();
      this.api.pollHotkeys();
      this.target = null;
      return true;
    }
    const keys = this.api.registerHotkeys(this.hotkeys);
    if (this.partial) {
      this.paused = false;
      this.missing = Object.keys(this.hotkeys).filter((_, i) => !keys[i]);
      if (this.missing.length)
        this.emit('hotkeys', { missing: this.missing.map(a => this.hotkeys[a].label), restored: [] });
      return true;
    }
    if (keys.some(ok => !ok)) {
      this.api.unregisterHotkeys();
      return false;
    }
    this.paused = false;
    return true;
  }
  guard(idle = false) {
    if (this.closed) return 'native_disconnected';
    if (!this.api.unlocked()) return 'desktop_unavailable';
    if (!this.target) return 'not_armed';
    if (this.api.foreground() !== this.target.window) return 'focus_changed';
    if (this.api.keysDown()) return 'typing_active';
    return null;
  }
  // A refused box, in words a log can keep: the check that failed and the control type (never any text).
  static refusal(snapshot) {
    const o = snapshot?.observed;
    return o ? [o.detail, o.type].filter(Boolean).join(': ') || null : null;
  }
  async arm() {
    const result = await this.armCheck();
    this.lastArm = {
      status: result.status,
      reason: result.reason || null,
      detail: WindowsTextInput.refusal(result),
      at: Date.now()
    };
    return result;
  }
  async armCheck() {
    this.target = null;
    if (this.closed || !this.api.unlocked()) return { status: 'rejected', reason: 'desktop_unavailable' };
    const window = this.api.foreground(),
      snapshot = await this.accessibility.snapshot();
    if (this.closed || !this.api.unlocked()) return { status: 'rejected', reason: 'desktop_unavailable' };
    if (snapshot.status !== 'editable') return snapshot;
    if (window === '0' || this.api.foreground() !== window || snapshot.window !== window)
      return { status: 'rejected', reason: 'focus_changed' };
    this.target = {
      window,
      runtimeId: snapshot.runtimeId,
      className: snapshot.className ?? null,
      ...(this.immediate ? { document: { id: snapshot.documentId ?? null, name: snapshot.documentName ?? null } } : {})
    };
    return { status: 'armed', processId: snapshot.processId };
  }
  async field() {
    const target = this.target;
    const snapshot = await this.accessibility.snapshot({ runtimeId: target.runtimeId, includeText: true });
    if (this.target !== target) return { status: 'rejected', reason: 'field_changed' };
    if (snapshot.status !== 'editable') return snapshot;
    const changed = this.boxDifference(target, snapshot);
    if (changed) return { status: 'rejected', reason: 'field_changed', detail: changed };
    return snapshot;
  }
  // Same box: same top-level window and UI Automation element, and (resident mode) the same
  // containing document by runtime id and title, so another browser tab or app session that
  // reuses an input element is never taken for the box where dictation started.
  sameBox(target, snapshot) {
    return !this.boxDifference(target, snapshot);
  }
  // Which part of the identity differs: 'window', 'element', 'document' or 'document_title'; null when it is the same box.
  boxDifference(target, snapshot) {
    if (snapshot.window !== target.window) return 'window';
    if (snapshot.runtimeId !== target.runtimeId) return 'element';
    if (target.document && (snapshot.documentId ?? null) !== target.document.id) return 'document';
    if (target.document && (snapshot.documentName ?? null) !== target.document.name) {
      // Voice mode: an app names a new chat after its first message (the Claude app retitles "New chat"), so a title
      // change within RETITLE_MS of our own send, in the same window, element and document, is the same chat: the new
      // title is adopted, once per send. Any other title change (a second one, or a later one) means another chat.
      if (this.voice && this.voiceSentAt && Date.now() - this.voiceSentAt <= RETITLE_MS) {
        target.document.name = snapshot.documentName ?? null;
        this.voiceSentAt = null;
        return null;
      }
      return 'document_title';
    }
    return null;
  }
  // Resident mode: while recording, report whether focus is in the target box ('focus' events on change). In voice mode
  // a change the app made by itself is followed (follow); `lastFocusChange` says what changed and whether it was.
  watchFocus() {
    this.unwatchFocus();
    let inTarget = true,
      checking = false,
      last = 0,
      seen = Date.now();
    const report = (value, difference = null, followed = false) => {
      if (difference && (inTarget || followed)) this.lastFocusChange = { at: Date.now(), difference, followed };
      if (value !== inTarget) {
        inTarget = value;
        this.emit('focus', { inTarget });
      }
    };
    this.focusWatch = setInterval(async () => {
      const target = this.target;
      if (!target || checking || this.closed) return;
      if (this.api.foreground() !== target.window) {
        report(false, 'window');
        return;
      }
      if (Date.now() - last < 300 && inTarget) return;
      checking = true;
      last = Date.now();
      try {
        const snapshot = await this.accessibility.snapshot({ runtimeId: target.runtimeId });
        if (this.target !== target || !this.focusWatch) return;
        const difference =
          snapshot.status !== 'editable'
            ? snapshot.reason === 'field_changed'
              ? 'element'
              : 'not_editable'
            : this.boxDifference(target, snapshot);
        if (!difference) {
          seen = Date.now();
          report(true);
        } else if (this.following() && this.busy) {
          // Mid-paste: the paste checks its own box; following waits for the next check.
        } else if (this.following() && (await this.follow(target, seen))) {
          seen = Date.now();
          report(true, difference, true);
        } else if (this.target === target && this.focusWatch) report(false, difference);
      } catch {
      } finally {
        checking = false;
      }
    }, 100);
    this.focusWatch.unref?.();
  }
  // Focus the app moved by itself is followed in all three modes: while voice mode is on, and while a dictation or
  // talk-back is recording (a camera-mode session records until it is stopped, so it outlives the messages sent from it).
  following() {
    return this.voice === true || this.recording === true;
  }
  // Focus left the box without the user (no mouse button and no focus-moving key since the box was last seen in place):
  // the app rebuilt its message box or opened the conversation of a new chat. Focus in an editable box of the same kind
  // (class name) in the same window becomes the target box. Never a terminal input (it would run the words), a box of
  // another kind (a dialog's or a search box), another window, or a change the user made.
  async follow(target, since) {
    if (!this.quietSince(since - FOLLOW_LEAD_MS)) return false;
    let snapshot;
    try {
      snapshot = await this.accessibility.snapshot();
    } catch {
      return false;
    }
    if (this.target !== target || !this.following() || this.busy || this.api.foreground() !== target.window)
      return false;
    if (snapshot.status !== 'editable' || snapshot.window !== target.window || snapshot.unreadable) return false;
    if ((snapshot.className ?? null) !== (target.className ?? null)) return false;
    if (!this.quietSince(since - FOLLOW_LEAD_MS)) return false;
    target.runtimeId = snapshot.runtimeId;
    if (target.document) target.document = { id: snapshot.documentId ?? null, name: snapshot.documentName ?? null };
    return true;
  }
  // Whether the user pressed no mouse button and no focus-moving key since `at` (ms). Without the sampling (watchUserInput
  // not running, or no way to sample), never.
  quietSince(at) {
    return !!this.inputWatch && this.userInputAt < at;
  }
  // Samples mouse buttons and focus-moving keys every INPUT_POLL_MS until voice mode or the recording ends (following);
  // keeps only when the user last pressed one (userInputAt). Keys right after Confab's own paste are its own.
  watchUserInput() {
    clearInterval(this.inputWatch);
    this.inputWatch = null;
    this.userInputAt = Date.now();
    if (!this.api.userInput) return;
    this.inputWatch = setInterval(() => {
      if (!this.following() || this.closed) {
        clearInterval(this.inputWatch);
        this.inputWatch = null;
        return;
      }
      let sample;
      try {
        sample = this.api.userInput();
      } catch {
        return;
      }
      if (sample.mouse || (sample.keys && Date.now() - (this.ownKeysAt ?? 0) > OWN_KEYS_MS))
        this.userInputAt = Date.now();
    }, INPUT_POLL_MS);
    this.inputWatch.unref?.();
  }
  unwatchFocus() {
    clearInterval(this.focusWatch);
    this.focusWatch = null;
  }
  // Voice mode: watches for the Ctrl+Shift mute tap until voice mode ends.
  watchMuteTap() {
    clearInterval(this.tapWatch);
    this.tapWatch = null;
    if (!this.muteTap || !this.api.modifierChord) return;
    const tap = new ChordTap();
    this.tapWatch = setInterval(() => {
      if (!this.voice || this.closed || this.paused) {
        clearInterval(this.tapWatch);
        this.tapWatch = null;
        return;
      }
      let sample;
      try {
        sample = this.api.modifierChord();
      } catch {
        return;
      }
      if (tap.sample(sample, Date.now())) this.emit('mute', { action: 'toggle' });
    }, TAP_POLL_MS);
    this.tapWatch.unref?.();
  }
  // A dictation's stop: watches whether any key is held, every KEYS_POLL_MS, until the paste (unwatchKeysAfterStop), the
  // first key pressed after the stop key's keys were released, or KEYS_WATCH_MAX_MS. Yes or no only: which key is never
  // read or kept.
  watchKeysAfterStop() {
    this.unwatchKeysAfterStop();
    if (typeof this.api?.keysDown !== 'function') return;
    const watch = (this.stopKeys = {
      startedAt: Date.now(),
      released: false,
      releasedAt: null,
      pressedAgain: false,
      expired: false,
      timer: null
    });
    watch.timer = setInterval(() => this.sampleKeysAfterStop(watch), KEYS_POLL_MS);
    watch.timer.unref?.();
    this.sampleKeysAfterStop(watch);
  }
  sampleKeysAfterStop(watch = this.stopKeys) {
    if (!watch || watch !== this.stopKeys || watch.pressedAgain || watch.expired) return;
    if (Date.now() - watch.startedAt > KEYS_WATCH_MAX_MS) {
      watch.expired = true;
      clearInterval(watch.timer);
      return;
    }
    let down;
    try {
      down = this.api.keysDown();
    } catch {
      return;
    }
    if (!watch.released) {
      if (!down) Object.assign(watch, { released: true, releasedAt: latency.now() });
    } else if (down) {
      watch.pressedAgain = true;
      clearInterval(watch.timer);
    }
  }
  unwatchKeysAfterStop() {
    clearInterval(this.stopKeys?.timer);
    this.stopKeys = null;
  }
  // Whether the stop key's keys are all released (while the watch runs); otherwise whether no key is held now.
  keysReleasedSinceStop() {
    const watch = this.stopKeys;
    if (watch) this.sampleKeysAfterStop(watch);
    if (watch && !watch.expired) return watch.released;
    try {
      return !this.api.keysDown();
    } catch {
      return false;
    }
  }
  // No key went down since the stop key's keys were released, seen by a watch still running: nobody typed after the stop.
  quietSinceStop() {
    const watch = this.stopKeys;
    if (!watch) return false;
    this.sampleKeysAfterStop(watch);
    return watch.released && !watch.pressedAgain && !watch.expired;
  }
  // quiet: no key went down since the dictation's stop (quietSinceStop), so the wait that detects typing in the box is
  // skipped. Every other check stays.
  async insert(text, autoSend = false, { separate = false, multiline = false, quiet = false } = {}) {
    if (this.busy) return { status: 'rejected', reason: 'insertion_busy' };
    // Immediate mode: use the box checked at the start, or check the box focused now.
    if (this.immediate && !this.target) {
      await this.armed;
      if (!this.target) {
        const result = await this.arm();
        if (result.status !== 'armed') {
          const detail = WindowsTextInput.refusal(result);
          return { status: 'rejected', reason: result.reason || 'not_editable', ...(detail ? { detail } : {}) };
        }
      }
    }
    // A voice-mode send: if voice mode ends while this paste runs, the words stay pasted and Enter is not pressed.
    const voiceSend = autoSend === true && this.voice === true;
    this.busy = true;
    let dispatched = false,
      savedClipboard,
      stage;
    try {
      if (typeof text !== 'string' || !text.trim() || text.length > 20000)
        return { status: 'rejected', reason: 'invalid_text' };
      const forbidden = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u : /[\x00-\x1f\x7f-\x9f]/u;
      if (forbidden.test(text)) return { status: 'rejected', reason: 'control_characters' };
      let reason = this.guard(true);
      if (reason) return { status: 'rejected', reason };
      stage = 'inspect_target';
      const before = await this.field();
      if (before.status !== 'editable') {
        const detail = before.detail || WindowsTextInput.refusal(before);
        return { status: before.status, reason: before.reason, ...(detail ? { detail } : {}) };
      }
      if (typeof before.value !== 'string') return { status: 'rejected', reason: 'text_unverified' };
      const wasEmpty = before.unreadable !== true && before.value.length === 0;
      const pasteText =
        separate && (before.unreadable === true || (before.value.length > 0 && !/\s$/.test(before.value)))
          ? ' ' + text
          : text;
      reason = this.guard(true);
      if (reason) return { status: 'rejected', reason };
      // Detect editing in this field, not unrelated mouse movement elsewhere. Not needed when no key went down since the
      // stop (quiet); the box is still read again after the clipboard is set.
      if (quiet !== true) {
        await this.wait(250);
        reason = this.guard(true);
        if (reason) return { status: 'rejected', reason };
        const settled = await this.field();
        if (settled.status !== 'editable') return settled;
        if (settled.value !== before.value) return { status: 'rejected', reason: 'typing_active' };
      }
      if (this.restoreClipboard) {
        stage = 'preserve_clipboard';
        savedClipboard = this.api.saveClipboard();
      }
      stage = 'write_clipboard';
      const sequence = this.api.setClipboard(pasteText);
      // CONFAB_TIMING=1 only: read by the controller's dictation latency log.
      if (latency.enabled) this.insertTiming = { clipboardSet: latency.now() };
      stage = 'recheck_target';
      const current = await this.field();
      if (current.status !== 'editable') return current;
      if (current.value !== before.value) return { status: 'rejected', reason: 'typing_active' };
      reason = this.guard(true);
      if (reason) return { status: 'rejected', reason };
      if (!this.api.clipboardUnchanged(sequence)) return { status: 'rejected', reason: 'clipboard_changed' };
      stage = 'paste';
      dispatched = true;
      this.ownKeysAt = Date.now();
      const pasted = this.api.paste();
      this.ownKeysAt = Date.now();
      if (latency.enabled && this.insertTiming) this.insertTiming.pasteSent = latency.now();
      if (!pasted) return { status: 'uncertain', reason: 'input_incomplete' };
      // A box that can never be read back (an xterm.js terminal input): reading it again would always look like a failed
      // paste. Report the paste as done but unconfirmed: still the same box with focus kept and no keys pressed, the text
      // left on the clipboard as a backup, and never followed by Enter.
      if (before.unreadable === true) {
        stage = 'verify_paste';
        await this.wait(100);
        reason = this.guard();
        if (reason) return { status: 'uncertain', reason };
        const after = await this.field();
        if (after.status !== 'editable') return { status: 'uncertain', reason: after.reason };
        return {
          status: 'inserted',
          submitted: false,
          verified: false,
          reason: 'box_unreadable',
          ...(separate ? { wasEmpty } : {})
        };
      }
      stage = 'verify_paste';
      let verified = false;
      for (let i = 0; i < 16; i++) {
        await this.wait(50);
        reason = this.guard();
        if (reason) return { status: 'uncertain', reason };
        const after = await this.field();
        if (after.status !== 'editable') return { status: 'uncertain', reason: after.reason };
        if (pasteVerified(before, after, pasteText)) {
          verified = true;
          break;
        }
      }
      if (!verified) return { status: 'uncertain', reason: 'text_unverified' };
      let clipboardRestored;
      if (this.restoreClipboard) {
        stage = 'restore_clipboard';
        clipboardRestored = this.api.restoreClipboard(savedClipboard, sequence);
      }
      if (autoSend === true) {
        if (voiceSend && !this.voice)
          return {
            status: 'inserted',
            submitted: false,
            reason: 'voice_ended',
            ...(this.restoreClipboard ? { clipboardRestored } : {})
          };
        reason = this.guard();
        if (reason) return { status: 'inserted', submitted: false, reason: 'enter_refused' };
        if (!this.api.enter()) return { status: 'uncertain', reason: 'enter_unconfirmed' };
        this.voiceSentAt = Date.now();
      }
      return {
        status: 'inserted',
        submitted: autoSend === true,
        ...(this.restoreClipboard ? { clipboardRestored } : {}),
        ...(separate ? { wasEmpty } : {}),
        reason: autoSend === true ? 'enter_queued' : 'review_in_app'
      };
    } catch (error) {
      return {
        status: dispatched ? 'uncertain' : 'rejected',
        reason: [
          'clipboard_busy',
          'clipboard_changed',
          'clipboard_preserve_failed',
          'clipboard_format_unsupported'
        ].includes(error.code)
          ? error.code
          : 'native_check_failed',
        ...(stage && this.restoreClipboard ? { stage } : {})
      };
    } finally {
      if (savedClipboard) this.api.releaseClipboard(savedClipboard);
      this.busy = false;
    }
  }
  async request(action) {
    // In voice mode the target box and its focus watch stay until voice mode ends ('voice-reset').
    if (action === 'capture-reset') {
      this.recording = false;
      if (!this.voice) this.unwatchFocus();
      return { status: 'reset' };
    }
    if (action === 'voice-reset') {
      this.voice = false;
      this.unwatchFocus();
      return { status: 'reset' };
    }
    if (action === 'arm') return this.arm();
    if (action === 'disarm') {
      this.target = null;
      this.recording = false;
      return { status: 'disarmed' };
    }
    if (action === 'status') return { status: this.guard() || 'ready' };
    return { status: 'rejected', reason: 'unsupported_action' };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.poll);
    clearInterval(this.tapWatch);
    clearInterval(this.inputWatch);
    this.unwatchKeysAfterStop();
    this.unwatchFocus();
    this.target = null;
    this.accessibility.close();
    this.api.close();
  }
}
module.exports = { WindowsTextInput, ChordTap };
