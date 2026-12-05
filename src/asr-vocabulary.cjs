'use strict';
// Speech-to-text vocabulary: built-in AI/coding/agentic terms plus user overrides from settings.json ("vocabulary").
//
// Two layers work together:
//   1. Decoder hotwords (contextual biasing in Parakeet TDT via modified_beam_search + BPE vocab generated
//      from tokens.txt). Each phrase's per-token boost is normalized by its BPE token count and capped at
//      MAX_PER_TOKEN_SCORE so multi-token phrases never trigger TDT zero-duration hallucination loops.
//   2. High-precision post-recognition cleanup for strictly unambiguous mishearings/splits (e.g. "clawed code"
//      -> "Claude Code", "agentic floor" -> "agentic workflow") plus optional user-defined replacements.
//
// Settings shape in settings.json:
//   "vocabulary": {
//     "enabled": true,
//     "builtins": true,
//     "boost": 5.0,
//     "terms": ["MyProject", "CustomTool"],
//     "replacements": { "my project": "MyProject" }
//   }

const fs = require('node:fs');

const ENV = 'CONFAB_VOCABULARY';
const DEFAULT_BOOST = 5.0;
const BOOST_RANGE = [0, 8];
const MAX_PER_TOKEN_SCORE = 1.15;
const USER_BOOST_MULTIPLIER = 1.4;
const USER_MAX_PER_TOKEN_SCORE = 1.45;
const PRIORITY_BUILTIN_TERMS = new Set(['confab']);
const MAX_TERMS = 500;
const MAX_REPLACEMENTS = 200;
const MAX_PHRASE_CHARS = 80;

// Curated terms for AI coding agents, developer workflows and Confab's own stack.
// Deliberately avoids short/common English words (e.g. "git", "env", "rest", "diff", "ui") that Parakeet
// already knows or that would collide with everyday speech.
const DEFAULT_TERMS = Object.freeze([
  // AI models, coding agents & agentic workflow
  'Claude',
  'Claude Code',
  'Anthropic',
  'Codex',
  'OpenAI',
  'ChatGPT',
  'Antigravity',
  'Cline',
  'Aider',
  'OpenCode',
  'Kilo Code',
  'DeepSeek',
  'Qwen',
  'Ollama',
  'Hugging Face',
  'LoRA',
  'LangChain',
  'LangGraph',
  'CrewAI',
  'AutoGen',
  'MCP',
  'agentic',
  'agentic workflow',
  'agentic workflows',
  'subagent',
  'subagents',
  'worktree',
  'worktrees',
  'system prompt',
  'LLM',
  'LLMs',
  'RAG',
  'embeddings',
  'fine-tuning',
  'context window',
  'guardrails',
  'orchestrator',

  // Confab & local speech stack
  'Confab',
  'Kokoro',
  'Silero',
  'sherpa-onnx',
  'onnxruntime',
  'WASAPI',
  'koffi',
  'talk-back',
  'hotkeys',
  'STT',
  'TTS',
  'VAD',
  'WER',
  'ONNX',

  // Languages, frameworks & databases
  'TypeScript',
  'JavaScript',
  'Node.js',
  'Next.js',
  'shadcn',
  'Vite',
  'esbuild',
  'Webpack',
  'Svelte',
  'FastAPI',
  'Pydantic',
  'PyTorch',
  'NumPy',
  'Jupyter',
  'SQLite',
  'PostgreSQL',
  'Postgres',
  'MySQL',
  'MongoDB',
  'Redis',
  'Supabase',
  'Firebase',
  'Prisma',
  'GraphQL',
  'tRPC',
  'WebSocket',
  'WebSockets',
  'JSONL',
  'YAML',
  'TOML',
  'WASM',
  'WebAssembly',

  // Developer tools, CLI & infrastructure
  'GitHub',
  'GitLab',
  'Bitbucket',
  'Vercel',
  'Netlify',
  'Cloudflare',
  'Dockerfile',
  'Kubernetes',
  'kubectl',
  'Terraform',
  'Nginx',
  'PowerShell',
  'tmux',
  'WSL',
  'SSH',
  'OAuth',
  'JWT',
  'CORS',
  'ASCII',
  'localhost',
  'stdin',
  'stdout',
  'stderr',
  'stdio',
  'CLI',
  'SDK',
  'CI/CD',
  'codebase',
  'monorepo',
  'linter',
  'ESLint',
  'regex',
  'webhook',
  'webhooks',
  'dotenv',
  'gitignore',
  'tsconfig',
  'package.json',
  'pnpm',
  'npx',
  'pytest',
  'vitest',
  'venv',
  'uvicorn',
  'async await',
  'race condition',
  'rebase',
  'cherry-pick',
  'semver',
  'symlink',
  'UTF-8',
  'SHA-256',
  'UUID'
]);

const DEFAULTS = Object.freeze({
  enabled: true,
  builtins: true,
  boost: DEFAULT_BOOST,
  terms: Object.freeze([]),
  replacements: Object.freeze({})
});

// Preserve leading sentence capitalization for lowercase target words like "subagent" / "webhook".
function matchLeadingCase(matched, target) {
  if (/^[A-Z]/.test(matched) && /^[a-z]/.test(target)) {
    return target[0].toUpperCase() + target.slice(1);
  }
  return target;
}

// Strictly unambiguous mishearings / compound splits that never occur intentionally in prose or code.
// Standalone ambiguous homophones (like "clawed" or "floor" by themselves) are intentionally excluded
// here and handled acoustically by decoder hotword biasing instead.
const BUILTIN_RULES = [
  [/\b(?:clawed|claud|clawd)\s+code\b/gi, () => 'Claude Code'],
  [/\bclaude\s+code\b/g, () => 'Claude Code'],
  [/\bClaude\s+code\b/g, () => 'Claude Code'],
  [
    /\b(?:clawed|claud|clawd)(\s+(?:desktop|cli|api|sdk|opus|sonnet|haiku|md|agent|agents|hook|hooks|plugin|plugins|prompt|prompts|model|models|app|chat))\b/gi,
    (_, tail) => 'Claude' + tail
  ],
  [/\b(agentic)\s+floor\b/gi, (_, a) => a + ' workflow'],
  [/\b(agentic)\s+floors\b/gi, (_, a) => a + ' workflows'],
  [/\b(agentic)\s+work\s+flow(s?)\b/gi, (_, a, s) => a + ' workflow' + s],
  [/\b(?:con\s+fab|compath|conpath|confap|confav|consab)\b/gi, () => 'Confab'],
  [/\bsuperbase\b/gi, () => 'Supabase'],
  [/\bantropic\b/gi, () => 'Anthropic'],
  [/\blang\s+graph\b/gi, () => 'LangGraph'],
  [/\blang\s+chain\b/gi, () => 'LangChain'],
  [/\bchat\s+g\s*p\s*t\b/gi, () => 'ChatGPT'],
  [/\btype\s+script\b/gi, () => 'TypeScript'],
  [/\bjava\s+script\b/gi, () => 'JavaScript'],
  [/\bgit\s+hub\b/gi, () => 'GitHub'],
  [/\bgit\s+lab\b/gi, () => 'GitLab'],
  [/\bgit\s+ignore\b/gi, () => 'gitignore'],
  [/\bdocker\s+file\b/gi, () => 'Dockerfile'],
  [/\bcode\s+base(s?)\b/gi, (m, s) => matchLeadingCase(m, 'codebase' + s)],
  [/\bmono\s+repo(s?)\b/gi, (m, s) => matchLeadingCase(m, 'monorepo' + s)],
  [/\bsub[\s-]+agent(s?)\b/gi, (m, s) => matchLeadingCase(m, 'subagent' + s)],
  [/\bweb\s+hook(s?)\b/gi, (m, s) => matchLeadingCase(m, 'webhook' + s)],
  [/\bweb\s+socket(s?)\b/gi, (_, s) => 'WebSocket' + s],
  [/\bdot\s+env\b/gi, () => 'dotenv'],
  [/\bpost\s+gre\s*s\s*q\s*l\b/gi, () => 'PostgreSQL'],
  [/\bpost\s+gres\b/gi, () => 'Postgres'],
  [/\b(?:ts\s+config|t'sconfig)\b/gi, () => 'tsconfig'],
  [/\bshadkin\b/gi, () => 'shadcn'],
  [/\blow[\s-]+ra\b/gi, () => 'LoRA'],
  [/\b(?:juppiter|jubiter)\b/gi, () => 'Jupyter'],
  [/\basinka\s+weight\b/gi, () => 'async await'],
  [/\braise\s+condition(s?)\b/gi, (m, s) => matchLeadingCase(m, 'race condition' + s)],
  [/\bask\s+key\b/gi, () => 'ASCII']
];

function sanitizeTerm(raw) {
  if (typeof raw !== 'string') return '';
  // Hotwords files treat ':' as score separator and '/' as stream separator; strip control chars and those delimiters.
  return raw
    .replace(/[\r\n\t:/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PHRASE_CHARS);
}

function resolve(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const enabled = v.enabled !== false;
  const builtins = v.builtins !== false;
  const [lo, hi] = BOOST_RANGE;
  const boost =
    typeof v.boost === 'number' && Number.isFinite(v.boost) ? Math.min(hi, Math.max(lo, v.boost)) : DEFAULT_BOOST;

  const seen = new Set();
  const terms = [];
  const rawTerms = Array.isArray(v.terms) ? v.terms : typeof v.terms === 'string' ? [v.terms] : [];
  for (const item of rawTerms) {
    const clean = sanitizeTerm(item);
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    terms.push(clean);
    if (terms.length >= MAX_TERMS) break;
  }

  const replacements = {};
  if (v.replacements && typeof v.replacements === 'object' && !Array.isArray(v.replacements)) {
    let count = 0;
    for (const [rawFrom, rawTo] of Object.entries(v.replacements)) {
      if (typeof rawFrom !== 'string' || typeof rawTo !== 'string') continue;
      const from = rawFrom.replace(/\s+/g, ' ').trim().slice(0, MAX_PHRASE_CHARS);
      const to = rawTo
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, MAX_PHRASE_CHARS);
      if (!from || !to) continue;
      replacements[from] = to;
      if (++count >= MAX_REPLACEMENTS) break;
    }
  }

  return { enabled, builtins, boost, terms, replacements };
}

function effectiveTerms(settings) {
  const cfg = resolve(settings);
  if (!cfg.enabled) return [];
  const out = [];
  const seen = new Set();
  const add = list => {
    for (const raw of list) {
      const clean = sanitizeTerm(raw);
      if (!clean) continue;
      const k = clean.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(clean);
    }
  };
  // User terms first so their exact casing takes precedence over any built-in with the same lowercase spelling.
  add(cfg.terms);
  if (cfg.builtins) add(DEFAULT_TERMS);
  return out;
}

// Parse a SentencePiece BPE tokens.txt into { tokenRank, vocabText }.
// Tokens in Parakeet's tokens.txt are ordered by BPE merge priority (lower id = earlier merge = higher score).
function parseTokensFile(tokensFile) {
  const lines = fs.readFileSync(tokensFile, 'utf8').trim().split(/\r?\n/);
  const tokenRank = new Map();
  const vocabLines = [];
  for (const line of lines) {
    if (!line) continue;
    const idx = line.lastIndexOf(' ');
    if (idx <= 0) continue;
    const tok = line.slice(0, idx);
    const id = Number(line.slice(idx + 1));
    if (!Number.isInteger(id)) continue;
    if (tok === '<blk>') continue;
    if (tok === '<unk>') {
      vocabLines.push('<unk>\t0');
      continue;
    }
    tokenRank.set(tok, id);
    vocabLines.push(tok + '\t' + -id);
  }
  return { tokenRank, vocabText: vocabLines.join('\n') + '\n' };
}

// Encode a phrase using the exact SentencePiece BPE merge ranks from tokens.txt.
// Returns the array of BPE pieces, or null if any character is absent from tokens.txt.
function encodeBpe(phrase, tokenRank) {
  const words = phrase.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const out = [];
  for (const word of words) {
    const syms = ['\u2581', ...Array.from(word)];
    while (syms.length > 1) {
      let bestIdx = -1,
        bestRank = Infinity;
      for (let i = 0; i < syms.length - 1; i++) {
        const rank = tokenRank.get(syms[i] + syms[i + 1]);
        if (rank !== undefined && rank < bestRank) {
          bestRank = rank;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      syms.splice(bestIdx, 2, syms[bestIdx] + syms[bestIdx + 1]);
    }
    if (syms.some(s => !tokenRank.has(s))) return null;
    out.push(...syms);
  }
  return out;
}

// Build sherpa-onnx hotwords file contents with length-normalized per-token scores.
// Explicit userTerms (and Confab's own name) receive a stronger boost ceiling than general built-ins.
function formatHotwords(terms, tokenRank, { boost = DEFAULT_BOOST, userTerms = [] } = {}) {
  const target = Math.min(BOOST_RANGE[1], Math.max(BOOST_RANGE[0], Number.isFinite(boost) ? boost : DEFAULT_BOOST));
  if (target <= 0) return { text: '', count: 0 };
  const userSet = new Set(userTerms.map(t => sanitizeTerm(t).toLowerCase()).filter(Boolean));
  const userTarget = Math.min(BOOST_RANGE[1], target * USER_BOOST_MULTIPLIER);
  const lines = [];
  for (const raw of terms) {
    const clean = sanitizeTerm(raw);
    if (!clean) continue;
    const pieces = encodeBpe(clean, tokenRank);
    if (!pieces || !pieces.length) continue;
    const key = clean.toLowerCase();
    const isPriority = userSet.has(key) || PRIORITY_BUILTIN_TERMS.has(key);
    const score = isPriority
      ? Math.min(USER_MAX_PER_TOKEN_SCORE, userTarget / pieces.length)
      : Math.min(MAX_PER_TOKEN_SCORE, target / pieces.length);
    lines.push(`${clean} :${score.toFixed(2)}`);
  }
  return { text: lines.length ? lines.join('\n') + '\n' : '', count: lines.length };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileUserRules(replacements) {
  const entries = Object.entries(replacements || {}).sort((a, b) => b[0].length - a[0].length);
  return entries.map(([from, to]) => {
    const pattern = from.split(/\s+/).map(escapeRegExp).join('\\s+');
    const lead = /^\w/.test(from) ? '\\b' : '(?<!\\w)';
    const trail = /\w$/.test(from) ? '\\b' : '(?!\\w)';
    return [new RegExp(lead + pattern + trail, 'gi'), () => to];
  });
}

// Parakeet frequently splits unfamiliar single-word names/jargon at a syllable boundary
// (e.g. "Swapnil" -> "Swap nil"). Auto-collapse exact case-insensitive space-splits of explicit
// single-word user terms (5+ ASCII letters) while leaving unrelated words untouched.
function compileUserSplitRules(terms) {
  const rules = [];
  for (const term of terms || []) {
    if (!/^[A-Za-z]{5,}$/.test(term)) continue;
    const splits = [];
    for (let i = 2; i <= term.length - 2; i++) {
      splits.push(escapeRegExp(term.slice(0, i)) + '\\s+' + escapeRegExp(term.slice(i)));
    }
    if (splits.length) {
      rules.push([new RegExp('\\b(?:' + splits.join('|') + ')\\b', 'gi'), () => term]);
    }
  }
  return rules;
}

function applyReplacements(text, settings) {
  if (typeof text !== 'string' || !text) return text;
  const cfg = resolve(settings);
  if (!cfg.enabled) return text;
  let out = text;
  // User replacements run first, then exact space-split joins for user terms, then built-in rules.
  for (const [re, fn] of compileUserRules(cfg.replacements)) out = out.replace(re, fn);
  for (const [re, fn] of compileUserSplitRules(cfg.terms)) out = out.replace(re, fn);
  if (cfg.builtins) {
    for (const [re, fn] of BUILTIN_RULES) out = out.replace(re, fn);
  }
  return out;
}

function toEnv(value) {
  return { [ENV]: JSON.stringify(resolve(value)) };
}

function fromEnv(env = process.env) {
  try {
    return resolve(JSON.parse(env[ENV] || '{}'));
  } catch {
    return resolve();
  }
}

module.exports = {
  ENV,
  DEFAULTS,
  DEFAULT_BOOST,
  BOOST_RANGE,
  MAX_PER_TOKEN_SCORE,
  USER_MAX_PER_TOKEN_SCORE,
  DEFAULT_TERMS,
  resolve,
  effectiveTerms,
  parseTokensFile,
  encodeBpe,
  formatHotwords,
  applyReplacements,
  toEnv,
  fromEnv
};
