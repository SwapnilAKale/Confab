'use strict';
// Dictation latency log, on only with CONFAB_TIMING=1 (read once at start; worker processes inherit it).
// now(): wall-clock milliseconds with sub-millisecond resolution, comparable across Confab's worker processes.
// Nothing here changes behaviour: when off, no stamps are taken and no extra fields are sent.
const enabled = process.env.CONFAB_TIMING === '1';
const now = () => performance.timeOrigin + performance.now();
// Stages in pipeline order; each is printed as milliseconds since the stop key, when present.
const STAGES = [
  ['captureEnd', 'captureEnd'],
  ['keysReleased', 'keysReleased'],
  ['lastAudio', 'lastAudioToVad'],
  ['vadFlush', 'vadFlush'],
  ['vadDone', 'vadDone'],
  ['asrStart', 'asrStart'],
  ['asrEnd', 'asrEnd'],
  ['workerDone', 'workerDone'],
  ['refineStart', 'refineStart'],
  ['refineEnd', 'refineEnd'],
  ['readyToPaste', 'readyToPaste'],
  ['injectStart', 'injectStart'],
  ['clipboardSet', 'clipboardSet'],
  ['pasteSent', 'pasteSent'],
  ['injectEnd', 'injectEnd']
];
function format(t, outcome) {
  const parts = [];
  for (const [key, label] of STAGES)
    if (Number.isFinite(t[key]))
      parts.push((parts.length ? '→' : 'stop→') + label + ' ' + Math.round(t[key] - t.stop) + 'ms');
  let line = '[confab-timing] ' + (parts.join(' | ') || 'stop');
  line += Number.isFinite(t.asrPieces)
    ? ' | asr ' +
      t.asrPieces +
      ' piece(s) after stop, ' +
      t.asrAudioSec.toFixed(2) +
      's audio, ' +
      Math.round(t.asrDecodeMs) +
      'ms decoding'
    : ' | asr none after stop';
  if (t.typingCheck) line += ' | typing check ' + t.typingCheck;
  if (t.limit) line += ' | stopped by time limit';
  return line + ' | ' + outcome;
}
function print(t, outcome) {
  if (!enabled || !t) return;
  try {
    process.stdout.write(format(t, outcome) + '\n');
  } catch {}
}
module.exports = { enabled, now, format, print };
