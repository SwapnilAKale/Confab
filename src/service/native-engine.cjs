const path = require('node:path');
const { fork } = require('node:child_process');
const { NodeNormalizer } = require('../pc/spoken-normalizer.cjs');
const { AudioCache, speechChunks } = require('../playback.cjs');
const asrVocabulary = require('../asr-vocabulary.cjs');
const ttsSettings = require('../tts-settings.cjs');
const languageSettings = require('../language-settings.cjs');
function wave(samples, rate) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++)
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  return data;
}
function concatFloat32(chunks) {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
class NativeSpeechEngine {
  // ttsThreads: optional Piper thread count (the worker default is 4).
  // tts: voice/speed/silenceScale settings (src/tts-settings.cjs).
  // optionalNormalizer: a normaliser that fails must not stop dictation. Replies are then spoken without
  // its expansion and normalizerError says why.
  // vad: speech detector settings (src/vad-settings.cjs), passed to the detector process.
  // vocabulary: ASR hotword & replacement settings (src/asr-vocabulary.cjs), passed to the ASR worker.
  constructor({
    modelRoot = path.resolve(__dirname, '../../assets/models'),
    normalizer,
    synthesizer,
    ttsThreads,
    tts,
    language,
    asr,
    optionalNormalizer = true,
    vad,
    vocabulary
  } = {}) {
    const resolvedLanguage = languageSettings.resolve(language);
    const resolvedAsr =
      typeof asr === 'string' && asr.trim() ? asr.trim() : languageSettings.asrVariant(resolvedLanguage);
    const resolvedVocabulary = asrVocabulary.resolve(vocabulary);
    const resolvedTts = ttsSettings.resolve(tts);
    const resolvedNormalizer = normalizer || new NodeNormalizer({ language: resolvedLanguage });
    Object.assign(this, {
      modelRoot,
      normalizer: resolvedNormalizer,
      synthesizer,
      ttsThreads,
      tts: resolvedTts,
      language: resolvedLanguage,
      asrVariant: resolvedAsr,
      optionalNormalizer,
      vad,
      vocabulary: resolvedVocabulary
    });
    this.normalizerError = null;
    this.normalizerPromise = null;
    this.supportsPartialWarmup = true;
    // Whether each speech process escaped Windows power throttling (src/power.cjs), from its 'ready': tts, asr (the
    // recognition router), decode and vad (the latest speech detector). Missing until that process has started.
    this.power = {};
    this.workers = {};
    this.epoch = 0;
    this.pendingSamples = 0;
    this.nextJobId = 0;
    this.audioCache = new AudioCache(16 * 1024 * 1024);
    this.normalized = new Map();
    const hotwordTerms = asrVocabulary.effectiveTerms(resolvedVocabulary);
    this.capabilities = {
      capture: true,
      tts: true,
      normalizer: 'Node spoken-form normaliser',
      keyterms: resolvedVocabulary.enabled
        ? {
            supported: true,
            method: 'parakeet-modified-beam-search-hotwords',
            count: hotwordTerms.length,
            builtins: resolvedVocabulary.builtins
          }
        : { supported: false, reason: 'Vocabulary biasing is disabled in settings.' }
    };
  }
  worker(mode) {
    if (this.workers[mode]) return this.workers[mode].ready;
    const child = fork(path.resolve(__dirname, '../speech-worker.cjs'), [mode, this.modelRoot], {
      serialization: 'advanced',
      windowsHide: true,
      env: {
        ...process.env,
        CONFAB_ASR: this.asrVariant,
        ...languageSettings.toEnv(this.language),
        VOICE_MANUAL_ROUTING: '1',
        CONFAB_COMPARE: '0',
        VOICE_LIVE_PREVIEWS: '0',
        VOICE_ADAPTIVE_PREVIEWS: '0',
        VOICE_CONTEXT_OVERLAP: '1',
        VOICE_SHORT_PHRASE_PADDING: '1',
        ...require('../vad-settings.cjs').toEnv(this.vad),
        ...asrVocabulary.toEnv(this.vocabulary),
        ...ttsSettings.toEnv(this.tts),
        ...(this.ttsThreads ? { CONFAB_TTS_THREADS: String(this.ttsThreads) } : {})
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    });
    const item = (this.workers[mode] = { child });
    child.stderr.on('data', () => {});
    item.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(Error('Speech engine startup timed out.'));
      }, 90000);
      const failed = error => {
        clearTimeout(timer);
        reject(error);
        if (mode === 'asr-manual') {
          this.capture?.emit({ type: 'error', message: error.message });
          this.capture = null;
        }
        if (mode === 'tts') {
          this.ttsJob?.reject(error);
          this.ttsJob = null;
        }
        if (this.workers[mode] === item) delete this.workers[mode];
      };
      child.on('error', failed);
      child.on('exit', () => failed(Error('Local ' + mode + ' worker exited.')));
      child.on('message', event => {
        if (event.type === 'ready') {
          clearTimeout(timer);
          this.power[mode === 'asr-manual' ? 'asr' : mode] = event.powerThrottlingOff === true;
          if (mode === 'asr-manual') this.power.decode = event.decoderPowerThrottlingOff === true;
          resolve(child);
        }
        if (mode === 'asr-manual' && event.type === 'power') {
          this.power[event.process] = event.powerThrottlingOff === true;
          return;
        }
        if (mode === 'asr-manual') {
          if (event.type === 'error') {
            this.capture?.emit(event);
            this.capture = null;
            return;
          }
          if (event.epoch !== this.epoch) return;
          if (event.type === 'consumed') this.pendingSamples = Math.max(0, this.pendingSamples - event.sampleCount);
          if (event.captureId === this.capture?.id || event.type === 'error') {
            this.capture?.emit(event);
            if (event.type === 'capture-done') this.capture = null;
          }
        } else if (this.ttsJob && (event.jobId === undefined || event.jobId === this.ttsJob.jobId)) {
          if (event.type === 'audio.chunk') {
            this.ttsJob.onChunk?.(event);
          } else if (event.type === 'cancelled') {
            const job = this.ttsJob;
            this.ttsJob = null;
            job.resolve({ cancelled: true });
          } else if (['audio', 'error'].includes(event.type)) {
            const job = this.ttsJob;
            this.ttsJob = null;
            event.type === 'error' ? job.reject(Error(event.message)) : job.resolve(event);
          }
        }
      });
    });
    return item.ready;
  }
  // options.voice: voice mode's capture, whose turns end after the shorter voice settle (turn-settings.cjs).
  // options.camera: camera-mode capture, enabling the non-closing turn-flush command on look-away.
  async start(id, emit, { voice = false, camera = false } = {}) {
    if (this.capture) throw Error('Speech engine is already capturing.');
    const capture = (this.capture = { id, emit, camera: camera === true });
    const child = await this.worker('asr-manual');
    if (this.capture !== capture) return;
    this.epoch++;
    this.pendingSamples = 0;
    child.send({ type: 'reset', epoch: this.epoch, recording: false });
    child.send({
      type: 'capture-open',
      epoch: this.epoch,
      captureId: id,
      route: 'agent',
      ...(voice ? { voice: true } : {}),
      ...(camera ? { camera: true } : {})
    });
  }
  loadNormalizer() {
    if (!this.normalizerPromise) {
      this.normalizerPromise = Promise.resolve(this.normalizer.load?.()).then(
        () => {
          this.normalizerError = null;
        },
        error => {
          this.normalizerError = error.message;
          if (!this.optionalNormalizer) throw error;
        }
      );
    }
    return this.normalizerPromise;
  }
  // target: 'all' (default), 'asr' (dictation only), or 'tts' (read-aloud only).
  async warmup(target = 'all') {
    const wantAsr = target === 'all' || target === 'asr';
    const wantTts = target === 'all' || target === 'tts';
    const tasks = [];
    if (wantAsr) tasks.push(this.worker('asr-manual'));
    if (wantTts) {
      const normalizer = this.loadNormalizer();
      if (!this.optionalNormalizer) tasks.push(normalizer);
      tasks.push(this.synthesizer?.warmup?.() || (!this.synthesizer && this.worker('tts')));
    }
    await Promise.all(tasks);
  }
  audio(id, pcm) {
    if (this.capture?.id !== id) throw Error('Capture is no longer open.');
    const samples = new Float32Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    this.pendingSamples += samples.length;
    if (this.pendingSamples > 16000 * 32) throw Error('Speech processing fell behind. Capture stopped.');
    this.workers['asr-manual'].child.send({ type: 'audio', epoch: this.epoch, captureId: id, samples: samples.buffer });
  }
  flushTurn(id) {
    if (this.capture?.id === id && this.capture.camera === true)
      this.workers['asr-manual'].child.send({ type: 'turn-flush', epoch: this.epoch, captureId: id });
  }
  playbackGate(id, active, { bargeIn = false, prerollSeconds } = {}) {
    if (this.capture?.id !== id) return;
    const child = this.workers['asr-manual']?.child;
    if (child?.connected)
      child.send({
        type: 'playback-gate',
        epoch: this.epoch,
        captureId: id,
        active: active === true,
        bargeIn: bargeIn === true,
        ...(Number.isFinite(prerollSeconds) ? { prerollSeconds } : {})
      });
  }
  end(id) {
    if (this.capture?.id === id)
      this.workers['asr-manual'].child.send({ type: 'capture-close', epoch: this.epoch, captureId: id });
  }
  cancel(id) {
    if (this.capture?.id !== id) return;
    this.capture = null;
    this.epoch++;
    this.pendingSamples = 0;
    const child = this.workers['asr-manual']?.child;
    if (child?.connected) child.send({ type: 'reset', epoch: this.epoch, recording: false });
  }
  cancelSpeech() {
    const job = this.ttsJob;
    if (!job) return;
    this.ttsJob = null;
    const child = this.workers.tts?.child;
    if (child?.connected) child.send({ type: 'cancel', jobId: job.jobId });
    job.resolve({ cancelled: true });
  }
  setTts(value) {
    this.tts = ttsSettings.resolve({ ...this.tts, ...value });
    this.normalized.clear();
    return this.tts;
  }
  // partLimit: first text part size. The default keeps the phone/browser path's fast first audio.
  // maxChunkSamples: optional WAV chunk size cap (Infinity avoids redundant slicing/rejoining in PcController).
  async synthesize(
    text,
    { onChunk, onSpoken, isCancelled = () => false, partLimit = 40, maxChunkSamples = 48000, normalize, tts } = {}
  ) {
    const ttsCfg = tts ? ttsSettings.resolve({ ...this.tts, ...tts }) : this.tts;
    const prepared = ttsCfg.pronunciations ? ttsSettings.applyPronunciations(text, ttsCfg.pronunciations) : text;
    const normalizeOpts =
      normalize || this.language !== languageSettings.DEFAULT_LANGUAGE
        ? { language: this.language, ...(normalize || {}) }
        : undefined;
    // normalize: optional options for the normaliser (the PC path passes the reply's date order and language).
    const key = normalizeOpts ? prepared + '\0' + JSON.stringify(normalizeOpts) : prepared;
    let spoken = this.normalized.get(key);
    if (spoken === undefined) {
      try {
        spoken = await (normalizeOpts
          ? this.normalizer.normalize(prepared, normalizeOpts)
          : this.normalizer.normalize(prepared));
      } catch (error) {
        if (!this.optionalNormalizer) throw error;
        this.normalizerError = error.message;
        spoken = prepared;
      }
      this.normalized.set(key, spoken);
      while (this.normalized.size > 100) this.normalized.delete(this.normalized.keys().next().value);
    }
    if (isCancelled()) return [];
    try {
      onSpoken?.(spoken);
    } catch {}
    if (this.synthesizer) return this.synthesizer.synthesize(spoken);
    const cachePrefix = ttsSettings.cacheKeyPrefix(ttsCfg) + '\0';
    const child = await this.worker('tts');
    if (isCancelled()) return [];
    const result = [];
    const step = Number.isFinite(maxChunkSamples) && maxChunkSamples > 0 ? maxChunkSamples : Infinity;
    const deliver = audio => {
      if (isCancelled()) return;
      const samples = new Float32Array(audio.samples);
      if (samples.length <= step) {
        const chunk = wave(samples, audio.sampleRate);
        if (onChunk) onChunk(chunk);
        else result.push(chunk);
        return;
      }
      for (let offset = 0; offset < samples.length; offset += step) {
        const chunk = wave(samples.subarray(offset, offset + step), audio.sampleRate);
        if (onChunk) onChunk(chunk);
        else result.push(chunk);
      }
    };
    // Avoid re-splitting a unit that was already within partLimit before normalization expanded numbers/dates,
    // while keeping each synthesis call bounded for responsive streaming.
    const parts =
      text.length <= partLimit && spoken.length <= 400
        ? spoken
          ? [spoken]
          : []
        : speechChunks(spoken, text.length <= partLimit ? Math.max(partLimit, 320) : partLimit);
    for (const part of parts) {
      if (isCancelled()) break;
      const cacheKey = cachePrefix + part;
      const cached = this.audioCache.get(cacheKey);
      if (cached) {
        deliver(cached);
        continue;
      }
      let streamed = false;
      const streamedChunks = [];
      let streamedRate = 22050;
      const jobId = ++this.nextJobId;
      const audio = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.ttsJob?.jobId === jobId) this.ttsJob = null;
          child.kill();
          reject(Error('Speech synthesis timed out.'));
        }, 60000);
        this.ttsJob = {
          jobId,
          onChunk: value => {
            if (isCancelled()) {
              if (child.connected) child.send({ type: 'cancel', jobId });
              return;
            }
            streamed = true;
            if (value.sampleRate) streamedRate = value.sampleRate;
            streamedChunks.push(new Float32Array(value.samples));
            deliver(value);
          },
          resolve: value => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: error => {
            clearTimeout(timer);
            reject(error);
          }
        };
        child.send({
          type: 'speak',
          jobId,
          text: part,
          spokenText: part,
          stream: true,
          voice: ttsCfg.voice,
          sid: ttsCfg.sid,
          speed: ttsCfg.speed,
          silenceScale: ttsCfg.silenceScale,
          epoch: 0,
          replyId: 'service',
          index: 0
        });
      });
      if (audio?.cancelled || isCancelled()) break;
      if (streamed && !audio.samples) {
        if (streamedChunks.length) {
          const merged = concatFloat32(streamedChunks);
          this.audioCache.put(cacheKey, { samples: merged.buffer, sampleRate: audio.sampleRate || streamedRate });
        }
      } else if (audio?.samples) {
        this.audioCache.put(cacheKey, audio);
        if (!streamed) deliver(audio);
      }
    }
    return result;
  }
  close() {
    if (this.capture) this.cancel(this.capture.id);
    this.cancelSpeech();
    for (const item of Object.values(this.workers)) item.child.kill();
    this.normalizer.close();
    this.synthesizer?.close?.();
  }
}
module.exports = { NativeSpeechEngine, wave };
