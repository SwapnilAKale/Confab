'use strict';
// Kokoro benchmark worker using Confab's exact sherpa-onnx-node path (src/speech.cjs).
// Measures Win32 PeakWorkingSetSize, cold load, streaming TTFA (first onProgress chunk), and total synthesis time.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const {performance} = require('node:perf_hooks');

const tSpawnAck = performance.now();
const powerThrottlingOff = require('../src/power.cjs').optOutOfPowerThrottling();

// Win32 PeakWorkingSetSize via koffi (already a Confab dependency).
let getMemoryMB = () => {
  const m = process.memoryUsage();
  return {workingSetMB: m.rss / 1048576, peakWorkingSetMB: m.rss / 1048576};
};
if (process.platform === 'win32') {
  try {
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const Counters = koffi.struct('BENCH_PROCESS_MEMORY_COUNTERS', {
      cb: 'uint32',
      PageFaultCount: 'uint32',
      PeakWorkingSetSize: 'uintptr_t',
      WorkingSetSize: 'uintptr_t',
      QuotaPeakPagedPoolUsage: 'uintptr_t',
      QuotaPagedPoolUsage: 'uintptr_t',
      QuotaPeakNonPagedPoolUsage: 'uintptr_t',
      QuotaNonPagedPoolUsage: 'uintptr_t',
      PagefileUsage: 'uintptr_t',
      PeakPagefileUsage: 'uintptr_t',
    });
    const GetCurrentProcess = kernel32.func('void* __stdcall GetCurrentProcess()');
    const K32GetProcessMemoryInfo = kernel32.func(
      'int __stdcall K32GetProcessMemoryInfo(void* Process, _Inout_ BENCH_PROCESS_MEMORY_COUNTERS* ppsmemCounters, uint32 cb)'
    );
    const cb = koffi.sizeof(Counters);
    getMemoryMB = () => {
      const c = {
        cb,
        PageFaultCount: 0,
        PeakWorkingSetSize: 0,
        WorkingSetSize: 0,
        QuotaPeakPagedPoolUsage: 0,
        QuotaPagedPoolUsage: 0,
        QuotaPeakNonPagedPoolUsage: 0,
        QuotaNonPagedPoolUsage: 0,
        PagefileUsage: 0,
        PeakPagefileUsage: 0,
      };
      if (K32GetProcessMemoryInfo(GetCurrentProcess(), c, cb)) {
        return {
          workingSetMB: Number(c.WorkingSetSize) / 1048576,
          peakWorkingSetMB: Number(c.PeakWorkingSetSize) / 1048576,
        };
      }
      const m = process.memoryUsage();
      return {workingSetMB: m.rss / 1048576, peakWorkingSetMB: m.rss / 1048576};
    };
  } catch {}
}

function writeWav16(filePath, samples, rate) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  }
  fs.writeFileSync(filePath, data);
}

const modelRoot = path.resolve(process.argv[2] || path.join(__dirname, '..', 'assets', 'models'));
const threads = Number(process.argv[3]) || 6;

const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n');
emit({type: 'spawned', powerThrottlingOff, pid: process.pid});

const tLoad0 = performance.now();
const {createTTS, sherpa} = require('../src/speech.cjs');
const tts = createTTS(modelRoot, threads);
const loadMs = performance.now() - tLoad0;
const loadMem = getMemoryMB();

emit({
  type: 'ready',
  powerThrottlingOff,
  threads,
  sampleRate: tts.sampleRate || 24000,
  loadMs,
  sinceStartMs: performance.now() - tSpawnAck,
  ...loadMem,
});

const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
let queue = Promise.resolve();

rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  queue = queue.then(async () => {
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (e) {
      emit({type: 'error', message: 'Invalid JSON: ' + e.message});
      return;
    }
    if (req.type === 'close') {
      rl.close();
      process.exit(0);
    }
    if (req.type === 'mem') {
      emit({type: 'mem', id: req.id, ...getMemoryMB()});
      return;
    }
    if (req.type === 'speak') {
      try {
        const t0 = performance.now();
        let ttfaMs = null;
        let chunks = 0;
        const audio = await tts.generateAsync({
          text: req.text,
          generationConfig: new sherpa.GenerationConfig({sid: 3, speed: 1.0, silenceScale: 0.2}),
          onProgress: chunk => {
            chunks++;
            if (ttfaMs === null && chunk?.samples?.length) {
              ttfaMs = performance.now() - t0;
            }
          },
        });
        const totalMs = performance.now() - t0;
        if (ttfaMs === null) ttfaMs = totalMs;
        const sampleRate = audio.sampleRate || tts.sampleRate || 24000;
        const nSamples = audio.samples.length;
        const audioSec = nSamples / sampleRate;
        if (req.saveWav) {
          writeWav16(req.saveWav, audio.samples, sampleRate);
        }
        emit({
          type: 'done',
          id: req.id,
          ttfaMs,
          totalMs,
          audioSec,
          rtf: audioSec > 0 ? (totalMs / 1000) / audioSec : 0,
          nSamples,
          sampleRate,
          chunks,
          ...getMemoryMB(),
        });
      } catch (e) {
        emit({type: 'error', id: req.id, message: e.message || String(e)});
      }
    }
  });
});
