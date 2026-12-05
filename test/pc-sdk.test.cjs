'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http');
const sdk = require('../src/pc/client.cjs'),
  profiles = require('../src/pc/profile.cjs');
function temp(t) {
  const dir = fs.mkdtempSync(path.resolve('test-output/resident-sdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('SDK is silent and never starts a service when unavailable', async t => {
  const profile = temp(t),
    before = Date.now();
  assert.deepEqual(await sdk.speak('Hello.', { profile }), { accepted: false, reason: 'unavailable' });
  assert.ok(Date.now() - before < 100);
  assert.equal(sdk.start, undefined);
  assert.equal(sdk.stop, undefined);
  assert.deepEqual(fs.readdirSync(profile), []);
});
test('SDK authenticates one reply call and enforces an absolute short deadline', async t => {
  const profile = temp(t),
    { token } = profiles.initialize(profile);
  let request;
  const server = http.createServer(async (req, res) => {
    request = req;
    for await (const _ of req) {
    } /* deliberately never reply */
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  fs.writeFileSync(path.join(profile, 'endpoint.json'), JSON.stringify({ port: server.address().port }));
  const before = Date.now();
  assert.equal((await sdk.speak('Hello.', { profile, agent: 'test' })).accepted, false);
  assert.ok(Date.now() - before < 750);
  assert.equal(request.headers.authorization, 'Bearer ' + token);
});
