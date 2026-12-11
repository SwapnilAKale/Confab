'use strict';
// MediaPipe BlazeFace + FaceMesh v2 (478 3D landmarks) tracker via koffi + bundled onnxruntime.dll.
// BlazeFace runs only on initial acquisition and when tracking is lost; tracked frames reuse the previous landmarks' ROI.
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { OrtRuntime } = require('./ort-koffi.cjs');

const sigmoid = x => 1 / (1 + Math.exp(-Math.max(-40, Math.min(40, x))));

function makeBlazeAnchors() {
  const anchors = [];
  for (const [grid, count] of [
    [16, 2],
    [8, 6]
  ]) {
    for (let y = 0; y < grid; y++) {
      for (let x = 0; x < grid; x++) {
        const cx = (x + 0.5) / grid;
        const cy = (y + 0.5) / grid;
        for (let c = 0; c < count; c++) anchors.push([cx, cy]);
      }
    }
  }
  return anchors;
}
const ANCHORS = makeBlazeAnchors();

function cropBgraToRgbFloat(bgra, w, h, x0, y0, size, outSize, normMode = '01', buf = null) {
  const out = buf || new Float32Array(outSize * outSize * 3);
  const scale = normMode === '-11' ? 2 / 255 : 1 / 255;
  const bias = normMode === '-11' ? -1 : 0;
  const step = size / outSize;
  for (let oy = 0; oy < outSize; oy++) {
    const sy = y0 + (oy + 0.5) * step - 0.5;
    const oobY = sy < -0.5 || sy > h - 0.5;
    const iy = Math.floor(sy);
    const fy = sy - iy;
    const y1 = iy < 0 ? 0 : iy >= h ? h - 1 : iy;
    const y2 = iy + 1 < 0 ? 0 : iy + 1 >= h ? h - 1 : iy + 1;
    const row1 = y1 * w;
    const row2 = y2 * w;
    const outRow = oy * outSize * 3;
    for (let ox = 0; ox < outSize; ox++) {
      const idx = outRow + ox * 3;
      const sx = x0 + (ox + 0.5) * step - 0.5;
      if (oobY || sx < -0.5 || sx > w - 0.5) {
        out[idx] = bias;
        out[idx + 1] = bias;
        out[idx + 2] = bias;
        continue;
      }
      const ix = Math.floor(sx);
      const fx = sx - ix;
      const x1 = ix < 0 ? 0 : ix >= w ? w - 1 : ix;
      const x2 = ix + 1 < 0 ? 0 : ix + 1 >= w ? w - 1 : ix + 1;
      const i11 = (row1 + x1) * 4;
      const i12 = (row1 + x2) * 4;
      const i21 = (row2 + x1) * 4;
      const i22 = (row2 + x2) * 4;
      const w11 = (1 - fx) * (1 - fy);
      const w12 = fx * (1 - fy);
      const w21 = (1 - fx) * fy;
      const w22 = fx * fy;
      out[idx] = (bgra[i11 + 2] * w11 + bgra[i12 + 2] * w12 + bgra[i21 + 2] * w21 + bgra[i22 + 2] * w22) * scale + bias;
      out[idx + 1] =
        (bgra[i11 + 1] * w11 + bgra[i12 + 1] * w12 + bgra[i21 + 1] * w21 + bgra[i22 + 1] * w22) * scale + bias;
      out[idx + 2] = (bgra[i11] * w11 + bgra[i12] * w12 + bgra[i21] * w21 + bgra[i22] * w22) * scale + bias;
    }
  }
  return out;
}

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const norm3 = v => {
  const m = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / m, v[1] / m, v[2] / m];
};
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const LIP_CHECK_INDICES = [0, 17, 13, 14, 61, 291];

function extractFeatures(lm, roi, frameW = null, frameH = null) {
  const s = roi.size / 256;
  const pt = idx => [roi.x + lm[idx * 3] * s, roi.y + lm[idx * 3 + 1] * s, lm[idx * 3 + 2] * s];

  // Rigid upper-face landmarks (immune to jaw motion while speaking).
  const rEye = pt(33);
  const lEye = pt(263);
  const rCheek = pt(127);
  const lCheek = pt(356);
  const forehead = pt(10);
  const subnasale = pt(2);

  const right = norm3([
    (lEye[0] - rEye[0]) * 0.6 + (lCheek[0] - rCheek[0]) * 0.4,
    (lEye[1] - rEye[1]) * 0.6 + (lCheek[1] - rCheek[1]) * 0.4,
    (lEye[2] - rEye[2]) * 0.6 + (lCheek[2] - rCheek[2]) * 0.4
  ]);
  const downRaw = sub3(subnasale, forehead);
  const proj = dot3(downRaw, right);
  const down = norm3([downRaw[0] - proj * right[0], downRaw[1] - proj * right[1], downRaw[2] - proj * right[2]]);
  const fwd = norm3(cross3(down, right));
  const yawDeg = (Math.atan2(fwd[0], -fwd[2]) * 180) / Math.PI;
  const pitchDeg = (-Math.asin(Math.max(-1, Math.min(1, fwd[1]))) * 180) / Math.PI;
  const rollDeg = (Math.atan2(right[1], right[0]) * 180) / Math.PI;

  const interEye3D = dist3(lEye, rEye) || 1;
  const lipCenter = dist2(pt(13), pt(14));
  const lipRight = dist2(pt(82), pt(87));
  const lipLeft = dist2(pt(312), pt(317));
  const innerLipPx = (lipCenter + lipRight + lipLeft) / 3;
  const outerLipPx = dist2(pt(0), pt(17));
  const mouthWPx = dist2(pt(61), pt(291)) || 1;

  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < 468; i++) {
    const x = roi.x + lm[i * 3] * s;
    const y = roi.y + lm[i * 3 + 1] * s;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const side = Math.max(maxX - minX, maxY - minY) * 1.45;
  const nextRoi = {
    x: (minX + maxX) / 2 - side / 2,
    y: (minY + maxY) / 2 - side / 2,
    size: side
  };

  const lipGap = innerLipPx / interEye3D;
  const outerLip = outerLipPx / interEye3D;
  const mouthW = mouthWPx / interEye3D;
  let lipsInBounds = true;
  if (Number.isFinite(frameW) && Number.isFinite(frameH)) {
    const pad = 4;
    for (const idx of LIP_CHECK_INDICES) {
      const p = pt(idx);
      if (p[0] < pad || p[0] > frameW - pad || p[1] < pad || p[1] > frameH - pad) {
        lipsInBounds = false;
        break;
      }
    }
  }
  const lipsMeasurable =
    lipsInBounds &&
    Number.isFinite(lipGap) &&
    Number.isFinite(outerLip) &&
    Number.isFinite(mouthW) &&
    mouthW >= 0.3 &&
    mouthW <= 1.6 &&
    outerLip >= 0.04;

  return {
    yawDeg: +yawDeg.toFixed(1),
    pitchDeg: +pitchDeg.toFixed(1),
    rollDeg: +rollDeg.toFixed(1),
    lipGap: +lipGap.toFixed(4),
    outerLip: +outerLip.toFixed(4),
    mouthW: +mouthW.toFixed(4),
    lipsMeasurable,
    nextRoi
  };
}

class FaceTracker {
  constructor(modelsDir, { threads = 1, presenceThreshold = 0.5 } = {}) {
    this.presenceThreshold = presenceThreshold;
    this.rt = new OrtRuntime('confab-face');
    this.blaze = this.rt.loadModel(path.join(modelsDir, 'blaze_face_short_range.onnx'), { intraThreads: threads });
    this.mesh = this.rt.loadModel(path.join(modelsDir, 'face_landmarks.onnx'), { intraThreads: threads });
    this._blazeBuf = new Float32Array(128 * 128 * 3);
    this._meshBuf = new Float32Array(256 * 256 * 3);
    this.roi = null;
  }
  reset() {
    this.roi = null;
  }
  _detectBlaze(bgra, w, h) {
    const sq = Math.max(w, h);
    const ox = (w - sq) / 2;
    const oy = (h - sq) / 2;
    cropBgraToRgbFloat(bgra, w, h, ox, oy, sq, 128, '-11', this._blazeBuf);
    const out = this.blaze.run([{ shape: [1, 128, 128, 3], data: this._blazeBuf }]);
    const cls = out.classificators.data;
    const reg = out.regressors.data;
    let bestI = -1,
      bestScore = -Infinity;
    for (let i = 0; i < 896; i++) {
      const s = sigmoid(cls[i]);
      if (s > bestScore) {
        bestScore = s;
        bestI = i;
      }
    }
    if (bestI < 0 || bestScore < 0.5) return { score: bestScore, roi: null };
    const [ax, ay] = ANCHORS[bestI];
    const b = bestI * 16;
    const cx = ox + (ax + reg[b] / 128) * sq;
    const cy = oy + (ay + reg[b + 1] / 128) * sq;
    const bw = (reg[b + 2] / 128) * sq;
    const bh = (reg[b + 3] / 128) * sq;
    const side = Math.max(bw, bh) * 1.5;
    return { score: bestScore, roi: { x: cx - side / 2, y: cy - side / 2, size: side } };
  }
  _runMesh(bgra, w, h, roi) {
    cropBgraToRgbFloat(bgra, w, h, roi.x, roi.y, roi.size, 256, '01', this._meshBuf);
    const out = this.mesh.run([{ shape: [1, 256, 256, 3], data: this._meshBuf }]);
    return { presence: sigmoid(out.Identity_1.data[0]), lm: out.Identity.data };
  }
  process(bgra, w, h, { includeLandmarks = false } = {}) {
    const t0 = performance.now();
    let usedBlaze = false;
    if (!this.roi) {
      usedBlaze = true;
      const det = this._detectBlaze(bgra, w, h);
      if (!det.roi) return { present: false, presence: 0, inferMs: +(performance.now() - t0).toFixed(2) };
      this.roi = det.roi;
    }
    let res = this._runMesh(bgra, w, h, this.roi);
    if (res.presence < this.presenceThreshold) {
      this.roi = null;
      if (!usedBlaze) {
        const det = this._detectBlaze(bgra, w, h);
        if (det.roi) {
          this.roi = det.roi;
          res = this._runMesh(bgra, w, h, this.roi);
        }
      }
      if (res.presence < this.presenceThreshold) {
        this.roi = null;
        return {
          present: false,
          presence: +res.presence.toFixed(4),
          inferMs: +(performance.now() - t0).toFixed(2)
        };
      }
    }
    const { nextRoi, ...feat } = extractFeatures(res.lm, this.roi, w, h);
    let landmarks;
    if (includeLandmarks) {
      const s = this.roi.size / 256;
      landmarks = new Float32Array(478 * 2);
      for (let i = 0; i < 478; i++) {
        landmarks[i * 2] = this.roi.x + res.lm[i * 3] * s;
        landmarks[i * 2 + 1] = this.roi.y + res.lm[i * 3 + 1] * s;
      }
    }
    this.roi = nextRoi.size >= 40 && nextRoi.size <= Math.max(w, h) * 2 ? nextRoi : null;
    return {
      present: true,
      presence: +res.presence.toFixed(4),
      ...feat,
      ...(landmarks ? { landmarks } : {}),
      inferMs: +(performance.now() - t0).toFixed(2)
    };
  }
  close() {
    this.mesh?.close();
    this.blaze?.close();
    this.rt?.close();
  }
}

module.exports = { FaceTracker, cropBgraToRgbFloat, extractFeatures };
