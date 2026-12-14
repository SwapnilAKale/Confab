'use strict';
// Lazy camera worker pool and per-session adapter for PcController (controller-camera.cjs).
// Never loads or spawns anything until cameraMode is on AND a dictation session starts.
// The webcam itself is opened strictly from start() until stop(), never in the background.
const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { CameraGate } = require('./camera-gate.cjs');

const MODEL_FILES = ['blaze_face_short_range.onnx', 'face_landmarks.onnx'];
const DEFAULT_IDLE_MS = 900000;
const PREVIEW_IDLE_RESET_MS = 15 * 60 * 1000;
const DEFAULT_STOP_TIMEOUT_MS = 1500;
const DEFAULT_FPS = 10;

function resolveModelsDir(root, modelRoot) {
  const base = modelRoot ? path.resolve(root, modelRoot) : path.join(root, 'assets', 'models');
  return path.join(base, 'mediapipe-face');
}

function checkModelFiles(modelsDir) {
  const missing = MODEL_FILES.filter(f => !fs.existsSync(path.join(modelsDir, f)));
  if (missing.length) {
    throw Object.assign(
      Error('Face model files are missing (' + missing.join(', ') + '). Run setup to download camera models.'),
      { code: 'camera_models_missing' }
    );
  }
}

function createCameraPool(
  root,
  {
    modelRoot = null,
    idleMs = DEFAULT_IDLE_MS,
    previewIdleMs = PREVIEW_IDLE_RESET_MS,
    stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    fps = DEFAULT_FPS,
    getPreview = () => false,
    createPreview = null,
    onPower = () => {},
    workerPath = require.resolve('./camera-worker.cjs')
  } = {}
) {
  const modelsDir = resolveModelsDir(root, modelRoot);
  let worker = null;
  let preview = null;
  let readyPromise = null;
  let pending = new Map();
  let nextId = 0;
  let nextSessionId = 0;
  let activeSession = null;
  let idleTimer = null;
  let previewIdleTimer = null;
  let closed = false;

  function clearIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function clearPreviewIdle() {
    clearTimeout(previewIdleTimer);
    previewIdleTimer = null;
  }

  function schedulePreviewIdle() {
    clearPreviewIdle();
    if (closed || !preview || activeSession) return;
    previewIdleTimer = setTimeout(() => {
      previewIdleTimer = null;
      if (!activeSession) void closePreview();
    }, previewIdleMs);
    previewIdleTimer.unref?.();
  }

  function updateRef() {
    if (!worker) return;
    if (activeSession || pending.size > 0) worker.ref();
    else worker.unref();
  }

  function scheduleIdle() {
    clearIdle();
    updateRef();
    if (closed || !worker || activeSession) return;
    idleTimer = setTimeout(() => {
      if (!activeSession) void terminateWorker();
    }, idleMs);
    idleTimer.unref?.();
  }

  function failPending(error) {
    for (const p of pending.values()) p.reject(error);
    pending.clear();
  }

  function ensurePreview() {
    if (closed || !getPreview()) return null;
    if (!preview) preview = createPreview ? createPreview() : new (require('./camera-preview.cjs').CameraPreview)();
    return preview;
  }

  function hidePreview() {
    try {
      preview?.hide();
    } catch {}
  }

  async function closePreview() {
    clearPreviewIdle();
    const p = preview;
    preview = null;
    if (p) await Promise.resolve(p.close?.()).catch(() => {});
  }

  async function terminateWorker({ force = false } = {}) {
    clearIdle();
    hidePreview();
    const w = worker;
    worker = null;
    readyPromise = null;
    if (!w) return;
    failPending(Error('Camera worker closed.'));
    if (!force) {
      try {
        await Promise.race([
          new Promise(resolve => {
            const id = ++nextId;
            pending.set(id, { resolve, reject: resolve });
            w.postMessage({ id, op: 'close' });
          }),
          new Promise(r => setTimeout(r, 1000))
        ]);
      } catch {}
    }
    pending.clear();
    try {
      await w.terminate();
    } catch {}
  }

  function ensureWorker() {
    if (closed) throw Error('Camera pool is closed.');
    checkModelFiles(modelsDir);
    if (worker && readyPromise) return readyPromise;
    const w = new Worker(workerPath, { workerData: { modelsDir, fps } });
    worker = w;
    readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      w.on('message', m => {
        if (m.type === 'ready') {
          settled = true;
          try {
            onPower(m.powerThrottlingOff === true);
          } catch {}
          resolve(w);
          return;
        }
        if (m.type === 'fatal') {
          const err = Object.assign(Error(m.message || 'Camera worker failed to start.'), { code: m.code });
          if (!settled) {
            settled = true;
            reject(err);
          }
          failPending(err);
          if (worker === w) {
            worker = null;
            readyPromise = null;
          }
          return;
        }
        if (m.type === 'frame') {
          if (activeSession && m.sessionId === activeSession.sessionId) activeSession.onFrame(m);
          return;
        }
        if (m.type === 'camera-error') {
          if (activeSession && m.sessionId === activeSession.sessionId) {
            activeSession.onError(Object.assign(Error(m.message || 'Camera error.'), { code: m.code }));
          }
          return;
        }
        if (m.id !== undefined) {
          const p = pending.get(m.id);
          if (!p) return;
          pending.delete(m.id);
          updateRef();
          m.ok ? p.resolve(m.value) : p.reject(Object.assign(Error(m.message), { code: m.code }));
        }
      });
      w.on('error', err => {
        if (!settled) {
          settled = true;
          reject(err);
        }
        failPending(err);
        activeSession?.onError(err);
        if (worker === w) {
          worker = null;
          readyPromise = null;
        }
      });
      w.on('exit', () => {
        if (!settled) {
          settled = true;
          reject(Error('Camera worker exited unexpectedly.'));
        }
        if (worker === w) {
          worker = null;
          readyPromise = null;
        }
      });
    });
    updateRef();
    return readyPromise;
  }

  async function callWorker(op, payload = {}) {
    const w = await ensureWorker();
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      updateRef();
      w.postMessage({ id, op, ...payload });
    });
  }

  function createSession() {
    const sid = ++nextSessionId;
    let gate = null;
    let stopped = false;
    let errCb = () => {};
    let now = () => 0;

    return {
      async start({
        talkback = false,
        voice = false,
        audioTime = () => 0,
        onState = () => {},
        onFrame = () => {},
        getDiagnostics = () => null,
        onError = () => {}
      } = {}) {
        clearIdle();
        clearPreviewIdle();
        errCb = onError;
        now = audioTime;
        gate = new CameraGate({ onState });
        const sessionObj = {
          sessionId: sid,
          onFrame(frame) {
            if (stopped) return;
            const { previewBgra, landmarks, srcW, srcH, ...metrics } = frame;
            const rawT = audioTime();
            const t = Math.max(0, rawT - (metrics.inferMs || 0) / 1000);
            const entry = gate.push({ ...metrics, t });
            try {
              onFrame({
                state: gate.state,
                firstUsableT: gate.firstUsableT,
                notFacingSinceT: gate.notFacingSinceT,
                hadFacing: gate.hadFacing,
                facing: entry.facing,
                present: entry.present,
                t: entry.t
              });
            } catch {}
            if (previewBgra && getPreview()) {
              const diag = getDiagnostics?.() || null;
              ensurePreview()?.showFrame({
                bgra: previewBgra,
                landmarks,
                srcW,
                srcH,
                present: entry.present,
                state: gate.state,
                talkback: talkback === true,
                voice: voice === true,
                relYaw: entry.relYaw,
                relPitch: entry.relPitch,
                facing: entry.facing,
                lipsMoving: entry.lipsMoving === true,
                muted: diag?.muted === true,
                lastDrop: diag?.lastDrop || null,
                lastTrim: diag?.lastTrim || null
              });
            }
          },
          onError(error) {
            gate.markFailed(error);
            hidePreview();
            if (activeSession === sessionObj) activeSession = null;
            scheduleIdle();
            schedulePreviewIdle();
            errCb(error);
          }
        };
        activeSession = sessionObj;
        try {
          await callWorker('start', { sessionId: sid, fps, preview: Boolean(getPreview()) });
          if (stopped && activeSession === sessionObj) {
            activeSession = null;
            hidePreview();
            await callWorker('stop').catch(() => {});
            scheduleIdle();
            schedulePreviewIdle();
          }
        } catch (error) {
          if (activeSession === sessionObj) activeSession = null;
          gate.markFailed(error);
          hidePreview();
          scheduleIdle();
          schedulePreviewIdle();
          throw error;
        }
      },
      acceptTurn(timing) {
        if (!gate) return { accept: false, reason: 'not_started' };
        return gate.acceptTurn(timing);
      },
      // Voice mode: whether the user is speaking to the screen now (CameraGate.speakingNow), for interrupting a reply.
      speakingNow() {
        if (!gate) return { speaking: false, reason: 'not_started' };
        return gate.speakingNow(now());
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        gate?.markStopped();
        hidePreview();
        if (activeSession?.sessionId === sid) {
          activeSession = null;
          if (worker) {
            let timer;
            const ok = await Promise.race([
              callWorker('stop').then(
                () => true,
                () => false
              ),
              new Promise(r => {
                timer = setTimeout(() => r(false), stopTimeoutMs);
                timer.unref?.();
              })
            ]);
            clearTimeout(timer);
            if (!ok) await terminateWorker({ force: true });
          }
          scheduleIdle();
          schedulePreviewIdle();
        }
      },
      close() {
        stopped = true;
        gate?.markStopped();
        hidePreview();
        if (activeSession?.sessionId === sid) {
          activeSession = null;
          if (worker) void callWorker('stop').catch(() => {});
          scheduleIdle();
          schedulePreviewIdle();
        }
      }
    };
  }

  return {
    createSession,
    setPreview(enabled) {
      if (worker) {
        try {
          worker.postMessage({ op: 'setPreview', preview: enabled === true });
        } catch {}
      }
      if (!enabled) void closePreview();
    },
    resetPreview() {
      if (!activeSession) {
        void closePreview();
      } else {
        try {
          preview?.reset?.();
        } catch {}
      }
    },
    touchActivity() {
      if (activeSession) clearPreviewIdle();
      else schedulePreviewIdle();
    },
    async close() {
      closed = true;
      clearPreviewIdle();
      await Promise.all([terminateWorker(), closePreview()]);
    },
    get active() {
      return !!activeSession;
    }
  };
}

module.exports = { createCameraPool, resolveModelsDir, checkModelFiles, MODEL_FILES, PREVIEW_IDLE_RESET_MS };
