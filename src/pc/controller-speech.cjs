'use strict';
// The reply/speech pipeline: stopping speech, reading replies aloud, replay, resume and the voice preview. PcController
// methods (attached to its prototype in controller.cjs; `this` is the controller).
const { spokenReply, speechUnits } = require('./reply-text.cjs'),
  { inferDateOrder } = require('./spoken-normalizer.cjs');
const { delay, voiceUnits, isPcm16, wavSeconds, joinWavs, pauseExpected } = require('./controller-helpers.cjs'),
  { SENTENCE_END_MS, PLAYBACK_GATE_TAIL_MS, SPEAKER_BARGE_IN_TAIL_MS } = require('./controller-constants.cjs');
class ReplySpeech {
  cancelSpeech({ bargeIn = false, speakerBargeIn = false, discardTail = false } = {}) {
    const now = this.clock();
    const wasActive = this.lastSpeech && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech.state);
    if (wasActive) {
      const rem = this.resumePoint(now);
      if (rem.length) this.stoppedReply = rem;
    }
    this.selfEcho.stop({ bargeIn });
    for (const e of this.read) e.stoppedAt ??= now;
    this.generation++;
    this.playbackToken = (this.playbackToken || 0) + 1;
    if (wasActive) this.lastSpeech = { state: 'cancelled', reason: 'new_input_or_stop' };
    this.engine.cancelSpeech?.();
    this.audio.stopPlayback();
    if (this.capture?.voice && this.capture.playbackGated) {
      if (bargeIn && !speakerBargeIn) this.openPlaybackGate(this.capture, { bargeIn: true });
      else
        this.schedulePlaybackGateOpen(
          this.capture,
          speakerBargeIn || discardTail ? SPEAKER_BARGE_IN_TAIL_MS : PLAYBACK_GATE_TAIL_MS,
          { discard: speakerBargeIn || discardTail }
        );
    }
    // Camera mode: the stopped reply's tail still reaches the microphone, so it opens after the usual tail.
    if (this.capture?.camera) this.scheduleCameraReplyUnmute(this.capture);
    this.refreshBadge();
  }
  // Voice mode: a newer reply replaces older ones still waiting or being read (the agent answered a message, then one the
  // user sent while it worked). Nothing more of them is synthesized; the one being read goes on to the end of its
  // sentence, or of its audio already made if that comes first. Talk-back reads replies in turn: the user sends each one.
  supersede() {
    const older = this.replies.filter(e => e.generation === this.generation);
    if (!older.length) return;
    this.generation++;
    this.metrics.replaced = (this.metrics.replaced || 0) + 1;
    const now = this.clock(),
      playing = older.find(e => e.marks.some(m => m.at !== null && m.at <= now));
    for (const e of older) if (e !== playing) e.stoppedAt ??= now;
    const end = playing && this.sentenceEnd(playing, now);
    if (!end) return;
    playing.cut = setTimeout(
      () => {
        if (playing.done) return;
        playing.stoppedAt ??= this.clock();
        this.selfEcho.stop();
        this.audio.stopPlayback();
      },
      Math.max(0, end - now + SENTENCE_END_MS)
    );
    playing.cut.unref?.();
  }
  // When the sentence being read at `now` ends, from its place in its piece; null when that part is not synthesized yet.
  sentenceEnd(entry, now) {
    if (!entry.units) return null;
    const joined = entry.units.join(' '),
      pieces = [];
    let offset = 0,
      pos = 0;
    for (const m of entry.marks) {
      const len = entry.units[m.index].length;
      pieces.push({ m, offset, len });
      if (m.at !== null && m.at <= now)
        pos = offset + Math.min(len, Math.floor((len * (now - m.at)) / Math.max(1, m.sec * 1000)));
      offset += len + 1;
    }
    const sentence = /[.!?]["'”)\]]*(?=\s|$)/g;
    sentence.lastIndex = pos;
    const hit = sentence.exec(joined),
      end = hit ? hit.index + hit[0].length : joined.length;
    for (const p of pieces)
      if (p.m.at !== null && end <= p.offset + p.len) return p.m.at + (p.m.sec * 1000 * (end - p.offset)) / p.len;
    return null;
  }
  // resume: the rest of a reply an interruption stopped (resumeReply); its text is already prepared, `raw` is the reply.
  // full: bypass spoken opening limits and read the whole reply. force: explicit user replay even when readAloud is off.
  // streamChunk: incremental sentence chunk from a streaming custom agent (skips per-chunk tick cue after the first chunk).
  reply(
    text,
    {
      resume = false,
      raw: original,
      full = false,
      force = false,
      streamChunk = false,
      streamRaw = null,
      streamFirst = false
    } = {}
  ) {
    const raw = resume && typeof original === 'string' ? original : typeof streamRaw === 'string' ? streamRaw : text;
    // A new reply replaces one stopped by an interruption.
    if (!resume && (!streamChunk || streamFirst)) {
      this.metrics.replies++;
      if (this.capture?.voice) this.dropResume(this.capture);
    }
    if (this.paused || (!this.readAloud && !force) || this.pendingReplies >= 100) {
      this.lastSpeech = {
        state: 'suppressed',
        reason: this.paused ? 'paused' : !this.readAloud && !force ? 'disabled' : 'queue_full'
      };
      return false;
    } // Only the opening is spoken (this.spoken); a short closing says when the rest was left out on purpose.
    const language = this.spoken?.language || 'en';
    const limits = full || streamChunk ? { sentences: 0, chars: 0, language } : { ...this.spoken, language };
    const prepared = resume ? { ok: true, text } : spokenReply(text, limits);
    if (!prepared.ok) {
      this.metrics.suppressed++;
      this.lastSpeech = { state: 'suppressed', reason: prepared.reason, detail: prepared.detail };
      return false;
    }
    text = prepared.text;
    if (this.capture?.voice && !resume && (!streamChunk || streamFirst)) this.supersede();
    if (!resume) {
      this.lastSpokenReply = {
        raw,
        text: streamChunk && !streamFirst && this.lastSpokenReply ? this.lastSpokenReply.text + ' ' + text : text
      };
    }
    this.pendingReplies++;
    const generation = this.generation;
    this.lastSpeech = { state: 'queued' };
    const timing = { receivedAt: Date.now(), chars: text.length };
    this.lastReply = timing;
    if (!resume && (!streamChunk || streamFirst)) void this.cue('tick');
    // Where each piece of the reply starts playing (marks), so an interruption knows how far it got (resumePoint).
    // spokenUnits holds the post-pronunciation, post-normalization text Piper actually speaks, for echo matching.
    const entry = { generation, text, raw, units: null, spokenUnits: [], marks: [], stoppedAt: null };
    this.replies.push(entry);
    // The last replies stay known after they end: their echo is recognised by the words (ownWords).
    this.read = [...this.read.slice(-9), entry];
    this.refreshBadge();
    const mark = name => {
      if (timing[name] === undefined) timing[name] = Date.now() - timing.receivedAt;
    };
    // A dictation in progress holds the reply until it ends; voice mode does not (the reply plays while it listens).
    // Neither does a camera-mode session: it stays open after every paste, so a held reply would never be heard. Its
    // microphone is muted while the reply plays instead (cameraReplyMute in controller-camera.cjs).
    const recording = () => !!this.capture && !this.capture.voice && !this.capture.camera;
    let playToken = null;
    this.speech = this.speech
      .then(async () => {
        while (recording() && !this.closed && generation === this.generation) await delay(25);
        if (this.closed || generation !== this.generation || recording()) {
          if (generation === this.generation)
            this.lastSpeech = { state: 'cancelled', reason: recording() ? 'recording_active' : 'stopped' };
          this.refreshBadge();
          return;
        }
        this.lastSpeech = { state: 'synthesizing' };
        // Synthesize whole units (see speechUnits), join their audio, and play the reply through one
        // output stream. Playback starts after the first unit unless a later unit is predicted to leave a
        // pause of more than PAUSE_LIMIT_MS; then it waits for the next unit and checks again. Pauses can
        // only fall between units.
        // Numeric dates follow one convention per reply: inferred from the whole reply, else the dateOrder setting.
        const normalize = {
          dateOrder: inferDateOrder(raw) || this.spoken.dateOrder || 'dmy',
          ...(language && language !== 'en' ? { language } : {})
        };
        const live = () => !this.closed && generation === this.generation,
          units = this.capture?.voice ? voiceUnits(text) : speechUnits(text, 160, { language }),
          started = Date.now();
        mark('synthesisStartMs');
        timing.units = units.length;
        entry.units = units;
        let stream = null,
          playback = Promise.resolve(),
          buffered = [],
          bufferedSec = 0,
          playing = false,
          doneChars = 0,
          doneSec = 0;
        const emit = wav => {
          if (isPcm16(wav)) this.selfEcho.play(wav.subarray(44), wav.readUInt32LE(24));
          if (stream) stream.write(wav.subarray(44));
          else {
            playback = playback.then(() => live() && this.audio.playWav(wav));
            playback.catch(() => {});
          }
        };
        let audioRunsOutAt = 0;
        timing.maxPauseMs = 0;
        const begin = () => {
          playing = true;
          mark('playbackStartMs');
          this.selfEcho.startReply();
          const now = this.clock();
          audioRunsOutAt = now + bufferedSec * 1000;
          for (const m of entry.marks) if (m.at === null) m.at = now + m.offset * 1000;
          this.lastSpeech = { state: 'playing' };
          playToken = this.playbackToken = (this.playbackToken || 0) + 1;
          if (this.capture?.voice && !this.capture.ending) this.closePlaybackGate(this.capture);
          if (this.capture?.camera) this.cameraReplyMute(this.capture);
          this.refreshBadge();
          const rate = buffered.find(isPcm16)?.readUInt32LE(24);
          // When WASAPI actually begins rendering later than `now` (e.g. behind a tick cue or stream open),
          // shift marks and SelfEcho forward to match real speaker start.
          const onStart = actualAt => {
            if (!live() || this.playbackToken !== playToken) return;
            const delta = actualAt - now;
            if (delta > 0 && delta < 5000) {
              for (const m of entry.marks) if (m.at !== null) m.at += delta;
              audioRunsOutAt += delta;
              this.selfEcho.shiftReply(delta);
            }
          };
          if (this.audio.stream && rate && buffered.every(w => isPcm16(w) && w.readUInt32LE(24) === rate))
            stream = this.audio.stream(rate, { onStart });
          for (const wav of buffered) emit(wav);
          buffered = [];
        };
        let doneUnits = 0;
        for (const [index, unit] of units.entries()) {
          if (!live()) break;
          const parts = [];
          const rest = await this.engine.synthesize(unit, {
            onChunk: w => parts.push(w),
            onSpoken: spoken => {
              entry.spokenUnits[index] = spoken;
            },
            isCancelled: () => !live(),
            partLimit: 160,
            maxChunkSamples: Infinity,
            normalize
          });
          if (!live()) break;
          mark('firstUnitMs');
          if (playing) {
            const now = this.clock();
            timing.maxPauseMs = Math.max(timing.maxPauseMs, now - audioRunsOutAt);
            audioRunsOutAt = Math.max(audioRunsOutAt, now);
          }
          const wavs = joinWavs([...parts, ...(rest || [])]);
          entry.marks.push({
            index,
            sec: wavs.reduce((n, w) => n + wavSeconds(w), 0),
            at: playing ? audioRunsOutAt : null,
            offset: playing ? null : bufferedSec
          });
          for (const wav of wavs) {
            const sec = wavSeconds(wav);
            doneSec += sec;
            if (playing) {
              emit(wav);
              audioRunsOutAt += sec * 1000;
            } else {
              buffered.push(wav);
              bufferedSec += sec;
            }
          }
          doneChars += unit.length;
          doneUnits++;
          if (
            !playing &&
            doneSec > 0 &&
            !pauseExpected(units.slice(index + 1), Date.now() - started, doneUnits, doneChars, doneSec, bufferedSec)
          )
            begin();
        }
        if (live() && !playing && buffered.length) begin();
        timing.synthesisMs = Date.now() - started;
        timing.audioMs = Math.round(doneSec * 1000);
        timing.realTimeFactor = doneSec ? Math.round((timing.synthesisMs / 1000 / doneSec) * 100) / 100 : null;
        if (stream) await stream.end();
        await playback;
        if (playing && live()) this.selfEcho.endReply();
        mark('finishedMs');
        if (generation === this.generation) {
          this.metrics.played++;
          this.lastSpeech = { state: 'completed' };
          this.stoppedReply = null;
        }
      })
      .catch(() => {
        if (!this.closed) {
          this.lastSpeech = { state: 'failed', stage: this.lastSpeech?.state };
          this.failure('Reply read-aloud failed. Check your speakers and speech models.');
        }
      })
      .finally(() => {
        entry.done = true;
        clearTimeout(entry.cut);
        this.replies = this.replies.filter(e => e !== entry);
        this.pendingReplies--;
        if (playToken !== null && this.playbackToken === playToken && this.capture?.voice && !this.capture.ending)
          this.schedulePlaybackGateOpen(this.capture);
        if (playToken !== null && this.playbackToken === playToken && this.capture?.camera)
          this.scheduleCameraReplyUnmute(this.capture);
        this.refreshBadge();
      });
    return true;
  }
  // Replays the last spoken reply, respecting the current "Read full reply" setting (this.spoken).
  replayLast() {
    if (this.paused || !this.lastSpokenReply?.raw) return false;
    this.cancelSpeech();
    this.stoppedReply = null;
    return this.reply(this.lastSpokenReply.raw, { force: true });
  }
  // Resumes from where the last interrupted/stopped reply left off (or replays the last reply if none was stopped mid-way).
  resumeStopped() {
    if (this.paused) return false;
    const items = this.stoppedReply;
    if (!items?.length) return this.replayLast();
    this.cancelSpeech();
    this.stoppedReply = null;
    let any = false;
    for (const e of items) any = this.reply(e.text, { resume: true, raw: e.raw, force: true }) || any;
    return any;
  }
  // Plays a short voice sample through the shared engine and audio output without touching reply metrics or talk-back.
  previewVoice({ text, tts, stop = false } = {}) {
    this.cancelSpeech();
    if (stop) return true;
    const voiceLang = require('../tts-settings.cjs').voiceSpec(tts?.voice).language || this.spoken?.language || 'en';
    const defaultSample = require('../language-settings.cjs').sampleText(voiceLang);
    const sample = String(text ?? defaultSample).trim();
    if (!sample) return false;
    const generation = this.generation,
      live = () => !this.closed && generation === this.generation;
    this.speech = this.speech
      .then(async () => {
        if (!live()) return;
        const parts = [];
        const rest = await this.engine.synthesize(sample, {
          onChunk: w => parts.push(w),
          isCancelled: () => !live(),
          partLimit: 160,
          maxChunkSamples: Infinity,
          ...(voiceLang !== 'en' ? { normalize: { language: voiceLang } } : {}),
          tts
        });
        if (!live()) return;
        const wavs = joinWavs([...parts, ...(rest || [])]);
        const rate = wavs.find(isPcm16)?.readUInt32LE(24);
        if (this.audio.stream && rate && wavs.every(w => isPcm16(w) && w.readUInt32LE(24) === rate)) {
          const stream = this.audio.stream(rate);
          for (const wav of wavs) {
            if (!live()) break;
            stream.write(wav.subarray(44));
          }
          await stream.end();
        } else {
          for (const wav of wavs) {
            if (!live()) break;
            await this.audio.playWav(wav);
          }
        }
      })
      .catch(e => {
        if (live()) this.failure('Voice preview failed: ' + (e?.message || 'unknown error'));
      });
    return true;
  }
}
module.exports = { ReplySpeech };
