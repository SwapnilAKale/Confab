'use strict';
// Worker thread owning the native PiP camera preview window (no network access, never stalls main thread).
require('../no-network.cjs');
const { parentPort } = require('node:worker_threads');
const { CameraPreviewWindow } = require('./camera-preview-native.cjs');

let win;
let timer;
try {
  win = new CameraPreviewWindow();
  timer = setInterval(() => win.pump(), 16);
  parentPort.postMessage({ type: 'ready' });
} catch (error) {
  parentPort.postMessage({ type: 'error', message: error.message || 'Camera preview failed to start.' });
  process.exitCode = 1;
}

parentPort.on('message', m => {
  if (!win) return;
  try {
    if (m.type === 'frame') {
      win.showFrame(m);
    } else if (m.type === 'hide') {
      win.hide();
    } else if (m.type === 'reset') {
      win.resetBounds();
    } else if (m.type === 'close') {
      clearInterval(timer);
      win.close();
      win = null;
      process.exit(0);
    }
  } catch (error) {
    parentPort.postMessage({ type: 'error', message: error.message || 'Camera preview failed.' });
  }
});
