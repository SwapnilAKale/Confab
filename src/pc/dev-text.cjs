'use strict';
// General developer-text normalization for TTS (no per-word hardcoding).
// Uses nano's own lexicon files (lexicon-us.tsv.gz + espeak-us.tsv.gz) to:
//   1. Split identifiers on structure (CLI flags, paths, dotted names, snake_case, kebab-case,
//      camelCase/PascalCase, acronym-word boundaries, letter/digit boundaries).
//   2. Segment remaining out-of-lexicon alphabetic tokens into in-lexicon pieces via dynamic
//      programming (fewest pieces, preferring gold > silver > espeak and longer common words).
//   3. Spell out remaining non-lexicon acronym-shaped pieces letter-by-letter (no vowels,
//      mostly consonants, short unknown tokens, or originally all-caps words not in gold).
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const DEFAULT_FRONTEND_DIR = path.resolve(__dirname, '../../assets/models/nano-edge-tts-standalone/frontend');
const FALLBACK_KOKORO_LEXICON = path.resolve(__dirname, '../../assets/models/kokoro-multi-lang-v1_0/lexicon-us-en.txt');

const lexiconCache = new Map();

function loadLexicon(frontendDir = DEFAULT_FRONTEND_DIR) {
  const key = path.resolve(frontendDir);
  if (lexiconCache.has(key)) return lexiconCache.get(key);

  const gold = new Set();       // lowercase-only gold entries (excludes proper-noun-only entries like "Ali")
  const goldAny = new Set();    // all gold entries (case-folded)
  const silver = new Set();     // lowercase-only silver entries
  const silverAny = new Set();  // all silver entries (case-folded)
  const espeak = new Set();

  const lexPath = path.join(key, 'lexicon-us.tsv.gz');
  const espPath = path.join(key, 'espeak-us.tsv.gz');

  if (fs.existsSync(lexPath)) {
    const buf = zlib.gunzipSync(fs.readFileSync(lexPath));
    let start = 0;
    for (let i = 0; i <= buf.length; i++) {
      if (i === buf.length || buf[i] === 0x0a) {
        if (i > start) {
          const line = buf.toString('utf8', start, buf[i - 1] === 0x0d ? i - 1 : i);
          const t1 = line.indexOf('\t');
          if (t1 > 0) {
            const t2 = line.indexOf('\t', t1 + 1);
            if (t2 > t1 + 1) {
              const raw = line.slice(t1 + 1, t2);
              const w = raw.toLowerCase();
              if (/^[a-z]{2,}$/.test(w)) {
                const isLower = raw === w;
                if (line[0] === 'g') {
                  goldAny.add(w);
                  if (isLower) gold.add(w);
                } else {
                  silverAny.add(w);
                  if (isLower) silver.add(w);
                }
              }
            }
          }
        }
        start = i + 1;
      }
    }
  } else if (fs.existsSync(FALLBACK_KOKORO_LEXICON)) {
    const raw = fs.readFileSync(FALLBACK_KOKORO_LEXICON, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      const sp = line.search(/[\t ]/);
      const token = sp > 0 ? line.slice(0, sp) : line;
      const w = token.toLowerCase();
      if (/^[a-z]{2,}$/.test(w)) {
        goldAny.add(w);
        if (token === w) gold.add(w);
      }
    }
  }

  if (fs.existsSync(espPath)) {
    const buf = zlib.gunzipSync(fs.readFileSync(espPath));
    let start = 0;
    for (let i = 0; i <= buf.length; i++) {
      if (i === buf.length || buf[i] === 0x0a) {
        if (i > start) {
          // Only read up to first tab (ASCII word) without decoding IPA tail.
          let tab = start;
          while (tab < i && buf[tab] !== 0x09) tab++;
          const len = tab - start;
          if (len >= 2 && len <= 16) {
            let ascii = true;
            for (let k = start; k < tab; k++) {
              const c = buf[k];
              if (!((c >= 97 && c <= 122) || (c >= 65 && c <= 90))) { ascii = false; break; }
            }
            if (ascii) {
              const w = buf.toString('ascii', start, tab).toLowerCase();
              if (!goldAny.has(w) && !silverAny.has(w)) espeak.add(w);
            }
          }
        }
        start = i + 1;
      }
    }
  }

  const lex = {gold, goldAny, silver, silverAny, espeak};
  lexiconCache.set(key, lex);
  return lex;
}

function inMainLexicon(lower, lex) {
  return lex.goldAny.has(lower) || lex.silverAny.has(lower);
}

function inAnyLexicon(lower, lex) {
  return lex.goldAny.has(lower) || lex.silverAny.has(lower) || lex.espeak.has(lower);
}

// Regular English inflection/derivation of a known gold word (e.g. serializer <- serialize + r)
// should stay whole rather than being chopped into unrelated pieces.
function isRegularDerivation(lower, lex) {
  if (lower.length < 5) return false;
  const rules = [
    [/ers?$/, ['', 'e']],
    [/ings?$/, ['', 'e']],
    [/ed$/, ['', 'e']],
    [/ies$/, ['y']],
    [/es$/, ['', 'e']],
    [/s$/, ['']],
    [/ly$/, ['', 'e']],
    [/ness$/, ['']],
    [/ment$/, ['']],
    [/tion$/, ['te', 't']],
    [/ity$/, ['', 'e']],
  ];
  for (const [re, endings] of rules) {
    if (!re.test(lower)) continue;
    const stem = lower.replace(re, '');
    if (stem.length < 3) continue;
    for (const end of endings) {
      if (lex.gold.has(stem + end)) return true;
    }
    // Doubled consonant (e.g. runner -> run, caching -> cache)
    if (stem.length >= 4 && stem[stem.length - 1] === stem[stem.length - 2] && lex.gold.has(stem.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

// General phonotactic + dictionary acronym detector (no hardcoded word list).
function isAcronymPiece(rawPiece, lex) {
  if (!/^[A-Za-z]{2,6}$/.test(rawPiece)) return false;
  const lower = rawPiece.toLowerCase();
  const allCaps = rawPiece === rawPiece.toUpperCase() && rawPiece !== lower;

  // Originally ALL-CAPS (len 2..6): real common English words in gold (e.g. HUB, NODE, PROXY,
  // CACHE, THREADS, OFFLINE) stay as words; non-gold all-caps (CLI, WER, ENV, ONNX, ASR, IPC,
  // HTTP, TTS, VAD, HF, UTF, ...) spell out as letters.
  if (allCaps) {
    if (lower.length === 2) {
      return !/^(?:in|on|to|of|is|it|as|at|by|or|an|if|no|so|up|do|go|be|we|me|my|us|ok|he)$/.test(lower);
    }
    return !lex.gold.has(lower);
  }

  // Lowercase / mixed-case pieces that exist in lexicon-us (gold or silver) are real words.
  if (inMainLexicon(lower, lex)) return false;

  const vowels = (lower.match(/[aeiou]/g) || []).length;
  // No vowels at all (http, pcm, tts, src, pc, cjs, ps, rc, grpc, hf, sql, db, ts, py, yml, ...).
  if (vowels === 0) return true;
  // Two-letter token absent from the English lexicon (uv, io, ci, es, ui, os, ...).
  if (lower.length === 2) return true;
  // Three-letter token absent from lexicon-us:
  //   - completely absent from espeak too (vad, cli), OR
  //   - non-CVC pattern (VCC like utf/asr/ipc/omp, or CCV like cpu/cli/sha).
  // CVC entries present in espeak (var, dir, dev, ...) remain pronounceable words.
  if (lower.length === 3) {
    if (!lex.espeak.has(lower)) return true;
    const isCvc = /^[^aeiou][aeiou][^aeiou]$/.test(lower);
    return !isCvc;
  }
  // Four-to-five letter non-lexicon token with <=1 vowel (<=25% vowels: onnx, jsonl, json, ...).
  if (lower.length <= 5 && vowels <= 1) return true;
  return false;
}

// Dynamic programming word segmentation using nano's lexicon:
// Minimizes piece count first, then prefers lowercase gold > silver (>=4) > acronym-shaped espeak
// and longer common words. Guarded so non-compound OOV words (cuda, intra, silero, serializer)
// are not over-segmented.
function segmentWord(rawWord, lex) {
  const lower = rawWord.toLowerCase();
  const n = lower.length;
  if (n < 4 || n > 40) return null;
  if (inAnyLexicon(lower, lex)) return null;
  if (isRegularDerivation(lower, lex)) return null;

  const INF = 1e12;
  const dp = new Array(n + 1).fill(INF);
  const back = new Array(n + 1).fill(-1);
  dp[0] = 0;

  for (let i = 0; i < n; i++) {
    if (dp[i] >= INF) continue;
    const maxJ = Math.min(n, i + 16);
    for (let j = i + 2; j <= maxJ; j++) {
      if (i === 0 && j === n) continue; // must actually split
      const sub = lower.slice(i, j);
      const len = j - i;
      let tierCost = INF;
      if (lex.gold.has(sub)) {
        tierCost = len === 2 ? 160 : 0;
      } else if (len >= 4 && lex.silver.has(sub)) {
        tierCost = 60;
      } else if (lex.espeak.has(sub) && isAcronymPiece(sub, lex)) {
        tierCost = len === 2 ? 260 : 200;
      } else if (len >= 2 && len <= 4 && (sub.match(/[aeiou]/g) || []).length === 0) {
        // Unlisted vowelless acronym piece attached to a real word.
        tierCost = 340;
      }
      if (tierCost >= INF) continue;
      const cost = dp[i] + 1000 + tierCost - Math.min(len, 8) * 3;
      if (cost < dp[j]) {
        dp[j] = cost;
        back[j] = i;
      }
    }
  }

  if (dp[n] >= INF) return null;

  const pieces = [];
  for (let cur = n; cur > 0; cur = back[cur]) {
    pieces.push(rawWord.slice(back[cur], cur));
  }
  pieces.reverse();

  if (pieces.length < 2 || pieces.length > 4) return null;

  // Guard against over-splitting:
  //   - Must contain at least one lowercase gold word of length >= 3 (anchors real compounds).
  //   - At least 50% of characters must come from lowercase gold/silver words.
  let mainChars = 0;
  let hasGoldAnchor = false;
  for (const p of pieces) {
    const pl = p.toLowerCase();
    if (lex.gold.has(pl)) {
      mainChars += pl.length;
      if (pl.length >= 3) hasGoldAnchor = true;
    } else if (pl.length >= 4 && lex.silver.has(pl)) {
      mainChars += pl.length;
    }
  }
  if (!hasGoldAnchor || mainChars * 2 < n) return null;

  return pieces;
}

// Split an alphabetic/numeric chunk on camelCase, PascalCase, acronym-word, and letter/digit boundaries.
function splitIdentifierAtom(atom) {
  let s = atom;
  // Acronym followed by capitalized word: HTTPClient -> HTTP Client, TTSConfig -> TTS Config
  s = s.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  // Lowercase followed by uppercase: buildSpeech -> build Speech, gRPC -> g RPC, ClientV2 -> Client V2
  s = s.replace(/([a-z])([A-Z])/g, '$1 $2');
  // Letter <-> digit boundaries: V2 -> V 2, ps1 -> ps 1, rc1 -> rc 1, utf8 -> utf 8, x64 -> x 64
  s = s.replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2');
  const parts = s.split(/\s+/).filter(Boolean);
  // Single lowercase prefix letter before an all-caps acronym (e.g. gRPC -> "g" + "RPC" -> "G" + "RPC").
  for (let i = 0; i + 1 < parts.length; i++) {
    if (/^[a-z]$/.test(parts[i]) && /^[A-Z]{2,}$/.test(parts[i + 1])) {
      parts[i] = parts[i].toUpperCase();
    }
  }
  return parts;
}

function renderAlphaPiece(piece, lex, opts = {}) {
  if (!/^[A-Za-z]+$/.test(piece)) return piece;
  if (piece.length === 1) return piece;

  const lower = piece.toLowerCase();

  // Step 2: If not in nano's lexicon, try DP word segmentation first (handles onnxruntime,
  // safetensors, fasthttp, libuv, LOCALAPPDATA, PYTHONUTF, etc.).
  if (!inAnyLexicon(lower, lex)) {
    const segs = segmentWord(piece, lex);
    if (segs) {
      return segs.map(seg => renderLeafPiece(seg, lex, {fromSplit: true})).join(' ');
    }
  }

  return renderLeafPiece(piece, lex, opts);
}

function renderLeafPiece(piece, lex, {fromSplit = false} = {}) {
  if (!/^[A-Za-z]+$/.test(piece)) return piece;
  if (piece.length === 1) return piece;
  const lower = piece.toLowerCase();
  const allCaps = piece === piece.toUpperCase() && piece !== lower;

  if (isAcronymPiece(piece, lex)) {
    // Hyphen-joined uppercase letters (e.g. O-N-N-X, V-A-D, A-S-R) force letter-by-letter
    // pronunciation in both misaki (nano) and espeak-ng (Kokoro) without turning lone "A"
    // into a schwa determiner ("V A D" -> "via D").
    return piece.toUpperCase().split('').join('-');
  }
  // Lowercase real English words extracted from ALL-CAPS or camelCase/PascalCase identifiers
  // so TTS frontends do not assign NNP proper-noun stress to ordinary words ("Engine", "Queue").
  if (allCaps || (fromSplit && /^[A-Z][a-z]+$/.test(piece) && inMainLexicon(lower, lex))) return lower;
  return piece;
}

// Known standard prose abbreviations and patterns that must not be treated as dotted identifiers.
const SKIP_TOKEN_RE = /^(?:[A-Za-z]\.(?:[A-Za-z]\.)+|Dr\.|Mr\.|Mrs\.|Ms\.|St\.|e\.g\.|i\.e\.|vs\.|etc\.|approx\.|avg\.|no\.|a\.m\.|p\.m\.)$/i;
const DATE_RE = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$|^\d{1,2}[-/.]\d{1,2}[-/.](?:\d{4}|\d{2})$/;
const NUM_OR_RANGE_RE = /^[+-]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[-–]\d[\d,]*(?:\.\d+)?)?(?:%|st|nd|rd|th|x|s|pm|am|kg|kgs|g|mg|lb|lbs|oz|km|m|cm|mm|mi|ft|ml|mL|l|L|kcal|cal|h|hr|hrs|min|mins|sec|secs|ms|bpm|rpm|mph|kph|mbps|gb|mb|kb|tb|cc)?$/i;
const TIME_RE = /^\d{1,3}:\d{2}(?::\d{2})?(?:[ap]\.?m\.?)?$/i;
const MONEY_RE = /^(?:US)?[$£€₹¥₩]/;
const FRACTION_OR_RATE_RE = /^\d+\/\d+(?:st|nd|rd|th)?$/i;
const UNIT_RATE_RE = /^(?:km|mi|m|cm|mm|g|mg|kg|lb|lbs|ml|l|kcal|cal|reps?|sets?|sessions?|servings?)\/(?:h|hr|hour|min|s|sec|kg|lb|lbs|km|mi|day|d|wk|week|mo|month|yr|year)$/i;
const SEMVER_RE = /^(v)?(\d+(?:\.\d+){2,})(?:-([A-Za-z0-9.]+))?$/;
const SETS_REPS_RE = /^\d+[x×]\d+(?:[a-z²³]+)?$/i;

function isIdentifierToken(core) {
  if (!core || core.length < 2) return false;
  if (SKIP_TOKEN_RE.test(core) || DATE_RE.test(core) || NUM_OR_RANGE_RE.test(core) ||
      TIME_RE.test(core) || MONEY_RE.test(core) || FRACTION_OR_RATE_RE.test(core) ||
      UNIT_RATE_RE.test(core) || SETS_REPS_RE.test(core)) {
    return false;
  }
  if (/^--[A-Za-z]/.test(core)) return true; // CLI long flag (--no-cache, --max-workers=4)
  if (/^-[A-Za-z]{2,}$/.test(core)) return true; // CLI short flag bundle (-rf)
  if (SEMVER_RE.test(core)) return true; // semver with optional -rc1 / -beta2
  if (/[_\\/]|[A-Za-z0-9]\.[A-Za-z]/.test(core)) return true; // snake_case, paths, dotted names
  if (/[A-Za-z]=[A-Za-z0-9]/.test(core)) return true; // key=value
  if (/[A-Za-z]-[A-Za-z]/.test(core)) return true; // kebab-case
  if (/[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(core)) return true; // camelCase / PascalCase / gRPC
  if (/[A-Za-z]\d|\d[A-Za-z]/.test(core)) return true; // letter/digit boundary (x64, utf8, V2)
  if (/^[A-Z]{2,}$/.test(core)) return true; // ALL-CAPS (CLI, ONNX, LOCALAPPDATA)
  return /^[A-Za-z]{4,}$/.test(core); // single alphabetic token (checked against lexicon for OOV)
}

function normalizeIdentifierToken(core, lex) {
  // Semver with optional prerelease tag: 3.12.8-rc1, v22.11.0, 2.1.317
  const semver = SEMVER_RE.exec(core);
  if (semver && !/^\d{1,2}\.\d{1,2}\.\d{4}$/.test(core)) {
    const [, vPrefix, nums, pre] = semver;
    const head = (vPrefix ? 'v' : '') + nums; // leave numeric expansion to spoken-normalizer.cjs
    if (!pre) return head;
    const preSpoken = pre.split('.').map(part =>
      splitIdentifierAtom(part).map(p => renderAlphaPiece(p, lex)).join(' ')
    ).join(' dot ');
    return head + ' ' + preSpoken;
  }

  // CLI flag prefix (--no-cache, --max-workers=4)
  let work = core.replace(/^--(?=[A-Za-z])/, '').replace(/^-(?=[A-Za-z]{2,})/, '');

  // Key=value (e.g. --max-workers=4 -> max workers equals 4)
  if (work.includes('=')) {
    const parts = work.split('=');
    if (parts.every(Boolean)) {
      return parts.map(p => normalizeIdentifierToken(p, lex)).join(' equals ');
    }
  }

  // Path separators (/ or \) -> " slash "
  if (/[\\/]/.test(work)) {
    const segs = work.split(/[\\/]+/).filter(Boolean);
    if (segs.length >= 2) {
      return segs.map(s => normalizeIdentifierToken(s, lex)).join(' slash ');
    }
  }

  // Dotted identifier (config.ttsEngine, controller.cjs, silero_vad.onnx, install-resident.ps1)
  if (work.includes('.')) {
    const leadDot = work.startsWith('.');
    const segs = work.replace(/^\.+/, '').split('.').filter(Boolean);
    if (segs.length >= 2 || (leadDot && segs.length >= 1)) {
      const spoken = segs.map(s => normalizeIdentifierToken(s, lex)).join(' dot ');
      return (leadDot ? 'dot ' : '') + spoken;
    }
  }

  // Structural split on underscores and hyphens (snake_case, kebab-case)
  const rawChunks = work.split(/[_-]+/).filter(Boolean);
  const out = [];
  for (const chunk of rawChunks) {
    // Plain number chunk stays untouched for spoken-normalizer.cjs
    if (/^\d+$/.test(chunk)) {
      out.push(chunk);
      continue;
    }
    const atoms = splitIdentifierAtom(chunk);
    const wasSplit = rawChunks.length > 1 || atoms.length > 1;
    // Merge single leading letter + ALL-CAPS acronym (e.g. gRPC -> G-R-P-C) so it reads as one acronym.
    const merged = [];
    for (let i = 0; i < atoms.length; i++) {
      if (/^[A-Z]$/.test(atoms[i]) && i + 1 < atoms.length && /^[A-Z]{2,}$/.test(atoms[i + 1]) && isAcronymPiece(atoms[i + 1], lex)) {
        merged.push(atoms[i] + atoms[i + 1]);
        i++;
      } else {
        merged.push(atoms[i]);
      }
    }
    for (const atom of merged) {
      if (/^\d+$/.test(atom)) {
        out.push(atom);
      } else if (/^[A-Za-z]$/.test(atom) && merged.length > 1) {
        // Single letter split off a digit or camelCase (e.g. x64 -> X 64, V2 -> V 2)
        out.push(atom.toUpperCase());
      } else {
        out.push(renderAlphaPiece(atom, lex, {fromSplit: wasSplit}));
      }
    }
  }
  return out.join(' ');
}

const UNIT_OR_MERIDIEM_AFTER_NUM_RE = /^(?:[ap]\.?m\.?|kg|kgs|g|mg|lb|lbs|oz|km|m|cm|mm|mi|ft|ml|mL|l|L|kcal|cal|h|hr|hrs|min|mins|sec|secs|s|ms|bpm|rpm|mph|kph|mbps|gb|mb|kb|tb|cc)$/i;

function normalizeDevText(input, {lexicon, frontendDir} = {}) {
  const lex = lexicon || loadLexicon(frontendDir);
  const str = String(input);
  // Process whitespace-delimited tokens, preserving surrounding punctuation and spacing.
  return str.replace(/\S+/g, (token, offset) => {
    const leadMatch = /^([("'“‘[\{]*)/.exec(token);
    const lead = leadMatch ? leadMatch[1] : '';
    let rest = token.slice(lead.length);
    const trailMatch = /([,;:!?)"'”’\]\}]*|\.+)$/.exec(rest);
    const trail = trailMatch ? trailMatch[1] : '';
    let core = rest.slice(0, rest.length - trail.length);

    // Keep trailing dot on known abbreviations (e.g., Dr., etc.) so SKIP_TOKEN_RE catches them.
    if (trail === '.' && SKIP_TOKEN_RE.test(core + '.')) return token;
    if (!core) return token;

    // Leave standalone measurement units / AM-PM right after a number or clock time for spoken-normalizer.cjs.
    if (UNIT_OR_MERIDIEM_AFTER_NUM_RE.test(core) && /\d\s+$/.test(str.slice(Math.max(0, offset - 12), offset))) {
      return token;
    }

    // Plain single alphabetic word (not ALL-CAPS, no structure): only touch if OOV.
    if (/^[A-Za-z]+$/.test(core) && core !== core.toUpperCase() && !/[a-z][A-Z]/.test(core)) {
      if (inAnyLexicon(core.toLowerCase(), lex)) return token;
      const rendered = renderAlphaPiece(core, lex);
      return lead + rendered + trail;
    }

    if (!isIdentifierToken(core)) return token;
    const normalized = normalizeIdentifierToken(core, lex);
    return lead + normalized + trail;
  });
}

module.exports = {
  loadLexicon,
  segmentWord,
  isAcronymPiece,
  splitIdentifierAtom,
  normalizeDevText,
};
