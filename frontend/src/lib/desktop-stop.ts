import { useEffect } from 'react';
import { apiFetch } from './api';

const DOUBLE_TAP_MS = 1000;

export async function setDesktopStop(active: boolean): Promise<void> {
  await apiFetch('/v1/desktop/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ active }),
  }).catch(() => undefined);
}

/**
 * Esc pressed twice within one second turns the desktop emergency stop on.
 * Esc once is left alone, so normal Esc use in the app keeps working.
 */
export function useDesktopEscStop(): void {
  useEffect(() => {
    let lastEsc = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const now = Date.now();
      if (now - lastEsc <= DOUBLE_TAP_MS) {
        lastEsc = 0;
        void setDesktopStop(true);
      } else {
        lastEsc = now;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
