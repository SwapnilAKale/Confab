'use strict';
// Dedicated camera worker: no network access, power throttling off, webcam opened strictly during active sessions.
// Pixels stay in RAM inside this worker and are never written to disk, logged, or sent over IPC.
require('../no-network.cjs');
const { optOutOfPowerThrottling } = require('../power.cjs');
const { parentPort, workerData } = require('node:worker_threads');
const { performance } = require('node:perf_hooks');
const mfCam = require('./mf-camera.cjs');
const { FaceTracker } = require('./face-tracker.cjs');

const powerThrottlingOff = optOutOfPowerThrottling();
const DEFAULT_FPS = 10;
const PREVIEW_W = 320;
const PREVIEW_H = 240;

let tracker = null;
let cam = null;
let running = false;
let previewEnabled = false;
let sessionId = 0;
let targetFps = workerData?.fps || DEFAULT_FPS;
let timer = null;

// Downscales and horizontally mirrors BGRA(srcW, srcH) into a compact PREVIEW_W x PREVIEW_H BGRA buffer for the PiP overlay.
function makeMirroredPreview(bgra, srcW, srcH) {
  const out = new Uint8Array(PREVIEW_W * PREVIEW_H * 4);
  for (let y = 0; y < PREVIEW_H; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / PREVIEW_H));
    const sRow = sy * srcW * 4;
    const dRow = y * PREVIEW_W * 4;
    for (let x = 0; x < PREVIEW_W; x++) {
      const sx = srcW - 1 - Math.min(srcW - 1, Math.floor((x * srcW) / PREVIEW_W));
      const si = sRow + sx * 4;
      const di = dRow + x * 4;
      out[di] = bgra[si];
      out[di + 1] = bgra[si + 1];
      out[di + 2] = bgra[si + 2];
      out[di + 3] = 255;
    }
  }
  return out;
}

function stopCam() {
  running = false;
  clearTimeout(timer);
  timer = null;
  if (cam) {
    try {
      cam.close();
    } catch {}
    cam = null;
  }
}

function tick(activeSession) {
  if (!running || !cam || activeSession !== sessionId) return;
  const intervalMs = 1000 / targetFps;
  const t0 = performance.now();
  try {
    const f = cam.read();
    if (!running || activeSession !== sessionId) return;
    if (f) {
      const res = tracker.process(f.bgra, cam.w, cam.h, { includeLandmarks: previewEnabled });
      if (!running || activeSession !== sessionId) return;
      if (previewEnabled) {
        const previewBgra = makeMirroredPreview(f.bgra, cam.w, cam.h);
        const transfer = [previewBgra.buffer];
        if (res.landmarks?.buffer) transfer.push(res.landmarks.buffer);
        parentPort.postMessage(
          {
            type: 'frame',
            sessionId: activeSession,
            srcW: cam.w,
            srcH: cam.h,
            previewBgra,
            meanLuma: f.meanLuma,
            meanChroma: f.meanChroma,
            maxVal: f.maxVal,
            ...res
          },
          transfer
        );
      } else {
        parentPort.postMessage({
          type: 'frame',
          sessionId: activeSession,
          meanLuma: f.meanLuma,
          meanChroma: f.meanChroma,
          maxVal: f.maxVal,
          ...res
        });
      }
    }
  } catch (error) {
    stopCam();
    parentPort.postMessage({
      type: 'camera-error',
      sessionId: activeSession,
      code: error.code || 'camera_error',
      message: error.message || 'Camera capture failed.'
    });
    return;
  }
  const wait = Math.max(0, intervalMs - (performance.now() - t0));
  timer = setTimeout(() => tick(activeSession), wait);
}

try {
  mfCam.startup();
  tracker = new FaceTracker(workerData.modelsDir, { threads: 1 });
  parentPort.postMessage({ type: 'ready', powerThrottlingOff });
} catch (error) {
  parentPort.postMessage({
    type: 'fatal',
    code: error.code || 'camera_init_failed',
    message: error.message || 'Camera worker failed to initialize.'
  });
  process.exitCode = 1;
}

parentPort.on('message', msg => {
  try {
    if (msg.op === 'start') {
      stopCam();
      sessionId = msg.sessionId || sessionId + 1;
      targetFps = msg.fps || targetFps;
      previewEnabled = msg.preview === true;
      tracker.reset();
      cam = mfCam.openCamera({ targetW: 640, targetH: 480 });
      running = true;
      const active = sessionId;
      parentPort.postMessage({
        id: msg.id,
        ok: true,
        value: { name: cam.name, w: cam.w, h: cam.h, openMs: cam.openMs }
      });
      tick(active);
    } else if (msg.op === 'setPreview') {
      previewEnabled = msg.preview === true;
      if (msg.id !== undefined) parentPort.postMessage({ id: msg.id, ok: true });
    } else if (msg.op === 'stop') {
      stopCam();
      parentPort.postMessage({ id: msg.id, ok: true });
    } else if (msg.op === 'close') {
      stopCam();
      try {
        tracker?.close();
      } catch {}
      tracker = null;
      mfCam.shutdown();
      parentPort.postMessage({ id: msg.id, ok: true });
    }
  } catch (error) {
    stopCam();
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      code: error.code || 'camera_error',
      message: error.message || 'Camera operation failed.'
    });
  }
});
