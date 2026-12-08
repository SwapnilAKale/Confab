'use strict';
// Pure helpers of PcController (controller.cjs): badge reasons, playback timing, word times, voice units, echo trimming
// and WAV handling. joinWavs, pauseExpected, voiceUnits and trimEcho are re-exported from controller.cjs.
const { speechUnits } = require('./reply-text.cjs'),
  { normalize: normalizeText } = require('./talkback.cjs');
const { VOICE_FIRST_UNIT } = require('./controller-constants.cjs');
// First sentence of a failure, at most 70 characters, for the badge.
function shortReason(message) {
  const text = String(message || '')
    .trim()
    .replace(/\s+/g, ' ');
  const first = (/^.+?[.!?](?=\s|$)/.exec(text)?.[0] || text).replace(/[.:]$/, '');
  return first.length > 70 ? first.slice(0, 69).trimEnd() + '…' : first;
}
const delay = ms => new Promise(r => setTimeout(r, ms));
// Predicts whether starting playback now would leave a pause over PAUSE_LIMIT_MS before any upcoming
// unit, from the synthesis speed so far (a fixed cost per unit plus a cost per character).
const PAUSE_LIMIT_MS = 1000,
  UNIT_OVERHEAD_MS = 250;
function pauseExpected(upcoming, elapsedMs, doneUnits, doneChars, doneSec, bufferedSec) {
  const msPerChar = Math.max(15, (elapsedMs - doneUnits * UNIT_OVERHEAD_MS) / doneChars),
    audioMsPerChar = (doneSec * 1000) / doneChars;
  let ready = 0,
    needed = bufferedSec * 1000;
  for (const unit of upcoming) {
    ready += UNIT_OVERHEAD_MS + unit.length * msPerChar;
    if (ready - needed > PAUSE_LIMIT_MS) return true;
    needed = Math.max(needed, ready) + unit.length * audioMsPerChar;
  }
  return false;
}
// Start time (seconds into the capture) of each word of a recognised segment, from the recogniser's token times
// (seconds into the segment; a token starting with a space starts a word), or null when they are missing.
function wordStarts(result, timing) {
  const tokens = result?.tokens,
    times = result?.timestamps;
  if (
    !Array.isArray(tokens) ||
    !Array.isArray(times) ||
    tokens.length !== times.length ||
    !Number.isFinite(timing?.start)
  )
    return null;
  const out = [];
  for (let i = 0; i < tokens.length; i++)
    if (typeof tokens[i] === 'string' && Number.isFinite(times[i]) && (!out.length || /^\s/.test(tokens[i])))
      out.push(timing.start + times[i]);
  return out;
}
// Word {raw, text, start, end} intervals in capture-audio seconds, using alignedRecognizerResult (so short-phrase
// padding/trimming is already undone) and overlap slicing (so joined >24 s length-limit turns stay duplicate-free).
function wordIntervals(event) {
  const result = event?.alignedRecognizerResult || event?.recognizerResult,
    timing = event?.timing;
  const tokens = result?.tokens,
    times = result?.timestamps;
  if (
    !Array.isArray(tokens) ||
    !Array.isArray(times) ||
    tokens.length !== times.length ||
    !Number.isFinite(timing?.start)
  )
    return null;
  const durations =
    Array.isArray(result.durations) && result.durations.length === tokens.length ? result.durations : null;
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i],
      t = times[i];
    if (typeof tok !== 'string' || !Number.isFinite(t)) continue;
    const dur = durations && Number.isFinite(durations[i]) && durations[i] >= 0 ? durations[i] : null;
    const end = dur !== null ? t + dur : t;
    if (!words.length || /^\s/.test(tok)) words.push({ raw: tok, relStart: t, relEnd: end, hasDur: dur !== null });
    else {
      const prev = words[words.length - 1];
      prev.raw += tok;
      if (dur !== null) {
        prev.relEnd = Math.max(prev.relEnd, end);
        prev.hasDur = true;
      } else prev.relEnd = Math.max(prev.relEnd, t);
    }
  }
  const segDur = Number.isFinite(timing.end) ? Math.max(0, timing.end - timing.start) : null;
  for (let i = 0; i < words.length; i++) {
    if (!words[i].hasDur) {
      const fallbackEnd =
        i + 1 < words.length
          ? words[i + 1].relStart
          : segDur !== null
            ? Math.min(segDur, words[i].relStart + 0.15)
            : words[i].relStart + 0.1;
      words[i].relEnd = Math.max(words[i].relStart, fallbackEnd);
    }
  }
  const cut =
    Number.isInteger(event.overlap?.discardedWords) && event.overlap.discardedWords > 0
      ? event.overlap.discardedWords
      : 0;
  let sliced = words.slice(cut);
  if (event.overlap?.pendingText && Number.isFinite(event.overlap?.commitSeconds)) {
    const limit = event.overlap.commitSeconds - 1e-6;
    sliced = sliced.filter(w => w.relStart < limit);
  }
  return sliced
    .map(w => ({
      raw: w.raw,
      text: w.raw.trim(),
      start: +(timing.start + w.relStart).toFixed(4),
      end: +(timing.start + Math.max(w.relStart, w.relEnd)).toFixed(4)
    }))
    .filter(w => w.text.length > 0);
}
// Voice mode's speech units: as speechUnits with a first piece of at most VOICE_FIRST_UNIT characters. speechUnits cuts
// at a natural pause (a comma, a clause word) within the limit; when there is none, it takes the first natural pause
// further on (within 91 characters), or else the whole first sentence. A first piece still longer than the limit is cut
// here at its last word break within the limit, so the reply is heard sooner, even when that break comes after a single
// short word ("I antidisestablishmentarianistically ..." starts with "I"). A first word longer than the limit is spoken
// on its own; only a first piece with no word break at all stays whole.
function voiceUnits(text) {
  const units = speechUnits(text, 160, { first: VOICE_FIRST_UNIT }),
    head = units[0];
  if (!head || head.length <= VOICE_FIRST_UNIT) return units;
  // Any whitespace is a word break (a space, a tab, a line break, several of them); the pieces are trimmed.
  const gaps = [...head.matchAll(/\s+/g)].filter(m => m.index > 0),
    gap = gaps.filter(m => m.index <= VOICE_FIRST_UNIT).pop() || gaps[0];
  if (!gap) return units;
  return [head.slice(0, gap.index).trim(), head.slice(gap.index + gap[0].length).trim(), ...units.slice(1)].filter(
    Boolean
  );
}
// Drops from the start of a heard turn the longest run of two or more words (at most `limit`) that the reply also
// said, in that order: the reply's tail heard before the user's own words. Returns the rest ('' when it was all the
// reply's words).
function trimEcho(text, spoken, limit = Infinity) {
  if (!spoken?.text) return text;
  const tokens = String(text).trim().split(/\s+/).filter(Boolean),
    reply = ' ' + spoken.text + ' ';
  let cut = 0;
  for (let k = Math.min(tokens.length, limit); k >= 2; k--) {
    const phrase = normalizeText(tokens.slice(0, k).join(' '));
    if (phrase && reply.includes(' ' + phrase + ' ')) {
      cut = k;
      break;
    }
  }
  return tokens.slice(cut).join(' ');
}
function isPcm16(wav) {
  return (
    Buffer.isBuffer(wav) &&
    wav.length >= 44 &&
    wav.toString('ascii', 0, 4) === 'RIFF' &&
    wav.readUInt16LE(20) === 1 &&
    wav.readUInt16LE(22) === 1 &&
    wav.readUInt16LE(34) === 16
  );
}
function wavSeconds(wav) {
  return isPcm16(wav) ? (wav.length - 44) / 2 / wav.readUInt32LE(24) : 0;
}
// Joins consecutive mono PCM16 WAVs of one rate into one WAV. Anything else passes through unchanged.
function joinWavs(wavs) {
  if (wavs.length < 2 || !wavs.every(isPcm16) || !wavs.every(w => w.readUInt32LE(24) === wavs[0].readUInt32LE(24)))
    return wavs;
  const data = Buffer.concat(wavs.map(w => w.subarray(44))),
    head = Buffer.from(wavs[0].subarray(0, 44));
  head.writeUInt32LE(36 + data.length, 4);
  head.writeUInt32LE(data.length, 40);
  return [Buffer.concat([head, data])];
}
module.exports = {
  shortReason,
  delay,
  pauseExpected,
  wordStarts,
  wordIntervals,
  voiceUnits,
  trimEcho,
  isPcm16,
  wavSeconds,
  joinWavs
};
