'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events');
const { PcController } = require('../src/pc/controller.cjs');
async function fixture(t) {
  const input = new EventEmitter(),
    audio = new EventEmitter(),
    state = { saved: [], notices: [], clipboard: [], pastes: [], played: [], cues: [] };
  Object.assign(input, {
    ready: Promise.resolve({}),
    api: { setClipboard: s => state.clipboard.push(s) },
    request: async () => {},
    close() {},
    insert: async (text, auto) => {
      state.pastes.push({ text, auto });
      return { status: 'inserted', clipboardRestored: true };
    }
  });
  Object.assign(audio, {
    probe: async () => {},
    cue: async start => state.cues.push(start),
    start(fn) {
      state.capture = fn;
    },
    stop() {},
    stopPlayback() {},
    close: async () => {},
    playWav: async wav => state.played.push(wav)
  });
  const engine = {
    warmup: async () => {},
    start: async (id, emit) => {
      state.id = id;
      state.emit = emit;
    },
    audio: (id, pcm) => (state.pcm = pcm),
    end() {},
    cancel() {},
    close() {},
    synthesize: async (text, { onChunk }) => {
      state.spoken = text;
      onChunk(Buffer.from('wav'));
      return [];
    }
  };
  const c = new PcController({
    input,
    audio,
    engine,
    notify: {
      failure: s => {
        state.notices.push(s);
        return true;
      },
      close() {}
    },
    saveDraft: s => state.saved.push(s),
    clearDraft: s => (state.cleared = s)
  });
  await c.ready();
  t.after(() => c.close());
  return { c, input, audio, engine, state };
}
test('native capture delivers audio and exact transcript without Enter; verified paste clears only that draft', async t => {
  const { c, state } = await fixture(t);
  await c.startCapture();
  state.capture(Buffer.from([0, 1]));
  await c.endCapture();
  c.endedAt = 0;
  state.emit({ type: 'final', text: 'Hello from native audio.' });
  await c.finish(c.capture);
  assert.deepEqual(state.pastes, [{ text: 'Hello from native audio.', auto: false }]);
  assert.equal(state.cleared, 'Hello from native audio.');
  assert.deepEqual(state.cues, [true, false]);
  assert.equal(c.state, 'ready');
  assert.equal(c.metrics.frames, 1);
});
for (const reason of ['focus_changed', 'desktop_unavailable', 'typing_active'])
  test(reason + ' retains clipboard draft, notifies, and never retries insertion', async t => {
    const { c, state, input } = await fixture(t);
    let attempts = 0;
    input.insert = async () => {
      attempts++;
      return { status: 'rejected', reason };
    };
    await c.startCapture();
    await c.endCapture();
    c.endedAt = 0;
    state.emit({ type: 'final', text: 'Retained draft.' });
    await c.finish(c.capture);
    assert.equal(attempts, 1);
    assert.deepEqual(state.clipboard, ['Retained draft.']);
    assert.match(state.notices[0], /(not inserted|Not pasted).*clipboard/);
    assert.equal(state.cleared, undefined);
  });
test('a paste into a terminal that cannot be read back counts as pasted: no warning, no error cue, no refusal', async t => {
  const { c, state, input } = await fixture(t);
  input.insert = async () => ({ status: 'inserted', submitted: false, verified: false, reason: 'box_unreadable' });
  await c.startCapture();
  await c.endCapture();
  c.endedAt = 0;
  state.emit({ type: 'final', text: 'Terminal draft.' });
  await c.finish(c.capture);
  assert.deepEqual(state.notices, []);
  assert.deepEqual(state.cues, [true, false], 'start and stop cues only');
  assert.equal(c.lastRefusal, undefined);
  assert.equal(state.cleared, 'Terminal draft.');
  assert.equal(c.metrics.insertions, 1);
  assert.equal(c.state, 'ready');
});
test('uncertain paste warns to check target and does not assert no insertion', async t => {
  const { c, state, input } = await fixture(t);
  input.insert = async () => ({ status: 'uncertain' });
  await c.startCapture();
  await c.endCapture();
  c.endedAt = 0;
  state.emit({ type: 'final', text: 'Draft.' });
  await c.finish(c.capture);
  assert.match(state.notices[0], /could not be verified/);
});
test('plain reply uses shared synthesis and native output; code and paths are said in a short form', async t => {
  const { c, state } = await fixture(t);
  assert.equal(c.reply('Your task is finished.'), true);
  await c.speech;
  assert.equal(state.spoken, 'Your task is finished.');
  assert.equal(state.played.length, 1);
  assert.equal(c.reply('const answer = 7;'), true);
  await c.speech;
  assert.equal(state.spoken, 'The reply is on screen.');
  assert.equal(c.reply('C:\\private\\file.json'), true);
  await c.speech;
  assert.equal(state.spoken, 'file dot json');
  assert.equal(c.reply('   '), false, 'only an empty reply stays silent');
  assert.equal(c.metrics.played, 3);
});
test('starting dictation cancels a queued reply before playback', async t => {
  const { c, state } = await fixture(t);
  c.reply('This should not play.');
  await c.startCapture();
  await c.speech;
  assert.equal(state.played.length, 0);
});
test('reply playback failure produces an actionable notification', async t => {
  const { c, state, audio } = await fixture(t);
  audio.playWav = async () => {
    throw Error('device removed');
  };
  c.reply('Hello.');
  await c.speech;
  assert.match(state.notices[0], /read-aloud failed/);
});
test('shutdown closes input, microphone, playback and engine', async t => {
  const { c, input, engine, audio } = await fixture(t),
    closed = [];
  input.close = () => closed.push('input');
  engine.close = () => closed.push('engine');
  audio.close = async () => closed.push('audio');
  await c.close();
  assert.deepEqual(closed, ['input', 'engine', 'audio']);
  assert.equal(c.state, 'stopping');
});

test('playback status distinguishes cancellation, suppression and completed speech', async t => {
  const { c } = await fixture(t);
  c.reply('First reply.');
  c.cancelSpeech();
  await c.speech;
  assert.equal(c.status().lastSpeech.state, 'cancelled');
  c.reply('   ');
  assert.equal(c.status().lastSpeech.state, 'suppressed');
  c.reply('This is spoken.');
  await c.speech;
  assert.equal(c.status().lastSpeech.state, 'completed');
});
test('fully silent microphone is diagnosed separately from audible but unrecognized audio', async t => {
  const { c, state } = await fixture(t);
  await c.startCapture();
  state.capture(Buffer.alloc(32));
  await c.endCapture();
  c.endedAt = 0;
  await c.finish(c.capture);
  assert.equal(c.lastCapture.peak, 0);
  assert.match(state.notices.at(-1), /silent audio/);
});

test('resident barge-in stops active playback and begins capture on the existing path', async t => {
  const { c, audio, state } = await fixture(t);
  let release, started;
  const playing = new Promise(r => (started = r));
  audio.playWav = () => {
    started();
    return new Promise(r => (release = r));
  };
  audio.stopPlayback = () => {
    state.stopped = true;
    release?.();
  };
  c.reply('This is the audible reply.');
  await playing;
  assert.equal(c.lastSpeech.state, 'playing');
  await c.startCapture();
  assert.equal(state.stopped, true);
  assert.equal(c.state, 'recording');
  assert.equal(typeof state.capture, 'function');
  await c.speech;
  assert.equal(c.metrics.played, 0);
});
test('resident mute cancels active playback and suppresses later replies without loading models', async t => {
  const { c, audio, state } = await fixture(t);
  let release, started;
  const playing = new Promise(r => (started = r));
  audio.playWav = () => {
    started();
    return new Promise(r => (release = r));
  };
  audio.stopPlayback = () => release?.();
  c.reply('An audible answer.');
  await playing;
  c.setReadAloud(false);
  await c.speech;
  assert.equal(c.reply('This must be silent.'), false);
  assert.equal(state.spoken, 'An audible answer.');
  c.setReadAloud(true);
  audio.playWav = async () => {};
  assert.equal(c.reply('Read aloud resumed.'), true);
  await c.speech;
  assert.equal(c.metrics.played, 1);
});
