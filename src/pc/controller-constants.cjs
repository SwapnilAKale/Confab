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
// - ECHO_WINDOW_MS / ECHO_SHARE: a turn heard while a reply played (or this soon after it) whose words are mostly
//   the reply's own words is the speakers' echo, not the user, and is dropped instead of being sent back. A turn of
//   one or two words counts as echo only while the reply is still playing and only if the reply contains it, so a
//   short answer such as "yes" after a question is still sent.
// - VOICE_FIRST_UNIT: in voice mode a reply's first piece is at most this many characters (50 otherwise), so its
//   first words are synthesized and heard sooner. Exceptions: a first word longer than this is spoken on its own, and
//   a first piece with no word break at all stays whole (see voiceUnits).
// - BARGE_IN_LEAD_MS: an interruption is detected about this long after the user starts talking (self-echo.cjs needs
//   0.24 s of their voice, usually found within 0.4-0.5 s), so words that began earlier were heard before the user.
// - Resume: talking over a reply stops it at once. When that speech turns out to be nothing (its turn is empty, or is
//   only the reply's echo) and the user is quiet, the reply goes on from the start of the sentence it was reading. If
//   no turn comes back at all, it goes on after RESUME_QUIET_MS without speech. Anything pasted keeps it stopped.
//   RESUME_ACTIVE_MS: speech reported this recently means the user is still talking, so it waits.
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
  ECHO_WINDOW_MS = 3000,
  ECHO_SHARE = 0.7,
  VOICE_FIRST_UNIT = 30,
  BARGE_IN_LEAD_MS = 400,
  RESUME_QUIET_MS = 2500,
  RESUME_ACTIVE_MS = 600;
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
  ECHO_WINDOW_MS,
  ECHO_SHARE,
  VOICE_FIRST_UNIT,
  BARGE_IN_LEAD_MS,
  RESUME_QUIET_MS,
  RESUME_ACTIVE_MS
};
