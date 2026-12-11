const { fork } = require('node:child_process'),
  path = require('node:path');
// One process per recording: each starts with a clean speech detector (src/silero-segmenter.cjs), and a fault
// in it cannot reach the decoder. The transcription decoder and TTS stay warm in their existing workers.
class VadClient {
  constructor(
    modelRoot,
    {
      events,
      consumed,
      error,
      ready = () => {},
      turnSettle = require('./turn-settings.cjs').DEFAULT_SETTLE,
      voice = false,
      camera = false,
      contextOverlap = false
    }
  ) {
    Object.assign(this, { modelRoot, events, consumed, error, ready, turnSettle, voice, camera, contextOverlap });
    this.generation = 0;
    this.child = null;
  }
  reset() {
    this.close();
    const generation = this.generation;
    const child = (this.child = fork(path.join(__dirname, 'speech-worker.cjs'), ['vad', this.modelRoot], {
      windowsHide: true,
      env: {
        ...process.env,
        VOICE_TURN_SETTLE: String(this.turnSettle),
        VOICE_TURN_VOICE: this.voice ? '1' : '0',
        VOICE_TURN_CAMERA: this.camera ? '1' : '0',
        VOICE_CONTEXT_OVERLAP: this.contextOverlap ? '1' : '0'
      },
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    }));
    child.stderr.on('data', data => process.stderr.write(data));
    const current = () => this.child === child && this.generation === generation;
    child.on('message', event => {
      if (!current()) return;
      if (event.type === 'vad-events') {
        this.events(event.events, event.flushed);
        if (event.consumed) this.consumed(event.sampleCount || 0);
      } else if (event.type === 'error') this.error(Error(event.message));
      else if (event.type === 'ready') this.ready(event);
    });
    child.on('error', e => {
      if (current()) this.error(e);
    });
    child.on('exit', code => {
      if (current()) this.error(Error('Speech detector exited (' + code + ').'));
    });
  }
  post(event) {
    const child = this.child;
    if (!child) throw Error('Speech detector is not running');
    child.send(event, error => {
      if (error && this.child === child) this.error(error);
    });
  }
  push(samples) {
    this.post({
      type: 'audio',
      samples: samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength)
    });
  }
  flushTurn() {
    if (!this.camera) return;
    this.post({ type: 'turn-flush' });
  }
  setGate(active, { bargeIn = false, prerollSeconds } = {}) {
    this.post({
      type: 'gate',
      active: active === true,
      bargeIn: bargeIn === true,
      ...(Number.isFinite(prerollSeconds) ? { prerollSeconds } : {})
    });
  }
  flush() {
    this.post({ type: 'flush' });
  }
  close() {
    this.generation++;
    const child = this.child;
    this.child = null;
    child?.kill();
  }
}
module.exports = { VadClient };
