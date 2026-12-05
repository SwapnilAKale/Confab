'use strict';
// Voice mode with mute, barge-in, echo filtering and resume: PcController methods (attached to its prototype in
// controller.cjs; `this` is the controller). The constants are explained in controller-constants.cjs.
const crypto = require('node:crypto');
const { normalize: normalizeText } = require('./talkback.cjs');
const { VoiceMeter } = require('./self-echo.cjs');
const {
  ECHO_WINDOW_MS,
  ECHO_SHARE,
  BARGE_IN_LEAD_MS,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS
} = require('./controller-constants.cjs');
const { wordStarts, trimEcho } = require('./controller-helpers.cjs');
class VoiceMode {
  // Voice mode starts: the input has already checked the focused box (the target for every turn). One long capture
  // on the echo-cancelled microphone stream; turns arrive from the speech detector as 'final' events.
  async startVoice() {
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
      meter: new VoiceMeter({ selfEcho: this.selfEcho })
    });
    this.state = 'recording';
    this.metrics.captures++;
    this.flash = null;
    this.refreshBadge();
    try {
      await this.engine.start(capture.id, e => this.receiveVoice(capture, e), { voice: true });
      if (this.closed || this.capture !== capture) return;
      const mode = await this.audio.start(
        pcm => {
          if (this.capture !== capture) return;
          this.metrics.frames++;
          if (capture.muted) pcm = Buffer.alloc(pcm.length);
          for (let i = 0; i + 1 < pcm.length; i += 2) {
            const sample = pcm.readInt16LE(i) / 32768;
            capture.samples++;
            capture.peak = Math.max(capture.peak, Math.abs(sample));
            capture.sumSquares += sample * sample;
          }
          capture.meter.push(pcm, this.clock());
          this.engine.audio(capture.id, pcm);
        },
        { communications: true }
      );
      if (this.closed || this.capture !== capture) return;
      capture.live = true;
      capture.liveAt = Date.now();
      capture.echoCancel = (mode?.communications ?? this.audio.captureMode?.communications) === true;
      this.lastVoice = { echoCancel: capture.echoCancel, startedAt: capture.liveAt };
      if (this.readAloud) this.engine.prewarm?.('tts');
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
  // Voice mode's mute (a Ctrl+Shift tap, or the tray): the microphone's audio becomes silence until unmuted, so nothing
  // said meanwhile interrupts a reply or is sent; a turn being spoken when muting is dropped; replies are still read.
  // Mute periods are kept in capture audio time (seconds) so turns that overlap one can be recognised.
  toggleMute() {
    const c = this.capture;
    if (!c?.voice || c.ending || !c.live) {
      void this.cue('tick');
      return false;
    }
    const now = c.samples / 16000;
    c.muted = !c.muted;
    c.muteSpans = c.muteSpans || [];
    if (c.muted) {
      c.muteSpans.push({ from: now, to: null });
      c.parts = [];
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
    await capture.turns.catch(() => {});
    if (this.capture !== capture) return;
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
  // Speaking stops a reply unless the voiceInterrupt setting is off. Windows' echo cancellation is not required: the
  // self-echo check tells the user from Confab's own reply.
  voiceBargeIn() {
    return this.bargeIn !== false;
  }
  receiveVoice(capture, event) {
    if (this.capture !== capture || this.closed) return;
    if (event.type === 'activity') {
      if (capture.muted) return;
      if (capture.resume) {
        capture.resume.lastActivity = Date.now();
        this.resumeLater(capture);
      }
      // Speech is going on. While a reply is being read or prepared, it stops the reply when the microphone's loudness
      // says it is the user, not the reply's own echo (VoiceMeter, SelfEcho).
      if (!capture.ending) this.voiceIdle(capture);
      if (
        this.voiceBargeIn() &&
        ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech?.state) &&
        capture.meter.voiced()
      ) {
        this.metrics.interruptions++;
        this.lastVoice = { ...this.lastVoice, interruptedAt: Date.now(), selfEcho: this.selfEcho.status() };
        capture.interruptions = [
          ...(capture.interruptions || []).slice(-4),
          { at: Date.now(), spoken: this.spokenEcho }
        ];
        // Where the reply was when the user started talking, so it can go on if they said nothing.
        const replies = this.resumePoint(Date.now() - BARGE_IN_LEAD_MS);
        this.cancelSpeech();
        if (replies.length) {
          capture.resume = { replies, generation: this.generation, lastActivity: Date.now(), timer: null };
          this.resumeLater(capture);
        }
      }
      return;
    }
    if (event.type === 'final') {
      // Speech from while the microphone was muted, or cut off by muting, is never sent.
      if (this.duringMute(capture, event.timing)) {
        capture.parts = [];
        this.metrics.mutedDropped = (this.metrics.mutedDropped || 0) + 1;
        this.turnHeard(capture, false);
        return;
      }
      if (typeof event.text === 'string' && event.text.trim())
        capture.parts.push({
          text: event.text.trim(),
          timing: event.timing,
          words: wordStarts(event.recognizerResult, event.timing)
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
        words = parts.every(p => p.words) ? parts.flatMap(p => p.words) : null;
      capture.turns = capture.turns
        .then(() => this.voiceTurn(capture, text, { start, end, words }))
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
  // The interruption that happened while this turn was being spoken, if any (from 1 s before it began to its end).
  bargeInDuring(capture, timing) {
    if (!capture.interruptions?.length || !capture.liveAt || !Number.isFinite(timing?.start)) return null;
    const start = capture.liveAt + timing.start * 1000,
      end = capture.liveAt + (Number.isFinite(timing.end) ? timing.end : timing.start) * 1000;
    return capture.interruptions.find(i => i.at >= start - 1000 && i.at <= end + 1500) || null;
  }
  // How many of a turn's first words were heard before the user started talking over the reply: the words that began
  // more than BARGE_IN_LEAD_MS before the interruption at `at` (the interruption comes that long after the user starts).
  // Only those may be the reply's echo; later words are the user's, even if the reply said them too ("run the tests"
  // in answer to "shall I run the tests"). Uses the recogniser's word times; without them, the share of the turn's
  // duration before that moment, plus one word. 0 when the turn started after it.
  echoWordsBefore(capture, timing, at, text) {
    const cutoff = at - BARGE_IN_LEAD_MS;
    if (Array.isArray(timing.words) && timing.words.length) {
      let n = 0;
      for (const t of timing.words) {
        if (capture.liveAt + t * 1000 < cutoff) n++;
        else break;
      }
      return n;
    }
    const start = capture.liveAt + timing.start * 1000,
      end = capture.liveAt + (Number.isFinite(timing.end) ? timing.end : timing.start) * 1000;
    if (cutoff <= start) return 0;
    const words = String(text).trim().split(/\s+/).filter(Boolean).length;
    return Math.min(words, Math.ceil(words * Math.min(1, (cutoff - start) / Math.max(1, end - start))) + 1);
  }
  // Whether a heard turn is the speakers' echo of the reply being read (see ECHO_WINDOW_MS, ECHO_SHARE).
  isEcho(capture, text, timing) {
    const spoken = this.spokenEcho;
    if (!spoken) return false;
    const at = capture.liveAt && Number.isFinite(timing?.start) ? capture.liveAt + timing.start * 1000 : Date.now();
    if (at < spoken.startedAt - 500 || at > (spoken.endedAt ?? Infinity) + ECHO_WINDOW_MS) return false;
    const phrase = normalizeText(text),
      words = phrase.split(' ').filter(Boolean);
    if (!words.length) return true;
    if (words.length < 3) return spoken.endedAt === null && (' ' + spoken.text + ' ').includes(' ' + phrase + ' ');
    const heard = words.filter(w => spoken.words.has(w)).length;
    return heard / words.length >= ECHO_SHARE;
  }
  // One voice turn: dropped as echo, or recorded as the talk-back dictation, pasted into the voice box and sent.
  async voiceTurn(capture, text, timing) {
    if (this.closed || this.capture !== capture) return;
    capture.heard = true;
    this.metrics.transcripts++;
    // A turn during which the user interrupted a reply is the user, even though it also heard the reply's tail: only
    // the reply's own words at its start are trimmed. Other turns heard during a reply may be its echo (isEcho).
    const barge = this.bargeInDuring(capture, timing);
    if (barge) {
      const trimmed = trimEcho(text, barge.spoken, this.echoWordsBefore(capture, timing, barge.at, text));
      if (trimmed !== text) this.metrics.echoTrimmed = (this.metrics.echoTrimmed || 0) + 1;
      text = trimmed;
      if (!text) {
        this.metrics.echoDropped++;
        this.turnHeard(capture, false);
        return;
      }
    } else if (this.isEcho(capture, text, timing)) {
      this.metrics.echoDropped++;
      this.turnHeard(capture, false);
      return;
    }
    this.turnHeard(capture, true);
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
module.exports = { VoiceMode };
