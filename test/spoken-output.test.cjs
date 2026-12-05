const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { spokenProjection } = require('../src/spoken-text.cjs'),
  { Playback, speechChunks } = require('../src/playback.cjs');
test('spoken formatting removes Markdown across chunk boundaries without changing the original reply', () => {
  const text = '# Heading\n\n**An emphasized ' + 'phrase '.repeat(40) + 'ending.**\n- A bullet\n___\n';
  const p = spokenProjection(text);
  assert.equal(p.length, text.length);
  assert.ok(!/[#*_]/.test(p));
  const sent = [];
  const play = new Playback({ synthesize: j => sent.push(j), emit: () => {} });
  play.enqueue({ id: 'reply', text });
  assert.equal(sent[0].text, speechChunks(text)[0]);
  assert.ok(!sent[0].spokenText.includes('#'));
});
test('inline and fenced code retains operators, identifiers and meaning', () => {
  const text =
    '**Code**: ' +
    String.fromCharCode(96) +
    'x ** 2 + snake_case * y' +
    String.fromCharCode(96) +
    '\n' +
    String.fromCharCode(96).repeat(3) +
    'python\nx = 2 ** 3\n' +
    String.fromCharCode(96).repeat(3);
  const p = spokenProjection(text);
  assert.ok(p.includes('x ** 2 + snake_case * y'));
  assert.ok(p.includes('x = 2 ** 3'));
  assert.ok(!p.includes(String.fromCharCode(96)));
  assert.ok(!p.includes('python'));
  assert.ok(p.includes('Code'));
});
test('a delayed speech chunk benefits from bounded prefetch, without delaying the first audio', () => {
  function simulate(bufferLimit) {
    let now = 0,
      tail = 0,
      serial = 0;
    const jobs = [],
      gaps = [];
    let first;
    const schedule = (fn, at) => jobs.push({ fn, at, id: ++serial });
    let play;
    play = new Playback({
      bufferLimit,
      synthesize: j =>
        schedule(
          () =>
            play.audio({
              ...j,
              sampleRate: 1,
              samples: Buffer.alloc((j.index === 0 ? 2 : 8) * 4),
              synthesisMs: j.index === 5 ? 15000 : 2000
            }),
          now + (j.index === 5 ? 15000 : 2000)
        ),
      emit: e => {
        if (e.type !== 'audio') return;
        first ??= now;
        if (tail && now > tail) gaps.push(now - tail);
        tail = Math.max(now, tail) + (e.index === 0 ? 2000 : 8000);
        schedule(() => play.progress({ type: 'played', replyId: e.replyId, index: e.index, epoch: e.epoch }), tail);
      }
    });
    play.enqueue({
      id: 'a',
      text: Array.from(
        { length: 30 },
        (_, i) => 'A sentence with enough words for several complete speech chunks, number ' + i + '. '
      ).join('')
    });
    while (jobs.length) {
      jobs.sort((a, b) => a.at - b.at || a.id - b.id);
      const job = jobs.shift();
      now = job.at;
      job.fn();
      assert.ok(play.buffered.size <= bufferLimit);
    }
    return { first, gap: gaps.reduce((a, b) => a + b, 0) };
  }
  const old = simulate(2),
    current = simulate(5);
  assert.equal(current.first, old.first);
  assert.ok(current.gap < old.gap, JSON.stringify({ old, current }));
});
test('stopping prefetched playback drops all queued chunks and ignores late synthesis', () => {
  const sent = [],
    heard = [];
  const p = new Playback({ synthesize: j => sent.push(j), emit: e => heard.push(e) });
  p.enqueue({ id: 'a', text: 'The original reply. '.repeat(100) });
  const first = sent[0];
  p.stop();
  p.audio({ ...first, samples: Buffer.alloc(16), sampleRate: 24000 });
  assert.equal(p.buffered.size, 0);
  assert.equal(p.queue.length, 0);
  assert.equal(heard.filter(e => e.type === 'audio').length, 0);
});
