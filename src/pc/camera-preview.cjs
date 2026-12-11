'use strict';
// Main-thread controller for the native PiP camera preview worker.
// Spawns lazily on first frame only when cameraMode and cameraPreview are both enabled.
const { Worker } = require('node:worker_threads');

class CameraPreview {
  constructor({ workerPath = require.resolve('./camera-preview-worker.cjs') } = {}) {
    this.workerPath = workerPath;
    this.worker = null;
    this.closed = false;
    this.failed = false;
  }
  _ensure() {
    if (this.closed || this.failed) return null;
    if (this.worker) return this.worker;
    const w = new Worker(this.workerPath);
    w.on('message', m => {
      if (m.type === 'error') this.failed = true;
    });
    w.on('error', () => {
      this.failed = true;
      if (this.worker === w) this.worker = null;
    });
    w.on('exit', () => {
      if (this.worker === w) this.worker = null;
    });
    w.unref();
    this.worker = w;
    return w;
  }
  showFrame(frame) {
    const w = this._ensure();
    if (!w) return;
    const transfer = [];
    if (frame.bgra?.buffer) transfer.push(frame.bgra.buffer);
    if (frame.landmarks?.buffer) transfer.push(frame.landmarks.buffer);
    try {
      w.postMessage({ type: 'frame', ...frame }, transfer);
    } catch {}
  }
  hide() {
    if (!this.worker || this.closed) return;
    try {
      this.worker.postMessage({ type: 'hide' });
    } catch {}
  }
  reset() {
    if (!this.worker || this.closed) return;
    try {
      this.worker.postMessage({ type: 'reset' });
    } catch {}
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    const w = this.worker;
    this.worker = null;
    if (!w) return;
    try {
      w.postMessage({ type: 'close' });
    } catch {}
    await Promise.race([new Promise(r => w.once('exit', r)), new Promise(r => setTimeout(r, 800))]);
    try {
      await w.terminate();
    } catch {}
  }
}

module.exports = { CameraPreview };
