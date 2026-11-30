"""Persistent local ONNX TTS worker for Confab's experimental nano-edge-tts engine.

Offline only (expects pre-downloaded model folder; no PyTorch, no network).
Protocol:
  - stdin:  newline-delimited JSON requests
            {"type": "speak", "id": "...", "text": "...", "voice": "af_heart", "speed": 1.0}
            {"type": "close"}
  - stdout: dedicated binary stream (sys.stdout is redirected to sys.stderr so stray prints
            from third-party code never corrupt framing):
            Ready: {"type": "ready", "powerThrottlingOff": bool, "sampleRate": 24000, ...}\n
            Audio: {"type": "audio", "id": "...", "sampleRate": 24000, "nSamples": N, "synthesisMs": float}\n
                   followed immediately by N * 4 raw little-endian float32 bytes.
            Error: {"type": "error", "id": "...", "message": "..."}\n
"""
import ctypes
import importlib.util
import json
import os
import sys
import time

import numpy as np


def opt_out_of_power_throttling() -> bool:
    """Opt this process out of Windows EcoQoS power throttling (mirrors src/power.cjs)."""
    if sys.platform != "win32":
        return False
    try:
        class ProcessPowerThrottlingState(ctypes.Structure):
            _fields_ = [
                ("Version", ctypes.c_uint32),
                ("ControlMask", ctypes.c_uint32),
                ("StateMask", ctypes.c_uint32),
            ]

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        kernel32.SetProcessInformation.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        kernel32.SetProcessInformation.restype = ctypes.c_int
        # ProcessPowerThrottling = 4; Version = 1; EXECUTION_SPEED = 1; StateMask = 0.
        state = ProcessPowerThrottlingState(1, 1, 0)
        ok = kernel32.SetProcessInformation(
            kernel32.GetCurrentProcess(),
            4,
            ctypes.byref(state),
            ctypes.sizeof(state),
        )
        return ok != 0
    except Exception:
        return False


def load_onnx_tts(folder: str, threads: int):
    onnx_tts_path = os.path.join(folder, "onnx_tts.py")
    spec = importlib.util.spec_from_file_location("nano_onnx_tts", onnx_tts_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.OnnxTTS(folder=folder, threads=threads), int(mod.SR)


def write_json(out, obj: dict) -> None:
    out.write((json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8"))
    out.flush()


def main() -> int:
    # Reserve original stdout fd strictly for our binary protocol; redirect stdout -> stderr
    # so any accidental print() or C++ log never corrupts message framing.
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto_out = os.fdopen(proto_fd, "wb", buffering=0)
    sys.stdout = sys.stderr

    t_start = time.perf_counter()
    power_off = opt_out_of_power_throttling()

    if len(sys.argv) < 2:
        write_json(proto_out, {"type": "error", "message": "Usage: nano-tts-worker.py <model_dir> [threads] [voice] [--no-warmup]"})
        return 2

    model_dir = os.path.abspath(sys.argv[1])
    threads = int(sys.argv[2]) if len(sys.argv) > 2 else 6
    default_voice = sys.argv[3] if len(sys.argv) > 3 else "af_heart"
    no_warmup = "--no-warmup" in sys.argv[4:]

    t_load0 = time.perf_counter()
    tts, sample_rate = load_onnx_tts(model_dir, threads=threads)
    onnx_load_ms = (time.perf_counter() - t_load0) * 1000.0

    # Initialize the English frontend (tokenizer, tagger, lexicons, espeak table, g2p)
    # and run a tiny warmup synthesis (mirroring speech-worker.cjs's generate(tts, 'Ready.'))
    # so lazy frontend initialization does not land inside the first reply.
    t_fe0 = time.perf_counter()
    tts.processor("Ready.", voice=default_voice)
    frontend_load_ms = (time.perf_counter() - t_fe0) * 1000.0

    warmup_ms = 0.0
    if not no_warmup:
        t_w0 = time.perf_counter()
        tts("Ready.", voice=default_voice)
        warmup_ms = (time.perf_counter() - t_w0) * 1000.0

    total_load_ms = (time.perf_counter() - t_start) * 1000.0
    write_json(
        proto_out,
        {
            "type": "ready",
            "powerThrottlingOff": power_off,
            "sampleRate": sample_rate,
            "threads": threads,
            "voice": default_voice,
            "onnxLoadMs": round(onnx_load_ms, 3),
            "frontendLoadMs": round(frontend_load_ms, 3),
            "warmupMs": round(warmup_ms, 3),
            "loadMs": round(total_load_ms, 3),
        },
    )

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            msg_type = req.get("type")
            req_id = req.get("id")
            if msg_type == "close":
                break
            if msg_type != "speak":
                write_json(proto_out, {"type": "error", "id": req_id, "message": f"Unknown request type: {msg_type}"})
                continue
            text = req.get("text", "")
            voice = req.get("voice") or default_voice
            speed = float(req.get("speed", 1.0))
            seed = int(req.get("seed", 0))
            t0 = time.perf_counter()
            if text == "":
                audio = np.zeros(480, dtype=np.float32)
            else:
                audio = np.asarray(tts(text, voice=voice, speed=speed, seed=seed), dtype=np.float32)
            synth_ms = (time.perf_counter() - t0) * 1000.0
            pcm = np.ascontiguousarray(audio, dtype="<f4")
            write_json(
                proto_out,
                {
                    "type": "audio",
                    "id": req_id,
                    "sampleRate": sample_rate,
                    "nSamples": int(pcm.size),
                    "synthesisMs": round(synth_ms, 3),
                },
            )
            if pcm.size:
                proto_out.write(pcm.tobytes())
                proto_out.flush()
        except Exception as exc:
            write_json(proto_out, {"type": "error", "id": req_id, "message": f"Nano TTS synthesis failed: {exc}"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
