"""Evaluate Kokoro and nano-edge-tts (ONNX) on a developer-text dataset using Confab's Parakeet ASR.

Supports:
  - Raw text vs Confab normalizer (before / after dev-text rules)
  - Scoring against expected spoken_reference so spelled-out acronyms ("O N N X" / "ONNX")
    and spoken numbers are aligned fairly without hiding real mispronunciations.
  - Strictly offline (HF_HUB_OFFLINE=1, PYTHONUTF8=1).
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "assets" / "models"
NANO_DIR = MODELS_DIR / "nano-edge-tts-standalone"
VOICE = "af_heart"


def offline_env() -> dict:
    env = os.environ.copy()
    env["HF_HUB_OFFLINE"] = "1"
    env["TRANSFORMERS_OFFLINE"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def normalize_texts_node(texts: list[str], mode: str) -> list[str]:
    """Run Confab's spoken-normalizer.cjs on a list of texts.
    mode:
      - 'raw': return input unchanged
      - 'before': existing spoken-normalizer.cjs normalize(t, {devText: false})
      - 'after': spoken-normalizer.cjs normalize(t, {devText: true})
    """
    if mode == "raw":
        return list(texts)
    dev_flag = "true" if mode == "after" else "false"
    js = f"""
    const fs = require('node:fs');
    const {{normalize}} = require('./src/pc/spoken-normalizer.cjs');
    const texts = JSON.parse(fs.readFileSync(0, 'utf8'));
    const out = texts.map(t => normalize(t, {{devText: {dev_flag}}}));
    process.stdout.write(JSON.stringify(out));
    """
    res = subprocess.check_output(
        ["node", "-e", js],
        input=json.dumps(texts),
        text=True,
        cwd=str(ROOT),
        env=offline_env(),
        timeout=60,
    )
    return json.loads(res)


def synthesize_batch(engine: str, threads: int, items: list[tuple[int, str]], out_dir: Path, env: dict) -> dict[int, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    if engine == "kokoro":
        cmd = ["node", str(ROOT / "bench" / "kokoro_worker.cjs"), str(MODELS_DIR), str(threads)]
    elif engine == "nano":
        cmd = [sys.executable, "-u", str(ROOT / "bench" / "nano_bench_worker.py"), "onnx", str(NANO_DIR), str(threads), VOICE]
    else:
        raise ValueError(engine)

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        bufsize=1,
        cwd=str(ROOT),
        env=env,
    )
    try:
        while True:
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Worker exited early: {proc.stderr.read()}")
            msg = json.loads(line)
            if msg.get("type") == "ready":
                break
            if msg.get("type") == "error":
                raise RuntimeError(msg.get("message"))

        wavs: dict[int, Path] = {}
        for item_id, text in items:
            wav_path = out_dir / f"{item_id}.wav"
            proc.stdin.write(json.dumps({"type": "speak", "id": str(item_id), "text": text, "voice": VOICE, "saveWav": str(wav_path)}) + "\n")
            proc.stdin.flush()
            line = proc.stdout.readline()
            if not line:
                raise RuntimeError(f"Worker closed during item {item_id}: {proc.stderr.read()}")
            resp = json.loads(line)
            if resp.get("type") == "error":
                raise RuntimeError(f"Item {item_id} error: {resp.get('message')}")
            wavs[item_id] = wav_path
        return wavs
    finally:
        try:
            proc.stdin.write('{"type":"close"}\n')
            proc.stdin.flush()
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


def transcribe_and_score(items: list[dict], wavs: dict[int, Path], env: dict) -> dict:
    """Transcribe with Confab's Parakeet and score against spoken_reference using general spoken-token alignment."""
    js = r"""
    const fs = require('node:fs');
    const path = require('node:path');
    require('./src/power.cjs').optOutOfPowerThrottling();
    const {createParakeet} = require('./src/parakeet.cjs');
    const {readWave} = require('./src/wav.cjs');
    const {normalize: spokenForm} = require('./src/pc/spoken-normalizer.cjs');

    function resample(samples, from, to) {
      if (from === to) return samples;
      const out = new Float32Array(Math.floor(samples.length * to / from));
      for (let i = 0; i < out.length; i++) {
        const x = i * from / to, k = Math.floor(x), f = x - k;
        out[i] = (samples[k] || 0) * (1 - f) + (samples[k + 1] || 0) * f;
      }
      return out;
    }

    function tokenizeSpoken(text) {
      // Symmetrically normalize ASR orthographic conventions (e.g. Parakeet writing "config.tts",
      // "resident.ps1", "v2", "2.1.317", "160", "8080") into spoken words without hiding mispronunciations.
      let s = String(text);
      // Dotted identifier written by ASR for spoken "dot" (e.g. "config.tts" -> "config dot tts", "vad.onnx" -> "vad dot onnx")
      s = s.replace(/([A-Za-z0-9])\.([A-Za-z][A-Za-z0-9]*)/g, '$1 dot $2');
      s = s.replace(/([A-Za-z0-9])\.([A-Za-z][A-Za-z0-9]*)/g, '$1 dot $2');
      // Letter+digit glued by ASR (e.g. "ps1" -> "ps 1", "v2" -> "v 2", "rc1" -> "rc 1", "x64" -> "x 64")
      // while preserving ordinals ("1st","2nd","3rd","4th") and units handled by spokenForm.
      const expanded = spokenForm(s, {devText: false})
        .replace(/\b([A-Za-z]+)(\d+)\b/g, '$1 $2');
      const finalExpanded = spokenForm(expanded, {devText: false});
      return finalExpanded
        .toLowerCase()
        .replace(/[‘’]/g, "'")
        .replace(/[^\p{L}\p{N}']+/gu, ' ')
        .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    }

    // Collapse contiguous runs of single-letter tokens (e.g. ["o","n","n","x"] -> "onnx")
    // ONLY when aligning against a reference/hypothesis that spells letters out vs collapses them.
    // Specifically: represent each token sequence by merging runs of >=2 single-letter tokens
    // into one letter-sequence token (e.g. "o n n x" -> "onnx", "c l i" -> "cli", "p c m" -> "pcm").
    // That way:
    //   ref "o n n x runtime"  -> ["onnx", "runtime"]
    //   hyp "ONNX runtime"     -> ["onnx", "runtime"]  (0 errors!)
    //   hyp "O N N X runtime"  -> ["onnx", "runtime"]  (0 errors!)
    //   hyp "on Crustment"     -> ["on", "crustment"]  (2 errors!)
    // Single-letter real words ("a", "i") alone are length 1 so they are never merged unless adjacent to another single letter.
    // Also merge adjacent spelled-out pairs like "back off" vs "backoff" ONLY? No! Keep word boundaries honest!
    function canonicalizeSpelled(tokens) {
      const out = [];
      let i = 0;
      while (i < tokens.length) {
        if (tokens[i].length === 1 && /^[a-z]$/.test(tokens[i])) {
          let j = i;
          while (j < tokens.length && tokens[j].length === 1 && /^[a-z]$/.test(tokens[j])) j++;
          if (j - i >= 2) {
            out.push(tokens.slice(i, j).join(''));
          } else {
            out.push(tokens[i]);
          }
          i = j;
        } else {
          out.push(tokens[i]);
          i++;
        }
      }
      return out;
    }

    function editDistance(a, b) {
      let prev = Array.from({length: b.length + 1}, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
          cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
      }
      return prev[b.length];
    }

    const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
    const recognize = createParakeet(path.resolve('assets/models'), 'tdt-v2');
    const results = [];
    let totalErr = 0, totalRef = 0;
    const byCat = {};

    for (const item of payload) {
      const {samples, sampleRate} = readWave(item.wav);
      const speech = resample(samples, sampleRate, 16000);
      const clip = new Float32Array(8000 + speech.length + 12800);
      clip.set(speech, 8000);
      const hyp = recognize(clip).trim();

      const refTok = canonicalizeSpelled(tokenizeSpoken(item.spoken_reference));
      const hypTok = canonicalizeSpelled(tokenizeSpoken(hyp));
      const err = editDistance(refTok, hypTok);
      totalErr += err;
      totalRef += refTok.length;
      const c = byCat[item.category] || (byCat[item.category] = {err: 0, ref: 0});
      c.err += err;
      c.ref += refTok.length;

      results.push({
        id: item.id,
        category: item.category,
        text: item.text,
        tts_input: item.tts_input,
        spoken_reference: item.spoken_reference,
        hypothesis: hyp,
        ref_tokens: refTok,
        hyp_tokens: hypTok,
        word_errors: err,
        ref_words: refTok.length,
        wer: refTok.length ? err / refTok.length : 0,
      });
    }
    for (const c of Object.values(byCat)) c.wer = c.ref ? c.err / c.ref : 0;
    process.stdout.write(JSON.stringify({
      word_errors: totalErr,
      ref_words: totalRef,
      wer: totalRef ? totalErr / totalRef : 0,
      by_category: byCat,
      items: results,
    }));
    """
    payload = [
        {
            "id": it["id"],
            "category": it["category"],
            "text": it["text"],
            "tts_input": it["tts_input"],
            "spoken_reference": it["spoken_reference"],
            "wav": str(wavs[it["id"]]),
        }
        for it in items
    ]
    out = subprocess.check_output(
        ["node", "-e", js],
        input=json.dumps(payload),
        text=True,
        cwd=str(ROOT),
        env=env,
        timeout=300,
    )
    return json.loads(out)


def evaluate_dataset(dataset_path: Path, modes: list[str], engines: list[str], save_json: Path | None = None, save_wav_root: Path | None = None) -> dict:
    env = offline_env()
    raw_items = json.loads(dataset_path.read_text(encoding="utf-8"))
    results = {"dataset": str(dataset_path), "count": len(raw_items), "runs": {}}

    tmp_ctx = tempfile.TemporaryDirectory(prefix="confab_dev_eval_") if save_wav_root is None else None
    wav_root = save_wav_root if save_wav_root is not None else Path(tmp_ctx.name)
    try:
        for mode in modes:
            norm_texts = normalize_texts_node([it["text"] for it in raw_items], mode)
            enriched = [{**it, "tts_input": nt} for it, nt in zip(raw_items, norm_texts)]
            for eng in engines:
                threads = 6 if eng == "kokoro" else 1
                t0 = time.perf_counter()
                out_dir = wav_root / f"{eng}_{mode}"
                wavs = synthesize_batch(eng, threads, [(it["id"], it["tts_input"]) for it in enriched], out_dir, env)
                scored = transcribe_and_score(enriched, wavs, env)
                elapsed = round(time.perf_counter() - t0, 1)
                key = f"{eng}_{mode}"
                results["runs"][key] = {"engine": eng, "mode": mode, "threads": threads, "elapsed_sec": elapsed, **scored}
                print(
                    f"[{key:14s}] WER = {scored['wer']*100:5.2f}% ({scored['word_errors']:3d}/{scored['ref_words']:3d}) in {elapsed:.1f}s",
                    flush=True,
                )
    finally:
        if tmp_ctx is not None:
            tmp_ctx.cleanup()

    if save_json:
        save_json.parent.mkdir(parents=True, exist_ok=True)
        save_json.write_text(json.dumps(results, indent=2), encoding="utf-8")
    return results


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dataset", required=True)
    ap.add_argument("--modes", nargs="+", default=["raw", "before"])
    ap.add_argument("--engines", nargs="+", default=["kokoro", "nano"])
    ap.add_argument("--out", default=None)
    ap.add_argument("--show-errors", action="store_true")
    args = ap.parse_args()

    res = evaluate_dataset(
        Path(args.dataset),
        modes=args.modes,
        engines=args.engines,
        save_json=Path(args.out) if args.out else None,
    )
    if args.show_errors:
        for key, run in res["runs"].items():
            print(f"\n--- Errors for {key} ({run['wer']*100:.2f}%, {run['word_errors']}/{run['ref_words']}) ---")
            for cat, c in run["by_category"].items():
                print(f"  {cat:16s}: {c['wer']*100:5.2f}% ({c['err']}/{c['ref']})")
            for it in run["items"]:
                if it["word_errors"] > 0:
                    print(f"  #{it['id']:2d} [{it['category']}] err={it['word_errors']}/{it['ref_words']}")
                    print(f"     IN : {it['tts_input']}")
                    print(f"     REF: {it['spoken_reference']}")
                    print(f"     HYP: {it['hypothesis']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
