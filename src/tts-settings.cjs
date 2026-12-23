'use strict';
// Speech synthesis settings: the "tts" object in the profile's settings.json (or overrides under "speech").
// Each value is clamped to a safe range; anything missing or invalid uses the default.
//   voice         Piper voice ID ("ljspeech" default US English, "cori" UK English, "faber" pt-BR, "tugao" pt-PT)
//   sid           numeric speaker ID (0 for single-speaker Piper models)
//   speed         speaking rate multiplier (0.5-2.0, default 1.0)
//   silenceScale  pause scaling between phrases (0.05-1.0, default 0.2)
const ENGLISH_VOICES = Object.freeze([
  Object.freeze({
    id: 'ljspeech',
    name: 'LJ Speech',
    group: 'US English',
    language: 'en',
    locale: 'en-US',
    modelDir: 'vits-piper-en_US-ljspeech-high',
    modelFile: 'en_US-ljspeech-high.onnx',
    sid: 0
  }),
  Object.freeze({
    id: 'cori',
    name: 'Cori',
    group: 'UK English',
    language: 'en',
    locale: 'en-GB',
    modelDir: 'vits-piper-en_GB-cori-high',
    modelFile: 'en_GB-cori-high.onnx',
    sid: 0
  })
]);
const PORTUGUESE_VOICES = Object.freeze([
  Object.freeze({
    id: 'faber',
    name: 'Faber',
    group: 'Portuguese (Brazil)',
    language: 'pt',
    locale: 'pt-BR',
    modelDir: 'vits-piper-pt_BR-faber-medium',
    modelFile: 'pt_BR-faber-medium.onnx',
    sid: 0
  }),
  Object.freeze({
    id: 'tugao',
    name: 'Tugão',
    group: 'Portuguese (Portugal)',
    language: 'pt',
    locale: 'pt-PT',
    modelDir: 'vits-piper-pt_PT-tugao-medium',
    modelFile: 'pt_PT-tugao-medium.onnx',
    sid: 0
  })
]);
const ALL_VOICES = Object.freeze([...ENGLISH_VOICES, ...PORTUGUESE_VOICES]);
const VOICE_SPECS = Object.freeze(Object.fromEntries(ALL_VOICES.map(v => [v.id, v])));
const VOICE_ALIASES = Object.freeze({
  'ljspeech': 'ljspeech',
  'ljspeech-high': 'ljspeech',
  'en_us-ljspeech-high': 'ljspeech',
  'vits-piper-en_us-ljspeech-high': 'ljspeech',
  'cori': 'cori',
  'cori-high': 'cori',
  'en_gb-cori-high': 'cori',
  'vits-piper-en_gb-cori-high': 'cori',
  'faber': 'faber',
  'faber-medium': 'faber',
  'pt_br-faber-medium': 'faber',
  'vits-piper-pt_br-faber-medium': 'faber',
  'tugao': 'tugao',
  'tugão': 'tugao',
  'tugao-medium': 'tugao',
  'pt_pt-tugao-medium': 'tugao',
  'vits-piper-pt_pt-tugao-medium': 'tugao'
});
const VOICES = Object.freeze(Object.fromEntries(ALL_VOICES.map(v => [v.id, v.sid])));
const ID_TO_VOICE = Object.freeze({ 0: 'ljspeech' });
const SPEEDS = Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
const DEFAULTS = Object.freeze({ voice: 'ljspeech', sid: 0, speed: 1.0, silenceScale: 0.2 });
const RANGES = Object.freeze({ sid: [0, 0], speed: [0.5, 2.0], silenceScale: [0.05, 1.0] });
const MAX_PRONUNCIATIONS = 200;
const MAX_PRONUNCIATION_CHARS = 80;
const ENV = 'CONFAB_TTS';

function resolvePronunciations(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof k !== 'string' || typeof v !== 'string') continue;
    const from = k
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_PRONUNCIATION_CHARS);
    const to = v
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_PRONUNCIATION_CHARS);
    if (!from || !to) continue;
    out[from] = to;
    if (++count >= MAX_PRONUNCIATIONS) break;
  }
  return out;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyPronunciations(text, pronunciations) {
  if (typeof text !== 'string' || !text) return text;
  const map = resolvePronunciations(pronunciations);
  const entries = Object.entries(map).sort((a, b) => b[0].length - a[0].length);
  if (!entries.length) return text;
  let out = text;
  for (const [from, to] of entries) {
    const pattern = from.split(/\s+/).map(escapeRegExp).join('\\s+');
    const lead = /^\w/.test(from) ? '\\b' : '(?<!\\w)';
    const trail = /\w$/.test(from) ? '\\b' : '(?!\\w)';
    out = out.replace(new RegExp(lead + pattern + trail, 'gi'), () => to);
  }
  return out;
}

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
  const pronunciations = resolvePronunciations(v.pronunciations);
  return Object.keys(pronunciations).length
    ? { voice, sid, speed, silenceScale, pronunciations }
    : { voice, sid, speed, silenceScale };
}

function cacheKeyPrefix(value) {
  const r = resolve(value);
  const pronKey = r.pronunciations ? '-p' + JSON.stringify(r.pronunciations) : '';
  return `piper-${r.voice}-sid${r.sid}-speed${r.speed}-sil${r.silenceScale}${pronKey}`;
}

function toEnv(value) {
  return { [ENV]: JSON.stringify(resolve(value)) };
}

function fromEnv(env = process.env) {
  try {
    return resolve(JSON.parse(env[ENV] || '{}'));
  } catch {
    return resolve();
  }
}

function voicesForLanguage(langId) {
  const lang = typeof langId === 'string' ? langId.trim().toLowerCase() : 'en';
  const filtered = ALL_VOICES.filter(v => v.language === lang);
  return filtered.length ? filtered : ENGLISH_VOICES;
}

module.exports = {
  VOICES,
  ID_TO_VOICE,
  ENGLISH_VOICES,
  PORTUGUESE_VOICES,
  ALL_VOICES,
  VOICE_SPECS,
  SPEEDS,
  DEFAULTS,
  RANGES,
  MAX_PRONUNCIATIONS,
  voiceSpec,
  voiceName,
  voicesForLanguage,
  speedLabel,
  resolvePronunciations,
  applyPronunciations,
  resolve,
  cacheKeyPrefix,
  toEnv,
  fromEnv
};
