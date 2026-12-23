// Measured on saved full-call PCM. The detector reports resumed speech late;
// 2.2 seconds bridges the reproduced thinking pause without the extra merging
// seen at 2.6 seconds. Explicit capture-close still flushes immediately.
// Voice mode ends a turn sooner (VOICE_SETTLE): a reply should start soon after the user stops, and a pause that splits
// a thought only sends it in two messages. Dictation keeps the 2.2 s floor; only voice mode asks for the shorter one.
const DEFAULT_SETTLE = 2.2,
  MAX_SETTLE = 2.6,
  VOICE_SETTLE = 1.2,
  CONTEXT_OVERLAP_SECONDS = 3,
  BOUNDARY_HOLD_SECONDS = 1;
function resolveSettle(value, { voice = false } = {}) {
  const floor = voice ? VOICE_SETTLE : DEFAULT_SETTLE,
    n = Number(value);
  return Number.isFinite(n) && n > 0
    ? Math.min(MAX_SETTLE, Math.max(floor, n))
    : floor === VOICE_SETTLE
      ? VOICE_SETTLE
      : DEFAULT_SETTLE;
}
// Prefix timing is currently validated for the single Parakeet TDT decoder.
// Comparison/Whisper keep their existing disjoint inputs until validated.
const PARAKEET_TDT = new Set(['tdt-v2', 'tdt-v3']);
function resolveOverlap(env = process.env) {
  return env.VOICE_CONTEXT_OVERLAP === '1' &&
    env.VOICE_MANUAL_ROUTING === '1' &&
    env.CONFAB_COMPARE !== '1' &&
    PARAKEET_TDT.has(env.CONFAB_ASR || 'tdt-v2')
    ? CONTEXT_OVERLAP_SECONDS
    : 0;
}
module.exports = {
  DEFAULT_SETTLE,
  MAX_SETTLE,
  VOICE_SETTLE,
  CONTEXT_OVERLAP_SECONDS,
  BOUNDARY_HOLD_SECONDS,
  resolveSettle,
  resolveOverlap
};
