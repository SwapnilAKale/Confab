const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { effectiveTerms, parseTokensFile, formatHotwords, resolve: resolveVocabulary } = require('./asr-vocabulary.cjs');
const variants = {
  'tdt-v2': { directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', kind: 'transducer' }
};
const SILENCE_PEAK = 1e-4;
function isSilent(samples) {
  if (!samples || !samples.length) return true;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) >= SILENCE_PEAK) return false;
  return true;
}
// These checkpoints are English-only. Each fresh stream receives the caller's 16 kHz PCM
// (short-final synthetic silence is applied explicitly by recognition-padding.cjs).
// When vocabulary hotwords are enabled on the transducer model, decoding uses
// modified_beam_search with a SentencePiece BPE vocab derived from tokens.txt and
// length-normalized per-phrase hotword scores.
function createParakeet(modelRoot, variant = 'tdt-v2', { vocabulary } = {}) {
  const selected = variants[variant];
  if (!selected) throw Error('Unknown Parakeet variant: ' + variant);
  const root = path.join(modelRoot, selected.directory),
    file = name => path.join(root, name);
  const tokensFile = file('tokens.txt');
  const model =
    selected.kind === 'ctc'
      ? { nemoCtc: { model: file('model.int8.onnx') } }
      : {
          transducer: {
            encoder: file('encoder.int8.onnx'),
            decoder: file('decoder.int8.onnx'),
            joiner: file('joiner.int8.onnx')
          },
          modelType: 'nemo_transducer'
        };
  const vocab = resolveVocabulary(vocabulary);
  const terms = selected.kind === 'transducer' ? effectiveTerms(vocab) : [];
  let recognizer,
    decodingMethod = 'greedy_search',
    hotwordsCount = 0,
    tempDir = null;
  try {
    const config = {
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        ...model,
        tokens: tokensFile,
        numThreads: Math.min(3, os.availableParallelism()),
        provider: 'cpu',
        debug: false
      },
      decodingMethod: 'greedy_search'
    };
    if (terms.length && vocab.boost > 0) {
      const { tokenRank, vocabText } = parseTokensFile(tokensFile);
      const hotwords = formatHotwords(terms, tokenRank, { boost: vocab.boost, userTerms: vocab.terms });
      if (hotwords.count > 0) {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-asr-'));
        const bpeFile = path.join(tempDir, 'bpe.vocab'),
          hwFile = path.join(tempDir, 'hotwords.txt');
        fs.writeFileSync(bpeFile, vocabText, 'utf8');
        fs.writeFileSync(hwFile, hotwords.text, 'utf8');
        config.modelConfig.modelingUnit = 'bpe';
        config.modelConfig.bpeVocab = bpeFile;
        config.decodingMethod = 'modified_beam_search';
        config.maxActivePaths = 4;
        config.hotwordsFile = hwFile;
        config.hotwordsScore = 1.0;
        decodingMethod = 'modified_beam_search';
        hotwordsCount = hotwords.count;
      }
    }
    recognizer = new (require('sherpa-onnx-node').OfflineRecognizer)(config);
  } finally {
    if (tempDir)
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
  }
  const details = samples => {
    if (isSilent(samples))
      return {
        text: '',
        tokens: [],
        timestamps: [],
        durations: [],
        lang: '',
        emotion: '',
        event: '',
        ys_log_probs: [],
        words: []
      };
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples });
    recognizer.decode(stream);
    return recognizer.getResult(stream);
  };
  const recognize = samples => details(samples).text;
  recognize.details = details;
  recognize.info = { decodingMethod, hotwordsCount };
  return recognize;
}
module.exports = { createParakeet, variants };
