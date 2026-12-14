'use strict';
// Self-recognition (src/pc/self-echo.cjs): Confab's own reply coming back through the microphone, at any loudness and
// delay a room gives it, never counts as the user; a voice talking over it does.
const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { SelfEcho, VoiceMeter, pitchStrength, MAX_DELAY_MS, TAIL_MS } = require('../src/pc/self-echo.cjs'),
  { speech, cough, pcm16, rms, microphone } = require('./helpers/speech-sim.cjs');
const OUT = 24000;
// Plays a 10 s reply after 2 s of quiet room; returns the first time (s after the reply starts) the meter says
// "the user is speaking", or null, and what was learnt. The user is userLevel times as loud as the echo, and at least
// RMS userRms: someone talking to voice mode speaks up, also over a faint echo.
function run({ gain, delayMs, userLevel = null, userRms = 0.03, userAt = 5, seed = 1, sound = null }) {
  let now = 100000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho });
  const feed = (mic, from = 0) => {
    let first = null;
    for (let i = 0; i < mic.length; i += 320) {
      now += 20;
      meter.push(pcm16(mic.subarray(i, i + 320)), now);
      if (first === null && meter.voiced()) first = from + i / 16000;
    }
    return first;
  };
  feed(microphone({ output: new Float32Array(1), outRate: OUT, seconds: 2, delayMs, gain, seed: seed + 50 }));
  const reply = speech(10, OUT, { seed, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  for (let i = 0; i < reply.length; i += OUT) selfEcho.play(pcm16(reply.subarray(i, i + OUT)), OUT);
  let user = null;
  if (userLevel !== null) {
    user = sound ? sound(seed) : speech(4, 16000, { seed: seed + 99, pitch: 120, level: 1 });
    const echo = rms(microphone({ output: reply, outRate: OUT, seconds: 10, delayMs, gain, noise: 0 }).subarray(16000)),
      k = Math.max(userRms, echo * userLevel) / rms(user);
    for (let i = 0; i < user.length; i++) user[i] *= k;
  }
  return {
    first: feed(microphone({ output: reply, outRate: OUT, seconds: 10, delayMs, gain, user, userAt, seed: seed + 3 })),
    learnt: selfEcho.status()
  };
}

test('its own reply never counts as the user, at any echo loudness or delay, for 20 different replies', () => {
  // 20 reply sounds, among them 7 (learnt its loudness too low before) and 70 (a steady rhythm that fits one beat late).
  const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 70, 138];
  for (const gain of [0.1, 0.5, 1.5])
    for (const delayMs of [30, 150, 300])
      for (const seed of seeds) {
        const r = run({ gain, delayMs, seed });
        assert.equal(r.first, null, `echo gain ${gain}, delay ${delayMs} ms, seed ${seed}: not the user`);
        assert.equal(r.learnt.learnt, true);
        assert.ok(Math.abs(r.learnt.delayMs - delayMs) <= 80, `delay ${delayMs} ms learnt as ${r.learnt.delayMs} ms`);
      }
});

test('a voice talking over the reply is the user: usually within about 0.6 s; at most 3.2 s at 1.5 times the echo loudness, 1.7 s at twice, 1.4 s at 3 times', () => {
  // Many seeds and start times, so the slow cases (the user starting while the reply is loud) are included.
  for (const [level, limit] of [
    [1.5, 3.2],
    [2, 1.7],
    [3, 1.4]
  ]) {
    const latencies = [];
    // 108 runs per level: echo gains, delays, seeds and start times the slow cases come from.
    for (const gain of [0.05, 0.3, 1])
      for (const delayMs of [40, 200, 400])
        for (const seed of [1, 2, 3, 4])
          for (const userAt of [2.3, 4.1, 6.7]) {
            const r = run({ gain, delayMs, userLevel: level, userAt, seed });
            const label = `x${level} gain ${gain} delay ${delayMs} seed ${seed} at ${userAt}`;
            assert.ok(r.first !== null && r.first >= userAt, label + ': interrupted after the user started');
            latencies.push(r.first - userAt);
            assert.ok(
              r.first - userAt <= limit,
              label + ': within ' + limit + ' s, took ' + (r.first - userAt).toFixed(2)
            );
          }
    const sorted = latencies.sort((a, b) => a - b);
    assert.ok(
      sorted[Math.floor(sorted.length / 2)] <= 0.7,
      `x${level}: median ${sorted[Math.floor(sorted.length / 2)].toFixed(2)} s`
    );
  }
});

test('a quiet voice or sound does not stop the reply, even when it is well above a faint echo', () => {
  for (const delayMs of [40, 200, 400])
    for (const seed of [1, 2, 3, 4]) {
      const r = run({ gain: 0.05, delayMs, userLevel: 3, userRms: 0, userAt: 4.1, seed });
      assert.equal(r.first, null, `RMS below 0.01, delay ${delayMs} ms, seed ${seed}: not an interruption`);
    }
});

test('VoiceMeter.voicedLoose hears a loud pitched voice even where the echo check cannot tell it from playback', () => {
  let now = 1000;
  const unknownEcho = {
      clock: () => now,
      calibrations: 0,
      calibration: null,
      hear: () => ({ echo: true, user: false }),
      sounding: () => true,
      predicted: () => null,
      audible: () => true,
      sure: () => false
    },
    meter = new VoiceMeter({ selfEcho: unknownEcho }),
    voice = speech(1.5, 16000, { seed: 1, pitch: 130 }),
    k = 0.08 / rms(voice);
  for (let i = 0; i + 320 <= voice.length; i += 320)
    meter.push(pcm16(voice.subarray(i, i + 320).map(v => v * k)), (now += 20));
  assert.equal(meter.voiced(), false, 'the echo-aware check hears no user while the echo is unknown');
  assert.equal(meter.voicedLoose(), true, 'the loose check hears the loud voice');
  const quiet = new VoiceMeter({ selfEcho: unknownEcho });
  for (let i = 0; i < 75; i++) quiet.push(pcm16(new Float32Array(320).fill(0.001)), (now += 20));
  assert.equal(quiet.voicedLoose(), false, 'near silence is not a voice');
});

test('a turn counts only when the user spoke up: short words do, quiet speech, a cough and the echo of a reply do not', () => {
  const heard = (sound, { level, noise = 0.002, lead = 2 }) => {
    let now = 1000;
    const meter = new VoiceMeter({ selfEcho: new SelfEcho({ clock: () => now }) }),
      k = level / rms(sound),
      mic = microphone({
        output: new Float32Array(1),
        outRate: OUT,
        seconds: lead + sound.length / 16000 + 1.2,
        delayMs: 0,
        gain: 0,
        noise,
        user: sound.map(v => v * k),
        userAt: lead
      });
    for (let i = 0; i + 320 <= mic.length; i += 320) meter.push(pcm16(mic.subarray(i, i + 320)), (now += 20));
    return meter.spokeBetween(Math.max(0, lead - 0.75), lead + sound.length / 16000);
  };
  for (const seed of [1, 2, 3, 4, 5]) {
    const word = speech(0.35, 16000, { seed, pitch: 130 }),
      sentence = speech(3, 16000, { seed, pitch: 130 });
    assert.equal(heard(word, { level: 0.04 }), true, 'a short word, seed ' + seed);
    assert.equal(heard(sentence, { level: 0.04 }), true, 'a sentence, seed ' + seed);
    assert.equal(heard(sentence, { level: 0.04, lead: 0 }), true, 'spoken as soon as voice mode starts, seed ' + seed);
    assert.equal(heard(sentence, { level: 0.06, noise: 0.03 }), true, 'in a noisy room, seed ' + seed);
    assert.equal(heard(sentence, { level: 0.01 }), true, 'a soft voice, seed ' + seed);
    assert.equal(heard(sentence, { level: 0.003 }), false, 'a faint voice, seed ' + seed);
    assert.equal(heard(cough(0.5, 1, { seed }), { level: 0.1 }), false, 'a loud cough, seed ' + seed);
  }
  // The second reply's echo, from its very start: the first reply taught how loud it comes back.
  let now = 1000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho }),
    play = seed => {
      const reply = speech(6, OUT, { seed, pitch: 190, level: 0.3 }),
        mic = microphone({ output: reply, outRate: OUT, seconds: 8, delayMs: 180, gain: 0.5, seed });
      selfEcho.startReply();
      selfEcho.play(pcm16(reply), OUT);
      for (let i = 0; i < mic.length; i += 320) meter.push(pcm16(mic.subarray(i, i + 320)), (now += 20));
    };
  play(1);
  assert.equal(selfEcho.sure(), true);
  play(2);
  assert.equal(meter.spokeBetween(8, 14.5), false, 'echo is not a turn');
  assert.equal(meter.onlyEcho(9, 13), true);
  assert.equal(meter.talkedFrom(8, 14.5), null);
  assert.equal(meter.spokeBetween(15, 99), true, 'audio never heard is not judged');
});

test('where the user started is never put later than they did: a voice that began before the echo was known has no known start', () => {
  // As measured on earphones: the echo became known (sure) halfway through the user's sentence. Frames before it could
  // not count as the user, and their start was put 2 s late, cutting their first words.
  for (const seed of [1, 2, 3, 4]) {
    for (const [userAt, sureAt] of [
      [0.3, 2],
      [0.3, 0],
      [3, 1]
    ]) {
      let now = 1000;
      const selfEcho = new SelfEcho({ clock: () => now }),
        meter = new VoiceMeter({ selfEcho }),
        user = speech(2.5, 16000, { seed: seed + 9, pitch: 120 }),
        k = 0.08 / rms(user),
        mic = microphone({
          output: new Float32Array(1),
          outRate: OUT,
          seconds: 6,
          delayMs: 0,
          gain: 0,
          seed,
          userAt,
          user: user.map(v => v * k)
        });
      selfEcho.audible = () => true;
      selfEcho.sure = () => now >= 1000 + sureAt * 1000;
      for (let i = 0; i + 320 <= mic.length; i += 320) meter.push(pcm16(mic.subarray(i, i + 320)), (now += 20));
      const talked = meter.talkedFrom(0, 6),
        what = `user at ${userAt} s, sure from ${sureAt} s, seed ${seed}: ${talked}`;
      if (sureAt > userAt) assert.equal(talked, null, what);
      else assert.ok(talked !== null && Math.abs(talked - userAt) <= 0.3, what);
    }
  }
});

test('playback stopped: output that never played is not expected back; after the echo dies away the room is quiet again', () => {
  let now = 0;
  const selfEcho = new SelfEcho({ clock: () => now });
  selfEcho.play(pcm16(new Float32Array(OUT * 5).fill(0.2)), OUT);
  assert.ok(selfEcho.sounding(1000));
  now = 1000;
  selfEcho.stop();
  assert.ok(selfEcho.end <= 1000, 'queued output is dropped');
  assert.equal(
    selfEcho.sounding(1000 + MAX_DELAY_MS + TAIL_MS + 1),
    false,
    'no echo expected after the delay and tail'
  );
});

test('before anything is learnt, sound during playback is not taken for the user', () => {
  let now = 0;
  const selfEcho = new SelfEcho({ clock: () => now });
  selfEcho.play(pcm16(new Float32Array(OUT).fill(0.2)), OUT);
  assert.deepEqual(selfEcho.hear(100, 0.5, 0.005), { echo: true, user: false });
  assert.deepEqual(
    selfEcho.hear(5000, 0.5, 0.005),
    { echo: false, user: true },
    'once Confab is silent, loud sound is the user again'
  );
});

test('a cough (0.3-0.9 s, 1-2 bursts) does not stop the reply at 3 or 10 times the echo loudness; speech has a pitch, a cough does not', () => {
  for (const [seconds, bursts] of [
    [0.3, 1],
    [0.6, 1],
    [0.9, 2]
  ])
    for (const level of [3, 10])
      for (const gain of [0.1, 1])
        for (const seed of [1, 2]) {
          const r = run({
            gain,
            delayMs: 150,
            userLevel: level,
            userAt: 4,
            seed,
            sound: s => cough(seconds, 1, { seed: s + 7, bursts })
          });
          assert.equal(
            r.first,
            null,
            `cough ${seconds} s x${bursts} at ${level} times the echo, gain ${gain}, seed ${seed}: not an interruption`
          );
        }
  const vowel = speech(0.3, 16000, { seed: 3, pitch: 150, level: 0.3 }).subarray(800, 1440),
    noise = cough(0.3, 1, { seed: 4 }).subarray(800, 1440);
  assert.ok(pitchStrength(vowel) > 0.6, 'speech: ' + pitchStrength(vowel).toFixed(2));
  assert.ok(pitchStrength(noise) < 0.3, 'cough: ' + pitchStrength(noise).toFixed(2));
});

test('a cough that starts with a voiced grunt does not stop the reply: speech-like grunts up to 0.2 s, steady "uhh" grunts up to 0.17 s and the measured 0.2 s cases; a steady 0.5 s voice, or 0.6 s of speech, does', () => {
  // The grunt: a pitched sound like the start of "uh" (speech-like, or a steady vowel), then the noise of the cough.
  const vowel = (seconds, pitch) => {
    const n = Math.round(seconds * 16000),
      out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let h = 1; h <= 6; h++) v += Math.sin((2 * Math.PI * h * pitch * i) / 16000) / h;
      out[i] = 0.4 * v * Math.min(1, i / 160, (n - i) / 160);
    }
    return out;
  };
  const join = (a, b) => {
    const out = new Float32Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };
  for (const [kind, grunts] of [
    ['speech', [0.05, 0.1, 0.15, 0.2]],
    ['steady', [0.05, 0.1, 0.17]]
  ])
    for (const grunt of grunts)
      for (const level of [3, 10])
        for (const gain of [0.1, 1])
          for (const seed of [1, 5]) {
            const sound = s =>
              join(
                kind === 'speech'
                  ? speech(0.4, 16000, { seed: s + 40, pitch: 140, level: 0.6 }).subarray(0, Math.round(grunt * 16000))
                  : vowel(grunt, 140),
                cough(0.5, 1, { seed: s })
              );
            const r = run({ gain, delayMs: 60, userLevel: level, userAt: 4, seed, sound: s => sound(s + 7) });
            assert.equal(
              r.first,
              null,
              `${kind} ${grunt} s grunt then a cough at ${level} times the echo, gain ${gain}, seed ${seed}: not an interruption`
            );
          }
  // A steady 0.2 s "uhh" then a cough: before each frame had to be pitched on its own, the cough's first frames borrowed
  // the grunt's pitch and these interrupted.
  for (const delayMs of [60, 300])
    for (const pitch of [140, 200])
      for (const [seconds, bursts] of [
        [0.4, 1],
        [0.8, 2]
      ]) {
        const r = run({
          gain: 2,
          delayMs,
          userLevel: 2,
          userAt: 3.3,
          seed: 5,
          sound: s => join(vowel(0.2, pitch), cough(seconds, 1, { seed: s, bursts }))
        });
        assert.equal(
          r.first,
          null,
          `steady 0.2 s grunt at ${pitch} Hz then a ${seconds} s cough, delay ${delayMs} ms: not an interruption`
        );
      }
  // A sustained voiced sound is speech as far as anyone can tell: it interrupts.
  for (const gain of [0.1, 1])
    for (const seed of [1, 5]) {
      const steady = run({ gain, delayMs: 60, userLevel: 3, userAt: 4, seed, sound: () => vowel(0.5, 140) });
      assert.ok(
        steady.first !== null && steady.first >= 4,
        `a steady 0.5 s voice interrupts (gain ${gain}, seed ${seed})`
      );
      const spoken = run({
        gain,
        delayMs: 150,
        userLevel: 3,
        userAt: 4,
        seed,
        sound: s => speech(0.6, 16000, { seed: s + 40, pitch: 140, level: 0.6 })
      });
      assert.ok(spoken.first !== null && spoken.first >= 4, `0.6 s of speech interrupts (gain ${gain}, seed ${seed})`);
    }
});

test('long echo delays (600-850 ms, beyond the former 480 ms limit) are learnt and never self-interrupt', () => {
  for (const delayMs of [520, 650, 850])
    for (const seed of [1, 4, 7]) {
      const r = run({ gain: 0.6, delayMs, seed });
      assert.equal(r.first, null, `delay ${delayMs} ms, seed ${seed}: not the user`);
      assert.equal(r.learnt.learnt, true);
      assert.ok(Math.abs(r.learnt.delayMs - delayMs) <= 80, `delay ${delayMs} ms learnt as ${r.learnt.delayMs} ms`);
    }
});

test('shiftReply realigns output and calibration when WASAPI starts rendering late', () => {
  let now = 100000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho });
  const feed = mic => {
    let first = null;
    for (let i = 0; i < mic.length; i += 320) {
      now += 20;
      meter.push(pcm16(mic.subarray(i, i + 320)), now);
      if (first === null && meter.voiced()) first = i / 16000;
    }
    return first;
  };
  feed(microphone({ output: new Float32Array(1), outRate: OUT, seconds: 2, delayMs: 120, gain: 0.5, seed: 51 }));
  const reply = speech(8, OUT, { seed: 4, pitch: 190, level: 0.3 });
  // Main thread stamps reply at t=0, but speaker hardware actually starts 320 ms later (e.g. behind a tick cue).
  selfEcho.startReply();
  selfEcho.play(pcm16(reply), OUT);
  selfEcho.shiftReply(320);
  // Real echo arrives at 320 + 180 = 500 ms from main-thread stamp (180 ms after actual speaker start).
  const first = feed(microphone({ output: reply, outRate: OUT, seconds: 8, delayMs: 500, gain: 0.6, seed: 9 }));
  assert.equal(first, null, 'shifted echo never self-interrupts');
  assert.equal(selfEcho.sure(), true);
  assert.ok(Math.abs(selfEcho.delayMs - 180) <= 80, 'learnt true acoustic delay: ' + selfEcho.delayMs);
});

test('re-calibration ignores brief user-speech gain spikes (>3x), learns real 3x volume changes, and extends shifted delays in-reply', () => {
  const playReply = (selfEcho, meter, clock, { delayMs, gain, seed, user = null, userAt = 0, seconds = 6 }) => {
    const reply = speech(seconds, OUT, { seed, pitch: 190, level: 0.3 });
    selfEcho.startReply();
    selfEcho.play(pcm16(reply), OUT);
    let interrupted = false;
    const mic = microphone({ output: reply, outRate: OUT, seconds, delayMs, gain, user, userAt, seed: seed + 10 });
    for (let i = 0; i < mic.length; i += 320) {
      clock.tick(20);
      meter.push(pcm16(mic.subarray(i, i + 320)), clock.now);
      if (meter.voiced()) interrupted = true;
    }
    // Brief quiet pause between replies so previous echo finishes ringing.
    for (let i = 0; i < 75; i++) {
      clock.tick(20);
      meter.push(Buffer.alloc(640), clock.now);
    }
    return interrupted;
  };
  // Device change: delay jumps from 120 ms to 650 ms between reply 1 and reply 2.
  const clock = {
    now: 100000,
    tick(ms) {
      this.now += ms;
    }
  };
  const selfEcho = new SelfEcho({ clock: () => clock.now }),
    meter = new VoiceMeter({ selfEcho });
  // Quiet room first
  for (let i = 0; i < 100; i++) {
    clock.tick(20);
    meter.push(Buffer.alloc(640), clock.now);
  }
  assert.equal(playReply(selfEcho, meter, clock, { delayMs: 120, gain: 0.5, seed: 2 }), false);
  assert.equal(selfEcho.sure(), true);
  // Second reply with shifted delay (120 -> 650 ms): short window extends to full 1.6 s on this same reply,
  // re-learns 650 ms without self-interrupting, and stays ready for barge-in.
  assert.equal(playReply(selfEcho, meter, clock, { delayMs: 650, gain: 0.5, seed: 3 }), false);
  assert.equal(selfEcho.sure(), true, 'shifted reply extended and re-learnt on the same reply');
  assert.ok(Math.abs(selfEcho.delayMs - 650) <= 80, 're-learnt shifted delay on reply 2: ' + selfEcho.delayMs);
  // Third reply keeps tracking 650 ms cleanly with the shortened window.
  assert.equal(playReply(selfEcho, meter, clock, { delayMs: 650, gain: 0.5, seed: 4 }), false);
  assert.equal(selfEcho.sure(), true);
  assert.ok(Math.abs(selfEcho.delayMs - 650) <= 80, 're-learnt shifted delay: ' + selfEcho.delayMs);
  // Brief loud user spike (>3x known gain) covering < half of re-calibration frames does not inflate learnt gain.
  const prevGain = selfEcho.gain;
  const briefSpike = speech(0.25, 16000, { seed: 77, pitch: 125, level: 0.9 });
  playReply(selfEcho, meter, clock, { delayMs: 650, gain: 0.5, seed: 6, user: briefSpike, userAt: 0.7 });
  assert.ok(
    selfEcho.gain <= prevGain * 1.5,
    'brief >3x spike excluded from gain: ' + selfEcho.gain + ' vs ' + prevGain
  );
  // Turning volume up 3x between replies is learnt without self-interruption.
  assert.equal(playReply(selfEcho, meter, clock, { delayMs: 650, gain: 1.5, seed: 5 }), false);
  assert.equal(selfEcho.sure(), true);
  assert.ok(selfEcho.gain >= 0.8, 'adapted to 3x higher volume: ' + selfEcho.gain);
});

test('long user speech does not pollute room background floor, and clearTail restores soft-voice pickup immediately', () => {
  let now = 10000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho });
  const push = samples => {
    for (let i = 0; i + 320 <= samples.length; i += 320) {
      now += 20;
      meter.push(pcm16(samples.subarray(i, i + 320)), now);
    }
  };
  // 2 s of quiet room (~0.002 noise), then 6 s of loud continuous user speech (~0.08 RMS).
  const quiet = microphone({
    output: new Float32Array(1),
    outRate: OUT,
    seconds: 2,
    delayMs: 0,
    gain: 0,
    noise: 0.002
  });
  push(quiet);
  const floorBefore = meter.background();
  const talk = speech(6, 16000, { seed: 21, pitch: 130, level: 1 });
  const k = 0.08 / rms(talk);
  push(
    microphone({
      output: new Float32Array(1),
      outRate: OUT,
      seconds: 6,
      delayMs: 0,
      gain: 0,
      noise: 0.002,
      user: talk.map(v => v * k),
      userAt: 0
    })
  );
  assert.ok(
    meter.background() < floorBefore * 2,
    'background floor stays near room noise after 6 s of speech: ' + meter.background() + ' vs ' + floorBefore
  );
  // After clearTail(), a soft reply right after playback counts as speech instead of being blocked by phantom echo.
  const rep = speech(2, OUT, { seed: 3, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(rep), OUT);
  selfEcho.clearTail();
  assert.equal(selfEcho.sounding(now + 20), false);
  const softStart = meter.seconds();
  const soft = speech(0.5, 16000, { seed: 22, pitch: 130, level: 1 });
  const ks = 0.01 / rms(soft);
  push(
    microphone({
      output: new Float32Array(1),
      outRate: OUT,
      seconds: 0.8,
      delayMs: 0,
      gain: 0,
      noise: 0.002,
      user: soft.map(v => v * ks),
      userAt: 0.05
    })
  );
  assert.equal(
    meter.spokeBetween(softStart, meter.seconds()),
    true,
    'soft answer picked up immediately after clearTail'
  );
});

test('stop({ bargeIn }) during open calibration discards calibration and headphone switch drops gain', () => {
  let now = 100000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho });
  const push = samples => {
    let first = null;
    for (let i = 0; i + 320 <= samples.length; i += 320) {
      now += 20;
      meter.push(pcm16(samples.subarray(i, i + 320)), now);
      if (first === null && meter.voiced()) first = i / 16000;
    }
    return first;
  };
  const quiet = s => push(microphone({ output: new Float32Array(1), outRate: OUT, seconds: s, delayMs: 0, gain: 0 }));
  quiet(2);
  // Reply 1: learn echo cleanly (delay 180 ms, gain 0.5).
  const r1 = speech(5, OUT, { seed: 1, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(r1), OUT);
  assert.equal(push(microphone({ output: r1, outRate: OUT, seconds: 5, delayMs: 180, gain: 0.5, seed: 11 })), null);
  assert.equal(selfEcho.sure(), true);
  const learntGain = selfEcho.gain;
  quiet(1.5);
  // Reply 2: barge-in stop({ bargeIn: true }) during open calibration discards calibration instead of inflating gain.
  const r2 = speech(5, OUT, { seed: 3, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(r2), OUT);
  const loudWord = speech(0.5, 16000, { seed: 33, pitch: 120, level: 1 });
  const kl = 0.25 / rms(loudWord);
  const mic2 = microphone({
    output: r2,
    outRate: OUT,
    seconds: 0.7,
    delayMs: 180,
    gain: 0.5,
    user: loudWord.map(v => v * kl),
    userAt: 0.15,
    seed: 13
  });
  push(mic2);
  assert.ok(selfEcho.calibration !== null, 'calibration still open mid-opening');
  selfEcho.stop({ bargeIn: true });
  assert.equal(selfEcho.calibration, null);
  assert.equal(selfEcho.gain, learntGain, 'barge-in stop did not calibrate on user speech');
  quiet(1.5);
  // Reply 3: user switches from speakers to headphones (gain 0) -> gain drops near zero so soft barge-in works.
  const r3 = speech(5, OUT, { seed: 4, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(r3), OUT);
  assert.equal(push(microphone({ output: r3, outRate: OUT, seconds: 5, delayMs: 180, gain: 0, seed: 14 })), null);
  assert.ok(selfEcho.gain < 0.1, 'headphone switch dropped gain near zero: ' + selfEcho.gain);
  assert.equal(selfEcho.sure(), false);
});

test('hasSpeakerEcho distinguishes speakers from earphones in quiet and noisy rooms, and updates on device switch', () => {
  const simulate = (gain, noise, seed = 3) => {
    let now = 200000;
    const selfEcho = new SelfEcho({ clock: () => now }),
      meter = new VoiceMeter({ selfEcho });
    const push = samples => {
      for (let i = 0; i + 320 <= samples.length; i += 320) meter.push(pcm16(samples.subarray(i, i + 320)), (now += 20));
    };
    push(microphone({ output: new Float32Array(1), outRate: OUT, seconds: 2, delayMs: 0, gain: 0, noise, seed }));
    const reply = speech(5, OUT, { seed, pitch: 190, level: 0.3 });
    selfEcho.startReply();
    selfEcho.play(pcm16(reply), OUT);
    push(microphone({ output: reply, outRate: OUT, seconds: 5, delayMs: 140, gain, noise, seed: seed + 20 }));
    return { selfEcho, meter, push, now: () => now };
  };
  assert.equal(simulate(0.5, 0.002).selfEcho.hasSpeakerEcho(), true, 'normal speakers detected');
  assert.equal(simulate(0.1, 0.006).selfEcho.hasSpeakerEcho(), true, 'moderate speakers in noisy room detected');
  for (const noise of [0.002, 0.015, 0.03]) {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { selfEcho } = simulate(0, noise, seed);
      assert.equal(
        selfEcho.hasSpeakerEcho(),
        false,
        `earphones (gain 0) in noise ${noise}, seed ${seed}: not speaker echo (${JSON.stringify(selfEcho.status())})`
      );
    }
  }
  // Switching from speakers to earphones mid-session clears speakerEcho on the next reply.
  let now = 300000;
  const selfEcho = new SelfEcho({ clock: () => now }),
    meter = new VoiceMeter({ selfEcho });
  const push = samples => {
    for (let i = 0; i + 320 <= samples.length; i += 320) meter.push(pcm16(samples.subarray(i, i + 320)), (now += 20));
  };
  push(microphone({ output: new Float32Array(1), outRate: OUT, seconds: 2, delayMs: 0, gain: 0, noise: 0.003 }));
  const r1 = speech(5, OUT, { seed: 6, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(r1), OUT);
  push(microphone({ output: r1, outRate: OUT, seconds: 5, delayMs: 160, gain: 0.5, noise: 0.003, seed: 16 }));
  assert.equal(selfEcho.hasSpeakerEcho(), true, 'speakers detected on reply 1');
  push(microphone({ output: new Float32Array(1), outRate: OUT, seconds: 2, delayMs: 0, gain: 0, noise: 0.003 }));
  const r2 = speech(5, OUT, { seed: 7, pitch: 190, level: 0.3 });
  selfEcho.startReply();
  selfEcho.play(pcm16(r2), OUT);
  push(microphone({ output: r2, outRate: OUT, seconds: 5, delayMs: 160, gain: 0, noise: 0.003, seed: 17 }));
  assert.equal(selfEcho.hasSpeakerEcho(), false, 'switching to earphones clears speakerEcho');
});
