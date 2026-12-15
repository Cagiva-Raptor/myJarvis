"""Face identity with an on-device embedding model.

The browser finds the face, aligns it on the eyes and sends a 128x128 crop.
This module turns that crop into a 256-value vector with the Intel
face-reidentification-retail-0095 model (Apache-2.0, via the
``face_detection_tflite`` model release) and compares it with the vectors the
user enrolled.

Why the split: the browser already runs MediaPipe for the mesh and the eyes,
so it also does the alignment. Python only needs one small model, no OpenCV and
no second face detector. Frames stay on the machine; only the crop goes to the
local server.
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np

logger = logging.getLogger(__name__)

# Fixed version of the model. The hash is checked before the first inference,
# so a swapped or truncated file cannot silently change who Jarvis recognises.
MODEL_FILENAME = "intel0095_float32.tflite"
MODEL_SHA256 = "0dd1addf3b165e61b1f1a1a957eeeaf1b9ce0c33472d48faa52b92a4fc9a83a0"
MODEL_URL = (
    "https://github.com/hugocornellier/face_detection_tflite/releases/download/"
    f"models-v2/{MODEL_FILENAME}"
)
MODEL_SIZE = 4500984
INPUT_SIZE = 128
EMBEDDING_DIM = 256
# Cosine similarity that counts as the same person. The model release reports
# 0.6 as "very likely", so 0.55 leaves a small margin without naming strangers.
MATCH_THRESHOLD = 0.55


def _config_dir() -> Path:
    from myjarvis.core.config import DEFAULT_CONFIG_DIR

    return Path(DEFAULT_CONFIG_DIR)


def model_path() -> Path:
    override = os.environ.get("MYJARVIS_FACE_MODEL", "")
    if override:
        return Path(override).expanduser()
    return _config_dir() / "models" / MODEL_FILENAME


def face_db_path() -> Path:
    override = os.environ.get("MYJARVIS_FACE_DB", "")
    if override:
        return Path(override).expanduser()
    return _config_dir() / "faces.db"


def cosine_similarity(a: np.ndarray, b: np.ndarray) -> float:
    """Cosine similarity between two vectors, safe for zero vectors."""
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_model(path: Optional[Path] = None) -> Path:
    """Return the model path, downloading it when it is missing.

    The download is verified against the fixed SHA-256, so an older or
    different build is refused instead of used.
    """
    target = path or model_path()
    if not target.exists():
        target.parent.mkdir(parents=True, exist_ok=True)
        import httpx

        logger.info("Downloading face embedding model to %s", target)
        with httpx.stream("GET", MODEL_URL, follow_redirects=True, timeout=60.0) as r:
            r.raise_for_status()
            tmp = target.with_suffix(".part")
            with tmp.open("wb") as out:
                for chunk in r.iter_bytes():
                    out.write(chunk)
            tmp.replace(target)
    actual = _sha256(target)
    if actual != MODEL_SHA256:
        raise RuntimeError(
            f"Face model checksum mismatch: {actual} != {MODEL_SHA256}. "
            f"Delete {target} and try again."
        )
    return target


class FaceRecognizer:
    """Lazy wrapper around the TFLite embedding model."""

    _lock = threading.Lock()

    def __init__(self, path: Optional[Path] = None) -> None:
        self._path = path
        self._interpreter: Any = None
        self._verified = False

    def _load(self) -> Any:
        if self._interpreter is not None:
            return self._interpreter
        with self._lock:
            if self._interpreter is not None:
                return self._interpreter
            path = self._path or model_path()
            if not self._verified:
                expected = _sha256(path) if path.exists() else ""
                if expected != MODEL_SHA256:
                    path = ensure_model(path)
                self._verified = True
            try:
                from ai_edge_litert.interpreter import Interpreter
            except ImportError as exc:  # pragma: no cover - optional dependency
                raise RuntimeError(
                    "Face recognition needs the 'ai-edge-litert' package. "
                    "Install it with: uv pip install ai-edge-litert"
                ) from exc
            interpreter = Interpreter(model_path=str(path))
            interpreter.allocate_tensors()
            self._interpreter = interpreter
            return interpreter

    def embed(self, image: bytes | np.ndarray) -> np.ndarray:
        """Return a unit-length 256-value vector for one aligned face crop.

        ``image`` is JPEG/PNG bytes or an RGB uint8 array of 128x128x3.
        """
        array = self._prepare(image)
        interpreter = self._load()
        inp = interpreter.get_input_details()[0]
        out = interpreter.get_output_details()[0]
        # The model expects RGB in 0..1. Passing 0..255 saturates the first
        # layers and pushes every face towards the same vector.
        batch = (array.astype(np.float32) / 255.0)[None, ...]
        interpreter.set_tensor(inp["index"], batch)
        interpreter.invoke()
        vector = np.asarray(interpreter.get_tensor(out["index"])[0], dtype=np.float32)
        norm = float(np.linalg.norm(vector))
        if norm > 0:
            vector = vector / norm
        return vector

    @staticmethod
    def _prepare(image: bytes | np.ndarray) -> np.ndarray:
        if isinstance(image, np.ndarray):
            array = image
            if array.ndim != 3 or array.shape[2] != 3:
                raise ValueError("Expected an RGB image of 128x128x3")
            if array.shape[:2] != (INPUT_SIZE, INPUT_SIZE):
                from PIL import Image

                array = np.asarray(
                    Image.fromarray(array.astype(np.uint8)).resize(
                        (INPUT_SIZE, INPUT_SIZE), Image.BILINEAR
                    )
                )
            return array.astype(np.uint8)
        from PIL import Image

        with Image.open(io.BytesIO(image)) as img:
            rgb = img.convert("RGB")
            if rgb.size != (INPUT_SIZE, INPUT_SIZE):
                rgb = rgb.resize((INPUT_SIZE, INPUT_SIZE), Image.BILINEAR)
            return np.asarray(rgb, dtype=np.uint8)


class FaceStore:
    """SQLite store for enrolled face vectors. Names are not unique keys."""

    def __init__(self, path: Optional[Path] = None) -> None:
        self._path = path or face_db_path()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._init()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self._path), timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def _init(self) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS faces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    vector BLOB NOT NULL,
                    dim INTEGER NOT NULL,
                    created_at REAL NOT NULL
                )
                """
            )

    def add(self, name: str, vector: np.ndarray) -> Dict[str, Any]:
        face_id = uuid.uuid4().hex[:12]
        clean = name.strip()
        if not clean:
            raise ValueError("A name is required")
        payload = np.asarray(vector, dtype=np.float32).tobytes()
        now = time.time()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO faces (id, name, vector, dim, created_at) VALUES (?,?,?,?,?)",
                (face_id, clean, payload, int(vector.shape[0]), now),
            )
        return {"id": face_id, "name": clean, "created_at": now}

    def list(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, name, dim, created_at FROM faces ORDER BY created_at"
            ).fetchall()
        return [dict(row) for row in rows]

    def vectors(self) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT id, name, vector FROM faces").fetchall()
        result = []
        for row in rows:
            vector = np.frombuffer(row["vector"], dtype=np.float32)
            result.append({"id": row["id"], "name": row["name"], "vector": vector})
        return result

    def delete(self, face_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM faces WHERE id = ?", (face_id,))
            return cur.rowcount > 0

    def best_match(
        self, vector: np.ndarray, threshold: float = MATCH_THRESHOLD
    ) -> Dict[str, Any]:
        """Return the best matching enrolled face.

        Besides the single best match, a short list of the closest candidates is
        returned so the UI can show "did you mean ...?" alternatives and the
        user can spot a mis-enrolled face. ``id`` is the enrolled row that won.
        """
        rows = self.vectors()
        if not rows:
            return {
                "known": False,
                "id": "",
                "name": "",
                "score": 0.0,
                "threshold": threshold,
                "candidates": [],
            }
        scored = sorted(
            (
                {
                    "id": row["id"],
                    "name": row["name"],
                    "score": round(cosine_similarity(vector, row["vector"]), 4),
                }
                for row in rows
            ),
            key=lambda item: item["score"],
            reverse=True,
        )
        best = scored[0]
        known = best["score"] >= threshold
        return {
            "known": known,
            "id": best["id"] if known else "",
            "name": best["name"] if known else "",
            "score": best["score"],
            "threshold": threshold,
            "candidates": scored[:3],
        }


_store_lock = threading.Lock()
_store: Optional[FaceStore] = None
_recognizer: Optional[FaceRecognizer] = None


def get_face_store() -> FaceStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = FaceStore()
        return _store


def get_recognizer() -> FaceRecognizer:
    global _recognizer
    with _store_lock:
        if _recognizer is None:
            _recognizer = FaceRecognizer()
        return _recognizer


__all__ = [
    "EMBEDDING_DIM",
    "MATCH_THRESHOLD",
    "MODEL_SHA256",
    "FaceRecognizer",
    "FaceStore",
    "cosine_similarity",
    "ensure_model",
    "face_db_path",
    "get_face_store",
    "get_recognizer",
    "model_path",
]
