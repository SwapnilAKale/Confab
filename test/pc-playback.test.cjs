'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('events');
const { PcController, joinWavs } = require('../src/pc/controller.cjs');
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
async function fixture(t, { synthMs = 0 } = {}) {
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    request: async () => {},
    insert: async () => ({ status: 'inserted' }),
    close() {},
    api: { setClipboard() {} }
  });
  const state = { units: [], streams: [], playWav: [], options: [] };
  const audio = new EventEmitter();
  Object.assign(audio, {
    probe: async () => {},
    cue: async () => {},
    loadingCue: async () => {},
    start() {},
    stop() {},
    stopPlayback() {
      state.stopped = (state.stopped || 0) + 1;
    },
    playWav: async w => {
      state.playWav.push(w);
    },
    close: async () => {},
    stream(rate) {
      const s = { rate, writes: [], ended: false };
      state.streams.push(s);
      return {
        write: pcm => s.writes.push(pcm.length),
        end: async () => {
          s.ended = true;
        }
      };
    }
  });
  const engine = {
    warmup: async () => {},
    start: async () => {},
    audio() {},
    end() {},
    cancel() {},
    close() {},
    synthesize: async (text, options) => {
      state.units.push(text);
      state.options.push(options);
      if (synthMs) await new Promise(r => setTimeout(r, synthMs));
      options.onChunk(wav(48000));
      options.onChunk(wav(1200));
      return [];
    }
  };
  const c = new PcController({
    engine,
    audio,
    input,
    notify: { failure() {}, close: async () => {} },
    saveDraft() {},
    clearDraft() {}
  });
  await c.ready();
  t.after(() => c.close());
  return { c, state };
}
test('a reply is synthesized per sentence and played through one device stream, never per slice', async t => {
  const { c, state } = await fixture(t);
  assert.equal(c.reply('First sentence here. Second one follows! Third?'), true);
  await c.speech;
  assert.deepEqual(state.units, ['First sentence here. Second one follows! Third?']);
  assert.equal(state.options[0].partLimit, 160);
  assert.equal(state.streams.length, 1);
  assert.equal(state.playWav.length, 0);
  assert.deepEqual(state.streams[0].writes, [(48000 + 1200) * 2]);
  assert.equal(state.streams[0].ended, true);
  assert.equal(c.status().lastSpeech.state, 'completed');
});
test('long replies are split into sentence units of at most 160 characters', async t => {
  const { c, state } = await fixture(t);
  const s = 'This sentence is about sixty characters long, give or take a few. ';
  c.reply(s.repeat(5).trim());
  await c.speech;
  assert.ok(state.units.length >= 2);
  assert.ok(state.units.every(u => u.length <= 160));
  assert.equal(state.streams.length, 1);
  assert.equal(state.streams[0].writes.length, state.units.length);
});
test('playback starts as soon as the first unit is ready, with a preparing badge and soft cue before it', async t => {
  const { c, state } = await fixture(t, { synthMs: 30 });
  const badges = [];
  c.notify.badge = b => badges.push(b.name);
  c.audio.tick = async () => {
    state.ticked = true;
  };
  const audio = c.audio;
  let startedAfter = null;
  const stream = audio.stream.bind(audio);
  audio.stream = rate => {
    startedAfter = state.units.length;
    return stream(rate);
  };
  c.reply('One two three four five six seven. '.repeat(12).trim());
  assert.equal(state.ticked, true);
  assert.equal(badges.at(-1), 'preparing');
  await c.speech;
  assert.equal(startedAfter, 1, 'started after the first unit');
  assert.equal(state.streams.length, 1);
  assert.ok(badges.includes('speaking'));
  assert.equal(badges.at(-1), 'idle');
});
test('cancelling during synthesis plays nothing further', async t => {
  const { c, state } = await fixture(t, { synthMs: 20 });
  c.reply('Alpha sentence one is here. '.repeat(12).trim());
  await new Promise(r => setTimeout(r, 25));
  c.cancelSpeech();
  await c.speech;
  const units = state.units.length;
  assert.ok(units < 6);
  assert.notEqual(c.status().lastSpeech.state, 'completed');
});
test('joinWavs concatenates matching PCM16 and passes other buffers through', () => {
  const [one] = joinWavs([wav(10), wav(20)]);
  assert.equal(one.length, 44 + 60);
  assert.equal(one.readUInt32LE(40), 60);
  assert.equal(one.readUInt32LE(4), 36 + 60);
  const odd = [Buffer.from('x'), Buffer.from('y')];
  assert.deepEqual(joinWavs(odd), odd);
  assert.equal(joinWavs([wav(10), wav(10, 16000)]).length, 2);
});
test('pause prediction: start now unless a later unit would leave a pause over 1 second', () => {
  const { pauseExpected } = require('../src/pc/controller.cjs');
  // 46 chars took 2.4 s and gave 3.8 s of audio (about 47 ms synthesis and 83 ms audio per character).
  assert.equal(
    pauseExpected(['all 357 tests pass.'], 2400, 1, 46, 3.8, 3.8),
    false,
    'a short next unit is ready in time'
  );
  assert.equal(
    pauseExpected(['all 357 tests pass.', 'x'.repeat(164)], 2400, 1, 46, 3.8, 3.8),
    true,
    'a 164-character sentence after them would pause about 3 s'
  );
  assert.equal(pauseExpected(['x'.repeat(164)], 6000, 2, 65, 5.4, 5.4), true);
  assert.equal(pauseExpected(['x'.repeat(164)], 9000, 3, 180, 15, 15), false, 'enough audio buffered: start');
  assert.equal(pauseExpected([], 500, 1, 5, 0.4, 0.4), false, 'nothing left: start');
});
