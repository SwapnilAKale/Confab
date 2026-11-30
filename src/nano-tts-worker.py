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
    return mod, mod.OnnxTTS(folder=folder, threads=threads), int(mod.SR)


def build_band_gain_curve(n_samples: int, sample_rate: int, atten_db: float,
                          low_hz: float = 2000.0, high_hz: float = 8000.0,
                          taper_hz: float = 100.0) -> np.ndarray:
    """Zero-phase rfft magnitude gain attenuating [low_hz, high_hz] by atten_db with smooth cosine edges."""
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
    """Convert 80 Hz f0 frames to a smooth [0, 1] sample-rate voicing mask (1 = voiced, 0 = unvoiced).

    Uses the decoder's own voicing threshold (f0 > 10.0 Hz) and a short Hann crossfade
    (default 300 samples = 12.5 ms at 24 kHz) so voiced/unvoiced transitions never click.
    """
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
    """Shape decoder noise input (shape (1, L), float32). Returns raw_noise untouched for baseline."""
    if noise_mode in (None, "", "none") and float(noise_scale) == 1.0 and float(noise_atten_db) == 0.0:
        return raw_noise
    if noise_mode == "scale" or (noise_mode in (None, "", "none") and float(noise_scale) != 1.0):
        scale = np.float32(noise_scale)
        if scale == 1.0:
            return raw_noise
        return (raw_noise * scale).astype(np.float32)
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
        blended = ((1.0 - mask) * raw_noise[0] + mask * shaped_1d).astype(np.float32)
        return blended[None, :]
    raise ValueError(f"Unknown noise_mode: {noise_mode}")


def synthesize_onnx(onnx_mod, tts, text: str, voice: str = "af_heart", speed: float = 1.0,
                    seed: int = 0, sample_rate: int = 24000, noise_mode: str = "none",
                    noise_scale: float = 1.0, noise_atten_db: float = 0.0) -> np.ndarray:
    """Synthesize text via OnnxTTS sessions with optional noise shaping (bit-identical at baseline)."""
    parts = []
    for ids, tags, style in tts.processor(text, voice):
        style_f32 = style.astype(np.float32)
        h, feat, dur = tts.s["text_encoder"].run(
            None,
            {
                "ids": np.array([ids]),
                "tags": np.array([tags]),
                "style": style_f32,
                "speed": np.array([speed], np.float32),
            },
        )
        asr, f0, en = tts.s["text_frames"].run(
            None,
            {
                "hidden": h,
                "feat": feat,
                "dur": dur,
                "style": style_f32,
                "frames": np.zeros(int(dur.sum()), np.float32),
            },
        )
        L = f0.shape[1] * 300
        rng = np.random.default_rng(seed)
        raw_noise = rng.standard_normal((1, L)).astype(np.float32)
        noise = shape_noise(
            raw_noise,
            f0[0],
            sample_rate=sample_rate,
            noise_mode=noise_mode,
            noise_scale=noise_scale,
            noise_atten_db=noise_atten_db,
        )
        jitter = onnx_mod.creak_jitter(L, np.random.default_rng(1))[None]
        y = tts.s["decoder"].run(
            None,
            {
                "asr": asr,
                "f0": f0,
                "energy": en,
                "style": style_f32,
                "noise": noise,
                "jitter": jitter,
            },
        )[0][0]
        parts.append(y)
    return np.concatenate(parts) if parts else np.zeros(0, np.float32)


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
    onnx_mod, tts, sample_rate = load_onnx_tts(model_dir, threads=threads)
    onnx_load_ms = (time.perf_counter() - t_load0) * 1000.0

    default_noise_mode = os.environ.get("CONFAB_NANO_NOISE_MODE", "none")
    default_noise_scale = float(os.environ.get("CONFAB_NANO_NOISE_SCALE", "1.0"))
    default_noise_atten_db = float(os.environ.get("CONFAB_NANO_NOISE_ATTEN_DB", "0.0"))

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
            noise_mode = req.get("noiseMode", default_noise_mode)
            noise_scale = float(req.get("noiseScale", default_noise_scale))
            noise_atten_db = float(req.get("noiseAttenDb", default_noise_atten_db))
            t0 = time.perf_counter()
            if text == "":
                audio = np.zeros(480, dtype=np.float32)
            else:
                audio = np.asarray(
                    synthesize_onnx(
                        onnx_mod,
                        tts,
                        text,
                        voice=voice,
                        speed=speed,
                        seed=seed,
                        sample_rate=sample_rate,
                        noise_mode=noise_mode,
                        noise_scale=noise_scale,
                        noise_atten_db=noise_atten_db,
                    ),
                    dtype=np.float32,
                )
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
