import { useSyncExternalStore } from 'react';
import { Hand } from 'lucide-react';
import { useAppStore } from '../lib/store';
import {
  getHandCameraStatus,
  subscribeHandCameraStatus,
} from '../lib/handStatus';

/**
 * Open hand next to the approval bell. It shows the state of hand control and
 * turns hand control on or off with one click.
 *
 * Grey: hands are off. Orange: hands are on, the camera is still starting.
 * Green: hands are on and the camera runs. Red: the camera has a problem.
 */
export function HandCameraIndicator() {
  const handControl = useAppStore((s) => s.settings.handControl ?? false);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const camera = useSyncExternalStore(
    subscribeHandCameraStatus,
    getHandCameraStatus,
    getHandCameraStatus,
  );

  const color = !handControl
    ? 'var(--color-text-secondary)'
    : camera === 'ready'
      ? 'var(--color-success, #22c55e)'
      : camera === 'error'
        ? 'var(--color-error, #ef4444)'
        : 'var(--color-warning, #f59e0b)';

  const title = !handControl
    ? 'Hands are off. Click to turn camera hand control on.'
    : camera === 'ready'
      ? 'Hands are on and the camera is ready. Click to turn them off.'
      : camera === 'error'
        ? 'Hands are on, but the camera has a problem. Open Settings for details.'
        : 'Hands are on. The camera is starting…';

  return (
    <button
      onClick={() => updateSettings({ handControl: !handControl })}
      aria-pressed={handControl}
      aria-label={title}
      title={title}
      className="p-2 rounded-lg transition-colors cursor-pointer"
      style={{
        color,
        background: handControl
          ? `color-mix(in srgb, ${color} 10%, transparent)`
          : 'transparent',
      }}
    >
      <Hand size={17} />
    </button>
  );
}
