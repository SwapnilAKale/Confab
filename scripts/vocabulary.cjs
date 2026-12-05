'use strict';
// Read and save custom speech-to-text vocabulary in the profile's settings.json, as used by the tray's
// "Custom words" window (src/ui/dialogs.ps1).
//   node scripts/vocabulary.cjs get [--profile <dir>] [--json]
//   node scripts/vocabulary.cjs set --file <json> [--profile <dir>] [--json]
const fs = require('node:fs');
const profileApi = require('../src/pc/profile.cjs'),
  vocab = require('../src/asr-vocabulary.cjs'),
  ttsSettings = require('../src/tts-settings.cjs');
const ascii = text => text.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

const readRawSettings = profile => profileApi.readRaw(profile).raw;

function getVocabulary(profile = profileApi.profileDir()) {
  const raw = readRawSettings(profile);
  const current = vocab.resolve(raw.vocabulary);
  const pronunciations = ttsSettings.resolvePronunciations(raw.tts?.pronunciations);
  return { ...current, pronunciations, builtinCount: vocab.DEFAULT_TERMS.length };
}

function saveVocabulary(incoming, profile = profileApi.profileDir()) {
  fs.mkdirSync(profile, { recursive: true });
  const raw = readRawSettings(profile);
  const existing = vocab.resolve(raw.vocabulary);
  const next = vocab.resolve({
    enabled: incoming.enabled !== undefined ? incoming.enabled : existing.enabled,
    builtins: incoming.builtins !== undefined ? incoming.builtins : existing.builtins,
    boost: incoming.boost !== undefined ? incoming.boost : existing.boost,
    terms: incoming.terms !== undefined ? incoming.terms : existing.terms,
    replacements: incoming.replacements !== undefined ? incoming.replacements : existing.replacements
  });
  // Only the keys this window owns are written; updateSettings keeps the rest of the file (and a copy of a file
  // that could not be read).
  const patch = { vocabulary: next };
  let pronunciations = ttsSettings.resolvePronunciations(raw.tts?.pronunciations);
  if (incoming.pronunciations !== undefined) {
    const existingTts = ttsSettings.resolve(raw.tts);
    const nextTts = ttsSettings.resolve({ ...existingTts, pronunciations: incoming.pronunciations });
    pronunciations = ttsSettings.resolvePronunciations(nextTts.pronunciations);
    patch.tts = nextTts;
  }
  profileApi.updateSettings(profile, patch);
  return { ...next, pronunciations, builtinCount: vocab.DEFAULT_TERMS.length };
}

module.exports = { getVocabulary, saveVocabulary };

if (require.main === module) {
  const args = process.argv.slice(2),
    action = args[0],
    json = args.includes('--json');
  const opt = name => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : null;
  };
  const profile = opt('--profile') || profileApi.profileDir();
  const print = (value, text) => {
    if (json) process.stdout.write(ascii(JSON.stringify(value)) + '\n');
    else console.log(text);
  };
  try {
    if (action === 'get') {
      const v = getVocabulary(profile);
      print(
        v,
        'Enabled: ' +
          v.enabled +
          '\nBuilt-ins: ' +
          v.builtins +
          ' (' +
          v.builtinCount +
          ' terms)\nCustom terms (' +
          v.terms.length +
          '): ' +
          v.terms.join(', ')
      );
    } else if (action === 'set') {
      const file = opt('--file');
      if (!file) throw Error('Missing --file <json>');
      const payload = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const saved = saveVocabulary(payload, profile);
      print(
        { ok: true, vocabulary: saved },
        'Saved ' +
          saved.terms.length +
          ' custom term(s) and ' +
          Object.keys(saved.replacements).length +
          ' replacement(s).'
      );
    } else {
      console.error('Usage: node scripts/vocabulary.cjs get | set --file <json> [--profile <dir>] [--json]');
      process.exitCode = 2;
    }
  } catch (e) {
    if (json) process.stdout.write(ascii(JSON.stringify({ error: e.message })) + '\n');
    else console.error(e.message);
    process.exitCode = 1;
  }
}
