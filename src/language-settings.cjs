'use strict';
// Language settings: the "language" string in the profile's settings.json.
// Designed as a registry so additional languages (especially other European languages sharing
// Parakeet TDT 0.6B v3) can be added by registering their entry here, their Piper voice(s) in
// src/tts-settings.cjs, and their pinned model files in assets/live-models.json.

const ENV = 'CONFAB_LANGUAGE';
const DEFAULT_LANGUAGE = 'en';

// Shared STT model packs referenced by one or more languages.
// parakeet-tdt-v3 covers 25 European languages and is shared across non-English European languages
// without re-downloading when additional languages are enabled later.
const STT_PACKS = Object.freeze({
  'parakeet-tdt-v2': Object.freeze({
    id: 'parakeet-tdt-v2',
    variant: 'tdt-v2',
    path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8',
    optional: false
  }),
  'parakeet-tdt-v3': Object.freeze({
    id: 'parakeet-tdt-v3',
    variant: 'tdt-v3',
    path: 'assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    optional: true
  })
});

const LANGUAGES = Object.freeze([
  Object.freeze({
    id: 'en',
    name: 'English',
    nativeName: 'English',
    sttPack: 'parakeet-tdt-v2',
    asrVariant: 'tdt-v2',
    defaultVoice: 'ljspeech',
    voices: Object.freeze(['ljspeech', 'cori']),
    ttsPieces: Object.freeze([
      'assets/models/vits-piper-en_US-ljspeech-high',
      'assets/models/vits-piper-en_GB-cori-high'
    ]),
    optional: false,
    sampleText: "Hello, this is Confab reading your agent's reply aloud.",
    description: 'Dictation (Parakeet v2) and talk-back read-aloud (US & UK English TTS voices).'
  }),
  Object.freeze({
    id: 'pt',
    name: 'Portuguese',
    nativeName: 'Português',
    sttPack: 'parakeet-tdt-v3',
    asrVariant: 'tdt-v3',
    defaultVoice: 'faber',
    voices: Object.freeze(['faber', 'tugao']),
    ttsPieces: Object.freeze([
      'assets/models/vits-piper-pt_BR-faber-medium',
      'assets/models/vits-piper-pt_PT-tugao-medium'
    ]),
    optional: true,
    sampleText: 'Olá, este é o Confab lendo a resposta do seu agente em voz alta.',
    description:
      'Dictation (Portuguese + English tech terms via Parakeet v3) and talk-back read-aloud (Brazilian & European Portuguese TTS voices).'
  })
]);

const LANGUAGE_SPECS = Object.freeze(Object.fromEntries(LANGUAGES.map(l => [l.id, l])));

const LANGUAGE_ALIASES = Object.freeze({
  en: 'en',
  'en-us': 'en',
  en_us: 'en',
  'en-gb': 'en',
  en_gb: 'en',
  english: 'en',
  pt: 'pt',
  'pt-br': 'pt',
  pt_br: 'pt',
  'pt-pt': 'pt',
  pt_pt: 'pt',
  portuguese: 'pt',
  portugues: 'pt',
  'português': 'pt'
});

function resolve(value) {
  if (typeof value === 'string') {
    const mapped = LANGUAGE_ALIASES[value.trim().toLowerCase()];
    if (mapped) return mapped;
  }
  return DEFAULT_LANGUAGE;
}

function spec(id) {
  return LANGUAGE_SPECS[resolve(id)];
}

function label(id) {
  return spec(id).name;
}

function asrVariant(id) {
  return spec(id).asrVariant;
}

function defaultVoice(id) {
  return spec(id).defaultVoice;
}

function sampleText(id) {
  return spec(id).sampleText;
}

function modelPieces(id) {
  const s = spec(id);
  const stt = STT_PACKS[s.sttPack];
  const out = [];
  if (stt?.path) out.push(stt.path);
  for (const p of s.ttsPieces || []) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function isVoiceForLanguage(voiceId, langId) {
  if (typeof voiceId !== 'string') return false;
  return spec(langId).voices.includes(voiceId.trim().toLowerCase());
}

function preferredVoiceForLanguage(langId, currentVoiceId) {
  const s = spec(langId);
  if (typeof currentVoiceId === 'string') {
    const clean = currentVoiceId.trim().toLowerCase();
    if (s.voices.includes(clean)) return clean;
  }
  return s.defaultVoice;
}

function toEnv(value) {
  return { [ENV]: resolve(value) };
}

function fromEnv(env = process.env) {
  return resolve(env[ENV]);
}

module.exports = {
  ENV,
  DEFAULT_LANGUAGE,
  STT_PACKS,
  LANGUAGES,
  LANGUAGE_SPECS,
  LANGUAGE_ALIASES,
  resolve,
  spec,
  label,
  asrVariant,
  defaultVoice,
  sampleText,
  modelPieces,
  isVoiceForLanguage,
  preferredVoiceForLanguage,
  toEnv,
  fromEnv
};
