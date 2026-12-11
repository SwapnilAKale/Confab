# MediaPipe Face Landmarker (BlazeFace Short Range + FaceMesh v2)

Models by Google MediaPipe:
https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker
https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task
Licensed under the Apache License, Version 2.0:
https://www.apache.org/licenses/LICENSE-2.0
See LICENSE-APACHE-2.0.txt.

Bundled ONNX conversions used by Confab's opt-in camera mode:
- blaze_face_short_range.onnx: ONNX export by Unity Inference Engine
  https://huggingface.co/unity/inference-engine-blaze-face (revision 6b3dcfdd87c36a157477329821bab552eddc8f79)
- face_landmarks.onnx: ONNX export via tf2onnx
  https://huggingface.co/naklitechie/face-landmarks-onnx (revision 575c33816c840c5b156398adb485e4f8d138adc2)

All non-zero weights in both ONNX files match the official Google MediaPipe
face_landmarker.task TFLite weights identically (max abs diff 0 after fp16 to fp32 upcast).
No fine-tuning or weight modifications. No endorsement by Google or Unity is implied.
