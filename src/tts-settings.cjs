'use strict';
// Speech synthesis settings: the "tts" object in the profile's settings.json (or overrides under "speech").
// Each value is clamped to a safe range; anything missing or invalid uses the default.
//   voice         Piper voice ID ("ljspeech" default US English, "cori" UK English)
//   sid           numeric speaker ID (0 for single-speaker Piper models)
//   speed         speaking rate multiplier (0.5-2.0, default 1.0)
//   silenceScale  pause scaling between phrases (0.05-1.0, default 0.2)
const ENGLISH_VOICES = Object.freeze([
  Object.freeze({
    id: 'ljspeech',
    name: 'LJ Speech',
    group: 'US English',
    modelDir: 'vits-piper-en_US-ljspeech-high',
    modelFile: 'en_US-ljspeech-high.onnx',
    sid: 0,
  }),
  Object.freeze({
    id: 'cori',
    name: 'Cori',
    group: 'UK English',
    modelDir: 'vits-piper-en_GB-cori-high',
    modelFile: 'en_GB-cori-high.onnx',
    sid: 0,
  }),
]);
const VOICE_SPECS = Object.freeze(Object.fromEntries(ENGLISH_VOICES.map(v => [v.id, v])));
const VOICE_ALIASES = Object.freeze({
  'ljspeech': 'ljspeech',
  'ljspeech-high': 'ljspeech',
  'en_us-ljspeech-high': 'ljspeech',
  'vits-piper-en_us-ljspeech-high': 'ljspeech',
  'cori': 'cori',
  'cori-high': 'cori',
  'en_gb-cori-high': 'cori',
  'vits-piper-en_gb-cori-high': 'cori',
});
const VOICES = Object.freeze({ljspeech: 0, cori: 0});
const ID_TO_VOICE = Object.freeze({0: 'ljspeech'});
const SPEEDS = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
const DEFAULTS = Object.freeze({voice: 'ljspeech', sid: 0, speed: 1.0, silenceScale: 0.2});
const RANGES = Object.freeze({sid: [0, 0], speed: [0.5, 2.0], silenceScale: [0.05, 1.0]});
const ENV = 'CONFAB_TTS';

function voiceSpec(id) {
  const key = typeof id === 'string' ? VOICE_ALIASES[id.trim().toLowerCase()] : null;
  return VOICE_SPECS[key || DEFAULTS.voice];
}

function voiceName(id) {
  return voiceSpec(id).name;
}

function speedLabel(speed) {
  const n = typeof speed === 'number' && Number.isFinite(speed) ? Math.round(speed * 100) / 100 : DEFAULTS.speed;
  return `${n}×`;
}

function clamp(value, [lo, hi], fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : fallback;
}

function resolve(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  let voice = DEFAULTS.voice;
  if (typeof v.voice === 'string' && v.voice.trim()) {
    const mapped = VOICE_ALIASES[v.voice.trim().toLowerCase()];
    if (mapped) voice = mapped;
  }
  const spec = VOICE_SPECS[voice];
  const sid = spec.sid;
  const speed = Math.round(clamp(v.speed, RANGES.speed, DEFAULTS.speed) * 100) / 100;
  const silenceScale = Math.round(clamp(v.silenceScale, RANGES.silenceScale, DEFAULTS.silenceScale) * 100) / 100;
  return {voice, sid, speed, silenceScale};
}

function cacheKeyPrefix(value) {
  const r = resolve(value);
  return `piper-${r.voice}-sid${r.sid}-speed${r.speed}-sil${r.silenceScale}`;
}

function toEnv(value) {
  return {[ENV]: JSON.stringify(resolve(value))};
}

function fromEnv(env = process.env) {
  try { return resolve(JSON.parse(env[ENV] || '{}')); } catch { return resolve(); }
}

module.exports = {
  VOICES, ID_TO_VOICE, ENGLISH_VOICES, VOICE_SPECS, SPEEDS, DEFAULTS, RANGES,
  voiceSpec, voiceName, speedLabel, resolve, cacheKeyPrefix, toEnv, fromEnv,
};
