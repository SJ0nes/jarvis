"""Turn a recorded WAV into text with a local Whisper model (faster-whisper), fully offline.

Phase 1 check for push-to-talk. Run with the voice venv:
    .venv-voice\\Scripts\\python voice\\transcribe.py <file.wav> [model] [cpu|cuda]
Set up the venv with: py -3.13 -m venv .venv-voice; .venv-voice\\Scripts\\python -m pip install -r voice\\requirements.txt
The first run downloads the model (small: about 480 MB) into the Hugging Face cache.
Prints the text, then one line with the device and timings.
"""

import sys
import time
import wave

import numpy as np
from faster_whisper import WhisperModel

RATE = 16_000


def read_wav(path: str) -> np.ndarray:
    """16-bit PCM WAV to the float32 16 kHz mono array Whisper takes.

    Decoded here rather than through PyAV: faster-whisper 1.2.1's call into av 19 fails
    (`metadata_errors`), and older av has no wheel for this Python. Linear resampling is
    enough for speech.
    """
    with wave.open(path) as w:
        if w.getsampwidth() != 2:
            raise ValueError("only 16-bit PCM WAV is supported")
        rate, channels = w.getframerate(), w.getnchannels()
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if rate != RATE:
        audio = np.interp(np.arange(0, len(audio), rate / RATE), np.arange(len(audio)), audio).astype(np.float32)
    return audio


def load(model: str, device: str) -> tuple[WhisperModel, str]:
    if device in ("auto", "cuda"):
        try:
            return WhisperModel(model, device="cuda", compute_type="float16"), "cuda"
        except Exception as exc:  # noqa: BLE001 - any CUDA fault falls back to the CPU
            if device == "cuda":
                raise
            print(f"cuda unavailable ({type(exc).__name__}: {exc}); using cpu", file=sys.stderr)
    return WhisperModel(model, device="cpu", compute_type="int8"), "cpu"


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    wav = sys.argv[1]
    model_name = sys.argv[2] if len(sys.argv) > 2 else "small.en"
    # CPU by default: small.en on int8 transcribes 5 s of speech in about 1.3 s here. CUDA also needs
    # NVIDIA's cuBLAS and cuDNN DLLs (about 1 GB, not installed), and fails at transcribe time without them.
    device = sys.argv[3] if len(sys.argv) > 3 else "cpu"

    t0 = time.perf_counter()
    model, used = load(model_name, device)
    t1 = time.perf_counter()
    segments, _ = model.transcribe(read_wav(wav), beam_size=1, vad_filter=True)
    text = " ".join(s.text.strip() for s in segments)
    t2 = time.perf_counter()
    print(text)
    print(f"[{used}, {model_name}: load {t1 - t0:.1f}s, transcribe {t2 - t1:.1f}s]", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
