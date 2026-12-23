const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { effectiveTerms, parseTokensFile, formatHotwords, resolve: resolveVocabulary } = require('./asr-vocabulary.cjs');
const variants = {
  'tdt-v2': { directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', kind: 'transducer' },
  'tdt-v3': { directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8', kind: 'transducer' }
};
const SILENCE_PEAK = 1e-4;
function isSilent(samples) {
  if (!samples || !samples.length) return true;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) >= SILENCE_PEAK) return false;
  return true;
}
function emptyResult() {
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
}
// Parakeet TDT with modified_beam_search hotwords can emit zero-duration hotword hallucinations on quiet noise or
// non-speech sounds (e.g. "Claude Claude Claude ..." or a standalone guessed "Claude."), cramming 3+ BPE tokens into
// <= 0.16 s with strongly negative log-probs. Real speech (even fast 2x speech) consumes >= 0.24 s per multi-token
// word and has positive or near-zero log-probs. Strips standalone zero-duration low-confidence guesses (avgLp <= -1.0)
// and repeated 1- or 2-word hallucination runs (avgLp <= -0.6), keeping tokens/timestamps/durations/ys_log_probs/text
// aligned for overlap-text.cjs.
function stripHallucinationLoops(result) {
  const tokens = result?.tokens,
    timestamps = result?.timestamps,
    durations = result?.durations,
    logProbs = result?.ys_log_probs;
  if (
    !Array.isArray(tokens) ||
    !tokens.length ||
    !Array.isArray(timestamps) ||
    timestamps.length !== tokens.length ||
    !Array.isArray(durations) ||
    durations.length !== tokens.length ||
    !Array.isArray(logProbs) ||
    logProbs.length !== tokens.length
  )
    return result;
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!words.length || /^\s/.test(tok)) {
      words.push({
        start: i,
        end: i + 1,
        raw: tok,
        dur: durations[i],
        zeros: durations[i] === 0 ? 1 : 0,
        lp: logProbs[i]
      });
    } else {
      const w = words[words.length - 1];
      w.end = i + 1;
      w.raw += tok;
      w.dur += durations[i];
      if (durations[i] === 0) w.zeros++;
      w.lp += logProbs[i];
    }
  }
  const flagged = words.map(w => {
    const n = w.end - w.start,
      avgLp = w.lp / n,
      zeroCompressed = n >= 3 && w.zeros >= 2 && w.zeros / n >= 0.55 && w.dur <= 0.161;
    return {
      ...w,
      norm: w.raw
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}']+/gu, ''),
      hallucinated: zeroCompressed && avgLp <= -0.6,
      soloHallucinated: zeroCompressed && avgLp <= -1.0
    };
  });
  if (flagged.length === 1) return flagged[0].soloHallucinated ? emptyResult() : result;
  const drop = new Array(flagged.length).fill(false);
  let anyDrop = false;
  for (const unit of [1, 2]) {
    let i = 0;
    while (i + unit * 2 <= flagged.length) {
      const sliceOk = from => {
        for (let k = 0; k < unit; k++) {
          if (!flagged[from + k].hallucinated || !flagged[from + k].norm) return false;
          if (flagged[from + k].norm !== flagged[i + k].norm) return false;
        }
        return true;
      };
      if (!sliceOk(i) || !sliceOk(i + unit)) {
        i++;
        continue;
      }
      let end = i + unit * 2;
      while (end + unit <= flagged.length && sliceOk(end)) end += unit;
      for (let j = i; j < end; j++) drop[j] = true;
      anyDrop = true;
      i = end;
    }
  }
  if (!anyDrop) return result;
  const keptTokens = [],
    keptTimes = [],
    keptDurs = [],
    keptLps = [];
  for (let w = 0; w < flagged.length; w++) {
    if (drop[w]) continue;
    for (let i = flagged[w].start; i < flagged[w].end; i++) {
      keptTokens.push(tokens[i]);
      keptTimes.push(timestamps[i]);
      keptDurs.push(durations[i]);
      keptLps.push(logProbs[i]);
    }
  }
  if (!keptTokens.length) return emptyResult();
  return {
    ...result,
    text: keptTokens.join('').trim(),
    tokens: keptTokens,
    timestamps: keptTimes,
    durations: keptDurs,
    ys_log_probs: keptLps
  };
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
    if (isSilent(samples)) return emptyResult();
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: 16000, samples });
    recognizer.decode(stream);
    const result = recognizer.getResult(stream);
    return hotwordsCount > 0 ? stripHallucinationLoops(result) : result;
  };
  const recognize = samples => details(samples).text;
  recognize.details = details;
  recognize.info = { decodingMethod, hotwordsCount };
  return recognize;
}
module.exports = { createParakeet, variants, stripHallucinationLoops };
