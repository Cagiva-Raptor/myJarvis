/** Client for the local face identity routes. */

import { apiFetch } from './api';

export interface FaceCandidate {
  id: string;
  name: string;
  score: number;
}

export interface FaceMatch {
  known: boolean;
  id: string;
  name: string;
  score: number;
  threshold: number;
  candidates?: FaceCandidate[];
}

export interface EnrolledFace {
  id: string;
  name: string;
  dim: number;
  created_at: number;
}

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.detail === 'string') return body.detail;
  } catch {
    // Keep the fallback when the body is not JSON.
  }
  return `${fallback}: ${res.status}`;
}

/** Ask the server who this aligned face crop belongs to. */
export async function identifyFace(image: string, threshold?: number): Promise<FaceMatch> {
  const res = await apiFetch('/v1/vision/faces/identify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, threshold }),
  });
  if (!res.ok) throw new Error(await readError(res, 'Face check failed'));
  return res.json();
}

/** Store this face crop under a name. */
export async function enrollFace(name: string, image: string): Promise<{ ok: boolean; id: string; name: string }> {
  const res = await apiFetch('/v1/vision/faces/enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, image }),
  });
  if (!res.ok) throw new Error(await readError(res, 'Could not save this face'));
  return res.json();
}

export async function listFaces(): Promise<EnrolledFace[]> {
  const res = await apiFetch('/v1/vision/faces');
  if (!res.ok) throw new Error(await readError(res, 'Could not list faces'));
  const data = await res.json();
  return (data?.faces ?? []) as EnrolledFace[];
}

export async function deleteFace(id: string): Promise<void> {
  const res = await apiFetch(`/v1/vision/faces/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await readError(res, 'Could not delete this face'));
}
