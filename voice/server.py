"""Keeps a local Whisper model loaded for push-to-talk, so each recording is transcribed without reloading it.

Jarvis starts this with the voice venv's Python and writes one WAV path per line to stdin; each line back on
stdout is JSON: {"text": ...} or {"error": ...}. The first line out is {"ready": true} once the model is loaded.
Offline: the model is downloaded once into the Hugging Face cache on first use.
"""

import json
import os
import sys
import time
from pathlib import Path


def add_cuda_dlls() -> None:
    """The CUDA 12 libraries come as pip wheels (nvidia-cublas-cu12, nvidia-cudnn-cu12): put their DLL folders on the
    search path before CTranslate2 loads, so Whisper can run on an NVIDIA card without a CUDA install."""
    if sys.platform != "win32":
        return
    nvidia = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    for bin_dir in nvidia.glob("*/bin"):
        os.add_dll_directory(str(bin_dir))
        os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")


add_cuda_dlls()

from faster_whisper import WhisperModel  # noqa: E402 - after the DLL folders are on the path

from transcribe import read_wav


def say(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def speech_threads() -> int:
    """About half the cores, so speech work leaves room for the window's animation."""
    return max(2, (os.cpu_count() or 4) // 2 - 1)


def load(model_name: str) -> tuple[WhisperModel, str]:
    """The graphics card when it works (about 5 times faster), else the CPU. A card that loads but cannot run the
    model is caught by a short test transcription, not by the first real one."""
    threads = speech_threads()
    if os.environ.get("JARVIS_WHISPER_DEVICE", "auto") != "cpu":
        try:
            model = WhisperModel(model_name, device="cuda", compute_type="int8_float16")
            import numpy as np

            list(model.transcribe(np.zeros(16000, dtype=np.float32), beam_size=1)[0])
            return model, "cuda"
        except Exception as exc:  # noqa: BLE001 - any GPU problem falls back to the CPU
            sys.stderr.write(f"Whisper on the graphics card failed ({type(exc).__name__}: {exc}); using the CPU.\n")
    return WhisperModel(model_name, device="cpu", compute_type="int8", cpu_threads=threads), "cpu"


def main() -> int:
    model_name = sys.argv[1] if len(sys.argv) > 1 else "small.en"
    model, device = load(model_name)
    say({"ready": True, "model": model_name, "device": device})
    for line in sys.stdin:
        path = line.strip()
        if not path:
            continue
        t0 = time.perf_counter()
        try:
            # The name is rare English, so small.en hears "Javis" or "Jarvus" without a hint.
            segments, _ = model.transcribe(read_wav(path), beam_size=1, vad_filter=True, hotwords="Jarvis")
            say({"text": " ".join(s.text.strip() for s in segments).strip(), "seconds": round(time.perf_counter() - t0, 2)})
        except Exception as exc:  # noqa: BLE001 - one bad recording must not stop the server
            say({"error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
