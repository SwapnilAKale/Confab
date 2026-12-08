'use strict';
// Native always-on-top Picture-in-Picture camera preview window (koffi + user32/gdi32, no new binaries).
// Non-activating (WS_EX_NOACTIVATE) and click-through (WS_EX_TRANSPARENT) like windows-badge-native.cjs so it NEVER
// steals focus from the dictation target box. Pixels stay strictly in RAM and are never written to disk.
const k = require('koffi');

const PREVIEW_W = 320;
const PREVIEW_H = 240;
const MARGIN = 18;
// LAYERED | TRANSPARENT | TOPMOST | NOACTIVATE | TOOLWINDOW (click-through and never steals focus).
const EX_STYLE = 0x80000 | 0x20 | 0x8 | 0x8000000 | 0x80;
const WS_POPUP = 0x80000000;
const HWND_TOPMOST = -1;
const SWP_NOSIZE = 1;
const SWP_NOACTIVATE = 0x10;
const SWP_SHOWWINDOW = 0x40;
const SW_HIDE = 0;
const SW_SHOWNOACTIVATE = 4;
const SPI_GETWORKAREA = 48;

// MediaPipe Face Mesh standard contours (indices into the 478-point mesh).
const FACE_OVAL = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136,
  172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109, 10
];
const RIGHT_EYEBROW = [
  [70, 63, 105, 66, 107],
  [46, 53, 52, 65, 55]
];
const LEFT_EYEBROW = [
  [336, 296, 334, 293, 300],
  [285, 295, 282, 283, 276]
];
const RIGHT_EYE = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246, 33];
const LEFT_EYE = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466, 263];
const RIGHT_IRIS = [469, 470, 471, 472, 469];
const LEFT_IRIS = [474, 475, 476, 477, 474];
const NOSE_BRIDGE = [168, 6, 197, 195, 5, 4, 1, 2];
const NOSE_BASE = [98, 97, 2, 326, 327];
const LIP_OUTER = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146, 61];
const LIP_INNER = [78, 191, 80, 81, 82, 13, 312, 311, 310, 415, 308, 324, 318, 402, 317, 14, 87, 178, 88, 95, 78];

const CONTOUR_POLYLINES = [
  FACE_OVAL,
  ...RIGHT_EYEBROW,
  ...LEFT_EYEBROW,
  RIGHT_EYE,
  LEFT_EYE,
  RIGHT_IRIS,
  LEFT_IRIS,
  NOSE_BRIDGE,
  NOSE_BASE
];
const LIP_POLYLINES = [LIP_OUTER, LIP_INNER];
const CONTOUR_DOTS = [
  10, 338, 284, 356, 361, 365, 152, 149, 136, 132, 127, 54, 70, 105, 107, 336, 334, 300, 33, 159, 133, 145, 263, 386,
  362, 374, 468, 473, 168, 6, 1, 2, 98, 327
];
const LIP_DOTS = [61, 40, 0, 270, 291, 321, 17, 91, 78, 82, 13, 312, 308, 317, 14, 87];

// GDI COLORREF is 0x00BBGGRR.
const rgb = (r, gr, b) => (b << 16) | (gr << 8) | r;

const VERDICTS = {
  starting: { text: 'Starting camera…', dot: rgb(160, 160, 170) },
  ready: { text: 'Face found', dot: rgb(56, 214, 114) },
  'no-face': { text: 'No face', dot: rgb(160, 160, 170) },
  'looking-away': { text: 'Looking away', dot: rgb(240, 165, 45) },
  blocked: { text: 'Camera blocked', dot: rgb(240, 165, 45) }
};

function verdictLabel(state) {
  return VERDICTS[state] || VERDICTS.starting;
}

// Stage 5 hook: returns lip contour colour when lips count as moving.
function lipStyle(frame) {
  if (frame?.lipsMoving) return { lineColor: rgb(56, 214, 114), dotColor: rgb(110, 245, 155), width: 2 };
  return { lineColor: rgb(255, 255, 255), dotColor: rgb(255, 255, 255), width: 1 };
}

// Top-right HUD mode indicator: highlights MUTED clearly whenever away-gating is zeroing audio.
function modeBadge(frame) {
  if (frame?.muted) return { text: '■ MUTED', color: rgb(255, 115, 95) };
  return frame?.talkback
    ? { text: '◆ Talk-back', color: rgb(195, 160, 255) }
    : { text: '● Dictating', color: rgb(255, 145, 145) };
}

// Formats last drop & last trim diagnostics (numbers & reason only; never text, audio, or frames) for the PiP HUD.
function formatDiagLine(lastDrop, lastTrim, now = Date.now()) {
  const parts = [];
  if (lastTrim && Number.isFinite(lastTrim.trimmedWords)) {
    const fresh = Number.isFinite(lastTrim.at) && now - lastTrim.at < 4000;
    const sec = Number.isFinite(lastTrim.trimmedSec) ? ' ' + lastTrim.trimmedSec.toFixed(1) + 's' : '';
    parts.push((fresh ? 'TRIMMED ' : 'Trim: ') + '-' + lastTrim.trimmedWords + 'w' + sec);
  }
  if (lastDrop && lastDrop.reason) {
    const nums = [];
    if (Number.isFinite(lastDrop.presentShare)) nums.push('p=' + lastDrop.presentShare.toFixed(2));
    if (Number.isFinite(lastDrop.facingShare)) nums.push('f=' + lastDrop.facingShare.toFixed(2));
    if (Number.isFinite(lastDrop.maxAwaySec)) nums.push('a=' + lastDrop.maxAwaySec.toFixed(1) + 's');
    parts.push('Drop: ' + lastDrop.reason + (nums.length ? ' ' + nums.join(' ') : ''));
  }
  return parts.join(' | ');
}

let cached = null;
function bind() {
  if (cached) return cached;
  const u = k.load('user32.dll');
  const g = k.load('gdi32.dll');
  const kernel = k.load('kernel32.dll');
  const POINT = k.struct('CONFAB_CP_POINT', { x: 'int32', y: 'int32' });
  const SIZE = k.struct('CONFAB_CP_SIZE', { cx: 'int32', cy: 'int32' });
  const BLEND = k.struct('CONFAB_CP_BLEND', { op: 'uint8', flags: 'uint8', alpha: 'uint8', format: 'uint8' });
  const RECT = k.struct('CONFAB_CP_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
  const MSG = k.struct('CONFAB_CP_MSG', {
    hwnd: 'void *',
    message: 'uint32',
    wParam: 'uintptr_t',
    lParam: 'intptr_t',
    time: 'uint32',
    pt: POINT,
    lPrivate: 'uint32'
  });
  const BMI = k.struct('CONFAB_CP_BMI', {
    size: 'uint32',
    width: 'int32',
    height: 'int32',
    planes: 'uint16',
    bits: 'uint16',
    compression: 'uint32',
    imageSize: 'uint32',
    xppm: 'int32',
    yppm: 'int32',
    used: 'uint32',
    important: 'uint32'
  });
  const WNDCLASS = k.struct('CONFAB_CP_WC', {
    size: 'uint32',
    style: 'uint32',
    proc: 'void *',
    classExtra: 'int32',
    windowExtra: 'int32',
    instance: 'void *',
    icon: 'void *',
    cursor: 'void *',
    background: 'void *',
    menu: 'str16',
    name: 'str16',
    smallIcon: 'void *'
  });
  const fn = {
    module: kernel.func('void * __stdcall GetModuleHandleW(str16 name)'),
    proc: kernel.func('void * __stdcall GetProcAddress(void *module, str name)'),
    register: u.func('__stdcall', 'RegisterClassExW', 'uint16', [k.pointer(WNDCLASS)]),
    unregister: u.func('int __stdcall UnregisterClassW(str16 name, void *instance)'),
    create: u.func(
      'void * __stdcall CreateWindowExW(uint32 ex, str16 cls, str16 name, uint32 style, int x, int y, int w, int h, void *parent, void *menu, void *instance, void *param)'
    ),
    destroy: u.func('int __stdcall DestroyWindow(void *hwnd)'),
    show: u.func('int __stdcall ShowWindow(void *hwnd, int cmd)'),
    updateLayered: u.func('__stdcall', 'UpdateLayeredWindow', 'int', [
      'void *',
      'void *',
      k.pointer(POINT),
      k.pointer(SIZE),
      'void *',
      k.pointer(POINT),
      'uint32',
      k.pointer(BLEND),
      'uint32'
    ]),
    setPos: u.func('int __stdcall SetWindowPos(void *hwnd, intptr_t after, int x, int y, int w, int h, uint32 flags)'),
    workArea: u.func('__stdcall', 'SystemParametersInfoW', 'int', [
      'uint32',
      'uint32',
      k.out(k.pointer(RECT)),
      'uint32'
    ]),
    peek: u.func('__stdcall', 'PeekMessageW', 'int', [k.out(k.pointer(MSG)), 'void *', 'uint32', 'uint32', 'uint32']),
    dispatch: u.func('__stdcall', 'DispatchMessageW', 'intptr_t', [k.pointer(MSG)]),
    getDC: u.func('void * __stdcall GetDC(void *hwnd)'),
    releaseDC: u.func('int __stdcall ReleaseDC(void *hwnd, void *dc)'),
    createDC: g.func('void * __stdcall CreateCompatibleDC(void *dc)'),
    deleteDC: g.func('int __stdcall DeleteDC(void *dc)'),
    dib: g.func('__stdcall', 'CreateDIBSection', 'void *', [
      'void *',
      k.pointer(BMI),
      'uint32',
      k.out(k.pointer('void *')),
      'void *',
      'uint32'
    ]),
    select: g.func('void * __stdcall SelectObject(void *dc, void *obj)'),
    deleteObj: g.func('int __stdcall DeleteObject(void *obj)'),
    createPen: g.func('void * __stdcall CreatePen(int style, int width, uint32 color)'),
    createBrush: g.func('void * __stdcall CreateSolidBrush(uint32 color)'),
    moveTo: g.func('int __stdcall MoveToEx(void *dc, int x, int y, void *prev)'),
    lineTo: g.func('int __stdcall LineTo(void *dc, int x, int y)'),
    ellipse: g.func('int __stdcall Ellipse(void *dc, int l, int t, int r, int b)'),
    gdiFlush: g.func('int __stdcall GdiFlush()'),
    createFont: g.func(
      'void * __stdcall CreateFontW(int h, int w, int esc, int orient, int weight, uint32 it, uint32 ul, uint32 st, uint32 cs, uint32 out, uint32 cl, uint32 q, uint32 p, str16 face)'
    ),
    setTextColor: g.func('uint32 __stdcall SetTextColor(void *dc, uint32 color)'),
    setBkMode: g.func('int __stdcall SetBkMode(void *dc, int mode)'),
    textOut: g.func('int __stdcall TextOutW(void *dc, int x, int y, str16 text, int len)')
  };
  cached = { libs: [u, g, kernel], fn, WNDCLASS };
  return cached;
}

function darkenRect(pixels, w, h, rx, ry, rw, rh, alpha) {
  const x0 = Math.max(0, rx),
    y0 = Math.max(0, ry),
    x1 = Math.min(w, rx + rw),
    y1 = Math.min(h, ry + rh),
    keep = 1 - alpha;
  for (let y = y0; y < y1; y++) {
    let i = (y * w + x0) * 4;
    for (let x = x0; x < x1; x++, i += 4) {
      pixels[i] = (pixels[i] * keep) | 0;
      pixels[i + 1] = (pixels[i + 1] * keep) | 0;
      pixels[i + 2] = (pixels[i + 2] * keep) | 0;
    }
  }
}

class CameraPreviewWindow {
  constructor({ width = PREVIEW_W, height = PREVIEW_H } = {}) {
    const api = (this.api = bind());
    const fn = api.fn;
    this.w = width;
    this.h = height;
    this.visible = false;
    this.closed = false;
    this.instance = fn.module(null);
    this.className = 'ConfabCameraPiP-' + process.pid + '-' + require('node:crypto').randomUUID();
    const defProc = fn.proc(fn.module('user32.dll'), 'DefWindowProcW');
    this.atom = fn.register({
      size: k.sizeof(api.WNDCLASS),
      style: 0,
      proc: defProc,
      classExtra: 0,
      windowExtra: 0,
      instance: this.instance,
      icon: null,
      cursor: null,
      background: null,
      menu: null,
      name: this.className,
      smallIcon: null
    });
    if (!this.atom) throw Error('Could not register camera preview window class.');
    const wa = {};
    const okWa = fn.workArea(SPI_GETWORKAREA, 0, wa, 0);
    const x = okWa ? Math.max(wa.left, wa.right - this.w - MARGIN) : 40;
    const y = okWa ? Math.max(wa.top, wa.bottom - this.h - MARGIN) : 40;
    this.x = x;
    this.y = y;
    this.hwnd = fn.create(
      EX_STYLE,
      this.className,
      'Confab Camera',
      WS_POPUP,
      x,
      y,
      this.w,
      this.h,
      null,
      null,
      this.instance,
      null
    );
    if (!this.hwnd) {
      fn.unregister(this.className, this.instance);
      throw Error('Could not create camera preview window.');
    }
    const screenDC = fn.getDC(null);
    this.memDC = fn.createDC(screenDC);
    const bits = [null];
    this.dib = fn.dib(
      this.memDC,
      {
        size: 40,
        width: this.w,
        height: -this.h,
        planes: 1,
        bits: 32,
        compression: 0,
        imageSize: 0,
        xppm: 0,
        yppm: 0,
        used: 0,
        important: 0
      },
      0,
      bits,
      null,
      0
    );
    this.oldBmp = fn.select(this.memDC, this.dib);
    this.pixels = new Uint8Array(k.view(bits[0], this.w * this.h * 4));
    fn.releaseDC(null, screenDC);

    this.contourPen = fn.createPen(0, 1, rgb(245, 248, 255));
    this.dotBrush = fn.createBrush(rgb(255, 255, 255));
    this.fontMain = fn.createFont(-13, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI');
    this.fontSmall = fn.createFont(-11, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI');
  }
  pump() {
    if (this.closed) return;
    let msg = {};
    while (this.api.fn.peek(msg, this.hwnd, 0, 0, 1)) {
      this.api.fn.dispatch(msg);
      msg = {};
    }
  }
  _drawHeadDirection(frame, sx, sy) {
    const fn = this.api.fn;
    const lm = frame.landmarks;
    if (!lm) return;
    const nx = Math.round(this.w - 1 - lm[2] * sx);
    const ny = Math.round(lm[3] * sy);
    const relYaw = Number.isFinite(frame.relYaw) ? frame.relYaw : 0;
    const relPitch = Number.isFinite(frame.relPitch) ? frame.relPitch : 0;
    const len = 44;
    const dx = -Math.sin((relYaw * Math.PI) / 180) * len;
    const dy = -Math.sin((relPitch * Math.PI) / 180) * len;
    const tx = Math.round(nx + dx);
    const ty = Math.round(ny + dy);
    const color = frame.facing !== false ? rgb(56, 214, 114) : rgb(240, 165, 45);
    const pen = fn.createPen(0, 2, color);
    const brush = fn.createBrush(color);
    const op = fn.select(this.memDC, pen);
    const ob = fn.select(this.memDC, brush);
    fn.ellipse(this.memDC, nx - 2, ny - 2, nx + 3, ny + 3);
    fn.moveTo(this.memDC, nx, ny, null);
    fn.lineTo(this.memDC, tx, ty);
    const mag = Math.hypot(dx, dy);
    if (mag >= 6) {
      const ux = dx / mag,
        uy = dy / mag;
      fn.moveTo(this.memDC, tx, ty, null);
      fn.lineTo(this.memDC, Math.round(tx - ux * 7 - uy * 4), Math.round(ty - uy * 7 + ux * 4));
      fn.moveTo(this.memDC, tx, ty, null);
      fn.lineTo(this.memDC, Math.round(tx - ux * 7 + uy * 4), Math.round(ty - uy * 7 - ux * 4));
    }
    fn.select(this.memDC, op);
    fn.select(this.memDC, ob);
    fn.deleteObj(pen);
    fn.deleteObj(brush);
  }
  showFrame(frame) {
    if (this.closed || !frame?.bgra) return;
    const fn = this.api.fn;
    const src = frame.bgra;
    if (src.length === this.pixels.length) {
      this.pixels.set(src);
    } else {
      this.pixels.fill(20);
    }

    if (frame.present && frame.landmarks) {
      const lm = frame.landmarks;
      const sx = this.w / (frame.srcW || 640);
      const sy = this.h / (frame.srcH || 480);
      const mx = idx => Math.round(this.w - 1 - lm[idx * 2] * sx);
      const my = idx => Math.round(lm[idx * 2 + 1] * sy);

      const op = fn.select(this.memDC, this.contourPen);
      const ob = fn.select(this.memDC, this.dotBrush);
      for (const poly of CONTOUR_POLYLINES) {
        for (let i = 0; i + 1 < poly.length; i++) {
          fn.moveTo(this.memDC, mx(poly[i]), my(poly[i]), null);
          fn.lineTo(this.memDC, mx(poly[i + 1]), my(poly[i + 1]));
        }
      }
      for (const idx of CONTOUR_DOTS) {
        const x = mx(idx),
          y = my(idx);
        fn.ellipse(this.memDC, x - 1, y - 1, x + 2, y + 2);
      }

      const lip = lipStyle(frame);
      const lipPen = fn.createPen(0, lip.width, lip.lineColor);
      const lipBrush = fn.createBrush(lip.dotColor);
      fn.select(this.memDC, lipPen);
      fn.select(this.memDC, lipBrush);
      for (const poly of LIP_POLYLINES) {
        for (let i = 0; i + 1 < poly.length; i++) {
          fn.moveTo(this.memDC, mx(poly[i]), my(poly[i]), null);
          fn.lineTo(this.memDC, mx(poly[i + 1]), my(poly[i + 1]));
        }
      }
      for (const idx of LIP_DOTS) {
        const x = mx(idx),
          y = my(idx);
        fn.ellipse(this.memDC, x - 1, y - 1, x + 2, y + 2);
      }
      fn.select(this.memDC, op);
      fn.select(this.memDC, ob);
      fn.deleteObj(lipPen);
      fn.deleteObj(lipBrush);

      this._drawHeadDirection(frame, sx, sy);
    }

    // Flush GDI contours before direct pixel writes for HUD scrims.
    const diagText = formatDiagLine(frame.lastDrop, frame.lastTrim);
    const bottomH = diagText ? 38 : 22;
    fn.gdiFlush();
    darkenRect(this.pixels, this.w, this.h, 0, 0, this.w, 28, 0.62);
    darkenRect(this.pixels, this.w, this.h, 0, this.h - bottomH, this.w, bottomH, 0.62);

    const v = verdictLabel(frame.state);
    const dotPen = fn.createPen(0, 1, v.dot);
    const dotBrush = fn.createBrush(v.dot);
    const op = fn.select(this.memDC, dotPen);
    const ob = fn.select(this.memDC, dotBrush);
    fn.ellipse(this.memDC, 10, 9, 20, 19);
    fn.select(this.memDC, op);
    fn.select(this.memDC, ob);
    fn.deleteObj(dotPen);
    fn.deleteObj(dotBrush);

    fn.setBkMode(this.memDC, 1);
    const of = fn.select(this.memDC, this.fontMain);
    fn.setTextColor(this.memDC, rgb(255, 255, 255));
    fn.textOut(this.memDC, 26, 6, v.text, v.text.length);

    fn.select(this.memDC, this.fontSmall);
    const mode = modeBadge(frame);
    fn.setTextColor(this.memDC, mode.color);
    fn.textOut(this.memDC, this.w - mode.text.length * 6 - 10, 8, mode.text, mode.text.length);

    const angleText =
      frame.present && Number.isFinite(frame.relYaw)
        ? `yaw ${frame.relYaw >= 0 ? '+' : ''}${frame.relYaw.toFixed(0)}°  pitch ${frame.relPitch >= 0 ? '+' : ''}${frame.relPitch.toFixed(0)}°`
        : 'Confab Camera';
    fn.setTextColor(this.memDC, rgb(215, 222, 232));
    fn.textOut(this.memDC, 10, diagText ? this.h - 33 : this.h - 17, angleText, angleText.length);
    if (diagText) {
      const freshTrim = Number.isFinite(frame.lastTrim?.at) && Date.now() - frame.lastTrim.at < 4000;
      fn.setTextColor(this.memDC, freshTrim ? rgb(90, 235, 185) : rgb(245, 185, 95));
      fn.textOut(this.memDC, 10, this.h - 17, diagText, diagText.length);
    }
    fn.select(this.memDC, of);

    // Flush GDI text/shapes, force opaque alpha, and draw a subtle 1 px border for UpdateLayeredWindow.
    fn.gdiFlush();
    const w = this.w,
      h = this.h,
      p = this.pixels;
    for (let i = 3; i < p.length; i += 4) p[i] = 255;
    for (let x = 0; x < w; x++) {
      for (const y of [0, h - 1]) {
        const i = (y * w + x) * 4;
        p[i] = 90;
        p[i + 1] = 90;
        p[i + 2] = 96;
        p[i + 3] = 255;
      }
    }
    for (let y = 0; y < h; y++) {
      for (const x of [0, w - 1]) {
        const i = (y * w + x) * 4;
        p[i] = 90;
        p[i + 1] = 90;
        p[i + 2] = 96;
        p[i + 3] = 255;
      }
    }

    fn.updateLayered(
      this.hwnd,
      null,
      { x: this.x, y: this.y },
      { cx: this.w, cy: this.h },
      this.memDC,
      { x: 0, y: 0 },
      0,
      { op: 0, flags: 0, alpha: 245, format: 1 },
      2
    );
    if (!this.visible) {
      fn.setPos(this.hwnd, HWND_TOPMOST, this.x, this.y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
      fn.show(this.hwnd, SW_SHOWNOACTIVATE);
      this.visible = true;
    }
  }
  hide() {
    if (this.closed || !this.visible) return;
    this.api.fn.show(this.hwnd, SW_HIDE);
    this.visible = false;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    const fn = this.api.fn;
    this.hide();
    fn.select(this.memDC, this.oldBmp);
    fn.deleteObj(this.dib);
    fn.deleteObj(this.contourPen);
    fn.deleteObj(this.dotBrush);
    fn.deleteObj(this.fontMain);
    fn.deleteObj(this.fontSmall);
    fn.deleteDC(this.memDC);
    fn.destroy(this.hwnd);
    fn.unregister(this.className, this.instance);
  }
}

module.exports = {
  CameraPreviewWindow,
  PREVIEW_W,
  PREVIEW_H,
  EX_STYLE,
  CONTOUR_POLYLINES,
  LIP_POLYLINES,
  verdictLabel,
  lipStyle,
  modeBadge,
  formatDiagLine
};
