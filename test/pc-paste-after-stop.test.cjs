'use strict';
// A dictation pastes once the stop hotkey's keys are released (at most 800 ms after the stop), and skips the paste's
// wait for typing in the box when no key went down after that.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events');
const { WindowsTextInput } = require('../src/input/windows-text.cjs'),
  { PcController } = require('../src/pc/controller.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));

// Input: a fake Windows API whose held keys the test sets, and a box whose reads are counted.
async function pasteInput(t) {
  const keys = { down: false };
  const box = { value: '', reads: 0 };
  const waits = [];
  let clipboard = '',
    sequence = 1;
  const api = {
    foreground: () => 'w1',
    unlocked: () => true,
    keysDown: () => keys.down,
    registerHotkeys: d => Object.keys(d).map(() => true),
    unregisterHotkeys() {},
    pollHotkeys: () => [],
    saveClipboard: () => [],
    setClipboard: text => {
      clipboard = text;
      return ++sequence;
    },
    clipboardUnchanged: s => s === sequence,
    paste: () => {
      box.value += clipboard;
      return true;
    },
    restoreClipboard: () => true,
    releaseClipboard() {},
    close() {}
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: async () => {
      box.reads++;
      return { status: 'editable', window: 'w1', runtimeId: 'r1', value: box.value, processId: 1 };
    },
    close() {}
  };
  const input = new WindowsTextInput({
    api,
    accessibility,
    talkback: true,
    immediate: true,
    restoreClipboard: true,
    wait: async ms => {
      waits.push(ms);
    }
  });
  t.after(() => input.close());
  await input.ready;
  return { input, keys, box, waits };
}

test('a quiet paste skips the 250 ms typing wait and the second read of the box; every other check stays', async t => {
  const { input, keys, box, waits } = await pasteInput(t);
  await input.arm();
  let reads = box.reads;
  const full = await input.insert('First words.', false);
  assert.equal(full.status, 'inserted');
  assert.ok(waits.includes(250), 'the full check waits 250 ms for typing');
  const fullReads = box.reads - reads;
  waits.length = 0;
  reads = box.reads;
  const quiet = await input.insert('Second words.', false, { quiet: true });
  assert.equal(quiet.status, 'inserted');
  assert.ok(!waits.includes(250), 'no typing wait');
  assert.equal(box.reads - reads, fullReads - 1, 'one box read fewer: the read after the wait');
  assert.equal(box.value, 'First words.Second words.');
  keys.down = true;
  assert.deepEqual(
    await input.insert('Held.', false, { quiet: true }),
    { status: 'rejected', reason: 'typing_active' },
    'a key held at paste time still refuses a quiet paste'
  );
});

test('the key watch after a stop: released once all keys are up, no longer quiet after any later press', async t => {
  const { input, keys } = await pasteInput(t);
  keys.down = true;
  input.watchKeysAfterStop();
  assert.equal(input.keysReleasedSinceStop(), false, 'the hotkey is still held');
  assert.equal(input.quietSinceStop(), false);
  keys.down = false;
  assert.equal(input.keysReleasedSinceStop(), true);
  assert.equal(input.quietSinceStop(), true);
  assert.ok(Number.isFinite(input.stopKeys.releasedAt));
  // A short press between two checks is still seen by the 10 ms sampling.
  keys.down = true;
  await wait(40);
  keys.down = false;
  assert.equal(input.quietSinceStop(), false, 'a key went down after the release');
  assert.equal(input.keysReleasedSinceStop(), true, 'the hotkey stays released');
  input.unwatchKeysAfterStop();
  assert.equal(input.stopKeys, null);
  assert.equal(input.quietSinceStop(), false, 'without a watch, never quiet');
  assert.equal(input.keysReleasedSinceStop(), true, 'without a watch, whether no key is held now');
  keys.down = true;
  assert.equal(input.keysReleasedSinceStop(), false);
});

// Controller with an input whose stop-key watch the test sets.
function fixture(t, { watch = true } = {}) {
  const keys = { held: true, pressedAgain: false };
  const state = { pastes: [], watching: false };
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    request: async () => {},
    close() {},
    api: { setClipboard() {} },
    insert: async (text, autoSend, options) => {
      state.pastes.push({ text, options, at: Date.now() });
      return { status: 'inserted' };
    }
  });
  if (watch)
    Object.assign(input, {
      watchKeysAfterStop: () => {
        state.watching = true;
      },
      unwatchKeysAfterStop: () => {
        state.watching = false;
      },
      keysReleasedSinceStop: () => !keys.held,
      quietSinceStop: () => !keys.held && !keys.pressedAgain
    });
  const audio = new EventEmitter();
  for (const name of ['loadingCue', 'disarmCue', 'limitCue', 'tick', 'errorCue']) audio[name] = async () => {};
  Object.assign(audio, { cue: async () => {}, start() {}, stop() {}, stopPlayback() {}, close: async () => {} });
  const engine = new EventEmitter();
  Object.assign(engine, {
    state: 'loaded',
    start: async (id, emit) => {
      state.emit = emit;
    },
    audio() {},
    end() {},
    cancel() {},
    close() {}
  });
  const c = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    notify: { failure: () => true, badge() {}, close: async () => {} },
    saveDraft() {},
    clearDraft() {}
  });
  t.after(() => c.close());
  return { c, state, input, keys };
}
async function dictate(c, input, state) {
  await c.ready();
  input.emit('capture', { action: 'start' });
  await c.actions;
  input.emit('capture', { action: 'end' });
  await c.actions;
  assert.equal(state.watching, true, 'the stop starts the key watch');
  return c.endedAt;
}

test('the paste starts as soon as the hotkey is released, well before 800 ms, and skips the typing wait', async t => {
  const { c, state, input, keys } = fixture(t);
  const stop = await dictate(c, input, state);
  setTimeout(() => (keys.held = false), 100);
  state.emit({ type: 'final', text: 'Fast paste.' });
  state.emit({ type: 'capture-done' });
  await wait(400);
  assert.equal(state.pastes.length, 1);
  const after = state.pastes[0].at - stop;
  assert.ok(after >= 90 && after < 400, 'pasted ' + after + ' ms after the stop');
  assert.deepEqual(state.pastes[0].options, { quiet: true });
  assert.equal(state.watching, false, 'the watch ends at the paste');
});

test('with the hotkey already released, the paste waits only for recognition', async t => {
  const { c, state, input, keys } = fixture(t);
  const stop = await dictate(c, input, state);
  keys.held = false;
  await wait(300);
  assert.equal(state.pastes.length, 0, 'nothing to paste before recognition ends');
  state.emit({ type: 'final', text: 'After recognition.' });
  state.emit({ type: 'capture-done' });
  await wait(100);
  const after = state.pastes[0].at - stop;
  assert.ok(after >= 290 && after < 500, 'pasted ' + after + ' ms after the stop');
});

test('keys still held: the paste waits at most 800 ms after the stop, with the full typing check', async t => {
  const { c, state, input } = fixture(t);
  const stop = await dictate(c, input, state);
  state.emit({ type: 'final', text: 'Held keys.' });
  state.emit({ type: 'capture-done' });
  await wait(500);
  assert.equal(state.pastes.length, 0, 'still waiting for the keys');
  await wait(500);
  assert.equal(state.pastes.length, 1);
  const after = state.pastes[0].at - stop;
  assert.ok(after >= 790 && after < 950, 'pasted ' + after + ' ms after the stop');
  assert.equal(state.pastes[0].options, undefined, 'no quiet flag');
});

test('a key pressed after the hotkey was released keeps the full typing check', async t => {
  const { c, state, input, keys } = fixture(t);
  await dictate(c, input, state);
  keys.held = false;
  keys.pressedAgain = true;
  state.emit({ type: 'final', text: 'Typed meanwhile.' });
  state.emit({ type: 'capture-done' });
  await wait(100);
  assert.equal(state.pastes.length, 1);
  assert.equal(state.pastes[0].options, undefined);
});

test('an input that cannot tell whether keys are held keeps the 800 ms wait', async t => {
  const { c, state, input } = fixture(t, { watch: false });
  await c.ready();
  input.emit('capture', { action: 'start' });
  await c.actions;
  input.emit('capture', { action: 'end' });
  await c.actions;
  const stop = c.endedAt;
  state.emit({ type: 'final', text: 'Old wait.' });
  state.emit({ type: 'capture-done' });
  await wait(950);
  assert.equal(state.pastes.length, 1);
  assert.ok(state.pastes[0].at - stop >= 790, 'pasted ' + (state.pastes[0].at - stop) + ' ms after the stop');
});
