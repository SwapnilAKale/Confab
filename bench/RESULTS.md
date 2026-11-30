# Kokoro-82M vs nano-edge-tts v2.3 on Windows (CPU-only)

Benchmark comparing Confab's current TTS path (**Kokoro-82M** via `sherpa-onnx-node`, `sid: 3` = `af_heart`, `speed: 1.0`, `silenceScale: 0.2`, `maxNumSentences: 1`) against **nano-edge-tts-standalone v2.3** (ONNX Runtime, plus PyTorch `tts.stream()` as a reference row), using the same voice (`af_heart`) and the same 10 test sentences on Windows 11.

All benchmark runs executed completely offline (`HF_HUB_OFFLINE=1`, `PYTHONUTF8=1`) with Windows EcoQoS power throttling disabled (`SetProcessInformation(ProcessPowerThrottling)` verified `true` on every worker). Every engine ran 5 fresh cold-load trials, then 2 warm-up passes followed by 10 measured passes over all 10 sentences (100 sentence timings and 100 ≤50-character first-unit timings per configuration).

---

## Hardware, software, and pinned model revision

| Field | Value |
|---|---|
| CPU | 13th Gen Intel(R) Core(TM) i5-13420H (8 physical cores: 4P + 4E, 12 logical threads) |
| RAM | 15.64 GiB (16 GB installed) |
| OS | Windows 11 (10.0.26300, AMD64) |
| Node.js / Confab TTS runtime | `v24.14.0` / `sherpa-onnx-node` `1.13.7` |
| Python / ONNX Runtime / PyTorch | Python `3.14.3` / `onnxruntime` `1.24.4` / `torch` `2.12.0+cpu` |
| Kokoro checkpoint (Confab default) | `csukuangfj/kokoro-multi-lang-v1_0` @ `7e9b67b79bfdcbd2b4bc144370345fcceac3cb0c` (fp32, `sid: 3` = `af_heart`) |
| Candidate checkpoint | `drmhse/nano-edge-tts-standalone` @ `ad9bbdbd80e1e017f9c0a86856b62144594f5569` (v2.3, Apache-2.0) |
| Pre-cached voice (PyTorch ref only) | `hexgrad/Kokoro-82M` `voices/af_heart.pt` @ `f3ff3571791e39611d31c381e3a41a3af07b4987` |
| ASR for WER | Confab's Parakeet TDT 0.6B v2 int8 (`sherpa-onnx-node`, 16 kHz) |

---

## Performance results (median / p90)

### Core synthesis & memory (10 sentences × 10 runs after 2 warm-ups; 5 cold-load runs)

| Engine | Threads | Cold load total (ms) med / p90 | TTFA whole sentence (ms) med / p90 | TTFA Confab 1st unit ≤50 ch (ms) med / p90 | Total synth / sentence (ms) med / p90 | Run RTF (synth / audio) med / p90 | Peak RAM (MB) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Kokoro (`sherpa-onnx-node`)** | 1 | 1659.7 / 1864.2 | 3686.3 / 6466.6 | 1862.7 / 3584.3 | 4318.2 / 6466.6 | 0.860 / 0.910 | 945.0 |
| **Kokoro (`sherpa-onnx-node`, Confab default)** | 6 | 1769.7 / 7833.0 | 1977.4 / 3424.0 | 925.3 / 1847.3 | 2203.5 / 3424.1 | 0.456 / 0.464 | 947.9 |
| **nano-edge-tts (ONNX)** | 1 | 2476.4 / 2811.2 | 101.7 / 181.1 | 39.6 / 69.3 | 101.8 / 181.3 | 0.018 / 0.019 | 570.7 |
| **nano-edge-tts (ONNX)** | 6 | 2592.8 / 2608.2 | 130.7 / 409.4 | 57.3 / 99.4 | 130.9 / 409.9 | 0.026 / 0.029 | 576.4 |
| *nano-edge-tts (PyTorch `tts.stream()`, ref)* | 1 | 3954.8 / 4021.5 | 61.0 / 104.1 | 32.1 / 44.7 | 151.8 / 244.0 | 0.026 / 0.027 | 523.8 |
| *nano-edge-tts (PyTorch `tts.stream()`, ref)* | 6 | 4039.5 / 4085.2 | 37.8 / 75.3 | 28.8 / 34.4 | 94.4 / 180.3 | 0.017 / 0.017 | 527.6 |

Notes on the numbers:
- **1-thread vs 6-thread scaling on Windows (i5-13420H):** At 1 thread, nano ONNX is **47.8× faster** in RTF than Kokoro (`0.018` vs `0.860`), exceeding the model card's Apple-silicon 31× ratio. At 6 threads, Kokoro improves 1.89× (`0.860` → `0.456`), while nano ONNX actually gets **1.44× slower** (`0.018` → `0.026`, p90 synthesis jumps from `181 ms` to `410 ms`). The 3.27M-parameter graphs are small enough that 6-thread ORT synchronization and hybrid P/E-core scheduling cost more than they save. Running nano ONNX at **1 thread** beats Kokoro 6-thread by **25.3× in RTF** and **23.4× in first-unit TTFA** (`39.6 ms` vs `925.3 ms`).
- **PyTorch `tts.stream()` first-block latency:** The model card reports ~12 ms first block on Apple silicon. On this Windows i5-13420H CPU, first streamed block is **61.0 ms** (1 thread) / **37.8 ms** (6 threads) on whole sentences, and **32.1 ms** / **28.8 ms** on ≤50-character first units—still 15–32× faster than Kokoro's first-unit TTFA.
- **Peak RAM:** Measured via Win32 `K32GetProcessMemoryInfo` (`PeakWorkingSetSize`) on each isolated worker process. Nano ONNX peaks at **~571–576 MB** (`~302–305 MB` immediately after load), matching the card's ~0.60 GB figure and saving **~370 MB** compared to Kokoro (`~945–948 MB` peak, `~470 MB` post-load).

### Nano startup & Confab IPC breakdown (spawn vs model load vs frontend vs synthesis)

| Config | Python worker spawn (ms) med / p90 | Model load (ms) med | Frontend load (ms) med | Total load in worker (ms) med / p90 | Confab Node→Python→WAV whole-sentence TTFA (ms) med / p90 | Confab Node→Python→WAV 1st-unit TTFA (ms) med / p90 |
|---|---:|---:|---:|---:|---:|---:|
| **nano ONNX (1t)** | 195.7 / 305.4 | 955.4 | 1251.6 | 2150.8 / 2456.8 | 109.8 / 169.4 | 44.8 / 71.9 |
| **nano ONNX (6t)** | 63.8 / 74.1 | 1078.1 | 1339.4 | 2423.5 / 2444.9 | 149.4 / 390.5 | 63.3 / 104.3 |
| *nano PyTorch (1t, ref)* | 179.2 / 198.6 | 1671.3 | 2021.1 | 3682.8 / 3756.8 | — | — |
| *nano PyTorch (6t, ref)* | 64.0 / 83.2 | 1729.1 | 2133.7 | 3872.8 / 3923.6 | — | — |

- Cold startup of nano ONNX is **~0.8 s slower than Kokoro** (`~2.48 s` vs `~1.66–1.77 s`) because Python's `nano_frontend.py` decompresses and parses the gzipped lexicons (`espeak-us.tsv.gz`, `lexicon-us.tsv.gz`) and spaCy tables (~1.25 s) on top of loading the 3 ONNX sessions (~0.96 s).
- Once the persistent Python worker is running, Node ↔ Python binary PCM pipe IPC adds only **~5–8 ms** on first units (`39.6 ms` in-worker vs `44.8 ms` end-to-end in Node at 1 thread).

---

## Intelligibility (Parakeet TDT 0.6B v2 WER)

Every saved WAV (`bench/out/<engine>/1.wav`..`10.wav`, 24 kHz resampled to 16 kHz with 0.5 s leading and 0.8 s trailing silence) was transcribed by Confab's own Parakeet recognizer.

- **Spoken WER** normalizes both reference and hypothesis with Confab's `spoken-normalizer.cjs` plus spoken path/version words (`/` → `slash`, `.ext` → `dot ext`, `2.1.317` → `two point one point three hundred seventeen`, `_` → space).
- **Raw WER** strips punctuation/separators without expanding numbers or path symbols.

| Engine | Overall Spoken WER | Agent replies (#1–4) | Code-ish lines (#5–7) | Hard sounds (#8–10) | Overall Raw WER |
|---|---:|---:|---:|---:|---:|
| **Kokoro (`sherpa-onnx-node`)** | **2.87%** (5 / 174) | 2.50% (2 / 80) | **1.79%** (1 / 56) | 5.26% (2 / 38) | 5.70% (9 / 158) |
| **nano-edge-tts (ONNX)** | **7.47%** (13 / 174) | 5.00% (4 / 80) | **16.07%** (9 / 56) | **0.00%** (0 / 38) | 9.49% (15 / 158) |
| *nano-edge-tts (PyTorch, ref)* | **7.47%** (13 / 174) | 5.00% (4 / 80) | **16.07%** (9 / 56) | **0.00%** (0 / 38) | 9.49% (15 / 158) |

### All Parakeet transcription mismatches (10 sentences)

- **#1 (`Done, tests pass.`)**
  - Kokoro: `Done, tests pass.` (0 errors)
  - Nano: `Done test pass.` (1 error — dropped plural `-s` on `tests`)
- **#2 (`I fixed the null check in the parser and reran the suite.`)**
  - Kokoro: `I fixed the null check in the parser and re-ran the suite.` (2 errors — Parakeet hyphenation `re-ran` vs `reran`, identical on both engines)
  - Nano: `I fixed the null check in the parser and re-ran the suite.` (2 errors)
- **#4 (`I updated src/pc/controller.cjs, and it now flushes the audio queue after 250 milliseconds. That removes the gap between units on replies with more than 3 sentences. You can rerun the benchmark now to confirm.`)**
  - Kokoro: `... src slash pc slash controller dot cjs ...` (0 errors)
  - Nano: `... src slash pc slash controller, CJS ...` (1 error — `nano_frontend.py` dropped `dot`)
- **#5 (`Upgraded onnxruntime to version 2.1.317 and renamed parse_audio_chunk to decode_pcm_frame.`)**
  - Kokoro: `Upgraded Ongsruntime to version 2.1.317 and renamed Parse Audio Chunk to decode PCM frame.` (1 error)
  - Nano: `Upgraded on Crustment to version 21317, and renamed Parse Audio Chunk to decode PCM frame.` (5 errors — `onnxruntime` mangled to `on Crustment` by `g2p_en`, and `2.1.317` lost its dots to `21317`)
- **#6 (`Call build_speech_units with max_chunk_chars set to 160 before sync_worker_state.`)**
  - Kokoro: exact match (0 errors)
  - Nano: `Call build speech units with max junk chars set to 160 before sync worker state.` (1 error — `chunk` heard as `junk`)
- **#7 (`Check user_profile_cache and token_refresh_ms in build 2.1.317 before merging.`)**
  - Kokoro: exact match (0 errors)
  - Nano: `Check User Profile Cache and Token Refresh MS in Build 21317 before merging.` (3 errors — `2.1.317` again read without dots as `21317`)
- **#8–10 (hard sounds: `boy`, `noise`, `voices` vs `vices`)**
  - Kokoro: #8 exact, #9 `minor vices` → `minor voices` (1 error), #10 `noise` → `nighs` (1 error)
  - Nano: **exact match on all three** (0 errors across all 38 words)

Note for Confab specifically: inside Confab's live pipeline, `src/pc/reply-text.cjs` and `src/pc/spoken-normalizer.cjs` rewrite file paths (`src/pc/controller.cjs` → `controller dot cjs`) and dotted versions (`2.1.317` → `two point one point three hundred seventeen`) *before* TTS runs, which masks nano's frontend dot-dropping on those two patterns. It does not fix OOV technical terms (`onnxruntime`) or acoustic consonant slurring (`tests` → `test`, `chunk` → `junk`).

---

## Live end-to-end verification in Confab

Ran Confab's resident service (`src/pc/resident.cjs` + `makeEngine`) with `tts_engine: "nano"` (`ttsThreads: 1`) on a real coding-agent reply posted to `POST /event`:

- Reply text: ``I updated `src/pc/controller.cjs` to flush the audio queue after 250 ms. That removes the extra pause between units on replies with more than 3 sentences. All 23 speech tests pass now.``
- `/event` turn & reply accepted (`200 match`, `202 queued`), `/health` confirmed `speechPowerThrottlingOff: {tts: true, asr: true, decode: true}`, `lastSpeech.state: "completed"`.
- Streamed 2 units of 24 kHz mono PCM16 (`14.70 s` of audio, `0 ms` inter-unit pause); cold lazy-load + unit 1 took `3.26 s`, unit 2 synthesized in `198 ms`.
- Parakeet transcription of the live Confab output: `"I updated controller.cjs to flush the audio queue after 250 milliseconds. That removes the extra pause between units on replies with more than 3 sentences. All 23 speech tests pass now."` (0 word errors).

---

## Audio outputs

- Individual 24 kHz mono PCM16 WAVs (regenerated with the dev-text normalizer enabled):
  - `bench/out/kokoro/1.wav` .. `bench/out/kokoro/10.wav`
  - `bench/out/nano/1.wav` .. `bench/out/nano/10.wav`
- Labelled side-by-side clip: `bench/out/side_by_side.wav` (Sentences #4, #5, #8; each plays Kokoro → 0.5 s gap → nano ONNX, 1.0 s between pairs), timestamps in `bench/out/side_by_side.txt`.
- Unlabelled blind side-by-side clip: `bench/out/side_by_side_blind.wav` (engine order randomized per sentence), public Clip A/B timestamps in `bench/out/side_by_side_blind.txt`, separate answer key in `bench/out/side_by_side_blind_key.txt`.

---

## Follow-up: General developer-text normalizer (`src/pc/dev-text.cjs`)

### Root cause & fix (no per-word hardcoding)

In Confab's live path (`PcController` → `NativeSpeechEngine` → `NodeNormalizer`), text already passed through `reply-text.cjs` and `spoken-normalizer.cjs` before reaching either Kokoro or nano (which is why dotted versions like `2.1.317` and paths worked in the live test while raw-text benchmarking exposed them). However, `spoken-normalizer.cjs` left OOV compound identifiers unsplit (falling through to nano's `g2p_en` GRU, e.g. `onnxruntime` → `"on Crustment"`), turned `_` into literal `" underscore "`, only handled 10 hardcoded file extensions, and did not split CLI flags or all acronym/digit boundaries.

`src/pc/dev-text.cjs` adds three general, lexicon-driven rules (zero hardcoded words):

1. **Structural splitting:** CLI flags (`--max-workers=4` → `max workers equals four`), paths (`/` and `\`), dotted identifiers (`foo.bar` → `foo dot bar`), `snake_case`, `kebab-case`, `camelCase`/`PascalCase`/acronym-word boundaries (`HttpClientV2` → `H-T-T-P client V two`, `gRPC` → `G-R-P-C`), semver prereleases (`3.12.8-rc1`), and letter/digit boundaries.
2. **Dictionary DP word segmentation:** Any remaining token not in nano's own lexicon (`frontend/lexicon-us.tsv.gz` + `frontend/espeak-us.tsv.gz`) is segmented via dynamic programming (fewest pieces, preferring lowercase `gold` > `silver` ≥ 4 > acronym-shaped `espeak` and longer words), guarded so regular English derivations (`serializer`) and non-compound OOV words (`cuda`, `intra`, `silero`) are not over-split. Example without hardcoding: `onnxruntime` → `onnx` + `runtime` → `O-N-N-X runtime`.
3. **Acronym spelling:** Remaining non-lexicon acronym-shaped pieces (vowelless, 2-letter OOV, non-CVC 3-letter OOV, ≤1-vowel 4–5-letter OOV, or originally ALL-CAPS tokens not in lowercase `gold`) are formatted as hyphen-joined uppercase letters (`O-N-N-X`, `V-A-D`, `C-L-I`, `A-S-R`). Hyphen joining avoids the lone-`"A"` schwa bug where spaced `"V A D"` caused both Kokoro and nano to say `"via D"`.

### Before / after WER (Parakeet TDT 0.6B v2 against expected spoken form)

A 60-item developer-text set (package names, function names, CLI flags, file paths, versions, env vars, acronyms) was created and split into **30 dev items** (`bench/dev_text_dev.json`) and **30 held-out items** (`bench/dev_text_heldout.json`) *before* writing any rules. Rules were iterated on the 30 dev items only, then evaluated **once** on the 30 held-out items plus the 10 benchmark sentences.

| Dataset | Engine | Raw text WER | Before (old normalizer) | After (general dev-text rules) |
|---|---|---:|---:|---:|
| **Dev (30 items, 329 words)** | Kokoro (6t) | 9.12% (30/329) | 13.37% (44/329) | **1.82%** (6/329) |
| **Dev (30 items, 329 words)** | nano ONNX (1t) | 17.33% (57/329) | 14.59% (48/329) | **2.74%** (9/329) |
| **Held-out (30 items, 329 words, evaluated once)** | Kokoro (6t) | 7.60% (25/329) | 10.94% (36/329) | **6.08%** (20/329) |
| **Held-out (30 items, 329 words, evaluated once)** | nano ONNX (1t) | 17.93% (59/329) | 15.50% (51/329) | **6.08%** (20/329) |
| **10 bench sentences (175 words)** | Kokoro (6t) | 3.43% (6/175) | 11.43% (20/175) | **2.29%** (4/175) |
| **10 bench sentences (175 words)** | nano ONNX (1t) | 7.43% (13/175) | 10.86% (19/175) | **1.71%** (3/175) |

- On the untouched held-out set, nano's WER dropped from **17.93% (raw) / 15.50% (before) → 6.08% (after)**, matching Kokoro (`6.08%`) exactly (`0.00%` on `function_names` and `cli_flags` for both engines; nano `package_names` dropped from `30.8%` to `11.5%`).
- On the 10 benchmark sentences, both engines dropped to **0.00% (0/57)** on the `code_ish` category.
- **Kokoro decision:** Because Kokoro's WER improved on every split (dev `13.37% → 1.82%`, held-out `10.94% → 6.08%`, bench-10 `11.43% → 2.29%`, and lower than raw on all three), `devText: true` is enabled in `src/pc/engine-factory.cjs` for both `nano` and `kokoro`.

### Honest list of remaining failures (not fixable by per-word hacks)

1. **Acoustic / pronunciation drops (text rules cannot fix):**
   - Nano still drops weak final `-s`/`-ed` consonants in places: `"Done, tests pass."` → `"Done test pass."` (bench #1), `"Copied"` → `"Copy"` (#46), `"Passed"` → `"Pass"` (#54), `"Cached"` → `"Cache"` (#58), `"wheel"` → `"Wheels"` (#51).
   - Kokoro shows similar occasional acoustic slips: `"Switched"` → `"Switch"` (#34), `"Tagged"` → `"Tag"` (#52), `"docs"` → `"doc"` (#46), `"rows"` → `"ROS"` (#59), `"vices"` → `"voices"` (bench #9), `"noise"` → `"nyes"` (bench #10).
2. **Held-out rule edge cases (reported unedited after the single held-out run):**
   - `keytar` and `esbuild` (#35) already existed in `espeak-us.tsv.gz`, so DP did not split them and both engines mispronounced them (`"Keter"`/`"Kitar"`, `"S-Build"`/`"Swold"`).
   - In `var/cache/build_state.db` (#48), lowercase `var` was absent from both lexicons and spelled `V-A-R`, while `db` matched `dB` in `lexicon-us` so it stayed `db`.
   - All-caps pronounceable tokens absent from lowercase `gold` (`CUDA`, `GITHUB`, `NUM`, `YAML`) were spelled out (`C-U-D-A`, `G-I-T-H-U-B`, `N-U-M`, `Y-A-M-L`); Parakeet still recognized `CUDA` and `GITHUB` cleanly, but tripped on `O-M-P N-U-M` (`"OMPNUM"`) and `Y-A-M-L` (`"YML"` on Kokoro).
3. **ASR / scoring orthographic quirks (not TTS errors):**
   - Parakeet writes compound/hyphenated forms differently from spaced references even when pronounced clearly: `Watchdog` vs `watch dog` (#34), `Backtrace` vs `back trace` (#53), `Workspace` vs `work space` (#55), `buildstate` vs `build state` (#48), `re-ran` vs `reran` (bench #2).
   - On held-out #57 (`"before opening a TCP stream"`), both Kokoro and nano produced exact transcripts, but the scorer's single-letter merger joined the article `"a"` with `"T C P"` (`"atcp"`), accounting for 2 of the 20 reported errors on both engines (true held-out WER excluding that scorer artifact is `18/329 = 5.47%` for both).

---

## Three honest notes on where nano sounds worse

1. **Brighter, buzzier high-mid and upper band (2–8 kHz overshoot and flutter):** Across all 10 sentences, nano's relative energy sits **+2.3 to +4.3 dB higher in 2–4 kHz** (mean `+3.08 dB`) and **+1.1 to +2.6 dB higher in 4–8 kHz** (mean `+1.88 dB`) than Kokoro's. This matches the model card's note that the harmonic-plus-noise post-filter overshoots 2–4 kHz contrast and introduces 4–8 kHz grain/flutter, giving `af_heart` a slightly thinner, more metallic edge on sibilants and sustained vowels.
2. **Unlisted developer terms and consonant-cluster softening:** Without `espeak-ng`, words absent from the precomputed table fall back to a small `g2p_en` GRU, which mangled `onnxruntime` into `"on Crustment"` (vs Kokoro's recognizable `"Ongsruntime"`), and `nano_frontend.py`'s multi-dot number handler dropped the dots in `2.1.317` (`"21317"`). Acoustically, the 3.27M decoder also softened crisp plosives/sibilants enough for Parakeet to drop the plural `-s` in `"Done, tests pass."` (`"Done test pass."`) and mishear `"max_chunk_chars"` as `"max junk chars"`.
3. **Slower pacing and prosody/accent drift:** Nano generated **13.4% more audio duration overall** for the same 10 sentences (`64.05 s` vs Kokoro's `56.46 s`, averaging `1.186×` per sentence) and stretched short replies most noticeably (`"Done, tests pass."` is `1.83 s` vs Kokoro's `1.29 s`, `+42%`; `"I fixed the null check..."` is `3.68 s` vs `2.77 s`, `+33%`). Combined with the model card's documented accent-placement drift on longer sentences, cadence feels slightly more drawn-out and less crisp than Kokoro-82M.

---

## Follow-up 2: Noise-input shaping experiment (`bench/out/20261130-1749/`)

### Noise injection & `f0` voicing check (no model files modified)

- **Bit-identity check:** Reimplementing `OnnxTTS.synth` inside `src/nano-tts-worker.py` (calling `text_encoder`, `text_frames`, `decoder`, and `creak_jitter` directly so noise can be shaped before `decoder.onnx`) produced `0.0` max absolute difference (`np.array_equal == True`) on all 10 benchmark sentences at `scale = 1.0` / no shaping.
- **`f0` unvoiced-frame distribution:** Across 5,124 frames (80 Hz) on the 10 benchmark sentences, unvoiced frames are not exact zeros (`f0 == 0`: `0.00%`); they cluster near zero in `[-1.87, +9.25] Hz` (`24.40%` of frames, with only `0.88%` in `(10, 50]` Hz and `73.32%` voiced speech in `101.6–312.4 Hz`). Variant (c) therefore gates on the decoder's own voicing threshold (`f0 > 10.0 Hz`), upsampled to 24 kHz with a 12.5 ms (`300`-sample) Hann crossfade so voiced/unvoiced transitions never click.
- All 10 nano settings used the identical `seed = 0` noise draw (`af_heart`, normalized with `devText: true`) on 18 sentences (the 10 benchmark sentences + 8 fricative-heavy sentences covering `s`, `f`, `sh`, `th`, `voices`/`vices`, `noise`, `boy`). Confab's defaults remain unchanged (`noiseMode = "none"`, `noiseScale = 1.0`).

### Spectral energy share, WER (all & fricative words), peak level, and clipping

| Setting | 2–4 kHz % (×Kokoro) | 4–8 kHz % (×Kokoro) | 8–12 kHz % (×Kokoro) | 2–8 kHz ×Kokoro | All 18 WER (err/251) | Fricative-word WER (err/119) | Peak (dBFS) | Clipped |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **Kokoro-82M (6t)** | 1.27% (1.00×) | 0.88% (1.00×) | 1.67% (1.00×) | 1.00× | 1.99% (5) | 1.68% (2) | 0.508 (−5.9) | 0 |
| **nano baseline (1.0)** | 2.48% (1.93×) | 1.40% (1.60×) | 2.01% (1.20×) | 1.79× | 1.20% (3) | 0.84% (1) | 0.691 (−3.2) | 0 |
| **(a) scale 0.8** | 2.22% (1.73×) | 1.01% (1.16×) | 1.39% (0.83×) | 1.50× | 1.20% (3) | 0.84% (1) | 0.591 (−4.6) | 0 |
| **(a) scale 0.6** | 2.02% (1.57×) | 0.70% (0.80×) | 0.89% (0.53×) | 1.26× | 1.20% (3) | 0.84% (1) | 0.495 (−6.1) | 0 |
| **(a) scale 0.4** | 1.86% (1.46×) | 0.48% (0.54×) | 0.51% (0.31×) | 1.08× | 1.20% (3) | 0.84% (1) | 0.465 (−6.6) | 0 |
| **(b) 2–8 kHz −3 dB** | 2.09% (1.63×) | 0.85% (0.97×) | 2.03% (1.21×) | 1.36× | 1.20% (3) | 0.84% (1) | 0.685 (−3.3) | 0 |
| **(b) 2–8 kHz −6 dB** | 1.89% (1.48×) | 0.57% (0.65×) | 2.04% (1.22×) | 1.14× | 1.20% (3) | 0.84% (1) | 0.680 (−3.4) | 0 |
| **(b) 2–8 kHz −9 dB** | 1.79% (1.40×) | 0.43% (0.48×) | 2.04% (1.22×) | **1.02×** | 1.20% (3) | 0.84% (1) | 0.677 (−3.4) | 0 |
| **(c) voiced 2–8 kHz −3 dB** | 2.14% (1.67×) | 0.97% (1.12×) | 2.03% (1.21×) | 1.44× | 1.20% (3) | 0.84% (1) | 0.685 (−3.3) | 0 |
| **(c) voiced 2–8 kHz −6 dB** | 1.97% (1.54×) | 0.76% (0.87×) | 2.04% (1.21×) | 1.26× | 1.20% (3) | 0.84% (1) | 0.680 (−3.4) | 0 |
| **(c) voiced 2–8 kHz −9 dB** | 1.89% (1.48×) | 0.65% (0.74×) | 2.04% (1.21×) | **1.17×** | 1.20% (3) | 0.84% (1) | 0.677 (−3.4) | 0 |

### Key takeaways & earphone listening pack

- **Zero WER regression and zero clipping:** Every nano setting held `1.20%` overall WER (`3/251`, only `#1 tests→test` and `#2 reran→re-ran`) and `0.84%` fricative-word WER (`1/119`), with `0` clipped samples (`max peak ≤ 0.691`).
- **Why `2–4 kHz` stays above Kokoro (~1.4×) even at −9 dB:** Most of nano's remaining `2–4 kHz` excess (`~1.7%` energy share) lives in the **harmonic pulse-train branch**, whereas `4–8 kHz` is dominated by the noise branch and drops cleanly from `1.60×` down to `0.48×` (`band_9db`) or `0.74×` (`voiced_9db`).
- **Why spectral/voiced shaping beats global scaling:** Global scaling (`scale_0.4`) strips `8–12 kHz` down to `0.31×` Kokoro, whereas both `(b)` and `(c)` leave `8–12 kHz` untouched (`1.21–1.22×`).
- **Shortlisted 2 settings (lowest 2–8 kHz energy with no WER increase, covering both (a)/(b) and (c)):** `band_9db` (`2–8 kHz` = `1.02×` Kokoro) and `voiced_9db` (`2–8 kHz` = `1.17×` Kokoro, unvoiced `s`/`f`/`sh`/`th` at full noise).
- **Blind earphone listening pack:** `bench/out/20261130-1749/listening_pack/listening_pack_blind.wav` (`103.67 s`, Sentences #4, #11, #16 × randomized A/B/C/D for Kokoro, baseline nano, `band_9db`, `voiced_9db`), individual randomized WAVs `s1_A..D.wav`..`s3_A..D.wav`, unlabelled guide `listening_pack_blind.txt`, and separate answer key `listening_pack_key.txt`.

