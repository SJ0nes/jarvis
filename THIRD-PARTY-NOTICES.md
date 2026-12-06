# Third-party notices

Jarvis's own code is under the MIT licence (`LICENSE`). This file lists what Jarvis uses that is not its own: what ships inside the built app, and what the setup scripts download onto your computer. Nothing in the second group is stored in this repository or in the installer.

## Shipped in the built app

### Fonts (SIL Open Font License 1.1)

Bundled from the npm packages `@fontsource/jetbrains-mono` and `@fontsource/space-grotesk` (imported in `src/renderer/src/styles.css`).

- JetBrains Mono: Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono).
- Space Grotesk: Copyright 2020 The Space Grotesk Project Authors (https://github.com/floriankarsten/space-grotesk).

The fonts may be bundled, used and redistributed with any software, but may not be sold on their own. The full licence text ships with each package (`node_modules/@fontsource/*/LICENSE`) and is at https://openfontlicense.org.

The mock-ups in `design/` load the same two fonts from Google Fonts when opened in a browser; no font files are stored there.

### npm packages

The production dependency tree (`package-lock.json`, packages not marked dev) holds 123 packages:

| Licence | Count | Packages |
| --- | --- | --- |
| MIT | 111 | including `@modelcontextprotocol/sdk`, `koffi`, `node-pty`, `react`, `react-dom`, `zod` |
| ISC | 7 | `inherits`, `isexe`, `once`, `setprototypeof`, `which`, `wrappy`, `zod-to-json-schema` |
| BSD-3-Clause | 2 | `fast-uri`, `qs` |
| BSD-2-Clause | 1 | `json-schema-typed` |
| OFL-1.1 | 2 | the two fonts above |

All are permissive and may be shipped. Their licence texts are in each package's folder under `node_modules` and are packed into the installer with them.

### Electron and Chromium

The app runs on Electron (MIT), which includes Chromium and its many components under their own licences. electron-builder places `LICENSE.electron.txt` and `LICENSES.chromium.html` next to the app when it builds the installer; those files are the notices for that part.

### Icons, images and sounds

The app icon (`build/icon.png`, `build/icon.ico`, drawn by `scripts/make-icon.mjs`), the interface icons (`src/renderer/src/icons.tsx`) and the sounds (made in code with the Web Audio API) are Jarvis's own work under its MIT licence. There are no third-party image or audio files.

## Downloaded at setup, not shipped

`voice/setup-voice.ps1` installs these into a local Python environment (`.venv-voice`) and a local `voice/models` folder on your own computer. Jarvis only points to them; it does not redistribute them, and they are not covered by Jarvis's MIT licence. Each stays under its own licence.

| What | Licence | Notes |
| --- | --- | --- |
| faster-whisper, CTranslate2 | MIT | speech to text |
| Whisper `small.en` model (Systran conversion of OpenAI Whisper) | MIT | fetched from Hugging Face on first use, about 480 MB |
| kokoro-onnx | MIT | spoken voice |
| Kokoro-82M model and voices (`kokoro-v1.0.int8.onnx`, `voices-v1.0.bin`) | Apache-2.0 | downloaded from the kokoro-onnx releases on GitHub |
| ONNX Runtime (`onnxruntime`, optional `onnxruntime-gpu`) | MIT | |
| phonemizer | GPL-3.0 | used by kokoro-onnx to turn text into sounds |
| espeakng-loader and the espeak-ng library it carries | GPL-3.0 | as above |
| PyAV (`av`) | BSD-3-Clause; its wheels carry FFmpeg under LGPL | audio decoding |
| soundfile | BSD-3-Clause; its wheels carry libsndfile under LGPL-2.1 | |
| NVIDIA CUDA and cuDNN wheels (`nvidia-*-cu12`) | NVIDIA licence agreements | proprietary; installed from PyPI by you, never redistribute them |
| huggingface_hub, numpy, tokenizers and the other packages in `voice/requirements*.txt` | permissive (MIT, BSD, Apache-2.0) | |

Because the GPL, LGPL and NVIDIA parts are installed by you from their own sources and not bundled, they place no terms on Jarvis's MIT code. Do not add any of them, or the model files, to this repository or to the installer without first meeting their licences.

## Not included

Third-party Claude Code skills used while developing Jarvis are left out of the public copy (`.gitattributes`, `export-ignore`). Any added later must keep their own licence and copyright notice here.
