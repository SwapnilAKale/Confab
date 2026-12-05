'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const sherpa = require('sherpa-onnx-node');
const ttsSettings = require('./tts-settings.cjs');
function createTTS(modelRoot, threads = 4, options = {}) {
  const spec = ttsSettings.voiceSpec(options?.voice);
  const root = path.join(modelRoot, spec.modelDir);
  const localData = path.join(root, 'espeak-ng-data');
  const sharedData = path.join(modelRoot, ttsSettings.voiceSpec().modelDir, 'espeak-ng-data');
  const dataDir = fs.existsSync(localData) ? localData : sharedData;
  return new sherpa.OfflineTts({
    model: {
      vits: { model: path.join(root, spec.modelFile), tokens: path.join(root, 'tokens.txt'), dataDir },
      numThreads: Math.min(threads, os.availableParallelism()),
      provider: 'cpu',
      debug: false
    },
    maxNumSentences: 1
  });
}
function generate(tts, text, options) {
  const { sid, speed, silenceScale } = ttsSettings.resolve(options);
  return tts.generate({ text, generationConfig: new sherpa.GenerationConfig({ sid, speed, silenceScale }) });
}
module.exports = { createTTS, generate, sherpa };
