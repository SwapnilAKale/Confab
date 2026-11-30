'use strict';
// Experimental nano-edge-tts (ONNX) synthesizer behind tts_engine = "nano".
// Runs one persistent local Python worker with HF_HUB_OFFLINE=1 and PYTHONUTF8=1; no PyTorch.
const path = require('node:path');
const {spawn} = require('node:child_process');
const {AudioCache, speechChunks} = require('./playback.cjs');

function wave(samples, rate) {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + i * 2);
  }
  return data;
}

class NanoOnnxSynthesizer {
  constructor({
    modelRoot = path.resolve(__dirname, '../assets/models'),
    modelDir,
    threads = 6,
    voice = 'af_heart',
    speed = 1.0,
    python = process.env.CONFAB_PYTHON || 'python',
  } = {}) {
    this.modelDir = modelDir || path.join(modelRoot, 'nano-edge-tts-standalone');
    this.threads = Math.max(1, Number(threads) || 6);
    this.voice = voice;
    this.speed = Number(speed) || 1.0;
    this.python = python;
    this.child = null;
    this.readyPromise = null;
    this.powerThrottlingOff = undefined;
    this.loadInfo = null;
    this.pending = null;
    this.nextId = 0;
    this.closed = false;
    this.audioCache = new AudioCache(16 * 1024 * 1024);
    this._buf = Buffer.alloc(0);
    this._expect = null;
  }

  warmup() {
    if (this.closed) return Promise.reject(Error('Nano TTS synthesizer is closed.'));
    if (this.readyPromise) return this.readyPromise;
    const workerScript = path.resolve(__dirname, 'nano-tts-worker.py');
    const child = spawn(
      this.python,
      ['-u', workerScript, this.modelDir, String(this.threads), this.voice],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HF_HUB_OFFLINE: '1',
          TRANSFORMERS_OFFLINE: '1',
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        },
      }
    );
    this.child = child;
    this._buf = Buffer.alloc(0);
    this._expect = null;
    let stderrTail = '';
    child.stderr.on('data', chunk => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill(); } catch {}
          reject(Error('Nano TTS worker startup timed out.'));
        }
      }, 90000);

      const fail = err => {
        clearTimeout(timer);
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
        if (this.pending) {
          const job = this.pending;
          this.pending = null;
          job.reject(err);
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      child.on('error', err => fail(Error('Nano TTS worker failed to start: ' + err.message)));
      child.on('exit', code => {
        const detail = stderrTail.trim() ? ' (' + stderrTail.trim().split(/\r?\n/).at(-1) + ')' : '';
        fail(Error('Nano TTS worker exited with code ' + code + detail));
      });

      const handleMessage = (msg, pcmBytes) => {
        if (msg.type === 'ready' && !settled) {
          settled = true;
          clearTimeout(timer);
          this.powerThrottlingOff = msg.powerThrottlingOff === true;
          this.loadInfo = msg;
          resolve(child);
          return;
        }
        if (!this.pending) return;
        if (msg.type === 'audio' && msg.id === this.pending.id) {
          const job = this.pending;
          this.pending = null;
          const samples = new Float32Array(
            pcmBytes.buffer,
            pcmBytes.byteOffset,
            Math.floor(pcmBytes.byteLength / 4)
          );
          job.resolve({
            samples: Float32Array.from(samples),
            sampleRate: msg.sampleRate || 24000,
            synthesisMs: msg.synthesisMs,
          });
        } else if (msg.type === 'error') {
          const job = this.pending;
          this.pending = null;
          job.reject(Error(msg.message || 'Nano TTS synthesis failed.'));
        }
      };

      const drain = () => {
        while (true) {
          if (this._expect) {
            if (this._buf.length < this._expect.bytes) return;
            const pcm = this._buf.subarray(0, this._expect.bytes);
            const msg = this._expect.msg;
            this._buf = this._buf.subarray(this._expect.bytes);
            this._expect = null;
            handleMessage(msg, pcm);
            continue;
          }
          const nl = this._buf.indexOf(0x0a);
          if (nl < 0) return;
          const line = this._buf.subarray(0, nl).toString('utf8').trim();
          this._buf = this._buf.subarray(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (e) {
            fail(Error('Malformed Nano TTS worker output: ' + line.slice(0, 120)));
            return;
          }
          if (msg.type === 'audio' && msg.nSamples > 0) {
            this._expect = {msg, bytes: msg.nSamples * 4};
          } else {
            handleMessage(msg, Buffer.alloc(0));
          }
        }
      };

      child.stdout.on('data', chunk => {
        this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
        drain();
      });
    });

    return this.readyPromise;
  }

  async _speakOne(text) {
    const child = await this.warmup();
    const id = String(++this.nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.id === id) this.pending = null;
        try { child.kill(); } catch {}
        reject(Error('Nano TTS synthesis timed out.'));
      }, 60000);
      this.pending = {
        id,
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      };
      child.stdin.write(JSON.stringify({
        type: 'speak',
        id,
        text,
        voice: this.voice,
        speed: this.speed,
      }) + '\n');
    });
  }

  async synthesize(text, {onChunk, isCancelled = () => false, partLimit = 40} = {}) {
    if (isCancelled()) return [];
    const result = [];
    const deliver = audio => {
      if (isCancelled()) return;
      const samples = audio.samples;
      for (let offset = 0; offset < samples.length; offset += 48000) {
        const chunk = wave(samples.subarray(offset, offset + 48000), audio.sampleRate);
        if (onChunk) onChunk(chunk);
        else result.push(chunk);
      }
    };
    for (const part of speechChunks(text, partLimit)) {
      if (isCancelled()) break;
      let audio = this.audioCache.get(part);
      if (!audio) {
        audio = await this._speakOne(part);
        this.audioCache.put(part, audio);
      }
      if (isCancelled()) break;
      deliver(audio);
    }
    return result;
  }

  close() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    if (this.pending) {
      const job = this.pending;
      this.pending = null;
      job.reject(Error('Nano TTS synthesizer closed.'));
    }
    if (child) {
      try { child.stdin.end('{"type":"close"}\n'); } catch {}
      try { child.kill(); } catch {}
    }
  }
}

function createNanoSynthesizer(options = {}) {
  return new NanoOnnxSynthesizer(options);
}

module.exports = {NanoOnnxSynthesizer, createNanoSynthesizer};
