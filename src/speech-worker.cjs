require('./no-network.cjs');
// Speech runs in windowless worker processes; without this Windows throttles them to the slow cores (see power.cjs).
const powerThrottlingOff = require('./power.cjs').optOutOfPowerThrottling();
const mode = process.argv[2],
  modelRoot = process.argv[3];
// Every 'ready' says whether this process escaped Windows power throttling, so the service can report it.
const send = event => {
  if (event?.type === 'ready') event = { ...event, powerThrottlingOff };
  if (process.connected)
    process.send(event, error => {
      if (error) process.exit(0);
    });
};
const began = performance.now();
if (mode === 'vad') {
  const context =
    process.env.VOICE_TURN_CONTEXT === '0'
      ? null
      : new (require('./context-turns.cjs').ContextTurns)({
          overlapSeconds: require('./turn-settings.cjs').resolveOverlap(),
          previews: process.env.VOICE_LIVE_PREVIEWS !== '0',
          settle: require('./turn-settings.cjs').resolveSettle(process.env.VOICE_TURN_SETTLE, {
            voice: process.env.VOICE_TURN_VOICE === '1'
          })
        });
  const vadSettings = require('./vad-settings.cjs').fromEnv(),
    detector = require('./silero-segmenter.cjs').createSegmenter(modelRoot, vadSettings, {
      interruptThreshold:
        process.env.VOICE_TURN_VOICE === '1' ? require('./vad-settings.cjs').interruptThreshold(vadSettings) : null
    });
  const cameraMode = process.env.VOICE_TURN_CAMERA === '1';
  let pendingTurnFlushId = null;
  send({ type: 'ready' });
  process.on('message', event => {
    try {
      if (event.type === 'audio') {
        const samples = new Float32Array(event.samples);
        if (!samples.every(Number.isFinite)) throw Error('Invalid audio samples');
        const events = detector.push(samples);
        let out = context ? context.push(samples, events) : events;
        if (cameraMode && context && pendingTurnFlushId) {
          if (context.group?.id === pendingTurnFlushId && !context.group.open.size) {
            pendingTurnFlushId = null;
            out = out.concat(context.push(new Float32Array(), [], { flush: true }));
          } else if (context.group?.id !== pendingTurnFlushId) {
            pendingTurnFlushId = null;
          }
        }
        send({
          type: 'vad-events',
          events: out,
          consumed: true,
          sampleCount: samples.length
        });
      }
      if (event.type === 'turn-flush') {
        if (!cameraMode || !context) return;
        if (!context.group) return;
        if (!context.group.open.size) {
          pendingTurnFlushId = null;
          send({
            type: 'vad-events',
            events: context.push(new Float32Array(), [], { flush: true }),
            flushed: false
          });
        } else {
          pendingTurnFlushId = context.group.id;
        }
      }
      if (event.type === 'gate') {
        const events = detector.setGate(event.active === true, {
          bargeIn: event.bargeIn === true,
          prerollSeconds: event.prerollSeconds
        });
        send({
          type: 'vad-events',
          events: context ? context.push(new Float32Array(), events) : events,
          consumed: false
        });
      }
      if (event.type === 'flush') {
        pendingTurnFlushId = null;
        const events = detector.flush();
        send({
          type: 'vad-events',
          events: context ? context.push(new Float32Array(), events, { flush: true }) : events,
          flushed: true
        });
      }
    } catch (e) {
      send({ type: 'error', message: e.message });
    }
  });
} else if (mode === 'decode') {
  const vocabulary = require('./asr-vocabulary.cjs').fromEnv();
  const engineApi = require('./recognition-engine.cjs');
  const variant = engineApi.resolveVariant(process.env.CONFAB_ASR);
  const recognize = engineApi.createRecognizer(modelRoot, { vocabulary, variant });
  send({
    type: 'ready',
    engine: { ...engineApi.infoFor(variant), ...recognize.info },
    loadMs: performance.now() - began
  });
  process.on('message', event => {
    if (event.type !== 'decode') return;
    try {
      const samples = new Float32Array(event.samples),
        sha256 = event.sha256
          ? require('node:crypto').createHash('sha256').update(Buffer.from(samples.buffer)).digest('hex')
          : undefined;
      if (event.sha256 && event.sha256 !== sha256) throw Error('Decoder audio identity mismatch');
      const start = performance.now(),
        input = require('./recognition-padding.cjs').prepare(samples, { preview: event.preview, timing: event.timing }),
        recognizerResult = recognize.details(input.samples),
        text = recognizerResult.text;
      const paddingFields = input.padding
        ? {
            decoderPadding: input.padding,
            alignedRecognizerResult: require('./recognition-padding.cjs').align(recognizerResult, input.padding)
          }
        : {};
      send({
        type: 'decoded',
        sha256,
        ...paddingFields,
        recognizerResult,
        text,
        epoch: event.epoch,
        id: event.id,
        utteranceId: event.utteranceId,
        preview: event.preview,
        timing: event.timing,
        decodeMs: performance.now() - start,
        audio: require('./wav.cjs').audioStats(samples)
      });
    } catch (e) {
      send({ type: 'decode-error', epoch: event.epoch, message: e.message });
    }
  });
} else if (mode === 'asr-manual') {
  require('./manual-recognition.cjs').startManualRecognition(modelRoot, send);
} else {
  const ttsSettings = require('./tts-settings.cjs'),
    defaultTts = ttsSettings.fromEnv();
  const threads = Number(process.env.CONFAB_TTS_THREADS) || 4;
  const { createTTS, generate, sherpa } = require('./speech.cjs');
  let activeVoice = defaultTts.voice,
    tts = createTTS(modelRoot, threads, { voice: activeVoice });
  const ensureVoice = voice => {
    const target = ttsSettings.voiceSpec(voice).id;
    if (target === activeVoice) return tts;
    tts = createTTS(modelRoot, threads, { voice: target });
    activeVoice = target;
    return tts;
  };
  const warmupWord = ttsSettings.voiceSpec(activeVoice).language === 'pt' ? 'Pronto.' : 'Ready.';
  generate(tts, warmupWord, defaultTts);
  send({ type: 'ready', mode, loadMs: performance.now() - began });
  const cancelledJobs = new Set();
  let activeJobId = null,
    queue = Promise.resolve();
  const isCancelled = jobId => jobId !== undefined && jobId !== null && cancelledJobs.has(jobId);
  process.on('message', event => {
    if (event.type === 'cancel') {
      const id = event.jobId ?? activeJobId;
      if (id !== undefined && id !== null) {
        cancelledJobs.add(id);
        while (cancelledJobs.size > 64) cancelledJobs.delete(cancelledJobs.values().next().value);
      }
      return;
    }
    if (event.type !== 'speak') return;
    queue = queue.then(async () => {
      const jobId = event.jobId;
      if (isCancelled(jobId)) {
        cancelledJobs.delete(jobId);
        send({ type: 'cancelled', jobId, epoch: event.epoch, replyId: event.replyId, index: event.index });
        return;
      }
      activeJobId = jobId ?? null;
      try {
        const cpuStart = process.cpuUsage(),
          start = performance.now();
        const text = event.spokenText ?? event.text;
        const cfg = ttsSettings.resolve({
          voice: event.voice ?? activeVoice,
          speed: event.speed ?? defaultTts.speed,
          silenceScale: event.silenceScale ?? defaultTts.silenceScale
        });
        const engine = ensureVoice(cfg.voice);
        let streamed = false;
        const audio =
          text === ''
            ? { samples: new Float32Array(441), sampleRate: engine.sampleRate || 22050 }
            : event.stream
              ? await engine.generateAsync({
                  text,
                  generationConfig: new sherpa.GenerationConfig({
                    sid: cfg.sid,
                    speed: cfg.speed,
                    silenceScale: cfg.silenceScale
                  }),
                  onProgress: chunk => {
                    if (isCancelled(jobId)) return false;
                    streamed = true;
                    send({
                      type: 'audio.chunk',
                      jobId,
                      samples: Float32Array.from(chunk.samples).buffer,
                      sampleRate: engine.sampleRate,
                      epoch: event.epoch,
                      replyId: event.replyId,
                      index: event.index
                    });
                    return true;
                  }
                })
              : generate(engine, text, cfg);
        if (isCancelled(jobId)) {
          cancelledJobs.delete(jobId);
          send({ type: 'cancelled', jobId, epoch: event.epoch, replyId: event.replyId, index: event.index });
          return;
        }
        const payload = {
          type: 'audio',
          jobId,
          sampleRate: audio.sampleRate,
          epoch: event.epoch,
          replyId: event.replyId,
          index: event.index,
          last: event.last,
          synthesisMs: performance.now() - start,
          synthesisCpu: process.cpuUsage(cpuStart),
          freeMemoryBytes: require('node:os').freemem()
        };
        if (streamed) payload.streamed = true;
        else payload.samples = Float32Array.from(audio.samples).buffer;
        send(payload);
      } catch (e) {
        send({ type: 'error', jobId, message: 'Local speech synthesis failed: ' + e.message });
      } finally {
        if (activeJobId === jobId) activeJobId = null;
      }
    });
  });
}
process.on('disconnect', () => process.exit(0));
