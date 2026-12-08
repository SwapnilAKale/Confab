'use strict';
// Windows Media Foundation webcam capture via koffi (no compiled helper).
// Frames remain strictly in memory and are never written to disk or logged.
const k = require('koffi');
const { performance } = require('node:perf_hooks');

const MF_VERSION = 0x00020070;
const FIRST_VIDEO_STREAM = 0xfffffffc;
let cached = null;

function guid(s) {
  const h = s.replace(/[{}-]/g, '');
  return {
    a: parseInt(h.slice(0, 8), 16),
    b: parseInt(h.slice(8, 12), 16),
    c: parseInt(h.slice(12, 16), 16),
    d: [...Array(8)].map((_, i) => parseInt(h.slice(16 + i * 2, 18 + i * 2), 16))
  };
}

function classifyHr(hr, label) {
  const u = hr >>> 0;
  const hex = '0x' + u.toString(16).padStart(8, '0');
  if (u === 0x80070005)
    return Object.assign(
      Error('Camera access is denied. Allow desktop apps to access your camera in Windows Privacy settings.'),
      { code: 'camera_denied', hr: u }
    );
  if ([0xc00d3704, 0xa00f4243, 0x80070020, 0xc00d36b3, 0xc00d3ea2].includes(u))
    return Object.assign(Error('The camera is in use by another app or became unavailable.'), {
      code: 'camera_busy',
      hr: u
    });
  return Object.assign(Error(label + ' failed (Media Foundation ' + hex + ').'), {
    code: 'camera_error',
    hr: u
  });
}

function bind() {
  if (cached) return cached;
  const ole32 = k.load('ole32.dll');
  const mfplat = k.load('mfplat.dll');
  const mf = k.load('mf.dll');
  const mfreadwrite = k.load('mfreadwrite.dll');
  k.struct('CONFAB_MF_GUID', { a: 'uint32', b: 'uint16', c: 'uint16', d: k.array('uint8', 8) });
  const G = {
    SOURCE_TYPE: guid('C60AC5FE-252A-478F-A0EF-BC8FA5F7CAD3'),
    VIDCAP: guid('8AC3587A-4AE7-42D8-99E0-0A6013EEF90F'),
    FRIENDLY_NAME: guid('60D0E559-52F8-4FA2-BBCE-ACDB34A8EC01'),
    IID_MEDIA_SOURCE: guid('279A808D-AEC7-40C8-9C6B-A6B492C78A66'),
    MT_MAJOR_TYPE: guid('48EBA18E-F8C9-4687-BF11-0A74C9F96A8F'),
    MT_VIDEO: guid('73646976-0000-0010-8000-00AA00389B71'),
    MT_SUBTYPE: guid('F7E34C9A-42E8-4714-B74B-CB29D72C35E5'),
    RGB32: guid('00000016-0000-0010-8000-00AA00389B71'),
    MT_FRAME_SIZE: guid('1652C33D-D6B2-4012-B834-72030849A37D'),
    MT_FRAME_RATE: guid('C459A2E8-3D2C-4E44-B132-FEE5156C7BB0'),
    MT_DEFAULT_STRIDE: guid('644B4E48-1E02-4516-B0EB-C01CA9D49AC6'),
    ENABLE_VIDEO_PROC: guid('FB394F3D-CCF1-42EE-BBB3-F9B845D5681D')
  };
  const fn = {
    coInit: ole32.func('int __stdcall CoInitializeEx(void *r, uint32 m)'),
    coUninit: ole32.func('void __stdcall CoUninitialize()'),
    coFree: ole32.func('void __stdcall CoTaskMemFree(void *p)'),
    mfStartup: mfplat.func('int __stdcall MFStartup(uint32 v, uint32 f)'),
    mfShutdown: mfplat.func('int __stdcall MFShutdown()'),
    mfCreateAttributes: mfplat.func('int __stdcall MFCreateAttributes(_Out_ void **pp, uint32 n)'),
    mfCreateMediaType: mfplat.func('int __stdcall MFCreateMediaType(_Out_ void **pp)'),
    mfEnum: mf.func('int __stdcall MFEnumDeviceSources(void *a, _Out_ void **ppp, _Out_ uint32 *pc)'),
    mfCreateReader: mfreadwrite.func(
      'int __stdcall MFCreateSourceReaderFromMediaSource(void *s, void *a, _Out_ void **pp)'
    )
  };
  const P = {
    release: k.proto('uint32 __stdcall CONFAB_MF_Rel(void *s)'),
    getU32: k.proto('int __stdcall CONFAB_MF_GU32(void *s, CONFAB_MF_GUID *k, _Out_ uint32 *v)'),
    getU64: k.proto('int __stdcall CONFAB_MF_GU64(void *s, CONFAB_MF_GUID *k, _Out_ uint64 *v)'),
    getAllocStr: k.proto('int __stdcall CONFAB_MF_GAS(void *s, CONFAB_MF_GUID *k, _Out_ void **pp, _Out_ uint32 *l)'),
    setU32: k.proto('int __stdcall CONFAB_MF_SU32(void *s, CONFAB_MF_GUID *k, uint32 v)'),
    setGUID: k.proto('int __stdcall CONFAB_MF_SG(void *s, CONFAB_MF_GUID *k, CONFAB_MF_GUID *v)'),
    activate: k.proto('int __stdcall CONFAB_MF_Act(void *s, CONFAB_MF_GUID *r, _Out_ void **pp)'),
    shutdown: k.proto('int __stdcall CONFAB_MF_Shut(void *s)'),
    getNatMT: k.proto('int __stdcall CONFAB_MF_GNMT(void *s, uint32 st, uint32 i, _Out_ void **pp)'),
    getCurMT: k.proto('int __stdcall CONFAB_MF_GCMT(void *s, uint32 st, _Out_ void **pp)'),
    setCurMT: k.proto('int __stdcall CONFAB_MF_SCMT(void *s, uint32 st, void *r, void *mt)'),
    readSample: k.proto(
      'int __stdcall CONFAB_MF_RS(void *s, uint32 st, uint32 fl, _Out_ uint32 *ai, _Out_ uint32 *sf, _Out_ int64 *ts, _Out_ void **pp)'
    ),
    toContig: k.proto('int __stdcall CONFAB_MF_TC(void *s, _Out_ void **pp)'),
    lock: k.proto('int __stdcall CONFAB_MF_Lk(void *s, _Out_ void **pp, _Out_ uint32 *mx, _Out_ uint32 *cur)'),
    unlock: k.proto('int __stdcall CONFAB_MF_Ul(void *s)')
  };
  const ptrSize = k.sizeof('void *');
  const vt = (o, i) => k.decode(k.decode(o, 'void *'), i * ptrSize, 'void *');
  const call = (o, i, p, ...a) => k.call(vt(o, i), p, o, ...a);
  const rel = o => {
    if (o) call(o, 2, P.release);
  };
  const chk = (hr, label) => {
    if (hr < 0) throw classifyHr(hr, label);
  };
  // Keep DLL handles referenced in `cached` so V8 GC never unloads Media Foundation DLLs.
  cached = { libs: [ole32, mfplat, mf, mfreadwrite], G, fn, P, ptrSize, call, rel, chk };
  return cached;
}

const unpack64 = v => [Number((BigInt(v) >> 32n) & 0xffffffffn), Number(BigInt(v) & 0xffffffffn)];

function startup() {
  const api = bind();
  api.fn.coInit(null, 0);
  api.chk(api.fn.mfStartup(MF_VERSION, 0), 'MFStartup');
}

function shutdown() {
  if (!cached) return;
  try {
    cached.fn.mfShutdown();
  } catch {}
  try {
    cached.fn.coUninit();
  } catch {}
}

function openCamera({ targetW = 640, targetH = 480 } = {}) {
  const api = bind();
  const { G, fn, P, ptrSize, call, rel, chk } = api;
  const t0 = performance.now();
  const ea = [null];
  chk(fn.mfCreateAttributes(ea, 1), 'MFCreateAttributes');
  try {
    chk(call(ea[0], 24, P.setGUID, G.SOURCE_TYPE, G.VIDCAP), 'SetGUID(VIDCAP)');
  } catch (e) {
    rel(ea[0]);
    throw e;
  }
  const pp = [null],
    cnt = [0];
  try {
    chk(fn.mfEnum(ea[0], pp, cnt), 'MFEnumDeviceSources');
  } finally {
    rel(ea[0]);
  }
  if (!cnt[0] || !pp[0]) {
    if (pp[0]) fn.coFree(pp[0]);
    throw Object.assign(Error('No camera was found. Connect or enable a camera to use Camera mode.'), {
      code: 'camera_missing'
    });
  }
  const dev = k.decode(pp[0], 0, 'void *');
  for (let i = 1; i < cnt[0]; i++) rel(k.decode(pp[0], i * ptrSize, 'void *'));
  fn.coFree(pp[0]);

  let name = '';
  const namePtr = [null],
    nameLen = [0];
  if (call(dev, 13, P.getAllocStr, G.FRIENDLY_NAME, namePtr, nameLen) >= 0 && namePtr[0]) {
    try {
      name = k.decode(namePtr[0], 'char16_t', -1) || '';
    } finally {
      fn.coFree(namePtr[0]);
    }
  }

  const src = [null];
  const rdr = [null];
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    try {
      rel(rdr[0]);
    } catch {}
    try {
      if (src[0]) call(src[0], 12, P.shutdown);
    } catch {}
    try {
      rel(src[0]);
    } catch {}
    try {
      call(dev, 34, P.shutdown);
    } catch {}
    try {
      rel(dev);
    } catch {}
  };

  try {
    chk(call(dev, 33, P.activate, G.IID_MEDIA_SOURCE, src), 'Open camera');
    const ra = [null];
    chk(fn.mfCreateAttributes(ra, 1), 'MFCreateAttributes(reader)');
    try {
      chk(call(ra[0], 21, P.setU32, G.ENABLE_VIDEO_PROC, 1), 'Enable video processing');
      chk(fn.mfCreateReader(src[0], ra[0], rdr), 'Create camera reader');
    } finally {
      rel(ra[0]);
    }

    // Select the best native resolution near 640x480 before requesting RGB32 conversion.
    let best = null,
      bestScore = -1;
    for (let i = 0; i < 60; i++) {
      const mt = [null];
      if (call(rdr[0], 5, P.getNatMT, FIRST_VIDEO_STREAM, i, mt) < 0 || !mt[0]) break;
      const sz = [0n],
        fps = [0n];
      call(mt[0], 8, P.getU64, G.MT_FRAME_SIZE, sz);
      call(mt[0], 8, P.getU64, G.MT_FRAME_RATE, fps);
      const [w, h] = unpack64(sz[0]),
        [fnN, fnD] = unpack64(fps[0]);
      const rate = fnD ? fnN / fnD : 0;
      const sc = (w === targetW && h === targetH ? 1000 : 0) + (w >= 480 && w <= 800 ? 100 : 0) + rate;
      if (sc > bestScore) {
        rel(best);
        best = mt[0];
        bestScore = sc;
      } else rel(mt[0]);
    }
    if (best) {
      chk(call(rdr[0], 7, P.setCurMT, FIRST_VIDEO_STREAM, null, best), 'Select native camera format');
      rel(best);
    }
    const dmt = [null];
    chk(fn.mfCreateMediaType(dmt), 'MFCreateMediaType');
    try {
      chk(call(dmt[0], 24, P.setGUID, G.MT_MAJOR_TYPE, G.MT_VIDEO), 'Set video type');
      chk(call(dmt[0], 24, P.setGUID, G.MT_SUBTYPE, G.RGB32), 'Set RGB32 subtype');
      chk(call(rdr[0], 7, P.setCurMT, FIRST_VIDEO_STREAM, null, dmt[0]), 'Set RGB32 format');
    } finally {
      rel(dmt[0]);
    }

    const cmt = [null];
    chk(call(rdr[0], 6, P.getCurMT, FIRST_VIDEO_STREAM, cmt), 'Read camera format');
    let w, h, stride;
    try {
      const sz = [0n],
        st = [0];
      call(cmt[0], 8, P.getU64, G.MT_FRAME_SIZE, sz);
      const hrSt = call(cmt[0], 7, P.getU32, G.MT_DEFAULT_STRIDE, st);
      [w, h] = unpack64(sz[0]);
      stride = hrSt >= 0 ? st[0] | 0 : w * 4;
    } finally {
      rel(cmt[0]);
    }
    const frameBuf = new Uint8Array(w * h * 4);
    const openMs = +(performance.now() - t0).toFixed(1);

    return {
      name,
      w,
      h,
      stride,
      openMs,
      read() {
        if (closed) return null;
        for (let attempt = 0; attempt < 20; attempt++) {
          const ai = [0],
            sf = [0],
            ts = [0n],
            smp = [null];
          chk(call(rdr[0], 9, P.readSample, FIRST_VIDEO_STREAM, 0, ai, sf, ts, smp), 'Read camera frame');
          if (!smp[0]) continue;
          try {
            const buf = [null];
            chk(call(smp[0], 41, P.toContig, buf), 'Read camera buffer');
            try {
              const pd = [null],
                mx = [0],
                cl = [0];
              chk(call(buf[0], 3, P.lock, pd, mx, cl), 'Lock camera buffer');
              try {
                const view = new Uint8Array(k.view(pd[0], cl[0]));
                if (stride >= 0) {
                  frameBuf.set(view.subarray(0, Math.min(cl[0], frameBuf.length)));
                } else {
                  const absS = -stride;
                  for (let y = 0; y < h; y++) {
                    const sOff = (h - 1 - y) * absS;
                    frameBuf.set(view.subarray(sOff, sOff + w * 4), y * w * 4);
                  }
                }
                // Subsampled brightness & chroma stats (for black warm-up & hardware shutter detection).
                let rS = 0,
                  gS = 0,
                  bS = 0,
                  diffCh = 0,
                  maxV = 0,
                  n = 0;
                const step = Math.max(4, Math.floor(frameBuf.length / 4000) & ~3);
                for (let i = 0; i + 2 < frameBuf.length; i += step) {
                  const b = frameBuf[i],
                    g = frameBuf[i + 1],
                    r = frameBuf[i + 2];
                  bS += b;
                  gS += g;
                  rS += r;
                  diffCh += Math.abs(r - g) + Math.abs(g - b);
                  if (r > maxV) maxV = r;
                  if (g > maxV) maxV = g;
                  if (b > maxV) maxV = b;
                  n++;
                }
                return {
                  bgra: frameBuf,
                  meanLuma: n ? +((rS + gS + bS) / (3 * n)).toFixed(1) : 0,
                  meanChroma: n ? +(diffCh / n).toFixed(2) : 0,
                  maxVal: maxV
                };
              } finally {
                call(buf[0], 4, P.unlock);
              }
            } finally {
              rel(buf[0]);
            }
          } finally {
            rel(smp[0]);
          }
        }
        return null;
      },
      close: closeAll
    };
  } catch (error) {
    closeAll();
    throw error;
  }
}

module.exports = { startup, shutdown, openCamera, classifyHr };
