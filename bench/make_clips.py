"""Regenerate normalized WAVs for the 10 benchmark sentences plus:
  - bench/out/side_by_side.wav + bench/out/side_by_side.txt (labelled: Kokoro then nano)
  - bench/out/side_by_side_blind.wav + bench/out/side_by_side_blind.txt (unlabelled A/B, randomized order per sentence)
  - bench/out/side_by_side_blind_key.txt (separate answer key)
"""
import json
import secrets
import wave
from pathlib import Path

import numpy as np

from eval_dev_text import normalize_texts_node, offline_env, synthesize_batch

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "bench" / "out"
BENCH10_PATH = ROOT / "bench" / "bench10_eval.json"
SIDE_BY_SIDE_IDS = [4, 5, 8]
SR = 24000


def read_wav16(path: Path) -> np.ndarray:
    with wave.open(str(path), "rb") as w:
        assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
        return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").copy()


def write_wav16(path: Path, samples_i16: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(samples_i16.tobytes())


def fmt_ts(sec: float) -> str:
    m, s = divmod(sec, 60.0)
    return f"{int(m):02d}:{s:06.3f}"


def main() -> int:
    env = offline_env()
    items = json.loads(BENCH10_PATH.read_text(encoding="utf-8"))
    norm_texts = normalize_texts_node([it["text"] for it in items], "after")
    pairs = [(it["id"], nt) for it, nt in zip(items, norm_texts)]

    kokoro_dir = OUT_DIR / "kokoro"
    nano_dir = OUT_DIR / "nano"
    print("Synthesizing 10 normalized benchmark sentences with Kokoro (6t)...", flush=True)
    synthesize_batch("kokoro", 6, pairs, kokoro_dir, env)
    print("Synthesizing 10 normalized benchmark sentences with nano ONNX (1t)...", flush=True)
    synthesize_batch("nano", 1, pairs, nano_dir, env)

    gap_pair = np.zeros(int(0.5 * SR), dtype="<i2")
    gap_between = np.zeros(int(1.0 * SR), dtype="<i2")

    # 1) Labelled side_by_side.wav (Kokoro -> 0.5s -> nano)
    labelled_chunks = []
    labelled_lines = [
        "Confab TTS Side-by-Side Comparison (24 kHz mono PCM16, voice: af_heart, with dev-text normalizer)",
        "Order per sentence: Kokoro-82M (sherpa-onnx) -> 0.5 s gap -> nano-edge-tts v2.3 (ONNX)",
        "Gap between sentence pairs: 1.0 s",
        "",
    ]
    cursor = 0
    for idx, sid in enumerate(SIDE_BY_SIDE_IDS):
        sent = next(it for it in items if it["id"] == sid)
        norm_text = norm_texts[sid - 1]
        if idx > 0:
            labelled_chunks.append(gap_between)
            cursor += len(gap_between)
        k_pcm = read_wav16(kokoro_dir / f"{sid}.wav")
        k_s, k_e = cursor / SR, (cursor + len(k_pcm)) / SR
        labelled_chunks.append(k_pcm)
        cursor += len(k_pcm)
        labelled_lines.append(f"[{fmt_ts(k_s)} - {fmt_ts(k_e)}] Sentence #{sid} ({sent['category']}) | Kokoro (af_heart)")
        labelled_lines.append(f"  Raw text:  {sent['text']}")
        labelled_lines.append(f"  TTS input: {norm_text}")

        labelled_chunks.append(gap_pair)
        cursor += len(gap_pair)

        n_pcm = read_wav16(nano_dir / f"{sid}.wav")
        n_s, n_e = cursor / SR, (cursor + len(n_pcm)) / SR
        labelled_chunks.append(n_pcm)
        cursor += len(n_pcm)
        labelled_lines.append(f"[{fmt_ts(n_s)} - {fmt_ts(n_e)}] Sentence #{sid} ({sent['category']}) | nano-edge-tts ONNX (af_heart)")
        labelled_lines.append(f"  Raw text:  {sent['text']}")
        labelled_lines.append(f"  TTS input: {norm_text}")

    combined_labelled = np.concatenate(labelled_chunks)
    labelled_lines.append("")
    labelled_lines.append(f"Total duration: {len(combined_labelled) / SR:.3f} s")
    write_wav16(OUT_DIR / "side_by_side.wav", combined_labelled)
    (OUT_DIR / "side_by_side.txt").write_text("\n".join(labelled_lines) + "\n", encoding="utf-8")

    # 2) Unlabelled blind side_by_side_blind.wav (randomized engine order per sentence)
    rng = secrets.SystemRandom()
    # Ensure non-trivial mix (at least one Kokoro-first and at least one nano-first) while random per sentence
    orders = [rng.choice([("kokoro", "nano"), ("nano", "kokoro")]) for _ in SIDE_BY_SIDE_IDS]
    while len(set(orders)) == 1:
        orders = [rng.choice([("kokoro", "nano"), ("nano", "kokoro")]) for _ in SIDE_BY_SIDE_IDS]

    blind_chunks = []
    public_lines = [
        "Confab TTS Blind Side-by-Side Comparison (24 kHz mono PCM16, voice: af_heart)",
        "Engine order (Clip A vs Clip B) is randomized per sentence. Gap within pair: 0.5 s; between pairs: 1.0 s.",
        "See side_by_side_blind_key.txt for the answer key.",
        "",
    ]
    key_lines = [
        "Confab TTS Blind Side-by-Side ANSWER KEY",
        "Keep separate from the public post until viewers have listened.",
        "",
    ]
    engine_label = {"kokoro": "Kokoro-82M (sherpa-onnx)", "nano": "nano-edge-tts v2.3 (ONNX)"}
    pcm_for = lambda eng, sid: read_wav16((kokoro_dir if eng == "kokoro" else nano_dir) / f"{sid}.wav")

    cursor = 0
    for idx, (sid, (eng_a, eng_b)) in enumerate(zip(SIDE_BY_SIDE_IDS, orders)):
        sent = next(it for it in items if it["id"] == sid)
        if idx > 0:
            blind_chunks.append(gap_between)
            cursor += len(gap_between)

        pcm_a = pcm_for(eng_a, sid)
        a_s, a_e = cursor / SR, (cursor + len(pcm_a)) / SR
        blind_chunks.append(pcm_a)
        cursor += len(pcm_a)

        blind_chunks.append(gap_pair)
        cursor += len(gap_pair)

        pcm_b = pcm_for(eng_b, sid)
        b_s, b_e = cursor / SR, (cursor + len(pcm_b)) / SR
        blind_chunks.append(pcm_b)
        cursor += len(pcm_b)

        public_lines.append(f"Pair {idx + 1} — Sentence #{sid} ({sent['category']}): {sent['text']}")
        public_lines.append(f"  [{fmt_ts(a_s)} - {fmt_ts(a_e)}] Clip {idx + 1}A")
        public_lines.append(f"  [{fmt_ts(b_s)} - {fmt_ts(b_e)}] Clip {idx + 1}B")
        public_lines.append("")

        key_lines.append(f"Pair {idx + 1} — Sentence #{sid} ({sent['category']}): {sent['text']}")
        key_lines.append(f"  [{fmt_ts(a_s)} - {fmt_ts(a_e)}] Clip {idx + 1}A = {engine_label[eng_a]}")
        key_lines.append(f"  [{fmt_ts(b_s)} - {fmt_ts(b_e)}] Clip {idx + 1}B = {engine_label[eng_b]}")
        key_lines.append("")

    combined_blind = np.concatenate(blind_chunks)
    public_lines.append(f"Total duration: {len(combined_blind) / SR:.3f} s")
    key_lines.append(f"Total duration: {len(combined_blind) / SR:.3f} s")
    write_wav16(OUT_DIR / "side_by_side_blind.wav", combined_blind)
    (OUT_DIR / "side_by_side_blind.txt").write_text("\n".join(public_lines) + "\n", encoding="utf-8")
    (OUT_DIR / "side_by_side_blind_key.txt").write_text("\n".join(key_lines) + "\n", encoding="utf-8")

    print(f"Wrote side_by_side.wav ({len(combined_labelled)/SR:.2f} s) and side_by_side_blind.wav ({len(combined_blind)/SR:.2f} s)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
