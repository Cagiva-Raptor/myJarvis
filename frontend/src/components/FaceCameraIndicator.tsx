import { ScanFace } from 'lucide-react';
import { useAppStore } from '../lib/store';

/**
 * Face icon next to the hand camera. It turns the face mesh and its preview on
 * or off with one click; the same setting as in Settings.
 */
export function FaceCameraIndicator() {
  const faceOverlay = useAppStore((s) => s.settings.faceOverlay ?? false);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const color = faceOverlay ? 'var(--color-success, #22c55e)' : 'var(--color-text-secondary)';
  const title = faceOverlay
    ? 'Face mesh is on. Click to turn it off.'
    : 'Face mesh is off. Click to turn it on.';

  return (
    <button
      onClick={() => updateSettings({ faceOverlay: !faceOverlay })}
      aria-pressed={faceOverlay}
      aria-label={title}
      title={title}
      className="p-2 rounded-lg transition-colors cursor-pointer"
      style={{
        color,
        background: faceOverlay
          ? `color-mix(in srgb, ${color} 10%, transparent)`
          : 'transparent',
      }}
    >
      <ScanFace size={17} />
    </button>
  );
}
