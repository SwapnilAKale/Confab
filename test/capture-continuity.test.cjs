const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { PcmWindow } = require('../src/pcm-window.cjs');
// test/fixtures/speech-sample.wav: "Sitara, start the next set." spoken by the bundled Kokoro voice, 16 kHz mono.
test('bounded PCM retains chronological samples across wraparound', () => {
  const w = new PcmWindow(5);
  w.push(Float32Array.from([0, 1, 2]));
  w.push(Float32Array.from([3, 4, 5, 6]));
  assert.equal(w.start, 2);
  assert.deepEqual(Array.from(w.slice(0)), [2, 3, 4, 5, 6]);
  assert.deepEqual(Array.from(w.slice(3, 6)), [3, 4, 5]);
  w.reset();
  w.push(Float32Array.from([9]));
  assert.deepEqual(Array.from(w.slice(0)), [9]);
});
test('speech segmentation keeps each onset and every later utterance, as exact slices of the input', () => {
  const path = require('node:path'),
    { readWave } = require('../src/wav.cjs'),
    speech = readWave('test/fixtures/speech-sample.wav').samples;
  const input = new Float32Array(16000 * 77),
    starts = [1, 58, 61.5, 65.2, 70];
  for (const at of starts) input.set(speech, at * 16000);
  const recognizer = require('../src/silero-segmenter.cjs').createSegmenter(path.resolve('assets/models')),
    segments = [];
  try {
    for (let i = 0; i < input.length; i += 1600)
      segments.push(...recognizer.push(input.subarray(i, i + 1600)).filter(e => e.type === 'segment'));
    segments.push(...recognizer.flush().filter(e => e.type === 'segment'));
  } finally {
    recognizer.close();
  }
  assert.equal(segments.length, starts.length);
  let previousEnd = 0;
  for (const [i, e] of segments.entries()) {
    assert.ok(e.timing.start <= starts[i], JSON.stringify(e.timing));
    assert.ok(e.timing.start >= previousEnd);
    previousEnd = e.timing.end;
    const samples = new Float32Array(e.samples),
      begin = Math.round(e.timing.start * 16000);
    assert.deepEqual(samples, input.slice(begin, begin + samples.length));
  }
});

test('voice mode: a stricter second detector says when speech may stop a reply; what is captured does not change', () => {
  const path = require('node:path'),
    { readWave } = require('../src/wav.cjs'),
    speech = readWave('test/fixtures/speech-sample.wav').samples,
    { createSegmenter } = require('../src/silero-segmenter.cjs');
  const input = new Float32Array(16000 * 10);
  input.set(speech, 2 * 16000);
  // A faint copy, like an echo the detector may take for speech at 0.3.
  for (let i = 0; i < speech.length && 6 * 16000 + i < input.length; i++) input[6 * 16000 + i] = speech[i] * 0.02;
  const run = options => {
    const d = createSegmenter(path.resolve('assets/models'), undefined, options),
      out = [];
    try {
      for (let i = 0; i < input.length; i += 1600) out.push(...d.push(input.subarray(i, i + 1600)));
      out.push(...d.flush());
    } finally {
      d.close();
    }
    return out;
  };
  const plain = run(),
    voice = run({ interruptThreshold: 0.6 }),
    segments = list => list.filter(e => e.type === 'segment').map(e => e.timing);
  assert.deepEqual(segments(voice), segments(plain), 'the same speech is captured');
  assert.ok(
    plain.every(e => !('strong' in e)),
    'dictation has no second detector'
  );
  const activity = voice.filter(e => e.type === 'activity');
  assert.ok(activity.length > 0 && activity.every(e => typeof e.strong === 'boolean'));
  assert.ok(
    activity.some(e => e.strong),
    'clear speech is strong'
  );
});

test('call reset starts a clean detector and drops an in-flight old stream', async () => {
  const path = require('node:path'),
    { readWave } = require('../src/wav.cjs'),
    { VadClient } = require('../src/vad-client.cjs'),
    input = readWave('test/fixtures/speech-sample.wav').samples;
  let chunks = [],
    resolve,
    reject,
    consumedSamples = 0;
  const vad = new VadClient(path.resolve('assets/models'), {
    events(events, flushed) {
      chunks.push(...events.filter(e => e.type === 'segment'));
      if (flushed) resolve(chunks);
    },
    consumed(n) {
      consumedSamples += n;
    },
    error(e) {
      reject(e);
    }
  });
  async function run() {
    chunks = [];
    consumedSamples = 0;
    const done = new Promise((r, j) => {
      resolve = r;
      reject = j;
    });
    vad.reset();
    for (let i = 0; i < input.length; i += 1600) vad.push(input.subarray(i, i + 1600));
    vad.flush();
    const result = await done;
    assert.equal(consumedSamples, input.length);
    return result;
  }
  try {
    const first = await run();
    assert.ok(first.length);
    vad.reset();
    vad.push(new Float32Array(3200).fill(0.5));
    const second = await run();
    const signature = events =>
      events.map(({ samples, timing }) => ({
        timing,
        hash: require('node:crypto').createHash('sha256').update(Buffer.from(samples)).digest('hex')
      }));
    assert.deepEqual(signature(second), signature(first));
    assert.deepEqual(signature(await run()), signature(first));
  } finally {
    vad.close();
  }
});
test('speech detector settings: defaults, clamping, and the path from settings.json to the detector process', () => {
  const vad = require('../src/vad-settings.cjs');
  assert.deepEqual(vad.resolve(), { threshold: 0.3, preSpeechSeconds: 0.75, minSilenceSeconds: 0.5 });
  assert.deepEqual(
    vad.resolve({ threshold: 2, preSpeechSeconds: -1, minSilenceSeconds: 'x' }),
    { threshold: 0.95, preSpeechSeconds: 0, minSilenceSeconds: 0.5 },
    'out of range is clamped, invalid uses the default'
  );
  assert.deepEqual(vad.fromEnv(vad.toEnv({ threshold: 0.4 })), {
    threshold: 0.4,
    preSpeechSeconds: 0.75,
    minSilenceSeconds: 0.5
  });
  const fs = require('node:fs'),
    path = require('node:path'),
    dir = fs.mkdtempSync(path.resolve('test-output/vad-settings-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ vad: { threshold: 0.45, minSilenceSeconds: 0.8 } })
    );
    assert.deepEqual(require('../src/pc/profile.cjs').settings(dir).vad, {
      threshold: 0.45,
      preSpeechSeconds: 0.75,
      minSilenceSeconds: 0.8
    });
    const engine = require('../src/pc/engine-factory.cjs').makeEngine(path.resolve('.'), { profile: dir });
    try {
      assert.deepEqual(
        engine.vad,
        { threshold: 0.45, preSpeechSeconds: 0.75, minSilenceSeconds: 0.8 },
        'the engine passes the profile settings to its detector process'
      );
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('more audio before speech with a larger preSpeechSeconds, never overlapping the previous segment', () => {
  const path = require('node:path'),
    { readWave } = require('../src/wav.cjs'),
    speech = readWave('test/fixtures/speech-sample.wav').samples,
    { createSegmenter } = require('../src/silero-segmenter.cjs');
  const input = new Float32Array(16000 * 12);
  input.set(speech, 2 * 16000);
  input.set(speech, 6 * 16000);
  const run = settings => {
    const d = createSegmenter(path.resolve('assets/models'), settings),
      out = [];
    try {
      for (let i = 0; i < input.length; i += 1600)
        out.push(...d.push(input.subarray(i, i + 1600)).filter(e => e.type === 'segment'));
      out.push(...d.flush());
    } finally {
      d.close();
    }
    return out;
  };
  assert.equal(require('../src/vad-settings.cjs').interruptThreshold(), 0.5, 'voice mode stops a reply at 0.5');
  assert.equal(
    require('../src/vad-settings.cjs').interruptThreshold({ threshold: 0.8 }),
    0.8,
    "or the user's own higher threshold"
  );
  const short = run({ preSpeechSeconds: 0.25 }),
    long = run({ preSpeechSeconds: 1 });
  assert.equal(short.length, 2);
  assert.equal(long.length, 2);
  assert.ok(long[0].timing.start < short[0].timing.start - 0.5, '1 s keeps more onset than 0.25 s');
  assert.ok(long[1].timing.start >= long[0].timing.end, 'pre-speech audio never reaches into the previous segment');
});

test('playback gate (1B): blocks echo segments while gated, keeps strict barge-in activity live, clamps normal un-gate, and replays barge-in pre-roll with exact timestamps', () => {
  const path = require('node:path'),
    { readWave } = require('../src/wav.cjs'),
    speech = readWave('test/fixtures/speech-sample.wav').samples,
    { createSegmenter } = require('../src/silero-segmenter.cjs'),
    { ContextTurns } = require('../src/context-turns.cjs');
  // 1) Normal un-gate: speech during the closed gate emits gated strong activity for barge-in, zero segments,
  //    and zero ContextTurns turns. Speech right after un-gate starts at or after gateEnd (pre-speech clamped).
  const input1 = new Float32Array(16000 * 11);
  input1.set(speech, 1.5 * 16000); // reply echo during gate (1..5 s)
  input1.set(speech, 5.2 * 16000); // user speaks 0.2 s after gate opens at 5.0 s
  const d1 = createSegmenter(path.resolve('assets/models'), undefined, { interruptThreshold: 0.6 }),
    ctx1 = new ContextTurns({ settle: 1.2, previews: false }),
    turns1 = [],
    gatedActivities = [];
  try {
    for (let i = 0; i < input1.length; i += 1600) {
      if (i === 1 * 16000) ctx1.push(new Float32Array(), d1.setGate(true));
      if (i === 5 * 16000) ctx1.push(new Float32Array(), d1.setGate(false, { bargeIn: false }));
      const chunk = input1.subarray(i, i + 1600),
        ev = d1.push(chunk);
      for (const e of ev) if (e.type === 'activity' && e.gated && e.strong) gatedActivities.push(e);
      turns1.push(...ctx1.push(chunk, ev).filter(e => e.type === 'segment'));
    }
    turns1.push(...ctx1.push(new Float32Array(), d1.flush(), { flush: true }).filter(e => e.type === 'segment'));
  } finally {
    d1.close();
  }
  assert.ok(gatedActivities.length > 0, 'strict detector still reports gated strong activity while gated');
  assert.equal(turns1.length, 1, 'echo during gate produced zero turns; only post-gate speech captured');
  assert.ok(turns1[0].timing.start >= 5.0, 'pre-speech clamped at gate-open boundary: ' + turns1[0].timing.start);
  const s1 = new Float32Array(turns1[0].samples),
    b1 = Math.round(turns1[0].timing.start * 16000);
  assert.deepEqual(s1, input1.slice(b1, b1 + s1.length), 'post-gate slice matches exact timeline samples');

  // 2) Barge-in un-gate: 4 s of reply echo plays during gate, then user interrupts at 5.0 s; barge-in un-gates
  //    at 5.5 s with 0.7 s pre-roll -> user's full speech from ~4.8 s is captured with exact sample alignment,
  //    and the earlier 4 s of reply echo is never included.
  const input2 = new Float32Array(16000 * 11);
  input2.set(speech, 1.0 * 16000); // earlier reply echo (1..2.7 s)
  input2.set(speech, 5.0 * 16000); // user interrupts at 5.0 s
  const d2 = createSegmenter(path.resolve('assets/models'), undefined, { interruptThreshold: 0.6 }),
    ctx2 = new ContextTurns({ settle: 1.2, previews: false }),
    turns2 = [];
  try {
    for (let i = 0; i < input2.length; i += 1600) {
      if (i === 0.5 * 16000) ctx2.push(new Float32Array(), d2.setGate(true));
      if (i === 5.5 * 16000)
        turns2.push(
          ...ctx2
            .push(new Float32Array(), d2.setGate(false, { bargeIn: true, prerollSeconds: 0.7 }))
            .filter(e => e.type === 'segment')
        );
      const chunk = input2.subarray(i, i + 1600);
      turns2.push(...ctx2.push(chunk, d2.push(chunk)).filter(e => e.type === 'segment'));
    }
    turns2.push(...ctx2.push(new Float32Array(), d2.flush(), { flush: true }).filter(e => e.type === 'segment'));
  } finally {
    d2.close();
  }
  assert.equal(turns2.length, 1, 'barge-in captures the interrupting turn once');
  assert.ok(
    turns2[0].timing.start >= 4.75 && turns2[0].timing.start <= 5.05,
    'barge-in pre-roll starts right before user speech and drops earlier echo: ' + turns2[0].timing.start
  );
  const s2 = new Float32Array(turns2[0].samples),
    b2 = Math.round(turns2[0].timing.start * 16000);
  assert.deepEqual(s2, input2.slice(b2, b2 + s2.length), 'barge-in slice matches exact timeline samples');

  // 3) Pre-playback user speech ending just before the gate closes still settles cleanly with zero reply audio in it.
  const input3 = new Float32Array(16000 * 9);
  input3.set(speech, 0.5 * 16000); // user speaks ~0.5..2.2 s
  input3.set(speech, 3.0 * 16000); // reply starts at 2.6 s -> echo at 3.0 s
  const d3 = createSegmenter(path.resolve('assets/models'), undefined, { interruptThreshold: 0.6 }),
    ctx3 = new ContextTurns({ settle: 1.2, previews: false }),
    turns3 = [];
  try {
    for (let i = 0; i < input3.length; i += 1600) {
      if (i === 2.6 * 16000) ctx3.push(new Float32Array(), d3.setGate(true));
      if (i === 6.0 * 16000) ctx3.push(new Float32Array(), d3.setGate(false, { bargeIn: false }));
      const chunk = input3.subarray(i, i + 1600);
      turns3.push(...ctx3.push(chunk, d3.push(chunk)).filter(e => e.type === 'segment'));
    }
    turns3.push(...ctx3.push(new Float32Array(), d3.flush(), { flush: true }).filter(e => e.type === 'segment'));
  } finally {
    d3.close();
  }
  assert.equal(turns3.length, 1, 'pre-playback speech settles while reply echo is blocked');
  assert.ok(turns3[0].timing.end <= 2.6, 'pre-playback turn ends at or before gateStart: ' + turns3[0].timing.end);
});
