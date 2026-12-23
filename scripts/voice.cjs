'use strict';
// Read, preview, and save TTS voice/speed settings in the profile's settings.json, as used by the tray's
// "Voice" window (src/ui/dialogs.ps1).
//   node scripts/voice.cjs get [--profile <dir>] [--json]
//   node scripts/voice.cjs set [--voice <id>] [--speed <n>] [--profile <dir>] [--json]
//   node scripts/voice.cjs preview --voice <id> [--speed <n>] [--stop] [--profile <dir>] [--json]
const http = require('node:http');
const profileApi = require('../src/pc/profile.cjs');
const ttsSettings = require('../src/tts-settings.cjs');
const languageSettings = require('../src/language-settings.cjs');

const SAMPLE_TEXT = languageSettings.sampleText('en');
const ascii = text => text.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

function getVoiceConfig(profile = profileApi.profileDir()) {
  const s = profileApi.settings(profile);
  const language = languageSettings.resolve(s.language);
  const current = s.tts;
  const voices = ttsSettings.voicesForLanguage(language);
  return {
    language,
    languageName: languageSettings.label(language),
    tts: current,
    voices,
    allVoices: ttsSettings.ALL_VOICES,
    speeds: ttsSettings.SPEEDS,
    sampleText: languageSettings.sampleText(language)
  };
}

function saveVoiceConfig(incoming, profile = profileApi.profileDir()) {
  const existing = profileApi.settings(profile).tts;
  const merged = { ...existing };
  if (incoming.voice !== undefined) {
    merged.voice = incoming.voice;
    delete merged.sid;
  }
  if (incoming.sid !== undefined && incoming.voice === undefined) {
    merged.sid = incoming.sid;
    delete merged.voice;
  }
  if (incoming.speed !== undefined) merged.speed = Number(incoming.speed);
  if (incoming.silenceScale !== undefined) merged.silenceScale = Number(incoming.silenceScale);
  const next = ttsSettings.resolve(merged);
  // Only "tts" is written; updateSettings keeps the rest of the file (and a copy of a file that could not be read).
  profileApi.updateSettings(profile, { tts: next });
  return next;
}

function postResident(route, payload, profile = profileApi.profileDir(), timeoutMs = 4000) {
  const link = profileApi.connection(profile);
  if (!link || !link.port || !link.token) return Promise.resolve({ ok: false, reason: 'unavailable' });
  const body = JSON.stringify(payload || {});
  return new Promise(resolve => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: link.port,
        path: route,
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + link.token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body)
        },
        timeout: timeoutMs
      },
      res => {
        let out = '';
        res.on('data', d => {
          out += d;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, ...JSON.parse(out) });
          } catch {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'timeout' });
    });
    req.on('error', () => resolve({ ok: false, reason: 'unavailable' }));
    req.end(body);
  });
}

async function previewVoice({ voice, speed, stop = false, text }, profile = profileApi.profileDir()) {
  if (stop) {
    return postResident('/tts-preview', { stop: true }, profile);
  }
  const current = profileApi.settings(profile).tts;
  const target = ttsSettings.resolve({
    ...current,
    ...(voice !== undefined ? { voice } : {}),
    ...(speed !== undefined ? { speed: Number(speed) } : {})
  });
  const voiceLang = ttsSettings.voiceSpec(target.voice).language || 'en';
  const sample = text !== undefined ? text : languageSettings.sampleText(voiceLang);
  return postResident('/tts-preview', { voice: target.voice, speed: target.speed, text: sample }, profile);
}

module.exports = { SAMPLE_TEXT, getVoiceConfig, saveVoiceConfig, postResident, previewVoice };

if (require.main === module) {
  const args = process.argv.slice(2);
  const action = args[0];
  const json = args.includes('--json');
  const stop = args.includes('--stop');
  const opt = name => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const profile = opt('--profile') || profileApi.profileDir();
  const print = (value, text) => {
    if (json) process.stdout.write(ascii(JSON.stringify(value)) + '\n');
    else console.log(text);
  };

  (async () => {
    if (action === 'get') {
      const cfg = getVoiceConfig(profile);
      print(cfg, 'Voice: ' + cfg.tts.voice + '\nSpeed: ' + ttsSettings.speedLabel(cfg.tts.speed));
      return;
    }
    if (action === 'set') {
      const voice = opt('--voice');
      const speedRaw = opt('--speed');
      const patch = {};
      if (voice) patch.voice = voice;
      if (speedRaw !== null) patch.speed = Number(speedRaw);
      const saved = saveVoiceConfig(patch, profile);
      const live = await postResident('/tts-settings', saved, profile);
      print(
        { ok: true, tts: saved, live: live.ok === true },
        'Saved voice ' + saved.voice + ' at ' + ttsSettings.speedLabel(saved.speed) + '.'
      );
      return;
    }
    if (action === 'preview') {
      const voice = opt('--voice');
      const speedRaw = opt('--speed');
      const res = await previewVoice(
        {
          voice: voice || undefined,
          speed: speedRaw !== null ? Number(speedRaw) : undefined,
          stop
        },
        profile
      );
      if (!res.ok) {
        print(
          {
            ok: false,
            error: res.reason === 'unavailable' ? 'Confab service is not running.' : res.reason || 'Preview failed.'
          },
          'Preview failed.'
        );
        process.exitCode = 1;
        return;
      }
      print(res, stop ? 'Stopped.' : 'Playing preview.');
      return;
    }
    console.error(
      'Usage: node scripts/voice.cjs get | set [--voice <id>] [--speed <n>] | preview --voice <id> [--speed <n>] [--stop] [--profile <dir>] [--json]'
    );
    process.exitCode = 2;
  })().catch(e => {
    if (json) process.stdout.write(ascii(JSON.stringify({ error: e.message })) + '\n');
    else console.error(e.message);
    process.exitCode = 1;
  });
}
