"""Experiment: reduce nano-edge-tts 2-8 kHz hiss by shaping the ONNX decoder noise input.

Tests 10 nano settings (all with seed=0) against Kokoro (af_heart, 6t):
  - baseline: scale 1.0, no shaping (bit-identity checked against OnnxTTS.__call__)
  - (a) global scale: 0.8, 0.6, 0.4
  - (b) 2-8 kHz band attenuation: -3, -6, -9 dB
  - (c) voicing-gated 2-8 kHz attenuation (f0 > 10 Hz, 12.5 ms Hann crossfade): -3, -6, -9 dB

Writes every run to a fresh timestamped directory bench/out/<YYYYMMDD-HHMM>/ and never overwrites earlier runs.
"""
import argparse
import datetime
import importlib.util
import json
import math
import os
import secrets
import subprocess
import sys
import time
import wave
from pathlib import Path

import numpy as np

from eval_dev_text import normalize_texts_node, offline_env

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "assets" / "models"
NANO_DIR = MODELS_DIR / "nano-edge-tts-standalone"
BENCH10_PATH = ROOT / "bench" / "bench10_eval.json"
SR = 24000
VOICE = "af_heart"
SEED = 0

# Additional fricative-heavy & hard-sounds sentences (s, f, sh, th, voices/vices, noise, boy)
HARD_FRICATIVE_ITEMS = [
    {"id": 11, "category": "fricatives", "text": "Six fresh fish shift softly through shallow shadows.", "spoken_reference": "Six fresh fish shift softly through shallow shadows."},
    {"id": 12, "category": "fricatives", "text": "Finish the fifth and sixth shell scripts before Thursday.", "spoken_reference": "Finish the fifth and sixth shell scripts before Thursday."},
    {"id": 13, "category": "fricatives", "text": "Smooth surface paths suppress hiss without softening fricatives.", "spoken_reference": "Smooth surface paths suppress hiss without softening fricatives."},
    {"id": 14, "category": "fricatives", "text": "She shuffled three thick sheaves of safe system files.", "spoken_reference": "She shuffled three thick sheaves of safe system files."},
    {"id": 15, "category": "fricatives", "text": "Fix the fast threshold switch so tests pass cleanly.", "spoken_reference": "Fix the fast threshold switch so tests pass cleanly."},
    {"id": 16, "category": "fricatives", "text": "The boy noticed sharp hiss on voices, vices, and soft noise.", "spoken_reference": "The boy noticed sharp hiss on voices, vices, and soft noise."},
    {"id": 17, "category": "fricatives", "text": "Both voices and vices sound crisp when the boy cuts fan noise.", "spoken_reference": "Both voices and vices sound crisp when the boy cuts fan noise."},
    {"id": 18, "category": "fricatives", "text": "Flush the short speech buffer and refresh the session cache.", "spoken_reference": "Flush the short speech buffer and refresh the session cache."},
]

# Settings sweep (same seed=0 for all nano settings)
NANO_SETTINGS = [
    {"name": "baseline",   "variant": "baseline", "noise_mode": "none",        "noise_scale": 1.0, "noise_atten_db": 0.0, "label": "nano baseline (1.0)"},
    {"name": "scale_0.8",  "variant": "a_scale",  "noise_mode": "scale",       "noise_scale": 0.8, "noise_atten_db": 0.0, "label": "nano scale 0.8"},
    {"name": "scale_0.6",  "variant": "a_scale",  "noise_mode": "scale",       "noise_scale": 0.6, "noise_atten_db": 0.0, "label": "nano scale 0.6"},
    {"name": "scale_0.4",  "variant": "a_scale",  "noise_mode": "scale",       "noise_scale": 0.4, "noise_atten_db": 0.0, "label": "nano scale 0.4"},
    {"name": "band_3db",   "variant": "b_band",   "noise_mode": "band",        "noise_scale": 1.0, "noise_atten_db": 3.0, "label": "nano 2-8 kHz -3 dB"},
    {"name": "band_6db",   "variant": "b_band",   "noise_mode": "band",        "noise_scale": 1.0, "noise_atten_db": 6.0, "label": "nano 2-8 kHz -6 dB"},
    {"name": "band_9db",   "variant": "b_band",   "noise_mode": "band",        "noise_scale": 1.0, "noise_atten_db": 9.0, "label": "nano 2-8 kHz -9 dB"},
    {"name": "voiced_3db", "variant": "c_voiced", "noise_mode": "voiced_band", "noise_scale": 1.0, "noise_atten_db": 3.0, "label": "nano voiced 2-8 kHz -3 dB"},
    {"name": "voiced_6db", "variant": "c_voiced", "noise_mode": "voiced_band", "noise_scale": 1.0, "noise_atten_db": 6.0, "label": "nano voiced 2-8 kHz -6 dB"},
    {"name": "voiced_9db", "variant": "c_voiced", "noise_mode": "voiced_band", "noise_scale": 1.0, "noise_atten_db": 9.0, "label": "nano voiced 2-8 kHz -9 dB"},
]

# 3 sentences for the earphone listening pack:
#   #4: 3-sentence typical agent reply with path & numbers
#   #11: dense unvoiced fricatives (s, f, sh, th)
#   #16: hard sounds + hiss + voices/vices + boy + noise
LISTENING_PACK_IDS = [4, 11, 16]


def load_onnx_tts(folder: str, threads: int):
    onnx_tts_path = os.path.join(folder, "onnx_tts.py")
    spec = importlib.util.spec_from_file_location("nano_onnx_tts", onnx_tts_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod, mod.OnnxTTS(folder=folder, threads=threads), int(mod.SR)


def build_band_gain_curve(n_samples: int, sample_rate: int, atten_db: float,
                          low_hz: float = 2000.0, high_hz: float = 8000.0,
                          taper_hz: float = 100.0) -> np.ndarray:
    freqs = np.fft.rfftfreq(n_samples, d=1.0 / sample_rate)
    gain = float(10.0 ** (-atten_db / 20.0))
    H = np.ones_like(freqs, dtype=np.float64)
    in_flat = (freqs >= low_hz + taper_hz) & (freqs <= high_hz - taper_hz)
    H[in_flat] = gain
    if taper_hz > 0.0:
        lo_ramp = (freqs > low_hz - taper_hz) & (freqs < low_hz + taper_hz)
        if np.any(lo_ramp):
            t = (freqs[lo_ramp] - (low_hz - taper_hz)) / (2.0 * taper_hz)
            H[lo_ramp] = 1.0 + (gain - 1.0) * 0.5 * (1.0 - np.cos(np.pi * t))
        hi_ramp = (freqs > high_hz - taper_hz) & (freqs < high_hz + taper_hz)
        if np.any(hi_ramp):
            t = (freqs[hi_ramp] - (high_hz - taper_hz)) / (2.0 * taper_hz)
            H[hi_ramp] = gain + (1.0 - gain) * 0.5 * (1.0 - np.cos(np.pi * t))
    return H


def voicing_mask_from_f0(f0_frames: np.ndarray, hop: int = 300,
                         threshold_hz: float = 10.0, fade_samples: int = 300) -> np.ndarray:
    voiced = (np.asarray(f0_frames, dtype=np.float32) > threshold_hz).astype(np.float32)
    sample_mask = np.repeat(voiced, hop)
    if fade_samples <= 1 or len(sample_mask) == 0:
        return sample_mask
    k = int(fade_samples)
    if k % 2 == 0:
        k += 1
    win = np.hanning(k).astype(np.float32)
    win_sum = float(win.sum())
    if win_sum > 0.0:
        win /= win_sum
    pad = k // 2
    padded = np.pad(sample_mask, (pad, pad), mode="edge")
    smooth = np.convolve(padded, win, mode="valid")
    return np.clip(smooth, 0.0, 1.0).astype(np.float32)


def shape_noise(raw_noise: np.ndarray, f0_frames: np.ndarray, sample_rate: int,
                noise_mode: str = "none", noise_scale: float = 1.0,
                noise_atten_db: float = 0.0, low_hz: float = 2000.0,
                high_hz: float = 8000.0, fade_samples: int = 300) -> np.ndarray:
    if noise_mode in (None, "", "none") and float(noise_scale) == 1.0 and float(noise_atten_db) == 0.0:
        return raw_noise
    if noise_mode == "scale" or (noise_mode in (None, "", "none") and float(noise_scale) != 1.0):
        scale = np.float32(noise_scale)
        return raw_noise if scale == 1.0 else (raw_noise * scale).astype(np.float32)
    if noise_mode in ("band", "voiced_band"):
        atten = float(noise_atten_db)
        if atten == 0.0:
            return raw_noise
        L = raw_noise.shape[1]
        H = build_band_gain_curve(L, sample_rate, atten, low_hz=low_hz, high_hz=high_hz)
        shaped_1d = np.fft.irfft(np.fft.rfft(raw_noise[0]) * H, n=L).astype(np.float32)
        if noise_mode == "band":
            return shaped_1d[None, :]
        mask = voicing_mask_from_f0(f0_frames, hop=300, threshold_hz=10.0, fade_samples=fade_samples)
        return ((1.0 - mask) * raw_noise[0] + mask * shaped_1d).astype(np.float32)[None, :]
    raise ValueError(f"Unknown noise_mode: {noise_mode}")


def synthesize_onnx(onnx_mod, tts, text: str, voice: str = "af_heart", speed: float = 1.0,
                    seed: int = 0, sample_rate: int = 24000, noise_mode: str = "none",
                    noise_scale: float = 1.0, noise_atten_db: float = 0.0) -> np.ndarray:
    parts = []
    for ids, tags, style in tts.processor(text, voice):
        style_f32 = style.astype(np.float32)
        h, feat, dur = tts.s["text_encoder"].run(
            None,
            {"ids": np.array([ids]), "tags": np.array([tags]), "style": style_f32, "speed": np.array([speed], np.float32)},
        )
        asr, f0, en = tts.s["text_frames"].run(
            None,
            {"hidden": h, "feat": feat, "dur": dur, "style": style_f32, "frames": np.zeros(int(dur.sum()), np.float32)},
        )
        L = f0.shape[1] * 300
        raw_noise = np.random.default_rng(seed).standard_normal((1, L)).astype(np.float32)
        noise = shape_noise(
            raw_noise, f0[0], sample_rate=sample_rate,
            noise_mode=noise_mode, noise_scale=noise_scale, noise_atten_db=noise_atten_db,
        )
        jitter = onnx_mod.creak_jitter(L, np.random.default_rng(1))[None]
        y = tts.s["decoder"].run(
            None,
            {"asr": asr, "f0": f0, "energy": en, "style": style_f32, "noise": noise, "jitter": jitter},
        )[0][0]
        parts.append(y)
    return np.concatenate(parts) if parts else np.zeros(0, np.float32)


def save_wav16(path: Path, y_f32: np.ndarray, sr: int = SR) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = (np.clip(y_f32, -1.0, 1.0) * 32767.0).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def read_wav16_f32(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        raw = w.readframes(w.getnframes())
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def synthesize_kokoro_f32(items: list[dict], out_dir: Path, env: dict) -> dict[int, tuple[Path, np.ndarray]]:
    """Run Confab's exact Kokoro (6t, sid=3) and return both saved WAV path and exact float32 waveform."""
    out_dir.mkdir(parents=True, exist_ok=True)
    js = r"""
    const fs = require('node:fs');
    const path = require('node:path');
    require('./src/power.cjs').optOutOfPowerThrottling();
    const {createTTS, sherpa} = require('./src/speech.cjs');
    const cfg = JSON.parse(fs.readFileSync(0, 'utf8'));
    const tts = createTTS(path.resolve('assets/models'), 6);
    const out = [];
    for (const it of cfg.items) {
      const audio = tts.generate({
        text: it.tts_input,
        generationConfig: new sherpa.GenerationConfig({sid: 3, speed: 1.0, silenceScale: 0.2}),
      });
      const f32 = Float32Array.from(audio.samples);
      const rawPath = path.join(cfg.outDir, `${it.id}.f32`);
      fs.writeFileSync(rawPath, Buffer.from(f32.buffer));
      out.push({id: it.id, rawPath, n: f32.length, sr: audio.sampleRate || 24000});
    }
    process.stdout.write(JSON.stringify(out));
    """
    res = subprocess.check_output(
        ["node", "-e", js],
        input=json.dumps({"items": items, "outDir": str(out_dir)}),
        text=True,
        cwd=str(ROOT),
        env=env,
        timeout=300,
    )
    rows = json.loads(res)
    result = {}
    for r in rows:
        raw_path = Path(r["rawPath"])
        y = np.frombuffer(raw_path.read_bytes(), dtype="<f4").copy()
        raw_path.unlink(missing_ok=True)
        wav_path = out_dir / f"{r['id']}.wav"
        save_wav16(wav_path, y, SR)
        result[r["id"]] = (wav_path, y)
    return result


def band_metrics(y: np.ndarray, sr: int = SR) -> dict:
    """Compute 2-4, 4-8, 8-12, and 2-8 kHz energy shares (fraction of total STFT energy), peak, and clipped count."""
    y = np.asarray(y, dtype=np.float32)
    peak = float(np.max(np.abs(y))) if len(y) else 0.0
    peak_dbfs = 20.0 * math.log10(max(peak, 1e-12))
    clipped = int(np.sum(np.abs(y) >= 1.0))

    n_fft = 1024
    hop = 256
    win = np.hanning(n_fft).astype(np.float32)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    n_frames = max(1, (len(y) - n_fft) // hop + 1)
    power = np.zeros(len(freqs), dtype=np.float64)
    for i in range(n_frames):
        seg = y[i * hop : i * hop + n_fft]
        if len(seg) < n_fft:
            seg = np.pad(seg, (0, n_fft - len(seg)))
        spec = np.fft.rfft(seg * win)
        power += (spec.real ** 2 + spec.imag ** 2)

    total = float(np.sum(power[freqs >= 50.0])) + 1e-18
    e_2_4 = float(np.sum(power[(freqs >= 2000.0) & (freqs < 4000.0)])) / total
    e_4_8 = float(np.sum(power[(freqs >= 4000.0) & (freqs < 8000.0)])) / total
    e_8_12 = float(np.sum(power[(freqs >= 8000.0) & (freqs <= 12000.0)])) / total
    e_2_8 = e_2_4 + e_4_8
    return {
        "share_2_4": e_2_4,
        "share_4_8": e_4_8,
        "share_8_12": e_8_12,
        "share_2_8": e_2_8,
        "peak": peak,
        "peak_dbfs": peak_dbfs,
        "clipped": clipped,
        "n_samples": int(len(y)),
    }


def score_parakeet_with_fricatives(all_runs: dict[str, list[dict]], env: dict) -> dict:
    """Transcribe all settings in one Parakeet load and compute bench10, hard, overall, and fricative-word WER."""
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
      let s = String(text);
      s = s.replace(/([A-Za-z0-9])\.([A-Za-z][A-Za-z0-9]*)/g, '$1 dot $2');
      s = s.replace(/([A-Za-z0-9])\.([A-Za-z][A-Za-z0-9]*)/g, '$1 dot $2');
      const expanded = spokenForm(s, {devText: false}).replace(/\b([A-Za-z]+)(\d+)\b/g, '$1 $2');
      return spokenForm(expanded, {devText: false})
        .toLowerCase()
        .replace(/[‘’]/g, "'")
        .replace(/[^\p{L}\p{N}']+/gu, ' ')
        .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    }

    function canonicalizeSpelled(tokens) {
      const out = [];
      let i = 0;
      while (i < tokens.length) {
        if (tokens[i].length === 1 && /^[a-z]$/.test(tokens[i]) && tokens[i] !== 'a' && tokens[i] !== 'i') {
          let j = i;
          while (j < tokens.length && tokens[j].length === 1 && /^[a-z]$/.test(tokens[j])) j++;
          if (j - i >= 2) out.push(tokens.slice(i, j).join(''));
          else out.push(tokens[i]);
          i = j;
        } else {
          out.push(tokens[i]);
          i++;
        }
      }
      return out;
    }

    // Check whether a spoken word contains a target fricative (s, f, sh, th, z, v, ch, x)
    // excluding tiny function words ("is","as","of","to","the","this","that","for","so","from","if").
    const FUNC_SKIP = new Set(['the','a','an','of','to','in','on','at','for','from','by','is','as','so','if','and','or','it','this','that','with','you','can','now','all','are','was','were','not','has','have','had','more','than','then','when','while','after','before','into','over','about']);
    function isFricativeWord(w) {
      if (FUNC_SKIP.has(w) || w.length < 2) return false;
      return /(?:sh|th|s|f|x|ce|ci|cy|v|z)/.test(w);
    }

    // Backtracking Levenshtein alignment so we can measure errors on fricative words accurately.
    function alignAndScore(ref, hyp) {
      const m = ref.length, n = hyp.length;
      const dp = Array.from({length: m + 1}, () => new Int32Array(n + 1));
      for (let i = 0; i <= m; i++) dp[i][0] = i;
      for (let j = 0; j <= n; j++) dp[0][j] = j;
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
          dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
        }
      }
      let i = m, j = n;
      let fricTotal = 0, fricErr = 0;
      const fricMismatches = [];
      while (i > 0 || j > 0) {
        if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
          const rw = ref[i - 1], hw = hyp[j - 1];
          if (isFricativeWord(rw)) {
            fricTotal++;
            if (rw !== hw) { fricErr++; fricMismatches.push([rw, hw]); }
          }
          i--; j--;
        } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
          const rw = ref[i - 1];
          if (isFricativeWord(rw)) {
            fricTotal++;
            fricErr++;
            fricMismatches.push([rw, '<del>']);
          }
          i--;
        } else {
          j--;
        }
      }
      fricMismatches.reverse();
      return {errors: dp[m][n], refWords: m, fricTotal, fricErr, fricMismatches};
    }

    const runs = JSON.parse(fs.readFileSync(0, 'utf8'));
    const recognize = createParakeet(path.resolve('assets/models'), 'tdt-v2');
    const out = {};

    for (const [name, items] of Object.entries(runs)) {
      let allErr = 0, allRef = 0, b10Err = 0, b10Ref = 0, hardErr = 0, hardRef = 0;
      let fricErr = 0, fricTotal = 0;
      const detail = [];
      for (const it of items) {
        const {samples, sampleRate} = readWave(it.wav);
        const speech = resample(samples, sampleRate, 16000);
        const clip = new Float32Array(8000 + speech.length + 12800);
        clip.set(speech, 8000);
        const hyp = recognize(clip).trim();

        const refTok = canonicalizeSpelled(tokenizeSpoken(it.spoken_reference));
        const hypTok = canonicalizeSpelled(tokenizeSpoken(hyp));
        const sc = alignAndScore(refTok, hypTok);

        allErr += sc.errors; allRef += sc.refWords;
        if (it.id <= 10) { b10Err += sc.errors; b10Ref += sc.refWords; }
        if (it.category === 'hard_sounds' || it.category === 'fricatives') { hardErr += sc.errors; hardRef += sc.refWords; }
        fricErr += sc.fricErr; fricTotal += sc.fricTotal;

        detail.push({
          id: it.id,
          category: it.category,
          reference: it.spoken_reference,
          hypothesis: hyp,
          errors: sc.errors,
          refWords: sc.refWords,
          fricErr: sc.fricErr,
          fricTotal: sc.fricTotal,
          fricMismatches: sc.fricMismatches,
        });
      }
      out[name] = {
        all_wer: allRef ? allErr / allRef : 0,
        all_err: allErr, all_ref: allRef,
        bench10_wer: b10Ref ? b10Err / b10Ref : 0,
        bench10_err: b10Err, bench10_ref: b10Ref,
        hard_wer: hardRef ? hardErr / hardRef : 0,
        hard_err: hardErr, hard_ref: hardRef,
        fric_wer: fricTotal ? fricErr / fricTotal : 0,
        fric_err: fricErr, fric_total: fricTotal,
        items: detail,
      };
    }
    process.stdout.write(JSON.stringify(out));
    """
    res = subprocess.check_output(
        ["node", "-e", js],
        input=json.dumps(all_runs),
        text=True,
        cwd=str(ROOT),
        env=env,
        timeout=600,
    )
    return json.loads(res)


def fmt_ts(sec: float) -> str:
    m, s = divmod(sec, 60.0)
    return f"{int(m):02d}:{s:06.3f}"


def build_listening_pack(run_dir: Path, items: list[dict], wav_map: dict[str, dict[int, Path]], shortlist: list[dict]) -> dict:
    """Create randomized blind earphone listening pack for Kokoro, baseline nano, and shortlisted settings."""
    pack_dir = run_dir / "listening_pack"
    pack_dir.mkdir(parents=True, exist_ok=True)

    candidates = [
        {"key": "kokoro", "label": "Kokoro-82M (sherpa-onnx, af_heart)"},
        {"key": "baseline", "label": "nano-edge-tts baseline (noise scale 1.0)"},
        *shortlist,
    ]
    letters = ["A", "B", "C", "D", "E", "F"][: len(candidates)]
    rng = secrets.SystemRandom()

    gap_clip = np.zeros(int(0.6 * SR), dtype="<i2")
    gap_sent = np.zeros(int(1.4 * SR), dtype="<i2")

    combined = []
    public_lines = [
        "Confab Earphone Listening Pack — Blind Comparison (24 kHz mono PCM16, voice: af_heart)",
        f"Engines/settings per sentence ({len(candidates)} versions, randomized order per sentence): "
        + ", ".join(letters),
        "Gap within a sentence group: 0.6 s. Gap between sentences: 1.4 s.",
        "Individual randomized WAVs are also saved in this folder (s<n>_<letter>.wav).",
        "Answer key is in listening_pack_key.txt (do not open before listening).",
        "",
    ]
    key_lines = [
        "Confab Earphone Listening Pack — ANSWER KEY",
        "Settings included:",
        *[f"  - {c['key']}: {c['label']}" for c in candidates],
        "",
    ]

    cursor = 0
    manifest = []
    for s_idx, sid in enumerate(LISTENING_PACK_IDS, start=1):
        sent = next(it for it in items if it["id"] == sid)
        order = candidates.copy()
        rng.shuffle(order)

        if s_idx > 1:
            combined.append(gap_sent)
            cursor += len(gap_sent)

        public_lines.append(f"Sentence {s_idx} (#{sid}, {sent['category']}): {sent['text']}")
        key_lines.append(f"Sentence {s_idx} (#{sid}, {sent['category']}): {sent['text']}")
        row = {"sentence_num": s_idx, "sentence_id": sid, "text": sent["text"], "clips": []}

        for c_idx, (letter, cand) in enumerate(zip(letters, order)):
            if c_idx > 0:
                combined.append(gap_clip)
                cursor += len(gap_clip)
            y_f32 = read_wav16_f32(wav_map[cand["key"]][sid])
            pcm = (np.clip(y_f32, -1.0, 1.0) * 32767.0).astype("<i2")
            indiv_path = pack_dir / f"s{s_idx}_{letter}.wav"
            with wave.open(str(indiv_path), "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(SR)
                w.writeframes(pcm.tobytes())

            start_s = cursor / SR
            combined.append(pcm)
            cursor += len(pcm)
            end_s = cursor / SR

            public_lines.append(f"  [{fmt_ts(start_s)} - {fmt_ts(end_s)}] Clip {s_idx}{letter}  (file: s{s_idx}_{letter}.wav)")
            key_lines.append(f"  [{fmt_ts(start_s)} - {fmt_ts(end_s)}] Clip {s_idx}{letter} = {cand['label']} [{cand['key']}]")
            row["clips"].append({"letter": letter, "file": f"s{s_idx}_{letter}.wav", "start_sec": round(start_s, 3), "end_sec": round(end_s, 3), "key": cand["key"], "label": cand["label"]})

        public_lines.append("")
        key_lines.append("")
        manifest.append(row)

    all_pcm = np.concatenate(combined)
    total_sec = len(all_pcm) / SR
    public_lines.append(f"Total duration: {total_sec:.3f} s")
    key_lines.append(f"Total duration: {total_sec:.3f} s")

    blind_wav = pack_dir / "listening_pack_blind.wav"
    with wave.open(str(blind_wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(all_pcm.tobytes())

    (pack_dir / "listening_pack_blind.txt").write_text("\n".join(public_lines) + "\n", encoding="utf-8")
    (pack_dir / "listening_pack_key.txt").write_text("\n".join(key_lines) + "\n", encoding="utf-8")
    return {"dir": str(pack_dir), "wav": str(blind_wav), "total_sec": round(total_sec, 3), "manifest": manifest}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default=None, help="Optional folder name under bench/out/ (default YYYYMMDD-HHMM)")
    args = ap.parse_args()

    t0 = time.perf_counter()
    env = offline_env()
    stamp = args.tag or datetime.datetime.now().strftime("%Y%m%d-%H%M")
    run_dir = ROOT / "bench" / "out" / stamp
    if run_dir.exists():
        # Never overwrite an earlier run
        suffix = 2
        while (ROOT / "bench" / "out" / f"{stamp}-{suffix}").exists():
            suffix += 1
        run_dir = ROOT / "bench" / "out" / f"{stamp}-{suffix}"
    run_dir.mkdir(parents=True, exist_ok=False)
    print(f"Writing noise-shaping experiment to: {run_dir}", flush=True)

    bench10 = json.loads(BENCH10_PATH.read_text(encoding="utf-8"))
    items = bench10 + HARD_FRICATIVE_ITEMS
    norm_texts = normalize_texts_node([it["text"] for it in items], "after")
    for it, nt in zip(items, norm_texts):
        it["tts_input"] = nt

    # 1) Load nano ONNX & verify bit-identity on all 10 benchmark sentences FIRST
    onnx_mod, tts, sr = load_onnx_tts(str(NANO_DIR), threads=1)
    assert sr == SR

    identity_diffs = []
    for it in bench10:
        ref = tts(it["tts_input"], voice=VOICE, speed=1.0, seed=SEED)
        got = synthesize_onnx(
            onnx_mod, tts, it["tts_input"], voice=VOICE, speed=1.0, seed=SEED,
            sample_rate=SR, noise_mode="none", noise_scale=1.0, noise_atten_db=0.0,
        )
        diff = float(np.max(np.abs(ref - got))) if len(ref) == len(got) else float("inf")
        identity_diffs.append(diff)
    if any(d != 0.0 for d in identity_diffs):
        raise RuntimeError(f"Bit-identity check FAILED: max_diffs={identity_diffs}")
    print("Bit-identity check (baseline vs OnnxTTS.__call__ on 10 sentences): PASS (0.0 diff on all 10)", flush=True)

    # 2) Synthesize Kokoro reference on all 18 sentences
    print("Synthesizing Kokoro reference (18 sentences)...", flush=True)
    kokoro_dir = run_dir / "kokoro"
    kokoro_res = synthesize_kokoro_f32(items, kokoro_dir, env)
    kokoro_bands = {sid: band_metrics(y, SR) for sid, (_, y) in kokoro_res.items()}

    wav_map: dict[str, dict[int, Path]] = {"kokoro": {sid: p for sid, (p, _) in kokoro_res.items()}}
    metrics_by_setting: dict[str, dict] = {}
    asr_payload: dict[str, list[dict]] = {
        "kokoro": [
            {"id": it["id"], "category": it["category"], "spoken_reference": it["spoken_reference"], "wav": str(wav_map["kokoro"][it["id"]])}
            for it in items
        ]
    }

    # Record Kokoro spectral + peak summary
    k_2_4 = float(np.mean([m["share_2_4"] for m in kokoro_bands.values()]))
    k_4_8 = float(np.mean([m["share_4_8"] for m in kokoro_bands.values()]))
    k_8_12 = float(np.mean([m["share_8_12"] for m in kokoro_bands.values()]))
    k_2_8 = float(np.mean([m["share_2_8"] for m in kokoro_bands.values()]))
    metrics_by_setting["kokoro"] = {
        "label": "Kokoro-82M (6t)",
        "variant": "reference",
        "share_2_4_pct": round(k_2_4 * 100, 3),
        "share_4_8_pct": round(k_4_8 * 100, 3),
        "share_8_12_pct": round(k_8_12 * 100, 3),
        "share_2_8_pct": round(k_2_8 * 100, 3),
        "ratio_2_4_vs_kokoro": 1.0,
        "ratio_4_8_vs_kokoro": 1.0,
        "ratio_8_12_vs_kokoro": 1.0,
        "ratio_2_8_vs_kokoro": 1.0,
        "db_2_4_vs_kokoro": 0.0,
        "db_4_8_vs_kokoro": 0.0,
        "db_8_12_vs_kokoro": 0.0,
        "db_2_8_vs_kokoro": 0.0,
        "max_peak": round(max(m["peak"] for m in kokoro_bands.values()), 4),
        "max_peak_dbfs": round(max(m["peak_dbfs"] for m in kokoro_bands.values()), 2),
        "clipped_samples": int(sum(m["clipped"] for m in kokoro_bands.values())),
        "total_samples": int(sum(m["n_samples"] for m in kokoro_bands.values())),
    }

    # 3) Synthesize all 10 nano settings with identical seed=0
    for cfg in NANO_SETTINGS:
        name = cfg["name"]
        out_dir = run_dir / name
        wav_map[name] = {}
        asr_list = []
        s_bands = {}
        for it in items:
            y = synthesize_onnx(
                onnx_mod, tts, it["tts_input"], voice=VOICE, speed=1.0, seed=SEED,
                sample_rate=SR, noise_mode=cfg["noise_mode"],
                noise_scale=cfg["noise_scale"], noise_atten_db=cfg["noise_atten_db"],
            )
            wp = out_dir / f"{it['id']}.wav"
            save_wav16(wp, y, SR)
            wav_map[name][it["id"]] = wp
            s_bands[it["id"]] = band_metrics(y, SR)
            asr_list.append({
                "id": it["id"],
                "category": it["category"],
                "spoken_reference": it["spoken_reference"],
                "wav": str(wp),
            })
        asr_payload[name] = asr_list

        # Per-sentence ratios vs Kokoro, averaged across the 18 sentences
        r24 = [s_bands[sid]["share_2_4"] / max(kokoro_bands[sid]["share_2_4"], 1e-12) for sid in s_bands]
        r48 = [s_bands[sid]["share_4_8"] / max(kokoro_bands[sid]["share_4_8"], 1e-12) for sid in s_bands]
        r812 = [s_bands[sid]["share_8_12"] / max(kokoro_bands[sid]["share_8_12"], 1e-12) for sid in s_bands]
        r28 = [s_bands[sid]["share_2_8"] / max(kokoro_bands[sid]["share_2_8"], 1e-12) for sid in s_bands]

        m24 = float(np.mean([m["share_2_4"] for m in s_bands.values()]))
        m48 = float(np.mean([m["share_4_8"] for m in s_bands.values()]))
        m812 = float(np.mean([m["share_8_12"] for m in s_bands.values()]))
        m28 = float(np.mean([m["share_2_8"] for m in s_bands.values()]))
        g24 = float(np.exp(np.mean(np.log(r24))))
        g48 = float(np.exp(np.mean(np.log(r48))))
        g812 = float(np.exp(np.mean(np.log(r812))))
        g28 = float(np.exp(np.mean(np.log(r28))))

        metrics_by_setting[name] = {
            "label": cfg["label"],
            "variant": cfg["variant"],
            "noise_mode": cfg["noise_mode"],
            "noise_scale": cfg["noise_scale"],
            "noise_atten_db": cfg["noise_atten_db"],
            "share_2_4_pct": round(m24 * 100, 3),
            "share_4_8_pct": round(m48 * 100, 3),
            "share_8_12_pct": round(m812 * 100, 3),
            "share_2_8_pct": round(m28 * 100, 3),
            "ratio_2_4_vs_kokoro": round(g24, 3),
            "ratio_4_8_vs_kokoro": round(g48, 3),
            "ratio_8_12_vs_kokoro": round(g812, 3),
            "ratio_2_8_vs_kokoro": round(g28, 3),
            "db_2_4_vs_kokoro": round(10.0 * math.log10(g24), 2),
            "db_4_8_vs_kokoro": round(10.0 * math.log10(g48), 2),
            "db_8_12_vs_kokoro": round(10.0 * math.log10(g812), 2),
            "db_2_8_vs_kokoro": round(10.0 * math.log10(g28), 2),
            "max_peak": round(max(m["peak"] for m in s_bands.values()), 4),
            "max_peak_dbfs": round(max(m["peak_dbfs"] for m in s_bands.values()), 2),
            "clipped_samples": int(sum(m["clipped"] for m in s_bands.values())),
            "total_samples": int(sum(m["n_samples"] for m in s_bands.values())),
        }
        print(
            f"  {name:11s}: 2-4k={m24*100:5.2f}% ({g24:.2f}x)  4-8k={m48*100:5.2f}% ({g48:.2f}x)  "
            f"8-12k={m812*100:5.2f}% ({g812:.2f}x)  2-8k={m28*100:5.2f}% ({g28:.2f}x)  "
            f"peak={metrics_by_setting[name]['max_peak']:.3f} clip={metrics_by_setting[name]['clipped_samples']}",
            flush=True,
        )

    # 4) Run Parakeet ASR across all 11 settings (Kokoro + 10 nano settings)
    print("\nRunning Parakeet ASR across all 11 settings (198 clips)...", flush=True)
    asr_results = score_parakeet_with_fricatives(asr_payload, env)
    for name, sc in asr_results.items():
        m = metrics_by_setting[name]
        m["all_wer_pct"] = round(sc["all_wer"] * 100, 2)
        m["all_err"] = sc["all_err"]
        m["all_ref"] = sc["all_ref"]
        m["bench10_wer_pct"] = round(sc["bench10_wer"] * 100, 2)
        m["bench10_err"] = sc["bench10_err"]
        m["bench10_ref"] = sc["bench10_ref"]
        m["hard_wer_pct"] = round(sc["hard_wer"] * 100, 2)
        m["hard_err"] = sc["hard_err"]
        m["hard_ref"] = sc["hard_ref"]
        m["fric_wer_pct"] = round(sc["fric_wer"] * 100, 2)
        m["fric_err"] = sc["fric_err"]
        m["fric_total"] = sc["fric_total"]

    # Print full summary table
    print("\n=== SUMMARY TABLE ===", flush=True)
    header = (
        f"{'Setting':12s} | {'2-4k% (xK)':12s} | {'4-8k% (xK)':12s} | {'8-12k% (xK)':12s} | "
        f"{'2-8k xK':7s} | {'All WER':11s} | {'Fric WER':11s} | {'Peak (dBFS)':12s} | {'Clip':5s}"
    )
    print(header)
    print("-" * len(header))
    for name in ["kokoro"] + [c["name"] for c in NANO_SETTINGS]:
        m = metrics_by_setting[name]
        print(
            f"{name:12s} | {m['share_2_4_pct']:5.2f} ({m['ratio_2_4_vs_kokoro']:4.2f}) | "
            f"{m['share_4_8_pct']:5.2f} ({m['ratio_4_8_vs_kokoro']:4.2f}) | "
            f"{m['share_8_12_pct']:5.2f} ({m['ratio_8_12_vs_kokoro']:4.2f}) | "
            f"{m['ratio_2_8_vs_kokoro']:6.2f}x | "
            f"{m['all_wer_pct']:5.2f}% ({m['all_err']:2d}) | "
            f"{m['fric_wer_pct']:5.2f}% ({m['fric_err']:2d}) | "
            f"{m['max_peak']:.3f} ({m['max_peak_dbfs']:5.1f}) | {m['clipped_samples']:5d}"
        )

    # 5) Shortlist best variant (a)/(b) + best variant (c) with no WER increase over baseline
    base = metrics_by_setting["baseline"]

    def pick_best(variants: tuple[str, ...]) -> dict:
        cands = [
            (cfg["name"], cfg["label"], metrics_by_setting[cfg["name"]])
            for cfg in NANO_SETTINGS
            if cfg["variant"] in variants
        ]
        # Prefer candidates with NO increase in all_wer AND fric_wer vs baseline;
        # among those, pick lowest 2-8 kHz ratio vs Kokoro (closest to 1.0 / lowest hiss).
        eligible = [
            c for c in cands
            if c[2]["all_err"] <= base["all_err"] and c[2]["fric_err"] <= base["fric_err"]
        ]
        pool = eligible if eligible else sorted(cands, key=lambda c: (c[2]["all_err"] + c[2]["fric_err"], c[2]["ratio_2_8_vs_kokoro"]))[:1]
        best = min(pool, key=lambda c: (c[2]["ratio_2_8_vs_kokoro"], c[2]["all_err"], c[2]["fric_err"]))
        return {"key": best[0], "label": best[1], "eligible_no_wer_increase": bool(eligible)}

    best_ab = pick_best(("a_scale", "b_band"))
    best_c = pick_best(("c_voiced",))
    shortlist = [best_ab, best_c]
    print(f"\nShortlisted settings: {shortlist}", flush=True)

    # 6) Build randomized blind earphone listening pack (Kokoro, baseline, best (a)/(b), best (c))
    pack_info = build_listening_pack(run_dir, items, wav_map, shortlist)
    print(f"Listening pack written to {pack_info['dir']} ({pack_info['total_sec']} s)", flush=True)

    report = {
        "timestamp": stamp,
        "run_dir": str(run_dir),
        "seed": SEED,
        "voice": VOICE,
        "bit_identity_max_diff": max(identity_diffs),
        "elapsed_sec": round(time.perf_counter() - t0, 1),
        "sentences": items,
        "metrics": metrics_by_setting,
        "shortlist": shortlist,
        "listening_pack": pack_info,
        "asr_detail": asr_results,
    }
    (run_dir / "noise_shaping_results.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nDone in {report['elapsed_sec']} s -> {run_dir / 'noise_shaping_results.json'}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
