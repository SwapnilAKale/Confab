'use strict';
// Stage 2: Camera-mode dictation session mechanics (setting, tray toggle, mid-session pause pastes without Enter,
// separating space + pasteVerified, mid-paste hotkey stop & cancel, 10-min no-accepted-speech idle stop,
// whole-session talk-back matching, badge states, and zero impact when off). Voice mode with Camera mode on is in
// pc-voice-camera.test.cjs.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events'),
  fs = require('node:fs'),
  path = require('node:path');
const { PcController } = require('../src/pc/controller.cjs'),
  { TalkbackGate } = require('../src/pc/talkback.cjs'),
  { WindowsTextInput } = require('../src/input/windows-text.cjs'),
  { describe, STATES } = require('../src/pc/windows-badge-native.cjs'),
  profileApi = require('../src/pc/profile.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));

const scratch = name => {
  fs.mkdirSync(path.resolve('test-output'), { recursive: true });
  return fs.mkdtempSync(path.resolve('test-output/' + name + '-'));
};

function makeController(
  t,
  {
    cameraMode = true,
    cameraFactory,
    cameraIdleMs,
    cameraAudioDelayMs,
    lookAwayFlushDelayMs,
    maxRecordingMs,
    insertImpl,
    insertResult = { status: 'inserted', submitted: false, reason: 'review_in_app', clipboardRestored: true }
  } = {}
) {
  const state = {
    inserts: [],
    requests: [],
    clipboard: [],
    notices: [],
    starts: [],
    stops: 0,
    ends: 0,
    cancelled: 0,
    turnFlushes: 0,
    audioChunks: [],
    prewarms: [],
    cues: [],
    dictated: [],
    badges: [],
    engineOptions: []
  };
  const gate = new TalkbackGate();
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    hotkeys: {
      capture: { label: 'Ctrl+Shift+8' },
      talkback: { label: 'Ctrl+Shift+7' },
      voice: { label: 'Ctrl+Shift+6' }
    },
    request: async action => {
      state.requests.push(action);
    },
    close() {},
    api: { setClipboard: text => state.clipboard.push(text) },
    insert: async (text, autoSend, options) => {
      state.inserts.push({ text, autoSend, options: options || null });
      return insertImpl ? insertImpl(text, autoSend, options) : insertResult;
    }
  });
  const audio = new EventEmitter();
  for (const n of ['loadingCue', 'disarmCue', 'tick', 'errorCue', 'limitCue'])
    audio[n] = async () => {
      state.cues.push(n);
    };
  Object.assign(audio, {
    cue: async start => {
      state.cues.push(start ? 'start' : 'stop');
    },
    start: async (onData, options) => {
      state.starts.push(options || null);
      state.onData = onData;
      return { communications: options?.communications === true };
    },
    stop: async () => {
      state.stops++;
    },
    stopPlayback() {},
    close: async () => {}
  });
  const engine = new EventEmitter();
  Object.assign(engine, {
    state: 'loaded',
    start: async (id, emit, options) => {
      state.emit = emit;
      state.engineOptions.push(options || null);
    },
    audio(id, pcm) {
      state.audioChunks.push(Buffer.from(pcm));
    },
    flushTurn() {
      state.turnFlushes++;
    },
    end() {
      state.ends++;
    },
    cancel() {
      state.cancelled++;
    },
    prewarm(target) {
      state.prewarms.push(target);
    },
    close() {}
  });
  const c = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    cameraMode,
    ...(cameraFactory ? { cameraFactory } : {}),
    ...(cameraIdleMs ? { cameraIdleMs } : {}),
    ...(cameraAudioDelayMs !== undefined ? { cameraAudioDelayMs } : {}),
    ...(lookAwayFlushDelayMs !== undefined ? { lookAwayFlushDelayMs } : {}),
    ...(maxRecordingMs ? { maxRecordingMs } : {}),
    onTalkback: text => {
      state.dictated.push(text);
      gate.dictated(text);
    },
    onDisarm: () => gate.disarm(),
    notify: {
      failure: m => {
        state.notices.push(m);
        return true;
      },
      badge: b => state.badges.push(b),
      close: async () => {}
    },
    saveDraft() {},
    clearDraft() {}
  });
  t.after(() => c.close());
  return { c, state, input, gate, engine, audio };
}

const turn = (text, start = 0, end = 1, reason = 'silence') => ({
  type: 'final',
  text,
  timing: { start, end, reason }
});

test('cameraMode is off by default; while off, dictation works as before and no camera code runs', async t => {
  const dir = scratch('cam-default');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(profileApi.settings(dir).cameraMode, false, 'setting defaults to false');
  let cameraCreated = 0;
  const { c, state, input } = makeController(t, {
    cameraMode: false,
    cameraFactory: () => {
      cameraCreated++;
      return { start() {}, acceptTurn: () => ({ accept: true }), stop() {}, close() {} };
    }
  });
  await c.ready();
  assert.equal(c.status().cameraMode, false);
  assert.equal(c.status().camera.on, false);
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  assert.equal(cameraCreated, 0, 'camera factory is never called when cameraMode is off');
  assert.equal(c.badgeState().name, 'recording');
  state.emit(turn('first piece'));
  await wait(15);
  assert.equal(state.inserts.length, 0, 'standard dictation waits for second press, does not paste mid-session');
  input.emit('capture', { action: 'end' });
  await c.actions;
  state.emit({ type: 'capture-done' });
  await wait(850);
  assert.equal(state.inserts.length, 1);
  assert.equal(state.inserts[0].text, 'first piece');
});

test('camera mode pastes each pause piece immediately without Enter, joins length-limit pieces, and stops on hotkey', async t => {
  let stopped = 0,
    closed = 0;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => ({
      start({ onState }) {
        onState('ready');
      },
      acceptTurn: () => ({ accept: true }),
      stop() {
        stopped++;
      },
      close() {
        closed++;
      }
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  assert.equal(c.status().camera.on, true);
  assert.equal(c.status().camera.talkback, false);
  assert.equal(c.badgeState().name, 'camera');
  assert.deepEqual(state.engineOptions, [{ camera: true }], 'passes camera: true without voice mode 1.2 s settle');
  assert.deepEqual(state.starts, [null], 'uses standard dictation microphone stream');

  // Piece 1: pastes immediately (no 800 ms wait), without Enter, no separating space needed.
  const t0 = Date.now();
  state.emit(turn('First sentence.', 0, 2));
  await wait(20);
  assert.ok(Date.now() - t0 < 400, 'mid-session paste does not wait 800 ms');
  assert.equal(state.inserts.length, 1);
  assert.deepEqual(state.inserts[0], { text: 'First sentence.', autoSend: false, options: { separate: false } });
  assert.equal(c.state, 'recording', 'session stays open');
  assert.equal(state.stops, 0, 'microphone stays open');
  assert.equal(c.badgeState().name, 'pasted', 'flashes Pasted briefly');

  // Long turn split by length-limit: held until its real end, then pasted once with separate: true.
  state.emit(turn('Second long thought', 4, 28, 'length-limit'));
  await wait(15);
  assert.equal(state.inserts.length, 1, 'length-limit piece is not pasted early');
  state.emit(turn('finished here.', 28, 31, 'silence'));
  await wait(20);
  assert.equal(state.inserts.length, 2);
  assert.deepEqual(state.inserts[1], {
    text: 'Second long thought finished here.',
    autoSend: false,
    options: { separate: true }
  });
  assert.equal(c.status().camera.pastedCount, 2);

  // Hotkey stop: stops mic + camera, flushes remaining piece, pastes it without Enter, then returns to ready.
  input.emit('capture', { action: 'end' });
  await c.actions;
  assert.equal(state.stops, 1, 'microphone stopped');
  assert.equal(stopped, 1, 'camera stopped');
  assert.equal(state.ends, 1, 'engine flushed');
  assert.equal(c.badgeState().name, 'transcribing');
  state.emit(turn('Final words.', 33, 35, 'flush'));
  state.emit({ type: 'capture-done' });
  await wait(850);
  assert.equal(state.inserts.length, 3);
  assert.deepEqual(state.inserts[2], { text: 'Final words.', autoSend: false, options: { separate: true } });
  assert.equal(c.state, 'ready');
  assert.equal(c.status().camera.on, false);
  assert.ok(closed >= 1, 'camera session closed');
});

test('talk-back in camera mode never presses Enter and matches the whole session draft against the agent turn', async t => {
  let emptyBox = false;
  const { c, state, input, gate } = makeController(t, {
    cameraMode: true,
    insertImpl: async (text, autoSend, options) => ({
      status: 'inserted',
      submitted: false,
      reason: 'review_in_app',
      clipboardRestored: true,
      ...(options?.separate ? { wasEmpty: emptyBox } : {})
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: true });
  await c.actions;
  assert.equal(c.badgeState().name, 'camera-talkback');
  assert.equal(c.status().camera.talkback, true);

  state.emit(turn('Check the login handler', 0, 2));
  await wait(20);
  assert.deepEqual(state.prewarms, ['tts'], 'pre-warms TTS once on first accepted talk-back piece');
  assert.equal(state.inserts[0].autoSend, false, 'never presses Enter in talk-back camera mode');

  state.emit(turn('and explain why tokens expire early', 4, 7));
  await wait(20);
  assert.deepEqual(state.prewarms, ['tts'], 'TTS pre-warm only called once');
  assert.equal(state.inserts[1].autoSend, false, 'still never presses Enter');
  assert.equal(
    state.dictated.at(-1),
    'Check the login handler and explain why tokens expire early',
    'onTalkback receives the whole session text'
  );
  assert.equal(
    gate.turn('claude-code:s1', 't1', 'Check the login handler and explain why tokens expire early'),
    'match',
    'TalkbackGate matches the full multi-piece prompt'
  );

  // If the user cleared/sent the box between pieces, the next piece starts a fresh talk-back draft.
  emptyBox = true;
  state.emit(turn('Now run the tests', 10, 12));
  await wait(20);
  assert.equal(state.dictated.at(-1), 'Now run the tests');
  assert.equal(gate.turn('claude-code:s1', 't2', 'Now run the tests'), 'match');
});

test('camera mode has no 10-minute recording cap and ends after 10 minutes with no accepted speech', async t => {
  let allow = true;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    maxRecordingMs: 40, // would cut off normal dictation at 40 ms
    cameraIdleMs: 120,
    cameraFactory: () => ({
      start({ onState }) {
        onState('ready');
      },
      acceptTurn: () => ({ accept: allow }),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  // Keep accepted speech arriving every 60 ms across 180 ms (4.5x maxRecordingMs): session stays alive!
  await wait(60);
  state.emit(turn('still talking one', 0, 1));
  await wait(60);
  state.emit(turn('still talking two', 2, 3));
  await wait(60);
  assert.equal(c.state, 'recording', 'not stopped by maxRecordingMs while accepted speech arrives');
  assert.equal(state.inserts.length, 2);

  // Rejected speech & raw activity do NOT reset the no-accepted-speech idle timer.
  allow = false;
  await wait(50);
  state.emit({ type: 'activity', timing: { start: 4, end: 5 } });
  state.emit(turn('background video', 4, 5));
  await wait(110);
  assert.equal(state.stops, 1, 'idle timer stopped the session when no speech was accepted');
  assert.ok(state.cues.includes('limitCue'), 'played limit cue on idle stop');
  assert.ok(
    state.notices.some(n => /without speech/.test(n)),
    'notified user of idle stop'
  );
  assert.equal(c.status().metrics.cameraDropped, 1, 'rejected turn counted as cameraDropped');
  state.emit({ type: 'capture-done' });
  await wait(20);
  assert.equal(c.state, 'ready');
});

test('WindowsTextInput: separating space, pasteVerified, and mid-paste hotkey stop & cancel', async t => {
  let boxValue = '';
  let unreadable = false;
  let clipboard = '';
  let seq = 0;
  let pasteSlow = null;
  let waitGate = null;
  const api = {
    foreground: () => 'w1',
    unlocked: () => true,
    keysDown: () => false,
    registerHotkeys: defs => Object.keys(defs).map(() => true),
    pollHotkeys: () => [],
    saveClipboard: () => ({ saved: true }),
    releaseClipboard() {},
    setClipboard: text => {
      clipboard = text;
      return ++seq;
    },
    clipboardUnchanged: s => s === seq,
    restoreClipboard: () => true,
    paste: () => {
      boxValue += clipboard;
      return true;
    },
    enter: () => true,
    close() {}
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: async () => ({
      status: 'editable',
      window: 'w1',
      runtimeId: 'box1',
      documentId: 'doc1',
      documentName: 'Chat',
      processId: 1,
      value: boxValue,
      ...(unreadable ? { unreadable: true } : {})
    }),
    close() {}
  };
  const input = new WindowsTextInput({
    api,
    accessibility,
    shortcuts: false,
    talkback: true,
    immediate: true,
    restoreClipboard: true,
    wait: async ms => {
      if (pasteSlow && ms === 250) {
        pasteSlow();
        pasteSlow = null;
        await waitGate;
      }
    }
  });
  t.after(() => input.close());
  await input.ready;

  // Start recording (arms target box in background).
  const events = [];
  input.on('capture', e => events.push(['capture', e]));
  input.on('press', e => events.push(['press', e]));
  input.on('disarmed', e => events.push(['disarmed', e]));
  await input.hotkey(2);
  await input.armed;

  // Piece 1 into empty box: no leading space.
  const r1 = await input.insert('First piece.', false, { separate: false });
  assert.equal(r1.status, 'inserted');
  assert.equal(boxValue, 'First piece.');

  // Piece 2 into non-empty box: adds separating space and passes pasteVerified.
  const r2 = await input.insert('Second piece.', false, { separate: true });
  assert.equal(r2.status, 'inserted');
  assert.equal(r2.wasEmpty, false);
  assert.equal(boxValue, 'First piece. Second piece.');

  // Repeated word into box ending with non-whitespace: still verified!
  const r3 = await input.insert('Second piece.', false, { separate: true });
  assert.equal(r3.status, 'inserted');
  assert.equal(boxValue, 'First piece. Second piece. Second piece.');

  // Box already ends with whitespace: no double space.
  boxValue = 'Already spaced ';
  const r4 = await input.insert('Next.', false, { separate: true });
  assert.equal(r4.status, 'inserted');
  assert.equal(boxValue, 'Already spaced Next.');

  // Box was cleared by user: no leading space and wasEmpty is true.
  boxValue = '';
  const r5 = await input.insert('Fresh.', false, { separate: true });
  assert.equal(r5.status, 'inserted');
  assert.equal(r5.wasEmpty, true);
  assert.equal(boxValue, 'Fresh.');

  // Unreadable box: still prepends space when separate: true.
  unreadable = true;
  boxValue = '';
  const r6 = await input.insert('Terminal.', false, { separate: true });
  assert.equal(r6.status, 'inserted');
  assert.equal(r6.reason, 'box_unreadable');
  assert.equal(clipboard, ' Terminal.');
  unreadable = false;
  boxValue = 'Fresh.';

  // Trap 1: Hotkey stop pressed WHILE insert() is mid-paste (this.busy === true) MUST NOT be ignored as insertion_busy.
  let releaseWait;
  waitGate = new Promise(r => {
    releaseWait = r;
  });
  const enteredWait = new Promise(r => {
    pasteSlow = r;
  });
  const inflight = input.insert('While stopping.', false, { separate: true });
  await enteredWait;
  assert.equal(input.busy, true, 'paste is in-flight');
  await input.hotkey(2); // Stop press while busy!
  assert.deepEqual(
    events.filter(([k]) => k === 'press'),
    [],
    'stop press is never ignored as insertion_busy'
  );
  assert.deepEqual(events.at(-1), ['capture', { action: 'end' }], 'stop press emits capture end immediately');
  releaseWait();
  const rStop = await inflight;
  assert.equal(rStop.status, 'inserted');
  assert.equal(boxValue, 'Fresh. While stopping.');

  // Cancel pressed mid-paste during recording: emits disarmed and clears target so paste aborts cleanly.
  await input.hotkey(2);
  await input.armed;
  waitGate = new Promise(r => {
    releaseWait = r;
  });
  const enteredCancel = new Promise(r => {
    pasteSlow = r;
  });
  const inflightCancel = input.insert('Should abort.', false, { separate: true });
  await enteredCancel;
  await input.hotkey(3); // Cancel!
  assert.deepEqual(events.at(-1), ['disarmed', { recording: true, voice: false }]);
  releaseWait();
  const rCancelled = await inflightCancel;
  assert.equal(rCancelled.status, 'rejected');
  assert.equal(rCancelled.reason, 'not_armed');
  assert.equal(boxValue, 'Fresh. While stopping.', 'cancelled paste did not touch the box');

  // In a camera-mode session (sessionKept, set by the controller) Cancel keeps the recording and its target box.
  input.sessionKept = () => true;
  await input.hotkey(2);
  await input.armed;
  const keptTarget = input.target;
  assert.ok(keptTarget);
  await input.hotkey(3);
  assert.deepEqual(events.at(-1), ['disarmed', { recording: false, voice: false, kept: true }]);
  assert.equal(input.recording, true, 'still recording after Cancel');
  assert.equal(input.target, keptTarget, 'the target box is kept');
  await input.hotkey(2);
  assert.deepEqual(events.at(-1), ['capture', { action: 'end' }], 'the dictation key still ends it');
});

test('camera mode badge states, slow camera never delays mic, and fail-closed camera error stops session', async t => {
  // Verify every camera badge state renders cleanly via describe().
  for (const name of ['camera', 'camera-talkback', 'camera-no-face', 'camera-away', 'camera-blocked']) {
    assert.ok(STATES[name], 'badge state exists: ' + name);
    assert.ok(describe({ name })?.label, 'badge state describes: ' + name);
  }

  let emitState, emitError;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => ({
      start({ onState, onError }) {
        emitState = onState;
        emitError = onError;
        // Return a slow pending promise (e.g. camera warming up): must NOT block startCapture or start cue!
        return new Promise(() => {});
      },
      acceptTurn: () => ({ accept: true }),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  assert.equal(c.state, 'recording', 'mic started without waiting for slow camera');
  assert.ok(state.cues.includes('start'), 'start beep played immediately');
  assert.equal(c.badgeState().name, 'camera');

  emitState('no-face');
  assert.equal(c.badgeState().name, 'camera-no-face');
  emitState('looking-away');
  assert.equal(c.badgeState().name, 'camera-away');
  emitState('blocked');
  assert.equal(c.badgeState().name, 'camera-blocked');
  emitState('ready');
  assert.equal(c.badgeState().name, 'camera');

  // Focus moved takes precedence over camera state.
  input.emit('focus', { inTarget: false });
  assert.equal(c.badgeState().name, 'focus-moved');
  input.emit('focus', { inTarget: true });
  assert.equal(c.badgeState().name, 'camera');

  // Fail-closed camera error (busy/denied/missing) stops the session and notifies user.
  emitError(Error('Camera is in use by another app.'));
  await c.actions;
  assert.equal(c.state, 'ready');
  assert.equal(state.stops, 1);
  assert.equal(state.cancelled, 1);
  assert.ok(state.cues.includes('errorCue'));
  assert.ok(state.notices.some(n => /Camera unavailable.*another app/i.test(n)));
});

test('cameraMode covers voice mode too: the camera judges its turns, on the voice microphone, not a camera dictation session', async t => {
  let cameraCreated = 0;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => {
      cameraCreated++;
      return {
        start({ onState }) {
          onState('ready');
        },
        acceptTurn: () => ({ accept: true }),
        speakingNow: () => ({ speaking: true }),
        stop() {},
        close() {}
      };
    }
  });
  await c.ready();
  input.emit('voice', { action: 'start' });
  await c.actions;
  assert.equal(cameraCreated, 1, 'voice mode opens the camera');
  assert.equal(c.status().voice.on, true);
  assert.deepEqual(c.status().voice.camera, { state: 'ready' });
  assert.equal(c.status().camera.on, false, 'not a camera dictation session');
  assert.deepEqual(state.starts, [{ communications: true }], 'the echo-cancelled voice microphone');
  assert.deepEqual(state.engineOptions, [{ voice: true, camera: true }]);
  state.emit(turn('Voice turn here', 0, 1));
  await wait(15);
  assert.equal(state.inserts[0].autoSend, true, 'voice mode still sends with Enter');
});

test('tray menu and resident service toggle cameraMode and persist only cameraMode', async t => {
  const { actionForMenuId } = require('../src/pc/windows-tray-native.cjs');
  assert.equal(actionForMenuId(24), 'cameraMode');
  assert.equal(actionForMenuId(23), 'speakerMode', 'Speaker mode keeps the id it was released with');

  if (process.platform === 'win32') {
    const profile = scratch('cam-resident');
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ spokenSentences: 4 }));
    const { run } = require('../src/pc/resident.cjs');
    const tray = new EventEmitter();
    Object.assign(tray, {
      ready: Promise.resolve(),
      update() {},
      failure: () => true,
      info: () => true,
      close: async () => {}
    });
    const input = new EventEmitter();
    Object.assign(input, {
      ready: Promise.resolve({}),
      api: { setClipboard() {} },
      request: async () => {},
      setPaused: () => true,
      close() {},
      insert: async () => ({ status: 'inserted', clipboardRestored: true })
    });
    const audio = new EventEmitter();
    Object.assign(audio, {
      loadingCue: async () => {},
      cue: async () => {},
      start() {},
      stop() {},
      stopPlayback() {},
      close: async () => {}
    });
    const app = await run(process.cwd(), {
      profile,
      createTray: () => tray,
      createInput: () => input,
      createAudio: () => audio,
      engineFactory: () => ({
        warmup: async () => {},
        start: async () => {},
        audio() {},
        end() {},
        cancel() {},
        close() {}
      }),
      idleMs: 60000,
      updateCheck: false
    });
    t.after(() => app.close());
    assert.equal(app.state().cameraMode, false);
    assert.equal(app.controller.cameraMode, false);
    await app.control('cameraMode');
    assert.equal(app.state().cameraMode, true);
    assert.equal(app.controller.cameraMode, true);
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
    assert.deepEqual(saved, { spokenSentences: 4, cameraMode: true });
    await app.control('cameraMode');
    assert.equal(app.state().cameraMode, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).cameraMode, false);
  }
});

// --- Stage 3: CameraGate ("no one on screen"), pre-first-frame retroactive gate, shutter blocked, and CameraPool ---

test('CameraGate: accepts when face is present, rejects when no one is on screen, debounces single dropped frame', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  const states = [];
  let now = 1000;
  const gate = new CameraGate({ onState: s => states.push(s), clock: () => now, absentDebounceMs: 400 });

  // User on screen for 2 s (10 fps), with one transient missing frame at t=0.5 that must not flicker badge.
  for (let i = 0; i < 20; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: i !== 5, maxVal: 180, meanChroma: 12 });
  }
  assert.deepEqual(states, ['ready'], 'transient single absent frame does not flicker no-face');
  assert.equal((await gate.acceptTurn({ start: 0.2, end: 1.8 })).accept, true);

  // User leaves camera at t=2.0..4.0 s: badge transitions to no-face after debounce, and speech is rejected.
  for (let i = 20; i < 40; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: false, maxVal: 180, meanChroma: 12 });
  }
  assert.equal(states.at(-1), 'no-face');
  const rejected = await gate.acceptTurn({ start: 2.3, end: 3.8 });
  assert.equal(rejected.accept, false);
  assert.equal(rejected.reason, 'no_face');

  // User returns at t=4.0 s: badge immediately returns to ready and speech is accepted again.
  for (let i = 40; i < 50; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, maxVal: 180, meanChroma: 12 });
  }
  assert.equal(states.at(-1), 'ready');
  assert.equal((await gate.acceptTurn({ start: 4.1, end: 4.9 })).accept, true);
});

test('CameraGate: pre-first-frame audio is judged retroactively once first usable frame arrives (accepts with face, rejects without)', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  // Case A: user starts speaking at t=0 right after beep; black warmup frames until t=1.0, then face appears.
  let now = 1000;
  const withFace = new CameraGate({ clock: () => now, firstFrameWaitMs: 300 });
  for (let i = 0; i < 5; i++) {
    now += 200;
    withFace.push({ t: i * 0.2, present: false, maxVal: 0, meanChroma: 0 }); // black warmup
  }
  for (let i = 5; i < 12; i++) {
    now += 100;
    withFace.push({ t: 1.0 + (i - 5) * 0.1, present: true, maxVal: 200, meanChroma: 14 });
  }
  assert.equal(
    (await withFace.acceptTurn({ start: 0.0, end: 1.5 })).accept,
    true,
    'overlapping startup speech accepted'
  );

  // Case B: ultra-short utterance ended at 0.6 s BEFORE first usable frame arrives; acceptTurn awaits first usable frame.
  const waiting = new CameraGate({ clock: () => now, firstFrameWaitMs: 500 });
  const pending = waiting.acceptTurn({ start: 0.0, end: 0.6 });
  await wait(25);
  waiting.push({ t: 0.9, present: true, maxVal: 200, meanChroma: 15 });
  waiting.push({ t: 1.0, present: true, maxVal: 200, meanChroma: 15 });
  assert.equal((await pending).accept, true, 'short pre-frame word accepted once face appears');

  // Case C: same startup window, but empty chair (no face once usable frames arrive) -> rejected!
  const empty = new CameraGate({ clock: () => now, firstFrameWaitMs: 200 });
  empty.push({ t: 1.0, present: false, maxVal: 200, meanChroma: 15 });
  empty.push({ t: 1.1, present: false, maxVal: 200, meanChroma: 15 });
  assert.equal((await empty.acceptTurn({ start: 0.0, end: 1.5 })).accept, false);

  // Case D: zero frames ever arrive before wait times out -> fail closed.
  const stalled = new CameraGate({ clock: () => now, firstFrameWaitMs: 40 });
  const res = await stalled.acceptTurn({ start: 0.0, end: 1.0 });
  assert.equal(res.accept, false);
  assert.equal(res.reason, 'no_frames');
});

test('CameraGate: hardware privacy shutter shows blocked badge, rejects speech, and recovers when shutter opens', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  const states = [];
  let now = 1000;
  const gate = new CameraGate({ onState: s => states.push(s), clock: () => now, shutterBlockedMs: 1800 });

  // Flat greyscale shutter icon (like ASUS webcam privacy switch): chroma=0.0, maxVal=255, no face for 2.2 s.
  for (let i = 0; i < 22; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: false, maxVal: 255, meanChroma: 0.0 });
  }
  assert.equal(states.at(-1), 'blocked');
  const blockedRes = await gate.acceptTurn({ start: 0.5, end: 2.0 });
  assert.equal(blockedRes.accept, false);
  assert.equal(blockedRes.reason, 'blocked');

  // User slides shutter open at t=2.5 s -> recovers immediately!
  for (let i = 25; i < 35; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, maxVal: 210, meanChroma: 11.4 });
  }
  assert.equal(states.at(-1), 'ready');
  assert.equal((await gate.acceptTurn({ start: 2.6, end: 3.4 })).accept, true);
});

test('mf-camera classifies Windows access-denied and busy HRESULTs cleanly', () => {
  const { classifyHr } = require('../src/pc/mf-camera.cjs');
  assert.equal(classifyHr(0x80070005 | 0, 'Open camera').code, 'camera_denied');
  assert.equal(classifyHr(0xc00d3704 | 0, 'Open camera').code, 'camera_busy');
  assert.equal(classifyHr(0x80070020 | 0, 'Open camera').code, 'camera_busy');
  assert.equal(classifyHr(0xc00d3ea2 | 0, 'Read camera frame').code, 'camera_busy');
});

test('CameraPool fails closed when model files are missing, and integrates with PcController using a fake camera worker', async t => {
  const { createCameraPool } = require('../src/pc/camera-session.cjs');
  const emptyDir = scratch('cam-nomodels');
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));

  // Missing face models -> fails closed without crashing.
  const missingPool = createCameraPool(emptyDir);
  t.after(() => missingPool.close());
  const badSess = missingPool.createSession();
  await assert.rejects(
    () => badSess.start(),
    err => err.code === 'camera_models_missing'
  );

  // Create dummy model files + fake worker script (tests real Worker IPC, audioTime mapping, idle unload, and controller gating).
  const modelDir = path.join(emptyDir, 'assets', 'models', 'mediapipe-face');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'blaze_face_short_range.onnx'), 'stub');
  fs.writeFileSync(path.join(modelDir, 'face_landmarks.onnx'), 'stub');
  const fakeWorkerPath = path.join(emptyDir, 'fake-cam-worker.cjs');
  fs.writeFileSync(
    fakeWorkerPath,
    `'use strict';
const { parentPort } = require('node:worker_threads');
let timer = null, sid = 0, mode = 'present';
parentPort.postMessage({ type: 'ready', powerThrottlingOff: true });
parentPort.on('message', m => {
  if (m.op === 'start') {
    sid = m.sessionId;
    parentPort.postMessage({ id: m.id, ok: true, value: { name: 'FakeCam', w: 640, h: 480, openMs: 1 } });
    let tick = 0;
    timer = setInterval(() => {
      tick++;
      // First 8 ticks: face present; next 8 ticks: no face; then fail on tick 25 if still running.
      const present = tick <= 8;
      parentPort.postMessage({ type: 'frame', sessionId: sid, present, presence: present ? 0.99 : 0.01, maxVal: 200, meanChroma: 12, inferMs: 5 });
    }, 15);
  } else if (m.op === 'stop') {
    clearInterval(timer);
    parentPort.postMessage({ id: m.id, ok: true });
  } else if (m.op === 'close') {
    clearInterval(timer);
    parentPort.postMessage({ id: m.id, ok: true });
  }
});`
  );

  let reportedPower = null;
  const pool = createCameraPool(emptyDir, {
    idleMs: 200,
    workerPath: fakeWorkerPath,
    onPower: p => {
      reportedPower = p;
    }
  });
  t.after(() => pool.close());

  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => pool.createSession()
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  // Feed 1 s of PCM so capture.samples / 16000 advances while fake worker emits present frames.
  const chunk = Buffer.alloc(3200); // 0.1 s at 16 kHz PCM16
  for (let i = 0; i < 6; i++) {
    state.onData(chunk);
    await wait(16);
  }
  assert.equal(reportedPower, true, 'worker reports powerThrottlingOff');
  assert.equal(c.badgeState().name, 'camera');
  state.emit(turn('Spoken while on camera.', 0.1, 0.55));
  await wait(20);
  assert.equal(state.inserts.length, 1);
  assert.equal(state.inserts[0].text, 'Spoken while on camera.');

  // Now advance audio past t=0.6 s while fake worker emits present=false ("no one on screen").
  for (let i = 0; i < 32; i++) {
    state.onData(chunk);
    await wait(16);
  }
  assert.equal(c.status().camera.state, 'no-face', 'camera state reports no-face');
  c.flash = null;
  assert.equal(c.badgeState().name, 'camera-no-face', 'badge warns no face once Pasted flash ends');
  state.emit(turn('Spoken off camera.', 1.5, 3.2));
  await wait(20);
  assert.equal(state.inserts.length, 1, 'off-camera speech is dropped');
  assert.equal(c.status().metrics.cameraDropped, 1);

  input.emit('capture', { action: 'end' });
  await c.actions;
  state.emit({ type: 'capture-done' });
  await wait(20);
  assert.equal(c.state, 'ready');
  assert.equal(pool.active, false, 'camera stopped cleanly');
});

test('camera-worker disables networking before loading camera modules', () => {
  const src = fs.readFileSync(path.resolve('src/pc/camera-worker.cjs'), 'utf8');
  const firstReq = src.match(/require\(([^)]+)\)/);
  assert.ok(firstReq && firstReq[1].includes('no-network.cjs'), 'no-network.cjs is the very first require');
});

test('CameraPool terminates a wedged camera worker if stop() times out and recovers on the next session', async t => {
  const { createCameraPool } = require('../src/pc/camera-session.cjs');
  const dir = scratch('cam-wedged');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelDir = path.join(dir, 'assets', 'models', 'mediapipe-face');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'blaze_face_short_range.onnx'), 'stub');
  fs.writeFileSync(path.join(modelDir, 'face_landmarks.onnx'), 'stub');
  const wedgedWorker = path.join(dir, 'wedged-worker.cjs');
  fs.writeFileSync(
    wedgedWorker,
    `'use strict';
const { parentPort } = require('node:worker_threads');
parentPort.postMessage({ type: 'ready', powerThrottlingOff: true });
parentPort.on('message', m => {
  if (m.op === 'start') parentPort.postMessage({ id: m.id, ok: true, value: { name: 'Wedged', w: 640, h: 480, openMs: 1 } });
  // Intentionally never reply to 'stop' (simulates a hung ReadSample driver call).
});`
  );
  const pool = createCameraPool(dir, { stopTimeoutMs: 60, workerPath: wedgedWorker });
  t.after(() => pool.close());

  const s1 = pool.createSession();
  await s1.start();
  const t0 = Date.now();
  await s1.stop();
  assert.ok(Date.now() - t0 < 1000, 'stop() does not hang when worker is wedged');
  assert.equal(pool.active, false);

  // Next session spawns a fresh worker cleanly.
  const s2 = pool.createSession();
  await s2.start();
  assert.equal(pool.active, true);
  await s2.stop();
});

// --- Stage 4: Looking away (relative baseline, ±25° yaw cone, keyboard pitch, 0 s start / 1.5 s mid-utterance grace) ---

test('CameraGate (Stage 4): head angles are relative to the user own desk pose and never poisoned by starting turned away', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  // Desk with off-center external webcam: user facing screen reads raw yaw=-15°, pitch=-12°.
  let now = 1000;
  const states = [];
  const gate = new CameraGate({ onState: s => states.push(s), clock: () => now, awayDebounceMs: 400 });
  for (let i = 0; i < 10; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: -15, pitchDeg: -12, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(gate.baseline.locked, true);
  assert.equal(states.at(-1), 'ready');
  // Keyboard glance: -11° relative pitch (-23° raw) stays in-cone and is accepted.
  for (let i = 10; i < 20; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: -15, pitchDeg: -23, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(states.at(-1), 'ready', 'keyboard glance is in-cone');
  assert.equal((await gate.acceptTurn({ start: 1.0, end: 1.9 })).accept, true);

  // Turning 30° right to raw yaw=+15° (would look "centered" under fixed angles, but is +30° relative -> >25°!)
  for (let i = 20; i < 35; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: 15, pitchDeg: -12, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(states.at(-1), 'looking-away', '+30° relative yaw triggers looking-away');
  const awayRes = await gate.acceptTurn({ start: 2.2, end: 3.4 });
  assert.equal(awayRes.accept, false);
  assert.equal(awayRes.reason, 'looking_away');

  // Starting a session ALREADY turned away (-62° raw) must NOT poison the baseline.
  const startedAway = new CameraGate({ clock: () => now, awayDebounceMs: 400 });
  for (let i = 0; i < 12; i++) {
    now += 100;
    startedAway.push({ t: i * 0.1, present: true, yawDeg: -62, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(startedAway.baseline, null, 'extreme side turn never becomes baseline');
  assert.equal(startedAway.state, 'looking-away');
  assert.equal((await startedAway.acceptTurn({ start: 0.1, end: 1.0 })).accept, false);
  // Once user turns back to screen (+4°, +19°), baseline locks cleanly and speech is accepted.
  for (let i = 12; i < 22; i++) {
    now += 100;
    startedAway.push({ t: i * 0.1, present: true, yawDeg: 4, pitchDeg: 19, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(startedAway.baseline.locked, true);
  assert.equal(startedAway.state, 'ready');
  assert.equal((await startedAway.acceptTurn({ start: 1.3, end: 2.1 })).accept, true);
});

test('CameraGate (Stage 4): yaw limit ±25°, 0 s start grace (with nativeStart), and 1.5 s mid-utterance glance grace', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  let now = 1000;
  const gate = new CameraGate({ clock: () => now });
  const pushSpan = (fromSec, toSec, yaw, pitch = 18) => {
    for (let t = fromSec; t < toSec - 0.001; t += 0.1) {
      now += 100;
      gate.push({ t: +t.toFixed(2), present: true, yawDeg: yaw, pitchDeg: pitch, maxVal: 200, meanChroma: 12 });
    }
  };

  // Baseline at yaw=0°, pitch=18° (t=0..1 s).
  pushSpan(0.0, 1.0, 0, 18);
  // Within ±25° (+24°): accepted.
  pushSpan(1.0, 2.0, 24, 18);
  assert.equal((await gate.acceptTurn({ start: 1.1, end: 1.9 })).accept, true, '+24° yaw is within ±25°');

  // 0 s start grace: turned away at start (2.0..3.0 at +40°), then looks back (3.0..3.6 at 0°) -> REJECTED.
  pushSpan(2.0, 3.0, 40, 18);
  pushSpan(3.0, 3.8, 0, 18);
  const lateReturn = await gate.acceptTurn({ start: 2.0, end: 3.6 });
  assert.equal(lateReturn.accept, false, 'cannot start speaking while looking away');
  assert.equal(lateReturn.reason, 'looking_away');

  // Silero pre-speech padding (start=4.25 while still turning back, nativeStart=5.0 already facing) -> ACCEPTED.
  pushSpan(4.0, 4.9, 50, 18);
  pushSpan(4.9, 6.0, 2, 18);
  assert.equal(
    (await gate.acceptTurn({ start: 4.25, nativeStart: 5.0, end: 5.9 })).accept,
    true,
    'uses nativeStart so turning back before speaking is not penalized by pre-speech buffer'
  );

  // Mid-utterance brief glance away (0.5 s <= 0.7 s grace): starts facing (6.0..6.8), glances away (6.8..7.3), returns (7.3..8.8) -> ACCEPTED.
  pushSpan(6.0, 6.8, 0, 18);
  pushSpan(6.8, 7.3, 45, 18);
  pushSpan(7.3, 9.0, 0, 18);
  assert.equal(
    (await gate.acceptTurn({ start: 6.1, end: 8.8 })).accept,
    true,
    'brief 0.5 s glance away mid-utterance is tolerated under GLANCE_GRACE_SEC = 0.7'
  );

  // Sustained turn away mid-utterance (1.0 s > 0.7 s grace): starts facing (9.0..9.6), turns away (9.6..10.6), returns (10.6..12.2) -> REJECTED.
  pushSpan(9.0, 9.6, 0, 18);
  pushSpan(9.6, 10.6, -60, 18);
  pushSpan(10.6, 12.4, 0, 18);
  const longAway = await gate.acceptTurn({ start: 9.1, end: 12.2 });
  assert.equal(longAway.accept, false, '1.0 s turn away exceeds 0.7 s glance grace');
  assert.equal(longAway.reason, 'looking_away');
});

test('Stage 4 end-to-end with PcController: looking away shows badge, drops speech, and recovers on return', async t => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  let now = 1000;
  let gate;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => ({
      start({ onState }) {
        gate = new CameraGate({ onState, clock: () => now, awayDebounceMs: 400 });
      },
      acceptTurn: timing => gate.acceptTurn(timing),
      stop() {
        gate?.markStopped();
      },
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  // Facing screen -> baseline locked, badge 'camera', speech accepted.
  for (let i = 0; i < 12; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: 2, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(c.badgeState().name, 'camera');
  state.emit(turn('Facing the screen.', 0.2, 1.0));
  await wait(20);
  assert.equal(state.inserts.length, 1);

  // User turns away (-60° yaw) -> badge shows camera-away, speech dropped.
  for (let i = 12; i < 30; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: -60, pitchDeg: 22, maxVal: 200, meanChroma: 12 });
  }
  c.flash = null;
  assert.equal(c.status().camera.state, 'looking-away');
  assert.equal(c.badgeState().name, 'camera-away');
  state.emit(turn('Talking to someone beside me.', 1.6, 2.9));
  await wait(20);
  assert.equal(state.inserts.length, 1, 'speech while turned away is dropped');
  assert.equal(c.status().metrics.cameraDropped, 1);

  // User turns back -> badge returns to camera, next piece pastes with separating space.
  for (let i = 30; i < 42; i++) {
    now += 100;
    gate.push({ t: i * 0.1, present: true, yawDeg: 3, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  }
  assert.equal(c.badgeState().name, 'camera');
  state.emit(turn('Back at the screen.', 3.1, 4.0));
  await wait(20);
  assert.equal(state.inserts.length, 2);
  assert.equal(state.inserts[1].text, 'Back at the screen.');
});

// --- Built-in Camera Preview (PiP overlay inside Confab) ---

test('built-in camera preview: non-activating EX_STYLE, no-network worker, setting/tray toggle, and CameraPool integration', async t => {
  const { EX_STYLE, verdictLabel, lipStyle } = require('../src/pc/camera-preview-native.cjs');
  // Must have WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW without WS_EX_TRANSPARENT
  // so it can be moved and edge-resized while never stealing keyboard focus.
  assert.equal(EX_STYLE & 0x8000000, 0x8000000, 'WS_EX_NOACTIVATE set');
  assert.equal(EX_STYLE & 0x20, 0, 'WS_EX_TRANSPARENT omitted so edges/interior receive mouse drag/resize');
  assert.equal(EX_STYLE & 0x80000, 0x80000, 'WS_EX_LAYERED set');
  assert.equal(EX_STYLE & 0x8, 0x8, 'WS_EX_TOPMOST set');
  assert.equal(EX_STYLE & 0x80, 0x80, 'WS_EX_TOOLWINDOW set');
  assert.equal(verdictLabel('ready').text, 'Face found');
  assert.equal(verdictLabel('looking-away').text, 'Looking away');
  assert.equal(lipStyle({ lipsMoving: false }).width, 1);
  assert.equal(lipStyle({ lipsMoving: true }).width, 2);

  const workerSrc = fs.readFileSync(path.resolve('src/pc/camera-preview-worker.cjs'), 'utf8');
  const firstReq = workerSrc.match(/require\(([^)]+)\)/);
  assert.ok(firstReq && firstReq[1].includes('no-network.cjs'), 'preview worker disables networking first');

  const { actionForMenuId } = require('../src/pc/windows-tray-native.cjs');
  assert.equal(actionForMenuId(25), 'cameraPreview');

  // CameraPool streams preview frames when enabled, hides on stop, and never creates preview when disabled.
  const { createCameraPool } = require('../src/pc/camera-session.cjs');
  const dir = scratch('cam-preview-pool');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(profileApi.settings(dir).cameraPreview, true, 'cameraPreview defaults to true');

  const modelDir = path.join(dir, 'assets', 'models', 'mediapipe-face');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'blaze_face_short_range.onnx'), 'stub');
  fs.writeFileSync(path.join(modelDir, 'face_landmarks.onnx'), 'stub');
  const fakeWorker = path.join(dir, 'preview-fake-worker.cjs');
  fs.writeFileSync(
    fakeWorker,
    `'use strict';
const { parentPort } = require('node:worker_threads');
let timer = null, sid = 0, sendPrev = false;
parentPort.postMessage({ type: 'ready', powerThrottlingOff: true });
parentPort.on('message', m => {
  if (m.op === 'start') {
    sid = m.sessionId;
    sendPrev = m.preview === true;
    parentPort.postMessage({ id: m.id, ok: true, value: { name: 'Fake', w: 640, h: 480, openMs: 1 } });
    timer = setInterval(() => {
      const msg = { type: 'frame', sessionId: sid, present: true, yawDeg: 2, pitchDeg: 18, maxVal: 200, meanChroma: 12, inferMs: 4 };
      if (sendPrev) {
        msg.srcW = 640;
        msg.srcH = 480;
        msg.previewBgra = new Uint8Array(16);
        msg.landmarks = new Float32Array(478 * 2);
      }
      parentPort.postMessage(msg);
    }, 15);
  } else if (m.op === 'setPreview') {
    sendPrev = m.preview === true;
  } else if (m.op === 'stop' || m.op === 'close') {
    clearInterval(timer);
    parentPort.postMessage({ id: m.id, ok: true });
  }
});`
  );

  let previewEnabled = true;
  const shown = [];
  let hides = 0,
    closes = 0,
    created = 0;
  const pool = createCameraPool(dir, {
    workerPath: fakeWorker,
    getPreview: () => previewEnabled,
    createPreview: () => {
      created++;
      return {
        showFrame: f => shown.push(f),
        hide: () => {
          hides++;
        },
        close: () => {
          closes++;
        }
      };
    }
  });
  t.after(() => pool.close());

  const s1 = pool.createSession();
  await s1.start({ talkback: true, audioTime: () => 0.5 });
  await wait(70);
  assert.equal(created, 1);
  assert.ok(shown.length >= 1, 'preview received frames');
  assert.equal(shown.at(-1).talkback, true, 'preview knows talk-back mode');
  assert.equal(shown.at(-1).voice, false);
  assert.equal(shown.at(-1).state, 'ready');
  await s1.stop();
  assert.ok(hides >= 1, 'preview hides immediately when session stops');

  // Toggle preview off: closes preview and does not recreate it on the next session.
  previewEnabled = false;
  pool.setPreview(false);
  assert.equal(closes, 1);
  const countBefore = shown.length;
  const s2 = pool.createSession();
  await s2.start({ talkback: false, audioTime: () => 0.5 });
  await wait(60);
  assert.equal(shown.length, countBefore, 'no preview frames sent while cameraPreview is off');
  await s2.stop();
});

// --- Stage 4 follow-up: look-away ends turn (never erases it), 250 ms FIFO, word bounds, trims & diagnostics ---

test('Stage 4 fix: look away at the last word (and face lost at last word on 1 s speech) keeps the piece and flushes early', async t => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  const { LOOK_AWAY_FLUSH_DELAY_MS } = require('../src/pc/controller-constants.cjs');
  assert.equal(LOOK_AWAY_FLUSH_DELAY_MS, 400, 'named constant LOOK_AWAY_FLUSH_DELAY_MS is exported');

  // 1) CameraGate directly: look away right at last word (2.62 s), with Silero +0.68 s timing.end overhang (3.30 s).
  let now = 1000;
  const gate = new CameraGate({ clock: () => now, awayDebounceMs: 400, absentDebounceMs: 400 });
  for (let i = 0; i <= 50; i++) {
    const sec = +(i * 0.1).toFixed(2);
    now += 100;
    gate.push({
      t: sec,
      present: true,
      yawDeg: sec <= 2.6 ? 0 : 50,
      pitchDeg: 18,
      maxVal: 200,
      meanChroma: 12
    });
  }
  const v1 = await gate.acceptTurn({
    start: 0.35,
    nativeStart: 1.1,
    end: 3.3,
    parts: [{ start: 0.358, end: 2.892, nativeStart: 1.108 }],
    words: [
      { raw: ' Sitara,', text: 'Sitara,', start: 1.1, end: 1.85 },
      { raw: ' start', text: 'start', start: 1.85, end: 2.05 },
      { raw: ' the', text: 'the', start: 2.1, end: 2.2 },
      { raw: ' next', text: 'next', start: 2.2, end: 2.42 },
      { raw: ' set.', text: 'set.', start: 2.42, end: 2.62 }
    ]
  });
  assert.equal(v1.accept, true, 'looking away at the last word must keep the piece');
  assert.equal(v1.trimmed, undefined);

  // 2) 1.0 s utterance where user turns FAR away right at the last word (2.0 s) so face is lost (present=false).
  const gate2 = new CameraGate({ clock: () => now, awayDebounceMs: 400, absentDebounceMs: 400 });
  for (let i = 0; i <= 40; i++) {
    const sec = +(i * 0.1).toFixed(2);
    now += 100;
    // Also test face lost 0.2 s before the last word on a 1 s utterance: still looking away, NOT no_face!
    gate2.push({
      t: sec,
      present: sec < 1.8,
      yawDeg: 0,
      pitchDeg: 18,
      maxVal: 200,
      meanChroma: 12
    });
  }
  const v2 = await gate2.acceptTurn({
    start: 0.35,
    nativeStart: 1.0,
    end: 2.68,
    parts: [{ start: 0.35, end: 2.2, nativeStart: 1.0 }],
    words: [
      { raw: ' Run', text: 'Run', start: 1.0, end: 1.3 },
      { raw: ' the', text: 'the', start: 1.35, end: 1.55 },
      { raw: ' tests.', text: 'tests.', start: 1.6, end: 2.0 }
    ]
  });
  assert.equal(
    v2.accept,
    true,
    'face lost when turning far away after a 1 s utterance is treated as away, not no_face'
  );

  // 3) End-to-end early flush on PcController when user looks away and stops speaking (waits LOOK_AWAY_FLUSH_DELAY_MS).
  let ctlGate, ctlOnFrame;
  let ctlNow = 2000;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    lookAwayFlushDelayMs: 60,
    cameraFactory: () => ({
      start({ onState, onFrame }) {
        ctlOnFrame = onFrame;
        ctlGate = new CameraGate({ onState, clock: () => ctlNow, awayDebounceMs: 200 });
      },
      acceptTurn: timing => ctlGate.acceptTurn(timing),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  const pushFrame = frame => {
    ctlNow += 100;
    const entry = ctlGate.push(frame);
    ctlOnFrame({
      state: ctlGate.state,
      firstUsableT: ctlGate.firstUsableT,
      notFacingSinceT: ctlGate.notFacingSinceT,
      hadFacing: ctlGate.hadFacing,
      facing: entry.facing,
      present: entry.present,
      t: entry.t
    });
  };
  for (let i = 0; i < 10; i++)
    pushFrame({ t: i * 0.1, present: true, yawDeg: 0, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  // Speech activity while facing, then user finishes and looks away.
  state.emit({ type: 'activity', timing: { start: 0.2, end: 0.9 } });
  for (let i = 10; i < 15; i++)
    pushFrame({ t: i * 0.1, present: true, yawDeg: 50, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  assert.equal(
    state.turnFlushes,
    0,
    'does not flush while activity quiet window + lookAwayFlushDelayMs have not elapsed'
  );
  await wait(320); // > 200 ms activity quiet + 60 ms lookAwayFlushDelayMs
  assert.equal(state.turnFlushes, 1, 'flushes turn early once looked away and silent without waiting 2.2 s');
});

test('Stage 4 fix: noise during settle while away is muted and never stretches the preceding piece', async t => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  let gate, onFrameCb;
  let now = 1000;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraAudioDelayMs: 250,
    lookAwayFlushDelayMs: 40,
    cameraFactory: () => ({
      start({ onState, onFrame }) {
        onFrameCb = onFrame;
        gate = new CameraGate({ onState, clock: () => now, awayDebounceMs: 200 });
      },
      acceptTurn: timing => gate.acceptTurn(timing),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  const pushFrame = frame => {
    now += 100;
    const e = gate.push(frame);
    onFrameCb({
      state: gate.state,
      firstUsableT: gate.firstUsableT,
      notFacingSinceT: gate.notFacingSinceT,
      hadFacing: gate.hadFacing,
      facing: e.facing,
      present: e.present,
      t: e.t
    });
  };
  const loudChunk = (samples = 1600) => {
    const b = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) b.writeInt16LE(12000, i * 2);
    return b;
  };
  const isAllZero = buf => buf.every(v => v === 0);

  // Facing screen, speak for 1 s.
  for (let i = 0; i < 10; i++) {
    pushFrame({ t: i * 0.1, present: true, yawDeg: 0, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
    state.onData(loudChunk(1600));
  }
  state.emit({ type: 'activity', timing: { start: 0.2, end: 0.9 } });
  // Turn away and stop speaking -> early flush fires & mutes PCM.
  for (let i = 10; i < 15; i++) {
    pushFrame({ t: i * 0.1, present: true, yawDeg: 55, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
  }
  await wait(300);
  assert.equal(state.turnFlushes, 1);

  // Noise / background chatter arrives during what would have been the 2.2 s settle while away:
  const beforeCount = state.audioChunks.length;
  for (let i = 0; i < 8; i++) state.onData(loudChunk(1600));
  const afterChunks = state.audioChunks.slice(beforeCount);
  assert.ok(afterChunks.length >= 4, 'audio chunks flowed through the FIFO');
  // The first <= 250 ms still in FIFO before mute stay intact; every chunk received after mute is all zeroes!
  const tailZeroChunks = afterChunks.slice(-4);
  assert.ok(tailZeroChunks.every(isAllZero), 'noise arriving while away is zeroed before reaching Silero/Parakeet');

  // Facing piece is decoded and pasted cleanly.
  state.emit({
    type: 'final',
    text: 'Ship the fix.',
    timing: { start: 0.0, end: 1.5, reason: 'flush' },
    alignedRecognizerResult: {
      tokens: [' Ship', ' the', ' fix.'],
      timestamps: [0.2, 0.45, 0.65],
      durations: [0.2, 0.15, 0.25]
    }
  });
  await wait(30);
  assert.equal(state.inserts.length, 1);
  assert.equal(state.inserts[0].text, 'Ship the fix.');
});

test('Stage 4 fix: keeping talking after turning away > 1.5 s cuts at T_away (with pause snap or hard cut) and records trims', async t => {
  const { CameraGate, computeAwayCut } = require('../src/pc/camera-gate.cjs');

  // Case A: pause within [-0.35 s, +0.25 s] of T_away -> snaps cleanly to the pause boundary.
  const wordsWithPause = [
    { raw: ' Deploy', text: 'Deploy', start: 1.0, end: 1.4 },
    { raw: ' now.', text: 'now.', start: 1.45, end: 1.8 },
    { raw: ' Hey', text: 'Hey', start: 2.2, end: 2.45 },
    { raw: ' Sam', text: 'Sam', start: 2.5, end: 2.8 },
    { raw: ' grab', text: 'grab', start: 2.85, end: 3.2 },
    { raw: ' coffee', text: 'coffee', start: 3.25, end: 3.8 }
  ];
  // User starts turning head at tAway=2.1 (pause midpoint is 2.0, inside [1.75, 2.35]).
  assert.deepEqual(computeAwayCut(wordsWithPause, 2.1), { keepWords: 2, method: 'pause-snap' });

  // Case B: NO pause at all between facing speech and away speech -> hard cuts at T_away.
  const continuousWords = [
    { raw: ' Check', text: 'Check', start: 1.0, end: 1.35 },
    { raw: ' the', text: 'the', start: 1.4, end: 1.55 },
    { raw: ' logs', text: 'logs', start: 1.6, end: 1.95 },
    { raw: ' and', text: 'and', start: 2.0, end: 2.2 },
    { raw: ' pass', text: 'pass', start: 2.25, end: 2.6 },
    { raw: ' that', text: 'that', start: 2.65, end: 3.0 },
    { raw: ' mug', text: 'mug', start: 3.05, end: 3.8 }
  ];
  assert.deepEqual(computeAwayCut(continuousWords, 1.85), { keepWords: 3, method: 'look-away' });

  // End-to-end with PcController: turning away past 1.5 s mutes PCM, flushes turn, pastes facing prefix, records lastCameraTrim.
  let gate, onFrameCb;
  let now = 1000;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraAudioDelayMs: 250,
    cameraFactory: () => ({
      start({ onState, onFrame }) {
        onFrameCb = onFrame;
        gate = new CameraGate({ onState, clock: () => now, awayDebounceMs: 400 });
      },
      acceptTurn: timing => gate.acceptTurn(timing),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  const pushFrame = frame => {
    now += 100;
    const e = gate.push(frame);
    onFrameCb({
      state: gate.state,
      firstUsableT: gate.firstUsableT,
      notFacingSinceT: gate.notFacingSinceT,
      hadFacing: gate.hadFacing,
      facing: e.facing,
      present: e.present,
      t: e.t
    });
  };
  state.emit({ type: 'activity', timing: { start: 1.0, end: 1.9 } });
  // Facing 0.0..2.0, then turned away 2.1..3.8 (1.7 s > 1.5 s grace while still talking).
  for (let i = 0; i <= 38; i++) {
    const sec = +(i * 0.1).toFixed(2);
    pushFrame({
      t: sec,
      present: true,
      yawDeg: sec <= 2.0 ? 0 : 60,
      pitchDeg: 18,
      maxVal: 200,
      meanChroma: 12
    });
  }
  assert.equal(state.turnFlushes, 1, 'triggers early mute + flush when continuous away talk exceeds 1.5 s');

  state.emit({
    type: 'final',
    text: 'Deploy now. Hey Sam grab coffee',
    timing: { start: 0.5, end: 4.0, reason: 'flush' },
    alignedRecognizerResult: {
      tokens: [' Deploy', ' now.', ' Hey', ' Sam', ' grab', ' coffee'],
      timestamps: [0.5, 0.95, 1.7, 2.0, 2.35, 2.75],
      durations: [0.4, 0.35, 0.25, 0.3, 0.35, 0.55]
    }
  });
  await wait(30);
  assert.equal(state.inserts.length, 1);
  assert.equal(state.inserts[0].text, 'Deploy now.', 'keeps only the part spoken while facing');
  assert.equal(c.status().metrics.cameraTrimmed, 1);
  assert.equal(c.status().lastCameraTrim.trimmedWords, 4);
  assert.equal(c.status().lastCameraTrim.trimmedSec, 2);
  assert.equal(c.status().lastCameraTrim.text, undefined, 'trim diagnostic stores numbers only, never text');
});

test('Stage 4 fix (Condition 1 & cancel/stop): audioTime & muteFromSample use mic-side samples; stop drains FIFO, Ctrl+Shift+0 discards it', async t => {
  let reportedAudioTime = null;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraAudioDelayMs: 250,
    cameraFactory: () => ({
      start({ audioTime, onState }) {
        reportedAudioTime = audioTime;
        onState('ready');
      },
      acceptTurn: () => ({ accept: true }),
      stop() {},
      close() {}
    })
  });
  await c.ready();

  // Session 1: feed 200 ms of PCM (still entirely inside the 250 ms FIFO -> 0 samples forwarded out yet!).
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  const chunk100ms = val => {
    const b = Buffer.alloc(1600 * 2);
    for (let i = 0; i < 1600; i++) b.writeInt16LE(val, i * 2);
    return b;
  };
  state.onData(chunk100ms(1000));
  state.onData(chunk100ms(2000));
  assert.equal(state.audioChunks.length, 0, '200 ms of PCM is still held inside the 250 ms FIFO');
  assert.equal(
    reportedAudioTime(),
    0.2,
    'audioTime() reports mic-side samples received (0.2 s), completely unchanged by the 250 ms delay line'
  );

  // Feed 200 ms more -> FIFO releases 100 ms (1600 samples), keeps 300 ms / >= 250 ms.
  state.onData(chunk100ms(3000));
  state.onData(chunk100ms(4000));
  assert.equal(reportedAudioTime(), 0.4, 'audioTime() stays exact mic-side 0.4 s');
  const forwardedBeforeStop = state.audioChunks.reduce((n, b) => n + b.length / 2, 0);
  assert.ok(forwardedBeforeStop < 6400, 'fewer samples forwarded out than received due to 250 ms FIFO');

  // Hotkey stop MUST drain the remaining FIFO before engine.end().
  input.emit('capture', { action: 'stop' });
  await c.actions;
  const forwardedAfterStop = state.audioChunks.reduce((n, b) => n + b.length / 2, 0);
  assert.equal(forwardedAfterStop, 6400, 'hotkey stop drains every buffered sample from the FIFO');
  assert.equal(state.ends, 1);
  state.emit({ type: 'capture-done' });
  await wait(20);

  // Session 2: Ctrl+Shift+0 never ends a camera session (cancelCameraOnly), so the FIFO keeps its audio in order.
  state.audioChunks.length = 0;
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;
  state.onData(chunk100ms(5000));
  state.onData(chunk100ms(6000));
  assert.equal(state.audioChunks.length, 0, '200 ms held in FIFO before the press');
  input.emit('disarmed', { reason: 'shortcut' });
  await c.actions;
  assert.equal(state.cancelled, 0, 'Ctrl+Shift+0 does not cancel the camera session');
  assert.equal(c.status().camera.on, true);
  // A session that is cancelled (a failure, or Confab closing) MUST discard the FIFO without forwarding it.
  await c.cancelCapture({ discard: true });
  assert.equal(state.audioChunks.length, 0, 'cancelling discards the FIFO without forwarding to engine');
  assert.equal(state.cancelled, 1);
});

test('Stage 4 fix (Condition 2): end-to-end turn back and speak at once with real audio + 200 ms camera lag passes CameraGate with first word intact', async t => {
  const { createSegmenter } = require('../src/silero-segmenter.cjs');
  const { ContextTurns } = require('../src/context-turns.cjs');
  const { createRecognizer } = require('../src/recognition-engine.cjs');
  const padding = require('../src/recognition-padding.cjs');
  const { CameraGate } = require('../src/pc/camera-gate.cjs');

  const wavBuf = fs.readFileSync(path.resolve('test/fixtures/speech-sample.wav'));
  let off = 12;
  while (wavBuf.toString('ascii', off, off + 4) !== 'data') off += 8 + wavBuf.readUInt32LE(off + 4);
  const dataLen = wavBuf.readUInt32LE(off + 4);
  const speechPcm = wavBuf.subarray(off + 8, off + 8 + dataLen);
  let firstNonZeroSample = 0;
  for (let i = 0; i < speechPcm.length; i += 2) {
    if (Math.abs(speechPcm.readInt16LE(i) / 32768) > 0.02) {
      firstNonZeroSample = i / 2;
      break;
    }
  }

  // Real Silero + ContextTurns + Parakeet wired directly behind PcController's 250 ms FIFO!
  const modelRoot = path.resolve('assets/models');
  const seg = createSegmenter(modelRoot);
  const ctx = new ContextTurns();
  const rec = createRecognizer(modelRoot);
  t.after(() => seg.close());

  let gate, onFrameCb, audioTimeFn, emitCb;
  let now = 1000;
  const inserts = [];
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    hotkeys: {
      capture: { label: 'Ctrl+Shift+8' },
      talkback: { label: 'Ctrl+Shift+7' },
      voice: { label: 'Ctrl+Shift+6' }
    },
    request: async () => {},
    close() {},
    api: { setClipboard() {} },
    insert: async (text, autoSend, options) => {
      inserts.push({ text, autoSend, options });
      return { status: 'inserted', submitted: false, reason: 'review_in_app', clipboardRestored: true };
    }
  });
  let onMicData;
  const audio = Object.assign(new EventEmitter(), {
    cue: async () => {},
    loadingCue: async () => {},
    disarmCue: async () => {},
    tick: async () => {},
    errorCue: async () => {},
    limitCue: async () => {},
    start: async cb => {
      onMicData = cb;
      return { communications: false };
    },
    stop: async () => {},
    stopPlayback() {},
    close: async () => {}
  });
  const padEnv = {
    CONFAB_ASR: 'tdt-v2',
    VOICE_MANUAL_ROUTING: '1',
    CONFAB_COMPARE: '0',
    VOICE_SHORT_PHRASE_PADDING: '1'
  };
  const engine = {
    state: 'loaded',
    start: async (id, emit) => {
      emitCb = emit;
    },
    audio(id, pcm) {
      const f32 = new Float32Array(pcm.length / 2);
      for (let i = 0; i < f32.length; i++) f32[i] = pcm.readInt16LE(i * 2) / 32768;
      const ev = seg.push(f32);
      for (const e of ctx.push(f32, ev)) {
        if (e.type === 'activity') emitCb(e);
        if (e.type === 'segment') {
          const samples = new Float32Array(e.samples);
          const inp = padding.prepare(samples, { env: padEnv, preview: false, timing: e.timing });
          const rawRes = rec.details(inp.samples);
          const aligned = inp.padding ? padding.align(rawRes, inp.padding) : rawRes;
          emitCb({
            type: 'final',
            text: rawRes.text,
            timing: e.timing,
            recognizerResult: rawRes,
            alignedRecognizerResult: aligned
          });
        }
      }
    },
    end() {
      const ev = seg.flush();
      for (const e of ctx.push(new Float32Array(), ev, { flush: true })) {
        if (e.type === 'segment') {
          const samples = new Float32Array(e.samples);
          const inp = padding.prepare(samples, { env: padEnv, preview: false, timing: e.timing });
          const rawRes = rec.details(inp.samples);
          const aligned = inp.padding ? padding.align(rawRes, inp.padding) : rawRes;
          emitCb({
            type: 'final',
            text: rawRes.text,
            timing: e.timing,
            recognizerResult: rawRes,
            alignedRecognizerResult: aligned
          });
        }
      }
      emitCb({ type: 'capture-done' });
    },
    cancel() {},
    close() {}
  };

  let lastVerdict = null;
  const c = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    cameraMode: true,
    cameraAudioDelayMs: 250,
    cameraFactory: () => ({
      start({ audioTime, onState, onFrame }) {
        audioTimeFn = audioTime;
        onFrameCb = onFrame;
        gate = new CameraGate({ onState, clock: () => now, awayDebounceMs: 400 });
      },
      acceptTurn: async timing => {
        lastVerdict = await gate.acceptTurn(timing);
        return lastVerdict;
      },
      stop() {},
      close() {}
    }),
    notify: { ready: Promise.resolve(), badge() {}, failure() {}, close() {} },
    saveDraft() {},
    clearDraft() {}
  });
  t.after(() => c.close());
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  const sendCam = yaw => {
    now += 100;
    const e = gate.push({ t: audioTimeFn(), present: true, yawDeg: yaw, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
    onFrameCb({
      state: gate.state,
      firstUsableT: gate.firstUsableT,
      notFacingSinceT: gate.notFacingSinceT,
      hadFacing: gate.hadFacing,
      facing: e.facing,
      present: e.present,
      t: e.t
    });
  };

  // Phase 1: Establish baseline while facing (0.0 -> 0.6 s), then look away (0.6 -> 2.0 s) so PCM is MUTED!
  const silent100ms = Buffer.alloc(1600 * 2);
  for (let i = 0; i < 6; i++) {
    onMicData(silent100ms);
    sendCam(0);
  }
  for (let i = 0; i < 14; i++) {
    onMicData(silent100ms);
    sendCam(55);
  }
  assert.equal(gate.state, 'looking-away', 'user is looking away before turning back');
  assert.ok(Number.isFinite(c.capture.muteFromSample), 'PCM is actively muted while looking away');

  // Phase 2: User turns back at t = 2.0 s and begins speaking AT ONCE!
  // Camera lag = 200 ms AFTER first acoustic sound -> frames remain away (+55°) until speechStart + 0.20 s!
  const speechStartSec = audioTimeFn() + firstNonZeroSample / 16000;
  const readyAtSec = speechStartSec + 0.2;
  const totalStream = Buffer.concat([speechPcm, Buffer.alloc(16000 * 2 * 3.5)]);
  for (let pos = 0; pos < totalStream.length; pos += 3200) {
    const chunk = totalStream.subarray(pos, Math.min(totalStream.length, pos + 3200));
    onMicData(chunk);
    sendCam(audioTimeFn() >= readyAtSec ? 0 : 55);
  }
  await wait(50);

  assert.equal(lastVerdict?.accept, true, 'passes CameraGate opening check despite 200 ms camera lag');
  assert.equal(inserts.length, 1, 'piece is pasted end-to-end');
  assert.equal(inserts[0].text, 'Sitara, start the next set.', 'first word is completely intact, zero clipping');
});

test('Stage 4 fix: starting while turned away >= 0.5 s is still rejected, and missing nativeStart falls back cleanly', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  let now = 1000;
  const gate = new CameraGate({ clock: () => now, awayDebounceMs: 400 });
  const pushSpan = (fromSec, toSec, yaw) => {
    for (let t = fromSec; t < toSec - 0.001; t += 0.1) {
      now += 100;
      gate.push({ t: +t.toFixed(2), present: true, yawDeg: yaw, pitchDeg: 18, maxVal: 200, meanChroma: 12 });
    }
  };
  // Establish baseline 0.0..1.0 s facing.
  pushSpan(0.0, 1.0, 0);
  // Turned away 1.0..2.5 s, then turns back at 2.5..3.5 s.
  // Speech starts at nativeStart=2.0 (staying away for 0.5 s: 2.0..2.5) with Parakeet words[0].start=1.84.
  pushSpan(1.0, 2.5, 55);
  pushSpan(2.5, 3.6, 0);
  const awayAtStart = await gate.acceptTurn({
    start: 1.25,
    nativeStart: 2.0,
    end: 3.5,
    words: [
      { raw: ' Hello', text: 'Hello', start: 1.84, end: 2.4 },
      { raw: ' world', text: 'world', start: 2.5, end: 3.1 }
    ]
  });
  assert.equal(awayAtStart.accept, false, 'speech starting while turned away for >= 0.5 s is rejected');
  assert.equal(awayAtStart.reason, 'looking_away');

  // Missing nativeStart: falls back cleanly to words[0].start (both accepting facing speech and rejecting away speech).
  pushSpan(4.0, 5.2, 0);
  const noNativeAccept = await gate.acceptTurn({
    start: 3.5,
    end: 5.1,
    words: [
      { raw: ' Clean', text: 'Clean', start: 4.2, end: 4.5 },
      { raw: ' fallback', text: 'fallback', start: 4.55, end: 5.0 }
    ]
  });
  assert.equal(noNativeAccept.accept, true, 'accepts facing speech via words[0].start when nativeStart is missing');

  pushSpan(5.2, 6.4, 55);
  const noNativeReject = await gate.acceptTurn({
    start: 5.0,
    end: 6.3,
    words: [
      { raw: ' Still', text: 'Still', start: 5.4, end: 5.8 },
      { raw: ' away', text: 'away', start: 5.85, end: 6.2 }
    ]
  });
  assert.equal(noNativeReject.accept, false, 'rejects away speech via words[0].start when nativeStart is missing');
  assert.equal(noNativeReject.reason, 'looking_away');
});

test('Stage 4 fix (Addition 3): turn-flush is strictly inert outside camera mode (plain dictation and voice mode)', async t => {
  const { LazySpeechEngine } = require('../src/pc/lazy-engine.cjs');
  const { VadClient } = require('../src/vad-client.cjs');

  // 1) LazySpeechEngine: flushTurn is forwarded ONLY when started with { camera: true }.
  let forwardedFlushes = 0;
  const fakeInner = {
    supportsPartialWarmup: true,
    warmup: async () => {},
    start: async () => {},
    audio() {},
    flushTurn() {
      forwardedFlushes++;
    },
    end() {},
    cancel() {},
    close() {}
  };
  const lazy = new LazySpeechEngine(() => fakeInner);
  t.after(() => lazy.close());
  await lazy.start('plain-1', () => {});
  await wait(20);
  lazy.flushTurn('plain-1');
  await wait(20);
  assert.equal(forwardedFlushes, 0, 'LazySpeechEngine ignores flushTurn in plain dictation');
  lazy.cancel('plain-1');

  await lazy.start('voice-1', () => {}, { voice: true });
  await wait(20);
  lazy.flushTurn('voice-1');
  await wait(20);
  assert.equal(forwardedFlushes, 0, 'LazySpeechEngine ignores flushTurn in voice mode');
  lazy.cancel('voice-1');

  await lazy.start('cam-1', () => {}, { camera: true });
  await wait(20);
  lazy.flushTurn('cam-1');
  await wait(20);
  assert.equal(forwardedFlushes, 1, 'LazySpeechEngine forwards flushTurn in camera mode');
  lazy.cancel('cam-1');

  await lazy.start('voice-cam-1', () => {}, { voice: true, camera: true });
  await wait(20);
  lazy.flushTurn('voice-cam-1');
  await wait(20);
  assert.equal(forwardedFlushes, 2, 'LazySpeechEngine forwards flushTurn in voice mode with Camera mode on');
  lazy.cancel('voice-cam-1');

  // 2) Real VadClient + speech-worker.cjs (vad): sending turn-flush directly to worker does nothing when camera=false!
  const wavBuf = fs.readFileSync(path.resolve('test/fixtures/speech-sample.wav'));
  let off = 12;
  while (wavBuf.toString('ascii', off, off + 4) !== 'data') off += 8 + wavBuf.readUInt32LE(off + 4);
  const sz = wavBuf.readUInt32LE(off + 4);
  const wav = new Float32Array(sz / 2);
  for (let i = 0; i < wav.length; i++) wav[i] = wavBuf.readInt16LE(off + 8 + i * 2) / 32768;

  const runVadFlushTest = async ({ camera, voice = false }) => {
    const segs = [];
    let readyResolve;
    const readyP = new Promise(r => (readyResolve = r));
    const vad = new VadClient(path.resolve('assets/models'), {
      camera,
      voice,
      ready: readyResolve,
      consumed() {},
      error: e => {
        throw e;
      },
      events(evs) {
        for (const e of evs) if (e.type === 'segment') segs.push(e);
      }
    });
    t.after(() => vad.close());
    vad.reset();
    await readyP;
    // Feed 1.0 s lead + wav + 0.8 s silence (Silero closes segment, but 2.2 s / 1.2 s settle NOT reached yet).
    const stream = new Float32Array(16000 + wav.length + Math.round(0.8 * 16000));
    stream.set(wav, 16000);
    for (let i = 0; i < stream.length; i += 1600) vad.push(stream.subarray(i, Math.min(stream.length, i + 1600)));
    await wait(120);
    // Send raw { type: 'turn-flush' } even if VadClient.flushTurn() guards it — worker itself MUST ignore it when camera=false!
    vad.post({ type: 'turn-flush' });
    await wait(120);
    vad.close();
    return segs.length;
  };

  assert.equal(await runVadFlushTest({ camera: false, voice: false }), 0, 'plain dictation VAD ignores turn-flush');
  assert.equal(await runVadFlushTest({ camera: false, voice: true }), 0, 'voice mode VAD ignores turn-flush');
  assert.equal(await runVadFlushTest({ camera: true, voice: false }), 1, 'camera mode VAD honors turn-flush');
  assert.equal(
    await runVadFlushTest({ camera: true, voice: true }),
    1,
    'voice mode with Camera mode on: VAD honors turn-flush'
  );
});

test('Stage 4 fix (Addition 4): wordIntervals uses alignedRecognizerResult on padded/trimmed short clips and >24 s length-limit joins', async t => {
  const { wordIntervals } = require('../src/pc/controller-helpers.cjs');
  const padding = require('../src/recognition-padding.cjs');
  const { contextualResult } = require('../src/overlap-text.cjs');

  // 1) Short padded/trimmed clip: 0.75 s pre-speech is trimmed to 0.20 s (leadingTrimSamples = 0.55 s).
  const sourceSamples = new Float32Array(Math.round(2.4 * 16000));
  for (let i = Math.round(0.75 * 16000); i < Math.round(1.65 * 16000); i++) sourceSamples[i] = 0.25;
  const timing = {
    start: 10.0,
    end: 12.4,
    parts: [{ start: 10.0, nativeStart: 10.75, end: 11.9 }]
  };
  const prep = padding.prepare(sourceSamples, {
    env: { CONFAB_ASR: 'tdt-v2', VOICE_MANUAL_ROUTING: '1', CONFAB_COMPARE: '0', VOICE_SHORT_PHRASE_PADDING: '1' },
    preview: false,
    timing
  });
  assert.ok(prep.padding.leadingTrimSamples > 0, 'short clip was edge-trimmed by recognition-padding');
  // In trimmed decoder coordinates, words appear at 0.20 s and 0.60 s (which are 10.75 s and 11.15 s in capture time!).
  const rawResult = {
    text: 'Hello world',
    tokens: [' Hello', ' world'],
    timestamps: [0.2, 0.6],
    durations: [0.3, 0.35]
  };
  const aligned = padding.align(rawResult, prep.padding);
  const mapped = wordIntervals({ timing, recognizerResult: rawResult, alignedRecognizerResult: aligned });
  assert.equal(mapped.length, 2);
  assert.ok(Math.abs(mapped[0].start - 10.75) < 0.02, 'first word maps to exact capture-audio time 10.75 s');
  assert.ok(Math.abs(mapped[1].end - 11.5) < 0.02, 'last word end maps to exact capture-audio time 11.50 s');

  // 2) Turn longer than 24 s joined from two length-limit pieces with 3 s context overlap.
  const piece1Res = {
    text: 'alpha beta gamma delta',
    tokens: [' alpha', ' beta', ' gamma', ' delta'],
    timestamps: [1.0, 12.0, 22.5, 23.4],
    durations: [0.5, 0.5, 0.4, 0.4]
  };
  const ov1 = contextualResult(piece1Res, {
    contextSeconds: 0,
    holdSeconds: 1.0,
    audioSeconds: 24.0,
    overlapSeconds: 3.0,
    previousText: ''
  });
  assert.equal(ov1.text, 'alpha beta gamma', 'piece 1 holds back the last word inside holdSeconds');
  const piece2Res = {
    text: 'gamma delta epsilon zeta',
    tokens: [' gamma', ' delta', ' epsilon', ' zeta'],
    timestamps: [1.5, 2.4, 4.0, 5.2],
    durations: [0.4, 0.4, 0.5, 0.6]
  };
  const ov2 = contextualResult(piece2Res, {
    contextSeconds: 2.0,
    holdSeconds: 0,
    audioSeconds: 7.0,
    overlapSeconds: 3.0,
    previousText: ov1.text
  });
  assert.equal(ov2.text, 'delta epsilon zeta', 'piece 2 trims overlap prefix gamma');

  // Feed both pieces into PcController and verify joined timing.words has zero duplicates and exact capture times!
  let capturedTiming = null;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => ({
      start({ onState }) {
        onState('ready');
      },
      acceptTurn: timing => {
        capturedTiming = timing;
        return { accept: true };
      },
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  state.emit({
    type: 'final',
    text: ov1.text,
    timing: { start: 0.5, end: 24.5, commitStart: 0.5, overlapSeconds: 0, reason: 'length-limit' },
    alignedRecognizerResult: piece1Res,
    overlap: ov1
  });
  state.emit({
    type: 'final',
    text: ov2.text,
    timing: { start: 21.5, end: 28.5, commitStart: 24.5, overlapSeconds: 3.0, reason: 'silence' },
    alignedRecognizerResult: piece2Res,
    overlap: ov2
  });
  await wait(30);

  assert.equal(state.inserts.length, 1);
  assert.equal(state.inserts[0].text, 'alpha beta gamma delta epsilon zeta');
  assert.deepEqual(
    capturedTiming.words.map(w => w.text),
    ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'],
    'joined >24 s turn has zero duplicate overlap words and no missing held words'
  );
  assert.deepEqual(
    capturedTiming.words.map(w => w.start),
    [1.5, 12.5, 23.0, 23.9, 25.5, 26.7],
    'every word across the >24 s boundary maps monotonically to exact capture-audio seconds'
  );
});

test('Stage 4 fix (Addition 5): drop and trim diagnostics (numbers only) appear in status(), Preview HUD, and Diagnose', async t => {
  const { formatDiagLine } = require('../src/pc/camera-preview-native.cjs');
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  const diagnose = require('../src/setup/diagnose.cjs');
  const http = require('node:http');

  let gate;
  let now = 1000;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraFactory: () => ({
      start({ onState }) {
        gate = new CameraGate({ onState, clock: () => now });
      },
      acceptTurn: timing => gate.acceptTurn(timing),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  // Baseline 0..1 s facing, then 1..3 s turned away -> dropped as looking_away.
  for (let i = 0; i <= 30; i++) {
    now += 100;
    gate.push({
      t: +(i * 0.1).toFixed(2),
      present: true,
      yawDeg: i <= 10 ? 0 : 60,
      pitchDeg: 18,
      maxVal: 200,
      meanChroma: 12
    });
  }
  state.emit({
    type: 'final',
    text: 'Secret phrase while away',
    timing: { start: 1.2, end: 2.8, reason: 'silence' }
  });
  await wait(25);
  const drop = c.status().lastCameraDrop;
  assert.ok(drop, 'lastCameraDrop is recorded in status()');
  assert.equal(drop.reason, 'looking_away');
  assert.equal(typeof drop.presentShare, 'number');
  assert.equal(typeof drop.facingShare, 'number');
  assert.equal(typeof drop.maxAwaySec, 'number');
  assert.ok(!JSON.stringify(drop).includes('Secret'), 'drop record never contains dictated text');

  // Facing 3.1..4.2, turned away 4.3..6.2 -> trimmed!
  for (let i = 31; i <= 62; i++) {
    now += 100;
    gate.push({
      t: +(i * 0.1).toFixed(2),
      present: true,
      yawDeg: i <= 42 ? 0 : 60,
      pitchDeg: 18,
      maxVal: 200,
      meanChroma: 12
    });
  }
  state.emit({
    type: 'final',
    text: 'Keep this. Secret away words',
    timing: { start: 3.1, end: 6.2, reason: 'flush' },
    alignedRecognizerResult: {
      tokens: [' Keep', ' this.', ' Secret', ' away', ' words'],
      timestamps: [0.1, 0.5, 1.3, 1.8, 2.3],
      durations: [0.35, 0.4, 0.4, 0.4, 0.6]
    }
  });
  await wait(25);
  const trim = c.status().lastCameraTrim;
  assert.ok(trim, 'lastCameraTrim is recorded in status()');
  assert.equal(trim.trimmedWords, 3);
  assert.ok(trim.trimmedSec > 0);
  assert.ok(!JSON.stringify(trim).includes('Secret'), 'trim record never contains dictated text');

  // Preview HUD formatting includes both drop and trim (fresh TRIMMED and settled Trim:) plus MUTED badge.
  const { modeBadge } = require('../src/pc/camera-preview-native.cjs');
  assert.equal(modeBadge({ muted: true, talkback: false }).text, '■ MUTED');
  assert.equal(modeBadge({ muted: false, talkback: false }).text, '● Dictating');
  assert.equal(modeBadge({ muted: false, talkback: true }).text, '◆ Talk-back');
  assert.equal(modeBadge({ muted: false, voice: true }).text, '◆ Voice mode');
  assert.equal(modeBadge({ muted: true, voice: true }).text, '■ MUTED');
  const freshHud = formatDiagLine(drop, trim, trim.at + 500);
  assert.match(freshHud, /TRIMMED -3w/);
  assert.match(freshHud, /Drop: looking_away/);
  const settledHud = formatDiagLine(drop, trim, trim.at + 6000);
  assert.match(settledHud, /Trim: -3w/);
  assert.ok(!freshHud.includes('Secret'));

  // Diagnose reports both lastCameraDrop and lastCameraTrim from the running service health endpoint.
  const profile = scratch('cam-diag');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ pid: process.pid, version: '0.10.2', models: 'loaded', ...c.status() }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();
  const token = 'a'.repeat(64);
  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token }));
  fs.writeFileSync(path.join(profile, 'endpoint.json'), JSON.stringify({ pid: process.pid, port }));
  const checks = await diagnose.run({ profile });
  const diagText = diagnose.format(checks);
  assert.match(diagText, /Last camera piece dropped.*looking away.*present.*facing.*max away/i);
  assert.match(diagText, /Last camera piece trimmed.*cut 3 word\(s\)/i);
  assert.ok(!diagText.includes('Secret'), 'Diagnose output never includes dictated text');
});

test('Stage 4 Bug 1, 3 & 4: forcedCutAt on grace expiry stops away-speech leak on real audio, GLANCE_GRACE_SEC=0.7, midpoint + Silero parts cut', async t => {
  const { GLANCE_GRACE_SEC: CONST_GRACE } = require('../src/pc/controller-constants.cjs');
  const { CameraGate, computeAwayCut, GLANCE_GRACE_SEC: GATE_GRACE } = require('../src/pc/camera-gate.cjs');
  const { createSegmenter } = require('../src/silero-segmenter.cjs');
  const { ContextTurns } = require('../src/context-turns.cjs');
  const { createRecognizer } = require('../src/recognition-engine.cjs');
  const padding = require('../src/recognition-padding.cjs');

  assert.equal(CONST_GRACE, 0.7, 'GLANCE_GRACE_SEC is 0.7 s in controller-constants.cjs');
  assert.equal(GATE_GRACE, CONST_GRACE, 'CameraGate and controller share one GLANCE_GRACE_SEC constant');

  // 1) Item #4 unit tests:
  //    a) Midpoint rule drops an away word even when Parakeet places its start ~90 ms early before T_away.
  const biasedWords = [
    { raw: ' Keep', text: 'Keep', start: 2.0, end: 2.4 },
    { raw: ' this', text: 'this', start: 2.45, end: 2.7 },
    // Spoken acoustically at 3.32 s after T_away = 3.20 s, but Parakeet placed start at 3.228 s (end 3.548 s, mid 3.388 > 3.20):
    { raw: ' Well', text: 'Well', start: 3.228, end: 3.548 },
    { raw: ' away', text: 'away', start: 3.55, end: 3.9 }
  ];
  // With no punctuation and Parakeet stretching prev.end across silence (simulate gap = 0):
  const stretchedWords = [
    { raw: ' Keep', text: 'Keep', start: 2.0, end: 2.4 },
    { raw: ' this', text: 'this', start: 2.45, end: 3.228 },
    { raw: ' Well', text: 'Well', start: 3.228, end: 3.548 },
    { raw: ' away', text: 'away', start: 3.55, end: 3.9 }
  ];
  assert.deepEqual(
    computeAwayCut(stretchedWords, 3.2),
    { keepWords: 2, method: 'look-away' },
    'midpoint rule drops post-away word despite Parakeet early word-start bias'
  );
  //    b) Silero parts[1].nativeStart snaps the pause cleanly even when Parakeet stretched prev.end === next.start (gap=0) and no punctuation!
  assert.deepEqual(
    computeAwayCut(stretchedWords, 3.15, [
      { start: 1.5, nativeStart: 2.0, end: 2.9 },
      { start: 3.0, nativeStart: 3.316, end: 4.1 }
    ]),
    { keepWords: 2, method: 'pause-snap' },
    'Silero parts boundary snaps the pause even when Parakeet hides the gap'
  );

  // 2) Item #1 real-audio end-to-end regression: speak 0.wav facing, turn away mid-speech and NEVER look back.
  //    Both turnAwayAt=4.2 and turnAwayAt=5.2 previously leaked away speech because muting clipped maxAwaySec <= grace!
  const wavBuf = fs.readFileSync(
    path.resolve('assets/models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8/test_wavs/0.wav')
  );
  let off = 12;
  while (wavBuf.toString('ascii', off, off + 4) !== 'data') off += 8 + wavBuf.readUInt32LE(off + 4);
  const speechPcm = wavBuf.subarray(off + 8, off + 8 + wavBuf.readUInt32LE(off + 4));
  const modelRoot = path.resolve('assets/models');
  const rec = createRecognizer(modelRoot);
  const padEnv = {
    CONFAB_ASR: 'tdt-v2',
    VOICE_MANUAL_ROUTING: '1',
    CONFAB_COMPARE: '0',
    VOICE_SHORT_PHRASE_PADDING: '1'
  };

  async function runTurnAwayNeverLookBack(turnAwayAt) {
    const seg = createSegmenter(modelRoot),
      ctx = new ContextTurns();
    t.after(() => seg.close());
    let gate,
      onFrameCb,
      audioTimeFn,
      emitCb,
      onMicData,
      lastVerdict = null,
      lastTiming = null,
      pendingFlushId = null;
    let now = 1000;
    const inserts = [];
    const input = Object.assign(new EventEmitter(), {
      ready: Promise.resolve({}),
      hotkeys: {
        capture: { label: 'Ctrl+Shift+8' },
        talkback: { label: 'Ctrl+Shift+7' },
        voice: { label: 'Ctrl+Shift+6' }
      },
      request: async () => {},
      close() {},
      api: { setClipboard() {} },
      insert: async text => {
        inserts.push(text);
        return { status: 'inserted', submitted: false, clipboardRestored: true };
      }
    });
    const audio = Object.assign(new EventEmitter(), {
      cue: async () => {},
      loadingCue: async () => {},
      disarmCue: async () => {},
      tick: async () => {},
      errorCue: async () => {},
      limitCue: async () => {},
      start: async cb => {
        onMicData = cb;
        return { communications: false };
      },
      stop: async () => {},
      stopPlayback() {},
      close: async () => {}
    });
    const emitTurns = evs => {
      for (const e of evs) {
        if (e.type === 'activity') emitCb(e);
        if (e.type === 'segment') {
          const s = new Float32Array(e.samples);
          const inp = padding.prepare(s, { env: padEnv, preview: false, timing: e.timing });
          const raw = rec.details(inp.samples);
          const aligned = inp.padding ? padding.align(raw, inp.padding) : raw;
          emitCb({
            type: 'final',
            text: raw.text,
            timing: e.timing,
            recognizerResult: raw,
            alignedRecognizerResult: aligned
          });
        }
      }
    };
    const engine = {
      state: 'loaded',
      start: async (id, emit) => {
        emitCb = emit;
      },
      audio(id, pcm) {
        const f32 = new Float32Array(pcm.length / 2);
        for (let i = 0; i < f32.length; i++) f32[i] = pcm.readInt16LE(i * 2) / 32768;
        let out = ctx.push(f32, seg.push(f32));
        if (pendingFlushId && ctx.group?.id === pendingFlushId && !ctx.group.open.size) {
          pendingFlushId = null;
          out = out.concat(ctx.push(new Float32Array(), [], { flush: true }));
        }
        emitTurns(out);
      },
      flushTurn() {
        if (!ctx.group) return;
        if (!ctx.group.open.size) emitTurns(ctx.push(new Float32Array(), [], { flush: true }));
        else pendingFlushId = ctx.group.id;
      },
      end() {
        emitCb({ type: 'capture-done' });
      },
      cancel() {},
      close() {}
    };
    const c = new PcController({
      engine,
      audio,
      input,
      lazy: true,
      cameraMode: true,
      cameraAudioDelayMs: 250,
      cameraFactory: () => ({
        start({ audioTime, onState, onFrame }) {
          audioTimeFn = audioTime;
          onFrameCb = onFrame;
          gate = new CameraGate({ onState, clock: () => now, awayDebounceMs: 400 });
        },
        acceptTurn: async timing => {
          lastTiming = timing;
          lastVerdict = await gate.acceptTurn(timing);
          return lastVerdict;
        },
        stop() {},
        close() {}
      }),
      notify: { ready: Promise.resolve(), badge() {}, failure() {}, close() {} },
      saveDraft() {},
      clearDraft() {}
    });
    t.after(() => c.close());
    await c.ready();
    input.emit('capture', { action: 'start', talkback: false });
    await c.actions;

    const stream = Buffer.concat([Buffer.alloc(16000 * 2 * 1.0), speechPcm, Buffer.alloc(16000 * 2 * 2.0)]);
    for (let p = 0; p < stream.length; p += 3200) {
      onMicData(stream.subarray(p, Math.min(stream.length, p + 3200)));
      now += 100;
      const sec = audioTimeFn();
      const e = gate.push({
        t: sec,
        present: true,
        yawDeg: sec < turnAwayAt ? 0 : 60,
        pitchDeg: 18,
        maxVal: 200,
        meanChroma: 12
      });
      onFrameCb({
        state: gate.state,
        firstUsableT: gate.firstUsableT,
        notFacingSinceT: gate.notFacingSinceT,
        hadFacing: gate.hadFacing,
        facing: e.facing,
        present: e.present,
        t: e.t
      });
    }
    await wait(50);
    return {
      forcedCutAt: lastTiming?.forcedCutAt,
      verdict: lastVerdict,
      pasted: inserts[0],
      trim: c.status().lastCameraTrim
    };
  }

  for (const turnAwayAt of [3.0, 4.2, 5.2]) {
    const res = await runTurnAwayNeverLookBack(turnAwayAt);
    assert.equal(res.forcedCutAt, turnAwayAt, `forcedCutAt passes exact notFacingSinceT (${turnAwayAt} s)`);
    assert.equal(res.verdict?.accept, true, `facing prefix kept at turnAwayAt=${turnAwayAt}`);
    assert.equal(res.verdict?.trimmed, true, `away speech trimmed (never leaked) at turnAwayAt=${turnAwayAt}`);
    assert.ok(res.trim && res.trim.trimmedWords >= 1, `trim recorded at turnAwayAt=${turnAwayAt}`);
  }
});

// --- Stage 5: Lip motion + Silero (per-piece verdict, unmeasurable skip, preview lipStyle, and diagnostics) ---

test('Stage 5: normal speech, quiet mumbling, and short-word 650 ms lip-tail offset are accepted per piece', async () => {
  const { LIP_RANGE_MIN, LIP_VEL_MIN } = require('../src/pc/controller-constants.cjs');
  const { CameraGate, LIP_RANGE_MIN: GATE_R, LIP_VEL_MIN: GATE_V } = require('../src/pc/camera-gate.cjs');
  assert.equal(LIP_RANGE_MIN, 0.065);
  assert.equal(LIP_VEL_MIN, 0.3);
  assert.equal(GATE_R, LIP_RANGE_MIN);
  assert.equal(GATE_V, LIP_VEL_MIN);

  let now = 1000;
  const gate = new CameraGate({ clock: () => now });
  const pushLip = (t, lipGap, outerLip = 0.24 + lipGap * 0.8, mouthW = 0.72) => {
    now += 100;
    return gate.push({
      t: +t.toFixed(2),
      present: true,
      yawDeg: 0,
      pitchDeg: 18,
      lipGap,
      outerLip,
      mouthW,
      lipsMeasurable: true,
      maxVal: 200,
      meanChroma: 12
    });
  };

  // Baseline 0.0..0.9 s silent facing.
  for (let i = 0; i < 10; i++) pushLip(i * 0.1, 0.02);

  // 1) Normal speech (1.0..3.0 s) where lips move in bursts (~50% of frames active, sustained vowel in middle): ACCEPTED per piece!
  const normalGaps = [
    0.02, 0.11, 0.17, 0.08, 0.03, 0.14, 0.15, 0.15, 0.15, 0.15, 0.14, 0.04, 0.02, 0.02, 0.03, 0.09, 0.16, 0.07, 0.02,
    0.02
  ];
  const entries = normalGaps.map((g, idx) => pushLip(1.0 + idx * 0.1, g));
  assert.ok(
    entries.some(e => e.lipsMoving === true),
    'live lipsMoving turns true while speaking'
  );
  assert.ok(
    entries.some(e => e.lipsMoving === false),
    'live lipsMoving turns false during still frames'
  );
  const normalVerdict = await gate.acceptTurn({
    start: 0.4,
    nativeStart: 1.0,
    end: 3.5,
    words: [
      { raw: ' Normal', text: 'Normal', start: 1.0, end: 1.8 },
      { raw: ' speech.', text: 'speech.', start: 1.9, end: 2.9 }
    ]
  });
  assert.equal(normalVerdict.accept, true, 'normal speech accepted per piece even with mid-utterance still frames');
  assert.ok(normalVerdict.lipRange >= 0.065);
  assert.ok(normalVerdict.lipVel >= 0.3);

  // 2) Quiet mumbling (4.0..5.5 s): small lip motion (lipGap 0.02 -> 0.095 -> 0.02 on just a few frames) -> ACCEPTED!
  for (let i = 30; i < 40; i++) pushLip(i * 0.1, 0.02);
  const mumbleGaps = [0.02, 0.02, 0.03, 0.06, 0.095, 0.055, 0.02, 0.02, 0.02, 0.025, 0.02, 0.02, 0.02, 0.02, 0.02];
  for (let i = 0; i < mumbleGaps.length; i++) pushLip(4.0 + i * 0.1, mumbleGaps[i]);
  const mumbleVerdict = await gate.acceptTurn({
    start: 3.5,
    nativeStart: 4.0,
    end: 5.9,
    words: [
      { raw: ' quiet', text: 'quiet', start: 4.0, end: 4.7 },
      { raw: ' mumble', text: 'mumble', start: 4.8, end: 5.4 }
    ]
  });
  assert.equal(mumbleVerdict.accept, true, 'quiet mumbling with small lip movement accepted');
  assert.ok(mumbleVerdict.lipRange >= 0.065 && mumbleVerdict.lipRange < 0.12);

  // 3) Short single word (6.5..6.7 s) whose lip closing motion continues in the 650 ms tail (6.7..7.2 s) -> ACCEPTED!
  for (let i = 55; i < 65; i++) pushLip(i * 0.1, 0.02);
  pushLip(6.5, 0.02);
  pushLip(6.6, 0.06);
  pushLip(6.7, 0.12);
  pushLip(6.8, 0.11);
  pushLip(6.9, 0.06);
  pushLip(7.0, 0.02);
  pushLip(7.1, 0.02);
  const shortVerdict = await gate.acceptTurn({
    start: 6.0,
    nativeStart: 6.5,
    end: 7.2,
    words: [{ raw: ' Yes.', text: 'Yes.', start: 6.5, end: 6.7 }]
  });
  assert.equal(shortVerdict.accept, true, 'short word accepts lip motion in the measured 650 ms post-sound tail');
});

test('Stage 5: silent face while other audio plays and chewing while audio plays are rejected as no_lip_motion', async () => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  let now = 1000;
  const gate = new CameraGate({ clock: () => now });
  const pushLip = (t, lipGap, outerLip, mouthW) => {
    now += 100;
    return gate.push({
      t: +t.toFixed(2),
      present: true,
      yawDeg: 0,
      pitchDeg: 18,
      lipGap,
      outerLip,
      mouthW,
      lipsMeasurable: true,
      maxVal: 200,
      meanChroma: 12
    });
  };

  // Baseline 0..0.9 s.
  for (let i = 0; i < 10; i++) pushLip(i * 0.1, 0.02, 0.24, 0.72);

  // 1) Silent face while video/other person speaks (1.0..3.0 s): tiny jitter + 1 noisy velocity blip (like Stage 1 video_playing_me_silent).
  const silentGaps = [
    0.02, 0.025, 0.022, 0.028, 0.021, 0.03, 0.048, 0.022, 0.024, 0.02, 0.026, 0.023, 0.021, 0.025, 0.022, 0.024, 0.021,
    0.026, 0.022, 0.02
  ];
  for (let i = 0; i < silentGaps.length; i++) {
    // Include one brief outerLip/mouthW jitter at i=6 (vel > 0.30, lipRange still ~0.028 < 0.065).
    pushLip(1.0 + i * 0.1, silentGaps[i], i === 6 ? 0.31 : 0.24, i === 6 ? 0.79 : 0.72);
  }
  const silentRes = await gate.acceptTurn({
    start: 0.4,
    nativeStart: 1.0,
    end: 3.4,
    words: [
      { raw: ' Video', text: 'Video', start: 1.0, end: 1.6 },
      { raw: ' narration', text: 'narration', start: 1.7, end: 2.8 }
    ]
  });
  assert.equal(silentRes.accept, false, 'silent face while video/other audio plays is rejected');
  assert.equal(silentRes.reason, 'no_lip_motion');
  assert.ok(silentRes.lipRange < 0.065);
  assert.equal(typeof silentRes.lipVel, 'number');

  // 2) Closed-mouth chewing while audio plays (4.0..6.0 s): jaw/outerLip/mouthW oscillate vigorously (vel > 0.35),
  //    but inner lips stay closed (lipGap 0.015..0.040 -> lipRange < 0.065) -> REJECTED!
  for (let i = 30; i < 40; i++) pushLip(i * 0.1, 0.02, 0.24, 0.72);
  for (let i = 0; i < 20; i++) {
    const phase = i % 4;
    const lipGap = [0.016, 0.024, 0.036, 0.022][phase];
    const outerLip = [0.22, 0.29, 0.33, 0.27][phase];
    const mouthW = [0.7, 0.76, 0.79, 0.74][phase];
    pushLip(4.0 + i * 0.1, lipGap, outerLip, mouthW);
  }
  const closedChew = await gate.acceptTurn({
    start: 3.5,
    nativeStart: 4.0,
    end: 6.2,
    words: [
      { raw: ' Background', text: 'Background', start: 4.0, end: 4.8 },
      { raw: ' voice', text: 'voice', start: 4.9, end: 5.8 }
    ]
  });
  assert.equal(closedChew.accept, false, 'closed-mouth chewing while audio plays is rejected');
  assert.equal(closedChew.reason, 'no_lip_motion');

  // 3) Slow open-mouth chewing / yawning while audio plays (7.0..9.0 s): lipGap slowly drifts 0.02 -> 0.095 over 1 s
  //    (lipRange >= 0.065, but lipVel stays slow < 0.30) -> REJECTED!
  for (let i = 60; i < 70; i++) pushLip(i * 0.1, 0.02, 0.24, 0.72);
  for (let i = 0; i < 20; i++) {
    const step = i <= 10 ? i : 20 - i;
    const lipGap = +(0.02 + step * 0.0075).toFixed(4);
    pushLip(7.0 + i * 0.1, lipGap, 0.24 + step * 0.004, 0.72);
  }
  const slowChew = await gate.acceptTurn({
    start: 6.5,
    nativeStart: 7.0,
    end: 9.2,
    words: [
      { raw: ' Slow', text: 'Slow', start: 7.0, end: 7.8 },
      { raw: ' chew', text: 'chew', start: 7.9, end: 8.8 }
    ]
  });
  assert.equal(slowChew.accept, false, 'slow chewing/yawning with low lip velocity while audio plays is rejected');
  assert.equal(slowChew.reason, 'no_lip_motion');
});

test('Stage 5: lips unmeasurable (mouth covered/out-of-frame or too few frames) accepts piece, records skip, and never live-mutes PCM', async t => {
  const { CameraGate } = require('../src/pc/camera-gate.cjs');
  const { extractFeatures } = require('../src/pc/face-tracker.cjs');
  const { lipStyle, formatDiagLine } = require('../src/pc/camera-preview-native.cjs');
  const diagnose = require('../src/setup/diagnose.cjs');
  const http = require('node:http');

  // 1) face-tracker.cjs marks lipsMeasurable=false when mouth landmarks fall below the bottom edge of the 640x480 frame.
  const lm = new Float32Array(478 * 3);
  const setPt = (idx, x, y, z = 0) => {
    lm[idx * 3] = x;
    lm[idx * 3 + 1] = y;
    lm[idx * 3 + 2] = z;
  };
  setPt(33, 90, 90);
  setPt(263, 170, 90);
  setPt(127, 60, 120);
  setPt(356, 200, 120);
  setPt(10, 130, 40);
  setPt(2, 130, 140);
  // Place mouth inside ROI at y=220 -> with roi.y=300, roi.size=256, y_frame = 520 > 480 (clipped below frame!).
  for (const idx of [0, 13, 14, 17, 61, 82, 87, 291, 312, 317]) setPt(idx, 130, 220);
  setPt(61, 100, 220);
  setPt(291, 160, 220);
  setPt(17, 130, 238);
  const outOfBounds = extractFeatures(lm, { x: 200, y: 300, size: 256 }, 640, 480);
  assert.equal(outOfBounds.lipsMeasurable, false, 'mouth clipped out of frame is flagged lipsMeasurable=false');
  const inBounds = extractFeatures(lm, { x: 200, y: 100, size: 256 }, 640, 480);
  assert.equal(inBounds.lipsMeasurable, true, 'normal in-frame mouth is flagged lipsMeasurable=true');

  // 2) Preview lipStyle hook turns green while lipsMoving=true and white while false.
  const movingStyle = lipStyle({ lipsMoving: true });
  const stillStyle = lipStyle({ lipsMoving: false });
  assert.notEqual(movingStyle.lineColor, stillStyle.lineColor, 'lipStyle highlights lips when moving');
  assert.equal(movingStyle.width, 2);
  assert.equal(stillStyle.width, 1);

  // 3) End-to-end with PcController:
  //    a) Facing with still lips MUST NOT live-mute PCM (Point 2: lips are verdict-only).
  //    b) Mouth covered (lipsMeasurable=false) -> piece accepted AND lastCameraLipSkip recorded in status() & Diagnose.
  //    c) Silent lips with measurable mouth -> dropped as no_lip_motion with lipRange & lipVel in status(), Preview HUD & Diagnose.
  let gate, onFrameCb;
  let now = 1000;
  const { c, state, input } = makeController(t, {
    cameraMode: true,
    cameraAudioDelayMs: 250,
    cameraFactory: () => ({
      start({ onState, onFrame }) {
        onFrameCb = onFrame;
        gate = new CameraGate({ onState, clock: () => now });
      },
      acceptTurn: timing => gate.acceptTurn(timing),
      stop() {},
      close() {}
    })
  });
  await c.ready();
  input.emit('capture', { action: 'start', talkback: false });
  await c.actions;

  const pushFrame = f => {
    now += 100;
    const e = gate.push(f);
    onFrameCb({
      state: gate.state,
      firstUsableT: gate.firstUsableT,
      notFacingSinceT: gate.notFacingSinceT,
      hadFacing: gate.hadFacing,
      facing: e.facing,
      present: e.present,
      t: e.t
    });
    return e;
  };

  // Push 10 silent facing frames -> PCM MUST remain unmuted (muteFromSample === Infinity)!
  for (let i = 0; i < 10; i++) {
    pushFrame({
      t: i * 0.1,
      present: true,
      yawDeg: 0,
      pitchDeg: 18,
      lipGap: 0.02,
      outerLip: 0.24,
      mouthW: 0.72,
      lipsMeasurable: true,
      maxVal: 200,
      meanChroma: 12
    });
  }
  assert.equal(c.capture.muteFromSample, Infinity, 'still lips while facing NEVER live-mute PCM');

  // Piece 1: silent facing lips (0.1..0.9 s) -> dropped as no_lip_motion!
  state.emit({
    type: 'final',
    text: 'Secret video text',
    timing: { start: 0.0, nativeStart: 0.1, end: 0.9, reason: 'silence' },
    alignedRecognizerResult: {
      tokens: [' Secret', ' video', ' text'],
      timestamps: [0.1, 0.35, 0.6],
      durations: [0.2, 0.2, 0.25]
    }
  });
  await wait(30);
  assert.equal(state.inserts.length, 0, 'silent lips piece rejected');
  const drop = c.status().lastCameraDrop;
  assert.equal(drop.reason, 'no_lip_motion');
  assert.equal(typeof drop.lipRange, 'number');
  assert.equal(typeof drop.lipVel, 'number');
  assert.ok(!JSON.stringify(drop).includes('Secret'));
  const hud = formatDiagLine(drop, null);
  assert.match(hud, /Drop: no_lip_motion r=\d+\.\d+ v=\d+\.\d+/);

  // Piece 2: mouth covered (lipsMeasurable=false, 2.0..3.0 s) -> accepted & lip skip recorded!
  for (let i = 20; i <= 30; i++) {
    pushFrame({
      t: +(i * 0.1).toFixed(2),
      present: true,
      yawDeg: 0,
      pitchDeg: 18,
      lipGap: 0.02,
      outerLip: 0.24,
      mouthW: 0.72,
      lipsMeasurable: false,
      maxVal: 200,
      meanChroma: 12
    });
  }
  state.emit({
    type: 'final',
    text: 'Hand over mouth.',
    timing: { start: 1.8, nativeStart: 2.0, end: 3.0, reason: 'silence' },
    alignedRecognizerResult: {
      tokens: [' Hand', ' over', ' mouth.'],
      timestamps: [0.2, 0.5, 0.8],
      durations: [0.25, 0.25, 0.3]
    }
  });
  await wait(30);
  assert.equal(state.inserts.length, 1, 'unmeasurable mouth piece is accepted');
  assert.equal(state.inserts[0].text, 'Hand over mouth.');
  const skip = c.status().lastCameraLipSkip;
  assert.equal(skip.reason, 'mouth_unmeasurable');
  assert.equal(skip.frames, 0);
  assert.equal(c.status().metrics.cameraLipSkipped, 1);

  // Piece 3: too few usable frames (only 2 frames in 4.0..4.8 s) -> accepted & lip skip recorded!
  pushFrame({
    t: 4.1,
    present: true,
    yawDeg: 0,
    pitchDeg: 18,
    lipGap: 0.02,
    outerLip: 0.24,
    mouthW: 0.72,
    lipsMeasurable: true,
    maxVal: 200,
    meanChroma: 12
  });
  pushFrame({
    t: 4.4,
    present: true,
    yawDeg: 0,
    pitchDeg: 18,
    lipGap: 0.02,
    outerLip: 0.24,
    mouthW: 0.72,
    lipsMeasurable: true,
    maxVal: 200,
    meanChroma: 12
  });
  state.emit({
    type: 'final',
    text: 'Brief frame drop.',
    timing: { start: 4.0, nativeStart: 4.1, end: 4.5, reason: 'silence' },
    alignedRecognizerResult: {
      tokens: [' Brief', ' frame', ' drop.'],
      timestamps: [0.1, 0.25, 0.35],
      durations: [0.1, 0.1, 0.1]
    }
  });
  await wait(30);
  assert.equal(state.inserts.length, 2, 'too-few-frames piece is accepted');
  assert.equal(c.status().lastCameraLipSkip.reason, 'too_few_frames');
  assert.equal(c.status().lastCameraLipSkip.frames, 2);

  // Diagnose reports both no_lip_motion with lip figures and lastCameraLipSkip (numbers only, no text).
  const profile = scratch('cam-lip-diag');
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ pid: process.pid, version: '0.10.2', models: 'loaded', ...c.status() }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const { port } = server.address();
  const token = 'b'.repeat(64);
  fs.writeFileSync(path.join(profile, 'auth.json'), JSON.stringify({ token }));
  fs.writeFileSync(path.join(profile, 'endpoint.json'), JSON.stringify({ pid: process.pid, port }));
  const checks = await diagnose.run({ profile });
  const diagText = diagnose.format(checks);
  assert.match(diagText, /Last camera piece dropped.*no lip movement.*lip range .*lip vel/i);
  assert.match(diagText, /Last camera lip check skipped.*too few usable frames/i);
  assert.ok(!diagText.includes('Secret'));
});

test('camera preview UI: movable, free-aspect edge resize, reset to default on hide, and UI-only lip smoothing', () => {
  const mod = require('../src/pc/camera-preview-native.cjs');
  const {
    CameraPreviewWindow,
    PREVIEW_W,
    PREVIEW_H,
    MIN_W,
    MIN_H,
    MAX_W,
    MAX_H,
    LIP_UI_HOLD_MS,
    LIP_UI_FADE_MS,
    hitTestEdge,
    applyDrag,
    blitCoverBgra,
    computeLipUi,
    lipStyle
  } = mod;

  // 1) Hit-test all 4 edges, 4 corners, and interior move region.
  assert.equal(hitTestEdge(2, 2, 320, 240), 'nw');
  assert.equal(hitTestEdge(318, 2, 320, 240), 'ne');
  assert.equal(hitTestEdge(2, 238, 320, 240), 'sw');
  assert.equal(hitTestEdge(318, 238, 320, 240), 'se');
  assert.equal(hitTestEdge(160, 2, 320, 240), 'n');
  assert.equal(hitTestEdge(160, 238, 320, 240), 's');
  assert.equal(hitTestEdge(2, 120, 320, 240), 'w');
  assert.equal(hitTestEdge(318, 120, 320, 240), 'e');
  assert.equal(hitTestEdge(160, 120, 320, 240), 'move');

  // 2) Move, expand, contract, free-aspect reshape, and min/max clamping.
  const base = { startMouseX: 500, startMouseY: 500, startX: 400, startY: 300, startW: 320, startH: 240 };
  assert.deepEqual(applyDrag({ ...base, mode: 'move' }, 450, 540), { x: 350, y: 340, w: 320, h: 240 });
  assert.deepEqual(applyDrag({ ...base, mode: 'e' }, 680, 500), { x: 400, y: 300, w: 500, h: 240 });
  assert.deepEqual(applyDrag({ ...base, mode: 's' }, 500, 660), { x: 400, y: 300, w: 320, h: 400 });
  assert.deepEqual(applyDrag({ ...base, mode: 'nw' }, 460, 470), { x: 360, y: 270, w: 360, h: 270 });
  assert.deepEqual(applyDrag({ ...base, mode: 'se' }, 0, 0), { x: 400, y: 300, w: MIN_W, h: MIN_H });
  assert.deepEqual(applyDrag({ ...base, mode: 'se' }, 3000, 3000), { x: 400, y: 300, w: MAX_W, h: MAX_H });
  // Clamping from west/north keeps opposite edge anchored.
  const clampedW = applyDrag({ ...base, mode: 'w' }, 900, 500);
  assert.equal(clampedW.w, MIN_W);
  assert.equal(clampedW.x + clampedW.w, base.startX + base.startW);

  // 3) Aspect-preserving cover blit fills any reshaped rectangle without stretching.
  const src = new Uint8Array(4 * 4 * 4).fill(180);
  const dst = new Uint8Array(8 * 4 * 4);
  const map = blitCoverBgra(src, 4, 4, dst, 8, 4);
  assert.equal(map.scale, 2);
  assert.equal(map.ox, 0);
  assert.equal(map.oy, -2);
  assert.equal(dst[0], 180);
  assert.equal(dst[3], 255);

  // 4) UI-only lip visual smoothing: holds across short syllable dips, fades smoothly, clears on look-away/no-face.
  const t0 = 10000;
  const active = computeLipUi({ present: true, facing: true, lipsMoving: true }, 0, t0);
  assert.equal(active.glow, 1);
  assert.equal(active.activeAt, t0);
  const held = computeLipUi(
    { present: true, facing: true, lipsMoving: false },
    active.activeAt,
    t0 + LIP_UI_HOLD_MS - 50
  );
  assert.equal(held.glow, 1, 'holds green across short mid-sentence syllable dip');
  const fading = computeLipUi(
    { present: true, facing: true, lipsMoving: false },
    active.activeAt,
    t0 + LIP_UI_HOLD_MS + LIP_UI_FADE_MS / 2
  );
  assert.ok(fading.glow > 0.3 && fading.glow < 0.7, 'fades smoothly instead of snapping');
  const idle = computeLipUi(
    { present: true, facing: true, lipsMoving: false },
    active.activeAt,
    t0 + LIP_UI_HOLD_MS + LIP_UI_FADE_MS + 10
  );
  assert.equal(idle.glow, 0);
  assert.equal(computeLipUi({ present: true, facing: false, lipsMoving: false }, active.activeAt, t0 + 100).glow, 0);
  assert.equal(computeLipUi({ present: false, facing: false, lipsMoving: false }, active.activeAt, t0 + 100).glow, 0);

  const greenStyle = lipStyle({ lipsMoving: true }, 1);
  const whiteStyle = lipStyle({ lipsMoving: false }, 0);
  assert.equal(greenStyle.width, 2);
  assert.equal(greenStyle.innerWidth, 1);
  assert.equal(whiteStyle.width, 1);
  assert.notEqual(greenStyle.lineColor, whiteStyle.lineColor);
  assert.notEqual(greenStyle.innerColor, whiteStyle.innerColor);

  // 5) Live native preview window: non-activating WM_MOUSEACTIVATE, resize/move updates bounds, hide() resets to default.
  const win = new CameraPreviewWindow();
  try {
    const defX = win.x;
    const defY = win.y;
    assert.equal(win.w, PREVIEW_W);
    assert.equal(win.h, PREVIEW_H);
    assert.equal(win._wndProc(win.hwnd, 0x0021, 0, 0), 3, 'WM_MOUSEACTIVATE returns MA_NOACTIVATE');

    const bgra = new Uint8Array(PREVIEW_W * PREVIEW_H * 4).fill(60);
    const landmarks = new Float32Array(478 * 2);
    win.showFrame({
      bgra,
      landmarks,
      srcW: 640,
      srcH: 480,
      present: true,
      state: 'ready',
      facing: true,
      lipsMoving: true
    });
    assert.equal(win.visible, true);
    assert.ok(win.lastLipActiveAt > 0);

    win._applyBounds(120, 90, 480, 210);
    assert.equal(win.x, 120);
    assert.equal(win.y, 90);
    assert.equal(win.w, 480);
    assert.equal(win.h, 210);

    // Normal dictation stop calls hide(): preserves custom size, shape, and position across dictations.
    win.hide();
    assert.equal(win.visible, false);
    assert.equal(win.x, 120);
    assert.equal(win.y, 90);
    assert.equal(win.w, 480);
    assert.equal(win.h, 210);
    assert.equal(win.lastLipActiveAt, 0);

    // Explicit resetBounds() (e.g. unticking Camera mode) restores default size, shape, and position.
    win.resetBounds();
    assert.equal(win.w, PREVIEW_W);
    assert.equal(win.h, PREVIEW_H);
    assert.equal(win.x, defX);
    assert.equal(win.y, defY);
  } finally {
    win.close();
  }
});

test('tray menu hides Camera preview when Camera mode is unticked and shows running Version at the bottom', () => {
  const k = require('koffi');
  const u = k.load('user32.dll');
  const itemCount = u.func('int __stdcall GetMenuItemCount(void *menu)');
  const itemText = u.func('int __stdcall GetMenuStringW(void *menu, uint32 item, uint16 *buf, int max, uint32 flags)');
  const destroyMenu = u.func('int __stdcall DestroyMenu(void *menu)');
  const { NativeTray } = require('../src/pc/windows-tray-native.cjs');

  function readLabels(menu) {
    const out = [];
    for (let i = 0; i < itemCount(menu); i++) {
      const b = Buffer.alloc(512);
      const n = itemText(menu, i, b, 256, 0x400);
      out.push(n ? b.subarray(0, n * 2).toString('utf16le') : '---');
    }
    return out;
  }

  function buildLabels(state) {
    const fake = Object.assign(Object.create(NativeTray.prototype), { state, closed: false });
    const menu = fake.buildMenu();
    try {
      return readLabels(menu);
    } finally {
      destroyMenu(menu);
    }
  }

  // Camera mode OFF -> Camera preview is hidden, Version is shown at the bottom.
  const off = buildLabels({
    models: 'loaded',
    readMode: 'talkback',
    fullReply: false,
    badge: true,
    cameraMode: false,
    cameraPreview: true,
    version: '0.10.2'
  });
  assert.ok(off.includes('Camera mode'), 'Camera mode toggle is visible');
  assert.ok(!off.includes('Camera preview'), 'Camera preview is hidden while Camera mode is unticked');
  assert.equal(off.at(-2), '---');
  assert.equal(off.at(-1), 'Version: 0.10.2');

  // Camera mode ON -> Camera preview appears right below Camera mode, Version stays at the bottom.
  const on = buildLabels({
    models: 'loaded',
    readMode: 'talkback',
    fullReply: false,
    badge: true,
    cameraMode: true,
    cameraPreview: true,
    version: '0.10.2'
  });
  const camIdx = on.indexOf('Camera mode');
  assert.ok(camIdx >= 0);
  assert.equal(on[camIdx + 1], 'Camera preview', 'Camera preview appears under Camera mode when ticked');
  assert.equal(on.at(-2), '---');
  assert.equal(on.at(-1), 'Version: 0.10.2');

  // Legacy tray state without version keeps bottom at Quit Confab (existing tray tests stay unmodified).
  const legacy = buildLabels({ models: 'loaded', readMode: 'talkback', fullReply: false, badge: true });
  assert.equal(legacy.at(-1), 'Quit Confab');
});

test('camera preview preserves bounds across dictations, resets on untick or 15-min inactivity', async t => {
  const { createCameraPool, PREVIEW_IDLE_RESET_MS } = require('../src/pc/camera-session.cjs');
  assert.equal(PREVIEW_IDLE_RESET_MS, 15 * 60 * 1000, 'default preview inactivity reset is 15 minutes');

  const dir = scratch('cam-preview-idle');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const modelDir = path.join(dir, 'assets', 'models', 'mediapipe-face');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'blaze_face_short_range.onnx'), 'stub');
  fs.writeFileSync(path.join(modelDir, 'face_landmarks.onnx'), 'stub');
  const fakeWorker = path.join(dir, 'idle-fake-worker.cjs');
  fs.writeFileSync(
    fakeWorker,
    `'use strict';
const { parentPort } = require('node:worker_threads');
let timer = null, sid = 0;
parentPort.postMessage({ type: 'ready', powerThrottlingOff: true });
parentPort.on('message', m => {
  if (m.op === 'start') {
    sid = m.sessionId;
    parentPort.postMessage({ id: m.id, ok: true, value: { name: 'Fake', w: 640, h: 480, openMs: 1 } });
    timer = setInterval(() => {
      parentPort.postMessage({
        type: 'frame',
        sessionId: sid,
        present: true,
        yawDeg: 0,
        pitchDeg: 18,
        maxVal: 200,
        meanChroma: 12,
        inferMs: 2,
        srcW: 640,
        srcH: 480,
        previewBgra: new Uint8Array(16),
        landmarks: new Float32Array(478 * 2)
      });
    }, 15);
  } else if (m.op === 'stop' || m.op === 'close') {
    clearInterval(timer);
    parentPort.postMessage({ id: m.id, ok: true });
  }
});`
  );

  let created = 0,
    hides = 0,
    resets = 0,
    closes = 0;
  let previewEnabled = true;
  const pool = createCameraPool(dir, {
    workerPath: fakeWorker,
    previewIdleMs: 120,
    getPreview: () => previewEnabled,
    createPreview: () => {
      created++;
      return {
        showFrame: () => {},
        hide: () => hides++,
        reset: () => resets++,
        close: () => closes++
      };
    }
  });
  t.after(() => pool.close());

  // Session 1 -> stop -> Session 2: reuses the same preview instance (size/shape/place preserved).
  const s1 = pool.createSession();
  await s1.start({ audioTime: () => 0.5 });
  await wait(45);
  await s1.stop();
  assert.equal(created, 1);
  assert.equal(closes, 0, 'stopping dictation hides preview without resetting bounds');
  assert.ok(hides >= 1);

  const s2 = pool.createSession();
  await s2.start({ audioTime: () => 0.5 });
  await wait(45);
  assert.equal(created, 1, 'second dictation keeps the same preview instance and custom bounds');

  // Unticking Camera mode mid-dictation triggers reset() on the active preview.
  pool.resetPreview();
  assert.equal(resets, 1, 'resetPreview resets active preview bounds back to default');
  await s2.stop();

  // Confab activity resets the inactivity countdown (keeps preview alive past 120 ms when touched at 60 ms).
  await wait(60);
  pool.touchActivity();
  await wait(70);
  assert.equal(closes, 0, 'recent Confab activity defers preview inactivity reset');

  // After full inactivity period without Confab use, preview closes so next open starts fresh at default bounds.
  await wait(90);
  assert.equal(closes, 1, 'inactivity period resets preview back to default');

  // Next dictation creates a fresh preview at default bounds; unticking Camera preview closes/resets it immediately.
  const s3 = pool.createSession();
  await s3.start({ audioTime: () => 0.5 });
  await wait(45);
  assert.equal(created, 2);
  await s3.stop();
  previewEnabled = false;
  pool.setPreview(false);
  assert.equal(closes, 2, 'unticking Camera preview closes/resets preview immediately');
});

test('tray menu stays open after toggle/setting clicks and closes on dialogs or quit', async () => {
  const { NativeTray, shouldKeepMenuOpen } = require('../src/pc/windows-tray-native.cjs');

  // Toggles, modes, speeds, and controls keep the tray menu open.
  for (const action of [
    'cameraMode',
    'cameraPreview',
    'badge',
    'mode:talkback',
    'mode:off',
    'fullReply',
    'speed:1.25',
    'pause',
    'mute',
    'checkUpdates',
    'replayLast',
    'resumeLast'
  ]) {
    assert.equal(shouldKeepMenuOpen(action), true, action + ' should keep tray menu open');
  }
  // Dialogs and lifecycle actions close the tray menu.
  for (const action of [
    'quit',
    'restart',
    'uninstall',
    'installUpdate',
    'vocabulary',
    'agents',
    'diagnose',
    'voice',
    'checkNow',
    null
  ]) {
    assert.equal(shouldKeepMenuOpen(action), false, String(action) + ' should close tray menu');
  }

  // actionDone reopens the menu at the original anchor with reopen=true only for matching seq.
  const reopened = [];
  const fake = Object.assign(Object.create(NativeTray.prototype), {
    closed: false,
    menuOpen: false,
    pendingReopen: { seq: 4, pos: { x: 1420, y: 980 } },
    menu(pos, opts) {
      reopened.push({ pos, opts });
    }
  });
  fake.actionDone(3); // stale seq ignored
  await wait(10);
  assert.equal(reopened.length, 0);
  fake.actionDone(4); // matching seq reopens in place with no animation
  await wait(10);
  assert.deepEqual(reopened, [{ pos: { x: 1420, y: 980 }, opts: { reopen: true } }]);
  assert.equal(fake.pendingReopen, null);
});

test('camera mode reads a reply aloud while the session stays open; the microphone follows Speaker mode; normal dictation still holds replies', async t => {
  const pcm = value => {
    const b = Buffer.alloc(1600 * 2);
    for (let i = 0; i < 1600; i++) b.writeInt16LE(value, i * 2);
    return b;
  };
  const silent = b => b.every(byte => byte === 0);
  // Fake speech: playback lasts until the test lets it finish.
  const fakeSpeech = ({ engine, audio }) => {
    const speech = { started: 0, finish: null };
    engine.synthesize = async (text, { onChunk }) => {
      onChunk(Buffer.from(text));
      return [];
    };
    audio.playWav = () => {
      speech.started++;
      return new Promise(resolve => (speech.finish = resolve));
    };
    return speech;
  };

  // 1. Speaker mode on, no delay line: the reply plays without the session being stopped, and the microphone is muted.
  const cam = makeController(t, { cameraMode: true, cameraAudioDelayMs: 0 });
  const speech = fakeSpeech(cam);
  cam.c.setSpeakerMode(true);
  await cam.c.ready();
  cam.input.emit('capture', { action: 'start', talkback: true });
  await cam.c.actions;
  cam.state.emit(turn('Why do the tokens expire early', 0, 2));
  await wait(20);
  assert.equal(cam.state.inserts.length, 1);
  cam.state.onData(pcm(1000));
  assert.equal(silent(cam.state.audioChunks.at(-1)), false, 'the microphone is live before the reply');

  assert.equal(cam.c.reply('The clock on the server is wrong.'), true);
  await wait(60);
  assert.equal(speech.started, 1, 'the reply plays while the camera session is still open');
  assert.equal(cam.c.lastSpeech.state, 'playing');
  assert.equal(cam.c.status().camera.on, true, 'the session was not ended to play it');
  assert.equal(cam.state.stops, 0, 'the microphone stream stays open');
  assert.equal(cam.c.status().camera.replyMuted, true);
  assert.equal(cam.c.badgeState().name, 'pasted', 'the Pasted flash of the piece just pasted is shown first');
  cam.state.onData(pcm(2000));
  assert.equal(silent(cam.state.audioChunks.at(-1)), true, 'the reply never reaches the recogniser');
  assert.equal(cam.state.audioChunks.at(-1).length, 3200, 'muted audio keeps its length, so timings stay exact');

  // The reply ends: the microphone opens after the tail, never at once.
  speech.finish();
  await wait(60);
  assert.equal(cam.c.lastSpeech.state, 'completed');
  cam.state.onData(pcm(3000));
  assert.equal(silent(cam.state.audioChunks.at(-1)), true, 'still muted during the tail after the reply');
  await wait(450);
  assert.equal(cam.c.status().camera.replyMuted, false);
  cam.state.onData(pcm(4000));
  assert.equal(silent(cam.state.audioChunks.at(-1)), false, 'the microphone is live again after the reply');

  // The next piece is pasted as usual, and a second reply is read too.
  cam.state.emit(turn('and how do I fix it', 20, 22));
  await wait(20);
  assert.equal(cam.state.inserts.length, 2, 'dictation goes on in the same session');
  assert.equal(cam.c.reply('Set the time with NTP.'), true);
  await wait(60);
  assert.equal(speech.started, 2);
  assert.equal(cam.c.status().camera.replyMuted, true);
  speech.finish();
  await wait(520);
  assert.equal(cam.c.status().camera.replyMuted, false);
  assert.equal(cam.c.status().camera.on, true);

  // 2. Speaker mode on, with the 250 ms delay line: the reply's start and end are exact in microphone samples. What
  // was said before the reply started still passes, and ending the mute never lets through reply audio still in the
  // delay line.
  const delayed = makeController(t, { cameraMode: true, cameraAudioDelayMs: 250 });
  const delayedSpeech = fakeSpeech(delayed);
  delayed.c.setSpeakerMode(true);
  await delayed.c.ready();
  delayed.input.emit('capture', { action: 'start', talkback: true });
  await delayed.c.actions;
  for (const value of [100, 200, 300]) delayed.state.onData(pcm(value)); // 0.0-0.3 s: the user, before the reply
  assert.equal(delayed.c.reply('A short answer.'), true);
  await wait(60);
  assert.equal(delayedSpeech.started, 1);
  assert.equal(delayed.c.badgeState().name, 'camera-speaking');
  assert.equal(describe({ name: 'camera-speaking' }).label, '♪ Speaking — muted');
  for (const value of [400, 500, 600]) delayed.state.onData(pcm(value)); // 0.3-0.6 s: the reply
  delayedSpeech.finish();
  await wait(520);
  assert.equal(delayed.c.status().camera.replyMuted, false);
  assert.equal(delayed.c.badgeState().name, 'camera-talkback');
  for (const value of [700, 800, 900, 1000]) delayed.state.onData(pcm(value)); // 0.6-1.0 s: the user again
  delayed.input.emit('capture', { action: 'end' });
  await delayed.c.actions;
  assert.deepEqual(
    delayed.state.audioChunks.map(b => b.readInt16LE(0)),
    [100, 200, 300, 0, 0, 0, 700, 800, 900, 1000],
    'only the samples recorded while the reply played are silenced'
  );

  // 3. Speaker mode off (earphones): the reply plays and the microphone stays open, so dictation goes on over it.
  const open = makeController(t, { cameraMode: true, cameraAudioDelayMs: 0 });
  const openSpeech = fakeSpeech(open);
  await open.c.ready();
  open.input.emit('capture', { action: 'start', talkback: true });
  await open.c.actions;
  assert.equal(open.c.reply('You can talk over this one.'), true);
  await wait(60);
  assert.equal(openSpeech.started, 1, 'the reply plays while the session is open');
  assert.equal(open.c.status().camera.replyMuted, false, 'no mute without Speaker mode');
  assert.equal(open.c.badgeState().name, 'camera-talkback');
  open.state.onData(pcm(1000));
  assert.equal(silent(open.state.audioChunks.at(-1)), false, 'the microphone stays open while the reply plays');
  open.state.emit(turn('said over the reply', 0, 0.1));
  await wait(20);
  assert.equal(open.state.inserts.length, 1, 'and what is said over it is pasted');
  openSpeech.finish();
  await wait(20);

  // 4. Camera mode off: a reply still waits for the dictation to end, exactly as before.
  const plain = makeController(t, { cameraMode: false });
  const plainSpeech = fakeSpeech(plain);
  plain.c.setSpeakerMode(true);
  await plain.c.ready();
  plain.input.emit('capture', { action: 'start', talkback: true });
  await plain.c.actions;
  assert.equal(plain.c.reply('This waits for the recording.'), true);
  await wait(120);
  assert.equal(plainSpeech.started, 0, 'normal dictation holds the reply while recording');
  assert.equal(plain.c.lastSpeech.state, 'queued');
  plain.state.onData(pcm(1000));
  assert.equal(silent(plain.state.audioChunks.at(-1)), false, 'normal dictation is never muted');
  plain.input.emit('capture', { action: 'end' });
  await plain.c.actions;
  plain.state.emit({ type: 'capture-done' });
  await wait(120);
  assert.equal(plainSpeech.started, 1, 'the held reply plays once the dictation has ended');
  plainSpeech.finish();
  await wait(20);
});

test('Ctrl+Shift+0 never ends a camera-mode session: it stops a reply, discards what is not pasted yet, or resumes a stopped reply', async t => {
  const pcm = value => {
    const b = Buffer.alloc(1600 * 2);
    for (let i = 0; i < 1600; i++) b.writeInt16LE(value, i * 2);
    return b;
  };
  const silent = b => b.every(byte => byte === 0);
  let verdict = null; // when set, the camera's answer for the next piece waits for the test
  const { c, state, input, engine, audio, gate } = makeController(t, {
    cameraMode: true,
    cameraAudioDelayMs: 0,
    cameraFactory: () => ({
      start({ onState }) {
        onState('ready');
      },
      acceptTurn: () => (verdict ? verdict.promise : { accept: true }),
      stop() {},
      close() {}
    })
  });
  const speech = { started: 0, finish: null };
  engine.synthesize = async (text, { onChunk }) => {
    onChunk(Buffer.from(text));
    return [];
  };
  audio.playWav = () => {
    speech.started++;
    return new Promise(resolve => (speech.finish = resolve));
  };
  audio.stopPlayback = () => speech.finish?.();
  c.setSpeakerMode(true);
  await c.ready();
  assert.equal(input.sessionKept(), false, 'no camera session yet');
  input.emit('capture', { action: 'start', talkback: true });
  await c.actions;
  assert.equal(input.sessionKept(), true, 'the input is told that Cancel keeps this session');
  const press = async () => {
    input.emit('disarmed', { recording: false, voice: false, kept: true });
    await c.actions;
    await wait(10);
  };
  const open = message => {
    assert.equal(c.status().camera.on, true, message + ': the session is still open');
    assert.equal(state.cancelled, 0, message + ': the recording was not cancelled');
    assert.equal(state.stops, 0, message + ': the microphone stream stays open');
  };

  // Nothing to stop, discard or resume: a soft tick, nothing else.
  await press();
  open('idle press');
  assert.equal(state.cues.at(-1), 'tick');
  assert.equal(state.turnFlushes, 0);

  // A pasted piece, with its talk-back waiting for the message to be sent.
  state.emit(turn('Why do the tokens expire early', 0, 0.2));
  await wait(20);
  assert.equal(state.inserts.length, 1);
  assert.equal(gate.status().pending, 'dictation');

  // 1. A reply is being read: the press stops only the reply, and the microphone opens after the tail.
  assert.equal(c.reply('The clock on the server is wrong. Set it with NTP. Then restart the service.'), true);
  await wait(60);
  assert.equal(speech.started, 1);
  assert.equal(c.status().camera.replyMuted, true);
  await press();
  open('press while a reply plays');
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(state.cues.at(-1), 'tick');
  assert.equal(state.inserts.length, 1, 'text already pasted is left alone');
  assert.equal(gate.status().pending, 'dictation', 'the waiting talk-back is left alone');
  await wait(450);
  assert.equal(c.status().camera.replyMuted, false, 'the microphone opens once the stopped reply has died away');
  state.onData(pcm(1000));
  assert.equal(silent(state.audioChunks.at(-1)), false);

  // 2. Dictated but not pasted yet: the turn still being spoken is ended at its next pause and dropped whole.
  for (let i = 0; i < 10; i++) state.onData(pcm(1000)); // the microphone is now 1.1 s into the session
  state.emit({ type: 'activity' });
  await press();
  open('press while speaking');
  assert.equal(state.cues.at(-1), 'disarmCue', 'the cancel cue says something was thrown away');
  assert.equal(state.turnFlushes, 1, 'the turn is ended at its next pause instead of after the full settle');
  assert.equal(speech.started, 1, 'a press that discards does not resume the reply');
  for (let i = 0; i < 10; i++) state.onData(pcm(1000)); // 2.1 s
  state.emit(turn('no scrap that', 0.6, 2.0));
  await wait(20);
  assert.equal(state.inserts.length, 1, 'the turn that was being spoken at the press is not pasted');
  // What is said after it is pasted as usual.
  for (let i = 0; i < 20; i++) state.onData(pcm(1000)); // 4.1 s
  state.emit(turn('and how do I fix it', 3.0, 4.0));
  await wait(20);
  assert.equal(state.inserts.length, 2);
  assert.equal(state.inserts[1].text, 'and how do I fix it');

  // A long turn that arrives in 24 s parts is dropped whole too, whichever part the press fell in.
  for (let i = 0; i < 10; i++) state.onData(pcm(1000)); // 5.1 s
  state.emit({ type: 'activity' });
  state.emit(turn('first part of a long one', 4.5, 5.0, 'length-limit'));
  await press();
  for (let i = 0; i < 10; i++) state.onData(pcm(1000)); // 6.1 s
  state.emit(turn('second part', 5.0, 5.5, 'length-limit'));
  state.emit(turn('and its end', 5.5, 6.0));
  await wait(20);
  assert.equal(state.inserts.length, 2, 'no part of the discarded long turn is pasted');

  // A piece that has ended but is still waiting for the camera's answer is dropped as well.
  let release;
  verdict = { promise: new Promise(r => (release = r)) };
  for (let i = 0; i < 20; i++) state.onData(pcm(1000)); // 8.1 s
  state.emit(turn('waiting for the camera', 7.0, 8.0));
  await wait(20);
  assert.equal(state.inserts.length, 2, 'not pasted yet');
  await press();
  assert.equal(state.cues.at(-1), 'disarmCue');
  release({ accept: true });
  verdict = null;
  await wait(20);
  assert.equal(state.inserts.length, 2, 'the waiting piece is not pasted after the press');
  assert.equal(gate.status().pending, 'dictation', 'the talk-back for the pasted text is still waiting');

  // 3. Nothing playing and nothing to discard: the press resumes the stopped reply.
  await press();
  open('press that resumes');
  await wait(60);
  assert.equal(speech.started, 2, 'the stopped reply is read again from where it stopped');
  assert.equal(c.lastSpeech.state, 'playing');
  speech.finish();
  await wait(520);

  // However often it is pressed, the session stays; only the dictation key ends it.
  for (let i = 0; i < 4; i++) await press();
  open('repeated presses');
  input.emit('capture', { action: 'end' });
  await c.actions;
  assert.equal(state.ends, 1, 'Ctrl+Shift+8 or 7 ends the session');
  state.emit({ type: 'capture-done' });
  await wait(20);
  assert.equal(c.status().camera.on, false);
  assert.equal(input.sessionKept(), false);
});
