'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  http = require('node:http');
const profileApi = require('./profile.cjs'),
  crypto = require('node:crypto');
// Constant-time bearer check.
function secureEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
const { PcController } = require('./controller.cjs'),
  { LazySpeechEngine } = require('./lazy-engine.cjs'),
  { TalkbackGate } = require('./talkback.cjs'),
  { UpdateChecker } = require('./update-check.cjs');
const {
  DIALOGS,
  openDialog,
  openReleaseUrl,
  startSelfUpdate,
  showUpdateMessage,
  restartResident
} = require('./resident-process.cjs');
const { createReplyRouter } = require('./resident-replies.cjs');
const ttsSettings = require('../tts-settings.cjs');
const promptSettings = require('../prompt-settings.cjs');
const languageSettings = require('../language-settings.cjs');
const models = require('../setup/models.cjs');
const { refinePrompt } = require('./prompt-refiner.cjs');
const VERSION = require('../../package.json').version;
const MODE_ACTIONS = { 'mode:talkback': 'talkback', 'mode:off': 'off' };
async function run(
  root,
  {
    profile = profileApi.profileDir(),
    createTray,
    createInput,
    createAudio,
    createCamera,
    engineFactory,
    idleMs,
    clock,
    holdMs = 2000,
    dialog = openDialog,
    openUrl = openReleaseUrl,
    installUpdate = startSelfUpdate,
    restartApp = restartResident,
    showMessage = showUpdateMessage,
    updateCheck
  } = {}
) {
  root = fs.realpathSync(root);
  profile = path.resolve(profile);
  const release = require('./single-instance.cjs').acquire(profile);
  if (!release) return null;
  // The service has no window either: keep hotkeys, audio and the badge off Windows' throttled slow cores (power.cjs).
  const powerThrottlingOff = require('../power.cjs').optOutOfPowerThrottling();
  // settingsError: why settings.json could not be read (defaults are then in use), or null.
  let token, settings, settingsError;
  try {
    ({ token } = profileApi.initialize(profile));
    settingsError = profileApi.readRaw(profile).error;
    settings = profileApi.settings(profile);
  } catch (error) {
    release();
    throw error;
  }
  if (idleMs !== undefined) settings.modelsIdleMs = idleMs;
  const descriptor = path.join(profile, 'endpoint.json'),
    draftDir = path.join(profile, 'drafts');
  let controller,
    server,
    timer,
    closing = false,
    engine,
    tray,
    input,
    audio,
    cameraPool = null,
    cameraPowerThrottlingOff = null,
    updates,
    checkingUpdate = false,
    updating = false;
  function checkInstalledLanguages() {
    try {
      const out = {};
      for (const l of languageSettings.LANGUAGES) out[l.id] = models.checkLanguage(root, l.id).installed;
      return out;
    } catch {
      return Object.fromEntries(languageSettings.LANGUAGES.map(l => [l.id, !l.optional]));
    }
  }
  let languagesInstalled = checkInstalledLanguages();
  // Talk-back: replies are spoken only for the turn sent with talk-back dictation (mode 'talkback'),
  // or never (mode 'off'). Prompt text stays in this gate's memory.
  // The cap clearing a forgotten talk-back is logged (no text), so a silent reply can be explained.
  const gate = new TalkbackGate({
    mode: settings.readMode,
    capMs: settings.talkbackCapMs,
    ...(clock ? { clock } : {}),
    onExpire: ({ pending, ageMs }) => logGate({ route: 'talkback', event: 'cap_cleared', detail: pending, ageMs })
  });
  const sweeper = setInterval(() => gate.sweep(), 60000);
  sweeper.unref();
  function logGate(entry) {
    try {
      const file = path.join(profile, 'requests.jsonl');
      fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
    } catch {}
  }
  async function close() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    clearInterval(sweeper);
    updates?.close();
    try {
      if (JSON.parse(fs.readFileSync(descriptor, 'utf8')).pid === process.pid) fs.unlinkSync(descriptor);
    } catch {}
    if (server) {
      server.closeAllConnections();
      await new Promise(r => server.close(r));
    }
    try {
      if (controller) await controller.close();
      else {
        input?.close();
        engine?.close();
        await audio?.close();
        await tray?.close();
      }
      await cameraPool?.close();
    } finally {
      release();
    }
  }
  // Saves only the named settings. The file is read again first (profile.cjs updateSettings), so settings the
  // service does not manage ("speech") and anything a tray window saved meanwhile (Custom words, Voice) are kept.
  function persist(...keys) {
    const patch = {};
    for (const key of keys) patch[key] = settings[key];
    if (keys.includes('readMode')) patch.readAloud = settings.readMode !== 'off';
    profileApi.updateSettings(profile, patch);
    settingsError = null;
  }
  // The voice settings as last saved: a tray window may have changed them (pronunciations) since this process read them.
  function latestTts() {
    return profileApi.readRaw(profile).error ? settings.tts : profileApi.settings(profile).tts;
  }
  function state() {
    return {
      pid: process.pid,
      version: VERSION,
      powerThrottlingOff,
      speechPowerThrottlingOff: engine?.power ?? null,
      cameraPowerThrottlingOff,
      phase: controller?.state || 'starting',
      models: engine?.state || 'unloaded',
      normalizerError: engine?.normalizerError || null,
      settingsError: settingsError || null,
      readMode: gate.mode,
      readAloud: gate.mode !== 'off',
      language: settings.language,
      languagesInstalled,
      tts: settings.tts,
      prompt: settings.prompt,
      badge: settings.badge,
      cameraMode: settings.cameraMode,
      cameraPreview: settings.cameraPreview,
      checkUpdates: settings.checkUpdates,
      checkingUpdate,
      updating,
      updateAvailable: updates?.available || null,
      fullReply: settings.fullReply,
      speakerMode: settings.speakerMode,
      talkback: gate.status().pending,
      hotkeys: input?.hotkeys
        ? Object.fromEntries(Object.entries(input.hotkeys).map(([action, key]) => [action, key.label]))
        : undefined,
      hotkeysUnavailable: (input?.missing || []).map(a => input.hotkeys?.[a]?.label || a),
      paused: settings.paused,
      modelsIdleMs: settings.modelsIdleMs,
      memory: process.memoryUsage(),
      ...controller?.status()
    };
  }
  // Spoken length: the opening (spokenSentences/spokenChars) by default; the whole reply when fullReply is on.
  function spokenLimits() {
    return settings.fullReply
      ? { sentences: 0, chars: 0, dateOrder: settings.dateOrder, language: settings.language }
      : {
          sentences: settings.spokenSentences,
          chars: settings.spokenChars,
          dateOrder: settings.dateOrder,
          language: settings.language
        };
  }
  function applyLanguage(langId, { tts: incomingTts } = {}) {
    const lang = languageSettings.resolve(langId);
    const currentTts = latestTts();
    const voice =
      incomingTts?.voice && languageSettings.isVoiceForLanguage(incomingTts.voice, lang)
        ? incomingTts.voice
        : languageSettings.preferredVoiceForLanguage(lang, currentTts.voice);
    const nextTts = ttsSettings.resolve({ ...currentTts, ...(incomingTts || {}), voice });
    const langChanged = lang !== settings.language;
    const ttsChanged = JSON.stringify(nextTts) !== JSON.stringify(settings.tts);
    settings.language = lang;
    settings.tts = nextTts;
    if (controller) controller.spoken = spokenLimits();
    if (ttsChanged) engine?.setTts?.(settings.tts);
    if (langChanged) engine?.reload?.();
    return { langChanged, ttsChanged };
  }
  function setMode(mode) {
    gate.setMode(mode);
    settings.readMode = mode;
    controller.setReadAloud(mode !== 'off');
  }
  async function control(action) {
    if (action === 'quit') {
      void close();
      return;
    }
    if (action === 'restart') {
      if (updating) return;
      try {
        restartApp(root, profile);
      } catch (error) {
        controller.failure('Could not restart Confab: ' + (error.message || 'unknown error'));
        return;
      }
      void close();
      return;
    }
    if (DIALOGS.includes(action)) {
      const syncVocabulary = () => {
        if (closing) return;
        const latest = profileApi.settings(profile);
        let changed = false;
        if (JSON.stringify(latest.vocabulary) !== JSON.stringify(settings.vocabulary)) {
          settings.vocabulary = latest.vocabulary;
          engine.reload?.();
          changed = true;
        }
        if (JSON.stringify(latest.tts) !== JSON.stringify(settings.tts)) {
          settings.tts = latest.tts;
          engine.setTts?.(settings.tts);
          changed = true;
        }
        if (changed) tray.update(state());
      };
      const syncTts = () => {
        if (closing) return;
        const next = profileApi.settings(profile).tts;
        if (JSON.stringify(next) !== JSON.stringify(settings.tts)) {
          settings.tts = next;
          engine.setTts?.(settings.tts);
          tray.update(state());
        }
      };
      const syncPrompt = () => {
        if (closing) return;
        const next = profileApi.settings(profile).prompt;
        if (JSON.stringify(next) !== JSON.stringify(settings.prompt)) {
          const toggled = next.enabled !== settings.prompt.enabled;
          settings.prompt = next;
          if (toggled)
            try {
              input.updateHotkeys?.(settings.hotkeys, { prompt: settings.prompt.enabled });
            } catch (error) {
              controller.failure(error.message || 'Could not update Prompt mode shortcut.');
            }
          tray.update(state());
        }
      };
      dialog(root, action, {
        profile,
        onExit:
          action === 'vocabulary'
            ? syncVocabulary
            : action === 'voice'
              ? syncTts
              : action === 'prompt'
                ? syncPrompt
                : action === 'language'
                  ? () => {
                      if (closing) return;
                      languagesInstalled = checkInstalledLanguages();
                      const latest = profileApi.settings(profile);
                      applyLanguage(latest.language, { tts: latest.tts });
                      tray.update(state());
                    }
                  : undefined
      });
      return;
    }
    if (action === 'openUpdate') {
      if (updates?.available?.url) openUrl(updates.available.url);
      return;
    }
    if (action === 'installUpdate') {
      const info = updates?.available;
      if (!info || updating) return;
      updating = true;
      tray.update({ ...state() });
      tray.info?.('Updating Confab to v' + info.version + '. Confab will restart automatically.');
      try {
        installUpdate(root, info, {
          onExit: code => {
            if (closing) return;
            updating = false;
            tray.update({ ...state() });
            if (code !== 0)
              controller.failure(
                'Could not update Confab to v' +
                  info.version +
                  '. Check your internet connection or see %TEMP%\\confab-update.log.'
              );
          }
        });
      } catch (error) {
        updating = false;
        tray.update({ ...state() });
        controller.failure('Could not start Confab update: ' + (error.message || 'unknown error'));
      }
      return;
    }
    if (action === 'checkNow') {
      if (checkingUpdate || updating || !updates) return;
      checkingUpdate = true;
      tray.update({ ...state() });
      try {
        const res = await updates.checkNow();
        if (closing) return;
        if (res?.status === 'update') {
          const msg =
            'Confab v' +
            res.update.version +
            ' is available.\n\nChoose Updates → Restart to update (v' +
            res.update.version +
            ') in the tray menu to install it.';
          showMessage('Confab Updates', msg, 'Information');
        } else if (res?.status === 'up-to-date') {
          const msg = 'Confab v' + VERSION + ' is up to date.';
          tray.info?.(msg);
          showMessage('Confab Updates', msg, 'Information');
        } else if (res?.status === 'error') {
          const msg = 'Could not check for updates. Check your internet connection.';
          controller.failure(msg);
          showMessage('Confab Updates', msg, 'Warning');
        }
      } finally {
        checkingUpdate = false;
        if (!closing) tray.update({ ...state() });
      }
      return;
    }
    // `changed`: the setting this action changed, the only one saved.
    let changed;
    if (MODE_ACTIONS[action]) {
      setMode(MODE_ACTIONS[action]);
      changed = 'readMode';
    } else if (action === 'readAloud') {
      setMode(gate.mode === 'off' ? 'talkback' : 'off');
      changed = 'readMode';
    } else if (action === 'mute') {
      controller.toggleMute();
      tray.update({ ...state() });
      return;
    } else if (action === 'replayLast') {
      controller.replayLast();
      tray.update({ ...state() });
      return;
    } else if (action === 'resumeLast') {
      controller.resumeStopped();
      tray.update({ ...state() });
      return;
    } else if (action === 'fullReply') {
      settings.fullReply = !settings.fullReply;
      controller.spoken = spokenLimits();
      changed = 'fullReply';
    } else if (action === 'speakerMode') {
      settings.speakerMode = !settings.speakerMode;
      controller.setSpeakerMode(settings.speakerMode);
      changed = 'speakerMode';
    } else if (action.startsWith('language:')) {
      const target = languageSettings.resolve(action.slice(9));
      languagesInstalled = checkInstalledLanguages();
      if (!languagesInstalled[target]) {
        dialog(root, 'language', {
          profile,
          onExit: () => {
            if (closing) return;
            languagesInstalled = checkInstalledLanguages();
            const latest = profileApi.settings(profile);
            applyLanguage(latest.language, { tts: latest.tts });
            tray.update(state());
          }
        });
        tray.update({ ...state() });
        return;
      }
      const { langChanged, ttsChanged } = applyLanguage(target);
      if (langChanged || ttsChanged) persist('language', 'tts');
      if (langChanged) tray.info?.('Switched language to ' + languageSettings.label(target) + '.');
    } else if (action.startsWith('voice:')) {
      settings.tts = ttsSettings.resolve({ ...latestTts(), voice: action.slice(6) });
      engine.setTts?.(settings.tts);
      changed = 'tts';
    } else if (action.startsWith('speed:')) {
      settings.tts = ttsSettings.resolve({ ...latestTts(), speed: Number(action.slice(6)) });
      engine.setTts?.(settings.tts);
      changed = 'tts';
    } else if (action === 'badge') {
      settings.badge = !settings.badge;
      tray.setBadgeEnabled?.(settings.badge);
      changed = 'badge';
    } else if (action === 'cameraMode') {
      settings.cameraMode = !settings.cameraMode;
      controller.setCameraMode?.(settings.cameraMode);
      if (!settings.cameraMode && cameraPool) {
        if (!cameraPool.active) {
          const pool = cameraPool;
          cameraPool = null;
          cameraPowerThrottlingOff = null;
          void pool.close();
        } else {
          cameraPool.resetPreview?.();
        }
      }
      changed = 'cameraMode';
    } else if (action === 'cameraPreview') {
      settings.cameraPreview = !settings.cameraPreview;
      cameraPool?.setPreview?.(settings.cameraPreview);
      changed = 'cameraPreview';
    } else if (action === 'checkUpdates') {
      settings.checkUpdates = !settings.checkUpdates;
      updates?.setEnabled(settings.checkUpdates);
      changed = 'checkUpdates';
    } else if (action === 'pause') {
      const paused = !settings.paused;
      await controller.setPaused(paused);
      settings.paused = controller.paused;
      changed = 'paused';
    }
    if (changed) persist(changed);
    tray.update({ ...state() });
  }
  try {
    tray = createTray ? createTray() : new (require('./windows-tray.cjs').WindowsTray)();
    await tray.ready;
    tray.on('failure', () => void close());
    tray.setBadgeEnabled?.(settings.badge);
    input = createInput
      ? createInput()
      : new (require('../input/windows-text.cjs').WindowsTextInput)({
          restoreClipboard: true,
          talkback: true,
          prompt: settings.prompt.enabled,
          partial: true,
          immediate: true,
          hotkeys: settings.hotkeys,
          muteTap: settings.muteTap !== false,
          accessibility: new (require('../input/lazy-accessibility.cjs').LazyAccessibility)()
        });
    audio = createAudio ? createAudio() : new (require('./audio-threads.cjs').ThreadedAudio)();
    engine = new LazySpeechEngine(
      engineFactory || (() => require('./engine-factory.cjs').makeEngine(root, { profile })),
      { idleMs: settings.modelsIdleMs, busy: () => !!controller?.capture || controller?.pendingReplies > 0 }
    );
    // Lazy camera factory: never requires camera modules or spawns a worker while cameraMode is off.
    const cameraFactory =
      createCamera ||
      (() => {
        if (!cameraPool) {
          const modelRoot = profileApi.readRaw(profile).raw?.speech?.modelRoot || null;
          cameraPool = require('./camera-session.cjs').createCameraPool(root, {
            modelRoot,
            idleMs: settings.modelsIdleMs,
            getPreview: () => settings.cameraPreview !== false,
            onPower: p => {
              cameraPowerThrottlingOff = p;
            }
          });
        }
        return cameraPool.createSession();
      });
    controller = new PcController({
      engine,
      audio,
      input,
      notify: tray,
      lazy: true,
      spoken: spokenLimits(),
      bargeIn: settings.voiceInterrupt !== false,
      cameraMode: settings.cameraMode === true,
      cameraFactory,
      speakerMode: settings.speakerMode === true,
      onTalkback: text => gate.dictated(text),
      onDisarm: () => gate.disarm(),
      refinePrompt: async (text, { signal, onStage } = {}) => {
        const snap = settings.prompt;
        try {
          const res = await refinePrompt(text, {
            settings: snap,
            apiKey: promptSettings.readApiKey(profile, snap.provider),
            vocabulary: settings.vocabulary,
            signal,
            onStage
          });
          return { ...res, provider: snap.provider, model: snap.model };
        } catch (error) {
          return { ok: false, error: error?.message || 'unknown error', provider: snap.provider, model: snap.model };
        }
      },
      saveDraft: text => {
        fs.mkdirSync(draftDir, { recursive: true });
        const name = require('node:crypto').createHash('sha256').update(text).digest('hex');
        fs.writeFileSync(path.join(draftDir, name + '.json'), JSON.stringify({ text, at: Date.now() }), {
          mode: 0o600
        });
      },
      clearDraft: text => {
        try {
          fs.unlinkSync(
            path.join(draftDir, require('node:crypto').createHash('sha256').update(text).digest('hex') + '.json')
          );
        } catch {}
      }
    });
    await controller.ready();
    controller.setReadAloud(gate.mode !== 'off');
    if (settings.paused) await controller.setPaused(true);
    // Defaults are in use because the file could not be read: say so instead of resetting silently. The file is left
    // as it is until a setting is changed, and is then kept as settings.damaged.json.
    if (settingsError)
      controller.failure(
        'Confab could not read settings.json (' +
          settingsError +
          '), so it is using default settings. Fix the file and restart Confab. If you change a setting first, the old file is kept as ' +
          profileApi.DAMAGED +
          '.'
      );
    input?.on?.('capture', () => cameraPool?.touchActivity?.());
    input?.on?.('voice', () => cameraPool?.touchActivity?.());
    let controls = Promise.resolve();
    tray.on('action', (action, seq) => {
      controls = controls
        .then(() => control(action))
        .catch(() => controller.failure('Tray action failed. Check Confab status.'))
        .finally(() => tray.actionDone?.(seq));
    });
    // Bounded request log and counters: status, reason, decision, agent, session/turn ids and time; for a turn that
    // missed a waiting talk-back, its similarity and the two lengths (match).
    // Never prompt or reply text, reply ids, or tokens.
    const requestLog = path.join(profile, 'requests.jsonl'),
      recent = [],
      counters = { total: 0, accepted: 0, rejected: 0, byReason: {} };
    let lastRejected = null;
    function record(entry) {
      entry = { at: new Date().toISOString(), ...entry };
      counters.total++;
      if (entry.accepted) counters.accepted++;
      else {
        counters.rejected++;
        counters.byReason[entry.reason] = (counters.byReason[entry.reason] || 0) + 1;
        lastRejected = entry;
      }
      recent.push(entry);
      while (recent.length > 100) recent.shift();
      try {
        try {
          if (fs.statSync(requestLog).size > 262144) fs.renameSync(requestLog, path.join(profile, 'requests.1.jsonl'));
        } catch {}
        fs.appendFileSync(requestLog, JSON.stringify(entry) + '\n', { mode: 0o600 });
      } catch {}
    }
    const respond = (res, code, value, meta = {}) => {
      record({
        route: meta.route || null,
        event: meta.event || null,
        agent: meta.agent || null,
        ...(meta.session !== undefined ? { session: meta.session } : {}),
        ...(meta.turn ? { turn: meta.turn } : {}),
        status: code,
        accepted: value.accepted === true,
        reason: value.reason,
        ...(value.detail ? { detail: value.detail } : {}),
        ...(meta.decision ? { decision: meta.decision } : {}),
        ...(meta.match ? { match: meta.match } : {})
      });
      res
        .writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify(value));
    };
    // Reply routing (held replies, candidates, streams): resident-replies.cjs.
    const { releaseHeld, finalReply, replyChunk, candidate, replyEnd } = createReplyRouter({
      gate,
      controller,
      record,
      spokenLimits,
      holdMs
    });
    const invalid = reason => Object.assign(Error(reason), { reason });
    const optionalId = (value, reason) => {
      if (value === undefined || value === null) return null;
      if (typeof value !== 'string' || !value || value.length > 200) throw invalid(reason);
      return value;
    };
    server = http.createServer(async (req, res) => {
      // Reject browser requests before authentication. No CORS and no browser endpoints.
      const route = ['/health', '/event', '/requests', '/tts-preview', '/tts-settings', '/language-settings'].includes(
        req.url
      )
        ? req.url
        : 'other';
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined || req.method === 'OPTIONS') {
        respond(res, 403, { accepted: false, reason: 'browser_request' }, { route });
        return;
      }
      if (req.headers.host !== '127.0.0.1:' + server.address().port) {
        respond(res, 403, { accepted: false, reason: 'bad_host' }, { route });
        return;
      }
      if (!secureEqual(req.headers.authorization, 'Bearer ' + token)) {
        respond(res, 403, { accepted: false, reason: 'unauthorized' }, { route });
        return;
      }
      if (req.method === 'GET' && req.url === '/health') {
        res
          .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(
            JSON.stringify({ ...state(), requests: { ...counters, byReason: { ...counters.byReason } }, lastRejected })
          );
        return;
      }
      if (req.method === 'GET' && req.url === '/requests') {
        res
          .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ requests: recent }));
        return;
      }
      if (
        req.method === 'POST' &&
        (req.url === '/tts-preview' || req.url === '/tts-settings' || req.url === '/language-settings')
      ) {
        try {
          req.setEncoding('utf8');
          let body = '';
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 16384) throw invalid('too_large');
          }
          let data = {};
          if (body.trim()) {
            try {
              data = JSON.parse(body.replace(/^\uFEFF/, ''));
            } catch {
              throw invalid('invalid_json');
            }
          }
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw invalid('invalid_request');
          if (req.url === '/language-settings') {
            if (data.forceUnload === true) {
              const busy =
                !!controller?.capture ||
                controller?.pendingReplies > 0 ||
                engine?.active > 0 ||
                engine?.loading ||
                engine?.loadingParts?.size > 0;
              if (busy) {
                res
                  .writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
                  .end(JSON.stringify({ ok: false, reason: 'busy' }));
                return;
              }
            }
            if (data.refreshOnly === true) {
              if (data.forceUnload === true) engine?.reload?.();
              languagesInstalled = checkInstalledLanguages();
              tray.update({ ...state() });
              res
                .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
                .end(JSON.stringify({ ok: true, language: settings.language, languagesInstalled }));
              return;
            }
            const target = languageSettings.resolve(data.language);
            languagesInstalled = checkInstalledLanguages();
            if (!languagesInstalled[target]) {
              res
                .writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
                .end(JSON.stringify({ ok: false, reason: 'models_missing', language: target }));
              return;
            }
            applyLanguage(target, { tts: data.tts });
            if (data.forceUnload === true) engine?.reload?.();
            persist('language', 'tts');
            tray.update({ ...state() });
            res
              .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              .end(JSON.stringify({ ok: true, language: settings.language, tts: settings.tts }));
            return;
          }
          if (req.url === '/tts-settings') {
            settings.tts = ttsSettings.resolve({ ...latestTts(), ...data });
            engine.setTts?.(settings.tts);
            persist('tts');
            tray.update({ ...state() });
            res
              .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              .end(JSON.stringify({ ok: true, tts: settings.tts }));
            return;
          }
          if (data.stop) {
            controller.previewVoice({ stop: true });
            res
              .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
              .end(JSON.stringify({ ok: true, stopped: true }));
            return;
          }
          const previewTts = ttsSettings.resolve({ ...settings.tts, ...data });
          const previewText =
            typeof data.text === 'string' && data.text.trim() ? data.text.trim().slice(0, 300) : undefined;
          controller.previewVoice({ text: previewText, tts: previewTts });
          res
            .writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ ok: true, tts: previewTts }));
        } catch (error) {
          res
            .writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ ok: false, reason: error.reason || 'invalid_request' }));
        }
        return;
      }
      if (req.method !== 'POST' || req.url !== '/event') {
        respond(res, 404, { accepted: false, reason: 'not_found' }, { route });
        return;
      }
      const meta = { route };
      try {
        // Decoded as one UTF-8 stream: a character whose bytes arrive in two chunks stays whole.
        req.setEncoding('utf8');
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 262144) throw invalid('too_large');
        }
        let data;
        try {
          data = JSON.parse(
            body.replace(/^\uFEFF/, '')
          ); /* Windows PowerShell adds a byte-order mark when $OutputEncoding is UTF-8 */
        } catch {
          throw invalid('invalid_json');
        }
        if (
          !data ||
          typeof data !== 'object' ||
          typeof data.agent !== 'string' ||
          !data.agent ||
          data.agent.length > 100 ||
          typeof data.sessionId !== 'string' ||
          data.sessionId.length > 200
        )
          throw invalid('invalid_identity');
        meta.agent = data.agent;
        meta.session = data.sessionId;
        meta.event = typeof data.event === 'string' ? data.event.slice(0, 20) : null;
        // 'prompt' is the previous name of 'turn' (no text, so it never matches a talk-back).
        if (!['reply', 'reply-chunk', 'reply-end', 'turn', 'prompt', 'detach'].includes(data.event))
          throw invalid('unknown_event');
        const turnId = optionalId(data.turnId, 'invalid_turn_id');
        if (turnId) meta.turn = turnId;
        if (
          data.event === 'turn' &&
          data.text !== undefined &&
          (typeof data.text !== 'string' || data.text.length > 60000)
        )
          throw invalid('invalid_text');
        if (data.event === 'reply' || data.event === 'reply-chunk') {
          if (typeof data.text !== 'string' || data.text.length > 60000) throw invalid('invalid_text');
          if (data.id === undefined || data.id === null || data.id === '') throw invalid('missing_id');
          optionalId(data.id, 'invalid_id');
        }
        if (settings.paused) {
          respond(res, 200, { accepted: false, reason: 'paused' }, meta);
          return;
        }
        const key = data.agent + ':' + data.sessionId;
        if (data.event === 'turn' || data.event === 'prompt') {
          const decision = gate.turn(key, turnId, data.event === 'turn' ? data.text : undefined);
          meta.decision = decision;
          if (gate.lastMismatch) meta.match = gate.lastMismatch;
          respond(res, 200, { accepted: true, reason: decision }, meta);
          if (decision === 'match') releaseHeld(key, turnId);
          return;
        }
        if (data.event === 'detach') {
          gate.detach(key);
          respond(res, 200, { accepted: true, reason: 'recorded' }, meta);
          return;
        }
        const answer = (code, value, m) => respond(res, code, value, m);
        if (data.event === 'reply-chunk') {
          replyChunk(key, turnId, data.text, data.id, data.final === true, meta, answer);
          return;
        }
        // Cursor reports every assistant message of a turn; only the last one before 'reply-end' is the answer.
        if (data.event === 'reply' && data.final === false) {
          candidate(key, turnId, data.text, data.id, meta, answer);
          return;
        }
        if (data.event === 'reply-end') {
          replyEnd(key, turnId, typeof data.status === 'string' ? data.status.slice(0, 20) : null, meta, answer);
          return;
        }
        finalReply(key, turnId, data.text, data.id, meta, answer);
      } catch (error) {
        respond(res, 400, { accepted: false, reason: error.reason || 'invalid_request' }, meta);
      }
    });
    server.requestTimeout = 1000;
    server.headersTimeout = 1000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, port: server.address().port, version: VERSION }), {
      mode: 0o600
    });
    if (updateCheck !== false) {
      updates = new UpdateChecker({
        profile,
        currentVersion: VERSION,
        enabled: settings.checkUpdates,
        ...(clock ? { clock } : {}),
        ...(updateCheck && typeof updateCheck === 'object' ? updateCheck : {}),
        onUpdate: info => {
          tray.update(state());
          if (info.notify)
            tray.info?.(
              'Confab v' + info.version + ' is available. Click Restart to update in the tray menu to install it.'
            );
        }
      });
      updates.start();
    }
    tray.update(state());
    let tick = 0;
    timer = setInterval(() => {
      if (controller.state !== 'idle' || controller.pendingReplies > 0) cameraPool?.touchActivity?.();
      tray.update(state());
      if (++tick % 15 === 0)
        try {
          input.retryHotkeys?.();
        } catch {}
    }, 1000);
    process.once('SIGINT', () => void close());
    process.once('SIGTERM', () => void close());
    return { close, controller, engine, tray, server, state, control, profile, gate, updates };
  } catch (e) {
    await close();
    throw e;
  }
}
if (require.main === module)
  run(process.argv[2], { profile: process.argv[3] || profileApi.profileDir() }).catch(e => {
    process.stderr.write('Confab resident failed: ' + e.message + '\n');
    process.exitCode = 1;
  });
module.exports = { run, VERSION, restartResident, startSelfUpdate };
