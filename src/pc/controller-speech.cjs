'use strict';
// The reply/speech pipeline: stopping speech, reading replies aloud, replay, resume and the voice preview. PcController
// methods (attached to its prototype in controller.cjs; `this` is the controller).
const { spokenReply, speechUnits } = require('./reply-text.cjs'),
  { inferDateOrder } = require('./spoken-normalizer.cjs'),
  { normalize: normalizeText } = require('./talkback.cjs');
const { delay, voiceUnits, isPcm16, wavSeconds, joinWavs, pauseExpected } = require('./controller-helpers.cjs');
class ReplySpeech {
  cancelSpeech() {
    const wasActive = this.lastSpeech && ['queued', 'synthesizing', 'playing'].includes(this.lastSpeech.state);
    if (wasActive) {
      const rem = this.resumePoint(Date.now());
      if (rem.length) this.stoppedReply = rem;
    }
    this.selfEcho.stop();
    if (this.spokenEcho && this.spokenEcho.endedAt === null) this.spokenEcho.endedAt = Date.now();
    this.generation++;
    if (wasActive) this.lastSpeech = { state: 'cancelled', reason: 'new_input_or_stop' };
    this.engine.cancelSpeech?.();
    this.audio.stopPlayback();
    this.refreshBadge();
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
    const limits = full || streamChunk ? { sentences: 0, chars: 0 } : this.spoken;
    const prepared = resume ? { ok: true, text } : spokenReply(text, limits);
    if (!prepared.ok) {
      this.metrics.suppressed++;
      this.lastSpeech = { state: 'suppressed', reason: prepared.reason, detail: prepared.detail };
      return false;
    }
    text = prepared.text;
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
    const entry = { generation, text, raw, units: null, marks: [] };
    this.replies.push(entry);
    this.refreshBadge();
    const mark = name => {
      if (timing[name] === undefined) timing[name] = Date.now() - timing.receivedAt;
    };
    // A dictation in progress holds the reply until it ends; voice mode does not (the reply plays while it listens).
    const recording = () => !!this.capture && !this.capture.voice;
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
        // Voice mode's echo filter compares what the microphone hears with the words being read.
        const words = normalizeText(text),
          echo = (this.spokenEcho = {
            text: words,
            words: new Set(words.split(' ').filter(Boolean)),
            startedAt: Date.now(),
            endedAt: null
          });
        // Synthesize whole units (see speechUnits), join their audio, and play the reply through one
        // output stream. Playback starts after the first unit unless a later unit is predicted to leave a
        // pause of more than PAUSE_LIMIT_MS; then it waits for the next unit and checks again. Pauses can
        // only fall between units.
        // Numeric dates follow one convention per reply: inferred from the whole reply, else the dateOrder setting.
        const normalize = { dateOrder: inferDateOrder(raw) || this.spoken.dateOrder || 'dmy' };
        const live = () => !this.closed && generation === this.generation,
          units = this.capture?.voice ? voiceUnits(text) : speechUnits(text),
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
          const now = Date.now();
          audioRunsOutAt = now + bufferedSec * 1000;
          for (const m of entry.marks) if (m.at === null) m.at = now + m.offset * 1000;
          this.lastSpeech = { state: 'playing' };
          this.refreshBadge();
          const rate = buffered.find(isPcm16)?.readUInt32LE(24);
          if (this.audio.stream && rate && buffered.every(w => isPcm16(w) && w.readUInt32LE(24) === rate))
            stream = this.audio.stream(rate);
          for (const wav of buffered) emit(wav);
          buffered = [];
        };
        let doneUnits = 0;
        for (const [index, unit] of units.entries()) {
          if (!live()) break;
          const parts = [];
          const rest = await this.engine.synthesize(unit, {
            onChunk: w => parts.push(w),
            isCancelled: () => !live(),
            partLimit: 160,
            maxChunkSamples: Infinity,
            normalize
          });
          if (!live()) break;
          mark('firstUnitMs');
          if (playing) {
            timing.maxPauseMs = Math.max(timing.maxPauseMs, Date.now() - audioRunsOutAt);
            audioRunsOutAt = Math.max(audioRunsOutAt, Date.now());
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
        mark('finishedMs');
        echo.endedAt = Date.now();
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
        this.replies = this.replies.filter(e => e !== entry);
        if (this.spokenEcho && this.spokenEcho.endedAt === null) this.spokenEcho.endedAt = Date.now();
        this.pendingReplies--;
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
  previewVoice({ text = "Hello, this is Confab reading your agent's reply aloud.", tts, stop = false } = {}) {
    this.cancelSpeech();
    if (stop) return true;
    const sample = String(text || '').trim();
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
