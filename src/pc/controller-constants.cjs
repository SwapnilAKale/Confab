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
// - Playback gate (1B) + Speaker barge-in (Fix B): while a reply is actively playing on speakers (plus
//   PLAYBACK_GATE_TAIL_MS after WASAPI drains), capture VAD/ASR is gated off so reply echo and non-interrupting sounds
//   never enter transcription. Only barge-in monitoring (strict VAD + VoiceMeter) stays live:
//   * On earphones/headphones (!SelfEcho.hasSpeakerEcho), barge-in opens the gate immediately with a short pre-roll
//     (BARGE_IN_PREROLL_S, refined from VoiceMeter.talkedFrom within BARGE_IN_PREROLL_MIN_S..BARGE_IN_PREROLL_MAX_S)
//     so opening words are preserved full-duplex.
//   * On speakers (SelfEcho.hasSpeakerEcho), barge-in cuts playback immediately, plays a soft tick, keeps the gate
//     closed for SPEAKER_BARGE_IN_TAIL_MS to discard the overlapping trigger audio and speaker decay, then opens cleanly
//     with no pre-roll so the user's words are captured in silence with zero echo distortion.
// - Echo (ownWords): backstop for turns overlapping a reply (for example the short pre-roll after a barge-in, or a mock
//   engine without a VAD gate). Only the part of a turn before the user started talking is ever cut, and a whole turn is
//   dropped only when its words overwhelmingly match what was being read aloud.
//   ECHO_SHARE: a turn is the reply's echo when at least this share of its words are, unless OWN_RUN words in a row are not.
//   ECHO_DELAY_MS: the longest an echoed word is heard after it was read (matches SelfEcho MAX_DELAY_MS).
//   LAST_ECHO_MS / UNKNOWN_LAST_ECHO_MS: whatever starts this much later than the reply's end (plus the echo's delay, or
//   UNKNOWN_LAST_ECHO_MS when the echo delay is unknown) is the user: people often answer a question with its last word.
//   UNKNOWN_ECHO_SHARE: a turn whose words match what the reply was saying at least this strongly is dropped as echo even
//   when a false loudness spike or Windows AEC leak interrupted playback.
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
  CAMERA_IDLE_MS = 10 * 60 * 1000,
  // Camera mode PCM lookahead FIFO so turning back and speaking at once never clips the first word on 10 fps camera lag.
  CAMERA_AUDIO_DELAY_MS = 250,
  // Delay after both "debounced looking away" and "Silero silent" before flushing a finished camera-mode piece early.
  LOOK_AWAY_FLUSH_DELAY_MS = 400,
  // Mid-utterance glance-away grace (seconds) shared by CameraGate and controller-camera.cjs.
  GLANCE_GRACE_SEC = 0.7,
  // Stage 5 lip-motion thresholds (starting from Stage 1 spike numbers) and measured audio-to-lip offsets.
  LIP_RANGE_MIN = 0.065,
  LIP_VEL_MIN = 0.3,
  LIP_WINDOW_SEC = 0.5,
  LIP_START_PAD_SEC = 0.05,
  LIP_END_PAD_SEC = 0.65,
  LIP_MIN_FRAMES = 3,
  // Voice mode with Camera mode on: a reply stops for the user's voice only while they face the screen (on a camera frame
  // at most LIVE_FRAME_MAX_AGE_SEC old) and a frame within the last LIP_LIVE_WINDOW_SEC showed their lips moving. The
  // window covers the lip flag's onset lag (up to 0.85 s measured) and the frames it misses while the user speaks.
  LIP_LIVE_WINDOW_SEC = 1.0,
  LIVE_FRAME_MAX_AGE_SEC = 0.5,
  // A camera-confirmed interruption can come up to about 0.5 s later than one from the voice alone, so the speech replayed
  // into the turn when the reply stops may reach this far back (BARGE_IN_PREROLL_MAX_S otherwise).
  BARGE_IN_PREROLL_CAMERA_MAX_S = 1.6,
  // While the camera has not confirmed the lips yet, the voice that wants to interrupt is one burst of speech until it
  // has not wanted to for this long: the burst's start is when the user started talking.
  BARGE_IN_BURST_GAP_MS = 600,
  ECHO_SHARE = 0.5,
  OWN_RUN = 4,
  ECHO_DELAY_MS = 1000,
  LAST_ECHO_MS = 200,
  UNKNOWN_LAST_ECHO_MS = 350,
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
  PLAYBACK_GATE_TAIL_MS = 400,
  SPEAKER_BARGE_IN_TAIL_MS = 250,
  BARGE_IN_PREROLL_S = 0.7,
  BARGE_IN_PREROLL_MIN_S = 0.45,
  BARGE_IN_PREROLL_MAX_S = 1.0,
  BARGE_IN_ONSET_MARGIN_S = 0.25,
  RESUME_QUIET_MS = 2500,
  RESUME_ACTIVE_MS = 600,
  SENTENCE_END_MS = 250,
  LISTENING_QUIET_MS = 2500;
module.exports = {
  MAX_RECORDING_MS,
  VOICE_IDLE_MS,
  CAMERA_IDLE_MS,
  CAMERA_AUDIO_DELAY_MS,
  LOOK_AWAY_FLUSH_DELAY_MS,
  GLANCE_GRACE_SEC,
  LIP_RANGE_MIN,
  LIP_VEL_MIN,
  LIP_WINDOW_SEC,
  LIP_START_PAD_SEC,
  LIP_END_PAD_SEC,
  LIP_MIN_FRAMES,
  LIP_LIVE_WINDOW_SEC,
  LIVE_FRAME_MAX_AGE_SEC,
  BARGE_IN_PREROLL_CAMERA_MAX_S,
  BARGE_IN_BURST_GAP_MS,
  ECHO_SHARE,
  OWN_RUN,
  ECHO_DELAY_MS,
  LAST_ECHO_MS,
  UNKNOWN_LAST_ECHO_MS,
  ECHO_OPENING,
  UNKNOWN_ECHO_SHARE,
  READ_SLACK_MS,
  OWN_LEAD_MS,
  OWN_TAIL_MS,
  FILLERS,
  SHORT_ANSWERS,
  VOICE_FIRST_UNIT,
  BARGE_IN_LEAD_MS,
  PLAYBACK_GATE_TAIL_MS,
  SPEAKER_BARGE_IN_TAIL_MS,
  BARGE_IN_PREROLL_S,
  BARGE_IN_PREROLL_MIN_S,
  BARGE_IN_PREROLL_MAX_S,
  BARGE_IN_ONSET_MARGIN_S,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS,
  SENTENCE_END_MS,
  LISTENING_QUIET_MS
};
