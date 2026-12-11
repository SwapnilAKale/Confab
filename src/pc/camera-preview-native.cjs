'use strict';
// Native always-on-top Picture-in-Picture camera preview window (koffi + user32/gdi32, no new binaries).
// Non-activating (WS_EX_NOACTIVATE + WM_MOUSEACTIVATE -> MA_NOACTIVATE) so dragging or resizing NEVER steals focus
// from the dictation target box. Preserves size, shape, and position across dictations until reset explicitly.
// Pixels stay strictly in RAM and are never written to disk.
const k = require('koffi');

const PREVIEW_W = 320;
const PREVIEW_H = 240;
const MIN_W = 180;
const MIN_H = 135;
const MAX_W = 960;
const MAX_H = 720;
const GRIP_PX = 10;
const MARGIN = 18;

// LAYERED | TOPMOST | NOACTIVATE | TOOLWINDOW (interactive edges/move, never steals keyboard focus).
const EX_STYLE = 0x80000 | 0x8 | 0x8000000 | 0x80;
const WS_POPUP = 0x80000000;
const HWND_TOPMOST = -1;
const SWP_NOACTIVATE = 0x10;
const SWP_SHOWWINDOW = 0x40;
const SW_HIDE = 0;
const SW_SHOWNOACTIVATE = 4;
const SPI_GETWORKAREA = 48;

const WM_SETCURSOR = 0x0020;
const WM_MOUSEACTIVATE = 0x0021;
const WM_MOUSEMOVE = 0x0200;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_CAPTURECHANGED = 0x0215;
const MA_NOACTIVATE = 3;

const IDC_ARROW = 32512;
const IDC_SIZENWSE = 32642;
const IDC_SIZENESW = 32643;
const IDC_SIZEWE = 32644;
const IDC_SIZENS = 32645;
const IDC_SIZEALL = 32646;

// UI-only lip glow hold & fade durations (display smoothing only; never affects gating or models).
const LIP_UI_HOLD_MS = 450;
const LIP_UI_FADE_MS = 250;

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
// Four clean anchor dots on the mouth (left/right corners, upper/lower center) to avoid clumpy overlapping lip blobs.
const LIP_ANCHOR_DOTS = [61, 0, 291, 17];

// GDI COLORREF is 0x00BBGGRR.
const rgb = (r, gr, b) => (b << 16) | (gr << 8) | r;
const lerpByte = (a, b, t) => Math.round(a + (b - a) * t);
const lerpRgb = (c0, c1, t) => rgb(lerpByte(c0[0], c1[0], t), lerpByte(c0[1], c1[1], t), lerpByte(c0[2], c1[2], t));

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

// UI-only lip visual smoothing: holds green briefly across short mid-sentence syllable dips and fades smoothly to white.
function computeLipUi(frame, prevActiveAt = 0, now = Date.now()) {
  if (!frame?.present || frame.facing === false) return { activeAt: 0, glow: 0 };
  if (frame.lipsMoving === true) return { activeAt: now, glow: 1 };
  if (prevActiveAt > 0) {
    const age = now - prevActiveAt;
    if (age <= LIP_UI_HOLD_MS) return { activeAt: prevActiveAt, glow: 1 };
    if (age < LIP_UI_HOLD_MS + LIP_UI_FADE_MS) {
      return { activeAt: prevActiveAt, glow: +(1 - (age - LIP_UI_HOLD_MS) / LIP_UI_FADE_MS).toFixed(3) };
    }
  }
  return { activeAt: 0, glow: 0 };
}

// Returns lip contour colours and widths for outer/inner lips given a smoothed visual glow in [0, 1].
function lipStyle(frame, glow = frame?.lipsMoving ? 1 : 0) {
  const g = Math.max(0, Math.min(1, Number.isFinite(glow) ? glow : 0));
  if (g > 0) {
    return {
      lineColor: lerpRgb([245, 248, 255], [52, 224, 120], g),
      innerColor: lerpRgb([220, 228, 240], [135, 248, 178], g),
      dotColor: lerpRgb([255, 255, 255], [140, 252, 182], g),
      width: g >= 0.35 ? 2 : 1,
      innerWidth: 1
    };
  }
  return {
    lineColor: rgb(245, 248, 255),
    innerColor: rgb(215, 224, 236),
    dotColor: rgb(255, 255, 255),
    width: 1,
    innerWidth: 1
  };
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
    if (lastDrop.reason === 'no_lip_motion') {
      if (Number.isFinite(lastDrop.lipRange)) nums.push('r=' + lastDrop.lipRange.toFixed(3));
      if (Number.isFinite(lastDrop.lipVel)) nums.push('v=' + lastDrop.lipVel.toFixed(2));
    } else {
      if (Number.isFinite(lastDrop.presentShare)) nums.push('p=' + lastDrop.presentShare.toFixed(2));
      if (Number.isFinite(lastDrop.facingShare)) nums.push('f=' + lastDrop.facingShare.toFixed(2));
      if (Number.isFinite(lastDrop.maxAwaySec)) nums.push('a=' + lastDrop.maxAwaySec.toFixed(1) + 's');
    }
    parts.push('Drop: ' + lastDrop.reason + (nums.length ? ' ' + nums.join(' ') : ''));
  }
  return parts.join(' | ');
}

// Classifies a window-local pointer coordinate into resize edges/corners or interior move.
function hitTestEdge(lx, ly, w, h, grip = GRIP_PX) {
  const left = lx < grip;
  const right = lx >= w - grip;
  const top = ly < grip;
  const bottom = ly >= h - grip;
  if (top && left) return 'nw';
  if (top && right) return 'ne';
  if (bottom && left) return 'sw';
  if (bottom && right) return 'se';
  if (top) return 'n';
  if (bottom) return 's';
  if (left) return 'w';
  if (right) return 'e';
  return 'move';
}

// Computes new {x, y, w, h} for an interactive move or free-aspect edge/corner resize, clamped to min/max bounds.
function applyDrag(drag, mouseX, mouseY, { minW = MIN_W, minH = MIN_H, maxW = MAX_W, maxH = MAX_H } = {}) {
  const dx = mouseX - drag.startMouseX;
  const dy = mouseY - drag.startMouseY;
  if (drag.mode === 'move') {
    return { x: drag.startX + dx, y: drag.startY + dy, w: drag.startW, h: drag.startH };
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let x = drag.startX,
    y = drag.startY,
    w = drag.startW,
    h = drag.startH;
  if (drag.mode.includes('e')) {
    w = clamp(drag.startW + dx, minW, maxW);
  }
  if (drag.mode.includes('s')) {
    h = clamp(drag.startH + dy, minH, maxH);
  }
  if (drag.mode.includes('w')) {
    w = clamp(drag.startW - dx, minW, maxW);
    x = drag.startX + (drag.startW - w);
  }
  if (drag.mode.includes('n')) {
    h = clamp(drag.startH - dy, minH, maxH);
    y = drag.startY + (drag.startH - h);
  }
  return { x, y, w, h };
}

function cursorIdForHit(hit, dragging = false) {
  if (hit === 'nw' || hit === 'se') return IDC_SIZENWSE;
  if (hit === 'ne' || hit === 'sw') return IDC_SIZENESW;
  if (hit === 'e' || hit === 'w') return IDC_SIZEWE;
  if (hit === 'n' || hit === 's') return IDC_SIZENS;
  return dragging ? IDC_SIZEALL : IDC_ARROW;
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
  const WNDPROC = k.proto('intptr_t __stdcall CONFAB_CP_WNDPROC(void *hwnd, uint32 msg, uintptr_t wp, intptr_t lp)');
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
    defaultProc: u.func('intptr_t __stdcall DefWindowProcW(void *hwnd, uint32 msg, uintptr_t wp, intptr_t lp)'),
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
    cursorPos: u.func('__stdcall', 'GetCursorPos', 'int', [k.out(k.pointer(POINT))]),
    loadCursor: u.func('void * __stdcall LoadCursorW(void *inst, uintptr_t id)'),
    setCursor: u.func('void * __stdcall SetCursor(void *cur)'),
    setCapture: u.func('void * __stdcall SetCapture(void *hwnd)'),
    releaseCapture: u.func('int __stdcall ReleaseCapture()'),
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
    polyline: g.func('int __stdcall Polyline(void *dc, const int32 *pts, int count)'),
    ellipse: g.func('int __stdcall Ellipse(void *dc, int l, int t, int r, int b)'),
    gdiFlush: g.func('int __stdcall GdiFlush()'),
    createFont: g.func(
      'void * __stdcall CreateFontW(int h, int w, int esc, int orient, int weight, uint32 it, uint32 ul, uint32 st, uint32 cs, uint32 out, uint32 cl, uint32 q, uint32 p, str16 face)'
    ),
    setTextColor: g.func('uint32 __stdcall SetTextColor(void *dc, uint32 color)'),
    setBkMode: g.func('int __stdcall SetBkMode(void *dc, int mode)'),
    textOut: g.func('int __stdcall TextOutW(void *dc, int x, int y, str16 text, int len)')
  };
  cached = { libs: [u, g, kernel], fn, WNDCLASS, WNDPROC };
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

// Aspect-preserving cover blit from mirrored 320x240 BGRA into any (dstW, dstH) preview shape (zero stretching).
function blitCoverBgra(src, srcW, srcH, dst, dstW, dstH) {
  if (srcW === dstW && srcH === dstH && src.length === dst.length) {
    dst.set(src);
    return { scale: 1, ox: 0, oy: 0 };
  }
  const scale = Math.max(dstW / srcW, dstH / srcH);
  const ox = (dstW - srcW * scale) / 2;
  const oy = (dstH - srcH * scale) / 2;
  const inv = 1 / scale;
  const xMap = new Int32Array(dstW);
  for (let dx = 0; dx < dstW; dx++) {
    xMap[dx] = Math.max(0, Math.min(srcW - 1, Math.floor((dx - ox) * inv))) * 4;
  }
  for (let dy = 0; dy < dstH; dy++) {
    const sy = Math.max(0, Math.min(srcH - 1, Math.floor((dy - oy) * inv)));
    const sRow = sy * srcW * 4;
    let di = dy * dstW * 4;
    for (let dx = 0; dx < dstW; dx++, di += 4) {
      const si = sRow + xMap[dx];
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = 255;
    }
  }
  return { scale, ox, oy };
}

class CameraPreviewWindow {
  constructor({ width = PREVIEW_W, height = PREVIEW_H } = {}) {
    const api = (this.api = bind());
    const fn = api.fn;
    this.defaultW = width;
    this.defaultH = height;
    this.w = width;
    this.h = height;
    this.visible = false;
    this.closed = false;
    this.drag = null;
    this.lastFrame = null;
    this.lastLipActiveAt = 0;
    this.instance = fn.module(null);
    this.className = 'ConfabCameraPiP-' + process.pid + '-' + require('node:crypto').randomUUID();
    this.cursors = new Map();
    for (const id of [IDC_ARROW, IDC_SIZENWSE, IDC_SIZENESW, IDC_SIZEWE, IDC_SIZENS, IDC_SIZEALL]) {
      this.cursors.set(id, fn.loadCursor(null, id));
    }
    this.callback = k.register((hwnd, msg, wp, lp) => this._wndProc(hwnd, msg, wp, lp), k.pointer(api.WNDPROC));
    this.atom = fn.register({
      size: k.sizeof(api.WNDCLASS),
      style: 0,
      proc: this.callback,
      classExtra: 0,
      windowExtra: 0,
      instance: this.instance,
      icon: null,
      cursor: this.cursors.get(IDC_ARROW),
      background: null,
      menu: null,
      name: this.className,
      smallIcon: null
    });
    if (!this.atom) {
      k.unregister(this.callback);
      throw Error('Could not register camera preview window class.');
    }
    const defPos = this._computeDefaultPos(this.defaultW, this.defaultH);
    this.x = defPos.x;
    this.y = defPos.y;
    this.hwnd = fn.create(
      EX_STYLE,
      this.className,
      'Confab Camera',
      WS_POPUP,
      this.x,
      this.y,
      this.w,
      this.h,
      null,
      null,
      this.instance,
      null
    );
    if (!this.hwnd) {
      fn.unregister(this.className, this.instance);
      k.unregister(this.callback);
      throw Error('Could not create camera preview window.');
    }
    const screenDC = fn.getDC(null);
    this.memDC = fn.createDC(screenDC);
    fn.releaseDC(null, screenDC);
    this.dib = null;
    this.oldBmp = null;
    this.pixels = null;
    this._allocDib(this.w, this.h);

    this.contourPen = fn.createPen(0, 1, rgb(245, 248, 255));
    this.dotBrush = fn.createBrush(rgb(255, 255, 255));
    this.fontMain = fn.createFont(-13, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI');
    this.fontSmall = fn.createFont(-11, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI');
  }
  _computeDefaultPos(w, h) {
    const wa = {};
    const okWa = this.api.fn.workArea(SPI_GETWORKAREA, 0, wa, 0);
    return {
      x: okWa ? Math.max(wa.left, wa.right - w - MARGIN) : 40,
      y: okWa ? Math.max(wa.top, wa.bottom - h - MARGIN) : 40
    };
  }
  _allocDib(w, h) {
    const fn = this.api.fn;
    if (this.dib) {
      fn.select(this.memDC, this.oldBmp);
      fn.deleteObj(this.dib);
      this.dib = null;
      this.oldBmp = null;
    }
    const bits = [null];
    this.dib = fn.dib(
      this.memDC,
      {
        size: 40,
        width: w,
        height: -h,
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
    this.pixels = new Uint8Array(k.view(bits[0], w * h * 4));
    this.w = w;
    this.h = h;
  }
  _wndProc(hwnd, msg, wp, lp) {
    const fn = this.api.fn;
    if (msg === WM_MOUSEACTIVATE) return MA_NOACTIVATE;
    if (msg === WM_SETCURSOR) {
      const p = {};
      if (fn.cursorPos(p)) {
        const hit = this.drag ? this.drag.mode : hitTestEdge(p.x - this.x, p.y - this.y, this.w, this.h);
        fn.setCursor(this.cursors.get(cursorIdForHit(hit, !!this.drag)));
        return 1;
      }
    } else if (msg === WM_LBUTTONDOWN) {
      const p = {};
      if (fn.cursorPos(p)) {
        const mode = hitTestEdge(p.x - this.x, p.y - this.y, this.w, this.h);
        this.drag = {
          mode,
          startMouseX: p.x,
          startMouseY: p.y,
          startX: this.x,
          startY: this.y,
          startW: this.w,
          startH: this.h
        };
        fn.setCursor(this.cursors.get(cursorIdForHit(mode, true)));
        fn.setCapture(hwnd);
      }
      return 0;
    } else if (msg === WM_MOUSEMOVE && this.drag) {
      const p = {};
      if (fn.cursorPos(p)) {
        const next = applyDrag(this.drag, p.x, p.y);
        this._applyBounds(next.x, next.y, next.w, next.h);
      }
      return 0;
    } else if (msg === WM_LBUTTONUP && this.drag) {
      this.drag = null;
      fn.releaseCapture();
      const p = {};
      if (fn.cursorPos(p)) {
        const hit = hitTestEdge(p.x - this.x, p.y - this.y, this.w, this.h);
        fn.setCursor(this.cursors.get(cursorIdForHit(hit, false)));
      }
      return 0;
    } else if (msg === WM_CAPTURECHANGED) {
      this.drag = null;
      return 0;
    }
    return fn.defaultProc(hwnd, msg, wp, lp);
  }
  _applyBounds(x, y, w, h) {
    if (this.closed) return;
    const resized = w !== this.w || h !== this.h;
    const moved = x !== this.x || y !== this.y;
    if (!resized && !moved) return;
    this.x = x;
    this.y = y;
    if (resized) {
      this._allocDib(w, h);
      if (this.lastFrame) {
        this._renderFrame(this.lastFrame);
        return;
      }
    }
    if (this.visible) {
      this.api.fn.updateLayered(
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
    }
  }
  resetBounds() {
    if (this.closed) return;
    if (this.drag) {
      this.drag = null;
      this.api.fn.releaseCapture();
    }
    const pos = this._computeDefaultPos(this.defaultW, this.defaultH);
    this.x = pos.x;
    this.y = pos.y;
    if (this.w !== this.defaultW || this.h !== this.defaultH) {
      this._allocDib(this.defaultW, this.defaultH);
    }
    if (this.visible && this.lastFrame) {
      this._renderFrame(this.lastFrame);
    } else {
      this.api.fn.setPos(this.hwnd, HWND_TOPMOST, this.x, this.y, this.w, this.h, SWP_NOACTIVATE);
    }
  }
  pump() {
    if (this.closed) return;
    let msg = {};
    while (this.api.fn.peek(msg, this.hwnd, 0, 0, 1)) {
      this.api.fn.dispatch(msg);
      msg = {};
    }
  }
  _drawPolyline(poly, mx, my) {
    const pts = new Int32Array(poly.length * 2);
    for (let i = 0; i < poly.length; i++) {
      pts[i * 2] = mx(poly[i]);
      pts[i * 2 + 1] = my(poly[i]);
    }
    this.api.fn.polyline(this.memDC, pts, poly.length);
  }
  _drawHeadDirection(frame, mx, my) {
    const fn = this.api.fn;
    if (!frame.landmarks) return;
    const nx = mx(1);
    const ny = my(1);
    const relYaw = Number.isFinite(frame.relYaw) ? frame.relYaw : 0;
    const relPitch = Number.isFinite(frame.relPitch) ? frame.relPitch : 0;
    const len = Math.max(30, Math.min(60, Math.round(Math.min(this.w, this.h) * 0.18)));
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
  _renderFrame(frame) {
    const fn = this.api.fn;
    const src = frame.bgra;
    const baseW = PREVIEW_W;
    const baseH = PREVIEW_H;
    let map = { scale: 1, ox: 0, oy: 0 };
    if (src && src.length === baseW * baseH * 4) {
      map = blitCoverBgra(src, baseW, baseH, this.pixels, this.w, this.h);
    } else {
      this.pixels.fill(20);
    }

    const now = Date.now();
    const lipUi = computeLipUi(frame, this.lastLipActiveAt, now);
    this.lastLipActiveAt = lipUi.activeAt;

    if (frame.present && frame.landmarks) {
      const lm = frame.landmarks;
      const sx = (baseW / (frame.srcW || 640)) * map.scale;
      const sy = (baseH / (frame.srcH || 480)) * map.scale;
      const mx = idx => Math.round(map.ox + (baseW - 1) * map.scale - lm[idx * 2] * sx);
      const my = idx => Math.round(map.oy + lm[idx * 2 + 1] * sy);

      const op = fn.select(this.memDC, this.contourPen);
      const ob = fn.select(this.memDC, this.dotBrush);
      for (const poly of CONTOUR_POLYLINES) this._drawPolyline(poly, mx, my);
      for (const idx of CONTOUR_DOTS) {
        const x = mx(idx),
          y = my(idx);
        fn.ellipse(this.memDC, x - 1, y - 1, x + 2, y + 2);
      }

      // Smooth, consistent lip contours using Polyline + UI hold/fade (display only; never alters gating).
      const lip = lipStyle(frame, lipUi.glow);
      const outerPen = fn.createPen(0, lip.width, lip.lineColor);
      const innerPen = fn.createPen(0, lip.innerWidth, lip.innerColor);
      const lipBrush = fn.createBrush(lip.dotColor);
      fn.select(this.memDC, outerPen);
      this._drawPolyline(LIP_OUTER, mx, my);
      fn.select(this.memDC, innerPen);
      this._drawPolyline(LIP_INNER, mx, my);
      fn.select(this.memDC, outerPen);
      fn.select(this.memDC, lipBrush);
      for (const idx of LIP_ANCHOR_DOTS) {
        const x = mx(idx),
          y = my(idx);
        fn.ellipse(this.memDC, x - 1, y - 1, x + 2, y + 2);
      }
      fn.select(this.memDC, op);
      fn.select(this.memDC, ob);
      fn.deleteObj(outerPen);
      fn.deleteObj(innerPen);
      fn.deleteObj(lipBrush);

      this._drawHeadDirection(frame, mx, my);
    }

    // Flush GDI contours before direct pixel writes for HUD scrims.
    const diagText = formatDiagLine(frame.lastDrop, frame.lastTrim, now);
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
    const modeX = Math.max(120, this.w - mode.text.length * 6 - 10);
    if (modeX + 20 < this.w) fn.textOut(this.memDC, modeX, 8, mode.text, mode.text.length);

    const angleText =
      frame.present && Number.isFinite(frame.relYaw)
        ? `yaw ${frame.relYaw >= 0 ? '+' : ''}${frame.relYaw.toFixed(0)}°  pitch ${frame.relPitch >= 0 ? '+' : ''}${frame.relPitch.toFixed(0)}°`
        : 'Confab Camera';
    fn.setTextColor(this.memDC, rgb(215, 222, 232));
    fn.textOut(this.memDC, 10, diagText ? this.h - 33 : this.h - 17, angleText, angleText.length);
    if (diagText) {
      const freshTrim = Number.isFinite(frame.lastTrim?.at) && now - frame.lastTrim.at < 4000;
      fn.setTextColor(this.memDC, freshTrim ? rgb(90, 235, 185) : rgb(245, 185, 95));
      fn.textOut(this.memDC, 10, this.h - 17, diagText, diagText.length);
    }
    fn.select(this.memDC, of);

    // Flush GDI text/shapes, force opaque alpha, draw a 1 px border and subtle bottom-right resize grip ticks.
    fn.gdiFlush();
    const w = this.w,
      h = this.h,
      p = this.pixels;
    for (let i = 3; i < p.length; i += 4) p[i] = 255;
    for (let x = 0; x < w; x++) {
      for (const y of [0, h - 1]) {
        const i = (y * w + x) * 4;
        p[i] = 105;
        p[i + 1] = 105;
        p[i + 2] = 112;
        p[i + 3] = 255;
      }
    }
    for (let y = 0; y < h; y++) {
      for (const x of [0, w - 1]) {
        const i = (y * w + x) * 4;
        p[i] = 105;
        p[i + 1] = 105;
        p[i + 2] = 112;
        p[i + 3] = 255;
      }
    }
    // Diagonal resize grip lines in the bottom-right corner.
    for (const offset of [4, 8, 12]) {
      for (let d = 0; d < offset; d++) {
        const gx = w - 2 - offset + d;
        const gy = h - 2 - d;
        if (gx > 1 && gy > 1 && gx < w - 1 && gy < h - 1) {
          const i = (gy * w + gx) * 4;
          p[i] = 185;
          p[i + 1] = 190;
          p[i + 2] = 200;
          p[i + 3] = 255;
        }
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
      fn.setPos(this.hwnd, HWND_TOPMOST, this.x, this.y, this.w, this.h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
      fn.show(this.hwnd, SW_SHOWNOACTIVATE);
      this.visible = true;
    }
  }
  showFrame(frame) {
    if (this.closed || !frame?.bgra) return;
    this.lastFrame = frame;
    this._renderFrame(frame);
  }
  hide() {
    if (this.closed) return;
    if (this.drag) {
      this.drag = null;
      this.api.fn.releaseCapture();
    }
    if (this.visible) {
      this.api.fn.show(this.hwnd, SW_HIDE);
      this.visible = false;
    }
    // Keep custom size, shape, and position across dictations; only clear transient frame/lip state.
    this.lastFrame = null;
    this.lastLipActiveAt = 0;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    const fn = this.api.fn;
    if (this.drag) {
      this.drag = null;
      fn.releaseCapture();
    }
    if (this.visible) {
      fn.show(this.hwnd, SW_HIDE);
      this.visible = false;
    }
    if (this.dib) {
      fn.select(this.memDC, this.oldBmp);
      fn.deleteObj(this.dib);
      this.dib = null;
    }
    fn.deleteObj(this.contourPen);
    fn.deleteObj(this.dotBrush);
    fn.deleteObj(this.fontMain);
    fn.deleteObj(this.fontSmall);
    fn.deleteDC(this.memDC);
    fn.destroy(this.hwnd);
    fn.unregister(this.className, this.instance);
    if (this.callback) {
      k.unregister(this.callback);
      this.callback = null;
    }
  }
}

module.exports = {
  CameraPreviewWindow,
  PREVIEW_W,
  PREVIEW_H,
  MIN_W,
  MIN_H,
  MAX_W,
  MAX_H,
  EX_STYLE,
  CONTOUR_POLYLINES,
  LIP_POLYLINES,
  LIP_UI_HOLD_MS,
  LIP_UI_FADE_MS,
  verdictLabel,
  computeLipUi,
  lipStyle,
  modeBadge,
  formatDiagLine,
  hitTestEdge,
  applyDrag,
  blitCoverBgra
};
