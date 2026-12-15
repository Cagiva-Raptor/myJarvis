/**
 * Live camera state of the hand control overlay.
 *
 * The overlay mounts only while hand control is on, but the camera icon in the
 * header must show its state at every moment. A tiny external store keeps the
 * two in sync without touching the saved settings.
 */
export type HandCameraStatus = 'off' | 'starting' | 'ready' | 'error';

let current: HandCameraStatus = 'off';
const listeners = new Set<() => void>();

export function getHandCameraStatus(): HandCameraStatus {
  return current;
}

export function setHandCameraStatus(status: HandCameraStatus): void {
  if (status === current) return;
  current = status;
  listeners.forEach((listener) => listener());
}

export function subscribeHandCameraStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
