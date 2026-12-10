'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const vocab = require('../src/asr-vocabulary.cjs');
const { createParakeet, stripHallucinationLoops } = require('../src/parakeet.cjs');
const { readWave } = require('../src/wav.cjs');
const { contextualResult } = require('../src/overlap-text.cjs');
const profileApi = require('../src/pc/profile.cjs');
const { makeEngine } = require('../src/pc/engine-factory.cjs');

const MODEL_ROOT = path.resolve(__dirname, '../assets/models');
const TOKENS_FILE = path.join(MODEL_ROOT, 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', 'tokens.txt');
const HAS_PARAKEET = fs.existsSync(TOKENS_FILE);

test('vocabulary settings resolve defaults, clamp boost, sanitize delimiters and round-trip through env', () => {
  const def = vocab.resolve();
  assert.equal(def.enabled, true);
  assert.equal(def.builtins, true);
  assert.equal(def.boost, vocab.DEFAULT_BOOST);
  assert.deepEqual(def.terms, []);
  assert.deepEqual(def.replacements, {});

  const custom = vocab.resolve({
    enabled: true,
    builtins: false,
    boost: 99,
    terms: ['MyApp', 'myapp', 'Bad:Term/Here\n', '   ', 123],
    replacements: { 'my app': 'MyApp', '': 'skip', bad: 42 }
  });
  assert.equal(custom.builtins, false);
  assert.equal(custom.boost, vocab.BOOST_RANGE[1]);
  assert.deepEqual(custom.terms, ['MyApp', 'Bad Term Here']);
  assert.deepEqual(custom.replacements, { 'my app': 'MyApp' });
  assert.deepEqual(vocab.fromEnv(vocab.toEnv(custom)), custom);

  // User casing overrides built-in term with same lowercase spelling.
  const merged = vocab.effectiveTerms({ terms: ['confab'] });
  assert.equal(merged[0], 'confab');
  assert.equal(merged.filter(t => t.toLowerCase() === 'confab').length, 1);
  assert.deepEqual(vocab.effectiveTerms({ enabled: false, terms: ['Claude'] }), []);

  // Everyday English words are not boosted, so ordinary speech is not capitalized into product names.
  const everyday = [
    'pandas',
    'playwright',
    'copilot',
    'tailwind',
    'parakeet',
    'cursor',
    'prettier',
    'gemini',
    'drizzle',
    'mistral',
    'windsurf',
    'perplexity'
  ];
  const builtin = new Set(vocab.DEFAULT_TERMS.map(t => t.toLowerCase()));
  assert.deepEqual(
    everyday.filter(w => builtin.has(w)),
    []
  );
});

test('profile settings pass vocabulary through engine-factory to NativeSpeechEngine', () => {
  const dir = fs.mkdtempSync(path.resolve('test-output/vocab-settings-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        vocabulary: { terms: ['KubeVirt'], replacements: { 'cube vert': 'KubeVirt' }, boost: 6 }
      })
    );
    const settings = profileApi.settings(dir);
    assert.deepEqual(settings.vocabulary.terms, ['KubeVirt']);
    assert.deepEqual(settings.vocabulary.replacements, { 'cube vert': 'KubeVirt' });
    assert.equal(settings.vocabulary.boost, 6);

    const engine = makeEngine(path.resolve('.'), { profile: dir });
    try {
      assert.deepEqual(engine.vocabulary.terms, ['KubeVirt']);
      assert.equal(engine.capabilities.keyterms.supported, true);
      assert.ok(engine.capabilities.keyterms.count > vocab.DEFAULT_TERMS.length);
    } finally {
      engine.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('post-recognition replacements fix unambiguous coding/agentic mishearings without touching normal English', () => {
  assert.equal(
    vocab.applyReplacements('Open clawed code and check the agentic floor.'),
    'Open Claude Code and check the agentic workflow.'
  );
  assert.equal(
    vocab.applyReplacements('Words like claud code and agentic work flow.'),
    'Words like Claude Code and agentic workflow.'
  );
  assert.equal(
    vocab.applyReplacements('Use clawed desktop or clawed opus for this.'),
    'Use Claude desktop or Claude opus for this.'
  );
  assert.equal(
    vocab.applyReplacements('Add it to con fab and explain how Compath works on superbase.'),
    'Add it to Confab and explain how Confab works on Supabase.'
  );
  assert.equal(
    vocab.applyReplacements('Use lang graph and type script in the code base.'),
    'Use LangGraph and TypeScript in the codebase.'
  );
  assert.equal(
    vocab.applyReplacements('Sub agent updated the docker file, git ignore, and ts config.'),
    'Subagent updated the Dockerfile, gitignore, and tsconfig.'
  );
  assert.equal(
    vocab.applyReplacements(
      'Use shadkin, low-ra, and jubiter with asinka weight and ask key to fix the raise condition.'
    ),
    'Use shadcn, LoRA, and Jupyter with async await and ASCII to fix the race condition.'
  );
  assert.equal(vocab.DEFAULT_TERMS.includes('SciPy'), false, 'SciPy stays off the default list');
  for (const term of ['shadcn', 'LoRA', 'Jupyter', 'Qwen', 'async await', 'race condition', 'ASCII']) {
    assert.ok(vocab.DEFAULT_TERMS.includes(term), term + ' is in DEFAULT_TERMS');
  }

  // Normal English sentences must remain completely untouched.
  const normal = [
    'The cat clawed the sofa yesterday.',
    'Sweep the floor before lunch.',
    'There is a merge conflict in the config file.',
    'I caught a cold and stayed home.',
    'Open the settings file and change the port to eight thousand.',
    'We need a fast API response from the server.',
    'They want an open AI ecosystem, not a closed one.',
    'The army built a super base in the desert.'
  ];
  for (const s of normal) {
    assert.equal(vocab.applyReplacements(s), s);
  }

  // Respects user replacements, auto-joins exact space-splits of user terms, and respects disable switches.
  assert.equal(
    vocab.applyReplacements('Check cube vert status.', { replacements: { 'cube vert': 'KubeVirt' } }),
    'Check KubeVirt status.'
  );
  assert.equal(
    vocab.applyReplacements('Hi Swap nil, please swap in the new file.', { terms: ['Swapnil'] }),
    'Hi Swapnil, please swap in the new file.',
    'auto-joins exact space-split of user term without touching unrelated words'
  );
  assert.equal(vocab.applyReplacements('Open clawed code.', { enabled: false }), 'Open clawed code.');
  assert.equal(
    vocab.applyReplacements('Open clawed code in cube vert.', {
      builtins: false,
      replacements: { 'cube vert': 'KubeVirt' }
    }),
    'Open clawed code in KubeVirt.'
  );
});

test(
  'every built-in vocabulary term encodes cleanly against Parakeet tokens.txt with bounded per-token boost',
  { skip: !HAS_PARAKEET },
  () => {
    const { tokenRank } = vocab.parseTokensFile(TOKENS_FILE);
    const failed = vocab.DEFAULT_TERMS.filter(t => !vocab.encodeBpe(t, tokenRank));
    assert.deepEqual(failed, [], 'Every built-in term must be representable in tokens.txt');

    // Unsupported characters (e.g. emoji) are skipped instead of failing.
    const hw = vocab.formatHotwords(['Swapnil', 'Claude Code', '🚀invalid', 'Confab', 'Supabase'], tokenRank, {
      boost: 5.0,
      userTerms: ['Swapnil']
    });
    assert.equal(hw.count, 4);
    const scores = Object.fromEntries(
      hw.text
        .trim()
        .split('\n')
        .map(l => {
          const [k, v] = l.split(' :');
          return [k, Number(v)];
        })
    );
    assert.ok(scores.Swapnil > 0 && scores.Swapnil <= vocab.USER_MAX_PER_TOKEN_SCORE);
    assert.ok(
      scores.Confab > vocab.MAX_PER_TOKEN_SCORE && scores.Confab <= vocab.USER_MAX_PER_TOKEN_SCORE,
      'Confab gets priority boost'
    );
    assert.ok(scores.Swapnil > scores.Supabase, 'user custom terms get stronger boost priority than general built-ins');
    for (const [k, score] of Object.entries(scores)) {
      const cap = k === 'Swapnil' || k === 'Confab' ? vocab.USER_MAX_PER_TOKEN_SCORE : vocab.MAX_PER_TOKEN_SCORE;
      assert.ok(score > 0 && score <= cap, `score ${score} out of safe bounds for ${k}`);
    }
  }
);

test(
  'Parakeet decoder enables modified_beam_search hotwords, handles silence cleanly, preserves overlap timestamps, and leaves no temp dirs',
  { skip: !HAS_PARAKEET },
  () => {
    const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('confab-asr-')));
    const rec = createParakeet(MODEL_ROOT, 'tdt-v2');
    const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('confab-asr-') && !beforeTmp.has(n));
    assert.deepEqual(afterTmp, [], 'Temporary BPE/hotword files must be deleted after recognizer init');
    assert.equal(rec.info.decodingMethod, 'modified_beam_search');
    assert.equal(rec.info.hotwordsCount, vocab.DEFAULT_TERMS.length);

    // Digital silence returns empty result without hallucination.
    const silent = rec.details(new Float32Array(16000));
    assert.equal(silent.text, '');
    assert.deepEqual(silent.tokens, []);

    // Low-level room noise must never emit a zero-duration hotword hallucination loop ("Claude Claude ...").
    const noise = new Float32Array(32000);
    let lp = 0,
      seed = 12345;
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      lp = 0.85 * lp + 0.15 * ((seed / 4294967296) * 2 - 1);
      noise[i] = lp * 0.002;
    }
    const noisy = rec.details(noise);
    assert.ok(
      !/claude\s+claude/i.test(noisy.text),
      'quiet noise must not hallucinate repeated hotwords: ' + noisy.text
    );

    // Real speech fixture decodes accurately with valid timestamps for overlap-text.cjs.
    const wav = readWave(path.resolve(__dirname, 'fixtures/speech-sample.wav'));
    const res = rec.details(wav.samples);
    assert.match(res.text, /Sitara.*start the next set/i);
    const overlap = contextualResult(res, {
      contextSeconds: 0.5,
      audioSeconds: wav.samples.length / 16000,
      previousText: ''
    });
    assert.ok(overlap.text.length > 0);

    // Disabling vocabulary reverts to greedy_search.
    const greedy = createParakeet(MODEL_ROOT, 'tdt-v2', { vocabulary: { enabled: false } });
    assert.equal(greedy.info.decodingMethod, 'greedy_search');
    assert.equal(greedy.info.hotwordsCount, 0);
  }
);

test('vocabulary CLI helper reads and saves custom terms while preserving unrelated settings', () => {
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.resolve('test-output/vocab-cli-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ readMode: 'off', badge: false }));
    const payloadFile = path.join(dir, 'payload.json');
    fs.writeFileSync(
      payloadFile,
      JSON.stringify({
        enabled: true,
        builtins: false,
        terms: ['MyProject', 'Swapnil'],
        replacements: { 'my project': 'MyProject' }
      })
    );
    const setRes = spawnSync(
      process.execPath,
      [path.resolve('scripts/vocabulary.cjs'), 'set', '--file', payloadFile, '--profile', dir, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(setRes.status, 0, setRes.stderr);
    const saved = JSON.parse(setRes.stdout);
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.vocabulary.terms, ['MyProject', 'Swapnil']);
    assert.deepEqual(saved.vocabulary.replacements, { 'my project': 'MyProject' });
    assert.equal(saved.vocabulary.builtins, false);

    // Other settings in settings.json must remain intact.
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(raw.readMode, 'off');
    assert.equal(raw.badge, false);

    const getRes = spawnSync(
      process.execPath,
      [path.resolve('scripts/vocabulary.cjs'), 'get', '--profile', dir, '--json'],
      { encoding: 'utf8' }
    );
    assert.equal(getRes.status, 0, getRes.stderr);
    const got = JSON.parse(getRes.stdout);
    assert.deepEqual(got.terms, ['MyProject', 'Swapnil']);
    assert.equal(got.builtinCount, vocab.DEFAULT_TERMS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test(
  'dialogs.ps1 parses cleanly and saves single-item terms and comma-separated replacement aliases',
  { skip: process.platform !== 'win32' },
  () => {
    const { spawnSync } = require('node:child_process');
    const dir = fs.mkdtempSync(path.resolve('test-output/vocab-dialog-'));
    const tmpPs1 = path.join(dir, 'dialogs-headless.ps1');
    try {
      const src = fs.readFileSync(path.resolve('src/ui/dialogs.ps1'), 'utf8');
      // Verify original dialogs.ps1 syntax with Windows PowerShell parser.
      const ps = path.join(
        process.env.SystemRoot || 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      );
      const syntax = spawnSync(
        ps,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$err=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${path.resolve('src/ui/dialogs.ps1').replace(/'/g, "''")}',[ref]$null,[ref]$err);if($err){$err|Out-String;exit 1}`
        ],
        { encoding: 'utf8' }
      );
      assert.equal(syntax.status, 0, syntax.stdout + syntax.stderr);

      // Run Show-Vocabulary save handler without opening a visible window (1 term + comma-separated aliases).
      const vocabIdx = src.indexOf('function Show-Vocabulary');
      const showIdx = src.indexOf('[void]$form.ShowDialog()', vocabIdx);
      assert.ok(vocabIdx >= 0 && showIdx > vocabIdx);
      const patchShow = snippet =>
        src.slice(0, showIdx) +
        snippet +
        src
          .slice(showIdx + '[void]$form.ShowDialog()'.length)
          .replace(
            "[void][System.Windows.Forms.MessageBox]::Show($_.Exception.Message, 'Confab', 'OK', 'Error')",
            'Write-Error $_.Exception.ToString(); exit 1'
          );

      fs.writeFileSync(
        tmpPs1,
        patchShow(
          '$txtTerms.Text = "Swapnil"; $txtRep.Text = "Swap Nid, Swap Lin -> Swapnil"; $save.GetType().GetMethod("OnClick", [Reflection.BindingFlags]"Instance,NonPublic").Invoke($save, @([EventArgs]::Empty)); if ($status.Text) { Write-Error $status.Text; exit 1 }; $form.Dispose()'
        ),
        'utf8'
      );
      const run1 = spawnSync(
        ps,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          tmpPs1,
          '-Mode',
          'vocabulary',
          '-Node',
          process.execPath,
          '-Root',
          path.resolve('.'),
          '-Profile',
          dir
        ],
        { encoding: 'utf8', timeout: 15000 }
      );
      assert.equal(run1.status, 0, run1.stdout + run1.stderr);
      const saved = profileApi.settings(dir).vocabulary;
      assert.deepEqual(saved.terms, ['Swapnil']);
      assert.deepEqual(saved.replacements, { 'Swap Nid': 'Swapnil', 'Swap Lin': 'Swapnil' });

      // Reopen without showing window and verify grouped display text round-trips cleanly.
      fs.writeFileSync(tmpPs1, patchShow('Write-Output ("REP=" + $txtRep.Text); $form.Dispose()'), 'utf8');
      const run2 = spawnSync(
        ps,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          tmpPs1,
          '-Mode',
          'vocabulary',
          '-Node',
          process.execPath,
          '-Root',
          path.resolve('.'),
          '-Profile',
          dir
        ],
        { encoding: 'utf8', timeout: 15000 }
      );
      assert.equal(run2.status, 0, run2.stdout + run2.stderr);
      assert.match(run2.stdout, /REP=Swap Nid, Swap Lin -> Swapnil/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);

test('stripHallucinationLoops removes zero-duration TDT hotword loops while keeping real repeated speech and overlap invariants intact', () => {
  // 1) Pure zero-duration hotword loop ("Claude Claude Claude") -> stripped completely.
  const loop = {
    text: 'Claude Claude Claude',
    tokens: [' C', 'l', 'a', 'ud', 'e', ' C', 'l', 'a', 'ud', 'e', ' C', 'l', 'a', 'ud', 'e'],
    timestamps: [1.04, 1.12, 1.12, 1.12, 1.12, 1.12, 1.2, 1.2, 1.2, 1.2, 1.2, 1.28, 1.28, 1.28, 1.28],
    durations: [0.08, 0, 0, 0, 0, 0.08, 0, 0, 0, 0, 0.08, 0, 0, 0, 0],
    ys_log_probs: [-3.5, -1.5, -1.5, 0.02, -0.4, -2.7, -1.3, -1.1, 0.03, 0.4, -3.0, -1.1, -1.1, 0.1, 0.4]
  };
  const stripped = stripHallucinationLoops(loop);
  assert.equal(stripped.text, '');
  assert.deepEqual(stripped.tokens, []);

  // 2) Real speech followed by a trailing zero-duration hotword loop -> keeps real speech and preserves overlap-text.cjs invariants.
  const mixed = {
    text: 'Hello there Claude Claude',
    tokens: [' Hello', ' there', ' C', 'l', 'a', 'ud', 'e', ' C', 'l', 'a', 'ud', 'e'],
    timestamps: [0.1, 0.4, 1.04, 1.12, 1.12, 1.12, 1.12, 1.12, 1.2, 1.2, 1.2, 1.2],
    durations: [0.24, 0.24, 0.08, 0, 0, 0, 0, 0.08, 0, 0, 0, 0],
    ys_log_probs: [-0.01, -0.02, -3.5, -1.5, -1.5, 0.02, -0.4, -2.7, -1.3, -1.1, 0.03, 0.4]
  };
  const cleaned = stripHallucinationLoops(mixed);
  assert.equal(cleaned.text, 'Hello there');
  assert.deepEqual(cleaned.tokens, [' Hello', ' there']);
  const ov = contextualResult(cleaned, { contextSeconds: 0.2, audioSeconds: 1.5, previousText: '' });
  assert.equal(ov.text, 'there');

  // 3) Real spoken repetition ("Claude, Claude, can you hear me?") -> completely untouched.
  const real = {
    text: 'Claude, Claude, can you hear me?',
    tokens: [' C', 'l', 'a', 'ud', 'e', ',', ' C', 'l', 'a', 'ud', 'e', ',', ' can', ' you', ' hear', ' me?'],
    timestamps: [0.08, 0.16, 0.24, 0.32, 0.32, 0.4, 0.48, 0.56, 0.72, 0.8, 0.88, 0.96, 1.04, 1.2, 1.28, 1.52],
    durations: [0.08, 0.08, 0.08, 0, 0.08, 0.08, 0.08, 0.16, 0.08, 0.08, 0.08, 0.08, 0.16, 0.08, 0.16, 0.16],
    ys_log_probs: [0.97, 0.99, 0.74, 0.99, 0.99, -0.08, 0.97, 1.0, 0.83, 1.0, 1.0, -0.03, 0, 0, 0, 0]
  };
  assert.equal(stripHallucinationLoops(real), real, 'real repeated hotword speech stays untouched');

  // 4) Standalone zero-duration low-confidence guess ("Claude." on a yawn/noise) -> dropped.
  const soloGuess = {
    text: 'Claude.',
    tokens: [' C', 'l', 'a', 'ud', 'e', '.'],
    timestamps: [0.8, 0.88, 0.88, 0.88, 0.88, 0.96],
    durations: [0.08, 0, 0, 0, 0, 0.08],
    ys_log_probs: [-3.5, -1.6, -1.6, -0.5, -0.9, -1.5]
  };
  assert.equal(stripHallucinationLoops(soloGuess).text, '', 'standalone zero-duration low-confidence guess is dropped');

  // 5) Real standalone single word ("Claude." or "Wait.") -> untouched.
  const soloReal = {
    text: 'Claude.',
    tokens: [' C', 'l', 'a', 'ud', 'e', '.'],
    timestamps: [0.08, 0.16, 0.24, 0.32, 0.32, 0.4],
    durations: [0.08, 0.08, 0.08, 0, 0.08, 0.08],
    ys_log_probs: [0.9, 0.95, 0.8, 0.95, 0.95, -0.05]
  };
  assert.equal(stripHallucinationLoops(soloReal), soloReal, 'real standalone word stays untouched');
});
