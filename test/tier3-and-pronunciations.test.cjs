'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const ttsSettings = require('../src/tts-settings.cjs');
const { NativeSpeechEngine } = require('../src/service/native-engine.cjs');
const vocabCli = require('../scripts/vocabulary.cjs');
const { PcController } = require('../src/pc/controller.cjs');
const { actionForMenuId } = require('../src/pc/windows-tray-native.cjs');
const { run } = require('../src/pc/resident.cjs');
const client = require('../src/pc/client.cjs');

function silenceWav(seconds = 0.25, rate = 22050) {
  const samples = Math.max(1, Math.round(seconds * rate));
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF');
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

test('Tier 1 #6: TTS pronunciation dictionary applies before normalization, updates cache keys, and persists via vocabulary CLI', async () => {
  // Backwards-compatible default resolve shape when no pronunciations are set
  assert.deepEqual(ttsSettings.resolve(), { voice: 'ljspeech', sid: 0, speed: 1.0, silenceScale: 0.2 });
  const cfg = ttsSettings.resolve({
    voice: 'cori',
    pronunciations: { 'kubectl': 'cube control', 'nginx': 'engine X', 'C++': 'see plus plus' }
  });
  assert.deepEqual(cfg.pronunciations, { kubectl: 'cube control', nginx: 'engine X', 'C++': 'see plus plus' });
  assert.notEqual(ttsSettings.cacheKeyPrefix({ voice: 'cori' }), ttsSettings.cacheKeyPrefix(cfg));
  assert.equal(
    ttsSettings.applyPronunciations('Run kubectl rollout on nginx and build C++ modules.', cfg.pronunciations),
    'Run cube control rollout on engine X and build see plus plus modules.'
  );

  // NativeSpeechEngine applies pronunciations before normalizer and clears normalized cache on setTts()
  const seen = [];
  const engine = new NativeSpeechEngine({
    tts: { pronunciations: { kubectl: 'cube control' } },
    normalizer: {
      normalize: async t => {
        seen.push(t);
        return t;
      }
    },
    synthesizer: { synthesize: async t => [silenceWav()] }
  });
  await engine.synthesize('Check kubectl pods');
  assert.equal(seen.at(-1), 'Check cube control pods');
  engine.setTts({ pronunciations: { kubectl: 'kube control' } });
  await engine.synthesize('Check kubectl pods');
  assert.equal(seen.at(-1), 'Check kube control pods');

  // scripts/vocabulary.cjs round-trips pronunciations into settings.json under tts.pronunciations
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-pron-'));
  try {
    const saved = vocabCli.saveVocabulary(
      { terms: ['Confab'], pronunciations: { Confab: 'con fab', kubectl: 'cube control' } },
      dir
    );
    assert.deepEqual(saved.pronunciations, { Confab: 'con fab', kubectl: 'cube control' });
    const loaded = vocabCli.getVocabulary(dir);
    assert.deepEqual(loaded.pronunciations, { Confab: 'con fab', kubectl: 'cube control' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Tier 3 #1: unified replayLast (respecting Read full reply), resumeStopped, Ctrl+Shift+0 resume, and tray menu IDs work cleanly', async t => {
  assert.equal(actionForMenuId(20), 'replayLast');
  assert.equal(actionForMenuId(21), null);
  assert.equal(actionForMenuId(22), 'resumeLast');

  const spoken = [];
  let releaseFirst = null;
  let blockOnce = false;
  const engine = {
    warmup: async () => {},
    synthesize: async unit => {
      spoken.push(unit);
      if (blockOnce) {
        blockOnce = false;
        await new Promise(r => {
          releaseFirst = r;
        });
      }
      return [silenceWav(0.05)];
    },
    cancelSpeech() {
      releaseFirst?.();
    },
    close() {}
  };
  const audio = new EventEmitter();
  Object.assign(audio, {
    probe: async () => {},
    cue: async () => {},
    tick: async () => {},
    disarmCue: async () => {},
    playWav: async () => {},
    stopPlayback() {},
    close: async () => {}
  });
  const input = new EventEmitter();
  Object.assign(input, { ready: Promise.resolve({}), request: async () => {}, close() {} });

  const ctrl = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    spoken: { sentences: 1, chars: 60 },
    notify: { failure() {}, badge() {}, close: async () => {} },
    saveDraft() {},
    clearDraft() {}
  });
  t.after(() => ctrl.close());
  await ctrl.ready();
  assert.equal(ctrl.status().hasLastReply, false);
  assert.equal(ctrl.replayLast(), false);

  const longReply =
    'First sentence is short. Second sentence has extra details about the database migration. Third sentence explains the rollback plan.';
  assert.equal(ctrl.reply(longReply), true);
  await ctrl.speech;
  assert.equal(ctrl.status().hasLastReply, true);
  const firstRunText = spoken.join(' ');
  assert.ok(firstRunText.includes('First sentence is short'));
  assert.ok(!firstRunText.includes('rollback plan'), 'initial reply respects opening limit');

  // Unified replayLast replays the opening when Read full reply is off, and reads the full reply when Read full reply is on
  spoken.length = 0;
  ctrl.setReadAloud(false);
  assert.equal(ctrl.replayLast(), true);
  await ctrl.speech;
  assert.ok(spoken.join(' ').includes('First sentence is short'));
  assert.ok(!spoken.join(' ').includes('rollback plan'), 'replayLast replays opening when Read full reply is off');

  spoken.length = 0;
  ctrl.spoken = { sentences: 0, chars: 0 };
  assert.equal(ctrl.replayLast(), true);
  await ctrl.speech;
  assert.ok(spoken.join(' ').includes('rollback plan'), 'replayLast reads full reply when Read full reply is on');

  // Stopping mid-reply via Ctrl+Shift+0 (disarm) saves a resume point; pressing Ctrl+Shift+0 again resumes it
  ctrl.setReadAloud(true);
  spoken.length = 0;
  blockOnce = true;
  ctrl.reply('Alpha sentence. Beta sentence.');
  await new Promise(r => setTimeout(r, 30));
  input.emit('disarmed');
  await ctrl.speech;
  assert.equal(ctrl.status().canResumeReply, true);
  spoken.length = 0;
  input.emit('disarmed');
  await ctrl.speech;
  assert.ok(spoken.join(' ').includes('Alpha sentence'), 'second Ctrl+Shift+0 press resumes stopped reply');
  assert.equal(ctrl.status().canResumeReply, false);

  // Stopping mid-reply via another hotkey/action (cancelSpeech) can also be resumed with Ctrl+Shift+0 (disarm)
  spoken.length = 0;
  blockOnce = true;
  ctrl.reply('Gamma sentence. Delta sentence.');
  await new Promise(r => setTimeout(r, 30));
  ctrl.cancelSpeech();
  await ctrl.speech;
  assert.equal(ctrl.status().canResumeReply, true);
  spoken.length = 0;
  input.emit('disarmed');
  await ctrl.speech;
  assert.ok(
    spoken.join(' ').includes('Gamma sentence'),
    'Ctrl+Shift+0 resumes reply even when stopped by another hotkey'
  );
});

test('Tier 3 #2: reply-chunk turn-streaming overlaps TTS with generation and respects TalkbackGate', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-stream-'));
  const spokenUnits = [];
  const createTray = () => {
    const e = new EventEmitter();
    return Object.assign(e, {
      ready: Promise.resolve(),
      update() {},
      failure() {},
      info() {},
      badge() {},
      setBadgeEnabled() {},
      close: async () => {}
    });
  };
  const createInput = () => {
    const e = new EventEmitter();
    return Object.assign(e, {
      ready: Promise.resolve({}),
      hotkeys: {},
      missing: [],
      request: async () => {},
      setPaused: () => true,
      close() {}
    });
  };
  const createAudio = () => {
    const e = new EventEmitter();
    return Object.assign(e, {
      probe: async () => {},
      cue: async () => {},
      tick: async () => {},
      playWav: async () => {},
      stopPlayback() {},
      close: async () => {}
    });
  };
  const engineFactory = () => ({
    warmup: async () => {},
    synthesize: async text => {
      spokenUnits.push(text);
      return [silenceWav(0.02)];
    },
    cancelSpeech() {},
    close() {}
  });

  const svc = await run(process.cwd(), {
    profile: dir,
    createTray,
    createInput,
    createAudio,
    engineFactory,
    updateCheck: false
  });
  t.after(async () => {
    await svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. Unowned turn (no talk-back dictation) rejects streamed chunks cleanly
  const unownedTurn = await client.turn('typed message', { profile: dir, agent: 'custom', sessionId: 's1' });
  const unownedRes = await client.speakChunk('Should not speak.', {
    profile: dir,
    agent: 'custom',
    sessionId: 's1',
    turnId: unownedTurn.turnId,
    final: true
  });
  assert.equal(unownedRes.accepted, false);
  assert.equal(unownedRes.reason, 'not_talkback');
  assert.equal(spokenUnits.length, 0);

  // 2. Talk-back owned turn streams sentence-by-sentence via createReplyStream()
  svc.gate.dictated('explain how streaming works');
  const ownedTurn = await client.turn('explain how streaming works', {
    profile: dir,
    agent: 'custom',
    sessionId: 's1'
  });
  assert.equal(ownedTurn.reason, 'match');

  const stream = client.createReplyStream({ profile: dir, agent: 'custom', sessionId: 's1', turnId: ownedTurn.turnId });
  await stream.push('First streamed sentence. ');
  await stream.push('Second streamed ');
  await stream.push('sentence.');
  const endRes = await stream.end();
  assert.equal(endRes.accepted, true);
  await svc.controller.speech;

  assert.ok(
    spokenUnits.some(u => u.includes('First streamed sentence')),
    'first chunk spoke immediately'
  );
  assert.ok(
    spokenUnits.some(u => u.includes('Second streamed sentence')),
    'second chunk spoke cleanly'
  );
  assert.equal(svc.controller.status().hasLastReply, true);
  assert.match(svc.controller.lastSpokenReply.raw, /First streamed sentence.*Second streamed sentence/);
});
