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
  ECHO_OPENING,
  UNKNOWN_ECHO_SHARE,
  READ_SLACK_MS,
  OWN_LEAD_MS,
  OWN_TAIL_MS,
  FILLERS,
  SHORT_ANSWERS,
  BARGE_IN_LEAD_MS,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS,
  LISTENING_QUIET_MS
} = require('./controller-constants.cjs');
const { wordStarts, wordsOf, evenStarts, alike } = require('./controller-helpers.cjs');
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
      c.listening = false;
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
  // The detector reports speech: once it is loud enough to be the user, the badge shows that Confab is listening to it,
  // until the turn ends (receiveVoice) or nothing more is heard (LISTENING_QUIET_MS). While a reply plays it takes as much
  // as an interruption does, so the reply's own echo is not shown as the user.
  hearing(capture) {
    const heard = this.lastSpeech?.state === 'playing' ? capture.meter.voiced() : capture.meter.speaking();
    if (!capture.listening && !heard) return;
    capture.listening = true;
    clearTimeout(capture.listeningTimer);
    capture.listeningTimer = setTimeout(() => {
      capture.listening = false;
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
      this.hearing(capture);
      if (capture.resume) {
        capture.resume.lastActivity = Date.now();
        this.resumeLater(capture);
      }
      // Speech is going on. While a reply is being read or prepared, it stops the reply when the stricter detector hears
      // speech too (`strong`, see vad-settings.cjs) and the microphone's loudness says it is the user, not the reply's own
      // echo (VoiceMeter, SelfEcho).
      if (!capture.ending) this.voiceIdle(capture);
      if (
        this.voiceBargeIn() &&
        ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech?.state) &&
        event.strong !== false &&
        capture.meter.voiced()
      ) {
        this.metrics.interruptions++;
        this.lastVoice = { ...this.lastVoice, interruptedAt: Date.now(), selfEcho: this.selfEcho.status() };
        capture.interruptions = [...(capture.interruptions || []).slice(-4), Date.now()];
        // Where the reply was when the user started talking, so it can go on if they said nothing.
        const replies = this.resumePoint(Date.now() - BARGE_IN_LEAD_MS);
        this.cancelSpeech();
        if (replies.length) {
          capture.resume = { replies, generation: this.generation, lastActivity: Date.now(), timer: null };
          this.resumeLater(capture);
        }
      }
      this.refreshBadge();
      return;
    }
    if (event.type === 'final') {
      // The turn is over, unless the user is already saying the next one.
      if (event.timing?.reason !== 'length-limit') capture.listening = capture.listening && capture.meter.speaking();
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
          words: wordStarts(event)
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
      capture.turns = capture.turns
        .then(() => this.voiceTurn(capture, text, { start, end, starts }))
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
    if (!capture.interruptions?.length || !capture.liveAt || !Number.isFinite(timing?.start)) return null;
    const start = capture.liveAt + timing.start * 1000,
      end = capture.liveAt + (Number.isFinite(timing.end) ? timing.end : timing.start) * 1000;
    return capture.interruptions.find(at => at >= start - 1000 && at <= end + 1500) ?? null;
  }
  // The words of replies whose echo could be heard as a word that starts and ends at these moments (seconds of microphone
  // audio). None once its last word is over (LAST_ECHO_MS), so an answer that repeats that word is the user's.
  readDuring(capture, from, to) {
    const heard = capture.liveAt + from * 1000,
      earliest = heard - ECHO_DELAY_MS - READ_SLACK_MS,
      latest = capture.liveAt + to * 1000 + READ_SLACK_MS,
      over = heard - LAST_ECHO_MS - (this.selfEcho.sure() ? this.selfEcho.delayMs : 0),
      out = [];
    for (const e of this.read) {
      const said = [];
      for (const m of e.marks) {
        if (m.at === null) continue;
        const unit = e.units[m.index];
        let offset = 0;
        for (const word of unit.split(' ')) {
          const at = m.at + (m.sec * 1000 * offset) / unit.length;
          if (at <= (e.stoppedAt ?? Infinity)) said.push({ word, at });
          offset += word.length + 1;
        }
      }
      if (!said.length || said.at(-1).at < over) continue;
      for (const w of said)
        if (w.at >= earliest && w.at <= latest) out.push(...normalizeText(w.word).split(' ').filter(Boolean));
    }
    return out;
  }
  // What the user said in a turn: all of it, unless it was heard over a reply (see ECHO_SHARE). Then the reply's echo is cut
  // from its start, up to where the user started talking; '' when there is nothing of the user's.
  ownWords(capture, text, timing) {
    const { meter } = capture,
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
      from = talked ?? (barge === null ? null : (barge - capture.liveAt) / 1000 - (2 * BARGE_IN_LEAD_MS) / 1000);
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
    // Where the echo is not known, loudness cannot tell it from the user, and the echo can be loud enough to stop the reply.
    // A turn mostly made of what the reply was saying is then its echo.
    if (
      !meter.knownEcho(timing.start, timing.end) &&
      own.filter(w => w.over && w.echo).length >= UNKNOWN_ECHO_SHARE * own.length
    )
      return '';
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
  // One voice turn: dropped as echo, or recorded as the talk-back dictation, pasted into the voice box and sent.
  async voiceTurn(capture, text, timing) {
    if (this.closed || this.capture !== capture) return;
    capture.heard = true;
    this.metrics.transcripts++;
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
