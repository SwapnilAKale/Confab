'use strict';
const { EventEmitter } = require('node:events');
const delay = ms => new Promise(r => setTimeout(r, ms));
class LazySpeechEngine extends EventEmitter {
  constructor(factory, { idleMs = 900000, clock = Date.now, busy = () => false } = {}) {
    super();
    Object.assign(this, { factory, idleMs, clock, busy });
    this.state = 'unloaded';
    this.active = 0;
    this.lastUsed = clock();
    this.readyParts = new Set();
    this.loadingParts = new Map();
    this.timer = setInterval(() => this.unloadIfIdle(), Math.min(1000, idleMs));
    this.timer.unref();
  }
  touch() {
    this.lastUsed = this.clock();
  }
  // Why replies are spoken without number/date expansion, or null (see NativeSpeechEngine).
  get normalizerError() {
    return this.engine?.normalizerError ?? null;
  }
  // Which speech processes escaped Windows power throttling (see NativeSpeechEngine.power); null while unloaded.
  get power() {
    return this.engine?.power ? { ...this.engine.power } : null;
  }
  ensureEngine() {
    if (this.engine) return this.engine;
    try {
      this.engine = this.factory();
      return this.engine;
    } catch (error) {
      this.state = 'error';
      this.emit('state', this.state);
      throw error;
    }
  }
  // target: 'all' (default), 'asr', or 'tts'. Engines with supportsPartialWarmup load ASR and TTS independently,
  // so plain dictation never loads Kokoro and direct read-aloud never loads Parakeet.
  async warmup(target = 'all') {
    this.touch();
    if (this.closed) throw Error('Speech engine closed.');
    const engine = this.ensureEngine();
    if (!engine.supportsPartialWarmup) {
      if (this.state === 'loaded') return;
      if (this.loading) return this.loading;
      this.state = 'loading';
      this.emit('state', this.state);
      this.loading = (async () => {
        try {
          await engine.warmup();
          if (this.closed || this.engine !== engine) return;
          this.state = 'loaded';
          this.touch();
          this.emit('state', this.state);
        } catch (e) {
          engine.close();
          if (this.engine === engine) this.engine = null;
          this.state = 'error';
          this.emit('state', this.state);
          throw e;
        } finally {
          this.loading = null;
        }
      })();
      return this.loading;
    }
    if (target === 'all') {
      await Promise.all([this.warmup('asr'), this.warmup('tts')]);
      return;
    }
    if (this.readyParts.has(target)) return;
    if (this.loadingParts.has(target)) return this.loadingParts.get(target);
    if (this.state !== 'loaded') {
      this.state = 'loading';
      this.emit('state', this.state);
    }
    const p = (async () => {
      try {
        await engine.warmup(target);
        if (this.closed || this.engine !== engine) return;
        this.readyParts.add(target);
        this.state = 'loaded';
        this.touch();
        this.emit('state', this.state);
      } catch (e) {
        if (this.engine === engine && this.readyParts.size === 0 && this.loadingParts.size <= 1) {
          engine.close();
          this.engine = null;
          this.state = 'error';
          this.emit('state', this.state);
        }
        throw e;
      } finally {
        this.loadingParts.delete(target);
      }
    })();
    this.loadingParts.set(target, p);
    return p;
  }
  // Best-effort background warmup (e.g. warming TTS while the agent thinks after talk-back dictation).
  prewarm(target = 'tts') {
    if (this.closed) return;
    if (this.engine && !this.engine.supportsPartialWarmup && this.state === 'loaded') return;
    void this.warmup(target).catch(() => {});
  }
  // Open capture immediately; bounded PCM stays in memory while models load.
  async start(id, emit, options = {}) {
    if (this.capture) throw Error('Capture already open.');
    this.touch();
    const c = (this.capture = { id, emit, options, queue: [], bytes: 0, ended: false });
    void this.pump(c).catch(e => {
      if (this.capture === c) {
        this.capture = null;
        emit({ type: 'error', message: e.message });
      }
    });
  }
  async pump(c) {
    try {
      await this.warmup('asr');
    } catch (e) {
      throw Error('Speech models could not load: ' + (e.message || 'unknown error'));
    }
    if (this.closed || this.capture !== c) return;
    const engine = this.engine;
    await engine.start(
      c.id,
      e => {
        if (this.capture !== c) return;
        c.emit(e);
        if (['capture-done', 'error'].includes(e.type)) {
          this.capture = null;
          this.touch();
        }
      },
      c.options
    );
    while (!this.closed && this.capture === c) {
      if (c.queue.length && (c.queue[0].gate || (engine.pendingSamples || 0) < 16000 * 20)) {
        const item = c.queue.shift();
        if (item.gate) engine.playbackGate?.(c.id, item.active, item.options);
        else if (item.flushTurn) engine.flushTurn?.(c.id);
        else {
          c.bytes -= item.length;
          engine.audio(c.id, item);
        }
      } else if (!c.queue.length && c.ended) {
        engine.end(c.id);
        return;
      } else await delay(5);
    }
  }
  audio(id, pcm) {
    const c = this.capture;
    if (!c || c.id !== id) throw Error('Capture closed.');
    c.bytes += pcm.length;
    if (c.bytes > 16000 * 2 * 125) throw Error('Recording exceeded the capture buffer.');
    c.queue.push(pcm);
    this.touch();
  }
  flushTurn(id) {
    const c = this.capture;
    if (!c || c.id !== id || c.options?.camera !== true) return;
    c.queue.push({ flushTurn: true });
    this.touch();
  }
  playbackGate(id, active, options = {}) {
    const c = this.capture;
    if (!c || c.id !== id) return;
    c.queue.push({ gate: true, active: active === true, options });
    this.touch();
  }
  end(id) {
    if (this.capture?.id === id) this.capture.ended = true;
    this.touch();
  }
  cancel(id) {
    if (this.capture?.id !== id) return;
    this.capture = null;
    this.engine?.cancel(id);
    this.touch();
  }
  cancelSpeech() {
    this.engine?.cancelSpeech?.();
  }
  setTts(value) {
    this.engine?.setTts?.(value);
  }
  async synthesize(text, options) {
    this.active++;
    try {
      await this.warmup('tts');
      if (options?.isCancelled?.() || this.closed) return [];
      return await this.engine.synthesize(text, options);
    } finally {
      this.active--;
      this.touch();
    }
  }
  unloadIfIdle() {
    if (
      this.closed ||
      this.loading ||
      this.loadingParts.size ||
      this.capture ||
      this.active ||
      this.busy() ||
      this.state !== 'loaded' ||
      (!this.reloadPending && this.clock() - this.lastUsed < this.idleMs)
    )
      return false;
    this.reloadPending = false;
    this.engine.close();
    this.engine = null;
    this.readyParts.clear();
    this.state = 'unloaded';
    this.emit('state', this.state);
    return true;
  }
  // Forces the next dictation/synthesis to create a fresh engine with updated settings (e.g. custom vocabulary).
  reload() {
    if (this.closed || this.state === 'unloaded') return false;
    if (this.loading || this.loadingParts.size || this.capture || this.active || this.busy()) {
      this.reloadPending = true;
      return false;
    }
    this.reloadPending = false;
    this.engine.close();
    this.engine = null;
    this.readyParts.clear();
    this.state = 'unloaded';
    this.emit('state', this.state);
    return true;
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
    if (this.capture) this.cancel(this.capture.id);
    this.engine?.close();
    this.engine = null;
    this.readyParts.clear();
    this.loadingParts.clear();
    this.state = 'unloaded';
  }
}
module.exports = { LazySpeechEngine };
