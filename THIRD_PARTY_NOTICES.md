# Third-party notices

Confab uses the components below. Each keeps its own licence. The speech and face models are not stored in this repository; they are downloaded into `assets/` (sources and checksums in `assets/live-models.json`), and each keeps its licence files in its folder.

## Speech models

| Component | Use | Licence | Source |
|---|---|---|---|
| Parakeet TDT 0.6B v2, int8 (sherpa-onnx export) | Default English speech recognition | CC BY 4.0 (NVIDIA). Attribution, model card and licence are in the model folder. | Original model: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models; setup downloads it from the converter's Hugging Face copy, https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8 (revision 1ab9323). No fine-tuning. |
| Parakeet TDT 0.6B v3, int8 (sherpa-onnx export) | Optional multilingual European speech recognition (25 languages, shared across non-English European languages such as Portuguese + English code-switching) | CC BY 4.0 (NVIDIA). Attribution, model card and licence are in the model folder. | Original model: https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models; downloaded on demand from https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8 (revision 47ae16f). No fine-tuning. |
| Piper `en_US-ljspeech-high` (sherpa-onnx export) | Default US English speech synthesis | Public Domain (LJSpeech dataset; `MODEL_CARD` is in the model folder). Piper framework is MIT. | Original model: https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_US/ljspeech/high. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models; setup downloads it from https://huggingface.co/csukuangfj/vits-piper-en_US-ljspeech-high (revision 6356d89). |
| Piper `en_GB-cori-high` (sherpa-onnx export) | Optional UK English speech synthesis | Public Domain (LibriVox dataset; `MODEL_CARD` is in the model folder). Piper framework is MIT. | Original model: https://huggingface.co/rhasspy/piper-voices/tree/main/en/en_GB/cori/high. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models; setup downloads it from https://huggingface.co/csukuangfj/vits-piper-en_GB-cori-high (revision 37f6efb). |
| Piper `pt_BR-faber-medium` (sherpa-onnx export) | Optional Brazilian Portuguese speech synthesis | Public Domain (CC0, NabuCasa voice-datasets; `MODEL_CARD` is in the model folder). Piper framework is MIT. | Original model: https://huggingface.co/rhasspy/piper-voices/tree/main/pt/pt_BR/faber/medium. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models; downloaded on demand from https://huggingface.co/csukuangfj/vits-piper-pt_BR-faber-medium (revision 4f38507). |
| Piper `pt_PT-tugao-medium` (sherpa-onnx export) | Optional European Portuguese speech synthesis | Public Domain (CC0, NabuCasa voice-datasets; `MODEL_CARD` is in the model folder). Piper framework is MIT. | Original model: https://huggingface.co/rhasspy/piper-voices/tree/main/pt/pt_PT/tugao/medium. Conversion: https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models; downloaded on demand from https://huggingface.co/csukuangfj/vits-piper-pt_PT-tugao-medium (revision 612042d). |
| eSpeak NG data (inside `vits-piper-en_US-ljspeech-high/espeak-ng-data`, shared by all Piper voices) | Phonemization for Piper | GPL-3.0 | https://github.com/espeak-ng/espeak-ng |
| Silero VAD v6.2.3 (`silero_vad.onnx`) | Speech segmenting (finding where speech starts and ends), run by sherpa-onnx | MIT, Copyright (c) 2020-present Silero Team. The licence text is in `assets/models/silero-vad/LICENSE`. | https://github.com/snakers4/silero-vad (tag v6.2.3, commit 5cd7945) |

## Face models (optional camera mode)

| Component | Use | Licence | Source |
|---|---|---|---|
| MediaPipe Face Landmarker (`blaze_face_short_range.onnx`, `face_landmarks.onnx`) | Opt-in camera mode face presence, head pose and lip tracking, run via ONNX Runtime (`onnxruntime.dll`) | Apache 2.0 (Google MediaPipe). `ATTRIBUTION.md` and `LICENSE-APACHE-2.0.txt` are in `assets/models/mediapipe-face/`. | Original models: https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker (`face_landmarker.task`). ONNX conversions downloaded by setup: https://huggingface.co/unity/inference-engine-blaze-face (revision 6b3dcfd, `models/blaze_face_short_range.onnx`) and https://huggingface.co/naklitechie/face-landmarks-onnx (revision 575c338, `face_landmarks.onnx`). Verified tensor-for-tensor against Google's official `face_landmarker.task` (no weight modifications). |

## Libraries

| Component | Version | Licence | Source |
|---|---|---|---|
| sherpa-onnx-node, sherpa-onnx-win-x64 | 1.13.7, 1.13.8 | Apache 2.0 | https://github.com/k2-fsa/sherpa-onnx |
| ONNX Runtime (bundled in sherpa-onnx-win-x64) | — | MIT | https://github.com/microsoft/onnxruntime |
| Koffi | 3.2.1 | MIT | https://github.com/Koromix/koffi |
| Node.js (official Windows x64 build, downloaded by setup into %LOCALAPPDATA%\Confab\runtime\node, not stored in this repository) | 24.21.0 | MIT, with the licences of its bundled dependencies in the LICENSE file beside node.exe | https://nodejs.org |

## Test data

| Component | Licence | Source |
|---|---|---|
| NeMo text processing r1.2.0 English test cases (`test/fixtures/nemo-reference`) | Apache 2.0; licence in that folder | https://github.com/NVIDIA/NeMo-text-processing |
| English word list (`assets/english-words.txt.gz`) | General developer-identifier segmentation in `src/pc/dev-text.cjs` | Apache 2.0 (word list extracted from the Misaki / Kokoro US English lexicon) | https://huggingface.co/csukuangfj/kokoro-multi-lang-v1_0 |

## Notes

- The eSpeak NG data carries GPL obligations, so a distribution that includes the `vits-piper-en_US-ljspeech-high` model folder is not an all-permissive distribution. Review the corresponding-source obligations before redistributing the models publicly.
- `test/fixtures/speech-sample.wav` is a pre-recorded 16 kHz mono fixture used by audio capture tests.
