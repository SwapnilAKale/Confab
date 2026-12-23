'use strict';
// Always-on service: Piper high on 4 threads (benchmarked on an i5-13420H: ~0.26 RTF, ~410-570 ms TTFA,
// ~230 MB resident RAM, Public Domain US/UK voices). Speech settings are built in; an optional
// "speech" object in the profile's settings.json overrides them (ttsThreads, modelRoot relative to the project).
// Pronunciation uses the Node normaliser (spoken-normalizer.cjs): no Python runs in the PC speech path, so
// Windows application control (Smart App Control) cannot block it.
const path = require('node:path');
const { NodeNormalizer } = require('./spoken-normalizer.cjs');
const ttsSettings = require('../tts-settings.cjs');
function profileSpeech(profile) {
  if (!profile) return {};
  const value = require('./profile.cjs').readRaw(profile).raw.speech;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function makeEngine(root, { profile } = {}) {
  const speech = { ttsThreads: 4, ...profileSpeech(profile) };
  if (speech.modelRoot) speech.modelRoot = path.resolve(root, speech.modelRoot);
  if (speech.ttsModule)
    speech.synthesizer = require(path.resolve(root, speech.ttsModule)).createSynthesizer(speech.ttsOptions || {});
  const profileSettings = profile ? require('./profile.cjs').settings(profile) : null;
  const language = require('../language-settings.cjs').resolve(profileSettings?.language ?? speech.language);
  const tts = ttsSettings.resolve({ ...speech, ...profileSettings?.tts });
  const devText = speech.devText !== false;
  return new (require('../service/native-engine.cjs').NativeSpeechEngine)({
    ...speech,
    language,
    tts,
    vad: profileSettings?.vad,
    vocabulary: profileSettings?.vocabulary,
    normalizer: new NodeNormalizer({ devText, modelRoot: speech.modelRoot, language }),
    optionalNormalizer: true
  });
}
module.exports = { makeEngine };
