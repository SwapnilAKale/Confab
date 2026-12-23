'use strict';
// List, download, and switch Confab languages in settings.json, as used by the tray's
// "Language" window (src/ui/dialogs.ps1) and CLI.
//   node scripts/language.cjs list [--profile <dir>] [--json]
//   node scripts/language.cjs set <id> [--voice <voiceId>] [--profile <dir>] [--json]
//   node scripts/language.cjs download <id> [--profile <dir>] [--json]
//   node scripts/language.cjs use <id> [--voice <voiceId>] [--profile <dir>] [--json]
//   node scripts/language.cjs remove <id> [--profile <dir>] [--json]
const path = require('node:path');
const profileApi = require('../src/pc/profile.cjs');
const languageSettings = require('../src/language-settings.cjs');
const ttsSettings = require('../src/tts-settings.cjs');
const models = require('../src/setup/models.cjs');
const { postResident } = require('./voice.cjs');

const ROOT = path.resolve(__dirname, '..');
const ascii = text => text.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const mb = n => (n / 1048576).toFixed(0);

function listLanguages(root = ROOT, profile = profileApi.profileDir()) {
  const current = profileApi.settings(profile);
  const languages = languageSettings.LANGUAGES.map(lang => {
    const status = models.checkLanguage(root, lang.id);
    return {
      id: lang.id,
      name: lang.name,
      nativeName: lang.nativeName,
      description: lang.description,
      sttPack: lang.sttPack,
      asrVariant: lang.asrVariant,
      defaultVoice: lang.defaultVoice,
      voices: ttsSettings.voicesForLanguage(lang.id).map(v => ({ id: v.id, name: v.name, group: v.group })),
      optional: lang.optional,
      installed: status.installed,
      hasFiles: status.hasFiles,
      totalBytes: status.totalBytes,
      missingBytes: status.missingBytes,
      removableBytes: status.removableBytes,
      missingCount: status.missingCount,
      pieces: status.pieces.map(p => ({
        name: p.name,
        path: p.path,
        ok: p.ok,
        bytes: p.bytes,
        missingBytes: p.missingBytes
      }))
    };
  });
  return {
    active: current.language,
    tts: current.tts,
    languages
  };
}

function saveLanguageConfig(root, langId, { voice, profile = profileApi.profileDir() } = {}) {
  const lang = languageSettings.resolve(langId);
  const status = models.checkLanguage(root, lang);
  if (!status.installed) {
    return {
      ok: false,
      missingModels: true,
      language: lang,
      missingBytes: status.missingBytes,
      error: languageSettings.label(lang) + ' models are not downloaded yet.'
    };
  }
  const existing = profileApi.settings(profile);
  const targetVoice =
    voice && languageSettings.isVoiceForLanguage(voice, lang)
      ? voice
      : languageSettings.preferredVoiceForLanguage(lang, existing.tts.voice);
  const nextTts = ttsSettings.resolve({ ...existing.tts, voice: targetVoice });
  profileApi.updateSettings(profile, { language: lang, tts: nextTts });
  return { ok: true, language: lang, tts: nextTts };
}

async function downloadLanguage(root, langId, { progress = () => {}, log = () => {} } = {}) {
  const lang = languageSettings.resolve(langId);
  const report = await models.ensureLanguage(root, lang, { progress, log });
  const status = models.checkLanguage(root, lang);
  return { ok: status.installed, language: lang, installed: status.installed, report };
}

async function removeLanguagePack(root, langId, { profile = profileApi.profileDir() } = {}) {
  const lang = languageSettings.resolve(langId);
  const spec = languageSettings.spec(lang);
  if (!spec.optional) {
    return { ok: false, language: lang, error: 'Cannot remove the default language (' + spec.name + ').' };
  }
  const existing = profileApi.settings(profile);
  const wasActive = existing.language === lang;
  let switchedTo = null;
  let nextTts = existing.tts;
  if (wasActive) {
    switchedTo = languageSettings.DEFAULT_LANGUAGE;
    const voice = languageSettings.preferredVoiceForLanguage(switchedTo, existing.tts.voice);
    nextTts = ttsSettings.resolve({ ...existing.tts, voice });
    const pre = await postResident(
      '/language-settings',
      { language: switchedTo, tts: nextTts, forceUnload: true },
      profile
    );
    if (pre.reason === 'busy') {
      return {
        ok: false,
        busy: true,
        language: lang,
        error: 'Confab is currently dictating or speaking. Wait a moment and try again.'
      };
    }
    profileApi.updateSettings(profile, { language: switchedTo, tts: nextTts });
    if (pre.ok) await new Promise(r => setTimeout(r, 200));
  } else {
    const pre = await postResident('/language-settings', { refreshOnly: true, forceUnload: true }, profile);
    if (pre.reason === 'busy') {
      return {
        ok: false,
        busy: true,
        language: lang,
        error: 'Confab is currently dictating or speaking. Wait a moment and try again.'
      };
    }
    if (pre.ok) await new Promise(r => setTimeout(r, 200));
  }
  const res = models.removeLanguage(root, lang);
  const post = await postResident('/language-settings', { refreshOnly: true }, profile);
  return {
    ...res,
    switchedTo,
    tts: nextTts,
    live: post.ok === true
  };
}

module.exports = { listLanguages, saveLanguageConfig, downloadLanguage, removeLanguagePack };

if (require.main === module) {
  const args = process.argv.slice(2);
  const action = args[0];
  const json = args.includes('--json');
  const opt = name => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const profile = opt('--profile') || profileApi.profileDir();
  const root = opt('--root') ? path.resolve(opt('--root')) : ROOT;
  const voice = opt('--voice');
  const targetLang = args[1] && !args[1].startsWith('--') ? args[1] : opt('--language');
  const print = (value, text) => {
    if (json) process.stdout.write(ascii(JSON.stringify(value)) + '\n');
    else console.log(text);
  };
  const progressOut = line => {
    if (json) process.stderr.write(line + '\n');
    else console.log(line);
  };
  const progress = ({ label, done, total, final }) => {
    if (total < 1048576) return;
    const pct = total ? Math.floor((done * 100) / total) : 0;
    const line = label + ': ' + mb(done) + ' / ' + mb(total) + ' MB (' + pct + '%)';
    if (json) process.stderr.write(line + '\n');
    else if (process.stdout.isTTY) process.stdout.write('\r  ' + line.padEnd(76) + (final ? '\n' : ''));
    else if (final) console.log('  ' + line);
  };

  (async () => {
    if (action === 'list') {
      const data = listLanguages(root, profile);
      const lines = data.languages.map(
        l =>
          (l.id === data.active ? '* ' : '  ') +
          l.name +
          ' (' +
          l.id +
          '): ' +
          (l.installed ? 'installed' : 'not downloaded (~' + mb(l.missingBytes) + ' MB)')
      );
      print(data, lines.join('\n'));
      return;
    }
    if (action === 'download') {
      if (!targetLang) throw Error('Specify a language id (e.g. pt).');
      const res = await downloadLanguage(root, targetLang, { progress, log: progressOut });
      print(res, 'Downloaded and verified ' + languageSettings.label(res.language) + ' models.');
      return;
    }
    if (action === 'set' || action === 'use') {
      if (!targetLang) throw Error('Specify a language id (e.g. en or pt).');
      const lang = languageSettings.resolve(targetLang);
      if (action === 'use' && !models.checkLanguage(root, lang).installed) {
        await downloadLanguage(root, lang, { progress, log: progressOut });
      }
      const saved = saveLanguageConfig(root, lang, { voice: voice || undefined, profile });
      if (!saved.ok) {
        print(saved, saved.error);
        process.exitCode = 1;
        return;
      }
      const live = await postResident('/language-settings', { language: saved.language, tts: saved.tts }, profile);
      print(
        { ...saved, live: live.ok === true },
        'Switched language to ' + languageSettings.label(saved.language) + ' (voice: ' + saved.tts.voice + ').'
      );
      return;
    }
    if (action === 'remove') {
      if (!targetLang) throw Error('Specify a language id to remove (e.g. pt).');
      const res = await removeLanguagePack(root, targetLang, { profile });
      if (!res.ok) {
        print(res, res.error || 'Could not remove language.');
        process.exitCode = 1;
        return;
      }
      print(
        res,
        'Removed ' +
          languageSettings.label(res.language) +
          ' models (freed ~' +
          mb(res.freedBytes) +
          ' MB)' +
          (res.switchedTo ? ' and switched back to ' + languageSettings.label(res.switchedTo) : '') +
          '.'
      );
      return;
    }
    console.error(
      'Usage: node scripts/language.cjs list | download <id> | set <id> [--voice <id>] | use <id> [--voice <id>] | remove <id> [--profile <dir>] [--json]'
    );
    process.exitCode = 2;
  })().catch(e => {
    if (json) process.stdout.write(ascii(JSON.stringify({ ok: false, error: e.message })) + '\n');
    else console.error(e.message);
    process.exitCode = 1;
  });
}
