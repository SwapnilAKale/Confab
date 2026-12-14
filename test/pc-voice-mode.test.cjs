'use strict';
// Voice mode: hands-free turns. One open capture on the echo-cancelled microphone stream; each turn the speech
// detector ends is recorded as the talk-back dictation, pasted into the voice box and sent with Enter; speaking while a
// reply plays stops it; the speakers' echo of a reply is never sent back.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events');
const { PcController } = require('../src/pc/controller.cjs'),
  { TalkbackGate } = require('../src/pc/talkback.cjs'),
  { WindowsTextInput } = require('../src/input/windows-text.cjs'),
  { parseHotkeys } = require('../src/input/hotkeys.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));

function voiceController(
  t,
  {
    echoCancel = true,
    insertResult = { status: 'inserted', submitted: true, reason: 'enter_queued', clipboardRestored: true },
    voiceIdleMs,
    bargeIn,
    speakerMode,
    clock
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
    stopPlayback: 0,
    cues: [],
    dictated: [],
    synth: []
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
    api: { setClipboard: text => state.clipboard.push(text) },
    insert: async (text, autoSend) => {
      state.inserts.push({ text, autoSend });
      return insertResult;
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
      return { communications: echoCancel };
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
    start: async (id, emit) => {
      state.emit = emit;
    },
    audio() {},
    end() {
      state.ends++;
    },
    cancel() {
      state.cancelled = true;
    },
    close() {},
    synthesize: async text => {
      state.synth.push(text);
      return [];
    }
  });
  const c = new PcController({
    engine,
    audio,
    input,
    lazy: true,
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
      badge() {},
      close: async () => {}
    },
    saveDraft() {},
    clearDraft() {},
    ...(voiceIdleMs ? { voiceIdleMs } : {}),
    ...(bargeIn !== undefined ? { bargeIn } : {}),
    ...(speakerMode !== undefined ? { speakerMode } : {}),
    ...(clock ? { clock } : {})
  });
  t.after(() => c.close());
  return { c, state, input, gate };
}
async function startVoice(c, input) {
  input.emit('voice', { action: 'start' });
  await c.actions;
}
// Microphone audio: `seconds` of a 200 Hz tone at `amplitude` (0-1), as 16 kHz PCM16 in 20 ms chunks.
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
// Feeds audio to the controller's microphone callback; after each chunk, `after(chunk index)` may emit detector events.
// A real cough (band-limited noise, no pitch, 0.5 s: longer than the 0.24 s barge-in needs) as 20 ms PCM16 chunks.
function coughChunks(seconds = 0.5, level = 0.6, seed = 3) {
  const { cough, pcm16 } = require('./helpers/speech-sim.cjs'),
    f = cough(seconds, level, { seed }),
    out = [];
  for (let i = 0; i < f.length; i += 320) out.push(pcm16(f.subarray(i, i + 320)));
  return out;
}
function feed(state, chunks, after = () => {}) {
  chunks.forEach((pcm, i) => {
    state.onData(pcm);
    after(i);
  });
}
// A turn the detector ended, `start`..`end` seconds into the capture.
const turn = (text, start = 0, end = 1, reason = 'endpoint') => ({
  type: 'final',
  text,
  timing: { start, end, reason }
});
// A turn with the recogniser's word times: `starts` in seconds into the capture, given as token times into the segment.
const timedTurn = (words, starts, start, end) => ({
  type: 'final',
  text: words.join(' '),
  timing: { start, end, reason: 'endpoint' },
  recognizerResult: {
    tokens: words.map(w => ' ' + w),
    timestamps: starts.map(t => t - start),
    durations: words.map(() => 0.2)
  }
});
// What Confab read aloud, as one piece: `text` from `from` to `to` (seconds into the capture), stopped at `stopped`.
const readAloud = (c, text, from, to, stopped = null) => ({
  units: [text],
  marks: [{ index: 0, at: c.capture.liveAt + from * 1000, sec: to - from }],
  stoppedAt: stopped === null ? null : c.capture.liveAt + stopped * 1000
});
// Words heard evenly from one moment to another: [[word, start], ...].
const spread = (text, from, to) => text.split(' ').map((w, i, all) => [w, from + (i * (to - from)) / all.length]);
const heardTurn = (words, start, end) =>
  timedTurn(
    words.map(w => w[0]),
    words.map(w => w[1]),
    start,
    end
  );
const wordsIn = text => text.split(' ').length;

test('voice mode opens one echo-cancelled capture and sends each detected turn as a talk-back turn with Enter', async t => {
  const { c, state, input, gate } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  assert.deepEqual(
    state.starts,
    [{ communications: true }],
    'the microphone is opened as a communications (echo-cancelled) stream'
  );
  assert.equal(c.status().voice.on, true);
  assert.equal(c.status().voice.echoCancel, true);
  assert.equal(c.badgeState().name, 'voice');
  state.emit(turn('Run the tests please'));
  await wait(10);
  assert.deepEqual(state.inserts, [{ text: 'Run the tests please', autoSend: true }], 'pasted and sent with Enter');
  assert.deepEqual(state.dictated, ['Run the tests please'], 'recorded as the talk-back dictation');
  assert.equal(
    gate.turn('claude-code:s1', null, 'Run the tests please'),
    'match',
    'the agent turn it becomes owns the spoken reply'
  );
  state.emit(turn('And then commit', 5, 6));
  await wait(10);
  assert.equal(state.inserts.length, 2, 'voice mode keeps listening after a turn');
  assert.equal(c.status().metrics.voiceSent, 2);
  assert.equal(c.state, 'recording');
  assert.equal(state.stops, 0, 'the microphone stays open');
});

test('the badge waits for speech, says listening while it hears the user, and waits again after the turn', async t => {
  const { describe } = require('../src/pc/windows-badge-native.cjs');
  const { c, state, input } = voiceController(t);
  const badges = [];
  c.notify.badge = s => badges.push(s.name);
  await c.ready();
  await startVoice(c, input);
  assert.equal(c.badgeState().name, 'voice');
  assert.match(describe({ name: 'voice' }).label, /waiting/);
  assert.match(describe({ name: 'voice-listening' }).label, /listening/);
  const activity = () => state.emit({ type: 'activity', utteranceId: 'a', timing: { start: 0, end: 1 } });
  // The detector reports speech for a faint voice and a cough: still waiting.
  feed(state, [...tone(2, 0.002), ...tone(1, 0.006), ...coughChunks()], activity);
  assert.equal(c.badgeState().name, 'voice', 'too quiet, or not a voice');
  const from = c.capture.samples / 16000;
  feed(state, tone(1, 0.08), activity);
  const to = c.capture.samples / 16000;
  assert.equal(badges.at(-1), 'voice-listening', 'shown as soon as the user is heard');
  // A pause inside the turn keeps it; a 24 s piece of a long turn too.
  feed(state, tone(1.2, 0.002));
  state.emit(turn('run the', from, from + 0.5, 'length-limit'));
  assert.equal(c.badgeState().name, 'voice-listening', 'until the turn ends');
  state.emit(turn('tests', from + 0.5, to));
  await wait(10);
  assert.equal(badges.at(-1), 'sent');
  assert.equal(state.inserts.at(-1).text, 'run the tests');
  c.flash = null;
  assert.equal(c.badgeState().name, 'voice', 'waiting again');
  // Muting while being heard: not listening, also after unmuting.
  feed(state, tone(1, 0.08), activity);
  assert.equal(c.badgeState().name, 'voice-listening');
  c.toggleMute();
  assert.equal(c.badgeState().name, 'voice-muted');
  c.toggleMute();
  assert.equal(c.badgeState().name, 'voice');
});

test('listening ends by itself when no turn comes back', async t => {
  const { c, state, input } = voiceController(t);
  const badges = [];
  c.notify.badge = s => badges.push(s.name);
  await c.ready();
  await startVoice(c, input);
  feed(state, [...tone(2, 0.002), ...tone(0.5, 0.08)], () =>
    state.emit({ type: 'activity', utteranceId: 'a', timing: { start: 1, end: 2 } })
  );
  assert.equal(badges.at(-1), 'voice-listening');
  await wait(2700);
  assert.equal(badges.at(-1), 'voice');
});

test('words recognised in a sound too quiet to be the user are not sent', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  feed(state, [...tone(2, 0.002), ...tone(1, 0.006), ...tone(1.2, 0.002)]);
  state.emit(turn('thank you', 1.5, 3));
  await wait(10);
  assert.deepEqual(state.inserts, []);
  assert.equal(c.status().metrics.quietDropped, 1);
  feed(state, [...tone(1, 0.08), ...tone(1.2, 0.002)]);
  state.emit(turn('run the tests', 4, 5.2));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['run the tests'],
    'the same at a speaking level is sent'
  );
});

test('a turn longer than the detector window is sent once, joined, at its real end', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('first part of a long thought', 0, 24, 'length-limit'));
  await wait(10);
  assert.equal(state.inserts.length, 0, 'a length-limit piece is not sent on its own');
  state.emit(turn('and its ending', 24, 30));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['first part of a long thought and its ending']
  );
});

test('speaking while a reply is read stops it (barge-in); a cough does not, even when the detector calls it 1 s of speech', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  const before = state.stopPlayback;
  feed(state, tone(3, 0.002)); // background
  // A 0.15 s cough; the detector reports activity for it with its 0.75 s pre-speech and 0.5 s hang-over (about 1.4 s).
  feed(state, [...coughChunks(), ...tone(0.6, 0.002)], () =>
    state.emit({ type: 'activity', utteranceId: 'a', timing: { start: 2.25, end: 3.65 } })
  );
  assert.equal(state.stopPlayback, before, 'a cough does not interrupt');
  assert.equal(c.lastSpeech.state, 'playing');
  feed(state, tone(1, 0.002));
  // Speech: activity is reported while it goes on.
  let stoppedAt = null;
  feed(state, tone(1, 0.08), i => {
    state.emit({ type: 'activity', utteranceId: 'b', timing: { start: 4, end: 4.75 + i * 0.02 } });
    if (stoppedAt === null && state.stopPlayback > before) stoppedAt = (i + 1) * 0.02;
  });
  assert.ok(stoppedAt !== null, 'speech interrupts');
  assert.ok(stoppedAt >= 0.2 && stoppedAt <= 0.4, 'after about 0.24 s of voice, not at once: ' + stoppedAt);
  assert.equal(c.status().metrics.interruptions, 1);
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(c.status().voice.on, true, 'voice mode keeps listening after an interruption');
});

test('through the real speech detector code: a cough does not stop the reply, speech does', async t => {
  // sherpa-onnx's Silero detector replaced by one that is "detected" from 0.1 s after loud audio starts until 0.5 s after
  // it ends, as the real one is with the default settings; silero-segmenter.cjs then builds the activity events.
  const sherpaPath = require.resolve('sherpa-onnx-node');
  const saved = require.cache[sherpaPath];
  let total = 0,
    loudSince = null,
    lastLoud = -1;
  class FakeVad {
    acceptWaveform(samples) {
      for (const v of samples) {
        total++;
        if (Math.abs(v) > 0.05) {
          if (loudSince === null) loudSince = total;
          lastLoud = total;
        } else if (total - lastLoud > 8000) loudSince = null;
      }
    }
    isEmpty() {
      return true;
    }
    front() {}
    pop() {}
    flush() {}
    isDetected() {
      return loudSince !== null && total - loudSince >= 1600 && total - lastLoud <= 8000;
    }
  }
  require.cache[sherpaPath] = { id: sherpaPath, filename: sherpaPath, loaded: true, exports: { Vad: FakeVad } };
  const segPath = require.resolve('../src/silero-segmenter.cjs');
  delete require.cache[segPath];
  t.after(() => {
    if (saved) require.cache[sherpaPath] = saved;
    else delete require.cache[sherpaPath];
    delete require.cache[segPath];
  });
  const segmenter = require('../src/silero-segmenter.cjs').createSegmenter(
    require('node:path').resolve('assets/models')
  );
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  c.lastSpeech = { state: 'playing' };
  const before = state.stopPlayback;
  const run = chunks => {
    let longest = 0;
    for (const pcm of chunks) {
      state.onData(pcm);
      const f = new Float32Array(pcm.length / 2);
      for (let i = 0; i < f.length; i++) f[i] = pcm.readInt16LE(i * 2) / 32768;
      for (const e of segmenter.push(f))
        if (e.type === 'activity') {
          longest = Math.max(longest, e.timing.end - e.timing.start);
          state.emit(e);
        }
    }
    return longest;
  };
  run(tone(3, 0.002));
  const cough = run([...coughChunks(), ...tone(1, 0.002)]);
  assert.ok(cough >= 0.5, 'the detector reports the cough as ' + cough.toFixed(2) + ' s of speech');
  assert.equal(state.stopPlayback, before, 'yet it does not interrupt');
  run(tone(1.2, 0.08));
  assert.equal(state.stopPlayback, before + 1, 'speech interrupts');
});

test('the voiceInterrupt setting off: speaking does not stop a reply, the badge says to use Cancel', async t => {
  const { c, state, input } = voiceController(t, { bargeIn: false });
  await c.ready();
  await startVoice(c, input);
  assert.equal(c.status().voice.interrupt, false);
  c.lastSpeech = { state: 'playing' };
  assert.equal(c.badgeState().name, 'voice-speaking-keys');
  const before = state.stopPlayback;
  feed(state, [...tone(3, 0.002), ...tone(1, 0.1)], i =>
    state.emit({ type: 'activity', utteranceId: 'b', timing: { start: 3, end: 3.75 + i * 0.02 } })
  );
  assert.equal(state.stopPlayback, before);
  assert.equal(c.lastSpeech.state, 'playing');
});

test('without Windows echo cancellation, on speakers: its own echo never stops a reply, the user speaking does', async t => {
  const { speech, pcm16, microphone } = require('./helpers/speech-sim.cjs');
  let now = 1e6;
  const { c, state, input } = voiceController(t, { echoCancel: false, clock: () => now });
  await c.ready();
  await startVoice(c, input);
  assert.equal(c.status().voice.echoCancel, false);
  assert.equal(c.status().voice.interrupt, true, 'interrupting by voice does not need Windows echo cancellation');
  // A 10 s reply played on loud laptop speakers: it comes back into the microphone at full level, 120 ms later.
  const reply = speech(10, 24000, { seed: 4, pitch: 190, level: 0.3 }),
    hear = (mic, after = () => {}) => {
      for (let i = 0; i < mic.length; i += 320) {
        now += 20;
        state.onData(pcm16(mic.subarray(i, i + 320)));
        after(i / 16000);
      }
    };
  hear(microphone({ output: new Float32Array(1), outRate: 24000, seconds: 2, delayMs: 120, gain: 1 }));
  c.lastSpeech = { state: 'playing' };
  assert.equal(c.badgeState().name, 'voice-speaking');
  const before = state.stopPlayback;
  c.selfEcho.startReply();
  for (let i = 0; i < reply.length; i += 24000) c.selfEcho.play(pcm16(reply.subarray(i, i + 24000)), 24000);
  // The speech detector hears the echo as speech the whole time.
  const activity = () => state.emit({ type: 'activity', utteranceId: 'e', timing: { start: 2, end: now / 1000 } });
  hear(microphone({ output: reply, outRate: 24000, seconds: 6, delayMs: 120, gain: 1, seed: 9 }), activity);
  assert.equal(state.stopPlayback, before, '6 s of its own echo: not interrupted');
  assert.equal(c.lastSpeech.state, 'playing');
  assert.equal(c.status().voice.selfEcho.learnt, true);
  assert.ok(
    Math.abs(c.status().voice.selfEcho.delayMs - 120) <= 80,
    'echo delay learnt: ' + c.status().voice.selfEcho.delayMs
  );
  // The user talks over it at twice the echo's loudness.
  const user = speech(3, 16000, { seed: 11, pitch: 120, level: 0.6 });
  let stoppedAt = null;
  const rest = microphone({
    output: reply.subarray(6 * 24000),
    outRate: 24000,
    seconds: 3,
    delayMs: 120,
    gain: 1,
    user,
    userAt: 0,
    seed: 10
  });
  hear(rest, t => {
    activity();
    if (stoppedAt === null && state.stopPlayback > before) stoppedAt = t;
  });
  assert.ok(stoppedAt !== null && stoppedAt < 1.5, 'the user stops it: ' + stoppedAt);
  assert.equal(c.status().metrics.interruptions, 1);
});

test("the speakers' echo of a reply is dropped; the user's own words are sent, also when they repeat the reply", async t => {
  const { c, state, input } = voiceController(t, { echoCancel: false });
  await c.ready();
  await startVoice(c, input);
  const sent = async event => {
      const n = state.inserts.length;
      state.emit(event);
      await wait(10);
      return state.inserts[n]?.text ?? null;
    },
    words = 'the build passed and all twelve tests are green';
  c.read = [readAloud(c, words, 1, 5.5)];
  assert.equal(await sent(heardTurn(spread('the bill passed an all twelve tests are green', 1.2, 5.3), 1, 6)), null);
  assert.equal(c.status().metrics.echoDropped, 1, 'the reply heard back, misheard');
  assert.equal(await sent(heardTurn(spread('tests are', 4.3, 5.2), 4, 5.5)), null, 'a scrap of it');
  assert.equal(
    await sent(heardTurn(spread('please deploy it to staging now', 3, 5), 2.5, 5.5)),
    'please deploy it to staging now',
    'other words are the user'
  );
  assert.equal(
    await sent(heardTurn(spread('are green', 1.5, 2.2), 1, 2.5)),
    'are green',
    'words the reply says only later are not its echo'
  );
  assert.equal(
    await sent(heardTurn([['Green.', 6.1]], 5.5, 6.6)),
    'Green.',
    'an answer right after the reply, with its last word'
  );
  assert.equal(await sent(heardTurn(spread(words, 6.2, 9), 6, 9.5)), words, 'the same words, once the reply is over');
});

test('a reply that really plays reaches the self-recognition, and its echo heard while it is still playing never interrupts it; the user talking over it does', async t => {
  const { speech, pcm16, microphone } = require('./helpers/speech-sim.cjs'),
    { wave } = require('../src/service/native-engine.cjs');
  let now = 1e6;
  const { c, state, input } = voiceController(t, { echoCancel: false, clock: () => now });
  // The speech engine returns 8 s of speech-like audio; the device stream records it and keeps playing until released.
  const voice = speech(8, 24000, { seed: 5, pitch: 190, level: 0.3 }),
    written = [];
  let release;
  const played = new Promise(r => (release = r));
  c.engine.synthesize = async (text, { onChunk }) => {
    state.synth.push(text);
    onChunk(wave(voice, 24000));
    return [];
  };
  c.audio.stream = rate => ({ write: pcm => written.push({ rate, bytes: pcm.length }), end: () => played });
  await c.ready();
  await startVoice(c, input);
  // Set after voice mode starts (starting stops any playback): stopping playback ends this reply's stream.
  c.audio.stopPlayback = () => {
    state.stopPlayback++;
    release();
  };
  const hear = (mic, after = () => {}) => {
    for (let i = 0; i < mic.length; i += 320) {
      now += 20;
      state.onData(pcm16(mic.subarray(i, i + 320)));
      after(i / 16000);
    }
  };
  hear(microphone({ output: new Float32Array(1), outRate: 24000, seconds: 2, delayMs: 150, gain: 1 }));
  const before = state.stopPlayback;
  assert.equal(c.reply('Here is a longer answer that is read aloud.'), true);
  for (let i = 0; i < 50 && c.lastSpeech.state !== 'playing'; i++) await wait(5);
  assert.equal(c.lastSpeech.state, 'playing', 'the reply is really playing: ' + JSON.stringify(c.lastSpeech));
  assert.ok(written.length >= 1, 'played through the device stream');
  assert.equal(written[0].bytes, voice.length * 2);
  assert.ok(
    c.selfEcho.out.length >= 390,
    'the self-recognition recorded the 8 s it is playing: ' + c.selfEcho.out.length + ' frames'
  );
  assert.equal(c.selfEcho.status().learnt, false, 'nothing learnt before it played');
  // 5 s of that reply heard back at full loudness while it plays, the detector calling it speech: learnt, no interruption.
  const activity = () => state.emit({ type: 'activity', utteranceId: 'e', timing: { start: 2, end: now / 1000 } });
  hear(microphone({ output: voice, outRate: 24000, seconds: 5, delayMs: 150, gain: 1, seed: 12 }), activity);
  assert.equal(c.selfEcho.status().learnt, true, 'echo learnt from the playing reply');
  assert.equal(c.lastSpeech.state, 'playing', 'still playing');
  assert.equal(state.stopPlayback, before, 'its own echo did not interrupt it');
  // The user talks over the rest of it, twice as loud as the echo: the real playback is stopped.
  let stoppedAt = null;
  hear(
    microphone({
      output: voice.subarray(5 * 24000),
      outRate: 24000,
      seconds: 3,
      delayMs: 150,
      gain: 1,
      user: speech(3, 16000, { seed: 11, pitch: 120, level: 0.6 }),
      seed: 13
    }),
    t => {
      activity();
      if (stoppedAt === null && state.stopPlayback > before) stoppedAt = t;
    }
  );
  assert.ok(stoppedAt !== null && stoppedAt < 1.5, 'the user stops it: ' + stoppedAt);
  await c.speech;
  assert.equal(c.lastSpeech.state, 'cancelled');
});

test('what the user says when interrupting is sent whole; only the reply before it is cut', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  const live = c.capture.liveAt;
  // The reply's tail, then the user from 4.6 s; the interruption is detected at 5.1 s. With nothing known about how the
  // echo sounds, the reply's words are cut only when at least 3 of them open the turn.
  c.read = [readAloud(c, 'the deployment finished and every service is healthy again', 1, 5.5, 5.1)];
  c.capture.interruptions = [live + 5100];
  state.emit(
    timedTurn(
      ['and', 'every', 'service', 'wait', 'roll', 'back', 'every', 'service', 'first'],
      [3.0, 3.2, 3.7, 4.6, 4.8, 5.0, 5.2, 5.6, 5.9],
      3.0,
      7
    )
  );
  await wait(10);
  assert.deepEqual(state.inserts, [{ text: 'wait roll back every service first', autoSend: true }]);
  assert.deepEqual(state.dictated, ['wait roll back every service first'], 'and its reply will be read');
  // The user says what the reply is saying: kept from where they started.
  c.read = [readAloud(c, 'do you want me to run the tests now', 10, 14, 13)];
  c.capture.interruptions = [live + 13000];
  state.emit(timedTurn(['run', 'the', 'tests', 'now', 'please'], [12.6, 12.8, 13.0, 13.4, 13.7], 12, 14.5));
  await wait(10);
  assert.equal(state.inserts.at(-1).text, 'run the tests now please');
});

// A reply on the laptop's speakers while voice mode listens: what plays comes back into the microphone 180 ms later at
// `gain`, until it is stopped; the detector hears all of it as speech. Time is simulated.
async function speakerRig(t, { gain = 0.15 } = {}) {
  const { speech, pcm16, rms, prng } = require('./helpers/speech-sim.cjs');
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const v = voiceController(t),
    { c, state, input } = v,
    out = new Float32Array(16000 * 60),
    noise = prng(7);
  await c.ready();
  await startVoice(c, input);
  let at = 0,
    end = 0;
  const seconds = () => at / 16000;
  c.audio.stopPlayback = () => {
    state.stopPlayback++;
    out.fill(0, at);
    end = at;
  };
  const rig = {
    ...v,
    seconds,
    // `length` seconds of reply start playing (after any reply still playing), with the words Confab knows it says. Its
    // first 2 s are `opening` times as loud as the rest.
    play(length, text, seed, opening = 1) {
      const reply = speech(length, 16000, { seed, pitch: 190, level: 0.3 });
      for (let i = 0; i < 32000; i++) reply[i] *= opening;
      end = Math.max(end, at);
      out.set(reply, end);
      end += reply.length;
      c.selfEcho.startReply();
      c.selfEcho.play(pcm16(reply), 16000);
      c.lastSpeech = { state: 'playing' };
      const entry = {
        units: [text],
        marks: [{ index: 0, at: Date.now() + (end - reply.length - at) / 16, sec: length }],
        stoppedAt: null
      };
      c.read.push(entry);
    },
    // The microphone hears `length` seconds, with the user's `voice` (from its start) at RMS 0.08.
    hear(length, voice = null) {
      const k = voice ? 0.08 / rms(voice) : 0,
        from = at;
      for (const stop = at + length * 16000; at < stop;) {
        const f = Float32Array.from({ length: 320 }, (_, i) => {
          const n = at + i,
            o = d => (n >= d ? out[n - d] : 0);
          return (
            gain * (o(2880) + 0.35 * o(3248)) +
            0.003 * (noise() * 2 - 1) +
            (voice && n - from < voice.length ? k * voice[n - from] : 0)
          );
        });
        t.mock.timers.tick(20);
        at += 320;
        state.onData(pcm16(f));
        state.emit({
          type: 'activity',
          utteranceId: 'e',
          timing: { start: 0, end: seconds() },
          ...(rig.strong === undefined ? {} : { strong: rig.strong })
        });
      }
    },
    // What the stricter detector says (undefined: not reported, as in dictation).
    strong: undefined,
    hmm: Float32Array.from(
      { length: 9600 },
      (_, i) => Math.sin((2 * Math.PI * 120 * i) / 16000) + 0.4 * Math.sin((2 * Math.PI * 240 * i) / 16000)
    ),
    voice: (length, seed = 11) => speech(length, 16000, { seed, pitch: 120, level: 0.5 })
  };
  // The room, before anything plays.
  rig.hear(2);
  return rig;
}
// "Rainmeter itself, or from admin rights" as the recogniser heard it from the speakers: not the words of the reply.
const REPLY_SAID = 'whether the risk comes from rainmeter itself or from admin rights',
  REPLY_HEARD = 'weather a risk comes from raid meter it self ore from add men writes';

test('a "hmm" over a reply stops it, but the reply heard by the microphone is never sent, however it was misheard', async t => {
  // 'under': not a word to the recogniser, which writes down the reply's words heard under it instead.
  for (const heardAs of [null, 'Hmm.', 'Mm-hmm.', 'under']) {
    await t.test('"hmm" recognised as ' + heardAs, async t => {
      const { c, state, hear, play, hmm, seconds } = await speakerRig(t);
      play(12, REPLY_SAID, 4);
      const start = seconds();
      hear(5);
      const at = seconds();
      hear(0.6, hmm);
      hear(2);
      assert.equal(c.metrics.interruptions, 1, 'it stops the reply');
      state.emit(
        heardTurn(
          heardAs === 'under'
            ? [
                ...spread('weather a risk comes', start + 0.3, at - 0.6),
                ...spread('from rainmeter', at - 0.4, at + 0.3)
              ]
            : [...spread(REPLY_HEARD, start + 0.3, at), ...(heardAs ? [[heardAs, at + 0.05]] : [])],
          start,
          at + 0.8
        )
      );
      await wait(10);
      assert.deepEqual(state.inserts, []);
      assert.equal(c.metrics.echoDropped, 1);
    });
  }
});

test('a reply is stopped only when the stricter detector hears speech too', async t => {
  const rig = await speakerRig(t),
    { c, hear, play, voice } = rig;
  play(12, REPLY_SAID, 4);
  hear(2);
  rig.strong = false;
  hear(2, voice(2));
  assert.equal(c.metrics.interruptions, 0, 'speech the strict detector does not hear');
  rig.strong = true;
  hear(2, voice(2, 12));
  assert.equal(c.metrics.interruptions, 1);
});

test('where the echo is not known, a turn mostly made of the reply is dropped, even if it stopped the reply', async t => {
  // Windows' echo cancelling took all the echo the microphone heard while it was learnt, then let some through.
  const said = 'let me check that for you now one moment please';
  for (const [heard, sent] of [
    ['let me check that for you now one more minute please', null],
    ['that for you now wait which one do you recommend', 'that for you now wait which one do you recommend']
  ]) {
    await t.test(heard, async t => {
      const { c, state, hear, play, seconds } = await speakerRig(t, { gain: 0 });
      play(5, said, 4);
      const start = seconds();
      hear(2);
      c.capture.interruptions = [Date.now()];
      hear(4);
      // Heard 0.4 s after it was read.
      state.emit(heardTurn(spread(heard, start + 0.4, start + 5.4), start + 0.2, start + 5.8));
      await wait(10);
      assert.deepEqual(
        state.inserts.map(i => i.text),
        sent ? [sent] : []
      );
    });
  }
});

test('nobody speaks: the first reply, and replies read back to back, are never sent back', async t => {
  // Loud enough to pass for a voice until the first reply has taught how loud it comes back.
  await t.test('the first reply', async t => {
    const { c, state, hear, play, seconds } = await speakerRig(t, { gain: 0.5 });
    play(5, REPLY_SAID, 4);
    const start = seconds();
    hear(6.5);
    state.emit(heardTurn(spread(REPLY_HEARD, start + 0.3, start + 5), start, start + 5.5));
    await wait(10);
    assert.deepEqual(state.inserts, []);
    assert.equal(c.metrics.interruptions, 0);
  });
  // Windows' echo cancelling lets a bit of the reply through, loud enough to stop it: a reply heard as itself is dropped.
  // The microphone hears no echo to learn from (the cancelling took it all), so nothing about the echo is known.
  await t.test('a leak that stops the reply', async t => {
    const { c, state, hear, play, seconds } = await speakerRig(t, { gain: 0 });
    play(5, 'let me check that for you now one moment please', 4);
    const start = seconds();
    hear(3);
    c.capture.interruptions = [Date.now()];
    hear(2);
    state.emit(heardTurn(spread('that for you now', start + 2.3, start + 3.3), start + 1.5, start + 3.8));
    await wait(10);
    assert.deepEqual(state.inserts, []);
  });
  // Heard as one turn that began before the second reply, the only one whose words are compared.
  await t.test('two replies', async t => {
    const { c, state, hear, play, seconds } = await speakerRig(t, { gain: 0.5 });
    play(5, REPLY_SAID, 5);
    const start = seconds();
    hear(5);
    play(5, 'something else entirely', 6);
    hear(7);
    state.emit(
      heardTurn(
        [...spread(REPLY_HEARD, start + 0.3, start + 5), ...spread('something els entirely', start + 5.3, start + 10)],
        start,
        start + 10.5
      )
    );
    await wait(10);
    assert.deepEqual(state.inserts, []);
    assert.equal(c.metrics.interruptions, 0);
  });
});

test('a question asked over a reply is sent without the misheard reply before it', async t => {
  const { c, state, hear, play, voice, seconds } = await speakerRig(t);
  play(12, REPLY_SAID, 4);
  const start = seconds();
  hear(5);
  const at = seconds();
  hear(3, voice(2.4));
  assert.equal(c.metrics.interruptions, 1);
  state.emit(
    heardTurn(
      [...spread(REPLY_HEARD, start + 0.3, at), ...spread('no tell me about the risk instead', at + 0.05, at + 2.4)],
      start,
      at + 2.6
    )
  );
  await wait(10);
  assert.equal(state.inserts.length, 1);
  // Every word of the user's. A word of the reply from just before may be left in front of them.
  assert.ok(wordsIn(state.inserts[0].text) <= 10, state.inserts[0].text);
  assert.match(state.inserts[0].text, /no tell me about the risk instead$/);
  assert.equal(c.metrics.echoTrimmed, 1);
});

test('a reply that goes on after the user stopped is not added to their words', async t => {
  const { c, state, hear, play, voice, seconds } = await speakerRig(t);
  c.bargeIn = false;
  play(14, REPLY_SAID, 4);
  hear(4);
  const at = seconds();
  hear(2.4, voice(2.4));
  hear(4);
  state.emit(
    heardTurn(
      [...spread('so what is the next step after that', at + 0.05, at + 2.3), ...spread(REPLY_HEARD, at + 2.6, at + 6)],
      at - 0.7,
      at + 6.2
    )
  );
  await wait(10);
  // A word or two just after the user's last one stay: their last word may end softly.
  assert.equal(state.inserts.length, 1);
  assert.ok(state.inserts[0].text.startsWith('so what is the next step after that'), state.inserts[0].text);
  assert.ok(wordsIn(state.inserts[0].text) <= 10, state.inserts[0].text);
});

test('a word or two spoken over a reply is sent, whatever it is', async t => {
  for (const said of ['Wait.', 'Hold on.', 'Yes, please.', 'Tuesday.', 'Option two.', 'the clock'])
    await t.test(said, async t => {
      const { state, hear, play, hmm, seconds } = await speakerRig(t);
      play(12, REPLY_SAID, 4);
      const start = seconds();
      hear(5);
      const at = seconds();
      hear(0.6, hmm);
      hear(2);
      state.emit(heardTurn([...spread(REPLY_HEARD, start + 0.3, at), ...spread(said, at, at + 0.4)], start, at + 0.8));
      await wait(10);
      assert.equal(state.inserts.length, 1);
      assert.ok(state.inserts[0].text.endsWith(said), state.inserts[0].text);
      assert.ok(
        wordsIn(state.inserts[0].text) <= wordsIn(said) + 2,
        'hardly any of the reply: ' + state.inserts[0].text
      );
    });
});

test('on headphones nothing comes back, so every word spoken over a reply is kept', async t => {
  const { c, state, hear, play, voice, seconds } = await speakerRig(t, { gain: 0 });
  play(12, REPLY_SAID, 4);
  hear(5);
  const at = seconds();
  hear(3, voice(2.4));
  state.emit(heardTurn(spread('no tell me about the risk instead', at + 0.05, at + 2.4), at - 0.7, at + 2.6));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['no tell me about the risk instead']
  );
  assert.equal(c.metrics.echoTrimmed || 0, 0);
  // Also a word too short to stop the reply, when the reply got louder after its echo was learnt.
  for (const seed of [4, 5, 6, 7]) {
    play(8, REPLY_SAID, seed, 0.3);
    hear(4);
    const from = seconds();
    hear(6, voice(0.2, seed));
    state.emit(heardTurn([['Stop.', from + 0.02]], from - 0.7, from + 0.7));
    await wait(10);
    assert.equal(state.inserts.at(-1).text, 'Stop.', 'reply ' + seed);
  }
  assert.equal(state.inserts.length, 5);
});

test('word times follow the words of the text: padded audio, the pieces of a long turn, replaced words', () => {
  const { wordStarts } = require('../src/pc/controller-helpers.cjs'),
    result = (words, times) => ({ tokens: words.map(w => ' ' + w), timestamps: times }),
    timing = { start: 10, end: 14 };
  const full = result(['a', 'b', 'c', 'd'], [0, 1, 2, 3]);
  assert.deepEqual(wordStarts({ text: 'a b c d', timing, recognizerResult: full }), [10, 11, 12, 13]);
  assert.deepEqual(
    wordStarts({
      text: 'a b',
      timing,
      recognizerResult: result(['a', 'b'], [0.2, 1.2]),
      alignedRecognizerResult: result(['a', 'b'], [0.75, 1.75])
    }),
    [10.75, 11.75],
    'times into the captured audio, not the padded audio'
  );
  assert.deepEqual(
    wordStarts({ text: 'b c', timing, recognizerResult: full, overlap: { discardedWords: 1, pendingText: 'd' } }),
    [11, 12],
    'without the words already sent and the ones held back'
  );
  assert.deepEqual(wordStarts({ text: 'ab c d', timing, recognizerResult: full }).length, 3, 'one time per word');
  assert.equal(wordStarts({ text: 'held back', timing, recognizerResult: result([], []) }), null);
  assert.equal(wordStarts({ text: 'a', timing }), null);
});

test('the voice key after a message was sent: the reply being read stops, the reply still awaited is not read, last words are pasted, not sent', async t => {
  const { c, state, input, gate } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('what is the weather'));
  await wait(10);
  assert.equal(gate.status().pending, 'dictation', 'talk-back waiting for that message');
  c.lastSpeech = { state: 'playing' };
  const before = state.stopPlayback;
  input.emit('voice', { action: 'stop' });
  await c.actions;
  assert.equal(state.stopPlayback, before + 1, 'the reading stops');
  assert.equal(gate.status().pending, 'none', 'the awaited reply will not be read');
  state.emit(turn('never mind', 5, 6));
  state.emit({ type: 'capture-done' });
  await wait(20);
  assert.deepEqual(state.inserts.at(-1), { text: 'never mind', autoSend: false }, 'last words pasted, without Enter');
  assert.equal(state.inserts[0].autoSend, true, '(the message before was sent)');
  assert.deepEqual(state.dictated, ['what is the weather'], 'but not as talk-back');
  assert.equal(gate.status().pending, 'none');
});

test('voice mode asks the speech detector for the shorter voice turn end; dictation keeps the 2.2 s floor', async t => {
  const { resolveSettle, VOICE_SETTLE, DEFAULT_SETTLE } = require('../src/turn-settings.cjs');
  assert.equal(VOICE_SETTLE, 1.2);
  assert.equal(resolveSettle(undefined, { voice: true }), 1.2);
  assert.equal(resolveSettle(0.5, { voice: true }), 1.2);
  assert.equal(resolveSettle(undefined), DEFAULT_SETTLE);
  assert.equal(resolveSettle(1.2), 2.2, 'dictation is never shortened');
  const { c, input } = voiceController(t);
  let options = null;
  c.engine.start = async (id, emit, o) => {
    options = o;
  };
  await c.ready();
  await startVoice(c, input);
  assert.deepEqual(options, { voice: true });
});

test('replies play during voice mode instead of waiting for the capture to end', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  assert.equal(c.reply('All done.'), true);
  await c.speech;
  assert.equal(c.lastSpeech.state, 'completed', JSON.stringify(c.lastSpeech) + state.notices.join());
  assert.deepEqual(state.synth, ['All done.'], 'synthesized while voice mode listens');
});

test('the voice key ends voice mode: the microphone closes, speech already heard is pasted but not sent', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  input.emit('voice', { action: 'stop' });
  await c.actions;
  assert.equal(state.stops, 1);
  assert.equal(state.ends, 1);
  assert.ok(state.cues.includes('stop'));
  assert.equal(c.badgeState().name, 'transcribing');
  state.emit(turn('last words'));
  state.emit({ type: 'capture-done' });
  await wait(20);
  assert.deepEqual(
    state.inserts,
    [{ text: 'last words', autoSend: false }],
    'speech heard before the voice key is pasted for review, not sent'
  );
  assert.equal(c.capture, null);
  assert.equal(c.state, 'ready');
  assert.ok(state.requests.includes('voice-reset'), 'the input leaves voice mode');
  assert.equal(c.status().voice.on, false);
});

test('Cancel in voice mode discards unsent partial speech and keeps voice mode open', async t => {
  const { c, state, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('half a thought', 0, 24, 'length-limit'));
  input.emit('disarmed', { voice: true });
  await c.actions;
  assert.equal(c.status().voice.on, true, 'Cancel never drops voice mode');
  assert.equal(c.state, 'recording');
  assert.deepEqual(c.capture.parts, [], 'unfinished partial speech is discarded');
  assert.deepEqual(state.clipboard, [], 'nothing is copied');
  assert.equal(state.inserts.length, 0);
  assert.ok(!state.requests.includes('voice-reset'));
});

test('Cancel while a voice turn is being pasted keeps voice mode open', async t => {
  let release;
  const { c, state, input } = voiceController(t);
  input.insert = async text => {
    state.inserts.push({ text });
    await new Promise(r => (release = r));
    return { status: 'inserted', submitted: true, reason: 'enter_queued', clipboardRestored: true };
  };
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('send this'));
  await wait(10);
  assert.equal(state.inserts.length, 1, 'the paste is in progress');
  input.emit('disarmed', { voice: true });
  await c.actions;
  assert.equal(c.status().voice.on, true, 'Cancel never drops voice mode');
  release();
  await wait(10);
  assert.deepEqual(state.clipboard, []);
});

test('a turn that cannot be pasted in the voice box goes to the clipboard and voice mode keeps listening', async t => {
  const { c, state, input } = voiceController(t, { insertResult: { status: 'rejected', reason: 'focus_changed' } });
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('send this'));
  await wait(20);
  assert.deepEqual(state.clipboard, ['send this']);
  assert.match(state.notices.at(-1), /Not sent: focus was not in the box/);
  assert.equal(c.status().voice.on, true);
  assert.equal(c.state, 'recording');
});

test('a box that cannot be read back gets the paste but no Enter, and says so once', async t => {
  const { c, state, input } = voiceController(t, {
    insertResult: { status: 'inserted', submitted: false, verified: false, reason: 'box_unreadable' }
  });
  await c.ready();
  await startVoice(c, input);
  state.emit(turn('one'));
  await wait(10);
  state.emit(turn('two', 3, 4));
  await wait(10);
  assert.equal(state.inserts.length, 2);
  assert.equal(state.notices.filter(n => /does not press Enter/.test(n)).length, 1);
  assert.equal(c.status().metrics.voiceSent, 0);
});

test('voice mode ends itself after the idle time without speech', async t => {
  const { c, state, input } = voiceController(t, { voiceIdleMs: 60 });
  await c.ready();
  await startVoice(c, input);
  await wait(30);
  state.emit({ type: 'activity', timing: { start: 1, end: 1.1 } });
  await wait(40);
  assert.equal(state.stops, 0, 'speech restarts the idle timer');
  await wait(60);
  await c.actions;
  assert.equal(state.stops, 1);
  assert.ok(state.cues.includes('limitCue'));
  assert.match(state.notices.at(-1), /Voice mode stopped after/);
});

test('input: the voice key arms the focused box and toggles voice mode; Ctrl+Shift+8 or 7 also ends it', async t => {
  const api = {
    foreground: () => 'w',
    unlocked: () => true,
    keysDown: () => false,
    recentInput: () => false,
    registerHotkeys: defs => Object.keys(defs).map(() => true),
    pollHotkeys: () => [],
    close() {}
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: async () => ({ status: 'editable', window: 'w', runtimeId: 'f', processId: 1 }),
    close() {}
  };
  const input = new WindowsTextInput({ api, accessibility, talkback: true, immediate: true, shortcuts: false });
  t.after(() => input.close());
  const started = await input.ready;
  assert.equal(started.voiceHotkey, true);
  const events = [];
  for (const name of ['voice', 'capture', 'press', 'disarmed']) input.on(name, e => events.push([name, e]));
  await input.hotkey(5);
  assert.deepEqual(events.shift(), ['voice', { action: 'start' }]);
  assert.ok(input.target, 'the focused box is the voice target');
  await input.request('capture-reset');
  assert.ok(input.target, 'a capture reset keeps the voice target');
  await input.hotkey(5);
  assert.deepEqual(events.shift(), ['voice', { action: 'stop' }]);
  // The dictation keys, pressed out of habit, end voice mode too (even mid-paste), and start nothing.
  for (const key of [2, 4])
    for (const busy of [false, true]) {
      await input.hotkey(5);
      events.shift();
      input.busy = busy;
      await input.hotkey(key);
      input.busy = false;
      assert.deepEqual(events.shift(), ['voice', { action: 'stop' }], 'key ' + key + (busy ? ' while pasting' : ''));
      assert.equal(input.voice, false);
      assert.equal(input.recording, false);
      assert.equal(events.length, 0, 'no dictation starts');
    }
  await input.hotkey(5);
  events.shift();
  await input.hotkey(3);
  assert.deepEqual(events.shift(), ['disarmed', { recording: false, voice: true }]);
  assert.equal(input.voice, true, 'Cancel never drops voice mode');
  assert.ok(input.target, 'target box stays armed');
  await input.hotkey(3);
  assert.deepEqual(events.shift(), ['disarmed', { recording: false, voice: true }]);
  assert.equal(input.voice, true, 'pressing Cancel twice still keeps voice mode open');
  input.busy = true;
  await input.hotkey(3);
  assert.deepEqual(
    events.shift(),
    ['disarmed', { recording: false, voice: true }],
    'Cancel emits disarmed without dropping voice mode while pasting'
  );
  assert.equal(input.voice, true);
  assert.ok(input.target);
  input.busy = false;
  await input.hotkey(5);
  events.shift();
  assert.equal(input.voice, false, 'voice key ends voice mode');
  const refusing = new WindowsTextInput({
    api,
    accessibility: { ...accessibility, snapshot: async () => ({ status: 'rejected', reason: 'not_editable' }) },
    talkback: true,
    immediate: true,
    shortcuts: false
  });
  t.after(() => refusing.close());
  await refusing.ready;
  const arms = [];
  refusing.on('arm', e => arms.push(e));
  refusing.on('voice', e => arms.push(e));
  await refusing.hotkey(5);
  assert.equal(arms.length, 1);
  assert.equal(arms[0].result.status, 'rejected', 'no editable box: voice mode does not start');
});

test('voice key: Ctrl+Shift+6 by default, next to talk-back and dictate; can be changed or turned off', () => {
  const keys = parseHotkeys({}, { talkback: true });
  assert.equal(keys.voice.label, 'Ctrl+Shift+6');
  assert.equal(parseHotkeys({ voice: 'Ctrl+Shift+V' }, { talkback: true }).voice.label, 'Ctrl+Shift+V');
  assert.equal(parseHotkeys({ voice: 'off' }, { talkback: true }).voice.off, true);
  assert.throws(() => parseHotkeys({ voice: 'Ctrl+Shift+8' }, { talkback: true }), /different shortcut/);
});

test('voice mode starts a reply with a short first piece: at most 30 characters whenever a word break allows, no text lost', () => {
  const { voiceUnits } = require('../src/pc/controller.cjs');
  const cases = [
    ['The tests passed, and the build is green on every platform.', 'The tests passed,'],
    [
      'The quick fix is to restart the service and then clear the temporary folder before running it again.',
      'The quick fix is to restart'
    ],
    [
      'Unfortunately the deployment pipeline configuration references a credential store.',
      'Unfortunately the deployment'
    ],
    ['I antidisestablishmentarianistically considered everything you said before answering.', 'I'],
    ['Supercalifragilisticexpialidociously long first word here.', 'Supercalifragilisticexpialidociously'],
    ['Pneumonoultramicroscopicsilicovolcanoconiosis.', 'Pneumonoultramicroscopicsilicovolcanoconiosis.'],
    ['Yes.', 'Yes.'],
    // Any whitespace is a word break, and the pieces are trimmed.
    ['A\tantidisestablishmentarianistically considered everything you said.', 'A'],
    ['I  antidisestablishmentarianistically considered it.', 'I'],
    ['Line one\nantidisestablishmentarianistically considered.', 'Line one']
  ];
  for (const [text, first] of cases) {
    const units = voiceUnits(text);
    assert.equal(units[0], first, text);
    assert.equal(units.join(' ').replace(/\s+/g, ' '), text.replace(/\s+/g, ' '), 'nothing lost or reordered: ' + text);
    assert.ok(
      units.every(u => u === u.trim() && u),
      'pieces trimmed: ' + text
    );
    if (/\s/.test(text.slice(1, 31))) assert.ok(units[0].length <= 30, 'at most 30 characters: ' + text);
  }
  assert.deepEqual(voiceUnits(''), []);
});

// The real focus watch of the input layer, with a fake window and box whose identity the test changes. With
// `userInput`, the user's mouse buttons and focus-moving keys are sampled too (press() is one of them).
async function focusRig(t, { userInput = false } = {}) {
  const box = {
    status: 'editable',
    window: 'w',
    runtimeId: 'f',
    processId: 1,
    documentId: 'd1',
    documentName: 'New chat - Claude'
  };
  let foreground = 'w',
    pressed = { mouse: false, keys: false };
  const api = {
    ...(userInput
      ? {
          userInput: () => {
            const sample = pressed;
            pressed = { mouse: false, keys: false };
            return sample;
          }
        }
      : {}),
    foreground: () => foreground,
    unlocked: () => true,
    keysDown: () => false,
    recentInput: () => false,
    registerHotkeys: defs => Object.keys(defs).map(() => true),
    pollHotkeys: () => [],
    close() {}
  };
  const accessibility = { ready: Promise.resolve(true), snapshot: async () => ({ ...box }), close() {} };
  const input = new WindowsTextInput({ api, accessibility, talkback: true, immediate: true, shortcuts: false });
  t.after(() => input.close());
  await input.ready;
  const focus = [];
  input.on('focus', e => focus.push(e.inTarget));
  return {
    input,
    box,
    focus,
    setForeground: w => {
      foreground = w;
    },
    press: (kind = 'mouse') => {
      pressed = { mouse: kind === 'mouse', keys: kind === 'keys' };
    },
    settle: () => wait(500)
  };
}

test('focus watch, plain dictation: leaving the box warns, coming back clears it', async t => {
  const { input, box, focus, setForeground, settle } = await focusRig(t);
  await input.hotkey(2);
  await input.armed;
  await settle();
  assert.deepEqual(focus, [], 'in the box: no warning');
  box.runtimeId = 'other';
  await settle();
  assert.deepEqual(focus, [false], 'another box in the same window: Focus moved');
  box.runtimeId = 'f';
  await settle();
  assert.deepEqual(focus, [false, true], 'back in the box');
  setForeground('x');
  await settle();
  assert.deepEqual(focus, [false, true, false], 'another window: Focus moved');
  setForeground('w');
  box.documentName = 'Another chat - Claude';
  await settle();
  assert.deepEqual(focus, [false, true, false], 'another chat (title) in dictation: still moved');
});

test('focus watch, voice mode: the app naming the chat after a send is the same box; switching chats, boxes or windows is not', async t => {
  const { input, box, focus, setForeground, settle } = await focusRig(t);
  await input.hotkey(5);
  await settle();
  assert.deepEqual(focus, []);
  // A send, then the Claude app renames "New chat": still the same box.
  input.voiceSentAt = Date.now();
  box.documentName = 'Weather today - Claude';
  await settle();
  assert.deepEqual(focus, [], 'renamed after our send: same chat');
  // A further title change without a new send: another chat.
  box.documentName = 'Other chat - Claude';
  await settle();
  assert.deepEqual(focus, [false], 'second title change: Focus moved');
  box.documentName = 'Weather today - Claude';
  await settle();
  assert.deepEqual(focus, [false, true], 'back');
  // A title change long after the send: another chat.
  input.voiceSentAt = Date.now() - 20000;
  box.documentName = 'Later chat - Claude';
  await settle();
  assert.deepEqual(focus, [false, true, false], 'title change 20 s after a send: Focus moved');
  box.documentName = 'Weather today - Claude';
  await settle();
  // Another box or another window is never excused by a send.
  input.voiceSentAt = Date.now();
  box.runtimeId = 'other';
  await settle();
  assert.equal(focus.at(-1), false, 'another box right after a send: Focus moved');
  box.runtimeId = 'f';
  await settle();
  assert.equal(focus.at(-1), true);
  input.voiceSentAt = Date.now();
  setForeground('x');
  await settle();
  assert.equal(focus.at(-1), false, 'another window right after a send: Focus moved');
});

test('focus watch, voice mode: focus the app moved by itself is followed; focus the user moved, or into another kind of box, is not', async t => {
  const { input, box, focus, setForeground, settle, press } = await focusRig(t, { userInput: true });
  await input.hotkey(5);
  await settle();
  assert.deepEqual(focus, []);
  // A new chat after its first message: the app opens the conversation with a new message box, page and title.
  Object.assign(box, { runtimeId: 'rebuilt', documentId: 'd2', documentName: 'Weather today - Claude' });
  await settle();
  assert.deepEqual(focus, [], 'followed: no warning');
  assert.equal(input.target.runtimeId, 'rebuilt');
  assert.deepEqual(input.target.document, { id: 'd2', name: 'Weather today - Claude' });
  assert.equal(input.lastFocusChange.followed, true);
  // Focus on nothing editable for a moment while the app rebuilds, then the new box.
  Object.assign(box, { status: 'rejected', reason: 'no-editable-pattern' });
  await settle();
  assert.deepEqual(focus, [false], 'nothing to type into yet');
  Object.assign(box, { status: 'editable', runtimeId: 'again' });
  delete box.reason;
  await settle();
  assert.deepEqual(focus, [false, true], 'then followed into the new box');
  // The user clicks, and focus is in another box: not followed.
  press('mouse');
  await wait(60);
  box.runtimeId = 'clicked';
  await settle();
  assert.deepEqual(focus, [false, true, false], 'a click: Focus moved');
  assert.equal(input.target.runtimeId, 'again');
  box.runtimeId = 'again';
  await settle();
  assert.deepEqual(focus, [false, true, false, true], 'back in the box');
  // A focus-moving key (Ctrl+Tab, Alt+Tab, Tab) is the user too.
  press('keys');
  await wait(60);
  box.runtimeId = 'tabbed';
  await settle();
  assert.equal(focus.at(-1), false, 'a key: Focus moved');
  box.runtimeId = 'again';
  await settle();
  assert.equal(focus.at(-1), true);
  // Never followed by itself: another kind of box (a dialog's, a search box), a terminal input, another window.
  Object.assign(box, { runtimeId: 'search', className: 'search-input' });
  await settle();
  assert.equal(focus.at(-1), false, 'another kind of box');
  Object.assign(box, { runtimeId: 'again', className: undefined });
  await settle();
  assert.equal(focus.at(-1), true);
  Object.assign(box, { runtimeId: 'terminal', unreadable: true });
  await settle();
  assert.equal(focus.at(-1), false, 'a terminal input');
  Object.assign(box, { runtimeId: 'again', unreadable: undefined });
  await settle();
  assert.equal(focus.at(-1), true);
  setForeground('x');
  await settle();
  assert.equal(focus.at(-1), false, 'another window');
  assert.equal(input.lastFocusChange.difference, 'window');
  assert.equal(input.lastFocusChange.followed, false);
});

test('focus watch, dictation and talk-back: focus the app moved by itself is followed while recording; focus the user moved, or into another kind of box, is not', async t => {
  for (const [key, mode] of [
    [2, 'dictation'],
    [4, 'talk-back']
  ]) {
    const { input, box, focus, setForeground, settle, press } = await focusRig(t, { userInput: true });
    await input.hotkey(key);
    await input.armed;
    await settle();
    assert.deepEqual(focus, [], mode + ': in the box');
    // The user sent the first message of a new chat with Enter (not a focus-moving key): the app opens the conversation
    // with a new message box, page and title.
    Object.assign(box, { runtimeId: 'rebuilt', documentId: 'd2', documentName: 'Weather today - Claude' });
    await settle();
    assert.deepEqual(focus, [], mode + ': followed, no warning');
    assert.equal(input.target.runtimeId, 'rebuilt');
    assert.deepEqual(input.target.document, { id: 'd2', name: 'Weather today - Claude' });
    assert.equal(input.lastFocusChange.followed, true);
    // The user clicks, and focus is in another box: not followed.
    press('mouse');
    await wait(60);
    box.runtimeId = 'clicked';
    await settle();
    assert.deepEqual(focus, [false], mode + ': a click is Focus moved');
    assert.equal(input.target.runtimeId, 'rebuilt');
    box.runtimeId = 'rebuilt';
    await settle();
    assert.deepEqual(focus, [false, true], mode + ': back in the box');
    // Never followed by itself: another kind of box, a terminal input, another window.
    Object.assign(box, { runtimeId: 'search', className: 'search-input' });
    await settle();
    assert.equal(focus.at(-1), false, mode + ': another kind of box');
    Object.assign(box, { runtimeId: 'terminal', className: undefined, unreadable: true });
    await settle();
    assert.equal(focus.at(-1), false, mode + ': a terminal input');
    Object.assign(box, { runtimeId: 'rebuilt', unreadable: undefined });
    await settle();
    assert.equal(focus.at(-1), true);
    setForeground('x');
    await settle();
    assert.equal(focus.at(-1), false, mode + ': another window');
    assert.equal(input.lastFocusChange.followed, false);
    setForeground('w');
    await settle();
    assert.equal(focus.at(-1), true);
    // Once the recording has stopped, nothing is followed: the text goes to the box the recording ended in.
    await input.hotkey(key);
    box.runtimeId = 'after-stop';
    await settle();
    assert.equal(input.target.runtimeId, 'rebuilt', mode + ': not followed after the recording stopped');
  }
});

test('mute tap: Ctrl+Shift pressed and released on their own is a tap; with any other key, held long, or one alone it is not', () => {
  const { ChordTap } = require('../src/input/windows-text.cjs');
  const run = samples => {
    const tap = new ChordTap();
    let taps = 0,
      t = 0;
    for (const [ctrl, shift, other, ms = 20] of samples) {
      t += ms;
      if (tap.sample({ ctrl: !!ctrl, shift: !!shift, other: !!other }, t)) taps++;
    }
    return taps;
  };
  assert.equal(
    run([
      [1, 0],
      [1, 1],
      [1, 1],
      [0, 0]
    ]),
    1,
    'Ctrl, then Shift, then both released'
  );
  assert.equal(
    run([
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0]
    ]),
    1,
    'Shift first, released one at a time'
  );
  assert.equal(
    run([
      [1, 1],
      [1, 1, 1],
      [1, 1],
      [0, 0]
    ]),
    0,
    'Ctrl+Shift+5 (another key) is a shortcut, not a tap'
  );
  assert.equal(
    run([
      [1, 1],
      [1, 1, 1],
      [0, 0],
      [1, 1],
      [0, 0]
    ]),
    1,
    'after a shortcut, a clean tap still counts'
  );
  assert.equal(
    run([
      [1, 1],
      [1, 1, 0, 900],
      [0, 0]
    ]),
    0,
    'held for almost a second: not a tap'
  );
  assert.equal(
    run([
      [1, 0],
      [1, 0],
      [0, 0]
    ]),
    0,
    'Ctrl alone'
  );
  assert.equal(
    run([
      [0, 1],
      [0, 0]
    ]),
    0,
    'Shift alone'
  );
  assert.equal(
    run([
      [1, 1],
      [0, 0],
      [1, 1],
      [0, 0]
    ]),
    2,
    'two taps toggle twice'
  );
});

test('mute tap: the input watches for it only in voice mode, and emits mute', async t => {
  let chord = { ctrl: false, shift: false, other: false },
    reads = 0;
  const api = {
    foreground: () => 'w',
    unlocked: () => true,
    keysDown: () => false,
    recentInput: () => false,
    registerHotkeys: defs => Object.keys(defs).map(() => true),
    pollHotkeys: () => [],
    close() {},
    modifierChord: () => {
      reads++;
      return chord;
    }
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: async () => ({ status: 'editable', window: 'w', runtimeId: 'f', processId: 1 }),
    close() {}
  };
  const input = new WindowsTextInput({
    api,
    accessibility,
    talkback: true,
    immediate: true,
    shortcuts: false,
    muteTap: true
  });
  t.after(() => input.close());
  await input.ready;
  const mutes = [];
  input.on('mute', e => mutes.push(e));
  await wait(60);
  assert.equal(reads, 0, 'no key states are read outside voice mode');
  await input.hotkey(5);
  chord = { ctrl: true, shift: true, other: false };
  await wait(60);
  chord = { ctrl: false, shift: false, other: false };
  await wait(60);
  assert.deepEqual(mutes, [{ action: 'toggle' }]);
  await input.hotkey(5);
  const after = reads;
  await wait(80);
  assert.equal(reads, after, 'voice mode ended: no more reading');
  const off = new WindowsTextInput({
    api,
    accessibility,
    talkback: true,
    immediate: true,
    shortcuts: false,
    muteTap: false
  });
  t.after(() => off.close());
  await off.ready;
  const before = reads;
  await off.hotkey(5);
  await wait(60);
  assert.equal(reads, before, 'muteTap off: never read');
});

test('muted: the microphone gives silence, nothing interrupts or is sent, replies still play; unmuting listens again', async t => {
  const { c, state, input } = voiceController(t);
  const heard = [];
  c.engine.audio = (id, pcm) => heard.push(pcm.some(b => b !== 0));
  await c.ready();
  await startVoice(c, input);
  const loud = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) loud.writeInt16LE(Math.round(8000 * Math.sin(i / 3)), i * 2);
  state.onData(loud);
  assert.equal(heard.at(-1), true, 'unmuted: the voice reaches the recogniser');
  // Halfway through a sentence (a 24 s piece already heard), the user mutes.
  state.emit(turn('first part of a sentence', 0, 0.01, 'length-limit'));
  for (let i = 0; i < 50; i++) state.onData(loud);
  input.emit('mute', { action: 'toggle' });
  await wait(5);
  assert.equal(c.status().voice.muted, true);
  assert.equal(c.badgeState().name, 'voice-muted');
  assert.ok(state.cues.includes('stop'), 'a falling tone');
  state.onData(loud);
  assert.equal(heard.at(-1), false, 'muted: silence reaches the recogniser');
  c.lastSpeech = { state: 'playing' };
  assert.equal(c.badgeState().name, 'voice-speaking-muted');
  const before = state.stopPlayback;
  state.emit({ type: 'activity', timing: { start: 1, end: 2 } });
  assert.equal(state.stopPlayback, before, 'nothing interrupts while muted');
  state.emit(turn('the rest that was cut off', 0.01, 1.2));
  await wait(10);
  assert.equal(state.inserts.length, 0, 'speech overlapping the mute is not sent, nor the earlier piece');
  for (let i = 0; i < 100; i++) state.onData(loud);
  input.emit('mute', { action: 'toggle' });
  await wait(5);
  assert.equal(c.status().voice.muted, false);
  assert.ok(state.cues.includes('start'), 'a rising tone');
  state.onData(loud);
  assert.equal(heard.at(-1), true, 'unmuted again');
  const now = c.capture.samples / 16000;
  state.emit(turn('send this one', now + 0.1, now + 1));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['send this one'],
    'speech after unmuting is sent'
  );
});

test('a turn left unsent because voice mode ended during its paste shows no "not sent" notice; other unsent turns still do', async t => {
  // The input reports voice_ended when the voice key was pressed while the turn was being pasted: the words stay in the
  // box on purpose, so there is nothing to warn about (even before the controller has marked voice mode as ending).
  const ended = voiceController(t, {
    insertResult: { status: 'inserted', submitted: false, reason: 'voice_ended', clipboardRestored: true }
  });
  await ended.c.ready();
  await startVoice(ended.c, ended.input);
  ended.state.emit(turn('last words'));
  await wait(10);
  assert.equal(ended.state.inserts.length, 1, 'pasted');
  assert.deepEqual(ended.state.notices, [], 'no notice');
  assert.equal(ended.c.badgeState().name, 'pasted');
  // Enter refused while voice mode is still on: the user is told once.
  const refused = voiceController(t, {
    insertResult: { status: 'inserted', submitted: false, reason: 'enter_refused', clipboardRestored: true }
  });
  await refused.c.ready();
  await startVoice(refused.c, refused.input);
  refused.state.emit(turn('one'));
  await wait(10);
  refused.state.emit(turn('two', 3, 4));
  await wait(10);
  assert.equal(
    refused.state.notices.filter(n => /did not send them/.test(n)).length,
    1,
    'told once that it was not sent'
  );
});

// A reply that really plays: each piece is synthesized as 20 ms of silence per character and plays for that long.
function playingReplies(c, state) {
  const wav = sec => {
    const n = Math.round(sec * 16000),
      out = Buffer.alloc(44 + n * 2);
    out.write('RIFF', 0, 'ascii');
    out.writeUInt32LE(36 + n * 2, 4);
    out.write('WAVEfmt ', 8, 'ascii');
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(1, 22);
    out.writeUInt32LE(16000, 24);
    out.writeUInt32LE(32000, 28);
    out.writeUInt16LE(2, 32);
    out.writeUInt16LE(16, 34);
    out.write('data', 36, 'ascii');
    out.writeUInt32LE(n * 2, 40);
    return out;
  };
  c.engine.synthesize = async text => {
    state.synth.push(text);
    return [wav(text.length * 0.02)];
  };
  c.audio.playWav = async w => {
    await wait((w.length - 44) / 32);
  };
  // Silence is played, so the self-echo check (tested on its own above) has nothing to recognise: left out here.
  c.selfEcho.play = () => {};
  c.selfEcho.startReply = () => {};
}
// The user talking over the reply: loud enough, long enough, with the detector reporting speech.
function talkOver(state) {
  feed(state, tone(3, 0.002));
  feed(state, tone(1, 0.08), i =>
    state.emit({ type: 'activity', utteranceId: 'b', timing: { start: 4, end: 4.75 + i * 0.02 } })
  );
}
const REPLY = 'First sentence here. Second sentence is longer and keeps going. Third one ends it.';
async function interrupted(t) {
  const v = voiceController(t);
  const { c, state, input } = v;
  await c.ready();
  await startVoice(c, input);
  playingReplies(c, state);
  c.reply(REPLY);
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  // 0.4 s into the second piece ("Second sentence ..."), counting the 0.4 s the interruption needs to be detected.
  await wait(1200);
  const before = state.synth.length;
  talkOver(state);
  assert.equal(c.lastSpeech.state, 'cancelled', 'talking over the reply stops it at once');
  return { ...v, before };
}

test('voice mode: a newer reply replaces the one being read at the end of its sentence, and any reply still waiting', async t => {
  const v = voiceController(t),
    { c, state, input } = v;
  await c.ready();
  await startVoice(c, input);
  playingReplies(c, state);
  const stops = [];
  c.audio.stopPlayback = () => stops.push(Date.now());
  c.reply(REPLY);
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  const started = Date.now();
  // 0.1 s into "Second sentence is longer and keeps going." (0.84 s), after "First sentence here." (0.4 s).
  await wait(500);
  c.reply('An answer already out of date.');
  c.reply('New answer.');
  assert.deepEqual(stops, [], 'not cut in the middle of a sentence');
  while (!state.synth.includes('New answer.')) await wait(5);
  assert.equal(stops.length, 1, 'stopped once');
  const at = stops[0] - started;
  assert.ok(at >= 1240 && at <= 1700, 'at the end of the sentence it was reading: ' + at + ' ms');
  assert.ok(!state.synth.includes('An answer already out of date.'), 'a reply still waiting is never read');
  assert.equal(c.status().metrics.replaced, 2);
});

test('voice mode: the pieces of one streamed reply do not replace each other', async t => {
  const v = voiceController(t),
    { c, state, input } = v;
  await c.ready();
  await startVoice(c, input);
  playingReplies(c, state);
  const raw = 'First piece of the answer. Second piece of the answer.';
  c.reply('First piece of the answer.', { streamChunk: true, streamFirst: true, streamRaw: raw });
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  c.reply('Second piece of the answer.', { streamChunk: true, streamRaw: raw });
  while (!state.synth.includes('Second piece of the answer.')) await wait(5);
  assert.ok(state.synth.includes('First piece of the answer.'));
  assert.equal(c.status().metrics.replaced, undefined);
});

test('outside voice mode replies are read in turn: the user sent each message', async t => {
  const { c, state } = voiceController(t);
  await c.ready();
  playingReplies(c, state);
  const stops = [];
  c.audio.stopPlayback = () => stops.push(Date.now());
  c.reply(REPLY);
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  await wait(500);
  c.reply('New answer.');
  while (!state.synth.includes('New answer.')) await wait(5);
  assert.deepEqual(stops, []);
  assert.ok(state.synth.join(' ').includes('Third one ends it.'), 'the first reply is read to its end');
  assert.equal(c.status().metrics.replaced, undefined);
});

test('talking over a reply with nothing to say (no words come back): the reply goes on from the sentence it was reading', async t => {
  const { c, state, before } = await interrupted(t);
  await wait(700);
  assert.equal(c.status().voice.resumePending, true, 'it waits to know whether anything was said');
  state.emit(turn('', 4, 5.2));
  await wait(30);
  assert.equal(c.status().metrics.resumed, 1);
  assert.equal(
    state.synth.slice(before).join(' '),
    'Second sentence is longer and keeps going. Third one ends it.',
    'from the start of the sentence it was reading, not the start of the reply'
  );
  assert.deepEqual(state.inserts, [], 'nothing is pasted');
});

test('talking over a reply, then words that are pasted and sent: the reply stays stopped; a new reply replaces a stopped one', async t => {
  const { c, state, before } = await interrupted(t);
  await wait(700);
  state.emit(turn('wait stop there', 4, 5.2));
  await wait(30);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['wait stop there']
  );
  await wait(2700);
  assert.equal(state.synth.length, before, 'not resumed, even after the quiet wait');
  assert.equal(c.status().voice.resumePending, false);
  // A second interruption, then the agent's next reply arrives before anything is heard: that reply is read instead.
  c.reply(REPLY);
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  await wait(1200);
  talkOver(state);
  const n = state.synth.length;
  c.reply('New answer.');
  await wait(700);
  state.emit(turn('', 4, 5.2));
  await wait(50);
  assert.deepEqual(state.synth.slice(n), ['New answer.'], 'the new reply, not the rest of the stopped one');
});

test('talking over a reply, then no turn at all: the reply goes on after the quiet wait; the user still talking keeps it stopped', async t => {
  const { c, state, before } = await interrupted(t);
  // Speech still reported 2 s later: an empty turn then does not resume, the user is still talking.
  await wait(2000);
  feed(state, tone(0.2, 0.002), () =>
    state.emit({ type: 'activity', utteranceId: 'c', timing: { start: 7, end: 7.5 } })
  );
  state.emit(turn('', 4, 5.2));
  await wait(30);
  assert.equal(state.synth.length, before, 'still talking: not resumed');
  await wait(2700);
  assert.equal(c.status().metrics.resumed, 1, 'resumed after the quiet wait');
  assert.equal(state.synth.slice(before).join(' '), 'Second sentence is longer and keeps going. Third one ends it.');
});

test('ending voice mode while a stopped reply waits: it never goes on', async t => {
  const { c, state, input, before } = await interrupted(t);
  input.emit('voice', { action: 'stop' });
  await c.actions;
  await wait(700);
  state.emit(turn('', 4, 5.2));
  await wait(2700);
  assert.equal(state.synth.length, before);
  assert.equal(c.status().metrics.resumed || 0, 0);
});

test('playback gate (1B): closes during playback + acoustic tail, drops non-interrupting turns, and opens early with pre-roll on barge-in or tail speech', async t => {
  const { wave } = require('../src/service/native-engine.cjs');
  const { c, state, input } = voiceController(t);
  const gates = [];
  let releaseStream = null;
  c.engine.playbackGate = (id, active, opts) => gates.push({ active, ...(opts || {}) });
  c.engine.synthesize = async (text, { onChunk, onSpoken }) => {
    state.synth.push(text);
    onSpoken?.(text);
    onChunk(wave(new Float32Array(2400), 24000));
    return [];
  };
  c.audio.stream = () => ({
    write() {},
    end: () => new Promise(r => (releaseStream = r))
  });
  await c.ready();
  await startVoice(c, input);
  feed(state, tone(2, 0.002));
  // 1) Normal playback: gate closes on begin(), stays closed through drain + 400 ms tail, then opens with bargeIn: false.
  c.reply('Short reply.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  assert.equal(c.status().voice.playbackGated, true);
  assert.deepEqual(gates, [{ active: true }]);
  // A non-interrupting turn falling inside the closed gate span is dropped.
  feed(state, tone(1, 0.002));
  state.emit(turn('Short reply.', 2.1, 2.9));
  await wait(10);
  assert.deepEqual(state.inserts, [], 'non-interrupting turn inside closed gate is dropped');
  releaseStream();
  await c.speech;
  assert.equal(c.status().voice.playbackGated, true, 'gate stays closed during acoustic tail');
  await wait(450);
  assert.equal(c.status().voice.playbackGated, false, 'gate opens after acoustic tail');
  assert.deepEqual(gates.at(-1), { active: false, bargeIn: false });
  // Speech after the gate opens goes through cleanly.
  state.emit(turn('Now send my next prompt', 4, 5));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['Now send my next prompt']
  );

  // 2) Barge-in while playing: opens gate immediately with bargeIn: true and pre-roll; stream resolving afterwards does not re-close/re-schedule.
  gates.length = 0;
  c.reply('Another reply that gets interrupted.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  // Advance past the initial SelfEcho calibration window (simulating speech after calibration finished).
  c.selfEcho.calibration = null;
  c.selfEcho.gain = 0;
  c.selfEcho.delayMs = 0;
  assert.equal(c.status().voice.playbackGated, true);
  let resolveCancelled = releaseStream;
  feed(state, tone(0.6, 0.08), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 3, end: 3.6 }, strong: true, gated: true })
  );
  assert.equal(c.status().voice.playbackGated, false, 'barge-in opens gate immediately');
  assert.equal(gates.at(-1).active, false);
  assert.equal(gates.at(-1).bargeIn, true);
  assert.ok(gates.at(-1).prerollSeconds >= 0.45 && gates.at(-1).prerollSeconds <= 1.0);
  const countAfterBarge = gates.length;
  resolveCancelled();
  await c.speech;
  await wait(450);
  assert.equal(gates.length, countAfterBarge, 'cancelled playback finishing does not re-emit gate open');

  // 3) User speaks up during the 400 ms post-playback acoustic tail: gate opens immediately with pre-roll without counting as an interruption.
  gates.length = 0;
  feed(state, tone(1, 0.002));
  const interruptionsBefore = c.status().metrics.interruptions;
  c.reply('Tail test reply.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  c.selfEcho.calibration = null;
  releaseStream();
  await c.speech;
  assert.equal(c.status().voice.playbackGated, true, 'still in acoustic tail');
  feed(state, tone(0.6, 0.08), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 5, end: 5.6 }, strong: true, gated: true })
  );
  assert.equal(c.status().voice.playbackGated, false, 'speaking during tail opens gate early');
  assert.equal(gates.at(-1).bargeIn, true);
  assert.equal(
    c.status().metrics.interruptions,
    interruptionsBefore,
    'not counted as an interruption after completion'
  );
});

test('Fix 3: onSpoken matches normalized words, onStart shifts playback timing, tail echo with unknown delay is caught, and false talkedFrom or timing drift cannot bypass echo dropping', async t => {
  const { wave } = require('../src/service/native-engine.cjs');
  let now = 1e6;
  const { c, state, input } = voiceController(t, { echoCancel: false, clock: () => now });
  let triggerOnStart = null,
    releaseStream = null;
  c.engine.synthesize = async (text, { onChunk, onSpoken }) => {
    state.synth.push(text);
    onSpoken?.('version one point zero is at fifty percent now');
    onChunk(wave(new Float32Array(24000 * 4), 24000));
    return [];
  };
  c.audio.stream = (rate, { onStart } = {}) => {
    triggerOnStart = onStart;
    return {
      write() {},
      end: () => new Promise(r => (releaseStream = r))
    };
  };
  await c.ready();
  await startVoice(c, input);
  const sent = async event => {
    const n = state.inserts.length;
    state.emit(event);
    await wait(10);
    return state.inserts[n]?.text ?? null;
  };
  // onSpoken + onStart shift: raw unit is "v1.0 is at 50% now", spoken is normalized, and WASAPI starts 350 ms late.
  c.reply('v1.0 is at 50% now');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  const markBefore = c.read.at(-1).marks[0].at;
  triggerOnStart(now + 350);
  assert.equal(c.read.at(-1).marks[0].at, markBefore + 350, 'onStart shifts entry.marks forward');
  releaseStream();
  await c.speech;
  // Wait for gate tail to finish so we directly test ownWords() backstop too.
  await wait(450);
  assert.equal(
    await sent(heardTurn(spread('version one point zero is at fifty percent now', 0.5, 4.3), 0.4, 4.6)),
    null,
    'normalized spoken words are matched and dropped as echo'
  );
  // Tail echo at 460 ms delay when selfEcho.sure() is false: still caught (reply ended at 4.35 s, last word echoes at 4.75 s).
  assert.equal(c.selfEcho.sure(), false);
  assert.equal(
    await sent(
      heardTurn(
        [
          ['percent', 4.45],
          ['now', 4.75]
        ],
        4.4,
        4.9
      )
    ),
    null,
    'tail echo at ~460 ms delay is still dropped when echo delay is unknown'
  );
  // False talkedFrom spike during known echo cannot bypass echo dropping via `if (from !== null) return own`.
  const longText =
    'the deployment completed successfully and every background service restarted without any errors today';
  c.read = [readAloud(c, longText, 10, 18)];
  c.capture.meter.talkedFrom = () => 10.5;
  c.capture.meter.knownEcho = () => true;
  assert.equal(
    await sent(heardTurn(spread(longText, 10.4, 18.2), 10.2, 18.4)),
    null,
    'verbatim read-aloud echo is still dropped even when a false talkedFrom spike fired'
  );
  // Long-unit proportional timing drift (> 1 s off local word timestamps): ordered spoken-overlap backstop drops it.
  c.capture.meter.talkedFrom = () => null;
  c.capture.meter.knownEcho = () => false;
  assert.equal(
    await sent(heardTurn(spread(longText, 12.2, 18.2), 12.0, 18.4)),
    null,
    'time-drifted read-aloud echo is dropped by ordered spoken-overlap backstop'
  );
});

test('LazySpeechEngine preserves playbackGate ordering relative to buffered audio chunks', async () => {
  const { LazySpeechEngine } = require('../src/pc/lazy-engine.cjs');
  const events = [];
  let releaseWarmup;
  const fake = {
    supportsPartialWarmup: true,
    warmup: () => new Promise(r => (releaseWarmup = r)),
    start: async () => {},
    audio: (id, pcm) => events.push(['audio', pcm[0]]),
    playbackGate: (id, active, opts) => events.push(['gate', active, opts]),
    end: () => events.push(['end']),
    cancel() {},
    close() {}
  };
  const lazy = new LazySpeechEngine(() => fake, { idleMs: 60000 });
  try {
    await lazy.start('c1', () => {}, { voice: true });
    lazy.audio('c1', Buffer.from([1, 0]));
    lazy.playbackGate('c1', true);
    lazy.audio('c1', Buffer.from([2, 0]));
    lazy.playbackGate('c1', false, { bargeIn: true, prerollSeconds: 0.65 });
    lazy.audio('c1', Buffer.from([3, 0]));
    lazy.end('c1');
    releaseWarmup();
    await wait(40);
    assert.deepEqual(events, [
      ['audio', 1],
      ['gate', true, {}],
      ['audio', 2],
      ['gate', false, { bargeIn: true, prerollSeconds: 0.65 }],
      ['audio', 3],
      ['end']
    ]);
  } finally {
    lazy.close();
  }
});

test('speaker barge-in (Fix B on clean linear speakers): cuts playback, plays tick, discards 250 ms without auto-resume loop, then opens cleanly', async t => {
  const { wave } = require('../src/service/native-engine.cjs');
  const { c, state, input } = voiceController(t);
  const gates = [];
  c.engine.playbackGate = (id, active, opts) => gates.push({ active, ...opts });
  let releaseStream = null;
  c.engine.synthesize = async (text, { onChunk }) => {
    state.synth.push(text);
    onChunk(wave(new Float32Array(24000 * 3), 24000));
    return [];
  };
  c.audio.stream = () => ({
    write() {},
    end: () => new Promise(r => (releaseStream = r))
  });
  await c.ready();
  await startVoice(c, input);
  feed(state, tone(2, 0.002));

  c.reply('Long reply playing on clean linear speakers.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  // Simulate calibrated linear speaker echo (hasSpeakerEcho() === true AND sure() === true).
  c.selfEcho.calibration = null;
  c.selfEcho.gain = 0.15;
  c.selfEcho.delayMs = 80;
  c.selfEcho.correlation = 0.8;
  c.selfEcho.echoLift = 3.0;
  assert.equal(c.selfEcho.hasSpeakerEcho(), true);
  assert.equal(c.selfEcho.sure(), true);
  assert.equal(c.status().voice.playbackGated, true);

  const stopsBefore = state.stopPlayback,
    ticksBefore = state.cues.filter(x => x === 'tick').length;
  gates.length = 0;

  // User speaks up to interrupt on speakers.
  feed(state, tone(0.6, 0.12), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 2.2, end: 2.8 }, strong: true, gated: true })
  );
  assert.equal(state.stopPlayback, stopsBefore + 1, 'speaker playback cut immediately');
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(
    state.cues.filter(x => x === 'tick').length,
    ticksBefore + 1,
    'soft tick cue confirms speaker interruption'
  );
  assert.equal(c.status().voice.resumePending, false, 'Fix B does not schedule auto-resume loop');
  assert.equal(c.status().voice.playbackGated, true, 'gate stays closed during 250 ms speaker discard window');

  // Additional voiced activity arriving right after barge-in MUST NOT prematurely open the discard window.
  feed(state, tone(0.1, 0.12), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 2.8, end: 2.9 }, strong: true, gated: true })
  );
  assert.equal(c.status().voice.playbackGated, true, 'discard window stays closed despite trailing trigger frames');
  assert.deepEqual(gates, [], 'no premature gate open emitted');

  // Release cancelled playback stream and wait past SPEAKER_BARGE_IN_TAIL_MS (250 ms).
  releaseStream();
  await c.speech;
  await wait(290);
  assert.equal(c.status().voice.playbackGated, false, 'gate opens cleanly after 250 ms speaker decay');
  assert.deepEqual(gates, [{ active: false, bargeIn: false }], 'opens with bargeIn: false (no overlapping pre-roll)');
  assert.equal(c.selfEcho.sounding(c.clock()), false, 'selfEcho tail cleared on clean gate open');

  // User now says their actual prompt in silence: goes through cleanly.
  state.emit(turn('Now explain that simply', 3.5, 4.8));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['Now explain that simply']
  );
});

test('unreliable speaker echo (hasSpeakerEcho && !sure) keeps voice barge-in on with a Speaker mode hint; explicit speakerMode disables it and finishes replies cleanly', async t => {
  const { wave } = require('../src/service/native-engine.cjs');
  const { c, state, input } = voiceController(t);
  const gates = [];
  c.engine.playbackGate = (id, active, opts) => gates.push({ active, ...opts });
  let releaseStream = null;
  c.engine.synthesize = async (text, { onChunk }) => {
    state.synth.push(text);
    onChunk(wave(new Float32Array(24000 * 3), 24000));
    return [];
  };
  c.audio.stream = () => ({
    write() {},
    end: () => new Promise(r => (releaseStream = r))
  });
  await c.ready();
  await startVoice(c, input);
  feed(state, tone(2, 0.002));

  const { SPEAKER_ECHO_HINT } = require('../src/pc/controller-voice.cjs');
  const infos = [];
  c.notify.info = m => infos.push(m);
  // 1) Non-linear leaking driver AEC (r = 0.4 < 0.6, echoLift = 2.2): speaking still interrupts (the reply's own echo may
  // too), and the badge and a notification (once per voice mode session) say to switch on Speaker mode.
  c.reply('Reply on leaking laptop speakers.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  c.selfEcho.calibration = null;
  c.selfEcho.gain = 0.11;
  c.selfEcho.delayMs = 80;
  c.selfEcho.correlation = 0.4;
  c.selfEcho.echoLift = 2.2;
  c.refreshBadge();
  assert.equal(c.selfEcho.hasSpeakerEcho(), true);
  assert.equal(c.selfEcho.sure(), false);
  assert.equal(c.status().voice.interrupt, true, 'unreliable speaker echo keeps voice barge-in on');
  assert.equal(c.badgeState().name, 'voice-speaking-echo', 'the badge says to switch on Speaker mode');
  const stopsBefore = state.stopPlayback;
  feed(state, tone(0.6, 0.2), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 2.2, end: 2.8 }, strong: true, gated: true })
  );
  assert.deepEqual(infos, [SPEAKER_ECHO_HINT], 'the Speaker mode hint is shown once');
  assert.equal(state.stopPlayback, stopsBefore + 1, 'a loud voice over the reply stops it');
  releaseStream();
  await c.speech;
  await wait(450);
  assert.equal(c.status().voice.playbackGated, false, 'gate opens after the interruption');

  // 2) Explicit Speaker mode toggle: forces voice barge-in off even on earphones (gain = 0) or clean speakers.
  c.selfEcho.gain = 0;
  c.selfEcho.correlation = 0;
  c.selfEcho.echoLift = 1.0;
  assert.equal(c.status().voice.interrupt, true, 'earphones re-enable voice barge-in');
  c.setSpeakerMode(true);
  assert.equal(c.status().voice.speakerMode, true);
  assert.equal(c.status().voice.interrupt, false, 'Speaker mode forces voice barge-in off');
  c.reply('Reply with explicit Speaker mode on.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  assert.equal(c.badgeState().name, 'voice-speaking-keys');
  const stops2 = state.stopPlayback;
  feed(state, tone(0.6, 0.2), () =>
    state.emit({ type: 'activity', utteranceId: 'gate', timing: { start: 4.0, end: 4.6 }, strong: true, gated: true })
  );
  assert.equal(state.stopPlayback, stops2, 'Speaker mode blocks voice interruption');
  assert.equal(c.lastSpeech.state, 'playing');
  releaseStream();
  await c.speech;
  await wait(450);
  c.setSpeakerMode(false);
  assert.equal(c.status().voice.speakerMode, false);
  assert.equal(c.status().voice.interrupt, true);
  assert.equal(infos.length, 1, 'the hint is not repeated in the same voice mode session');
});

test('on speakers whose echo is not known, a loud pitched voice counts as the user over a reply (voiceVoiced)', async t => {
  const { c, input } = voiceController(t);
  await c.ready();
  await startVoice(c, input);
  let strict = false,
    loose = true;
  c.capture.meter = { voiced: () => strict, voicedLoose: () => loose, speaking: () => false, push() {} };
  const echo = (speaker, sure) => {
    c.selfEcho.hasSpeakerEcho = () => speaker;
    c.selfEcho.sure = () => sure;
  };
  echo(false, false);
  assert.equal(c.voiceVoiced(c.capture), false, 'earphones: only the echo-aware check counts');
  echo(true, true);
  assert.equal(c.voiceVoiced(c.capture), false, 'speakers with a known echo: only the echo-aware check counts');
  echo(true, false);
  assert.equal(c.voiceVoiced(c.capture), true, 'speakers with an unknown echo: any loud pitched voice counts');
  loose = false;
  assert.equal(c.voiceVoiced(c.capture), false);
  strict = true;
  echo(false, false);
  assert.equal(c.voiceVoiced(c.capture), true);
});

test('Cancel (Ctrl+Shift+0) during voice-mode read-aloud stops only the reply and stays in voice mode; mute/unmute is locked during Speaking — muted', async t => {
  const { wave } = require('../src/service/native-engine.cjs');
  const { c, state, input } = voiceController(t, { speakerMode: true });
  const gates = [];
  c.engine.playbackGate = (id, active, opts) => gates.push({ active, ...opts });
  let releaseStream = null;
  c.engine.synthesize = async (text, { onChunk }) => {
    state.synth.push(text);
    onChunk(wave(new Float32Array(24000 * 3), 24000));
    return [];
  };
  c.audio.stream = () => ({
    write() {},
    end: () => new Promise(r => (releaseStream = r))
  });
  await c.ready();
  await startVoice(c, input);

  // Start a reply in Speaker mode -> badge is 'voice-speaking-keys' ("Speaking — muted") and muteLocked is true.
  c.reply('A long reply that the user wants to cancel with the hotkey.');
  while (c.lastSpeech?.state !== 'playing') await wait(5);
  assert.equal(c.badgeState().name, 'voice-speaking-keys');
  assert.equal(c.status().voice.muteLocked, true);

  // Attempting to mute while Speaking — muted is ignored (no toggle, no mute/unmute beep).
  const cuesBeforeMute = state.cues.length;
  assert.equal(c.toggleMute(), false);
  assert.equal(c.status().voice.muted, false, 'cannot mute while Speaking — muted');
  assert.equal(state.cues.length, cuesBeforeMute, 'no mute cue played when mute is locked');

  // Even if manually muted before playback started, unmuting is also blocked during Speaking — muted.
  c.capture.muted = true;
  assert.equal(c.toggleMute(), true);
  assert.equal(c.status().voice.muted, true, 'cannot unmute while Speaking — muted');
  assert.equal(state.cues.length, cuesBeforeMute, 'no unmute cue played when mute is locked');
  c.capture.muted = false;

  // Pressing Cancel (Ctrl+Shift+0) stops ONLY the reply and keeps voice mode active — even when clicked twice!
  gates.length = 0;
  const stopsBefore = state.stopPlayback,
    ticksBefore = state.cues.filter(x => x === 'tick').length,
    disarmsBefore = state.cues.filter(x => x === 'disarmCue').length;
  input.emit('disarmed', { voice: true });
  await c.actions;
  assert.equal(state.stopPlayback, stopsBefore + 1, 'playback stopped immediately');
  assert.equal(c.lastSpeech.state, 'cancelled');
  assert.equal(c.status().voice.on, true, 'voice mode stays active');
  assert.equal(c.state, 'recording');
  assert.equal(state.cues.filter(x => x === 'tick').length, ticksBefore + 1, 'soft tick confirms stop');
  assert.equal(state.cues.filter(x => x === 'disarmCue').length, disarmsBefore, 'no disarm cue when staying in voice');
  // Clicking Cancel a second time right away never drops voice mode and never resumes the stopped reply.
  input.emit('disarmed', { voice: true });
  await c.actions;
  assert.equal(c.status().voice.on, true, 'second Cancel press still keeps voice mode active');
  assert.equal(c.lastSpeech.state, 'cancelled', 'second Cancel press does not resume speaking');
  releaseStream();
  await c.speech;
  await wait(290);
  assert.equal(c.status().voice.playbackGated, false, 'gate reopens cleanly after 250 ms discard tail');
  assert.deepEqual(gates, [{ active: false, bargeIn: false }]);
  assert.equal(c.status().voice.muteLocked, false, 'mute unlocks once playback and gate finish');
  assert.equal(c.toggleMute(), true, 'muting works again after playback ends');
  assert.equal(c.toggleMute(), false, 'unmuting works again after playback ends');

  // Next spoken turn still works in the same voice mode session.
  state.emit(turn('Next question right after cancelling read aloud', 3.5, 5.0));
  await wait(10);
  assert.deepEqual(
    state.inserts.map(i => i.text),
    ['Next question right after cancelling read aloud']
  );

  // Pressing Cancel when NOT speaking still keeps voice mode open; voice key ends voice mode.
  input.emit('disarmed', { voice: true });
  await c.actions;
  assert.equal(c.status().voice.on, true, 'Cancel when silent never drops voice mode');
});

test('Ctrl+Shift+6 shows Starting badge immediately before slow arm() resolves, and live speech or sustained VAD flips badge to listening without waiting', async t => {
  let resolveArm;
  const api = {
    foreground: () => 'w',
    unlocked: () => true,
    keysDown: () => false,
    recentInput: () => false,
    registerHotkeys: defs => Object.keys(defs).map(() => true),
    pollHotkeys: () => [],
    close() {}
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: () => new Promise(r => (resolveArm = r)),
    close() {}
  };
  const input = new WindowsTextInput({ api, accessibility, talkback: true, immediate: true, shortcuts: false });
  t.after(() => input.close());
  await input.ready;
  const startingStates = [];
  input.onVoiceStarting = v => startingStates.push(v);
  // 1) Pressing Ctrl+Shift+6 triggers Starting immediately before snapshot() resolves.
  const startPress = input.hotkey(5);
  assert.deepEqual(startingStates, [true], 'Starting badge fires synchronously on hotkey press');
  resolveArm({ status: 'rejected', reason: 'not_editable' });
  await startPress;
  assert.deepEqual(startingStates, [true, false], 'Starting badge clears if box is not editable');

  // 2) Live microphone speech flips badge to voice-listening immediately even with zero VAD activity events (cold start).
  const { c, state, input: mockInput } = voiceController(t);
  await c.ready();
  mockInput.onVoiceStarting(true);
  assert.equal(c.badgeState().name, 'starting', 'controller shows Starting while arming');
  await startVoice(c, mockInput);
  assert.equal(c.badgeState().name, 'voice');
  feed(state, tone(0.4, 0.08));
  assert.equal(
    c.badgeState().name,
    'voice-listening',
    'live mic speech updates badge to listening without waiting for VAD activity'
  );
  c.capture.listening = false;
  c.refreshBadge();
  assert.equal(c.badgeState().name, 'voice');

  // 3) Soft speech detected by sustained strong VAD activity also flips badge to voice-listening (never stuck on waiting).
  feed(state, tone(0.4, 0.004));
  for (let i = 0; i < 4; i++)
    state.emit({ type: 'activity', utteranceId: 'soft', timing: { start: 1, end: 1 + i * 0.03 }, strong: true });
  assert.equal(
    c.badgeState().name,
    'voice-listening',
    'sustained strong VAD activity flips badge to listening on soft speech'
  );
});
