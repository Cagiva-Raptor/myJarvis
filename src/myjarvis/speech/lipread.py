"""Visual speech recognition (lip-reading) backend.

This module wraps the community Auto-AVSR int8 ONNX model
(eschmechel/auto-avsr-lrs3-vsr-int8-onnx) and the standard Auto-AVSR
preprocessing pipeline (MediaPipe face landmarks -> affine transform ->
96x96 mouth patch -> 88x88 centre crop). It exposes a single function,
``transcribe_video``, that takes a path to a video file and returns the
recognised text (uppercase).

The model is research/non-commercial (LRS3 terms). Keep that in mind before
shipping it in a product.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import List, Optional, Tuple

import cv2
import numpy as np

from myjarvis.core.config import get_config_dir

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------

_HERE = Path(__file__).resolve().parent
_PROJECT_ROOT = _HERE.parent.parent.parent  # .../src (contains frontend/ and src/)
_ASSETS = _HERE / "lipread_assets"
_MODEL_PATH = _PROJECT_ROOT / "frontend" / "public" / "models" / "lipread_ctc.int8.onnx"
# Fallback: allow override via env var for deployments where the model lives elsewhere.
_MODEL_PATH = Path(os.environ.get("LIPREAD_MODEL_PATH", str(_MODEL_PATH)))
_TOKENS_PATH = Path(
    os.environ.get(
        "LIPREAD_TOKENS_PATH",
        str(_PROJECT_ROOT / "frontend" / "public" / "models" / "lipread_tokens.json"),
    )
)
_MEAN_FACE_PATH = _ASSETS / "20words_mean_face.npy"

# MediaPipe face landmarker model (reuse the one shipped for the frontend).
_FACE_MODEL_PATH = Path(
    os.environ.get(
        "FACE_LANDMARKER_MODEL_PATH",
        str(_PROJECT_ROOT / "frontend" / "public" / "models" / "face_landmarker.task"),
    )
)

# ---------------------------------------------------------------------------
# Lazy singletons
# ---------------------------------------------------------------------------

_ort_session = None
_tokens: Optional[List[str]] = None
_face_landmarker = None
_mean_face: Optional[np.ndarray] = None


def _get_session():
    global _ort_session
    if _ort_session is None:
        import onnxruntime as ort

        if not _MODEL_PATH.exists():
            raise RuntimeError(f"Lip-read model not found: {_MODEL_PATH}")
        _ort_session = ort.InferenceSession(str(_MODEL_PATH), providers=["CPUExecutionProvider"])
    return _ort_session


def _get_tokens() -> List[str]:
    global _tokens
    if _tokens is None:
        if not _TOKENS_PATH.exists():
            raise RuntimeError(f"Lip-read tokens not found: {_TOKENS_PATH}")
        with open(_TOKENS_PATH) as f:
            _tokens = json.load(f)
    return _tokens


def _get_mean_face() -> np.ndarray:
    global _mean_face
    if _mean_face is None:
        if not _MEAN_FACE_PATH.exists():
            raise RuntimeError(f"Mean face reference not found: {_MEAN_FACE_PATH}")
        _mean_face = np.load(str(_MEAN_FACE_PATH))
    return _mean_face


def _get_face_landmarker():
    global _face_landmarker
    if _face_landmarker is None:
        import mediapipe as mp
        from mediapipe.tasks.python.core.base_options import BaseOptions
        from mediapipe.tasks.python import vision

        base = BaseOptions(model_asset_path=str(_FACE_MODEL_PATH))
        options = vision.FaceLandmarkerOptions(
            base_options=base,
            output_face_blendshapes=False,
            output_facial_transformation_matrixes=False,
            num_faces=1,
            min_face_detection_confidence=0.5,
            min_face_presence_confidence=0.5,
            min_tracking_confidence=0.5,
        )
        _face_landmarker = vision.FaceLandmarker.create_from_options(options)
    return _face_landmarker


# ---------------------------------------------------------------------------
# Landmark helpers (MediaPipe 468 -> 4 stable points)
# ---------------------------------------------------------------------------

# MediaPipe Face Mesh indices we use to approximate the dlib 68 stable points:
# right eye centre, left eye centre, nose tip, mouth centre.
_RIGHT_EYE_IDX = (33, 133, 159, 145, 158, 153)
_LEFT_EYE_IDX = (263, 362, 386, 374, 385, 380)
_NOSE_TIP_IDX = (1, 4)
_MOUTH_IDX = (13, 14, 61, 291, 0, 17)  # upper/lower lip + corners


def _stable_points_from_landmarks(lm_list) -> Optional[np.ndarray]:
    """Return a (4, 2) array of [right_eye, left_eye, nose, mouth] in pixels,
    or None if no face was detected."""
    if not lm_list:
        return None
    lms = lm_list[0]  # first face
    h = None  # caller scales; we work in normalised coords then scale later
    # lms are NormalizedLandmark with .x/.y in [0,1]; convert using frame size
    # handled by caller; here we just return normalised and let caller scale.
    def mean_of(indices):
        xs = [lms[i].x for i in indices]
        ys = [lms[i].y for i in indices]
        return (float(np.mean(xs)), float(np.mean(ys)))

    re = mean_of(_RIGHT_EYE_IDX)
    le = mean_of(_LEFT_EYE_IDX)
    nose = mean_of(_NOSE_TIP_IDX)
    mouth = mean_of(_MOUTH_IDX)
    return np.array([re, le, nose, mouth], dtype=np.float64)


# ---------------------------------------------------------------------------
# Preprocessing (mirrors Auto-AVSR / Chaplin video_process.py)
# ---------------------------------------------------------------------------


def _linear_interpolate(landmarks: List[Optional[np.ndarray]]) -> List[Optional[np.ndarray]]:
    valid = [i for i, lm in enumerate(landmarks) if lm is not None]
    if not valid:
        return []
    for idx in range(1, len(valid)):
        if valid[idx] - valid[idx - 1] > 1:
            start = landmarks[valid[idx - 1]]
            stop = landmarks[valid[idx]]
            delta = stop - start
            n = valid[idx] - valid[idx - 1]
            for j in range(1, n):
                landmarks[valid[idx - 1] + j] = start + (j / float(n)) * delta
    valid = [i for i, lm in enumerate(landmarks) if lm is not None]
    if valid:
        landmarks[: valid[0]] = [landmarks[valid[0]]] * valid[0]
        landmarks[valid[-1] :] = [landmarks[valid[-1]]] * (len(landmarks) - valid[-1])
    if any(lm is None for lm in landmarks):
        return []
    return landmarks


def _affine_transform(frame, landmarks, reference, target_size=(256, 256)):
    import cv2

    stable_reference = np.vstack(
        [
            np.mean(reference[36:42], axis=0),
            np.mean(reference[42:48], axis=0),
            np.mean(reference[31:36], axis=0),
            np.mean(reference[48:68], axis=0),
        ]
    )
    # reference is 68-point; our landmarks are 4-point, so build a 4x2 reference
    # from the means above (already 4 points). Adjust for target size.
    stable_reference = stable_reference.copy()
    ref_size = (256, 256)
    stable_reference[:, 0] -= (ref_size[0] - target_size[0]) / 2.0
    stable_reference[:, 1] -= (ref_size[1] - target_size[1]) / 2.0

    # Our landmarks array has 4 points already = stable points.
    src = np.array(landmarks, dtype=np.float64)  # (4,2)
    M = cv2.estimateAffinePartial2D(src, stable_reference, method=cv2.LMEDS)[0]
    if M is None:
        M = np.eye(2, 3, dtype=np.float64)
    gray = cv2.cvtColor(frame, cv2.COLOR_RGB2GRAY) if frame.ndim == 3 else frame
    warped = cv2.warpAffine(gray, M, dsize=(target_size[0], target_size[1]))
    transformed_lm = np.matmul(landmarks, M[:, :2].T) + M[:, 2].T
    return warped, transformed_lm


def _cut_patch(img, center, height, width):
    cx, cy = center
    y_min = int(round(np.clip(cy - height, 0, img.shape[0])))
    y_max = int(round(np.clip(cy + height, 0, img.shape[0])))
    x_min = int(round(np.clip(cx - width, 0, img.shape[1])))
    x_max = int(round(np.clip(cx + width, 0, img.shape[1])))
    return np.copy(img[y_min:y_max, x_min:x_max])


def preprocess_video(video_path: str) -> Optional[np.ndarray]:
    """Return an array of mouth crops (T, 88, 88) float32-normalised-ready uint8,
    or None if no face was found. Crops are 88x88 grayscale uint8."""
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"Cannot open video: {video_path}")

    frames: List[np.ndarray] = []
    landmarks_per_frame: List[Optional[np.ndarray]] = []
    landmarker = _get_face_landmarker()

    import mediapipe as mp

    while True:
        ok, frame = cap.read()
        if not ok:
            break
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        frames.append(rgb)
        mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        result = landmarker.detect(mp_image)
        if result.face_landmarks:
            fl = result.face_landmarks[0]
            # fl is list of NormalizedLandmark; scale to pixels
            h, w = rgb.shape[:2]
            pts = _stable_points_from_landmarks([fl])
            if pts is not None:
                pts = pts.copy()
                pts[:, 0] *= w
                pts[:, 1] *= h
                landmarks_per_frame.append(pts)
            else:
                landmarks_per_frame.append(None)
        else:
            landmarks_per_frame.append(None)
    cap.release()

    if not frames:
        return None

    interpolated = _linear_interpolate(landmarks_per_frame)
    if not interpolated:
        return None

    reference = _get_mean_face()
    window_margin = 12
    crops: List[np.ndarray] = []
    for frame_idx, frame in enumerate(frames):
        wm = min(window_margin // 2, frame_idx, len(interpolated) - 1 - frame_idx)
        smoothed = np.mean(
            [interpolated[x] for x in range(frame_idx - wm, frame_idx + wm + 1)], axis=0
        )
        smoothed = smoothed + (interpolated[frame_idx].mean(axis=0) - smoothed.mean(axis=0))
        transformed_frame, transformed_lm = _affine_transform(frame, smoothed, reference)
        mouth_center = transformed_lm[3]  # mouth
        patch = _cut_patch(transformed_frame, mouth_center, 96 // 2, 96 // 2)
        if patch.shape[0] != 96 or patch.shape[1] != 96:
            # pad
            pad_y = 96 - patch.shape[0]
            pad_x = 96 - patch.shape[1]
            patch = np.pad(patch, ((0, pad_y), (0, pad_x)), mode="edge")
        # centre crop to 88x88
        patch = patch[4:92, 4:92]
        crops.append(patch)

    if not crops:
        return None
    return np.array(crops, dtype=np.uint8)  # (T, 88, 88)


def transcribe_video(video_path: str) -> str:
    """Transcribe a video file (silent speech) to text."""
    crops = preprocess_video(video_path)
    if crops is None or len(crops) == 0:
        return ""
    # Normalise
    x = (crops.astype(np.float32) / 255.0 - 0.421) / 0.165
    # x: (T, 88, 88) -> (1, 1, T, 88, 88)
    x = x[np.newaxis, np.newaxis, ...]

    # Cap at 500 frames
    if x.shape[2] > 500:
        x = x[:, :, :500, :, :]

    session = _get_session()
    log_probs = session.run(["log_probs"], {"video": x})[0]  # (T, 5049)

    tokens = _get_tokens()
    blank = 0
    eos = len(tokens) - 1
    ids: List[int] = []
    prev = None
    for row in log_probs:
        i = int(np.argmax(row))
        if i != prev and i not in (blank, eos):
            ids.append(i)
        prev = i
    text = "".join(tokens[i] for i in ids).replace("▁", " ").strip()
    return text.upper()


def transcribe_bytes(video_bytes: bytes, suffix: str = ".webm") -> str:
    import tempfile

    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as f:
        f.write(video_bytes)
        path = f.name
    try:
        return transcribe_video(path)
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass