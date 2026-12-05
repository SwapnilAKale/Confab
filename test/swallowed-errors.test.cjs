'use strict';
// Task 5: error handlers that swallow a failure the user or a developer can never find out about.
// One test per problem found in the audit; each also checks that nothing changes when nothing fails.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events');
const path = require('node:path'),
  { Worker } = require('node:worker_threads');
const { PcController } = require('../src/pc/controller.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));

function wav(samples, rate = 24000) {
  const data = Buffer.alloc(samples * 2, 1),
    h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
async function controller(t, synthesize) {
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    request: async () => {},
    insert: async () => ({ status: 'inserted' }),
    close() {},
    api: { setClipboard() {} }
  });
  const played = [];
  const audio = new EventEmitter();
  Object.assign(audio, {
    probe: async () => {},
    cue: async () => {},
    loadingCue: async () => {},
    start() {},
    stop() {},
    stopPlayback() {},
    playWav: async w => {
      played.push(w);
    },
    close: async () => {},
    stream() {
      return { write: pcm => played.push(pcm), end: async () => {} };
    }
  });
  const engine = {
    warmup: async () => {},
    start: async () => {},
    audio() {},
    end() {},
    cancel() {},
    close() {},
    synthesize
  };
  const failures = [];
  const c = new PcController({
    engine,
    audio,
    input,
    notify: {
      failure(m) {
        failures.push(m);
        return true;
      },
      close: async () => {}
    },
    saveDraft() {},
    clearDraft() {}
  });
  await c.ready();
  t.after(() => c.close());
  return { c, failures, played };
}
// The failure is visible if the user gets a notification, or /health shows it (status().lastError or lastSpeech).
function reported(c, failures) {
  const s = c.status();
  return failures.length > 0 || !!s.lastError || s.lastSpeech?.state === 'failed';
}

// src/pc/controller.cjs previewVoice: `.catch(()=>{})`. The Voice window's Preview button gets {ok:true} back at once;
// if synthesis or playback then fails (missing/damaged voice model, audio device error), the user hears nothing and
// nothing anywhere records why.
test('voice preview failure is reported (controller.previewVoice swallowed synthesis/playback errors)', async t => {
  // Nothing fails: no report.
  const ok = await controller(t, async (text, o) => {
    o.onChunk(wav(2400));
    return [];
  });
  assert.equal(ok.c.previewVoice({ text: 'Sample.' }), true);
  await ok.c.speech;
  assert.ok(ok.played.length > 0, 'a working preview plays');
  assert.equal(reported(ok.c, ok.failures), false, 'a working preview reports nothing');
  // Synthesis fails: the user is told (notification) or /health shows it.
  const bad = await controller(t, async () => {
    throw Error('test: voice model could not be loaded');
  });
  assert.equal(bad.c.previewVoice({ text: 'Sample.' }), true);
  await bad.c.speech;
  await wait(10);
  assert.equal(
    reported(bad.c, bad.failures),
    true,
    'a failed preview must reach controller.failure(...) or status().lastSpeech'
  );
});

test('voice preview stopped by the user is not reported as a failure', async t => {
  let release;
  const s = await controller(
    t,
    (text, o) =>
      new Promise(r => {
        release = () => {
          o.onChunk(wav(2400));
          r([]);
        };
      })
  );
  s.c.previewVoice({ text: 'Sample.' });
  await wait(5);
  s.c.previewVoice({ stop: true });
  release?.();
  await s.c.speech;
  await wait(10);
  assert.equal(reported(s.c, s.failures), false, 'cancelling a preview is not a failure');
});

// src/pc/windows-tray-worker.cjs: `try{badge=new Badge()}catch{}`. If the status badge window cannot be created, the
// badge (the on-screen recording/reading indicator, on by default) never appears, and no log, notification or
// /health field says so. Required: the worker reports it through an existing path (the tray's own failure
// notification, or stderr, which the installed resident writes to resident-error.log) and keeps the tray running;
// it must not post {type:'error'}, which makes the resident quit.
function runTrayWorker(badgeThrows) {
  const worker = path.join(__dirname, '..', 'src', 'pc', 'windows-tray-worker.cjs');
  const code = `
  const Module=require('node:module'),{parentPort}=require('node:worker_threads'),orig=Module._load;
  Module._load=function(request,parent,isMain){
   if(/windows-tray-native\\.cjs$/.test(request))return {NativeTray:class{constructor(){}pump(){}update(){}info(){}close(){}failure(m){parentPort.postMessage({type:'test:tray-failure',message:String(m)});}}};
   if(/windows-badge-native\\.cjs$/.test(request))return {Badge:class{constructor(){if(${badgeThrows})throw Error('test: badge window could not be created');}tick(){}set(){}setEnabled(){}close(){}}};
   return orig.apply(this,arguments);
  };
  require(${JSON.stringify(worker)});
 `;
  return new Promise((resolve, reject) => {
    const w = new Worker(code, { eval: true, stderr: true, stdout: true });
    const messages = [];
    let stderr = '';
    w.stderr.on('data', d => {
      stderr += d;
    });
    w.on('message', m => messages.push(m));
    w.on('error', reject);
    setTimeout(() => {
      w.postMessage({ type: 'close' });
      setTimeout(() => {
        w.terminate().then(() => resolve({ messages, stderr }));
      }, 300);
    }, 700);
  });
}
test('status badge that cannot be created is reported (windows-tray-worker swallowed the Badge constructor error)', async () => {
  const fine = await runTrayWorker(false);
  assert.ok(
    fine.messages.some(m => m.type === 'ready'),
    'tray worker starts'
  );
  assert.equal(
    fine.messages.some(m => m.type === 'test:tray-failure'),
    false,
    'no notification when the badge works'
  );
  assert.doesNotMatch(fine.stderr, /badge/i, 'nothing on stderr when the badge works');
  const broken = await runTrayWorker(true);
  assert.ok(
    broken.messages.some(m => m.type === 'ready'),
    'the tray still starts without a badge'
  );
  assert.equal(
    broken.messages.some(m => m.type === 'error'),
    false,
    'a badge failure must not post {type:"error"} (the resident would quit)'
  );
  const notified = broken.messages.some(m => m.type === 'test:tray-failure' && /badge/i.test(m.message));
  assert.ok(
    notified || /badge/i.test(broken.stderr),
    'the badge failure must be reported (tray notification or stderr); got messages ' +
      JSON.stringify(broken.messages) +
      ' stderr ' +
      JSON.stringify(broken.stderr)
  );
});
