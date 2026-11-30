"""Benchmark Kokoro (Confab's exact sherpa-onnx-node path) vs nano-edge-tts (ONNX & PyTorch stream reference).

Usage:
  python bench/tts_bench.py [--runs 10] [--warmup 2] [--cold-runs 5]

Measures (at 1 thread and 6 threads, voice = af_heart):
  - Cold load time (for nano: Python worker spawn, model load, frontend init separately)
  - Time to first audio on whole sentences AND on Confab's real first unit (<=50 chars)
  - Total synthesis time and real-time factor (median & p90 over N runs after warm-up)
  - Peak process RAM (Win32 PeakWorkingSetSize)
  - Intelligibility via Confab's own Parakeet ASR (WER)
  - Saves bench/out/<engine>/<1..10>.wav, bench/out/side_by_side.wav, bench/out/side_by_side.txt, bench/results.json
"""
import argparse
import json
import math
import os
import platform
import subprocess
import sys
import time
import wave
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "assets" / "models"
NANO_DIR = MODELS_DIR / "nano-edge-tts-standalone"
OUT_DIR = ROOT / "bench" / "out"
VOICE = "af_heart"
SR = 24000

SENTENCES = [
    # 4 typical agent replies, from "Done, tests pass." up to a 3-sentence explanation with a file path and numbers
    {"id": 1, "category": "agent_reply", "text": "Done, tests pass."},
    {"id": 2, "category": "agent_reply", "text": "I fixed the null check in the parser and reran the suite."},
    {"id": 3, "category": "agent_reply", "text": "The build failed on line 42 because the cache key was missing. I added a fallback and every check is green now."},
    {"id": 4, "category": "agent_reply", "text": "I updated src/pc/controller.cjs, and it now flushes the audio queue after 250 milliseconds. That removes the gap between units on replies with more than 3 sentences. You can rerun the benchmark now to confirm."},
    # 3 code-ish lines (snake_case names, version 2.1.317)
    {"id": 5, "category": "code_ish", "text": "Upgraded onnxruntime to version 2.1.317 and renamed parse_audio_chunk to decode_pcm_frame."},
    {"id": 6, "category": "code_ish", "text": "Call build_speech_units with max_chunk_chars set to 160 before sync_worker_state."},
    {"id": 7, "category": "code_ish", "text": "Check user_profile_cache and token_refresh_ms in build 2.1.317 before merging."},
    # 3 with the card's hard sounds (boy, noise, voices vs vices)
    {"id": 8, "category": "hard_sounds", "text": "The boy heard a sharp noise outside while testing two different voices."},
    {"id": 9, "category": "hard_sounds", "text": "Clear voices avoid harsh noise, while minor vices spoil the audio quality."},
    {"id": 10, "category": "hard_sounds", "text": "Tell the boy to lower the noise so both voices and vices stay distinct."},
]

SIDE_BY_SIDE_IDS = [4, 5, 8]  # 1 agent reply w/ path+number, 1 code-ish line, 1 hard-sounds line


def offline_env() -> dict:
    env = os.environ.copy()
    env["HF_HUB_OFFLINE"] = "1"
    env["TRANSFORMERS_OFFLINE"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def percentile(values: list[float], p: float) -> float:
    s = sorted(values)
    if not s:
        return 0.0
    if len(s) == 1:
        return float(s[0])
    idx = min(len(s) - 1, max(0, math.ceil(p * len(s)) - 1))
    return float(s[idx])


def summarize(values: list[float]) -> dict:
    s = sorted(values)
    if not s:
        return {"n": 0, "median": None, "p90": None, "min": None, "max": None, "mean": None}
    return {
        "n": len(s),
        "median": round(float(np.median(s)), 3),
        "p90": round(percentile(s, 0.90), 3),
        "min": round(float(s[0]), 3),
        "max": round(float(s[-1]), 3),
        "mean": round(float(np.mean(s)), 3),
    }


def collect_system_info() -> dict:
    info = {
        "platform": platform.platform(),
        "windows_version": platform.version(),
        "machine": platform.machine(),
        "logical_cores": os.cpu_count(),
        "python_version": platform.python_version(),
    }
    # Sandbox-safe hardware info via Node os module + Win32 kernel32 (no WMI required).
    try:
        node_hw = subprocess.check_output(
            [
                "node",
                "-e",
                (
                    "const os=require('os');"
                    "console.log(JSON.stringify({"
                    "cpu:(os.cpus()[0]?.model||'').trim(),"
                    "logical_cores:os.cpus().length,"
                    "ram_bytes:os.totalmem(),"
                    "os_release:os.release(),"
                    "node_version:process.version"
                    "}))"
                ),
            ],
            text=True,
            timeout=10,
        ).strip()
        hw = json.loads(node_hw)
        info["cpu_model"] = hw.get("cpu")
        info["logical_cores"] = hw.get("logical_cores", info["logical_cores"])
        info["ram_gb"] = round(hw["ram_bytes"] / (1024 ** 3), 2) if hw.get("ram_bytes") else None
        info["windows_release"] = hw.get("os_release")
        info["node_version"] = hw.get("node_version")
    except Exception as exc:
        info["hw_probe_error"] = str(exc)

    # Physical core count via Win32 GetLogicalProcessorInformationEx (RelationProcessorCore = 0).
    if sys.platform == "win32":
        try:
            import ctypes
            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            buf_len = ctypes.c_uint32(0)
            k32.GetLogicalProcessorInformationEx(0, None, ctypes.byref(buf_len))
            buf = ctypes.create_string_buffer(buf_len.value)
            if k32.GetLogicalProcessorInformationEx(0, buf, ctypes.byref(buf_len)):
                offset = 0
                cores = 0
                raw = buf.raw
                while offset < buf_len.value:
                    size = int.from_bytes(raw[offset + 4 : offset + 8], "little")
                    if size <= 0:
                        break
                    cores += 1
                    offset += size
                info["physical_cores"] = cores
        except Exception:
            pass

    try:
        import onnxruntime as ort
        info["onnxruntime_version"] = ort.__version__
    except Exception:
        info["onnxruntime_version"] = None

    try:
        import torch
        info["torch_version"] = torch.__version__
    except Exception:
        info["torch_version"] = None

    try:
        pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        info["sherpa_onnx_node_version"] = pkg.get("dependencies", {}).get("sherpa-onnx-node")
    except Exception:
        info["sherpa_onnx_node_version"] = None

    manifest_path = NANO_DIR / "pinned-manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        info["nano_repo"] = manifest.get("repo")
        info["nano_commit"] = manifest.get("revision")
    return info


def get_confab_first_units(sentences: list[dict]) -> list[dict]:
    payload = json.dumps([s["text"] for s in sentences])
    out = subprocess.check_output(
        ["node", str(ROOT / "bench" / "parakeet_asr.cjs"), "--first-units"],
        input=payload,
        text=True,
        cwd=str(ROOT),
        timeout=30,
    )
    units = json.loads(out)
    for s, u in zip(sentences, units):
        s["first_unit"] = u["first"]
        s["unit_count"] = u["count"]
    return sentences


class JsonWorker:
    def __init__(self, cmd: list[str], env: dict):
        self.t_spawn_start = time.perf_counter()
        self.proc = subprocess.Popen(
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
        self.spawn_ms = None
        self.ready_msg = None
        self.total_cold_ms = None
        while True:
            line = self.proc.stdout.readline()
            if not line:
                err = self.proc.stderr.read()
                raise RuntimeError(f"Worker exited before ready: {err}")
            msg = json.loads(line)
            if msg.get("type") == "spawned":
                self.spawn_ms = (time.perf_counter() - self.t_spawn_start) * 1000.0
            elif msg.get("type") == "ready":
                self.total_cold_ms = (time.perf_counter() - self.t_spawn_start) * 1000.0
                self.ready_msg = msg
                break
            elif msg.get("type") == "error":
                raise RuntimeError(f"Worker error: {msg.get('message')}")

    def request(self, payload: dict) -> dict:
        t0 = time.perf_counter()
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            err = self.proc.stderr.read()
            raise RuntimeError(f"Worker closed unexpectedly: {err}")
        wall_ms = (time.perf_counter() - t0) * 1000.0
        msg = json.loads(line)
        if msg.get("type") == "error":
            raise RuntimeError(f"Worker error: {msg.get('message')}")
        msg["wallMs"] = wall_ms
        return msg

    def close(self) -> None:
        try:
            self.proc.stdin.write('{"type":"close"}\n')
            self.proc.stdin.flush()
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


def worker_cmd(engine: str, threads: int) -> list[str]:
    if engine == "kokoro":
        return ["node", str(ROOT / "bench" / "kokoro_worker.cjs"), str(MODELS_DIR), str(threads)]
    if engine == "nano_onnx":
        return [sys.executable, "-u", str(ROOT / "bench" / "nano_bench_worker.py"), "onnx", str(NANO_DIR), str(threads), VOICE]
    if engine == "nano_pytorch_stream":
        return [sys.executable, "-u", str(ROOT / "bench" / "nano_bench_worker.py"), "pytorch_stream", str(NANO_DIR), str(threads), VOICE]
    raise ValueError(engine)


def benchmark_cold_loads(engine: str, threads: int, cold_runs: int, env: dict) -> dict:
    spawns, model_loads, fe_loads, total_loads, total_colds, load_rams = [], [], [], [], [], []
    power_off = None
    for _ in range(cold_runs):
        w = JsonWorker(worker_cmd(engine, threads), env)
        try:
            r = w.ready_msg
            power_off = r.get("powerThrottlingOff")
            spawns.append(w.spawn_ms)
            total_colds.append(w.total_cold_ms)
            total_loads.append(float(r["loadMs"]))
            if "modelLoadMs" in r:
                model_loads.append(float(r["modelLoadMs"]))
            if "frontendLoadMs" in r:
                fe_loads.append(float(r["frontendLoadMs"]))
            load_rams.append(float(r.get("peakWorkingSetMB", 0.0)))
        finally:
            w.close()
    res = {
        "powerThrottlingOff": power_off,
        "spawn_ms": summarize(spawns),
        "load_ms": summarize(total_loads),
        "total_cold_ms": summarize(total_colds),
        "post_load_peak_ram_mb": summarize(load_rams),
    }
    if model_loads:
        res["model_load_ms"] = summarize(model_loads)
    if fe_loads:
        res["frontend_load_ms"] = summarize(fe_loads)
    return res


def benchmark_engine(
    engine: str,
    threads: int,
    warmup_runs: int,
    measured_runs: int,
    cold_runs: int,
    save_wav_dir: Path | None,
    env: dict,
) -> dict:
    print(f"\n=== Benchmarking {engine} ({threads} thread{'s' if threads != 1 else ''}) ===", flush=True)
    cold = benchmark_cold_loads(engine, threads, cold_runs, env)
    print(
        f"  Cold load ({cold_runs} runs): spawn={cold['spawn_ms']['median']:.1f} ms, "
        f"load={cold['load_ms']['median']:.1f} ms, total_cold={cold['total_cold_ms']['median']:.1f} ms "
        f"(powerThrottlingOff={cold['powerThrottlingOff']})",
        flush=True,
    )

    w = JsonWorker(worker_cmd(engine, threads), env)
    try:
        # 2 warm-up runs over all 10 sentences
        for wi in range(warmup_runs):
            for s in SENTENCES:
                w.request({"type": "speak", "id": f"w{wi}_{s['id']}", "text": s["text"], "voice": VOICE})

        # 10 measured runs: whole sentences
        whole_ttfa, whole_total, whole_wall, whole_rtf = [], [], [], []
        run_total_ms, run_audio_sec, run_rtf = [], [], []
        per_sentence = {s["id"]: {"ttfa": [], "total": [], "rtf": [], "audio_sec": 0.0, "chunks": 0} for s in SENTENCES}

        for ri in range(measured_runs):
            r_ms = 0.0
            r_sec = 0.0
            for s in SENTENCES:
                save_path = str(save_wav_dir / f"{s['id']}.wav") if (save_wav_dir and ri == 0) else None
                resp = w.request({
                    "type": "speak",
                    "id": f"r{ri}_{s['id']}",
                    "text": s["text"],
                    "voice": VOICE,
                    "saveWav": save_path,
                })
                whole_ttfa.append(resp["ttfaMs"])
                whole_total.append(resp["totalMs"])
                whole_wall.append(resp["wallMs"])
                whole_rtf.append(resp["rtf"])
                r_ms += resp["totalMs"]
                r_sec += resp["audioSec"]
                ps = per_sentence[s["id"]]
                ps["ttfa"].append(resp["ttfaMs"])
                ps["total"].append(resp["totalMs"])
                ps["rtf"].append(resp["rtf"])
                ps["audio_sec"] = resp["audioSec"]
                ps["chunks"] = resp["chunks"]
            run_total_ms.append(r_ms)
            run_audio_sec.append(r_sec)
            run_rtf.append((r_ms / 1000.0) / r_sec if r_sec > 0 else 0.0)

        # Confab real first unit (<=50 chars): 2 warm-ups + 10 measured runs
        for wi in range(warmup_runs):
            for s in SENTENCES:
                w.request({"type": "speak", "id": f"fu_w{wi}_{s['id']}", "text": s["first_unit"], "voice": VOICE})

        fu_ttfa, fu_total, fu_wall = [], [], []
        fu_per_sentence = {s["id"]: {"ttfa": [], "total": [], "chars": len(s["first_unit"])} for s in SENTENCES}
        for ri in range(measured_runs):
            for s in SENTENCES:
                resp = w.request({
                    "type": "speak",
                    "id": f"fu_r{ri}_{s['id']}",
                    "text": s["first_unit"],
                    "voice": VOICE,
                })
                fu_ttfa.append(resp["ttfaMs"])
                fu_total.append(resp["totalMs"])
                fu_wall.append(resp["wallMs"])
                fu_per_sentence[s["id"]]["ttfa"].append(resp["ttfaMs"])
                fu_per_sentence[s["id"]]["total"].append(resp["totalMs"])

        mem = w.request({"type": "mem", "id": "final_mem"})
    finally:
        w.close()

    result = {
        "engine": engine,
        "threads": threads,
        "cold": cold,
        "whole_sentence": {
            "ttfa_ms": summarize(whole_ttfa),
            "synth_ms": summarize(whole_total),
            "wall_ms": summarize(whole_wall),
            "rtf": summarize(whole_rtf),
            "run_total_ms": summarize(run_total_ms),
            "run_rtf": summarize(run_rtf),
            "total_audio_sec": round(run_audio_sec[0], 3) if run_audio_sec else 0.0,
        },
        "first_unit": {
            "ttfa_ms": summarize(fu_ttfa),
            "synth_ms": summarize(fu_total),
            "wall_ms": summarize(fu_wall),
        },
        "peak_ram_mb": round(float(mem.get("peakWorkingSetMB", 0.0)), 2),
        "working_set_mb": round(float(mem.get("workingSetMB", 0.0)), 2),
        "per_sentence": {
            str(sid): {
                "text": next(s["text"] for s in SENTENCES if s["id"] == sid),
                "category": next(s["category"] for s in SENTENCES if s["id"] == sid),
                "first_unit": next(s["first_unit"] for s in SENTENCES if s["id"] == sid),
                "audio_sec": round(ps["audio_sec"], 3),
                "chunks": ps["chunks"],
                "ttfa_ms": summarize(ps["ttfa"]),
                "synth_ms": summarize(ps["total"]),
                "rtf": summarize(ps["rtf"]),
                "first_unit_ttfa_ms": summarize(fu_per_sentence[sid]["ttfa"]),
            }
            for sid, ps in per_sentence.items()
        },
    }
    print(
        f"  Whole sentences: TTFA med={result['whole_sentence']['ttfa_ms']['median']:.1f} ms (p90={result['whole_sentence']['ttfa_ms']['p90']:.1f}), "
        f"synth med={result['whole_sentence']['synth_ms']['median']:.1f} ms (p90={result['whole_sentence']['synth_ms']['p90']:.1f}), "
        f"run RTF med={result['whole_sentence']['run_rtf']['median']:.4f} (p90={result['whole_sentence']['run_rtf']['p90']:.4f})",
        flush=True,
    )
    print(
        f"  First unit (<=50ch): TTFA med={result['first_unit']['ttfa_ms']['median']:.1f} ms (p90={result['first_unit']['ttfa_ms']['p90']:.1f}), "
        f"peak RAM={result['peak_ram_mb']:.1f} MB",
        flush=True,
    )
    return result


def benchmark_confab_nano_ipc(threads: int, warmup_runs: int, measured_runs: int, env: dict) -> dict:
    """Measure Confab's actual src/nano-tts-worker.py binary PCM pipe IPC overhead on first units and whole sentences."""
    js = f"""
    const {{performance}} = require('node:perf_hooks');
    const {{createNanoSynthesizer}} = require('./src/nano-tts.cjs');
    const sentences = {json.dumps([s['text'] for s in SENTENCES])};
    const firstUnits = {json.dumps([s['first_unit'] for s in SENTENCES])};
    (async () => {{
      const t0 = performance.now();
      const synth = createNanoSynthesizer({{modelDir: {json.dumps(str(NANO_DIR))}, threads: {threads}, voice: {json.dumps(VOICE)}}});
      await synth.warmup();
      const coldMs = performance.now() - t0;
      const loadInfo = synth.loadInfo;
      const runList = async (list) => {{
        const vals = [];
        for (let w = 0; w < {warmup_runs}; w++) {{
          for (const t of list) {{ synth.audioCache.items.clear(); synth.audioCache.bytes = 0; await synth.synthesize(t, {{partLimit: 500}}); }}
        }}
        for (let r = 0; r < {measured_runs}; r++) {{
          for (const t of list) {{
            synth.audioCache.items.clear(); synth.audioCache.bytes = 0;
            const s0 = performance.now();
            let first = null;
            await synth.synthesize(t, {{partLimit: 500, onChunk: () => {{ if (first === null) first = performance.now() - s0; }}}});
            vals.push({{ttfa: first ?? (performance.now() - s0), total: performance.now() - s0}});
          }}
        }}
        return vals;
      }};
      const whole = await runList(sentences);
      const first = await runList(firstUnits);
      synth.close();
      process.stdout.write(JSON.stringify({{coldMs, loadInfo, whole, first}}));
    }})().catch(e => {{ console.error(e); process.exit(1); }});
    """
    out = subprocess.check_output(["node", "-e", js], text=True, cwd=str(ROOT), env=env, timeout=180)
    data = json.loads(out)
    return {
        "threads": threads,
        "node_to_ready_ms": round(data["coldMs"], 3),
        "worker_load_info": data["loadInfo"],
        "whole_ttfa_ms": summarize([x["ttfa"] for x in data["whole"]]),
        "whole_total_ms": summarize([x["total"] for x in data["whole"]]),
        "first_unit_ttfa_ms": summarize([x["ttfa"] for x in data["first"]]),
    }


def run_parakeet_wer(engine_wavs: dict[str, Path], env: dict) -> dict:
    wer_results = {}
    for label, folder in engine_wavs.items():
        items = [
            {"id": s["id"], "wav": str(folder / f"{s['id']}.wav"), "reference": s["text"]}
            for s in SENTENCES
        ]
        out = subprocess.check_output(
            ["node", str(ROOT / "bench" / "parakeet_asr.cjs"), str(MODELS_DIR)],
            input=json.dumps(items),
            text=True,
            cwd=str(ROOT),
            env=env,
            timeout=180,
        )
        res = json.loads(out)
        # Category breakdown
        cats = {}
        for item in res["items"]:
            cat = next(s["category"] for s in SENTENCES if s["id"] == item["id"])
            c = cats.setdefault(cat, {"spokenErr": 0, "spokenRef": 0, "rawErr": 0, "rawRef": 0})
            c["spokenErr"] += item["spokenWordErrors"]
            c["spokenRef"] += item["spokenRefWords"]
            c["rawErr"] += item["rawWordErrors"]
            c["rawRef"] += item["rawRefWords"]
        for cat, c in cats.items():
            c["spokenWer"] = c["spokenErr"] / c["spokenRef"] if c["spokenRef"] else 0.0
            c["rawWer"] = c["rawErr"] / c["rawRef"] if c["rawRef"] else 0.0
        res["by_category"] = cats
        wer_results[label] = res
        print(
            f"  Parakeet WER [{label}]: spoken={res['spokenWer']*100:.2f}% "
            f"({res['totalSpokenWordErrors']}/{res['totalSpokenRefWords']}), "
            f"raw={res['rawWer']*100:.2f}% ({res['totalRawWordErrors']}/{res['totalRawRefWords']})",
            flush=True,
        )
    return wer_results


def read_wav16(path: Path) -> tuple[np.ndarray, int]:
    with wave.open(str(path), "rb") as w:
        sr = w.getframerate()
        raw = w.readframes(w.getnframes())
    samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    return samples, sr


def build_side_by_side(kokoro_dir: Path, nano_dir: Path) -> dict:
    gap_pair = np.zeros(int(0.5 * SR), dtype="<i2")
    gap_between = np.zeros(int(1.0 * SR), dtype="<i2")
    chunks = []
    timeline = []
    cursor_samples = 0

    for idx, sid in enumerate(SIDE_BY_SIDE_IDS):
        sent = next(s for s in SENTENCES if s["id"] == sid)
        if idx > 0:
            chunks.append(gap_between)
            cursor_samples += len(gap_between)

        k_f, _ = read_wav16(kokoro_dir / f"{sid}.wav")
        k_i16 = (np.clip(k_f, -1.0, 1.0) * 32767.0).astype("<i2")
        k_start = cursor_samples / SR
        chunks.append(k_i16)
        cursor_samples += len(k_i16)
        k_end = cursor_samples / SR
        timeline.append({
            "sentence_id": sid,
            "category": sent["category"],
            "engine": "Kokoro (af_heart)",
            "start_sec": round(k_start, 3),
            "end_sec": round(k_end, 3),
            "duration_sec": round(k_end - k_start, 3),
            "text": sent["text"],
        })

        chunks.append(gap_pair)
        cursor_samples += len(gap_pair)

        n_f, _ = read_wav16(nano_dir / f"{sid}.wav")
        n_i16 = (np.clip(n_f, -1.0, 1.0) * 32767.0).astype("<i2")
        n_start = cursor_samples / SR
        chunks.append(n_i16)
        cursor_samples += len(n_i16)
        n_end = cursor_samples / SR
        timeline.append({
            "sentence_id": sid,
            "category": sent["category"],
            "engine": "nano-edge-tts ONNX (af_heart)",
            "start_sec": round(n_start, 3),
            "end_sec": round(n_end, 3),
            "duration_sec": round(n_end - n_start, 3),
            "text": sent["text"],
        })

    combined = np.concatenate(chunks)
    wav_path = OUT_DIR / "side_by_side.wav"
    with wave.open(str(wav_path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(combined.tobytes())

    lines = [
        "Confab TTS Side-by-Side Comparison (24 kHz mono PCM16, voice: af_heart)",
        "Order per sentence: Kokoro-82M (sherpa-onnx) -> 0.5 s gap -> nano-edge-tts v2.3 (ONNX)",
        "Gap between sentence pairs: 1.0 s",
        "",
    ]
    for entry in timeline:
        s_m, s_s = divmod(entry["start_sec"], 60)
        e_m, e_s = divmod(entry["end_sec"], 60)
        lines.append(
            f"[{int(s_m):02d}:{s_s:06.3f} - {int(e_m):02d}:{e_s:06.3f}] "
            f"Sentence #{entry['sentence_id']} ({entry['category']}) | {entry['engine']}"
        )
        lines.append(f"  Text: {entry['text']}")
    lines.append("")
    lines.append(f"Total duration: {len(combined) / SR:.3f} s")

    txt_path = OUT_DIR / "side_by_side.txt"
    txt_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"\nWrote {wav_path} ({len(combined) / SR:.2f} s) and {txt_path}", flush=True)
    return {"wav": str(wav_path), "txt": str(txt_path), "total_sec": round(len(combined) / SR, 3), "timeline": timeline}


def analyze_audio_differences(kokoro_dir: Path, nano_dir: Path) -> list[dict]:
    """Objective spectral/temporal checks on the generated WAV pairs (4-8 kHz energy/flutter, 2-4 kHz, duration)."""
    rows = []
    n_fft = 1024
    hop = 256
    win = np.hanning(n_fft).astype(np.float32)
    freqs = np.fft.rfftfreq(n_fft, 1.0 / SR)
    b_2_4 = (freqs >= 2000) & (freqs < 4000)
    b_4_8 = (freqs >= 4000) & (freqs < 8000)
    b_all = (freqs >= 80) & (freqs < 11000)

    def stats_for(y: np.ndarray) -> dict:
        rms = float(np.sqrt(np.mean(y ** 2) + 1e-12))
        n_frames = max(1, (len(y) - n_fft) // hop + 1)
        mags = []
        for i in range(n_frames):
            seg = y[i * hop : i * hop + n_fft]
            if len(seg) < n_fft:
                seg = np.pad(seg, (0, n_fft - len(seg)))
            mags.append(np.abs(np.fft.rfft(seg * win)) ** 2)
        P = np.stack(mags, axis=0)  # [T, F]
        tot = np.mean(P[:, b_all]) + 1e-12
        e24 = float(10 * np.log10((np.mean(P[:, b_2_4]) + 1e-12) / tot))
        e48 = float(10 * np.log10((np.mean(P[:, b_4_8]) + 1e-12) / tot))
        # Frame-to-frame log-energy modulation (rough proxy for 4-8 kHz flutter)
        f48 = 10 * np.log10(np.mean(P[:, b_4_8], axis=1) + 1e-10)
        flutter = float(np.mean(np.abs(np.diff(f48)))) if len(f48) > 1 else 0.0
        return {"dur_sec": len(y) / SR, "rms_db": 20 * math.log10(rms), "rel_2_4khz_db": e24, "rel_4_8khz_db": e48, "flutter_4_8khz_db": flutter}

    for s in SENTENCES:
        ky, _ = read_wav16(kokoro_dir / f"{s['id']}.wav")
        ny, _ = read_wav16(nano_dir / f"{s['id']}.wav")
        ks, ns = stats_for(ky), stats_for(ny)
        rows.append({
            "id": s["id"],
            "category": s["category"],
            "kokoro_dur": round(ks["dur_sec"], 3),
            "nano_dur": round(ns["dur_sec"], 3),
            "dur_ratio": round(ns["dur_sec"] / max(ks["dur_sec"], 1e-6), 3),
            "delta_2_4khz_db": round(ns["rel_2_4khz_db"] - ks["rel_2_4khz_db"], 2),
            "delta_4_8khz_db": round(ns["rel_4_8khz_db"] - ks["rel_4_8khz_db"], 2),
            "kokoro_flutter_4_8khz_db": round(ks["flutter_4_8khz_db"], 2),
            "nano_flutter_4_8khz_db": round(ns["flutter_4_8khz_db"], 2),
        })
    return rows


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=10)
    ap.add_argument("--kokoro-1t-runs", type=int, default=None, help="Optional override for Kokoro 1-thread measured runs")
    ap.add_argument("--warmup", type=int, default=2)
    ap.add_argument("--cold-runs", type=int, default=5)
    args = ap.parse_args()
    kokoro_1t_runs = args.kokoro_1t_runs if args.kokoro_1t_runs is not None else args.runs

    t_all = time.perf_counter()
    env = offline_env()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    kokoro_out = OUT_DIR / "kokoro"
    nano_out = OUT_DIR / "nano"
    nano_pt_out = OUT_DIR / "nano_pt"

    sys_info = collect_system_info()
    get_confab_first_units(SENTENCES)
    print("System:", json.dumps(sys_info, indent=2), flush=True)

    runs = {}
    for threads in (1, 6):
        k_runs = kokoro_1t_runs if threads == 1 else args.runs
        runs[f"kokoro_{threads}t"] = benchmark_engine(
            "kokoro", threads, args.warmup, k_runs, args.cold_runs,
            save_wav_dir=kokoro_out if threads == 6 else None,
            env=env,
        )
        runs[f"nano_onnx_{threads}t"] = benchmark_engine(
            "nano_onnx", threads, args.warmup, args.runs, args.cold_runs,
            save_wav_dir=nano_out if threads == 6 else None,
            env=env,
        )
        runs[f"nano_pytorch_stream_{threads}t"] = benchmark_engine(
            "nano_pytorch_stream", threads, args.warmup, args.runs, args.cold_runs,
            save_wav_dir=nano_pt_out if threads == 6 else None,
            env=env,
        )

    print("\n=== Confab Node <-> Python nano worker IPC overhead ===", flush=True)
    confab_ipc = {
        "1t": benchmark_confab_nano_ipc(1, args.warmup, args.runs, env),
        "6t": benchmark_confab_nano_ipc(6, args.warmup, args.runs, env),
    }

    print("\n=== Parakeet ASR Intelligibility (WER) ===", flush=True)
    wer = run_parakeet_wer({"kokoro": kokoro_out, "nano": nano_out, "nano_pytorch_stream": nano_pt_out}, env)

    side_by_side = build_side_by_side(kokoro_out, nano_out)
    audio_diff = analyze_audio_differences(kokoro_out, nano_out)

    elapsed_sec = round(time.perf_counter() - t_all, 1)
    report = {
        "elapsed_sec": elapsed_sec,
        "voice": VOICE,
        "warmup_runs": args.warmup,
        "measured_runs": args.runs,
        "cold_runs": args.cold_runs,
        "system": sys_info,
        "sentences": SENTENCES,
        "runs": runs,
        "confab_nano_ipc": confab_ipc,
        "wer": wer,
        "side_by_side": side_by_side,
        "audio_diagnostics": audio_diff,
    }
    res_path = ROOT / "bench" / "results.json"
    res_path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\nBenchmark complete in {elapsed_sec:.1f} s -> {res_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
