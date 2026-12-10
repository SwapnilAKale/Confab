'use strict';
// settings.json is shared by the service, the tray's Custom words and Voice windows, and the user's own edits.
// These tests cover saving it: only the changed keys are written, an unreadable file is never silently replaced by
// defaults, and a save cannot leave half a file. The last test covers request text split between two network chunks.
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('node:events'),
  fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http');
const profileApi = require('../src/pc/profile.cjs'),
  sdk = require('../src/pc/client.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));
const scratch = name => {
  fs.mkdirSync(path.resolve('test-output'), { recursive: true });
  return fs.mkdtempSync(path.resolve('test-output/' + name + '-'));
};
const file = dir => path.join(dir, 'settings.json');
const raw = dir => JSON.parse(fs.readFileSync(file(dir), 'utf8'));

test('settings.json: a missing file is a first run, a byte-order mark is accepted, and an unreadable file is reported', t => {
  const dir = scratch('settings-read');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(profileApi.readRaw(dir), { raw: {}, error: null }, 'no file yet is not an error');
  fs.writeFileSync(file(dir), '﻿' + JSON.stringify({ readMode: 'off', spokenSentences: 5 }));
  assert.deepEqual(profileApi.readRaw(dir), { raw: { readMode: 'off', spokenSentences: 5 }, error: null });
  assert.equal(profileApi.settings(dir).readMode, 'off', 'a file saved with a byte-order mark still applies');
  assert.equal(profileApi.settings(dir).spokenSentences, 5);
  for (const [text, reason] of [
    ['', 'it is empty'],
    ['  \r\n', 'it is empty'],
    ['{"readMode":"off",', 'it is not valid JSON'],
    ['[1,2]', 'it is not a JSON object'],
    ['null', 'it is not a JSON object']
  ]) {
    fs.writeFileSync(file(dir), text);
    assert.deepEqual(profileApi.readRaw(dir), { raw: {}, error: reason }, JSON.stringify(text));
    assert.equal(profileApi.settings(dir).readMode, 'talkback', 'defaults are used while the file cannot be read');
  }
});

test('settings.json: a save changes only the given keys, replaces the file in one step, and keeps a copy of an unreadable file', t => {
  const dir = scratch('settings-save');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = {
    speech: { ttsThreads: 2, modelRoot: 'assets/models', devText: false },
    vad: { threshold: 0.4 },
    spokenSentences: 5,
    custom: 'kept'
  };
  fs.writeFileSync(file(dir), JSON.stringify(original));
  profileApi.updateSettings(dir, { fullReply: true, custom: undefined });
  const { custom, ...rest } = original;
  assert.deepEqual(raw(dir), { ...rest, fullReply: true }, 'other keys are untouched; undefined removes a key');
  assert.deepEqual(fs.readdirSync(dir), ['settings.json'], 'no temporary file is left behind');
  // The tray windows save through the same path.
  require('../scripts/vocabulary.cjs').saveVocabulary({ terms: ['Zed'] }, dir);
  require('../scripts/voice.cjs').saveVoiceConfig({ speed: 1.5 }, dir);
  assert.deepEqual(raw(dir).speech, original.speech);
  assert.equal(raw(dir).spokenSentences, 5);
  assert.equal(raw(dir).fullReply, true);
  assert.deepEqual(raw(dir).vocabulary.terms, ['Zed']);
  assert.equal(raw(dir).tts.speed, 1.5);
  // A file cut short (a crash during a save by an older version, or a bad manual edit).
  const damaged = '{"speech":{"ttsThreads":2},"readMode":"of';
  fs.writeFileSync(file(dir), damaged);
  profileApi.updateSettings(dir, { badge: false });
  assert.equal(
    fs.readFileSync(path.join(dir, profileApi.DAMAGED), 'utf8'),
    damaged,
    'the unreadable file is kept as settings.damaged.json'
  );
  assert.deepEqual(raw(dir), { badge: false });
  fs.writeFileSync(file(dir), damaged);
  require('../scripts/vocabulary.cjs').saveVocabulary({ terms: ['Zed'] }, dir);
  assert.equal(fs.readFileSync(path.join(dir, profileApi.DAMAGED), 'utf8'), damaged, 'Custom words keeps the copy too');
  assert.deepEqual(Object.keys(raw(dir)), ['vocabulary']);
});

// The service with stand-ins for the tray, the hotkeys, the audio devices and the speech engine.
async function startService(t, profile) {
  const { run } = require('../src/pc/resident.cjs');
  const state = { notices: [], infos: [], spoken: [], dialogExit: {} };
  const tray = new EventEmitter();
  Object.assign(tray, {
    ready: Promise.resolve(),
    update() {},
    failure(s) {
      state.notices.push(s);
      return true;
    },
    info(s) {
      state.infos.push(s);
      return true;
    },
    async close() {}
  });
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    api: { setClipboard() {} },
    request: async () => {},
    setPaused() {
      return true;
    },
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
    async playWav() {},
    close: async () => {}
  });
  const engine = () => ({
    warmup: async () => {},
    start: async () => {},
    audio() {},
    end() {},
    cancel() {},
    close() {},
    setTts(tts) {
      state.tts = tts;
    },
    reload() {
      state.reloads = (state.reloads || 0) + 1;
    },
    synthesize: async (text, { onChunk }) => {
      state.spoken.push(text);
      onChunk(Buffer.from(text));
      return [];
    }
  });
  const app = await run(process.cwd(), {
    profile,
    createTray: () => tray,
    createInput: () => input,
    createAudio: () => audio,
    engineFactory: engine,
    idleMs: 60000,
    updateCheck: false,
    dialog: (root, mode, opts) => {
      state.dialogExit[mode] = opts?.onExit;
    }
  });
  t.after(() => app.close());
  return { app, state };
}

test(
  'tray actions save only what they change: "speech" survives, and so does what Custom words saved while it is open',
  { skip: process.platform !== 'win32' },
  async t => {
    const profile = scratch('settings-tray');
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const mine = { speech: { ttsThreads: 2, devText: false }, vad: { threshold: 0.4 }, spokenSentences: 5 };
    fs.writeFileSync(file(profile), JSON.stringify(mine));
    const { app, state } = await startService(t, profile);
    assert.equal(app.state().settingsError, null);
    assert.deepEqual(state.notices, []);
    for (const action of [
      'fullReply',
      'speakerMode',
      'badge',
      'checkUpdates',
      'pause',
      'pause',
      'mode:off',
      'mode:talkback',
      'speed:1.5'
    ])
      await app.control(action);
    const saved = raw(profile);
    assert.deepEqual(saved.speech, mine.speech, 'the "speech" settings are not erased by a tray click');
    assert.deepEqual(saved.vad, mine.vad);
    assert.equal(saved.spokenSentences, 5);
    assert.deepEqual(
      {
        fullReply: saved.fullReply,
        speakerMode: saved.speakerMode,
        badge: saved.badge,
        checkUpdates: saved.checkUpdates,
        paused: saved.paused,
        readMode: saved.readMode,
        readAloud: saved.readAloud,
        speed: saved.tts.speed
      },
      {
        fullReply: true,
        speakerMode: true,
        badge: false,
        checkUpdates: false,
        paused: false,
        readMode: 'talkback',
        readAloud: true,
        speed: 1.5
      }
    );
    assert.equal(app.state().speakerMode, true);
    assert.equal('modelsIdleMs' in saved, false, 'defaults nobody chose are not written into the file');
    // Custom words is open (its window has not closed yet) and saves; the service still holds the older values.
    await app.control('vocabulary');
    require('../scripts/vocabulary.cjs').saveVocabulary(
      { terms: ['MyProject'], pronunciations: { Confab: 'con fab' } },
      profile
    );
    await app.control('badge');
    await app.control('speed:1.25');
    assert.deepEqual(
      raw(profile).vocabulary.terms,
      ['MyProject'],
      'a tray click does not undo the custom words just saved'
    );
    assert.deepEqual(
      raw(profile).tts,
      { voice: 'ljspeech', sid: 0, speed: 1.25, silenceScale: 0.2, pronunciations: { Confab: 'con fab' } },
      'a speed change keeps the pronunciations just saved'
    );
    assert.deepEqual(app.state().tts.pronunciations, { Confab: 'con fab' }, 'and the service now speaks with them');
    state.dialogExit.vocabulary();
    assert.deepEqual(app.state().tts.pronunciations, { Confab: 'con fab' });
    assert.deepEqual(raw(profile).speech, mine.speech);
  }
);

test(
  'an unreadable settings.json is reported at start and kept, not silently replaced by defaults',
  { skip: process.platform !== 'win32' },
  async t => {
    const profile = scratch('settings-damaged');
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const damaged = '{"readMode":"off","spokenSentences":5,';
    fs.writeFileSync(file(profile), damaged);
    const { app, state } = await startService(t, profile);
    assert.equal(app.state().settingsError, 'it is not valid JSON');
    assert.equal(state.notices.length, 1);
    assert.match(
      state.notices[0],
      /could not read settings\.json \(it is not valid JSON\).*default settings.*settings\.damaged\.json/
    );
    assert.ok(state.notices[0].length < 256, 'the notification fits in a tray balloon');
    assert.equal(app.state().readMode, 'talkback', 'defaults are in use');
    assert.equal(fs.readFileSync(file(profile), 'utf8'), damaged, 'the file is left alone until a setting is changed');
    await app.control('mute');
    assert.equal(fs.readFileSync(file(profile), 'utf8'), damaged, 'an action that changes no setting writes nothing');
    await app.control('badge');
    assert.equal(
      fs.readFileSync(path.join(profile, profileApi.DAMAGED), 'utf8'),
      damaged,
      'the old file is kept when a setting is then changed'
    );
    assert.deepEqual(raw(profile), { badge: false });
    assert.equal(app.state().settingsError, null);
  }
);

test(
  'request text split between two network chunks in the middle of a character arrives intact',
  { skip: process.platform !== 'win32' },
  async t => {
    const profile = scratch('settings-utf8');
    t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
    const { app } = await startService(t, profile);
    const link = profileApi.connection(profile);
    const text = 'Voilà, the café is open — naïve façade, 日本語 too.';
    app.gate.dictated('talk back now');
    const { turnId } = await sdk.turn('talk back now', { profile, agent: 'split' });
    const body = Buffer.from(
      JSON.stringify({ event: 'reply', agent: 'split', sessionId: 'default', turnId, id: 'r1', text })
    );
    // Cut inside the two-byte "à", so each half alone is not valid UTF-8.
    const cut = body.indexOf(Buffer.from('à')) + 1;
    const result = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: link.port,
          path: '/event',
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + link.token,
            'content-type': 'application/json',
            'content-length': body.length
          }
        },
        res => {
          let out = '';
          res.setEncoding('utf8');
          res.on('data', d => {
            out += d;
          });
          res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(out) }));
        }
      );
      req.on('error', reject);
      req.setNoDelay(true);
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 60);
    });
    assert.deepEqual({ status: result.status, accepted: result.accepted }, { status: 202, accepted: true });
    await wait(20);
    assert.equal(app.controller.lastSpokenReply.raw, text);
    assert.equal(app.controller.lastSpokenReply.raw.includes('�'), false, 'no replacement characters');
  }
);
