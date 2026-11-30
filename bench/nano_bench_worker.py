"""Isolated offline worker for benchmarking nano-edge-tts (ONNX and PyTorch tts.stream()).

Emits 'spawned' immediately before importing heavy libraries so the caller can time:
  1) Python worker spawn
  2) Model + frontend load
  3) Synthesis (TTFA and total)
  4) Peak process RAM (Win32 PeakWorkingSetSize)
"""
import ctypes
import json
import os
import sys
import time

# Emit spawn acknowledgement BEFORE importing numpy / onnxruntime / torch.
_proto_fd = os.dup(1)
os.dup2(2, 1)
_out = os.fdopen(_proto_fd, "wb", buffering=0)
sys.stdout = sys.stderr


def emit(obj: dict) -> None:
    _out.write((json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8"))
    _out.flush()


def opt_out_of_power_throttling() -> bool:
    if sys.platform != "win32":
        return False
    try:
        class State(ctypes.Structure):
            _fields_ = [("Version", ctypes.c_uint32), ("ControlMask", ctypes.c_uint32), ("StateMask", ctypes.c_uint32)]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        k32.SetProcessInformation.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        k32.SetProcessInformation.restype = ctypes.c_int
        st = State(1, 1, 0)
        return k32.SetProcessInformation(k32.GetCurrentProcess(), 4, ctypes.byref(st), ctypes.sizeof(st)) != 0
    except Exception:
        return False


def get_memory_mb() -> dict:
    if sys.platform == "win32":
        try:
            class Counters(ctypes.Structure):
                _fields_ = [
                    ("cb", ctypes.c_uint32),
                    ("PageFaultCount", ctypes.c_uint32),
                    ("PeakWorkingSetSize", ctypes.c_size_t),
                    ("WorkingSetSize", ctypes.c_size_t),
                    ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                    ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                    ("PagefileUsage", ctypes.c_size_t),
                    ("PeakPagefileUsage", ctypes.c_size_t),
                ]

            k32 = ctypes.WinDLL("kernel32", use_last_error=True)
            k32.GetCurrentProcess.restype = ctypes.c_void_p
            k32.K32GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.POINTER(Counters), ctypes.c_uint32]
            k32.K32GetProcessMemoryInfo.restype = ctypes.c_int
            c = Counters()
            c.cb = ctypes.sizeof(c)
            if k32.K32GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(c), c.cb):
                return {
                    "workingSetMB": c.WorkingSetSize / 1048576.0,
                    "peakWorkingSetMB": c.PeakWorkingSetSize / 1048576.0,
                }
        except Exception:
            pass
    return {"workingSetMB": 0.0, "peakWorkingSetMB": 0.0}


def save_wav16(path: str, audio, sr: int) -> None:
    import wave
    import numpy as np

    os.makedirs(os.path.dirname(path), exist_ok=True)
    y = np.asarray(audio, dtype=np.float32)
    pcm = (np.clip(y, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)


def main() -> int:
    t0 = time.perf_counter()
    power_off = opt_out_of_power_throttling()
    emit({"type": "spawned", "powerThrottlingOff": power_off, "pid": os.getpid()})

    mode = sys.argv[1]  # "onnx" or "pytorch_stream"
    model_dir = os.path.abspath(sys.argv[2])
    threads = int(sys.argv[3])
    voice = sys.argv[4] if len(sys.argv) > 4 else "af_heart"

    import importlib.util
    import numpy as np

    t_load0 = time.perf_counter()
    if mode == "onnx":
        spec = importlib.util.spec_from_file_location("nano_onnx_tts", os.path.join(model_dir, "onnx_tts.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        tts = mod.OnnxTTS(folder=model_dir, threads=threads)
        sr = int(mod.SR)
        model_load_ms = (time.perf_counter() - t_load0) * 1000.0

        t_fe0 = time.perf_counter()
        tts.processor("Ready.", voice=voice)
        frontend_load_ms = (time.perf_counter() - t_fe0) * 1000.0
    elif mode == "pytorch_stream":
        import torch

        torch.set_num_threads(threads)
        spec = importlib.util.spec_from_file_location("nano_pt_tts", os.path.join(model_dir, "nano_tts.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        tts = mod.load(folder=model_dir, device="cpu", frontend="packaged")
        sr = int(mod.SR)
        model_load_ms = (time.perf_counter() - t_load0) * 1000.0

        t_fe0 = time.perf_counter()
        tts.voice(voice)
        tts.phonemize("Ready.", voice[0])
        frontend_load_ms = (time.perf_counter() - t_fe0) * 1000.0
    else:
        emit({"type": "error", "message": f"Unknown mode: {mode}"})
        return 2

    total_load_ms = (time.perf_counter() - t_load0) * 1000.0
    mem = get_memory_mb()
    emit(
        {
            "type": "ready",
            "mode": mode,
            "threads": threads,
            "voice": voice,
            "sampleRate": sr,
            "powerThrottlingOff": power_off,
            "modelLoadMs": model_load_ms,
            "frontendLoadMs": frontend_load_ms,
            "loadMs": total_load_ms,
            "sinceSpawnMs": (time.perf_counter() - t0) * 1000.0,
            **mem,
        }
    )

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req = json.loads(line)
        rtype = req.get("type")
        if rtype == "close":
            break
        if rtype == "mem":
            emit({"type": "mem", "id": req.get("id"), **get_memory_mb()})
            continue
        if rtype == "speak":
            req_id = req.get("id")
            text = req["text"]
            v = req.get("voice") or voice
            speed = float(req.get("speed", 1.0))
            save_path = req.get("saveWav")
            try:
                ts0 = time.perf_counter()
                ttfa_ms = None
                chunks = 0
                if mode == "onnx":
                    parts = []
                    for ids, tags, row in tts.processor(text, v):
                        y = tts.synth(ids, tags, row, speed=speed, seed=0)
                        chunks += 1
                        if ttfa_ms is None and len(y) > 0:
                            ttfa_ms = (time.perf_counter() - ts0) * 1000.0
                        parts.append(y)
                    audio = np.concatenate(parts) if parts else np.zeros(0, np.float32)
                else:
                    blocks = []
                    for blk in tts.stream(text, voice=v, speed=speed, seed=0):
                        chunks += 1
                        if ttfa_ms is None and len(blk) > 0:
                            ttfa_ms = (time.perf_counter() - ts0) * 1000.0
                        blocks.append(blk)
                    audio = np.concatenate(blocks) if blocks else np.zeros(0, np.float32)
                total_ms = (time.perf_counter() - ts0) * 1000.0
                if ttfa_ms is None:
                    ttfa_ms = total_ms
                n_samples = int(len(audio))
                audio_sec = n_samples / sr
                if save_path:
                    save_wav16(save_path, audio, sr)
                emit(
                    {
                        "type": "done",
                        "id": req_id,
                        "ttfaMs": ttfa_ms,
                        "totalMs": total_ms,
                        "audioSec": audio_sec,
                        "rtf": (total_ms / 1000.0) / audio_sec if audio_sec > 0 else 0.0,
                        "nSamples": n_samples,
                        "sampleRate": sr,
                        "chunks": chunks,
                        **get_memory_mb(),
                    }
                )
            except Exception as exc:
                emit({"type": "error", "id": req_id, "message": str(exc)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
