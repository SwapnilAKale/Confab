'use strict';
// Opt-in Prompt Engineering Mode settings ("prompt" in settings.json; API keys kept separately in prompt-auth.json
// and backed up in Windows Credential Manager for the default user profile so keys survive updates and re-running setup,
// and are removed by scripts/uninstall.ps1 when Confab is uninstalled).
// Never enabled or connected by default: no text leaves the PC unless the user explicitly enables Prompt Mode and
// provides their own API key for Google Gemini, OpenAI, or Anthropic Claude.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROVIDERS = Object.freeze({
  none: Object.freeze({
    id: 'none',
    label: 'Not connected',
    needsKey: false,
    defaultBaseUrl: '',
    defaultModel: ''
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Google Gemini',
    needsKey: true,
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-pro'
  }),
  openai: Object.freeze({
    id: 'openai',
    label: 'OpenAI',
    needsKey: true,
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1'
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    label: 'Anthropic Claude',
    needsKey: true,
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5'
  })
});

const PROVIDER_LIST = Object.freeze([PROVIDERS.gemini, PROVIDERS.openai, PROVIDERS.anthropic]);

const DEFAULTS = Object.freeze({
  enabled: false,
  provider: 'none',
  model: '',
  baseUrl: '',
  timeoutMs: 30000,
  extraInstructions: '',
  reviewPass: false
});

const AUTH_FILE = 'prompt-auth.json';
const DAMAGED_AUTH_FILE = 'prompt-auth.damaged.json';
const CRED_PREFIX = 'Confab:prompt:';
const MAX_EXTRA_CHARS = 1000;
const TIMEOUT_RANGE = Object.freeze([3000, 300000]);

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function defaultProfileDir() {
  return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Confab', 'resident');
}

function isDefaultProfile(profileDir) {
  if (!profileDir) return false;
  return path.resolve(profileDir).toLowerCase() === path.resolve(defaultProfileDir()).toLowerCase();
}

// Lazy Windows Credential Manager adapter (advapi32.dll via koffi): stores API keys encrypted by Windows DPAPI
// under CRED_TYPE_GENERIC (1) / CRED_PERSIST_LOCAL_MACHINE (2) so keys survive updates and re-running setup
// (removed on uninstall by scripts/uninstall.ps1).
// Only used for the real user profile (never for custom/temp test profile directories unless a vault is injected).
let cachedWinVault;
function getWindowsCredentialVault() {
  if (cachedWinVault !== undefined) return cachedWinVault;
  if (process.platform !== 'win32') {
    cachedWinVault = null;
    return null;
  }
  try {
    const k = require('koffi');
    const adv = k.load('advapi32.dll');
    const fileTime = k.struct({ low: 'uint32', high: 'uint32' });
    const credential = k.struct({
      Flags: 'uint32',
      Type: 'uint32',
      TargetName: 'str16',
      Comment: 'str16',
      LastWritten: fileTime,
      CredentialBlobSize: 'uint32',
      CredentialBlob: 'void *',
      Persist: 'uint32',
      AttributeCount: 'uint32',
      Attributes: 'void *',
      TargetAlias: 'str16',
      UserName: 'str16'
    });
    const credWrite = adv.func('__stdcall', 'CredWriteW', 'int', [k.pointer(credential), 'uint32']);
    const credRead = adv.func('__stdcall', 'CredReadW', 'int', [
      'str16',
      'uint32',
      'uint32',
      k.out(k.pointer(k.pointer(credential)))
    ]);
    const credFree = adv.func('__stdcall', 'CredFree', 'void', ['void *']);
    const credDelete = adv.func('__stdcall', 'CredDeleteW', 'int', ['str16', 'uint32', 'uint32']);
    cachedWinVault = {
      read(provider) {
        try {
          const out = [null];
          if (!credRead(CRED_PREFIX + provider, 1, 0, out) || !out[0]) return '';
          try {
            const c = k.decode(out[0], credential);
            if (!c.CredentialBlob || !c.CredentialBlobSize) return '';
            const bytes = Buffer.from(k.decode(c.CredentialBlob, 'uint8', c.CredentialBlobSize));
            return bytes.toString('utf8').trim();
          } finally {
            credFree(out[0]);
          }
        } catch {
          return '';
        }
      },
      write(provider, apiKey) {
        try {
          const blob = Buffer.from(String(apiKey), 'utf8');
          return !!credWrite(
            {
              Flags: 0,
              Type: 1,
              TargetName: CRED_PREFIX + provider,
              Comment: 'Confab Prompt mode API key',
              LastWritten: { low: 0, high: 0 },
              CredentialBlobSize: blob.length,
              CredentialBlob: blob,
              Persist: 2,
              AttributeCount: 0,
              Attributes: null,
              TargetAlias: null,
              UserName: 'Confab'
            },
            0
          );
        } catch {
          return false;
        }
      },
      remove(provider) {
        try {
          return !!credDelete(CRED_PREFIX + provider, 1, 0);
        } catch {
          return false;
        }
      }
    };
  } catch {
    cachedWinVault = null;
  }
  return cachedWinVault;
}

function resolveVault(profileDir, options) {
  if (options && Object.prototype.hasOwnProperty.call(options, 'vault')) return options.vault;
  return isDefaultProfile(profileDir) ? getWindowsCredentialVault() : null;
}

function normalizeBaseUrl(raw, providerSpec) {
  const fallback = providerSpec.defaultBaseUrl || '';
  const text = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!text) return fallback;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return fallback;
  }
  if (parsed.username || parsed.password) return fallback;
  // Cloud providers always use HTTPS on their official host.
  if (parsed.protocol !== 'https:') return fallback;
  const officialHost = fallback ? new URL(fallback).hostname : '';
  if (officialHost && parsed.hostname.toLowerCase() !== officialHost.toLowerCase()) return fallback;
  return text;
}

function resolve(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const rawProvider = typeof v.provider === 'string' ? v.provider.trim().toLowerCase() : DEFAULTS.provider;
  const provider = Object.prototype.hasOwnProperty.call(PROVIDERS, rawProvider) ? rawProvider : DEFAULTS.provider;
  const spec = PROVIDERS[provider];
  const enabled = v.enabled === true && provider !== 'none';
  const model = typeof v.model === 'string' && v.model.trim() ? v.model.trim().slice(0, 160) : spec.defaultModel;
  const baseUrl = normalizeBaseUrl(v.baseUrl, spec);
  const timeoutMs = Number.isFinite(v.timeoutMs)
    ? Math.min(TIMEOUT_RANGE[1], Math.max(TIMEOUT_RANGE[0], Math.round(v.timeoutMs)))
    : DEFAULTS.timeoutMs;
  const extraInstructions =
    typeof v.extraInstructions === 'string' ? v.extraInstructions.trim().slice(0, MAX_EXTRA_CHARS) : '';
  const reviewPass = v.reviewPass === true;
  return { enabled, provider, model, baseUrl, timeoutMs, extraInstructions, reviewPass };
}

function isConfigured(settings, apiKey = '') {
  const cfg = resolve(settings);
  if (!cfg.enabled || cfg.provider === 'none') return false;
  const spec = PROVIDERS[cfg.provider];
  if (!cfg.model) return false;
  if (!cfg.baseUrl) return false;
  if (spec.needsKey && !String(apiKey || '').trim()) return false;
  return true;
}

function statusLabel(settings) {
  const cfg = resolve(settings);
  if (!cfg.enabled || cfg.provider === 'none') return 'Off';
  return PROVIDERS[cfg.provider]?.label || cfg.provider;
}

function authFilePath(profileDir) {
  return path.join(profileDir, AUTH_FILE);
}

function readAuthRaw(profileDir) {
  if (!profileDir) return { map: {}, error: null };
  const file = authFilePath(profileDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { map: {}, error: e.code === 'ENOENT' ? null : e.code || e.message || 'read_failed' };
  }
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { map: parsed, error: null };
    return { map: {}, error: 'not_object' };
  } catch {
    return { map: {}, error: 'invalid_json' };
  }
}

function saveAuthMapAtomic(profileDir, map) {
  fs.mkdirSync(profileDir, { recursive: true });
  const file = authFilePath(profileDir);
  if (Object.keys(map).length === 0) {
    try {
      fs.unlinkSync(file);
    } catch {}
    return;
  }
  const text = JSON.stringify(map, null, 2) + '\n';
  const temp = file + '.' + process.pid + '.tmp';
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

function readApiKey(profileDir, provider, options) {
  if (!profileDir || !provider || provider === 'none') return '';
  const { map } = readAuthRaw(profileDir);
  const val = map[provider];
  const fromFile = typeof val === 'string' ? val.trim() : '';
  if (fromFile) return fromFile;
  // Recover automatically from Windows Credential Manager if prompt-auth.json was missing or reset.
  const vault = resolveVault(profileDir, options);
  if (!vault) return '';
  const fromVault = String(vault.read(provider) || '').trim();
  if (fromVault) {
    try {
      const { map: latest, error } = readAuthRaw(profileDir);
      if (!error) saveAuthMapAtomic(profileDir, { ...latest, [provider]: fromVault });
    } catch {}
  }
  return fromVault;
}

function hasApiKey(profileDir, provider, options) {
  return readApiKey(profileDir, provider, options).length > 0;
}

function writeApiKey(profileDir, provider, apiKey, options) {
  if (!profileDir || !provider || provider === 'none') return;
  fs.mkdirSync(profileDir, { recursive: true });
  const { map, error } = readAuthRaw(profileDir);
  if (error) {
    try {
      fs.copyFileSync(authFilePath(profileDir), path.join(profileDir, DAMAGED_AUTH_FILE));
    } catch {}
  }
  const next = { ...map };
  const clean = typeof apiKey === 'string' ? apiKey.trim() : '';
  const vault = resolveVault(profileDir, options);
  if (clean) {
    next[provider] = clean;
    saveAuthMapAtomic(profileDir, next);
    try {
      vault?.write(provider, clean);
    } catch {}
  } else {
    delete next[provider];
    saveAuthMapAtomic(profileDir, next);
    try {
      vault?.remove(provider);
    } catch {}
  }
}

function sanitizeError(message, secrets = []) {
  let out = String(message || 'Prompt refinement failed.')
    .replace(/\s+/g, ' ')
    .trim();
  for (const s of secrets) {
    const clean = typeof s === 'string' ? s.trim() : '';
    if (clean.length >= 6) out = out.split(clean).join('[redacted]');
  }
  out = out.replace(/(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|Bearer\s+\S+)/g, '[redacted]');
  return out.slice(0, 240);
}

function formatNetworkError(error, cfg = {}, secrets = []) {
  const spec = PROVIDERS[cfg.provider] || {};
  const label = spec.label || cfg.provider || 'provider';
  const cause = error?.cause;
  const code = cause?.code || error?.code || '';
  if (code === 'ECONNREFUSED') {
    return `Connection refused by ${label}.`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `Could not reach ${label} (host not found). Check your internet connection.`;
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ECONNRESET') {
    return `Connection to ${label} timed out or reset. Check that it is reachable and try again.`;
  }
  const detail =
    cause?.message && error?.message === 'fetch failed'
      ? `${error.message} (${cause.message})`
      : error?.message || String(error);
  return sanitizeError(detail, secrets);
}

module.exports = {
  PROVIDERS,
  PROVIDER_LIST,
  DEFAULTS,
  AUTH_FILE,
  DAMAGED_AUTH_FILE,
  CRED_PREFIX,
  MAX_EXTRA_CHARS,
  TIMEOUT_RANGE,
  normalizeBaseUrl,
  resolve,
  isConfigured,
  statusLabel,
  authFilePath,
  readApiKey,
  hasApiKey,
  writeApiKey,
  sanitizeError,
  formatNetworkError
};
