const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { RecognitionQueue } = require('../src/recognition-queue.cjs');
const job = (id, utteranceId, preview) => ({ id, utteranceId, preview, samples: new ArrayBuffer(64000) });
test('final work takes priority over the latest bounded preview', () => {
  const q = new RecognitionQueue();
  q.add(job('p1', 'a', true));
  q.add(job('p2', 'a', true));
  q.add(job('f1', 'b', false));
  assert.equal(q.next().id, 'f1');
  assert.equal(q.next().id, 'p2');
  assert.equal(q.next(), null);
});
test('completing an utterance invalidates queued and in-flight previews', () => {
  const q = new RecognitionQueue(),
    p = job('p1', 'a', true);
  q.add(p);
  assert.equal(q.next(), p);
  q.add(job('f1', 'a', false));
  assert.equal(q.mayShow(p), false);
  q.add(job('p2', 'a', true));
  assert.equal(q.next().id, 'f1');
  assert.equal(q.next(), null);
  q.reset();
  assert.equal(q.mayShow(p), true);
});
