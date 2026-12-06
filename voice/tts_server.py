"""Keeps the Kokoro voice model (82M parameters, Apache 2.0) loaded for Jarvis's spoken replies, fully offline.

Jarvis starts this with the voice venv's Python and writes one JSON request per line to stdin:
{"text": ..., "voice": "bm_george", "out": "C:/.../reply.wav", "speed": 1.0}. Each line back on stdout is JSON:
{"ok": true} or {"error": ...}. The first line out is {"ready": true, "voices": [...]} once the model is loaded.
The first line also says the "device": "cuda" or "cpu".
Model files in voice/models (from the kokoro-onnx project's releases): voices-v1.0.bin, kokoro-v1.0.int8.onnx for
the CPU, and kokoro-v1.0.onnx (fp32) for the optional GPU venv (voice/requirements-gpu.txt).
"""

import json
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path


def add_cuda_dlls() -> None:
    """The CUDA 12 libraries come as pip wheels (nvidia-cublas-cu12, nvidia-cudnn-cu12 and friends): put their DLL
    folders on the search path before ONNX Runtime loads, as voice/server.py does for Whisper."""
    if sys.platform != "win32":
        return
    nvidia = Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"
    for bin_dir in nvidia.glob("*/bin"):
        os.add_dll_directory(str(bin_dir))
        os.environ["PATH"] = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")


add_cuda_dlls()

import onnxruntime as ort  # noqa: E402 - after the DLL folders are on the path
import soundfile as sf  # noqa: E402
from kokoro_onnx import Kokoro  # noqa: E402

MODELS = Path(__file__).with_name("models")
FP32 = MODELS / "kokoro-v1.0.onnx"
INT8 = MODELS / "kokoro-v1.0.int8.onnx"
CUDA = "CUDAExecutionProvider"


def say(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def speech_threads() -> int:
    """About half the cores, so speech work leaves room for the window's animation."""
    return max(2, (os.cpu_count() or 4) // 2 - 1)


def build(model: Path, provider: str) -> tuple[ort.InferenceSession, Kokoro]:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = speech_threads()
    session = ort.InferenceSession(str(model), sess_options=opts, providers=[provider])
    return session, Kokoro.from_session(session, str(MODELS / "voices-v1.0.bin"))


def load() -> tuple[Kokoro, str]:
    """fp32 on the graphics card when ONNX Runtime is the GPU build, and fp32 on the CPU if the card then fails
    (int8 is several times slower under that build). The CPU-only build runs int8."""
    if CUDA not in ort.get_available_providers() or not FP32.exists():
        return build(INT8, "CPUExecutionProvider")[1], "cpu"
    try:
        session, kokoro = build(FP32, CUDA)
        # A provider that cannot load leaves a CPU session without raising.
        if session.get_providers()[0] != CUDA:
            raise RuntimeError("the CUDA provider did not load")
        kokoro.create("Ready.", voice="bm_george", lang="en-gb")
        return kokoro, "cuda"
    except Exception as exc:  # noqa: BLE001 - any GPU problem falls back to the CPU
        sys.stderr.write(f"Kokoro on the graphics card failed ({type(exc).__name__}: {exc}); using the CPU.\n")
    return build(FP32, "CPUExecutionProvider")[1], "cpu"


def main() -> int:
    # ONNX Runtime prints its provider errors to stdout, which is kept for the JSON lines.
    with redirect_stdout(sys.stderr):
        kokoro, device = load()
    say({"ready": True, "voices": sorted(kokoro.get_voices()), "device": device})
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            req = json.loads(line)
            voice = str(req.get("voice") or "bm_george")
            lang = "en-gb" if voice.startswith("b") else "en-us"
            samples, rate = kokoro.create(str(req["text"]), voice=voice, speed=float(req.get("speed", 1.0)), lang=lang)
            sf.write(str(req["out"]), samples, rate, subtype="PCM_16")
            say({"ok": True})
        except Exception as exc:  # noqa: BLE001 - one bad request must not stop the server
            say({"error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    sys.exit(main())
