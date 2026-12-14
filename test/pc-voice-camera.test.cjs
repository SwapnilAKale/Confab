'use strict';
// Voice mode with Camera mode on: the one Camera mode setting covers voice mode too. Every turn is judged by the camera as
// a camera dictation piece is (looking away or still lips: not sent), a reply stops for the user's voice only while they
// face the screen with their lips moving (never with Speaker mode on), turns end early when the user turns away, the
// camera failing ends voice mode, and only sent speech keeps voice mode open. With Camera mode off nothing of it runs.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events');
const { PcController } = require('../src/pc/controller.cjs'),
  { TalkbackGate } = require('../src/pc/talkback.cjs'),
  { CameraGate } = require('../src/pc/camera-gate.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));

// A camera session the test steers: `live` answers speakingNow, `verdict` answers acceptTurn (a value or a function).
function fakeCamera() {
  const cam = {
    live: { speaking: true },
    verdict: { accept: true },
    judged: [],
    liveAsked: 0,
    started: 0,
    stopped: 0,
    closed: 0,
    opts: null,
    startError: null,
    start(opts) {
      cam.started++;
      cam.opts = opts;
      if (cam.startError) {
        opts.onError(cam.startError);
        return;
      }
      opts.onState?.('ready');
    },
    acceptTurn(timing) {
      cam.judged.push(timing);
      return typeof cam.verdict === 'function' ? cam.verdict(timing) : cam.verdict;
    },
    speakingNow() {
      cam.liveAsked++;
      return cam.live;
    },
    stop() {
      cam.stopped++;
    },
    close() {
      cam.closed++;
    }
  };
  return cam;
}

function voiceCameraController(
  t,
  { cameraMode = true, camera = fakeCamera(), speakerMode, voiceIdleMs, lookAwayFlushDelayMs, clock } = {}
) {
  const state = {
    inserts: [],
    requests: [],
    notices: [],
    starts: [],
    engineOptions: [],
    gates: [],
    stops: 0,
    stopPlayback: 0,
    turnFlushes: 0,
    cues: [],
    cameraCreated: 0
  };
  const gate = new TalkbackGate();
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    hotkeys: { voice: { label: 'Ctrl+Shift+6' } },
    request: async action => {
      state.requests.push(action);
    },
    close() {},
    api: { setClipboard() {} },
    insert: async (text, autoSend) => {
      state.inserts.push({ text, autoSend });
      return { status: 'inserted', submitted: true, reason: 'enter_queued', clipboardRestored: true };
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
      return { communications: true };
    },
    stop: async () => {
      state.stops++;
    },
    stopPlayback() {
      state.stopPlayback++;
    },
    close: async () => {}
  });
  const engine = new EventEmitter();
  Object.assign(engine, {
    state: 'loaded',
    start: async (id, emit, options) => {
      state.emit = emit;
      state.engineOptions.push(options || null);
    },
    audio() {},
    flushTurn() {
      state.turnFlushes++;
    },
    playbackGate(id, active, options) {
      state.gates.push({ active, ...(options || {}) });
    },
    end() {},
    cancel() {
      state.cancelled = true;
    },
    close() {},
    synthesize: async () => []
  });
  const c = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    cameraMode,
    cameraFactory: () => {
      state.cameraCreated++;
      return camera;
    },
    onTalkback: text => gate.dictated(text),
    onDisarm: () => gate.disarm(),
    notify: {
      failure: m => {
        state.notices.push(m);
        return true;
      },
      badge() {},
      close: async () => {}
    },
    saveDraft() {},
    clearDraft() {},
    ...(speakerMode !== undefined ? { speakerMode } : {}),
    ...(voiceIdleMs ? { voiceIdleMs } : {}),
    ...(lookAwayFlushDelayMs !== undefined ? { lookAwayFlushDelayMs } : {}),
    ...(clock ? { clock } : {})
  });
  t.after(() => c.close());
  return { c, state, input, camera };
}
async function startVoice(c, input) {
  input.emit('voice', { action: 'start' });
  await c.actions;
}
// `seconds` of a 200 Hz tone at `amplitude` (0-1), as 16 kHz PCM16 in 20 ms chunks.
function tone(seconds, amplitude) {
  const out = [];
  const n = Math.round(seconds * 16000);
  for (let off = 0; off < n; off += 320) {
    const len = Math.min(320, n - off),
      pcm = Buffer.alloc(len * 2);
    for (let i = 0; i < len; i++)
      pcm.writeInt16LE(Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * 200 * (off + i)) / 16000)), i * 2);
    out.push(pcm);
  }
  return out;
}
function feed(state, chunks, after = () => {}) {
  chunks.forEach((pcm, i) => {
    state.onData(pcm);
    after(i);
  });
}
const turn = (text, start = 0, end = 1, reason = 'endpoint') => ({
  type: 'final',
  text,
  timing: { start, end, reason }
});
// The user speaks over a reply for `seconds`; the camera's answer may change per 20 ms chunk (`live(i)`).
function speakOverReply(state, camera, seconds, live = () => ({ speaking: true }), { gated = false, tick } = {}) {
  let stoppedAt = null;
  const before = state.stopPlayback;
  feed(state, tone(seconds, 0.08), i => {
    tick?.(i);
    camera.live = live(i);
    state.emit({
      type: 'activity',
      utteranceId: gated ? 'gate' : 'b',
      timing: { start: 4, end: 4.75 + i * 0.02 },
      strong: true,
      ...(gated ? { gated: true } : {})
    });
    if (stoppedAt === null && state.stopPlayback > before) stoppedAt = i;
  });
  return stoppedAt;
}

test('Camera mode off: voice mode never opens the camera and asks the engine for voice mode only', async t => {
  const { c, state, input, camera } = voiceCameraController(t, { cameraMode: false });
  await c.ready();
  await startVoice(c, input);
  assert.equal(state.cameraCreated, 0, 'the camera factory is never called');
  assert.deepEqual(state.engineOptions, [{ voice: true }]);
  assert.deepEqual(state.starts, [{ communications: true }]);
  assert.equal('camera' in c.status().voice, false, 'no camera in the voice status');
  assert.equal(c.capture.voiceCamera, undefined);
  c.lastSpeech = { state: 'playing' };
  feed(state, tone(3, 0.002));
  assert.notEqual(speakOverReply(state, camera, 1), null, 'the voice alone interrupts, as before');
  assert.equal(camera.liveAsked, 0);
  state.emit(turn('send this whole turn', 6, 7));
  await wait(15);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['send this whole turn']
  );
  assert.equal(camera.judged.length, 0, 'no camera verdict');
});

test('Camera mode on: voice mode opens the camera on the same echo-cancelled microphone; turns are judged and sent, dropped or trimmed', async t => {
  const { c, state, input, camera } = voiceCameraController(t);
  await c.ready();
  await startVoice(c, input);
  assert.equal(state.cameraCreated, 1);
  assert.equal(camera.started, 1);
  assert.deepEqual(state.engineOptions, [{ voice: true, camera: true }], 'voice turn end plus early turn flush');
  assert.deepEqual(state.starts, [{ communications: true }], 'the echo-cancelled voice microphone, no delay line');
  assert.deepEqual(c.status().voice.camera, { state: 'ready' });
  assert.equal(c.status().camera.on, false, 'not a camera dictation session');
  assert.equal(camera.opts.audioTime(), 0, 'frames are timed in microphone samples');
  assert.equal(camera.opts.voice, true, 'the preview is labelled voice mode');
  assert.equal(camera.opts.talkback, undefined);
  feed(state, tone(0.5, 0.002));
  assert.equal(camera.opts.audioTime(), 0.5);

  // Accepted: sent with Enter, as without the camera.
  state.emit(turn('run the tests please', 1, 2));
  await wait(15);
  assert.deepEqual(state.inserts, [{ text: 'run the tests please', autoSend: true }]);
  assert.equal(camera.judged.length, 1);
  assert.equal(camera.judged[0].start, 1);
  assert.equal(camera.judged[0].end, 2);

  // Dropped: looking away (or still lips), as a camera dictation piece.
  camera.verdict = { accept: false, reason: 'looking_away', presentShare: 1, facingShare: 0, maxAwaySec: 1 };
  state.emit(turn('talking to someone else', 3, 4));
  await wait(15);
  assert.equal(state.inserts.length, 1, 'not sent');
  assert.equal(c.status().lastCameraDrop.reason, 'looking_away');
  camera.verdict = { accept: false, reason: 'no_lip_motion' };
  state.emit(turn('a video talking nearby', 5, 6));
  await wait(15);
  assert.equal(state.inserts.length, 1, 'not sent');
  assert.equal(c.status().lastCameraDrop.reason, 'no_lip_motion');

  // Trimmed: the words after the user turned away are cut.
  camera.verdict = { accept: true, trimmed: true, keepWords: 3, trimmedWords: 2, trimmedSec: 0.6, maxAwaySec: 1.2 };
  state.emit(turn('rename the function oh hi', 7, 8.5));
  await wait(15);
  assert.equal(state.inserts.at(-1).text, 'rename the function');
  assert.equal(c.status().metrics.cameraTrimmed, 1);

  // Lips not measurable: accepted, as in dictation.
  camera.verdict = { accept: true, lipSkipped: true, lipSkipReason: 'mouth_unmeasurable', lipFrames: 0 };
  state.emit(turn('my hand is on my chin', 9, 10));
  await wait(15);
  assert.equal(state.inserts.at(-1).text, 'my hand is on my chin');
  assert.equal(c.status().lastCameraLipSkip.reason, 'mouth_unmeasurable');

  // The voice key ends voice mode and stops the camera; it is closed once the last turn is handled.
  input.emit('voice', { action: 'stop' });
  await c.actions;
  assert.equal(camera.stopped, 1);
  state.emit({ type: 'capture-done' });
  await wait(15);
  assert.ok(camera.closed >= 1);
  assert.equal(c.status().voice.on, false);
});

test('Camera mode on: a reply stops only while the user faces the screen with lips moving; refused interruptions are counted once per burst', async t => {
  const { c, state, input, camera } = voiceCameraController(t);
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  feed(state, tone(3, 0.002));
  // Looking away, or facing with still lips (a video, someone else): the reply goes on.
  const away = speakOverReply(state, camera, 1, () => ({ speaking: false, reason: 'looking_away' }));
  assert.equal(away, null, 'no interruption while looking away');
  assert.equal(c.lastSpeech.state, 'playing');
  assert.equal(c.status().metrics.cameraRefusedInterrupts, 1, 'one burst, one refusal');
  assert.equal(c.status().lastCameraRefusal.reason, 'looking_away');
  assert.equal(c.badgeState().name, 'voice-speaking', 'not shown as listening');
  assert.equal(c.status().metrics.interruptions, 0);
  // The lips are seen moving 0.3 s into the user's speech: the reply stops then.
  feed(state, tone(3, 0.002));
  const stopped = speakOverReply(state, camera, 1, i =>
    i < 15 ? { speaking: false, reason: 'no_lip_motion' } : { speaking: true }
  );
  assert.ok(stopped !== null && stopped >= 15, 'stops once the camera confirms: chunk ' + stopped);
  assert.equal(c.status().metrics.interruptions, 1);
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(c.status().voice.on, true);
});

test('Camera mode on, lips not measurable while facing the screen: the voice may interrupt', async t => {
  const { c, state, input, camera } = voiceCameraController(t);
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  feed(state, tone(3, 0.002));
  const stopped = speakOverReply(state, camera, 1, () => ({
    speaking: true,
    lipSkipped: true,
    reason: 'lips_unmeasurable'
  }));
  assert.notEqual(stopped, null);
  assert.equal(c.status().lastVoice.cameraLipSkipped, true);
});

test('Camera mode on with Speaker mode: no voice interruption at all, and the camera is never asked', async t => {
  const { c, state, input, camera } = voiceCameraController(t, { speakerMode: true });
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  feed(state, tone(3, 0.002));
  assert.equal(speakOverReply(state, camera, 1), null);
  assert.equal(camera.liveAsked, 0);
  assert.equal(c.status().metrics.interruptions, 0);
  assert.equal(c.status().metrics.cameraRefusedInterrupts, undefined);
});

test('Camera mode on: an interruption the camera confirmed late replays the speech from when the voice first wanted to interrupt', async t => {
  let now = 1_000_000;
  const { c, state, input, camera } = voiceCameraController(t, { clock: () => now });
  await c.ready();
  await startVoice(c, input);
  feed(state, tone(3, 0.002), () => (now += 20));
  c.lastSpeech = { state: 'playing' };
  c.closePlaybackGate(c.capture);
  assert.equal(c.status().voice.playbackGated, true);
  // Lips confirmed 0.8 s into the speech; the voice alone would have interrupted after about 0.24 s.
  const stopped = speakOverReply(
    state,
    camera,
    1.2,
    i => (i < 40 ? { speaking: false, reason: 'no_lip_motion' } : { speaking: true }),
    { gated: true, tick: () => (now += 20) }
  );
  assert.ok(stopped !== null && stopped >= 40);
  const open = state.gates.at(-1);
  assert.equal(open.active, false);
  assert.equal(open.bargeIn, true);
  assert.ok(
    open.prerollSeconds > 1.0 && open.prerollSeconds <= 1.6,
    'pre-roll reaches back past 1.0 s: ' + open.prerollSeconds
  );
  assert.ok(c.status().lastVoice.cameraWaitMs >= 300, 'waited for the camera: ' + c.status().lastVoice.cameraWaitMs);
});

test('Camera mode on: turning away mid-sentence ends the turn early (grace cut), and so does looking away after speaking', async t => {
  const { c, state, input, camera } = voiceCameraController(t, { lookAwayFlushDelayMs: 40 });
  await c.ready();
  await startVoice(c, input);
  // A frame as the camera session reports it: the gate's state first, then the frame.
  const frame = (t, extra) => {
    const info = { state: 'ready', firstUsableT: 0, notFacingSinceT: null, facing: true, present: true, t, ...extra };
    camera.opts.onState(info.state);
    camera.opts.onFrame(info);
  };
  frame(1.0);
  // Speaking, then turned away at 2.0 s and still speaking 0.8 s later (past the 0.7 s grace).
  state.emit({ type: 'activity', utteranceId: '1', timing: { start: 1, end: 2 }, strong: true });
  frame(2.0, { state: 'ready', facing: false, notFacingSinceT: 2.0 });
  state.emit({ type: 'activity', utteranceId: '1', timing: { start: 1, end: 2.5 }, strong: true });
  frame(2.5, { state: 'looking-away', facing: false, notFacingSinceT: 2.0 });
  assert.equal(state.turnFlushes, 0, 'within the glance grace');
  state.emit({ type: 'activity', utteranceId: '1', timing: { start: 1, end: 2.8 }, strong: true });
  frame(2.8, { state: 'looking-away', facing: false, notFacingSinceT: 2.0 });
  assert.equal(state.turnFlushes, 1, 'the turn is ended past the grace');
  assert.equal(c.badgeState().name, 'camera-away');
  state.emit(turn('rename the function and then hey', 1, 3));
  await wait(15);
  assert.equal(camera.judged.at(-1).forcedCutAt, 2.0, 'cut where the user turned away');

  // Finished speaking, then looked away: ended LOOK_AWAY_FLUSH_DELAY_MS later instead of after the voice settle.
  frame(4.0);
  state.emit({ type: 'activity', utteranceId: '2', timing: { start: 4, end: 5 }, strong: true });
  frame(5.0, { state: 'looking-away', facing: false, notFacingSinceT: 5.0 });
  await wait(300);
  assert.equal(state.turnFlushes, 2, 'quiet and looking away: ended early');
  state.emit(turn('second request is here', 4, 5));
  await wait(15);
  assert.equal(camera.judged.at(-1).forcedCutAt, undefined, 'nothing was said while turned away');
  frame(6.0);
  assert.deepEqual(c.status().voice.camera, { state: 'ready' }, 'facing again');
});

test('Camera mode on: the camera failing ends voice mode, and turns it has not judged are never sent', async t => {
  // Fails while starting.
  {
    const camera = fakeCamera();
    camera.startError = Object.assign(Error('The camera is in use by another app.'), { code: 'camera_busy' });
    const { c, state, input } = voiceCameraController(t, { camera });
    await c.ready();
    await startVoice(c, input);
    assert.equal(c.status().voice.on, false, 'voice mode did not start');
    assert.ok(state.requests.includes('voice-reset'));
    assert.match(
      state.notices.at(-1),
      /Camera unavailable: The camera is in use by another app\. Voice mode stopped\./
    );
    assert.equal(state.cancelled, true);
  }
  // Fails while a turn waits for its verdict.
  {
    let release;
    const camera = fakeCamera();
    camera.verdict = () => new Promise(r => (release = r));
    const { c, state, input } = voiceCameraController(t, { camera });
    await c.ready();
    await startVoice(c, input);
    state.emit(turn('this was never checked', 1, 2));
    await wait(10);
    camera.opts.onError(Error('The camera was unplugged.'));
    await c.actions;
    assert.equal(c.status().voice.on, false, 'voice mode ended');
    assert.ok(camera.closed >= 1);
    assert.equal(state.stops, 1, 'the microphone is closed');
    release({ accept: true });
    await wait(15);
    assert.deepEqual(state.inserts, [], 'nothing unchecked is sent');
    assert.match(state.notices.at(-1), /Camera unavailable: The camera was unplugged\. Voice mode stopped\./);
  }
});

test('Camera mode on: only sent speech keeps voice mode open; speech the camera drops does not', async t => {
  const camera = fakeCamera();
  camera.verdict = { accept: false, reason: 'no_lip_motion' };
  const { c, state, input } = voiceCameraController(t, { camera, voiceIdleMs: 120 });
  await c.ready();
  await startVoice(c, input);
  for (let i = 0; i < 4; i++) {
    await wait(40);
    state.emit({ type: 'activity', utteranceId: 'tv', timing: { start: i, end: i + 0.5 }, strong: true });
  }
  state.emit(turn('a television talking nearby', 0, 4));
  await wait(40);
  await c.actions;
  assert.equal(state.stops, 1, 'ended by the idle timer despite the speech it heard');
  assert.match(state.notices.at(-1), /Voice mode stopped after/);

  const sent = voiceCameraController(t, { voiceIdleMs: 150 });
  await sent.c.ready();
  await startVoice(sent.c, sent.input);
  await wait(100);
  sent.state.emit(turn('please keep going now', 1, 2));
  await wait(100);
  assert.equal(sent.state.stops, 0, 'a sent turn restarted the idle timer');
  await wait(120);
  await sent.c.actions;
  assert.equal(sent.state.stops, 1);
});

test('Camera mode on: the badge shows when what is said would not be sent; mute takes precedence', async t => {
  const { c, input, camera } = voiceCameraController(t);
  await c.ready();
  await startVoice(c, input);
  assert.equal(c.badgeState().name, 'voice');
  camera.opts.onState('looking-away');
  assert.equal(c.badgeState().name, 'camera-away');
  camera.opts.onState('no-face');
  assert.equal(c.badgeState().name, 'camera-no-face');
  camera.opts.onState('blocked');
  assert.equal(c.badgeState().name, 'camera-blocked');
  input.emit('mute', { action: 'toggle' });
  await wait(5);
  assert.equal(c.badgeState().name, 'voice-muted');
  input.emit('mute', { action: 'toggle' });
  camera.opts.onState('ready');
  assert.equal(c.badgeState().name, 'voice');
  c.lastSpeech = { state: 'playing' };
  camera.opts.onState('looking-away');
  assert.equal(c.badgeState().name, 'voice-speaking', 'a reply being read is shown first');
});

test('Cancel (Ctrl+Shift+0) with Camera mode on stops only the reply and keeps voice mode and the camera open', async t => {
  const { c, input, camera } = voiceCameraController(t);
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  input.emit('disarmed', { recording: false, voice: true });
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(c.status().voice.on, true);
  assert.equal(camera.stopped, 0);
  assert.equal(camera.closed, 0);
});

// CameraGate.speakingNow: the live verdict behind interruptions.
function gateWith(frames) {
  let now = 1000;
  const gate = new CameraGate({ clock: () => now });
  for (const f of frames) {
    now += 100;
    gate.push({
      present: true,
      yawDeg: 0,
      pitchDeg: 18,
      outerLip: 0.24 + (f.lipGap ?? 0.02) * 0.8,
      mouthW: 0.72,
      lipsMeasurable: true,
      maxVal: 200,
      meanChroma: 12,
      lipGap: 0.02,
      ...f
    });
  }
  return gate;
}
const still = (from, n) => Array.from({ length: n }, (_, i) => ({ t: +(from + i * 0.1).toFixed(2), lipGap: 0.02 }));
const talking = (from, gaps) => gaps.map((lipGap, i) => ({ t: +(from + i * 0.1).toFixed(2), lipGap }));

test('CameraGate.speakingNow: facing with lips moving within the last second, never otherwise', () => {
  // Lips moving now.
  let gate = gateWith([...still(0, 10), ...talking(1.0, [0.02, 0.12, 0.17, 0.05, 0.15])]);
  assert.deepEqual(gate.speakingNow(1.45), { speaking: true });
  // Moved 0.6 s ago and still since: still within the 1 s window (the flag misses frames of real speech).
  gate = gateWith([...still(0, 10), ...talking(1.0, [0.02, 0.12, 0.17, 0.05]), ...still(1.4, 6)]);
  assert.equal(gate.speakingNow(1.95).speaking, true);
  // Still for over a second: no.
  gate = gateWith([...still(0, 10), ...talking(1.0, [0.02, 0.12, 0.17, 0.05]), ...still(1.4, 20)]);
  assert.deepEqual(gate.speakingNow(3.35), { speaking: false, reason: 'no_lip_motion' });
  // Looking away (yaw beyond the cone), even with lips moving.
  gate = gateWith([
    ...still(0, 10),
    ...talking(1.0, [0.02, 0.12, 0.17, 0.05, 0.15]).map(f => ({ ...f, yawDeg: 50 })),
    ...talking(1.5, [0.02, 0.12, 0.17, 0.05, 0.15]).map(f => ({ ...f, yawDeg: 50 }))
  ]);
  assert.deepEqual(gate.speakingNow(1.95), { speaking: false, reason: 'looking_away' });
  // No one on screen.
  gate = gateWith([...still(0, 10), { t: 1.0, present: false, maxVal: 200, meanChroma: 12 }]);
  assert.deepEqual(gate.speakingNow(1.0), { speaking: false, reason: 'no_face' });
  // The last frame is too old: the camera has stalled.
  gate = gateWith([...still(0, 10), ...talking(1.0, [0.02, 0.12, 0.17, 0.05, 0.15])]);
  assert.deepEqual(gate.speakingNow(2.5), { speaking: false, reason: 'no_frames' });
  // No frame yet.
  assert.deepEqual(new CameraGate().speakingNow(0), { speaking: false, reason: 'no_frames' });
  // Camera failed.
  gate = gateWith(still(0, 5));
  gate.markFailed(Error('gone'));
  assert.deepEqual(gate.speakingNow(0.4), { speaking: false, reason: 'camera_error' });
});

test('CameraGate.speakingNow: lips that cannot be measured while facing count as speaking; too few frames yet do not', () => {
  const covered = Array.from({ length: 12 }, (_, i) => ({
    t: +(1.0 + i * 0.1).toFixed(2),
    lipsMeasurable: false,
    lipGap: undefined
  }));
  let gate = gateWith([...still(0, 10), ...covered]);
  assert.deepEqual(gate.speakingNow(2.1), { speaking: true, lipSkipped: true, reason: 'lips_unmeasurable' });
  // Just turned to the screen: two facing frames are not enough to tell.
  gate = gateWith([
    ...still(0, 10).map(f => ({ ...f, yawDeg: 50 })),
    { t: 1.0, lipGap: 0.02 },
    { t: 1.1, lipGap: 0.03 }
  ]);
  assert.deepEqual(gate.speakingNow(1.1), { speaking: false, reason: 'too_few_frames' });
});
