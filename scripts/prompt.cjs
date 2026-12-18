'use strict';
// Read, discover models, test, and save optional Prompt Engineering Mode settings for the tray's "Prompt mode..." window.
// API keys are stored separately in <profile>/prompt-auth.json (0600) and are never printed to stdout or written to settings.json.
//   node scripts/prompt.cjs get [--profile <dir>] [--json]
//   node scripts/prompt.cjs models --file <json> [--profile <dir>] [--json]
//   node scripts/prompt.cjs set --file <json> [--profile <dir>] [--json]
//   node scripts/prompt.cjs test --file <json> [--profile <dir>] [--json]
const fs = require('node:fs');
const profileApi = require('../src/pc/profile.cjs');
const promptSettings = require('../src/prompt-settings.cjs');
const { listModels, refinePrompt, describeModelQuality, TEST_SAMPLE } = require('../src/pc/prompt-refiner.cjs');

const ascii = text => text.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

function getPromptConfig(profile = profileApi.profileDir()) {
  const current = profileApi.settings(profile).prompt;
  const hasApiKeyByProvider = Object.fromEntries(
    promptSettings.PROVIDER_LIST.map(p => [p.id, promptSettings.hasApiKey(profile, p.id)])
  );
  const savedModelHint =
    current.provider !== 'none' && current.model ? describeModelQuality(current.provider, current.model) : null;
  return {
    prompt: current,
    providers: promptSettings.PROVIDER_LIST,
    hasApiKeyByProvider,
    savedModelHint,
    sampleText: TEST_SAMPLE
  };
}

function resolveCandidateApiKey(incoming, provider, profile) {
  const enteredKey = typeof incoming?.apiKey === 'string' ? incoming.apiKey.trim() : '';
  return enteredKey || (incoming?.clearApiKey ? '' : promptSettings.readApiKey(profile, provider));
}

function savePromptConfig(incoming, profile = profileApi.profileDir()) {
  fs.mkdirSync(profile, { recursive: true });
  const raw = profileApi.readRaw(profile).raw;
  const prev = raw.prompt && typeof raw.prompt === 'object' && !Array.isArray(raw.prompt) ? raw.prompt : {};
  const merged =
    incoming && typeof incoming === 'object'
      ? {
          ...(prev.reviewPass !== undefined && incoming.reviewPass === undefined
            ? { reviewPass: prev.reviewPass }
            : {}),
          ...incoming
        }
      : incoming;
  const explicitModel = typeof incoming?.model === 'string' ? incoming.model.trim() : '';
  const resolved = promptSettings.resolve(merged);
  if (incoming && typeof incoming === 'object') {
    if (incoming.clearApiKey === true && resolved.provider !== 'none') {
      promptSettings.writeApiKey(profile, resolved.provider, '');
    } else if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim() && resolved.provider !== 'none') {
      promptSettings.writeApiKey(profile, resolved.provider, incoming.apiKey.trim());
    }
  }
  const spec = promptSettings.PROVIDERS[resolved.provider];
  const hasKey = resolved.provider !== 'none' && promptSettings.hasApiKey(profile, resolved.provider);
  if (resolved.enabled && spec?.needsKey && !hasKey) {
    throw Error(`${spec.label} requires an API key before enabling Prompt mode.`);
  }
  if (resolved.enabled && !explicitModel && !resolved.model) {
    throw Error('Click "Connect & load models" and select a model before saving.');
  }
  profileApi.updateSettings(profile, { prompt: resolved });
  return { prompt: resolved, hasApiKey: hasKey };
}

async function listPromptModels(incoming, profile = profileApi.profileDir(), { fetchImpl } = {}) {
  const candidate = promptSettings.resolve({ ...incoming, enabled: true });
  if (candidate.provider === 'none') {
    return { ok: false, models: [], error: 'Choose a provider first.' };
  }
  const enteredKey = typeof incoming?.apiKey === 'string' ? incoming.apiKey.trim() : '';
  const apiKey = resolveCandidateApiKey(incoming, candidate.provider, profile);
  const res = await listModels({
    settings: candidate,
    apiKey,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  // Persist a newly entered key as soon as the provider verifies it, so it is never lost if the user switches tabs or forgets Save.
  if (res.ok && enteredKey) {
    promptSettings.writeApiKey(profile, candidate.provider, enteredKey);
    return { ...res, keySaved: true };
  }
  return res;
}

async function testPromptConfig(incoming, profile = profileApi.profileDir(), { fetchImpl } = {}) {
  const candidate = promptSettings.resolve({ ...incoming, enabled: true });
  if (candidate.provider === 'none') {
    return { ok: false, error: 'Choose a provider first.' };
  }
  const enteredKey = typeof incoming?.apiKey === 'string' ? incoming.apiKey.trim() : '';
  const apiKey = resolveCandidateApiKey(incoming, candidate.provider, profile);
  const vocabulary = profileApi.settings(profile).vocabulary;
  const res = await refinePrompt(TEST_SAMPLE, {
    settings: candidate,
    apiKey,
    vocabulary,
    ...(fetchImpl ? { fetchImpl } : {})
  });
  if (res.ok && enteredKey) {
    promptSettings.writeApiKey(profile, candidate.provider, enteredKey);
    return { ...res, keySaved: true };
  }
  return res;
}

module.exports = { getPromptConfig, savePromptConfig, listPromptModels, testPromptConfig };

if (require.main === module) {
  const args = process.argv.slice(2);
  const action = args[0];
  const json = args.includes('--json');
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
      const cfg = getPromptConfig(profile);
      print(
        cfg,
        'Prompt mode: ' +
          promptSettings.statusLabel(cfg.prompt) +
          (cfg.prompt.model ? ' (' + cfg.prompt.model + ')' : '')
      );
      return;
    }
    if (action === 'set' || action === 'test' || action === 'models') {
      const file = opt('--file');
      if (!file) throw Error('Expected --file <path> with JSON payload.');
      const payload = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (action === 'set') {
        const saved = savePromptConfig(payload, profile);
        print({ ok: true, ...saved }, 'Saved Prompt mode: ' + promptSettings.statusLabel(saved.prompt));
        return;
      }
      if (action === 'models') {
        const res = await listPromptModels(payload, profile);
        print(
          res,
          res.ok
            ? `Found ${res.models.length} model(s) (${res.ms} ms):\n${res.models.join('\n')}`
            : `Could not load models: ${res.error}`
        );
        if (!res.ok) process.exitCode = 1;
        return;
      }
      const res = await testPromptConfig(payload, profile);
      print(res, res.ok ? `OK (${res.ms} ms):\n${res.text}` : `Test failed: ${res.error}`);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    console.error(
      'Usage: node scripts/prompt.cjs get | models --file <json> | set --file <json> | test --file <json> [--profile <dir>] [--json]'
    );
    process.exitCode = 2;
  })().catch(e => {
    if (json) process.stdout.write(ascii(JSON.stringify({ ok: false, error: e.message })) + '\n');
    else console.error(e.message);
    process.exitCode = 1;
  });
}
