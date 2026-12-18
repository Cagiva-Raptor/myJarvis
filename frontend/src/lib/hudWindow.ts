// Client-side (per-device) memory for the floating HUD window position.
// Stored in localStorage so it never travels to the server.

export const HUD_POS_KEY = 'myjarvis-hud-window-pos';
export const HUD_SIZE_KEY = 'myjarvis-hud-window-size';

// The orb in the undocked HUD has a fixed base size, so its frame size follows
// from the scale and never depends on the window size.
export const HUD_ORB_BASE_SIZE = 64;
export const HUD_FRAME_PADDING = 56;
const HUD_VIEW_SCALE_KEY = 'myjarvis-hud-ring-scales';
const MIN_HUD_SCALE = 0.6;
const MAX_HUD_SCALE = 4;

export interface HudWindowPos {
  x: number;
  y: number;
}

export interface HudWindowSize {
  width: number;
  height: number;
}

const DEFAULT_HUD_SIZE: HudWindowSize = { width: 120, height: 120 };
const MIN_HUD_SIZE = 80;
const MAX_HUD_SIZE = 1600;

function validSize(width: unknown, height: unknown): HudWindowSize | null {
  if (typeof width !== 'number' || typeof height !== 'number') return null;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const w = Math.min(MAX_HUD_SIZE, Math.max(MIN_HUD_SIZE, Math.round(width)));
  const h = Math.min(MAX_HUD_SIZE, Math.max(MIN_HUD_SIZE, Math.round(height)));
  return { width: w, height: h };
}

export function readHudWindowPos(): HudWindowPos | null {
  try {
    const raw = localStorage.getItem(HUD_POS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      return { x: p.x, y: p.y };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function saveHudWindowPos(x: number, y: number): void {
  try {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    localStorage.setItem(HUD_POS_KEY, JSON.stringify({ x: Math.round(x), y: Math.round(y) }));
  } catch {
    /* ignore */
  }
}

export function readHudWindowSize(): HudWindowSize | null {
  try {
    const raw = localStorage.getItem(HUD_SIZE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (!p) return null;
    return validSize(p.width, p.height);
  } catch {
    /* ignore */
  }
  return null;
}

export function saveHudWindowSize(width: number, height: number): void {
  const size = validSize(width, height);
  if (!size) return;
  try {
    localStorage.setItem(HUD_SIZE_KEY, JSON.stringify(size));
  } catch {
    /* ignore */
  }
}

/** Spread into Tauri WebviewWindow options to restore the saved position. */
export function hudWindowPosition(): { x?: number; y?: number } {
  const pos = readHudWindowPos();
  return pos ? { x: pos.x, y: pos.y } : {};
}

/** Frame size that fits the orb at the given scale, with room for the buttons. */
export function hudFrameSizeForScale(scale: number): HudWindowSize {
  const safe = Number.isFinite(scale)
    ? Math.min(MAX_HUD_SCALE, Math.max(MIN_HUD_SCALE, scale))
    : 1;
  const side = Math.max(
    DEFAULT_HUD_SIZE.width,
    Math.round(HUD_ORB_BASE_SIZE * safe) + HUD_FRAME_PADDING,
  );
  return { width: side, height: side };
}

/** Scale saved for the undocked /hud view, if any. */
export function readHudViewScale(): number | null {
  try {
    const raw = localStorage.getItem(HUD_VIEW_SCALE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return null;
    const value = (data as Record<string, unknown>)['/hud'];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Spread into Tauri WebviewWindow options to restore the saved size. */
export function hudWindowSize(): HudWindowSize {
  return readHudWindowSize() ?? DEFAULT_HUD_SIZE;
}

/** Size for the undocked HUD that fits the orb at its saved scale. */
export function hudWindowSizeForHud(): HudWindowSize {
  const scale = readHudViewScale();
  return scale === null ? hudWindowSize() : hudFrameSizeForScale(scale);
}

/** window.open() features with the saved size and position, if any. */
export function hudPopupFeatures(): string {
  const pos = readHudWindowPos();
  const size = hudWindowSizeForHud();
  const base = `popup,width=${size.width},height=${size.height}`;
  return pos ? `${base},left=${Math.round(pos.x)},top=${Math.round(pos.y)}` : base;
}

/** Dock the floating HUD back into the main window.
 *
 * Works in the browser popup, the Tauri HUD window and the native
 * macOS/Windows HUD windows.
 */
export function dockHudWindow(): void {
  const w = window as unknown as {
    __JARVIS_HUD_NATIVE__?: unknown;
    __jarvisHudNativePost?: (message: string) => void;
    __TAURI_INTERNALS__?: unknown;
  };
  if (w.__JARVIS_HUD_NATIVE__) {
    try {
      w.__jarvisHudNativePost?.('close');
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    localStorage.setItem('myjarvis-hud-undocked', '0');
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'myjarvis-hud-undocked', newValue: '0' }),
    );
    const raw = localStorage.getItem('myjarvis-settings');
    if (raw) {
      const s = JSON.parse(raw);
      if (s) {
        s.hudUndocked = false;
        localStorage.setItem('myjarvis-settings', JSON.stringify(s));
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (w.__TAURI_INTERNALS__) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) =>
          getCurrentWindow()
            .close()
            .catch(() => {
              window.close();
            }),
        )
        .catch(() => window.close());
    } else {
      window.close();
    }
  } catch {
    window.close();
  }
}
