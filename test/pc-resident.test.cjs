'use strict';
const { test } = require('node:test'),
  assert = require('node:assert/strict'),
  { EventEmitter } = require('events'),
  fs = require('fs'),
  path = require('path'),
  http = require('http');
const { LazySpeechEngine } = require('../src/pc/lazy-engine.cjs'),
  { run, restartResident, startSelfUpdate } = require('../src/pc/resident.cjs'),
  sdk = require('../src/pc/client.cjs'),
  profileApi = require('../src/pc/profile.cjs');
const wait = ms => new Promise(r => setTimeout(r, ms));
function fakeEngine(state) {
  return {
    warmup: async () => {
      state.warms++;
    },
    start: async (id, emit) => {
      state.emit = emit;
    },
    audio: (id, pcm) => state.pcm.push(pcm),
    end() {
      state.emit({ type: 'capture-done' });
    },
    cancel() {},
    close() {
      state.closes++;
    },
    synthesize: async (text, { onChunk }) => {
      state.spoken.push(text);
      onChunk(Buffer.from(text));
      return [];
    }
  };
}
test('lazy engine buffers cold capture, shares model load, and unloads only when idle', async t => {
  let now = 0,
    release;
  const state = { warms: 0, closes: 0, pcm: [], spoken: [] };
  let creates = 0;
  const lazy = new LazySpeechEngine(
    () => {
      creates++;
      return {
        ...fakeEngine(state),
        warmup: async () => {
          state.warms++;
          await new Promise(r => (release = r));
        }
      };
    },
    { clock: () => now, idleMs: 100 }
  );
  t.after(() => lazy.close());
  assert.equal(creates, 0);
  const events = [];
  await lazy.start('cold', e => events.push(e));
  lazy.audio('cold', Buffer.from('pcm'));
  lazy.end('cold');
  assert.equal(lazy.state, 'loading');
  assert.equal(lazy.unloadIfIdle(), false);
  const warm = lazy.warmup();
  assert.equal(creates, 1);
  release();
  await warm;
  await wait(20);
  assert.equal(events[0].type, 'capture-done');
  assert.equal(state.pcm[0].toString(), 'pcm');
  now = 99;
  assert.equal(lazy.unloadIfIdle(), false);
  now = 101;
  assert.equal(lazy.unloadIfIdle(), true);
  assert.equal(state.closes, 1);
  assert.equal(lazy.state, 'unloaded');
});
test(
  'resident endpoint is authenticated, browser-isolated, lazy, and fast; replies queue and tray controls work',
  { skip: process.platform !== 'win32' },
  async t => {
    const profile = fs.mkdtempSync(path.resolve('test-output/resident-test-'));
    const state = {
      dialogs: [],
      urls: [],
      infos: [],
      warms: 0,
      closes: 0,
      pcm: [],
      spoken: [],
      played: [],
      notices: [],
      mic: false,
      playing: 0,
      maxPlaying: 0,
      starts: 0
    };
    const tray = new EventEmitter();
    Object.assign(tray, {
      ready: Promise.resolve(),
      update(s) {
        state.tray = s;
      },
      failure(s) {
        state.notices.push(s);
      },
      info(s) {
        state.infos.push(s);
      },
      async close() {}
    });
    const input = new EventEmitter();
    Object.assign(input, {
      ready: Promise.resolve({}),
      api: { setClipboard() {} },
      request: async () => {},
      setPaused(p) {
        state.paused = p;
        return true;
      },
      close() {},
      insert: async () => ({ status: 'inserted', clipboardRestored: true })
    });
    const audio = new EventEmitter();
    Object.assign(audio, {
      probe: async () => {
        throw Error('Resident must not open mic at startup');
      },
      loadingCue: async () => {
        state.loadingCue = true;
      },
      cue: async () => {},
      start(fn) {
        state.mic = true;
        state.starts++;
      },
      stop() {
        state.mic = false;
      },
      stopPlayback() {
        state.stops = (state.stops || 0) + 1;
      },
      async playWav(wav) {
        state.playing++;
        state.maxPlaying = Math.max(state.maxPlaying, state.playing);
        await wait(15);
        state.played.push(wav.toString());
        state.playing--;
      },
      close: async () => {}
    });
    const releaseUrl = 'https://github.com/SwapnilAKale/Confab/releases/tag/v9.9.9';
    const releaseDownloadUrl = 'https://github.com/SwapnilAKale/Confab/releases/download/v9.9.9/Confab-v9.9.9.zip';
    const releaseSha = 'c'.repeat(64);
    const expectedUpdate = {
      version: '9.9.9',
      url: releaseUrl,
      asset: 'Confab-v9.9.9.zip',
      downloadUrl: releaseDownloadUrl,
      sha256: releaseSha
    };
    let manifestBody = JSON.stringify({ version: '9.9.9', url: releaseUrl, sha256: releaseSha }),
      installExit = null,
      vocabExit = null,
      promptExit = null;
    state.installs = [];
    state.restarts = [];
    state.messages = [];
    state.hotkeyUpdates = [];
    input.updateHotkeys = (overrides, opts) => {
      state.hotkeyUpdates.push({ overrides, opts });
      return true;
    };
    const app = await run(process.cwd(), {
      profile,
      createTray: () => tray,
      createInput: () => input,
      createAudio: () => audio,
      engineFactory: () => fakeEngine(state),
      idleMs: 150,
      dialog: (root, mode, opts) => {
        state.dialogs.push(mode);
        if (mode === 'vocabulary') vocabExit = opts?.onExit;
        if (mode === 'prompt') promptExit = opts?.onExit;
      },
      openUrl: url => state.urls.push(url),
      installUpdate: (root, info, { onExit }) => {
        state.installs.push(info);
        installExit = onExit;
      },
      restartApp: (root, prof) => state.restarts.push({ root, prof }),
      showMessage: (title, body, kind) => state.messages.push({ title, body, kind }),
      updateCheck: {
        initialDelayMs: 60000,
        pollMs: 60000,
        fetchImpl: async () => ({ ok: true, text: async () => manifestBody })
      }
    });
    t.after(async () => {
      await app.close();
      fs.rmSync(profile, { recursive: true, force: true });
    });
    assert.equal(state.warms, 0);
    assert.equal(state.mic, false);
    assert.equal(app.state().models, 'unloaded');
    assert.equal(await run(process.cwd(), { profile }), null, 'second instance must reuse singleton');
    const link = profileApi.connection(profile);
    const talk = async agent => {
      app.gate.dictated('talk back now');
      return (await sdk.turn('talk back now', { profile, agent })).turnId;
    };
    const call = headers =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: link.port, path: '/event', method: 'POST', headers },
          res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          }
        );
        req.on('error', reject);
        req.end('{}');
      });
    assert.equal(await call({}), 403);
    assert.equal(await call({ authorization: 'Bearer ' + link.token, origin: 'http://evil.test' }), 403);
    assert.equal(await call({ authorization: 'Bearer ' + link.token, 'sec-fetch-site': 'same-origin' }), 403);
    assert.equal(await call({ authorization: 'Bearer ' + link.token, host: 'evil.test' }), 403);
    assert.equal(
      (await sdk.speak('First answer.', { profile, agent: 'one', turnId: await talk('one') })).accepted,
      true
    );
    assert.equal(
      (await sdk.speak('Second answer.', { profile, agent: 'two', turnId: await talk('two') })).accepted,
      true
    );
    await app.controller.speech;
    assert.deepEqual(state.played, ['First answer.', 'Second answer.']);
    assert.equal(state.maxPlaying, 1);
    assert.equal(state.warms, 1);
    await app.control('readAloud');
    assert.equal((await sdk.speak('Silent answer.', { profile })).accepted, false);
    assert.equal(state.spoken.length, 2);
    await app.control('readAloud');
    await app.control('pause');
    assert.equal((await sdk.speak('Paused answer.', { profile })).reason, 'paused');
    assert.equal(state.paused, true);
    await app.control('pause');
    assert.equal(state.paused, false);
    for (const action of ['vocabulary', 'agents', 'diagnose', 'uninstall', 'voice', 'prompt'])
      await app.control(action);
    assert.deepEqual(
      state.dialogs,
      ['vocabulary', 'agents', 'diagnose', 'uninstall', 'voice', 'prompt'],
      'tray items open their windows'
    );
    assert.equal(app.state().prompt.enabled, false, 'prompt mode is off by default');
    require('../scripts/prompt.cjs').savePromptConfig(
      { enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-5', apiKey: 'sk-ant-test-123456' },
      profile
    );
    promptExit();
    assert.equal(app.state().prompt.enabled, true);
    assert.equal(app.state().prompt.provider, 'anthropic');
    assert.equal(state.hotkeyUpdates.length, 1, 'enabling prompt mode updates hotkeys live');
    assert.equal(state.hotkeyUpdates[0].opts.prompt, true);
    const voiceApi = require('../scripts/voice.cjs');
    const previewRes = await voiceApi.previewVoice({ voice: 'cori', speed: 1.25 }, profile);
    assert.equal(previewRes.ok, true);
    await app.controller.speech;
    assert.equal(state.spoken.at(-1), voiceApi.SAMPLE_TEXT, 'voice preview synthesizes the sample sentence');
    const setRes = await voiceApi.postResident('/tts-settings', { voice: 'cori', speed: 1.25 }, profile);
    assert.equal(setRes.ok, true);
    assert.deepEqual(app.state().tts, { voice: 'cori', sid: 0, speed: 1.25, silenceScale: 0.2 });
    assert.deepEqual(
      profileApi.settings(profile).tts,
      { voice: 'cori', sid: 0, speed: 1.25, silenceScale: 0.2 },
      'voice and speed selections persist'
    );
    require('../scripts/vocabulary.cjs').saveVocabulary({ terms: ['MyProject'] }, profile);
    vocabExit();
    assert.equal(
      app.state().models,
      'unloaded',
      'saving custom words unloads cached models for reload on next dictation'
    );
    assert.deepEqual(profileApi.settings(profile).vocabulary.terms, ['MyProject']);
    await app.control('pause');
    await app.control('pause');
    assert.deepEqual(
      profileApi.settings(profile).vocabulary.terms,
      ['MyProject'],
      'subsequent tray toggles preserve custom words saved from the dialog'
    );
    assert.equal(app.state().checkUpdates, true, 'update checks are on by default');
    await app.control('checkNow');
    assert.deepEqual(app.state().updateAvailable, expectedUpdate);
    assert.equal(state.infos.length, 1, 'notifies when a newer release is found');
    assert.match(state.messages.at(-1).body, /9\.9\.9 is available/);
    await app.control('installUpdate');
    assert.equal(app.state().updating, true);
    assert.deepEqual(
      state.installs,
      [expectedUpdate],
      'Restart to update triggers direct self-update with release manifest'
    );
    installExit(1);
    assert.equal(app.state().updating, false, 'failed download re-enables Restart to update');
    assert.match(state.notices.at(-1), /Could not update Confab/);
    await app.control('openUpdate');
    assert.deepEqual(state.urls, [releaseUrl]);
    await app.control('checkUpdates');
    assert.equal(app.state().checkUpdates, false);
    assert.equal(app.state().updateAvailable, null);
    assert.equal(profileApi.settings(profile).checkUpdates, false, 'update check preference is saved');
    await app.control('checkUpdates');
    assert.equal(app.state().checkUpdates, true);
    assert.deepEqual(app.state().updateAvailable, expectedUpdate);
    manifestBody = JSON.stringify({ version: app.state().version, url: releaseUrl, sha256: releaseSha });
    await app.control('checkNow');
    assert.equal(app.state().updateAvailable, null);
    assert.match(state.infos.at(-1), /up to date/);
    assert.match(state.messages.at(-1).body, /up to date/);
    assert.equal(app.state().fullReply, false, 'only the opening is read by default');
    assert.deepEqual([app.controller.spoken.sentences, app.controller.spoken.chars], [3, 400]);
    await app.control('fullReply');
    assert.equal(state.tray.fullReply, true);
    assert.deepEqual(
      [app.controller.spoken.sentences, app.controller.spoken.chars],
      [0, 0],
      'full reply reads the whole reply'
    );
    assert.equal(profileApi.settings(profile).fullReply, true, 'full reply is saved');
    await app.control('fullReply');
    assert.deepEqual([app.controller.spoken.sentences, app.controller.spoken.chars], [3, 400]);
    assert.equal(profileApi.settings(profile).fullReply, false);
    await wait(180);
    app.engine.unloadIfIdle();
    assert.equal(app.state().models, 'unloaded');
    assert.equal(state.closes, 1);
    await app.controller.startCapture();
    assert.notEqual(state.loadingCue, true, 'model loading is never signalled while recording');
    assert.equal(state.mic, true);
    await app.controller.endCapture();
    assert.equal(state.mic, false);
    await app.controller.cancelCapture();
    await app.control('restart');
    assert.equal(state.restarts.length, 1, 'Restart Confab spawns a clean relaunch before closing');
    await app.close();
    assert.equal(await sdk.status({ profile }), null);
    assert.equal((await sdk.speak('After quit.', { profile })).accepted, false);
  }
);
test('restartResident waits for the previous process to exit and launches the replacement cleanly', async t => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.resolve('test-output/restart-helper-'));
  let data = null;
  // The replacement runs with this folder as its working directory. Windows keeps the folder locked for a moment
  // after that process has exited, and rmSync's own maxRetries does not retry EPERM, so the removal is retried here
  // (for up to 5 s) instead of failing the test in its clean-up.
  const gone = pid => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  t.after(async () => {
    for (let i = 0; i < 100 && data?.pid && !gone(data.pid); i++) await wait(50);
    for (let i = 0; ; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch (e) {
        if (i >= 50 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(e.code)) throw e;
        await wait(100);
      }
    }
  });
  const marker = path.join(dir, 'started.json');
  const entry = path.join(dir, 'dummy-resident.cjs');
  fs.writeFileSync(
    entry,
    `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({at:Date.now(),argv:process.argv.slice(2),pid:process.pid}));`
  );
  const oldProc = spawn(process.execPath, ['-e', 'setTimeout(()=>{},400)'], { stdio: 'ignore', windowsHide: true });
  const exited = new Promise(r => oldProc.once('exit', () => r(Date.now())));
  restartResident(dir, dir, { waitPid: oldProc.pid, entry });
  const oldExitedAt = await exited;
  for (let i = 0; i < 50 && !data; i++) {
    try {
      data = JSON.parse(fs.readFileSync(marker, 'utf8'));
    } catch {
      await wait(100);
    }
  }
  assert.ok(data, 'replacement process must launch after the old process exits');
  assert.deepEqual(data.argv, [dir, dir]);
  assert.ok(data.at >= oldExitedAt - 50, 'replacement must wait until the old PID exits');
});
test(
  'startSelfUpdate runs update.ps1 through the detached Node trampoline and reports exit code',
  { skip: process.platform !== 'win32' },
  async t => {
    const dir = fs.mkdtempSync(path.resolve('test-output/self-update-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const marker = path.join(dir, 'ran.txt');
    fs.writeFileSync(
      path.join(dir, 'scripts', 'update.ps1'),
      [
        'param([string]$DownloadUrl,[string]$Version,[string]$Sha256,[int]$CallerPid,[switch]$SelfCleanup)',
        `Set-Content -LiteralPath ${JSON.stringify(marker)} -Value ($Version + '|' + $DownloadUrl + '|' + $Sha256)`,
        'if ($SelfCleanup -and $PSCommandPath) { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue }'
      ].join('\r\n')
    );
    const dl = 'https://github.com/SwapnilAKale/Confab/releases/download/v9.9.9/Confab-v9.9.9.zip';
    const sha = 'd'.repeat(64);
    assert.throws(
      () => startSelfUpdate(dir, { version: '9.9.9', downloadUrl: dl }),
      /no SHA-256/,
      'an update that cannot be verified is never started'
    );
    assert.equal(fs.existsSync(marker), false);
    const code = await new Promise(resolve =>
      startSelfUpdate(dir, { version: '9.9.9', downloadUrl: dl, sha256: sha }, { onExit: resolve })
    );
    assert.equal(code, 0);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), '9.9.9|' + dl + '|' + sha);
  }
);
