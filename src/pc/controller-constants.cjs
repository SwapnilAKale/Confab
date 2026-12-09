'use strict';
// PcController timing and voice-mode constants, shared by controller.cjs and its method modules.
const MAX_RECORDING_MS = 10 * 60 * 1000;
// Voice mode: hands-free turns. The microphone stays open; each turn the speech detector ends (1.2 s of silence in
// voice mode, VOICE_SETTLE in turn-settings.cjs; dictation waits 2.2 s) is
// pasted into the box where voice mode started and sent with Enter as a talk-back turn, so the agent's reply is read
// aloud; speaking while a reply plays stops it (barge-in).
// - VOICE_IDLE_MS: voice mode ends by itself after this long without speech, so a forgotten one cannot keep the
//   microphone open.
// - Barge-in: a reply stops only when the speech detector hears speech AND the microphone's loudness says it is the
//   user: about 0.24 s within 0.6 s of pitched frames (a cough or click has no pitch) louder than the room's background and the echo of
//   Confab's own playback (self-echo.cjs: Confab knows what it plays, learns how its speakers' sound comes back into the
//   microphone, and does not take that for the user). The detector's own timings cannot decide this: its first report
//   already includes 0.75 s of pre-speech audio, and it keeps reporting speech for 0.5 s after any sound ends.
// - Echo (ownWords): losing a word the user said is worse than sending a bit of echo. Only the part of a turn before the
//   user started talking is ever cut, and a whole turn is dropped only when its words are the ones being read aloud at
//   that moment. The recogniser mishears echo, so words are compared loosely.
//   ECHO_SHARE: a turn is the reply's echo when at least this share of its words are, unless OWN_RUN words in a row are not.
//   ECHO_DELAY_MS: the longest an echoed word is heard after it was read.
//   LAST_ECHO_MS: whatever starts this much later than the reply's last word (after the echo's delay, where it is known) is
//   the user: people often answer a question with its last word.
//   UNKNOWN_ECHO_SHARE: where the echo is not known (Windows' echo cancelling on a laptop's speakers), a turn is the echo
//   when at least this share of its words are what the reply was saying as they were heard.
//   ECHO_OPENING: where the echo is not known, at least this many of the reply's words in a row must open a turn to be cut
//   from it.
//   READ_SLACK_MS: the moment a word was read is estimated from its place in its piece, and may be this far off.
//   OWN_LEAD_MS: words that end less than this before the user is heard are kept unless the reply was saying them: a word
//   can start softly.
//   OWN_TAIL_MS: a reply that goes on after the user stopped (not interrupted, or resumed) is cut from the end of their turn
//   from this long after they were last heard, where the echo is known.
//   FILLERS: over a reply, a turn with nothing else is not a message ("hmm").
//   SHORT_ANSWERS: always the user, even if the reply was just saying the same word.
// - VOICE_FIRST_UNIT: in voice mode a reply's first piece is at most this many characters (50 otherwise), so its
//   first words are synthesized and heard sooner. Exceptions: a first word longer than this is spoken on its own, and
//   a first piece with no word break at all stays whole (see voiceUnits).
// - BARGE_IN_LEAD_MS: an interruption is detected about this long after the user starts talking (self-echo.cjs needs
//   0.24 s of their voice, usually found within 0.4-0.5 s), so words that began earlier were heard before the user.
// - Resume: talking over a reply stops it at once. When that speech turns out to be nothing (its turn is empty, or is
//   only the reply's echo) and the user is quiet, the reply goes on from the start of the sentence it was reading. If
//   no turn comes back at all, it goes on after RESUME_QUIET_MS without speech. Anything pasted keeps it stopped.
//   RESUME_ACTIVE_MS: speech reported this recently means the user is still talking, so it waits.
// - SENTENCE_END_MS: in voice mode a newer reply replaces one being read at the end of its sentence, this much later (the
//   sentence's end is estimated from its place in its piece, and its last word must not be cut).
// - LISTENING_QUIET_MS: the badge says "listening" from when the user is heard until their turn ends. If no turn comes
//   back, it returns to "waiting" this long after the last speech.
const VOICE_IDLE_MS = 10 * 60 * 1000,
  ECHO_SHARE = 0.5,
  OWN_RUN = 4,
  ECHO_DELAY_MS = 500,
  LAST_ECHO_MS = 200,
  ECHO_OPENING = 3,
  UNKNOWN_ECHO_SHARE = 0.7,
  READ_SLACK_MS = 600,
  OWN_LEAD_MS = 300,
  OWN_TAIL_MS = 600,
  FILLERS = /^(?:(?:h+m+|m+h*m*|u+h+|u+m+|e+r+|a+h+)(?: |$))+$/,
  SHORT_ANSWERS = new Set(
    (
      'stop,stop it,wait,hold on,pause,cancel,no,no no,yes,yeah,yes please,okay,ok,continue,go on,go ahead,next,skip,' +
      'repeat,why,what,how,sorry,thanks,thank you'
    ).split(',')
  ),
  VOICE_FIRST_UNIT = 30,
  BARGE_IN_LEAD_MS = 400,
  RESUME_QUIET_MS = 2500,
  RESUME_ACTIVE_MS = 600,
  SENTENCE_END_MS = 250,
  LISTENING_QUIET_MS = 2500;
module.exports = {
  MAX_RECORDING_MS,
  VOICE_IDLE_MS,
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
  VOICE_FIRST_UNIT,
  BARGE_IN_LEAD_MS,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS,
  SENTENCE_END_MS,
  LISTENING_QUIET_MS
};
