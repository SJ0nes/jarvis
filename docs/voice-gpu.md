# Kokoro on the graphics card (optional)

The Kokoro voice can run on an NVIDIA card, which makes spoken replies start sooner. It uses its own venv,
`.venv-kokoro-gpu`, so the main voice venv (`.venv-voice`) does not change.

## Set up

1. Run the commands at the top of `voice/requirements-gpu.txt`. The order matters: `kokoro-onnx` pulls in the
   CPU-only `onnxruntime`, which must be removed before `onnxruntime-gpu` is reinstalled last.
2. Download `kokoro-v1.0.onnx` (the fp32 model) from the `model-files-v1.0` release of the `kokoro-onnx` project on
   GitHub into `voice/models/`.
3. Restart Jarvis.

## What runs

- With that venv's Python and the fp32 model both present, Jarvis starts the voice server from `.venv-kokoro-gpu`.
  Otherwise it uses `.venv-voice` with the int8 model on the CPU.
- When both can run, both start: the CPU server speaks while the card's server warms up, then closes once the card's
  server is ready.
- If the card cannot be used, the GPU venv runs the fp32 model on the CPU. It never runs int8, which is several
  times slower under `onnxruntime-gpu`.
- If the GPU venv's server exits before it is ready (a missing library, a broken install) or dies later, Jarvis uses
  `.venv-voice` until it is restarted.
- The server's first line says which device it got: `"device": "cuda"` or `"cpu"`.
