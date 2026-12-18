'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const promptSettings = require('../src/prompt-settings.cjs');
const promptRefiner = require('../src/pc/prompt-refiner.cjs');
const {
  listModels,
  refinePrompt,
  buildSystemPrompt,
  buildReviewSystemPrompt,
  cleanOutput,
  describeModelQuality,
  sortCloudModels,
  findPromptLeak,
  hasPromptLeak,
  parseReviewOutput,
  MAX_OUTPUT_TOKENS,
  MAX_GEMINI_OUTPUT_TOKENS,
  MAX_REVIEW_OUTPUT_TOKENS,
  REVIEW_SYSTEM_PROMPT,
  TEST_SAMPLE
} = promptRefiner;
const { parseHotkeys } = require('../src/input/hotkeys.cjs');
const { WindowsTextInput } = require('../src/input/windows-text.cjs');
const { PcController } = require('../src/pc/controller.cjs');
const { describe } = require('../src/pc/windows-badge-native.cjs');
const { actionForMenuId, shouldKeepMenuOpen, hotkeyRows } = require('../src/pc/windows-tray-native.cjs');
const profileApi = require('../src/pc/profile.cjs');
const promptCli = require('../scripts/prompt.cjs');

test('prompt-settings exposes only the 3 cloud BYOK providers, stays off by default, enforces HTTPS, and isolates keys', () => {
  assert.deepEqual(
    promptSettings.PROVIDER_LIST.map(p => p.id),
    ['gemini', 'openai', 'anthropic']
  );
  assert.equal('ollama' in promptSettings.PROVIDERS, false, 'local Ollama provider must not be exposed');
  assert.equal('local' in promptSettings.PROVIDERS, false, 'local OpenAI-compatible provider must not be exposed');

  assert.deepEqual(promptSettings.resolve(), {
    enabled: false,
    provider: 'none',
    model: '',
    baseUrl: '',
    timeoutMs: 30000,
    extraInstructions: '',
    reviewPass: false
  });
  assert.equal(promptSettings.resolve({ reviewPass: true }).reviewPass, true);
  assert.equal(promptSettings.statusLabel(), 'Off');
  assert.equal(promptSettings.isConfigured({ enabled: true, provider: 'none' }), false);

  // Legacy/removed local providers safely fall back to disabled 'none'
  const legacyLocal = promptSettings.resolve({ enabled: true, provider: 'ollama', model: 'qwen3.5:9b' });
  assert.equal(legacyLocal.provider, 'none');
  assert.equal(legacyLocal.enabled, false);

  // Cloud providers enforce official HTTPS host
  const badCloud = promptSettings.resolve({
    enabled: true,
    provider: 'gemini',
    baseUrl: 'https://evil.example.com/v1'
  });
  assert.equal(badCloud.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(promptSettings.isConfigured(badCloud, ''), false, 'cloud provider requires an API key');
  assert.equal(promptSettings.isConfigured(badCloud, 'AIzaTestSecretKey12345'), true);

  // Separate prompt-auth.json key storage (atomic, crash-safe, vault-backed recovery, never inside settings.json)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-prompt-auth-'));
  try {
    const memVault = new Map();
    const vault = {
      read: p => memVault.get(p) || '',
      write: (p, k) => {
        memVault.set(p, k);
        return true;
      },
      remove: p => memVault.delete(p)
    };
    assert.equal(promptSettings.hasApiKey(dir, 'openai', { vault }), false);
    promptSettings.writeApiKey(dir, 'openai', 'sk-test-1234567890', { vault });
    assert.equal(promptSettings.hasApiKey(dir, 'openai', { vault }), true);
    assert.equal(promptSettings.readApiKey(dir, 'openai', { vault }), 'sk-test-1234567890');
    assert.equal(memVault.get('openai'), 'sk-test-1234567890', 'also backed up to credential vault');

    // If prompt-auth.json is wiped/missing, readApiKey recovers automatically from the vault and restores the file
    fs.unlinkSync(promptSettings.authFilePath(dir));
    assert.equal(fs.existsSync(promptSettings.authFilePath(dir)), false);
    assert.equal(promptSettings.readApiKey(dir, 'openai', { vault }), 'sk-test-1234567890');
    assert.equal(fs.existsSync(promptSettings.authFilePath(dir)), true, 'restores prompt-auth.json from vault');

    // Corrupted prompt-auth.json is backed up as prompt-auth.damaged.json before overwriting
    fs.writeFileSync(promptSettings.authFilePath(dir), '{"openai":', 'utf8');
    promptSettings.writeApiKey(dir, 'anthropic', 'sk-ant-valid-999999', { vault });
    assert.equal(fs.existsSync(path.join(dir, promptSettings.DAMAGED_AUTH_FILE)), true);
    assert.equal(promptSettings.readApiKey(dir, 'anthropic', { vault }), 'sk-ant-valid-999999');

    // Explicit clear removes from both prompt-auth.json and the vault
    promptSettings.writeApiKey(dir, 'anthropic', '', { vault });
    promptSettings.writeApiKey(dir, 'openai', '', { vault });
    assert.equal(promptSettings.hasApiKey(dir, 'anthropic', { vault }), false);
    assert.equal(promptSettings.hasApiKey(dir, 'openai', { vault }), false);
    assert.equal(memVault.size, 0);
    assert.equal(fs.existsSync(promptSettings.authFilePath(dir)), false, 'empty auth file is removed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Error sanitization strips keys & bearer tokens
  const cleanErr = promptSettings.sanitizeError('Auth failed for Bearer sk-abc123456789 and AIzaSyTestKey1234567890', [
    'my-custom-secret'
  ]);
  assert.ok(!cleanErr.includes('sk-abc123456789'));
  assert.ok(!cleanErr.includes('AIzaSyTestKey1234567890'));

  // Plain-English network error formatting
  const dnsErr = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })
  });
  assert.match(promptSettings.formatNetworkError(dnsErr, { provider: 'gemini' }), /check your internet connection/i);
});

test('listModels filters unsuitable models, sorts flagship models first, and distinguishes #1 recommended, good alternatives, older versions, and warnings', async () => {
  // 1. Anthropic: pins latest Opus (#1 Recommended), Fable (Frontier), Sonnet (Fast) at top, then older versions newest-first, Haiku/legacy last
  const ant = await listModels({
    settings: { provider: 'anthropic' },
    apiKey: 'sk-ant-test-1234',
    fetchImpl: async (url, init) => {
      assert.equal(init.headers['x-api-key'], 'sk-ant-test-1234');
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: 'claude-2.1' },
            { id: 'claude-haiku-4-5-20251001' },
            { id: 'claude-haiku-5-5' },
            { id: 'claude-fable-5' },
            { id: 'claude-fable-5-1' },
            { id: 'claude-fable-5-2' },
            { id: 'claude-opus-4-5-20251101' },
            { id: 'claude-opus-4-6' },
            { id: 'claude-opus-5' },
            { id: 'claude-opus-5-5' },
            { id: 'claude-sonnet-4-6' },
            { id: 'claude-sonnet-5' },
            { id: 'claude-sonnet-5-5' },
            { id: 'claude-3-5-sonnet-20241022' }
          ]
        })
      };
    }
  });
  assert.equal(ant.ok, true);
  assert.equal(ant.recommendedModel, 'claude-opus-5-5');
  assert.deepEqual(ant.models, [
    'claude-opus-5-5',
    'claude-fable-5-2',
    'claude-sonnet-5-5',
    'claude-fable-5-1',
    'claude-opus-5',
    'claude-fable-5',
    'claude-sonnet-5',
    'claude-opus-4-6',
    'claude-sonnet-4-6',
    'claude-opus-4-5-20251101',
    'claude-3-5-sonnet-20241022',
    'claude-haiku-5-5',
    'claude-haiku-4-5-20251001'
  ]);
  // Only ONE model gets green 'best' / [Recommended]
  assert.deepEqual(
    ant.models.filter(m => ant.modelHints[m].level === 'best'),
    ['claude-opus-5-5']
  );
  assert.equal(ant.modelHints['claude-opus-5-5'].badge, 'Recommended');
  assert.equal(ant.modelHints['claude-fable-5-2'].level, 'good');
  assert.equal(ant.modelHints['claude-fable-5-2'].badge, 'Frontier');
  assert.match(ant.modelHints['claude-fable-5-2'].note, /claude-opus-5-5/);
  assert.equal(ant.modelHints['claude-sonnet-5-5'].level, 'good');
  assert.equal(ant.modelHints['claude-sonnet-5-5'].badge, 'Fast');
  assert.match(ant.modelHints['claude-sonnet-5-5'].note, /claude-opus-5-5/);
  // Older versions are NOT green — they show gray 'ok' and name the recommended model
  assert.equal(ant.modelHints['claude-opus-5'].level, 'ok');
  assert.equal(ant.modelHints['claude-opus-5'].badge, '');
  assert.match(ant.modelHints['claude-opus-5'].note, /older version.*claude-opus-5-5/i);
  assert.equal(ant.modelHints['claude-sonnet-4-6'].level, 'ok');
  assert.equal(ant.modelHints['claude-fable-5-1'].level, 'ok');
  // Haiku and legacy 3.x are warned with [Not recommended] naming the top pick
  assert.equal(ant.modelHints['claude-haiku-5-5'].level, 'warn');
  assert.equal(ant.modelHints['claude-haiku-5-5'].badge, 'Not recommended');
  assert.match(ant.modelHints['claude-haiku-5-5'].note, /Not recommended/i);
  assert.match(ant.modelHints['claude-haiku-5-5'].note, /claude-opus-5-5/);
  assert.equal(ant.modelHints['claude-3-5-sonnet-20241022'].level, 'warn');
  assert.match(ant.modelHints['claude-3-5-sonnet-20241022'].note, /claude-opus-5-5/);

  // 2. OpenAI: drops embeddings/audio/gpt-3.5/deep-research; newest full GPT is the single green 'best' pick; older GPT is gray 'ok'; mini/nano/o-series warned
  const oai = await listModels({
    settings: { provider: 'openai' },
    apiKey: 'sk-test-123456',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        data: [
          { id: 'whisper-1' },
          { id: 'text-embedding-3-small' },
          { id: 'gpt-3.5-turbo' },
          { id: 'o3-deep-research' },
          { id: 'o3' },
          { id: 'gpt-5-nano' },
          { id: 'gpt-4.1-mini' },
          { id: 'gpt-4o' },
          { id: 'gpt-4.1' },
          { id: 'gpt-5.2' },
          { id: 'gpt-5.5' }
        ]
      })
    })
  });
  assert.equal(oai.ok, true);
  assert.equal(oai.recommendedModel, 'gpt-5.5');
  assert.deepEqual(oai.models, ['gpt-5.5', 'gpt-5.2', 'gpt-4.1', 'gpt-4o', 'gpt-5-nano', 'gpt-4.1-mini', 'o3']);
  assert.deepEqual(
    oai.models.filter(m => oai.modelHints[m].level === 'best'),
    ['gpt-5.5']
  );
  assert.equal(oai.modelHints['gpt-5.5'].badge, 'Recommended');
  assert.equal(oai.modelHints['gpt-5.2'].level, 'ok');
  assert.match(oai.modelHints['gpt-5.2'].note, /older version.*gpt-5\.5/i);
  assert.equal(oai.modelHints['gpt-4.1'].level, 'ok');
  assert.equal(oai.modelHints['gpt-4o'].level, 'ok');
  assert.equal(oai.modelHints['gpt-5-nano'].level, 'warn');
  assert.equal(oai.modelHints['gpt-5-nano'].badge, 'Not recommended');
  assert.match(oai.modelHints['gpt-5-nano'].note, /gpt-5\.5/);
  assert.equal(oai.modelHints['gpt-4.1-mini'].level, 'warn');
  assert.equal(oai.modelHints['o3'].level, 'warn');
  assert.match(oai.modelHints['o3'].note, /thinking delay/i);

  // 3. Gemini: drops embeddings/imagen/image/live/tts/1.5; supports Gemini 4 Carbon/Neon/Hydrogen + 3.x/2.5 Pro/Flash
  const gem = await listModels({
    settings: { provider: 'gemini' },
    apiKey: 'AIzaTestKey1234567890',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
      assert.equal(init.headers['x-goog-api-key'], 'AIzaTestKey1234567890');
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
            { name: 'models/gemini-1.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4-live', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3-pro-image', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent'] }
          ]
        })
      };
    }
  });
  assert.equal(gem.ok, true);
  assert.equal(gem.recommendedModel, 'gemini-4-carbon');
  assert.deepEqual(gem.models, [
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash'
  ]);
  assert.deepEqual(
    gem.models.filter(m => gem.modelHints[m].level === 'best'),
    ['gemini-4-carbon']
  );
  assert.equal(gem.modelHints['gemini-4-carbon'].badge, 'Recommended');
  assert.equal(gem.modelHints['gemini-4-hydrogen'].level, 'good');
  assert.equal(gem.modelHints['gemini-4-hydrogen'].badge, 'Fast');
  assert.match(gem.modelHints['gemini-4-hydrogen'].note, /gemini-4-carbon/);
  assert.equal(gem.modelHints['gemini-2.5-pro'].level, 'ok');
  assert.match(gem.modelHints['gemini-2.5-pro'].note, /older version.*gemini-4-carbon/i);
  assert.equal(gem.modelHints['gemini-2.5-flash-lite'].level, 'warn');
  assert.match(gem.modelHints['gemini-2.5-flash-lite'].note, /Not recommended.*gemini-4-carbon/i);
  assert.equal(gem.modelHints['gemini-2.0-flash'].level, 'warn');

  // Offline fallback guidance when called without a loaded model list
  assert.equal(describeModelQuality('anthropic', 'claude-haiku-5-5').level, 'warn');
  assert.match(describeModelQuality('anthropic', 'claude-haiku-5-5').note, /Claude Opus or Sonnet/);
  assert.equal(describeModelQuality('openai', 'gpt-4.1-mini').level, 'warn');
  assert.match(describeModelQuality('openai', 'gpt-4.1-mini').note, /GPT-5 or GPT-4\.1/);
  assert.equal(describeModelQuality('gemini', 'gemini-2.5-flash-lite').level, 'warn');
  assert.match(describeModelQuality('gemini', 'gemini-2.5-flash-lite').note, /latest Gemini Pro/i);

  // sortCloudModels puts clean aliases before dated snapshots
  assert.deepEqual(sortCloudModels('anthropic', ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5']), [
    'claude-sonnet-4-5',
    'claude-sonnet-4-5-20250929'
  ]);
});

test('prompt-refiner formats OpenAI, Gemini, and Anthropic requests, cleans output, detects leaks/truncation, and handles errors/aborts', async () => {
  // Vocabulary hints include built-in terms via effectiveTerms() even with no custom terms
  const defaultSys = buildSystemPrompt({ vocabulary: { enabled: true } });
  assert.match(defaultSys, /Kubernetes/);
  assert.match(defaultSys, /kubectl/);
  assert.match(defaultSys, /pytest/);
  assert.match(defaultSys, /UUID/, 'late built-in terms past index 80 are preserved');

  const disabledVocabSys = buildSystemPrompt({ vocabulary: { enabled: false } });
  assert.doesNotMatch(disabledVocabSys, /Known vocabulary and technical terms/);

  const sys = buildSystemPrompt({
    vocabulary: {
      enabled: true,
      terms: ['Confab', 'KubeVirt'],
      replacements: { 'q bert': 'KubeVirt', 'argo sea dee': 'ArgoCD' }
    },
    extraInstructions: 'Keep prompts concise.'
  });
  assert.match(sys, /Confab/);
  assert.match(sys, /KubeVirt/);
  assert.match(sys, /ArgoCD/);
  assert.match(sys, /Keep prompts concise\./);
  assert.match(sys, /<example_1>/);
  assert.match(sys, /<example_4>/);
  assert.match(sys, /Write figures as spoken without adding any unit, currency, or symbol/i);
  assert.match(sys, /community garden shed/);

  // Review prompt and parser
  const revSys = buildReviewSystemPrompt({
    vocabulary: { enabled: true, terms: ['Confab', 'KubeVirt'] },
    extraInstructions: 'Prefer concise phrasing.'
  });
  assert.match(revSys, /repair, not rewrite/i);
  assert.match(revSys, /<findings>/);
  assert.match(revSys, /<final>/);
  assert.equal(
    parseReviewOutput(
      '<findings>\n- Restored missing limit.\n</findings>\n<final>\nKeep the batch size at 40 rows.\n</final>'
    ),
    'Keep the batch size at 40 rows.'
  );
  assert.equal(parseReviewOutput('No tags at all, just prose.'), null);
  assert.equal(parseReviewOutput('<final>First</final>\n<final>Second</final>'), null);

  // Output cleaning strips preambles, fences, quotes, <think>, and sign-offs
  assert.equal(cleanOutput('Here is your refined prompt:\n\nFix the login bug.'), 'Fix the login bug.');
  assert.equal(cleanOutput('<think>reasoning</think>\n```markdown\nUpdate src/app.ts\n```'), 'Update src/app.ts');
  assert.equal(cleanOutput('"Refactor the parser."\n\nLet me know if you need anything else!'), 'Refactor the parser.');

  // Prompt leak detection
  assert.equal(findPromptLeak('<output>\nFix this.\n</output>'), '<output>');
  assert.equal(hasPromptLeak('Fix the retry backoff in auth.ts.'), false);

  // OpenAI GPT-5 uses max_completion_tokens automatically; GPT-4.1 uses max_tokens and retries on 400 if needed
  let seen = null;
  const gpt5Res = await refinePrompt('um refactor auth in src slash server dot ts', {
    settings: { enabled: true, provider: 'openai', model: 'gpt-5.2' },
    apiKey: 'sk-test-123456',
    fetchImpl: async (url, init) => {
      seen = { url, headers: init.headers, body: JSON.parse(init.body) };
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: 'Refactor auth in `src/server.ts`.' } }]
        })
      };
    }
  });
  assert.equal(gpt5Res.ok, true);
  assert.equal(gpt5Res.reviewed, false);
  assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(seen.body.max_completion_tokens, MAX_OUTPUT_TOKENS);
  assert.equal('max_tokens' in seen.body, false);
  assert.equal(gpt5Res.text, 'Refactor auth in `src/server.ts`.');

  // OpenAI max_tokens -> max_completion_tokens automatic fallback on HTTP 400
  const maxTokBodies = [];
  const maxTokRes = await refinePrompt('check the build logs', {
    settings: { enabled: true, provider: 'openai', model: 'gpt-4.1' },
    apiKey: 'sk-test-123456',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      maxTokBodies.push(body);
      if ('max_tokens' in body) {
        return {
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."
              }
            })
        };
      }
      return {
        ok: true,
        json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'Check the build logs.' } }] })
      };
    }
  });
  assert.equal(maxTokRes.ok, true);
  assert.equal(maxTokBodies.length, 2);
  assert.equal('max_tokens' in maxTokBodies[0], true);
  assert.equal(maxTokBodies[1].max_completion_tokens, MAX_OUTPUT_TOKENS);

  // OpenAI truncation check
  const oaiTrunc = await refinePrompt('write a long spec', {
    settings: { enabled: true, provider: 'openai', model: 'gpt-4.1' },
    apiKey: 'sk-test-123456',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ choices: [{ finish_reason: 'length', message: { content: 'Half...' } }] })
    })
  });
  assert.equal(oaiTrunc.ok, false);
  assert.match(oaiTrunc.error, /output limit/i);

  // Gemini uses generous maxOutputTokens (8192) and detects MAX_TOKENS truncation
  let gemBody = null;
  const gemRes = await refinePrompt('check the cache eviction rate', {
    settings: { enabled: true, provider: 'gemini', model: 'gemini-2.5-pro' },
    apiKey: 'AIzaTestKey1234567890',
    fetchImpl: async (url, init) => {
      gemBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Check the cache eviction rate.' }] } }]
        })
      };
    }
  });
  assert.equal(gemRes.ok, true);
  assert.equal(gemBody.generationConfig.maxOutputTokens, MAX_GEMINI_OUTPUT_TOKENS);

  const gemTrunc = await refinePrompt('check logs', {
    settings: { enabled: true, provider: 'gemini', model: 'gemini-2.5-pro' },
    apiKey: 'AIzaTestKey1234567890',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'Partial' }] } }] })
    })
  });
  assert.equal(gemTrunc.ok, false);
  assert.match(gemTrunc.error, /output limit/i);

  // Anthropic omits temperature on pass 1 and optional review pass, and detects max_tokens stop_reason
  const anthBodies = [];
  const anthRes = await refinePrompt('clean up this module', {
    settings: { enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-5', reviewPass: true },
    apiKey: 'sk-ant-test-secret-1234',
    fetchImpl: async (url, init) => {
      seen = { url, headers: init.headers };
      anthBodies.push(JSON.parse(init.body));
      if (anthBodies.length === 1) {
        return {
          ok: true,
          json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Clean up this module.' }] })
        };
      }
      return {
        ok: true,
        json: async () => ({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: '<findings>\nNone.\n</findings>\n<final>\nClean up this module.\n</final>' }]
        })
      };
    }
  });
  assert.equal(anthRes.ok, true);
  assert.equal(anthRes.reviewed, true);
  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.headers['x-api-key'], 'sk-ant-test-secret-1234');
  assert.equal(anthBodies.length, 2);
  assert.equal('temperature' in anthBodies[0], false, 'Anthropic pass 1 must not send temperature');
  assert.equal('temperature' in anthBodies[1], false, 'Anthropic review pass must not send temperature');
  assert.equal(anthBodies[1].max_tokens, MAX_REVIEW_OUTPUT_TOKENS);

  const anthTrunc = await refinePrompt('clean up', {
    settings: { enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-5' },
    apiKey: 'sk-ant-test-secret-1234',
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Partial' }] })
    })
  });
  assert.equal(anthTrunc.ok, false);
  assert.match(anthTrunc.error, /output limit/i);

  // Temperature HTTP 400 retries once without temperature on OpenAI & Gemini
  const oaiTempBodies = [];
  const oaiTempRes = await refinePrompt('check why the nightly export stalls', {
    settings: { enabled: true, provider: 'openai', model: 'o3-mini', reviewPass: false },
    apiKey: 'sk-test-123456',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      oaiTempBodies.push(body);
      if ('temperature' in body) {
        return {
          ok: false,
          status: 400,
          text: async () =>
            JSON.stringify({
              error: { message: 'Unsupported parameter: `temperature` is not supported with this model.' }
            })
        };
      }
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'Check why the nightly export stalls.' } }] })
      };
    }
  });
  assert.equal(oaiTempRes.ok, true);
  assert.deepEqual(
    oaiTempBodies.map(b => 'temperature' in b),
    [true, false]
  );

  // Error redaction on HTTP 401
  const errRes = await refinePrompt('hi', {
    settings: { enabled: true, provider: 'openai', model: 'gpt-4.1' },
    apiKey: 'sk-live-secret-999999',
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: 'Invalid API key sk-live-secret-999999' } })
    })
  });
  assert.equal(errRes.ok, false);
  assert.ok(!errRes.error.includes('sk-live-secret-999999'), 'API key must never appear in error message');

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  const cancelRes = await refinePrompt('hi', {
    settings: { enabled: true, provider: 'openai', model: 'gpt-4.1' },
    apiKey: 'sk-test-123456',
    signal: ac.signal,
    fetchImpl: async () => {
      throw Error('should not run');
    }
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.cancelled, true);
});

test('hotkeys, WindowsTextInput live updateHotkeys, and multiline paste verification work cleanly', async t => {
  const offKeys = parseHotkeys({}, { talkback: true, prompt: false });
  assert.equal(offKeys.prompt.off, true);
  assert.equal(offKeys.prompt.label, null);

  const onKeys = parseHotkeys({}, { talkback: true, prompt: true });
  assert.equal(onKeys.prompt.off, undefined);
  assert.equal(onKeys.prompt.label, 'Ctrl+Shift+9');

  const armCollisionAvoid = parseHotkeys({ arm: 'Ctrl+Shift+9' }, { talkback: true, prompt: true });
  assert.equal(armCollisionAvoid.prompt.label, 'Ctrl+Shift+5', 'falls back to Ctrl+Shift+5 if arm uses Ctrl+Shift+9');

  let fieldValue = '';
  let clipboardText = '';
  let seq = 1;
  const registered = [];
  const api = {
    foreground: () => 'w1',
    unlocked: () => true,
    keysDown: () => false,
    registerHotkeys: defs => {
      registered.push(
        Object.entries(defs)
          .filter(([, d]) => !d.off)
          .map(([k, d]) => k + ':' + d.label)
      );
      return Object.keys(defs).map(() => true);
    },
    unregisterHotkeys() {},
    pollHotkeys: () => [],
    saveClipboard: () => [],
    setClipboard: txt => {
      clipboardText = txt;
      return ++seq;
    },
    clipboardUnchanged: s => s === seq,
    paste: () => {
      fieldValue = clipboardText.replace(/\n/g, '\r\n');
      return true;
    },
    restoreClipboard: () => true,
    releaseClipboard() {},
    close() {}
  };
  const accessibility = {
    ready: Promise.resolve(true),
    snapshot: async () => ({ status: 'editable', window: 'w1', runtimeId: 'r1', value: fieldValue, processId: 1 }),
    close() {}
  };
  const input = new WindowsTextInput({
    api,
    accessibility,
    talkback: true,
    prompt: false,
    immediate: true,
    restoreClipboard: true,
    wait: async () => {}
  });
  t.after(() => input.close());
  await input.ready;
  assert.ok(!registered.at(-1).some(x => x.startsWith('prompt:')), 'prompt hotkey is not registered while off');

  input.updateHotkeys({}, { prompt: true });
  assert.ok(registered.at(-1).includes('prompt:Ctrl+Shift+9'));

  const events = [];
  input.on('capture', e => events.push(e));
  await input.hotkey(6);
  await input.hotkey(6);
  assert.deepEqual(events, [{ action: 'start', talkback: false, prompt: true }, { action: 'end' }]);

  const singleRejected = await input.insert('Line 1\nLine 2', false);
  assert.deepEqual(singleRejected, { status: 'rejected', reason: 'control_characters' });
  const multiCtlRejected = await input.insert('Bad\x00char', false, { multiline: true });
  assert.deepEqual(multiCtlRejected, { status: 'rejected', reason: 'control_characters' });
  const multiOk = await input.insert('Goal:\n- Fix JWT check\n- Add tests', false, { multiline: true });
  assert.equal(multiOk.status, 'inserted');
  assert.equal(multiOk.submitted, false);
});

test('PcController runs Prompt Mode with gold/refining badges, multiline paste, and raw fallback on error', async t => {
  const badges = [],
    notices = [],
    inserts = [];
  const input = new EventEmitter();
  Object.assign(input, {
    ready: Promise.resolve({}),
    request: async () => {},
    close() {},
    api: { setClipboard() {} },
    insert: async (text, autoSend, opts) => {
      inserts.push({ text, autoSend, opts });
      return { status: 'inserted', clipboardRestored: true };
    }
  });
  const audio = new EventEmitter();
  Object.assign(audio, {
    probe: async () => {},
    cue: async () => {},
    tick: async () => {},
    errorCue: async () => {},
    start() {},
    stop() {},
    stopPlayback() {},
    close: async () => {}
  });
  let emitAsr = null;
  const engine = {
    async start(id, emit) {
      emitAsr = emit;
    },
    audio() {},
    end() {
      emitAsr({ type: 'final', text: 'um fix the server auth check' });
      emitAsr({ type: 'capture-done' });
    },
    cancel() {},
    close() {}
  };

  let mode = 'ok';
  const ctrl = new PcController({
    engine,
    audio,
    input,
    lazy: true,
    notify: { failure: m => notices.push(m), badge: b => badges.push(b.name), close: async () => {} },
    saveDraft() {},
    clearDraft() {},
    refinePrompt: async () => {
      ctrl.endedAt = 0;
      return mode === 'ok'
        ? { ok: true, text: 'Fix the authentication check in the server:\n- Reject expired tokens' }
        : { ok: false, error: 'HTTP 401: invalid api key' };
    }
  });
  t.after(() => ctrl.close());
  await ctrl.ready();

  // 1. Successful Prompt Mode flow
  await ctrl.startCapture({ prompt: true });
  await ctrl.endCapture();
  ctrl.endedAt = 0;
  await new Promise(r => setTimeout(r, 40));
  assert.ok(badges.includes('recording-prompt'), 'shows Prompting badge');
  assert.ok(badges.includes('refining'), 'shows Refining prompt badge');
  assert.equal(describe({ name: 'recording-prompt' }).label, '✦ Prompting');
  assert.equal(describe({ name: 'refining' }).label, '✦ Refining prompt…');
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].text, 'Fix the authentication check in the server:\n- Reject expired tokens');
  assert.equal(inserts[0].autoSend, false);
  assert.deepEqual(inserts[0].opts, { multiline: true });
  assert.equal(ctrl.metrics.promptsRefined, 1);

  // 2. Provider failure falls back cleanly to raw transcript + notification
  mode = 'fail';
  await ctrl.startCapture({ prompt: true });
  await ctrl.endCapture();
  ctrl.endedAt = 0;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[1].text, 'um fix the server auth check');
  assert.match(notices.at(-1), /invalid api key.*Pasting raw dictation/);
});

test('scripts/prompt.cjs, tray menu, and dialogs.ps1 stay cloud-only, consistent, and keep API keys out of settings.json', async () => {
  assert.equal(actionForMenuId(19), 'prompt');
  assert.equal(shouldKeepMenuOpen('prompt'), false);
  assert.equal(actionForMenuId(26), null, 'personal dictation collector menu id must not exist');
  assert.equal(actionForMenuId(27), null, 'personal open saved folder menu id must not exist');
  const rows = hotkeyRows({ hotkeys: { capture: 'Ctrl+Shift+8', prompt: 'Ctrl+Shift+9' } });
  assert.ok(rows.some(([, , label]) => label === 'Prompt mode: Ctrl+Shift+9'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'confab-prompt-cli-'));
  try {
    const initial = promptCli.getPromptConfig(dir);
    assert.equal(initial.prompt.enabled, false);
    assert.equal(initial.prompt.provider, 'none');
    assert.deepEqual(
      initial.providers.map(p => p.id),
      ['gemini', 'openai', 'anthropic']
    );

    // Cloud provider refuses to enable without an API key
    assert.throws(
      () => promptCli.savePromptConfig({ enabled: true, provider: 'gemini', model: 'gemini-2.5-pro' }, dir),
      /requires an API key/
    );

    // Saving Gemini with API key puts key ONLY in prompt-auth.json, never in settings.json
    const saved = promptCli.savePromptConfig(
      {
        enabled: true,
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        apiKey: 'AIzaTestSecretKey987654',
        extraInstructions: 'Prefer bullet points.'
      },
      dir
    );
    assert.equal(saved.prompt.enabled, true);
    assert.equal(saved.hasApiKey, true);
    const rawSettings = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
    assert.ok(!rawSettings.includes('AIzaTestSecretKey987654'), 'API key must never be stored in settings.json');
    assert.equal(profileApi.settings(dir).prompt.provider, 'gemini');
    assert.equal(promptSettings.readApiKey(dir, 'gemini'), 'AIzaTestSecretKey987654');

    // Models & test helpers use saved key when apiKey omitted
    const modelsRes = await promptCli.listPromptModels({ provider: 'gemini' }, dir, {
      fetchImpl: async (url, init) => {
        assert.equal(init.headers['x-goog-api-key'], 'AIzaTestSecretKey987654');
        return {
          ok: true,
          json: async () => ({
            models: [
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] }
            ]
          })
        };
      }
    });
    assert.equal(modelsRes.ok, true);
    assert.deepEqual(modelsRes.models, ['gemini-2.5-pro', 'gemini-2.5-flash']);

    const testRes = await promptCli.testPromptConfig({ provider: 'gemini', model: 'gemini-2.5-pro' }, dir, {
      fetchImpl: async (url, init) => {
        assert.equal(init.headers['x-goog-api-key'], 'AIzaTestSecretKey987654');
        return {
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: 'Refined test prompt.' }] } }] })
        };
      }
    });
    assert.equal(testRes.ok, true);
    assert.equal(testRes.text, 'Refined test prompt.');

    // Connect & load models immediately persists a valid newly entered key, while a failed key does not overwrite it
    const connectSaved = await promptCli.listPromptModels(
      { provider: 'anthropic', apiKey: 'sk-ant-fresh-123456' },
      dir,
      {
        fetchImpl: async (url, init) => {
          assert.equal(init.headers['x-api-key'], 'sk-ant-fresh-123456');
          return { ok: true, json: async () => ({ data: [{ id: 'claude-sonnet-4-6' }] }) };
        }
      }
    );
    assert.equal(connectSaved.ok, true);
    assert.equal(connectSaved.keySaved, true);
    assert.equal(promptSettings.readApiKey(dir, 'anthropic'), 'sk-ant-fresh-123456');

    const badConnect = await promptCli.listPromptModels({ provider: 'anthropic', apiKey: 'sk-ant-wrong-000000' }, dir, {
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => '{"error":{"message":"invalid x-api-key"}}' })
    });
    assert.equal(badConnect.ok, false);
    assert.equal(
      promptSettings.readApiKey(dir, 'anthropic'),
      'sk-ant-fresh-123456',
      'failed auth must not overwrite valid key'
    );

    // Disabling Prompt mode preserves the chosen provider, model, and saved API key
    const disabledSaved = promptCli.savePromptConfig(
      { enabled: false, provider: 'anthropic', model: 'claude-sonnet-4-6' },
      dir
    );
    assert.equal(disabledSaved.prompt.enabled, false);
    assert.equal(disabledSaved.prompt.provider, 'anthropic');
    assert.equal(disabledSaved.prompt.model, 'claude-sonnet-4-6');
    assert.equal(promptSettings.readApiKey(dir, 'anthropic'), 'sk-ant-fresh-123456');

    // Partial save preserves reviewPass
    promptCli.savePromptConfig({ enabled: true, provider: 'gemini', model: 'gemini-2.5-pro', reviewPass: true }, dir);
    const afterPartial = promptCli.savePromptConfig(
      { enabled: true, provider: 'gemini', model: 'gemini-2.5-pro' },
      dir
    );
    assert.equal(afterPartial.prompt.reviewPass, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // dialogs.ps1 stays PowerShell 5.1 valid, shows filled placeholder for saved keys, and has no Endpoint URL or local UI
  const dialogSrc = fs.readFileSync(path.resolve(__dirname, '../src/ui/dialogs.ps1'), 'utf8');
  assert.doesNotMatch(dialogSrc, /Endpoint URL/i);
  assert.doesNotMatch(dialogSrc, /Ollama|LM Studio|llama\.cpp/i);
  assert.doesNotMatch(dialogSrc, /Save dictations|dictation-collector/i);
  assert.match(dialogSrc, /SAVED_KEY_SENTINEL/);

  // uninstall.ps1 removes Windows Credential Manager API keys after Step 5 deletes app files (and in leftover cleanup)
  const uninstallSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/uninstall.ps1'), 'utf8');
  assert.match(uninstallSrc, /function Remove-SavedPromptKeys/);
  assert.match(uninstallSrc, /Confab:prompt:\*/);
  assert.match(uninstallSrc, /Confab:prompt:gemini/);
  assert.match(uninstallSrc, /Confab:prompt:openai/);
  assert.match(uninstallSrc, /Confab:prompt:anthropic/);
  const step5Idx = uninstallSrc.indexOf('Remove-InterruptedLeftovers $base');
  const step6KeyIdx = uninstallSrc.lastIndexOf('Remove-SavedPromptKeys');
  assert.ok(
    step5Idx > 0 && step6KeyIdx > step5Idx,
    'uninstall.ps1 must delete saved API keys only after Step 5 removes files'
  );

  if (process.platform === 'win32') {
    const { execFileSync } = require('node:child_process');
    const ps = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    for (const rel of ['../src/ui/dialogs.ps1', '../scripts/uninstall.ps1']) {
      const scriptPath = path.resolve(__dirname, rel);
      const out = execFileSync(
        ps,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(scriptPath)},[ref]$null,[ref]$e);if($e.Count){$e|ForEach-Object{$_.Message};exit 1}`
        ],
        { encoding: 'utf8', windowsHide: true }
      );
      assert.equal(out.trim(), '', `${rel} must parse cleanly in Windows PowerShell 5.1`);
    }
  }
});
