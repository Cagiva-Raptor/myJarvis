"""Face identity routes: enroll, identify, list and delete.

The browser sends one aligned 128x128 face crop as a data URL. Everything else
(mesh, eyes, presence) stays in the browser.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import logging
from typing import Any, Dict

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from myjarvis.vision.faces import (
    MATCH_THRESHOLD,
    get_face_store,
    get_recognizer,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/vision", tags=["vision"])

_MAX_IMAGE_BYTES = 2 * 1024 * 1024


class FaceImageRequest(BaseModel):
    image: str = Field(..., description="data URL or base64 of a 128x128 face crop")
    threshold: float | None = None


class FaceEnrollRequest(FaceImageRequest):
    name: str = Field(..., min_length=1, max_length=80)


def _decode_image(value: str) -> bytes:
    raw = value.strip()
    if raw.startswith("data:"):
        _, _, raw = raw.partition(",")
    try:
        data = base64.b64decode(raw, validate=False)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail="Invalid image data") from exc
    if not data:
        raise HTTPException(status_code=400, detail="Empty image")
    if len(data) > _MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Image is too large")
    return data


def _embed(image: bytes):
    return get_recognizer().embed(image)


@router.post("/faces/identify")
async def identify_face(body: FaceImageRequest) -> Dict[str, Any]:
    """Return the best matching enrolled name, or an unknown result."""
    image = _decode_image(body.image)
    threshold = (
        float(body.threshold) if body.threshold is not None else MATCH_THRESHOLD
    )
    threshold = max(0.0, min(1.0, threshold))
    try:
        vector = await asyncio.to_thread(_embed, image)
    except Exception as exc:  # noqa: BLE001 - report the reason to the UI
        logger.exception("Face embedding failed")
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    return await asyncio.to_thread(get_face_store().best_match, vector, threshold)


@router.post("/faces/enroll")
async def enroll_face(body: FaceEnrollRequest) -> Dict[str, Any]:
    """Store one face crop under a name."""
    image = _decode_image(body.image)
    try:
        vector = await asyncio.to_thread(_embed, image)
    except Exception as exc:  # noqa: BLE001
        logger.exception("Face embedding failed")
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    record = await asyncio.to_thread(get_face_store().add, body.name, vector)
    return {"ok": True, **record}


@router.get("/faces")
async def list_faces() -> Dict[str, Any]:
    faces = await asyncio.to_thread(get_face_store().list)
    return {"faces": faces, "count": len(faces)}


@router.delete("/faces/{face_id}")
async def delete_face(face_id: str) -> Dict[str, Any]:
    removed = await asyncio.to_thread(get_face_store().delete, face_id)
    if not removed:
        raise HTTPException(status_code=404, detail="Face not found")
    return {"ok": True}


__all__ = ["router"]
