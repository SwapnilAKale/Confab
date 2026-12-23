'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto'),
  os = require('node:os');
function profileDir() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Confab', 'resident');
}
function initialize(dir = profileDir()) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'auth.json');
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, JSON.stringify({ token: crypto.randomBytes(32).toString('hex') }), {
        flag: 'wx',
        mode: 0o600
      });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  return connection(dir);
}
function connection(dir = profileDir()) {
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(auth.token)) return null;
    let endpoint;
    try {
      endpoint = JSON.parse(fs.readFileSync(path.join(dir, 'endpoint.json'), 'utf8'));
    } catch {}
    return { ...endpoint, token: auth.token };
  } catch {
    return null;
  }
}
// settings.json exactly as it is on disk. `error` is null when the file is fine or absent (a first run), and a short
// reason when it exists but cannot be used (empty or cut short by a crash, invalid JSON, not an object). Callers
// then run on defaults; updateSettings() keeps a copy of the unreadable file before writing a new one.
// A byte-order mark (Notepad, Windows PowerShell) is accepted.
function readRaw(dir = profileDir()) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  } catch (e) {
    return { raw: {}, error: e.code === 'ENOENT' ? null : 'it could not be opened (' + (e.code || e.message) + ')' };
  }
  try {
    const value = JSON.parse(text.replace(/^﻿/, ''));
    if (value && typeof value === 'object' && !Array.isArray(value)) return { raw: value, error: null };
    return { raw: {}, error: 'it is not a JSON object' };
  } catch {
    return { raw: {}, error: text.trim() ? 'it is not valid JSON' : 'it is empty' };
  }
}
function settings(dir = profileDir()) {
  const value = readRaw(dir).raw; // readMode: 'talkback' (default) or 'off'. A legacy readAloud:false means 'off'; the removed
  // 'all' mode, and anything unknown, means 'talkback'.
  const readMode =
    value.readMode === 'off' || (value.readMode === undefined && value.readAloud === false) ? 'off' : 'talkback';
  const hotkeys =
    value.hotkeys && typeof value.hotkeys === 'object' && !Array.isArray(value.hotkeys) ? value.hotkeys : undefined;
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const languageSettings = require('../language-settings.cjs');
  const language = languageSettings.resolve(value.language);
  const ttsSource = { ...obj(value.speech), ...obj(value.tts) };
  if (!ttsSource.voice && language !== languageSettings.DEFAULT_LANGUAGE) {
    ttsSource.voice = languageSettings.defaultVoice(language);
  }
  return {
    language,
    readMode,
    readAloud: readMode !== 'off',
    badge: value.badge !== false,
    checkUpdates: value.checkUpdates !== false,
    fullReply: value.fullReply === true,
    paused: value.paused === true,
    modelsIdleMs: Number.isFinite(value.modelsIdleMs)
      ? Math.max(1000, Math.min(604800000, value.modelsIdleMs))
      : 900000,
    spokenSentences:
      Number.isInteger(value.spokenSentences) && value.spokenSentences >= 0 ? Math.min(value.spokenSentences, 50) : 3,
    dateOrder: value.dateOrder === 'mdy' ? 'mdy' : 'dmy',
    spokenChars:
      Number.isInteger(value.spokenChars) && value.spokenChars >= 0 ? Math.min(value.spokenChars, 5000) : 400,
    vad: require('../vad-settings.cjs').resolve(value.vad),
    tts: require('../tts-settings.cjs').resolve(ttsSource),
    vocabulary: require('../asr-vocabulary.cjs').resolve(value.vocabulary),
    prompt: require('../prompt-settings.cjs').resolve(value.prompt),
    talkbackCapMs: Number.isFinite(value.talkbackCapMs)
      ? Math.max(600000, Math.min(86400000, value.talkbackCapMs))
      : 7200000,
    voiceInterrupt: value.voiceInterrupt !== false,
    speakerMode: value.speakerMode === true,
    muteTap: value.muteTap !== false,
    cameraMode: value.cameraMode === true,
    cameraPreview: value.cameraPreview !== false,
    ...(hotkeys ? { hotkeys } : {})
  };
}
// Writes the whole file through a temporary file that then replaces settings.json, so a crash or power loss during
// a save leaves either the old file or the new one, never half of one. Windows can refuse the replace for a moment
// while another program has the file open (an editor, a virus scanner, a tray window reading it): that is retried
// briefly, and as a last resort the file is written in place as before.
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function saveSettings(dir, value) {
  const file = path.join(dir, 'settings.json'),
    temp = file + '.' + process.pid + '.tmp',
    text = JSON.stringify(value, null, 2);
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        if (attempt >= 4) {
          fs.writeFileSync(file, text, { mode: 0o600 });
          return;
        }
        pause(20);
      }
    }
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {}
  }
}
const DAMAGED = 'settings.damaged.json';
// Changes only the keys in `patch` (undefined removes a key). The file is read again first, so everything else in
// it is kept: settings this caller does not manage (such as "speech"), and anything another process saved since
// this one started (the tray's Custom words and Voice windows). An unreadable file is copied to
// settings.damaged.json before a new one is written; if that copy fails, nothing is written.
function updateSettings(dir, patch) {
  fs.mkdirSync(dir, { recursive: true });
  const { raw, error } = readRaw(dir);
  if (error) fs.copyFileSync(path.join(dir, 'settings.json'), path.join(dir, DAMAGED));
  const next = { ...raw };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  saveSettings(dir, next);
  return next;
}
module.exports = { profileDir, initialize, connection, readRaw, settings, saveSettings, updateSettings, DAMAGED };
