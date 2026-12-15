/** Shared face crop helper for the mesh overlay and the login screen. */

import type { NormalizedLandmark } from '@mediapipe/tasks-vision';

// Eye corners in the 478-point mesh (subject-relative, image right first).
const EYE_RIGHT = 33;
const EYE_LEFT = 263;

/**
 * Crop an eye-aligned square from the video around the face landmarks.
 *
 * The face model expects an upright, straightened face, so the crop is
 * rotated until the eyes sit horizontal.
 */
export function alignedCrop(
  video: HTMLVideoElement,
  landmarks: NormalizedLandmark[],
  outSize = 128,
): string | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of landmarks) {
    const x = point.x * vw;
    const y = point.y * vh;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return null;

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const side = Math.max(maxX - minX, maxY - minY) * 1.35;
  if (!Number.isFinite(side) || side <= 0) return null;

  const a = landmarks[EYE_RIGHT];
  const b = landmarks[EYE_LEFT];
  const dx = (b.x - a.x) * vw;
  const dy = (b.y - a.y) * vh;
  const angle = Math.atan2(dy, dx);

  const work = document.createElement('canvas');
  work.width = 256;
  work.height = 256;
  const ctx = work.getContext('2d');
  if (!ctx) return null;
  if (!video.paused && video.readyState >= 2) {
    ctx.save();
    ctx.translate(128, 128);
    ctx.rotate(-angle);
    const scale = 256 / side;
    ctx.scale(scale, scale);
    ctx.drawImage(video, -cx, -cy);
    ctx.restore();
  } else {
    return null;
  }

  const out = document.createElement('canvas');
  out.width = outSize;
  out.height = outSize;
  const outCtx = out.getContext('2d');
  if (!outCtx) return null;
  outCtx.drawImage(work, 0, 0, outSize, outSize);
  return out.toDataURL('image/jpeg', 0.9);
}
