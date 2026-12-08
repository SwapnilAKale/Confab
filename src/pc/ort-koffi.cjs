'use strict';
// Minimal ONNX Runtime C API wrapper via koffi using sherpa-onnx's bundled onnxruntime.dll (no new native binaries).
// Uses ORT_API_VERSION 17 (stable C ABI across ORT 1.17+ including 1.28.2).
const path = require('node:path');
const fs = require('node:fs');
const k = require('koffi');

const ORT_API_VERSION = 17;
let cached = null;

function resolveOrtDll() {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'node_modules', 'sherpa-onnx-win-x64', 'onnxruntime.dll'),
    path.resolve(process.cwd(), 'node_modules', 'sherpa-onnx-win-x64', 'onnxruntime.dll')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw Error('Could not find onnxruntime.dll in node_modules/sherpa-onnx-win-x64.');
}

function bind() {
  if (cached) return cached;
  const ort = k.load(resolveOrtDll());
  const OrtApiBase = k.struct('CONFAB_OrtApiBase', {
    GetApi: 'void *',
    GetVersionString: 'void *'
  });
  const getApiBase = ort.func('CONFAB_OrtApiBase* __cdecl OrtGetApiBase()');
  const pGetApi = k.proto('void* __stdcall CONFAB_ORT_GetApi(uint32 version)');
  const pGetVer = k.proto('const char* __stdcall CONFAB_ORT_GetVer()');
  const P = {
    GetErrorMessage: k.proto('const char* __stdcall CONFAB_ORT_GetErrMsg(void *status)'),
    CreateEnv: k.proto('void* __stdcall CONFAB_ORT_CreateEnv(int level, str logid, _Out_ void **out)'),
    CreateSession: k.proto(
      'void* __stdcall CONFAB_ORT_CreateSession(void *env, str16 path, void *opts, _Out_ void **out)'
    ),
    Run: k.proto(
      'void* __stdcall CONFAB_ORT_Run(void *sess, void *runOpts, str *inNames, void **inputs, size_t inLen, str *outNames, size_t outLen, _Inout_ void **outputs)'
    ),
    CreateSessionOptions: k.proto('void* __stdcall CONFAB_ORT_CreateSessOpts(_Out_ void **out)'),
    SetGraphOpt: k.proto('void* __stdcall CONFAB_ORT_SetGraphOpt(void *opts, int level)'),
    SetIntraThreads: k.proto('void* __stdcall CONFAB_ORT_SetIntra(void *opts, int n)'),
    SetInterThreads: k.proto('void* __stdcall CONFAB_ORT_SetInter(void *opts, int n)'),
    GetInputCount: k.proto('void* __stdcall CONFAB_ORT_GetInCount(void *sess, _Out_ size_t *out)'),
    GetOutputCount: k.proto('void* __stdcall CONFAB_ORT_GetOutCount(void *sess, _Out_ size_t *out)'),
    GetInputName: k.proto(
      'void* __stdcall CONFAB_ORT_GetInName(void *sess, size_t idx, void *alloc, _Out_ void **out)'
    ),
    GetOutputName: k.proto(
      'void* __stdcall CONFAB_ORT_GetOutName(void *sess, size_t idx, void *alloc, _Out_ void **out)'
    ),
    CreateTensorWithData: k.proto(
      'void* __stdcall CONFAB_ORT_CreateTensorWithData(void *memInfo, void *data, size_t dataLen, int64 *shape, size_t shapeLen, int elemType, _Out_ void **out)'
    ),
    GetTensorMutableData: k.proto('void* __stdcall CONFAB_ORT_GetTensorData(void *val, _Out_ void **out)'),
    GetDimsCount: k.proto('void* __stdcall CONFAB_ORT_GetDimsCount(void *info, _Out_ size_t *out)'),
    GetDims: k.proto('void* __stdcall CONFAB_ORT_GetDims(void *info, _Out_ int64 *dims, size_t len)'),
    GetElemCount: k.proto('void* __stdcall CONFAB_ORT_GetElemCount(void *info, _Out_ size_t *out)'),
    GetTensorTypeAndShape: k.proto('void* __stdcall CONFAB_ORT_GetTypeAndShape(void *val, _Out_ void **out)'),
    CreateCpuMemInfo: k.proto(
      'void* __stdcall CONFAB_ORT_CreateCpuMemInfo(int allocType, int memType, _Out_ void **out)'
    ),
    AllocatorFree: k.proto('void* __stdcall CONFAB_ORT_AllocFree(void *alloc, void *ptr)'),
    GetDefaultAlloc: k.proto('void* __stdcall CONFAB_ORT_GetDefaultAlloc(_Out_ void **out)'),
    Release: k.proto('void __stdcall CONFAB_ORT_Release(void *ptr)')
  };
  const ptrSize = k.sizeof('void *');
  const base = k.decode(getApiBase(), OrtApiBase);
  const version = k.call(base.GetVersionString, pGetVer);
  const apiPtr = k.call(base.GetApi, pGetApi, ORT_API_VERSION);
  if (!apiPtr) throw Error('OrtApiBase::GetApi(' + ORT_API_VERSION + ') returned null.');
  const callApi = (idx, proto, ...args) => k.call(k.decode(apiPtr, idx * ptrSize, 'void *'), proto, ...args);
  const check = (status, label) => {
    if (!status) return;
    const msg = callApi(2, P.GetErrorMessage, status);
    callApi(93, P.Release, status);
    throw Error('ONNX Runtime ' + label + ' failed: ' + msg);
  };
  // Keep `ort` referenced in `cached` so V8 GC never unloads onnxruntime.dll while apiPtr is in use.
  cached = { ort, P, callApi, check, version };
  return cached;
}

class OrtRuntime {
  constructor(logId = 'confab-camera') {
    const api = (this.api = bind());
    const env = [null];
    api.check(api.callApi(3, api.P.CreateEnv, 3, logId, env), 'CreateEnv');
    this.env = env[0];
    const mem = [null];
    api.check(api.callApi(69, api.P.CreateCpuMemInfo, 1, 0, mem), 'CreateCpuMemoryInfo');
    this.memInfo = mem[0];
    const alloc = [null];
    api.check(api.callApi(78, api.P.GetDefaultAlloc, alloc), 'GetAllocatorWithDefaultOptions');
    this.allocator = alloc[0];
  }
  loadModel(modelPath, { intraThreads = 1, interThreads = 1 } = {}) {
    const api = this.api;
    const opts = [null];
    api.check(api.callApi(10, api.P.CreateSessionOptions, opts), 'CreateSessionOptions');
    try {
      api.check(api.callApi(23, api.P.SetGraphOpt, opts[0], 99), 'SetSessionGraphOptimizationLevel');
      api.check(api.callApi(24, api.P.SetIntraThreads, opts[0], intraThreads), 'SetIntraOpNumThreads');
      api.check(api.callApi(25, api.P.SetInterThreads, opts[0], interThreads), 'SetInterOpNumThreads');
      const sess = [null];
      api.check(api.callApi(7, api.P.CreateSession, this.env, path.resolve(modelPath), opts[0], sess), 'CreateSession');
      return new OrtSession(this, sess[0]);
    } finally {
      api.callApi(100, api.P.Release, opts[0]);
    }
  }
  close() {
    const api = this.api;
    if (this.memInfo) {
      api.callApi(94, api.P.Release, this.memInfo);
      this.memInfo = null;
    }
    if (this.env) {
      api.callApi(92, api.P.Release, this.env);
      this.env = null;
    }
  }
}

class OrtSession {
  constructor(rt, handle) {
    this.rt = rt;
    this.api = rt.api;
    this.handle = handle;
    this.inNames = this._names(true);
    this.outNames = this._names(false);
  }
  _names(isInput) {
    const api = this.api;
    const count = [0];
    api.check(
      api.callApi(isInput ? 30 : 31, isInput ? api.P.GetInputCount : api.P.GetOutputCount, this.handle, count),
      isInput ? 'SessionGetInputCount' : 'SessionGetOutputCount'
    );
    const names = [];
    for (let i = 0; i < count[0]; i++) {
      const ptr = [null];
      api.check(
        api.callApi(
          isInput ? 36 : 37,
          isInput ? api.P.GetInputName : api.P.GetOutputName,
          this.handle,
          i,
          this.rt.allocator,
          ptr
        ),
        isInput ? 'SessionGetInputName' : 'SessionGetOutputName'
      );
      names.push(k.decode(ptr[0], 'char', -1));
      api.callApi(76, api.P.AllocatorFree, this.rt.allocator, ptr[0]);
    }
    return names;
  }
  run(inputSpecs) {
    const api = this.api;
    const inVals = [];
    try {
      for (const spec of inputSpecs) {
        const shape64 = BigInt64Array.from(spec.shape, BigInt);
        const val = [null];
        api.check(
          api.callApi(
            49,
            api.P.CreateTensorWithData,
            this.rt.memInfo,
            spec.data,
            spec.data.byteLength,
            shape64,
            shape64.length,
            1,
            val
          ),
          'CreateTensorWithDataAsOrtValue'
        );
        inVals.push(val[0]);
      }
      const outVals = new Array(this.outNames.length).fill(null);
      api.check(
        api.callApi(
          9,
          api.P.Run,
          this.handle,
          null,
          this.inNames,
          inVals,
          inVals.length,
          this.outNames,
          this.outNames.length,
          outVals
        ),
        'Run'
      );
      const results = {};
      try {
        for (let i = 0; i < outVals.length; i++) {
          const ov = outVals[i];
          const shapeInfo = [null];
          api.check(api.callApi(65, api.P.GetTensorTypeAndShape, ov, shapeInfo), 'GetTensorTypeAndShape');
          const count = [0];
          let dims = [];
          try {
            api.check(api.callApi(64, api.P.GetElemCount, shapeInfo[0], count), 'GetTensorShapeElementCount');
            const ndim = [0];
            api.check(api.callApi(61, api.P.GetDimsCount, shapeInfo[0], ndim), 'GetDimensionsCount');
            const dimBuf = new BigInt64Array(ndim[0]);
            api.check(api.callApi(62, api.P.GetDims, shapeInfo[0], dimBuf, ndim[0]), 'GetDimensions');
            dims = Array.from(dimBuf, d => Number(d));
          } finally {
            api.callApi(99, api.P.Release, shapeInfo[0]);
          }
          const dataPtr = [null];
          api.check(api.callApi(51, api.P.GetTensorMutableData, ov, dataPtr), 'GetTensorMutableData');
          const copy = new Float32Array(count[0]);
          copy.set(new Float32Array(k.view(dataPtr[0], count[0] * 4)));
          results[this.outNames[i]] = { dims, data: copy };
        }
      } finally {
        for (const ov of outVals) if (ov) api.callApi(96, api.P.Release, ov);
      }
      return results;
    } finally {
      for (const iv of inVals) if (iv) api.callApi(96, api.P.Release, iv);
    }
  }
  close() {
    if (this.handle) {
      this.api.callApi(95, this.api.P.Release, this.handle);
      this.handle = null;
    }
  }
}

module.exports = { OrtRuntime, resolveOrtDll };
