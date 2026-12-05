const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { contextualResult } = require('../src/overlap-text.cjs');
function result(words) {
  return {
    text: words.map(w => w[0]).join(' '),
    tokens: words.map(w => ' ' + w[0]),
    timestamps: words.map(w => w[1]),
    durations: words.map(w => w[2] ?? 0.2)
  };
}
test('a chunk reserves its uncertain ending instead of committing a cutoff guess', () => {
  const r = contextualResult(
    result([
      ['I', 20],
      ['am', 20.3],
      ['going', 21],
      ['to', 21.5],
      ['switch.', 23.5]
    ]),
    { audioSeconds: 24, holdSeconds: 1 }
  );
  assert.equal(r.text, 'I am going to');
  assert.equal(r.pendingText, 'switch.');
  assert.equal(r.commitSeconds, 23.5);
});
test('the successor corrects the reserved ending with context while stable words stay fixed', () => {
  const r = contextualResult(
    result([
      ['going', 0],
      ['to', 0.5],
      ['say', 2.4],
      ['some', 3],
      ['things.', 3.5]
    ]),
    { audioSeconds: 5, contextSeconds: 2.5, previousText: 'I am going to' }
  );
  assert.equal(r.text, 'say some things.');
  assert.equal(r.pendingText, '');
  assert.equal('I am going to ' + r.text, 'I am going to say some things.');
});
test('small timing drift uses an exact stable suffix without duplicating it', () => {
  const r = contextualResult(
    result([
      ['the', 0.8],
      ['plus', 1.1],
      ['sign.', 2.1],
      ['Then', 2.7],
      ['continue.', 3]
    ]),
    { audioSeconds: 4, contextSeconds: 2, previousText: 'Add the plus sign.' }
  );
  assert.equal(r.text, 'Then continue.');
});
test('an intentional repeated phrase after the boundary is preserved', () => {
  const r = contextualResult(
    result([
      ['wait', 0.2],
      ['for', 0.5],
      ['me.', 1],
      ['wait', 3],
      ['for', 3.2],
      ['me.', 3.5]
    ]),
    { audioSeconds: 5, contextSeconds: 2, previousText: 'Please wait for me.' }
  );
  assert.equal(r.text, 'wait for me.');
});
test('no agreement falls back to word timestamps without rewriting stable text', () => {
  const r = contextualResult(
    result([
      ['different', 0],
      ['context.', 1],
      ['Continue', 3],
      ['here.', 3.5]
    ]),
    { audioSeconds: 4, contextSeconds: 2.5, previousText: 'Unchanged earlier sentence.' }
  );
  assert.equal(r.text, 'Continue here.');
  assert.equal(r.method, 'timestamp');
});
test('tokens inside an identifier remain one unit at the handoff', () => {
  const r = contextualResult(
    {
      text: 'Use system.out.println now.',
      tokens: [' Use', ' system', '.out', '.println', ' now', '.'],
      timestamps: [0, 0.3, 0.6, 0.9, 2.5, 2.8],
      durations: [0.2, 0.2, 0.2, 0.2, 0.2, 0.1]
    },
    { audioSeconds: 3, contextSeconds: 2, previousText: 'Use system.out.println' }
  );
  assert.equal(r.text, 'now.');
});
test('short independent turns and final tails are never delayed for boundary correction', () => {
  assert.equal(contextualResult({ text: 'Working.' }, { audioSeconds: 1 }).text, 'Working.');
  const r = contextualResult(
    result([
      ['how', 0.3],
      ['it', 1.2],
      ['works.', 1.5]
    ]),
    { audioSeconds: 2, contextSeconds: 1, previousText: 'See how' }
  );
  assert.equal(r.text, 'it works.');
  assert.equal(r.pendingText, '');
  assert.equal(r.commitSeconds, 2);
});
test('overlap requires real matching token timing, not fabricated alignment', () => {
  assert.throws(
    () => contextualResult({ text: 'No timestamps.' }, { audioSeconds: 4, contextSeconds: 3 }),
    /valid token timing/
  );
});

test('a fresh long utterance cannot lose words by matching an earlier unrelated turn', () => {
  const r = contextualResult(
    result([
      ['Repeat', 0],
      ['this.', 0.2],
      ['New', 23.2],
      ['ending.', 23.6]
    ]),
    { audioSeconds: 24, holdSeconds: 1, previousText: 'Please repeat this.' }
  );
  assert.equal(r.text, 'Repeat this.');
  assert.equal(r.pendingText, 'New ending.');
});
test('suffix matching does not equate distinct technical symbols', () => {
  const r = contextualResult(
    result([
      ['use', 0.2],
      ['C', 1],
      ['now.', 2.3]
    ]),
    { audioSeconds: 3, contextSeconds: 2.5, previousText: 'Please use C++' }
  );
  assert.equal(r.method, 'timestamp');
});
