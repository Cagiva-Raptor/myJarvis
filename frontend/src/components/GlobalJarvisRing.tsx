import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useAppStore } from '../lib/store';
import { getSessionToken } from '../lib/auth';
import {
  fetchNativeHudEvents,
  fetchNativeHudStatus,
  fetchServerMemory,
  openNativeHud,
  openWindowsNativeHud,
  closeNativeHud,
  closeWindowsNativeHud,
  pushNativeHudEvent,
  pushNativeHudPageState,
} from '../lib/api';
import {
  HUD_ORB_BASE_SIZE,
  hudFrameSizeForScale,
  hudPopupFeatures,
  hudWindowPosition,
  hudWindowSizeForHud,
  readHudWindowPos,
  dockHudWindow,
  saveHudWindowPos,
  saveHudWindowSize,
} from '../lib/hudWindow';
import { Info, Minimize2, PictureInPicture2 } from 'lucide-react';
import { JarvisRing } from './JarvisRing';

// The orb keeps its distance from one corner, so it follows the window when the
// browser grows or shrinks. Only the offsets are saved, never a screen position.
const OFFSET_KEY = 'myjarvis-hud-ring-offsets';
const UNDOCK_KEY = 'myjarvis-hud-undocked';
const NATIVE_MODE_KEY = 'myjarvis-hud-native-mode';
const NATIVE_OPENED_KEY = 'myjarvis-hud-native-opened';
const MANUAL_KEY = 'myjarvis-hud-manual-ts';
const AUTO_KEY = 'myjarvis-hud-auto-undocked';
// Time the new native HUD window gets to load its page before the main window
// trusts a "not running" status and shows the orb again.
const NATIVE_OPEN_GRACE_MS = 15000;
const SCALE_KEY = 'myjarvis-hud-ring-scales';
const LEGACY_KEY = 'myjarvis-hud-ring-pos';
const MARGIN = 16;
// The header row with the bell and the camera icon; keep the orb below it.
const TOP_MARGIN = 52;
const MIN_SCALE = 0.6;
const MAX_SCALE = 4;
const SCALE_STEP = 0.1;
// The panels publish themselves with these attributes. The orb uses their
// inner edges as the borders of its stage, so it never sits on top of the left
// menu or the Context Field.
const SIDEBAR_SELECTOR = '[data-hud-inset="sidebar"]';
const CONTEXT_SELECTOR = '[data-hud-inset="context-field"]';

type Anchor = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
interface Offset {
  dx: number;
  dy: number;
}
type OffsetMap = Record<string, Offset>;
interface Pos {
  x: number;
  y: number;
}
interface Viewport {
  w: number;
  h: number;
}
interface Insets {
  left: number;
  right: number;
}
const NO_INSETS: Insets = { left: 0, right: 0 };

const DEFAULT_ANCHOR: Anchor = 'top-right';
const DEFAULT_OFFSET: Offset = { dx: MARGIN, dy: TOP_MARGIN };

const viewKey = (pathname: string) => pathname || '/';

function isOffset(value: unknown): value is Offset {
  const o = value as Offset | null;
  return (
    !!o &&
    typeof o.dx === 'number' &&
    typeof o.dy === 'number' &&
    Number.isFinite(o.dx) &&
    Number.isFinite(o.dy)
  );
}

function isPos(value: unknown): value is Pos {
  const p = value as Pos | null;
  return !!p && typeof p.x === 'number' && typeof p.y === 'number';
}

function readMap(): OffsetMap {
  try {
    const raw = localStorage.getItem(OFFSET_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out: OffsetMap = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (isOffset(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeOffset(pathname: string, off: Offset) {
  try {
    const map = readMap();
    map[viewKey(pathname)] = { dx: Math.round(off.dx), dy: Math.round(off.dy) };
    localStorage.setItem(OFFSET_KEY, JSON.stringify(map));
  } catch {
    /* storage may be blocked; the orb still works */
  }
}

function readScaleMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SCALE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeScale(pathname: string, scale: number) {
  try {
    const map = readScaleMap();
    map[viewKey(pathname)] = scale;
    localStorage.setItem(SCALE_KEY, JSON.stringify(map));
  } catch {
    /* storage may be blocked; the orb still works */
  }
}

// Older versions saved a screen position per view. Read it once so the orb
// does not jump after the update.
function readLegacyPos(pathname: string): Pos | null {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (isPos(data)) return data;
    if (data && typeof data === 'object') {
      const map = data as Record<string, unknown>;
      const hit = map[viewKey(pathname)] ?? map['*'];
      if (isPos(hit)) return hit;
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ── The one place calculation ─────────────────────────────────────────
// Size and spot follow from the offsets, the scale, the anchor and the
// viewport. Nothing else sets the spot, so the orb cannot jump.

function ringSize(
  scale: number,
  emptyChat: boolean,
  viewport: Viewport,
  hudWindow = false,
): number {
  const min = Math.min(viewport.w, viewport.h);
  // The undocked HUD window resizes with the orb, so its base size must not
  // depend on the window size; otherwise resizing would feed back into itself.
  const base = hudWindow
    ? HUD_ORB_BASE_SIZE
    : Math.min(200, Math.max(64, min * 0.16));
  return Math.round(base * scale * (emptyChat ? 1.25 : 1));
}

// The free area between the left menu and the Context Field. The offsets are
// measured from that area, so the orb slides along when a panel opens and back
// when it closes.
function stage(viewport: Viewport, insets: Insets): { left: number; right: number } {
  const left = Math.max(0, insets.left);
  const right = Math.max(left + MARGIN * 2 + 1, viewport.w - Math.max(0, insets.right));
  return { left, right };
}

function place(
  off: Offset,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Pos {
  const { left, right } = stage(viewport, insets);
  const maxDx = Math.max(MARGIN, right - left - size - MARGIN);
  const maxDy = Math.max(MARGIN, viewport.h - size - MARGIN);
  const dx = Math.min(Math.max(MARGIN, off.dx), maxDx);
  const dy = Math.min(Math.max(MARGIN, off.dy), maxDy);
  const rawX = anchor.endsWith('right') ? right - size - dx : left + dx;
  return {
    // Never off-screen, also when the orb is bigger than the free strip.
    x: Math.min(Math.max(left + MARGIN, rawX), Math.max(left + MARGIN, right - size - MARGIN)),
    y: anchor.startsWith('bottom') ? viewport.h - size - dy : dy,
  };
}

function offsetOf(
  p: Pos,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Offset {
  const { left, right } = stage(viewport, insets);
  return {
    dx: anchor.endsWith('right') ? right - size - p.x : p.x - left,
    dy: anchor.startsWith('bottom') ? viewport.h - size - p.y : p.y,
  };
}

function clampPos(p: Pos, size: number, viewport: Viewport, insets: Insets = NO_INSETS): Pos {
  const { left, right } = stage(viewport, insets);
  const maxX = Math.max(left + MARGIN, right - size - MARGIN);
  const maxY = Math.max(MARGIN, viewport.h - size - MARGIN);
  return {
    x: Math.min(Math.max(left + MARGIN, p.x), maxX),
    y: Math.min(Math.max(MARGIN, p.y), maxY),
  };
}

// On a new (empty) chat the orb belongs in the open space above the
// "AWAITING INSTRUCTION" title, not in a corner.
function emptyChatOffset(
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Offset | null {
  const el = document.querySelector('[data-hud-anchor="empty-chat"]');
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const y = rect.top - size - 24;
  if (y < MARGIN) return null;
  return offsetOf(
    { x: rect.left + rect.width / 2 - size / 2, y },
    size,
    anchor,
    viewport,
    insets,
  );
}

/** Saved spot of a view, or the default spot of that view. */
function offsetsForView(
  pathname: string,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  emptyChat: boolean,
  insets: Insets = NO_INSETS,
): { offsets: Offset; isNew: boolean } {
  const saved = readMap()[viewKey(pathname)];
  if (saved) return { offsets: saved, isNew: false };
  const legacy = readLegacyPos(pathname);
  if (legacy) {
    return { offsets: offsetOf(legacy, size, anchor, viewport, insets), isNew: true };
  }
  const spot = emptyChat ? emptyChatOffset(size, anchor, viewport, insets) : null;
  return { offsets: spot ?? DEFAULT_OFFSET, isNew: true };
}

// Measure the free area from the real panels. A panel that is not mounted or
// has no width does not narrow the stage.
function readInsets(): Insets {
  if (typeof document === 'undefined') return NO_INSETS;
  let left = 0;
  let right = 0;
  const sidebar = document.querySelector<HTMLElement>(SIDEBAR_SELECTOR);
  if (sidebar) {
    const rect = sidebar.getBoundingClientRect();
    if (rect.width > 0 && rect.left <= 1) left = Math.max(0, Math.round(rect.right));
  }
  const panel = document.querySelector<HTMLElement>(CONTEXT_SELECTOR);
  if (panel) {
    const rect = panel.getBoundingClientRect();
    if (rect.width > 0 && rect.right >= window.innerWidth - 1) {
      right = Math.max(0, Math.round(window.innerWidth - rect.left));
    }
  }
  return { left, right };
}

function useInsets(): [Insets, (next: Insets) => void] {
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const contextExpanded = useAppStore((s) => s.contextFieldExpanded);
  const contextWidth = useAppStore((s) => s.contextFieldWidth);
  const [insets, setInsetsState] = useState<Insets>(NO_INSETS);
  const setInsets = (next: Insets) => setInsetsState(next);

  useEffect(() => {
    let cancelled = false;
    const update = () => {
      if (!cancelled) setInsetsState(readInsets());
    };
    update();
    // The menu slides in 200 ms, and the panel can start after this effect.
    const fast = window.setTimeout(update, 60);
    const slow = window.setTimeout(update, 260);
    const resizeObserver = new ResizeObserver(update);
    const attachResizeObservers = () => {
      const nodes = [
        document.querySelector<HTMLElement>(SIDEBAR_SELECTOR),
        document.querySelector<HTMLElement>(CONTEXT_SELECTOR),
      ].filter((node): node is HTMLElement => node !== null);
      nodes.forEach((node) => resizeObserver.observe(node));
    };
    attachResizeObservers();
    // The Context Field open/collapsed state is local to that component, so
    // its DOM node can change without the store values below changing. Watch
    // the whole document for those swaps and re-measure, otherwise the orb
    // stays clamped to the old (wider) panel edge.
    const mutationObserver = new MutationObserver(() => {
      update();
      attachResizeObservers();
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'data-hud-inset'],
    });
    const interval = window.setInterval(update, 400);
    window.addEventListener('resize', update);
    return () => {
      cancelled = true;
      window.clearTimeout(fast);
      window.clearTimeout(slow);
      window.clearInterval(interval);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [sidebarOpen, contextExpanded, contextWidth]);

  return [insets, setInsets];
}

export function GlobalJarvisRing() {
  const location = useLocation();
  const isHudWindow = typeof window !== 'undefined' && window.location.pathname === '/hud';
  const [undockedElsewhere, setUndockedElsewhere] = useState(() => {
    if (isHudWindow) return false;
    try {
      // Read the undock state synchronously so the first render already hides
      // the orb (no flash of the HUD before the effect runs).
      if (localStorage.getItem(UNDOCK_KEY) === '1') return true;
      return useAppStore.getState().settings.hudUndocked === true;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    if (isHudWindow) {
      setUndockedElsewhere(false);
      return;
    }
    // Restore undocked state on startup. The HUD writes UNDOCK_KEY='1' while
    // it is open and '0' when it closes. On a main-window refresh the open
    // HUD must stay hidden here even if its setting was not saved yet.
    try {
      const s = useAppStore.getState().settings.hudUndocked === true;
      const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
      const flag = localStorage.getItem(UNDOCK_KEY) === '1';
      if (flag && !s) {
        useAppStore.getState().updateSettings?.({ hudUndocked: true });
      } else if (!s && !flag) {
        localStorage.setItem(UNDOCK_KEY, '0');
      }
      if (s && !isTauri) {
        // In the browser the HUD is a separate popup window. A refresh of the
        // main window must keep the orb hidden while that popup is still open
        // (the popup writes UNDOCK_KEY='1' on mount and '0' on close). Only
        // reset to docked when the popup is gone.
        if (!flag) {
          useAppStore.getState().updateSettings?.({ hudUndocked: false });
          localStorage.setItem(UNDOCK_KEY, '0');
        }
      } else if (s && isTauri) {
        localStorage.setItem(UNDOCK_KEY, '1');
        // open the HUD window if it is not already open
        void import('@tauri-apps/api/webviewWindow').then(async ({ WebviewWindow }) => {
          const existing = await WebviewWindow.getByLabel?.('jarvis-hud');
          if (!existing) {
            new WebviewWindow('jarvis-hud', {
              url: '/hud',
              title: 'Jarvis HUD',
              ...hudWindowSizeForHud(),
              transparent: true,
              alwaysOnTop: true,
              decorations: false,
              skipTaskbar: true,
              resizable: true,
              ...hudWindowPosition(),
            });
          }
        }).catch(() => {});
      }
    } catch {
      /* ignore */
    }
    const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    const read = async () => {
      try {
        if (isTauri) {
          const { getAllWebviewWindows } = await import('@tauri-apps/api/webviewWindow');
          const wins = await getAllWebviewWindows();
          const found = wins.some((w) => {
            try { return w.label === 'jarvis-hud'; } catch { return false; }
          });
          setUndockedElsewhere(found);
        } else {
          if (localStorage.getItem(NATIVE_MODE_KEY) === '1') {
            try {
              const status = await fetchNativeHudStatus();
              // The user may have docked the HUD while this request was in
              // flight. Only trust the answer if native mode is still on.
              if (localStorage.getItem(NATIVE_MODE_KEY) !== '1') return;
              if (status.running) {
                setUndockedElsewhere(true);
                if (useAppStore.getState().settings.hudUndocked !== true) {
                  useAppStore.getState().updateSettings?.({ hudUndocked: true });
                }
                return;
              }
              let openedAt = 0;
              try {
                openedAt = Number(localStorage.getItem(NATIVE_OPENED_KEY) || '0');
              } catch {
                /* ignore */
              }
              if (openedAt > 0 && Date.now() - openedAt < NATIVE_OPEN_GRACE_MS) {
                // The HUD window may still be loading its page.
                setUndockedElsewhere(true);
                return;
              }
            } catch {
              if (localStorage.getItem(NATIVE_MODE_KEY) !== '1') return;
              // Keep the orb hidden while the local backend is briefly unreachable.
              setUndockedElsewhere(true);
              return;
            }
            localStorage.removeItem(NATIVE_MODE_KEY);
            localStorage.removeItem(NATIVE_OPENED_KEY);
            localStorage.setItem(UNDOCK_KEY, '0');
            setUndockedElsewhere(false);
            if (useAppStore.getState().settings.hudUndocked === true) {
              useAppStore.getState().updateSettings?.({ hudUndocked: false });
            }
            return;
          }
          const flag = localStorage.getItem(UNDOCK_KEY) === '1';
          // A native HUD (the installed app) can be running even when this
          // browser did not open it. Then only that one HUD may show.
          try {
            const native = await fetchNativeHudStatus();
            if (native.available && native.running) {
              setUndockedElsewhere(true);
              return;
            }
          } catch {
            /* no native helper on this machine */
          }
          setUndockedElsewhere(flag);
          // Keep the settings toggle in sync with the open HUD. A HUD reload
          // briefly clears the flag and then sets it again; restoring the
          // setting when the flag is '1' keeps a main refresh from showing
          // the orb next to the open HUD.
          const settingsUndocked = useAppStore.getState().settings.hudUndocked === true;
          if (!flag && settingsUndocked) {
            useAppStore.getState().updateSettings?.({ hudUndocked: false });
          } else if (flag && !settingsUndocked) {
            useAppStore.getState().updateSettings?.({ hudUndocked: true });
          }
        }
      } catch {
        setUndockedElsewhere(false);
      }
    };
    void read();
    const onStorage = (e: StorageEvent) => {
      if (!isTauri && (e.key === UNDOCK_KEY || e.key === null)) void read();
    };
    window.addEventListener('storage', onStorage);
    const interval = window.setInterval(() => void read(), 1000);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.clearInterval(interval);
    };
  }, [isHudWindow]);

  // Forward orb clicks from the native macOS HUD helper to this window.
  useEffect(() => {
    if (isHudWindow) return;
    const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (isTauri) return;
    let alive = true;
    let timer = 0;
    let since: number | null = null;
    const tick = async () => {
      if (!alive) return;
      try {
        if (localStorage.getItem(NATIVE_MODE_KEY) === '1') {
          if (since === null) {
            const status = await fetchNativeHudStatus();
            if (alive) since = status.seq ?? 0;
          } else {
            const result = await fetchNativeHudEvents(since);
            if (!alive) return;
            if (result.seq < since) since = 0;
            for (const event of result.events) {
              if (event.type === 'activate') {
                window.dispatchEvent(new CustomEvent('myjarvis-mic-toggle'));
              }
            }
            since = result.seq;
          }
        } else {
          since = null;
        }
      } catch {
        /* retry on the next tick */
      }
      if (alive) timer = window.setTimeout(() => void tick(), 250);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [isHudWindow]);

  // Listen for HUD open/close events from the HUD window (Tauri only).
  useEffect(() => {
    if (isHudWindow) return;
    const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!isTauri) return;
    let unlistenOpen: (() => void) | undefined;
    let unlistenClose: (() => void) | undefined;
    let unlistenMoved: (() => void) | undefined;
    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        unlistenOpen = await listen('hud-opened', () => setUndockedElsewhere(true));
        unlistenClose = await listen('hud-closed', () => {
          setUndockedElsewhere(false);
          if (useAppStore.getState().settings.hudUndocked === true) {
            useAppStore.getState().updateSettings?.({ hudUndocked: false });
          }
        });
        unlistenMoved = await listen('hud-moved', (event) => {
          const p = event.payload as {
            x?: unknown;
            y?: unknown;
            width?: unknown;
            height?: unknown;
          } | null;
          if (p && typeof p.x === 'number' && typeof p.y === 'number') {
            saveHudWindowPos(p.x, p.y);
          }
          if (p && typeof p.width === 'number' && typeof p.height === 'number') {
            saveHudWindowSize(p.width, p.height);
          }
        });
      } catch {
        /* ignore */
      }
    })();
    return () => {
      unlistenOpen?.();
      unlistenClose?.();
      unlistenMoved?.();
    };
  }, [isHudWindow]);

  const undock = async (manual = true) => {
    setUndockedElsewhere(true);
    try {
      useAppStore.getState().updateSettings?.({ hudUndocked: true });
      localStorage.setItem(UNDOCK_KEY, '1');
      if (manual) localStorage.setItem(MANUAL_KEY, String(Date.now()));
      window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '1' }));
    } catch {
      /* ignore */
    }
    const hudUrl = `${window.location.origin}/hud`;
    if (typeof window !== 'undefined' && (window as any).__TAURI_INTERNALS__) {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        new WebviewWindow('jarvis-hud', {
          url: '/hud',
          title: 'Jarvis HUD',
          ...hudWindowSizeForHud(),
          transparent: true,
          alwaysOnTop: true,
          decorations: false,
          skipTaskbar: true,
          resizable: true,
          ...hudWindowPosition(),
        });
      } catch (e) {
        console.error('undock failed', e);
        window.open(hudUrl, 'jarvis-hud', hudPopupFeatures());
      }
    } else {
      const native = useAppStore.getState().settings.hudNativeApp !== false;
      const isMac = /Mac/i.test(navigator.platform || navigator.userAgent || '');
      const isWindows = /Win/i.test(navigator.platform || navigator.userAgent || '');
      if (native && isMac) {
        try {
          const pos = readHudWindowPos();
          const size = hudWindowSizeForHud();
          const result = await openNativeHud({
            x: pos?.x ?? null,
            y: pos?.y ?? null,
            width: size.width,
            height: size.height,
            settings: { ...useAppStore.getState().settings, hudUndocked: true },
            sessionToken: getSessionToken(),
          });
          if (result.opened) {
            localStorage.setItem(NATIVE_MODE_KEY, '1');
            localStorage.setItem(NATIVE_OPENED_KEY, String(Date.now()));
            localStorage.setItem(UNDOCK_KEY, '1');
            window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '1' }));
            return;
          }
        } catch (e) {
          console.error('native HUD failed', e);
        }
      } else if (native && isWindows) {
        const pos = readHudWindowPos();
        const size = hudWindowSizeForHud();
        const settings = useAppStore.getState().settings;
        const apiBase = (settings.apiUrl || window.location.origin).replace(/\/+$/, '');
        const opened = await openWindowsNativeHud({
          url: `${hudUrl}?native=1`,
          apiBase,
          x: pos?.x ?? null,
          y: pos?.y ?? null,
          width: size.width,
          height: size.height,
          settings: { ...settings, hudUndocked: true },
          sessionToken: getSessionToken(),
        });
        if (opened) {
          localStorage.setItem(NATIVE_MODE_KEY, '1');
          localStorage.setItem(NATIVE_OPENED_KEY, String(Date.now()));
          localStorage.setItem(UNDOCK_KEY, '1');
          window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '1' }));
          return;
        }
      }
      const popup = window.open(hudUrl, 'jarvis-hud', hudPopupFeatures());
      if (!popup) {
        // The popup was blocked. Never leave the page in a state with no orb
        // and no HUD window; go back to docked.
        try {
          useAppStore.getState().updateSettings?.({ hudUndocked: false });
          localStorage.setItem(UNDOCK_KEY, '0');
          localStorage.removeItem(NATIVE_MODE_KEY);
          localStorage.removeItem(NATIVE_OPENED_KEY);
        } catch {
          /* ignore */
        }
        setUndockedElsewhere(false);
        window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '0' }));
      }
    }
  };

  const dockFromMain = async (manual = true) => {
    setUndockedElsewhere(false);
    try {
      useAppStore.getState().updateSettings?.({ hudUndocked: false });
      localStorage.setItem(UNDOCK_KEY, '0');
      localStorage.removeItem(AUTO_KEY);
      localStorage.removeItem(NATIVE_OPENED_KEY);
      if (manual) localStorage.setItem(MANUAL_KEY, String(Date.now()));
      window.dispatchEvent(
        new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '0' }),
      );
    } catch {
      /* ignore */
    }
    const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    try {
      localStorage.removeItem(NATIVE_MODE_KEY);
    } catch {
      /* ignore */
    }
    try {
      if (isTauri) {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
        const w = await WebviewWindow.getByLabel?.('jarvis-hud');
        if (w) await w.close();
      } else {
        await closeNativeHud();
        await closeWindowsNativeHud();
        const popup = window.open('', 'jarvis-hud');
        popup?.close();
      }
    } catch {
      /* ignore */
    }
  };

  // Auto-undock the HUD when the main window is minimized, and dock it back
  // when the window returns to the foreground. Only runs when the setting is on.
  useEffect(() => {
    if (isHudWindow) return;
    const apply = (minimized: boolean) => {
      const enabled =
        useAppStore.getState().settings.hudAutoUndockOnMinimize === true;
      if (!enabled) return;
      // A manual dock/undock from the user must not be undone by visibility
      // changes that the HUD window itself causes.
      try {
        const manualAt = Number(localStorage.getItem(MANUAL_KEY) || '0');
        if (Date.now() - manualAt < 4000) return;
      } catch {
        /* ignore */
      }
      if (minimized) {
        const undocked = useAppStore.getState().settings.hudUndocked === true;
        const alreadyAuto = localStorage.getItem(AUTO_KEY) === '1';
        const nativeOpen = localStorage.getItem(NATIVE_MODE_KEY) === '1';
        if (!undocked && !alreadyAuto && !nativeOpen) {
          try {
            localStorage.setItem(AUTO_KEY, '1');
          } catch {
            /* ignore */
          }
          window.setTimeout(() => {
            if (document.hidden) {
              void undock(false);
            } else {
              try {
                localStorage.removeItem(AUTO_KEY);
              } catch {
                /* ignore */
              }
            }
          }, 600);
        }
      } else {
        const alreadyAuto = localStorage.getItem(AUTO_KEY) === '1';
        if (alreadyAuto) {
          try {
            localStorage.removeItem(AUTO_KEY);
            localStorage.setItem(MANUAL_KEY, String(Date.now()));
          } catch {
            /* ignore */
          }
          void dockFromMain(false);
        }
      }
    };
    const handler = () => apply(document.hidden);
    document.addEventListener('visibilitychange', handler);

    // In the Tauri desktop app, minimizing does not always fire
    // visibilitychange, so poll the window's minimized state as well.
    let alive = true;
    let timer: number | undefined;
    const isTauri = !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (isTauri) {
      void (async () => {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const win = getCurrentWindow();
          const tick = async () => {
            if (!alive) return;
            try {
              const minimized = await win.isMinimized();
              apply(minimized || document.hidden);
            } catch {
              /* ignore */
            }
            if (alive) timer = window.setTimeout(() => void tick(), 400);
          };
          void tick();
        } catch {
          /* ignore */
        }
      })();
    }
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', handler);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isHudWindow]);

  const navigate = useNavigate();
  const streamState = useAppStore((s) => s.streamState);
  const messages = useAppStore((s) => s.messages);
  const initialScale =
    readScaleMap()[viewKey(location.pathname)] ??
    (useAppStore.getState().settings.hudRingScale ?? 1);
  const [scale, setScale] = useState<number>(initialScale);
  const anchor: Anchor =
    (useAppStore((s) => s.settings.hudRingAnchor) ?? DEFAULT_ANCHOR) as Anchor;
  const speechEnabled = useAppStore((s) => s.settings.speechEnabled ?? false);

  const [speechState, setSpeechState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const speechStateRef = useRef(speechState);
  speechStateRef.current = speechState;

  const [hint, setHint] = useState('');
  const [viewport, setViewport] = useState<Viewport>(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));
  // Room taken by the left menu and the Context Field. The orb stays inside
  // the strip that is left, and moves with it when either panel opens.
  const [insets, setInsets] = useInsets();

  const isEmptyChat =
    (location.pathname === '/' || location.pathname === '') &&
    messages.length === 0 &&
    !streamState.isStreaming;

  const [offsets, setOffsets] = useState<Offset>(() => {
    const vp = { w: window.innerWidth, h: window.innerHeight };
    const size = ringSize(scale, isEmptyChat, vp, isHudWindow);
    return offsetsForView(location.pathname, size, anchor, vp, isEmptyChat).offsets;
  });
  // A temporary spot while Jarvis answers. It never overwrites the saved spot.
  const [parked, setParked] = useState<Offset | null>(null);
  const [dragging, setDragging] = useState(false);
  const [gliding, setGliding] = useState(false);
  // De grootte-knoppen (−/+) worden alleen getoond als Option/Alt ingedrukt is.
  const [altHeld, setAltHeld] = useState(false);
  const [hovering, setHovering] = useState(false);

  // Derived spot: the only place the position is computed.
  const size = ringSize(scale, isEmptyChat, viewport, isHudWindow);
  const pos = place(parked ?? offsets, size, anchor, viewport, insets);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const posRef = useRef(pos);
  posRef.current = pos;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const insetsRef = useRef(insets);
  insetsRef.current = insets;
  const emptyRef = useRef(isEmptyChat);
  emptyRef.current = isEmptyChat;

  const dragOffset = useRef<Pos>({ x: 0, y: 0 });
  const movedRef = useRef(false);
  const downRef = useRef<Pos>({ x: 0, y: 0 });
  const hintTimer = useRef(0);
  const glideTimer = useRef(0);

  const glide = () => {
    setGliding(true);
    window.clearTimeout(glideTimer.current);
    glideTimer.current = window.setTimeout(() => setGliding(false), 700);
  };

  const showHint = (text: string) => {
    setHint(text);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(''), 4000);
  };

  useEffect(() => {
    const onState = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'idle' || detail === 'recording' || detail === 'transcribing') {
        setSpeechState(detail);
        // Forward the speech state to the native HUD, so its orb lights up
        // like the orb in the website while voice is active.
        if (!isHudWindow) {
          try {
            if (localStorage.getItem(NATIVE_MODE_KEY) === '1') {
              void pushNativeHudEvent(`speech:${detail}`);
            }
          } catch {
            /* storage may be blocked */
          }
        }
      }
    };
    window.addEventListener('myjarvis-speech-state', onState);
    return () => window.removeEventListener('myjarvis-speech-state', onState);
  }, [isHudWindow]);

  // Native HUD window: keep the backend informed while this window is open.
  // This is the proof that the HUD window is really visible. Stale helper
  // heartbeats alone must not keep the main orb hidden.
  useEffect(() => {
    if (!isHudWindow) return;
    const nativeHud = !!(window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__;
    if (!nativeHud) return;
    const pageId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    let alive = true;
    let timer = 0;
    const beat = async () => {
      if (!alive) return;
      try {
        const result = await pushNativeHudPageState(pageId);
        if (result.closed && alive) {
          // The main window docked the HUD. Close this window too.
          try {
            (
              window as { __jarvisHudNativePost?: (value: string) => void }
            ).__jarvisHudNativePost?.('close');
          } catch {
            /* ignore */
          }
          try {
            window.close();
          } catch {
            /* ignore */
          }
          return;
        }
      } catch {
        /* retry on the next tick */
      }
      if (alive) timer = window.setTimeout(() => void beat(), 2000);
    };
    void beat();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [isHudWindow]);

  // Native HUD window: follow the speech state that the main window forwards.
  useEffect(() => {
    if (!isHudWindow) return;
    const nativeHud = !!(window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__;
    if (!nativeHud) return;
    let alive = true;
    let timer = 0;
    let since: number | null = null;
    const tick = async () => {
      if (!alive) return;
      try {
        if (since === null) {
          const status = await fetchNativeHudStatus();
          if (alive) since = status.seq ?? 0;
        } else {
          const result = await fetchNativeHudEvents(since);
          if (!alive) return;
          if (result.seq < since) since = 0;
          for (const event of result.events) {
            if (event.type === 'speech:recording') setSpeechState('recording');
            else if (event.type === 'speech:transcribing') setSpeechState('transcribing');
            else if (event.type === 'speech:idle') setSpeechState('idle');
          }
          since = result.seq;
        }
      } catch {
        /* retry on the next tick */
      }
      if (alive) timer = window.setTimeout(() => void tick(), 200);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [isHudWindow]);

  useEffect(
    () => () => {
      window.clearTimeout(hintTimer.current);
      window.clearTimeout(glideTimer.current);
    },
    [],
  );

  // One effect for the spot of a view: load it, save it when it is new, glide
  // to it. It runs on a route change only. A first message changes the size,
  // not the spot, so the orb does not jump.
  useEffect(() => {
    const t = window.setTimeout(() => {
      const vp = viewportRef.current;
      const nextScale =
        readScaleMap()[viewKey(location.pathname)] ??
        (useAppStore.getState().settings.hudRingScale ?? 1);
      setScale(nextScale);
      scaleRef.current = nextScale;
      const s = ringSize(nextScale, emptyRef.current, vp, isHudWindow);
      const { offsets: next, isNew } = offsetsForView(
        location.pathname,
        s,
        anchorRef.current,
        vp,
        emptyRef.current,
        insetsRef.current,
      );
      if (isNew) writeOffset(location.pathname, next);
      setOffsets(next);
      glide();
    }, 140);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  // Moving the anchor keeps the orb where it is on screen, then stores the
  // offsets from the new corner.
  const prevAnchor = useRef(anchor);
  useEffect(() => {
    if (prevAnchor.current === anchor) return;
    const old = prevAnchor.current;
    prevAnchor.current = anchor;
    const vp = viewportRef.current;
    const s = sizeRef.current;
    const abs = place(offsetsRef.current, s, old, vp, insetsRef.current);
    const next = offsetOf(abs, s, anchor, vp, insetsRef.current);
    setOffsets(next);
    writeOffset(location.pathname, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor]);

  // Only the viewport changes here; size and spot follow from it.
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The undocked HUD lives in its own window. Resize that window with the orb
  // so the orb and its button always stay inside the frame.
  useEffect(() => {
    if (!isHudWindow) return;
    const frame = hudFrameSizeForScale(scale);
    const targetW = frame.width;
    const targetH = frame.height;
    const w = window as unknown as {
      __JARVIS_HUD_NATIVE__?: unknown;
      __jarvisHudNativePost?: (message: string) => void;
      __TAURI_INTERNALS__?: unknown;
    };
    if (w.__JARVIS_HUD_NATIVE__) {
      w.__jarvisHudNativePost?.(`resize:${targetW}x${targetH}`);
      return;
    }
    if (w.__TAURI_INTERNALS__) {
      let cancelled = false;
      void (async () => {
        try {
          const [{ getCurrentWindow }, { PhysicalPosition, PhysicalSize }] = await Promise.all([
            import('@tauri-apps/api/window'),
            import('@tauri-apps/api/dpi'),
          ]);
          if (cancelled) return;
          const win = getCurrentWindow();
          const factor = await win.scaleFactor();
          const pos = await win.outerPosition();
          const current = await win.innerSize();
          const nextW = Math.round(targetW * factor);
          const nextH = Math.round(targetH * factor);
          if (
            Math.abs(current.width - nextW) <= 1 &&
            Math.abs(current.height - nextH) <= 1
          ) {
            return;
          }
          const nextX = Math.round(pos.x + (current.width - nextW) / 2);
          const nextY = Math.round(pos.y + (current.height - nextH) / 2);
          await win.setSize(new PhysicalSize(nextW, nextH));
          await win.setPosition(new PhysicalPosition(nextX, nextY));
        } catch {
          /* ignore */
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    // Browser popup: resize around the current window centre.
    try {
      if (window.outerWidth !== targetW || window.outerHeight !== targetH) {
        const cx = window.screenX + window.outerWidth / 2;
        const cy = window.screenY + window.outerHeight / 2;
        window.resizeTo(targetW, targetH);
        window.moveTo(Math.round(cx - targetW / 2), Math.round(cy - targetH / 2));
      }
    } catch {
      /* ignore */
    }
  }, [isHudWindow, scale]);

  // Alt+- and Alt++ change the scale. The value is saved per view, like the offset.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      let dir = 0;
      // macOS levert met Option vaak een speciaal teken (–, ±, ≠) in e.key,
      // dus we kijken eerst naar de fysieke toets (e.code) en vallen daarna
      // terug op e.key.
      if (e.code === 'Minus' || e.key === '-' || e.key === '_' || e.key === '–' || e.key === '—') dir = -1;
      else if (e.code === 'Equal' || e.key === '+' || e.key === '=' || e.key === '±' || e.key === '≠') dir = 1;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      changeScale(dir);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [location.pathname]);

  // Houd bij of Option/Alt ingedrukt is, zodat de grootte-knoppen alleen dan
  // zichtbaar zijn.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.altKey) setAltHeld(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || !e.altKey) setAltHeld(false);
    };
    const reset = () => setAltHeld(false);
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, []);

  // While Jarvis answers, the orb steps aside if it sits in the middle.
  useEffect(() => {
    if (!streamState.isStreaming || dragging) return;
    const p = posRef.current;
    const s = sizeRef.current;
    const inCenter =
      Math.abs(p.x + s / 2 - window.innerWidth / 2) < window.innerWidth * 0.3 &&
      Math.abs(p.y + s / 2 - window.innerHeight / 2) < window.innerHeight * 0.3;
    if (inCenter) setParked(DEFAULT_OFFSET);
  }, [streamState.isStreaming, dragging]);

  useEffect(() => {
    if (!streamState.isStreaming) setParked(null);
  }, [streamState.isStreaming]);

  const changeScale = (dir: number) => {
    const next =
      Math.round(
        Math.min(MAX_SCALE, Math.max(MIN_SCALE, scaleRef.current + dir * SCALE_STEP)) * 100,
      ) / 100;
    setScale(next);
    scaleRef.current = next;
    writeScale(location.pathname, next);
  };

  const activate = () => {
    const isHud = window.location.pathname === '/hud';
    const nativeHud = !!(window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__;
    if (isHud && nativeHud) {
      try {
        (window as { __jarvisHudNativePost?: (message: string) => void }).__jarvisHudNativePost?.('activate');
      } catch {
        /* ignore */
      }
      return;
    }
    if (!speechEnabled) {
      showHint('Voice is off. Turn it on in Settings.');
      return;
    }
    if (isHud && window.opener) {
      try {
        window.opener.dispatchEvent(new CustomEvent('myjarvis-mic-toggle'));
      } catch {
        /* ignore */
      }
      return;
    }
    if (isHud && (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
      void import('@tauri-apps/api/event').then(({ emitTo }) => {
        void emitTo('main', 'jarvis-hud-activate', {}).catch(() => {});
      }).catch(() => {});
      return;
    }
    window.dispatchEvent(new CustomEvent('myjarvis-mic-toggle'));
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => {
      if (speechStateRef.current === 'idle') {
        showHint('Voice did not start. Check Settings → Speech.');
      }
    }, 6000);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    movedRef.current = false;
    downRef.current = { x: e.clientX, y: e.clientY };
    setDragging(true);
    setParked(null);
    const freshInsets = readInsets();
    insetsRef.current = freshInsets;
    setInsets(freshInsets);
    dragOffset.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragging) return;
    if (Math.hypot(e.clientX - downRef.current.x, e.clientY - downRef.current.y) > 5) {
      movedRef.current = true;
    }
    const vp = viewportRef.current;
    const s = sizeRef.current;
    // Re-read the panels while dragging: the Context Field may have opened or
    // closed since the last render, and a stale inset would clamp the orb to
    // the old (wider) edge.
    const freshInsets = readInsets();
    insetsRef.current = freshInsets;
    setInsets(freshInsets);
    const next = clampPos(
      { x: e.clientX - dragOffset.current.x, y: e.clientY - dragOffset.current.y },
      s,
      vp,
      freshInsets,
    );
    setOffsets(offsetOf(next, s, anchorRef.current, vp, insetsRef.current));
  };

  const onPointerUp = () => {
    if (!dragging) return;
    setDragging(false);
    writeOffset(location.pathname, offsetsRef.current);
  };

  const ringState =
    streamState.isStreaming ? 'processing' : speechState === 'recording' ? 'listening' : 'idle';

  // Put the dock/undock button just outside the upper-right rim of the circle.
  // It stays inside the 28 px frame padding of the undocked HUD, and it does
  // not overlap the orb.
  const dockButtonSize = 20;
  const circleRadius = (size / 2) * 0.96;
  const dockButtonDistance = circleRadius + dockButtonSize / 2 + 2;
  const dockButtonDiag = dockButtonDistance * Math.SQRT1_2;
  const dockButtonLeft = size / 2 + dockButtonDiag - dockButtonSize / 2;
  const infoButtonLeft = size / 2 - dockButtonDiag - dockButtonSize / 2;
  const dockButtonTop = size / 2 - dockButtonDiag - dockButtonSize / 2 - 5;

  const openServerInfo = () => {
    const target = '/server-info';
    if (!isHudWindow) {
      navigate(target);
      return;
    }
    const nativeHud = !!(window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__;
    if (nativeHud) {
      window.open(`${window.location.origin}${target}`, '_blank');
      return;
    }
    if ((window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
      void import('@tauri-apps/api/event').then(({ emitTo }) => {
        void emitTo('main', 'navigate', target).catch(() => {});
      }).catch(() => {});
      return;
    }
    try {
      window.opener?.dispatchEvent(new CustomEvent('myjarvis-navigate', { detail: target }));
      window.opener?.focus?.();
    } catch {
      /* ignore */
    }
  };

  const [serverMemory, setServerMemory] = useState<{
    pct: number;
    cpuPct: number | null;
    usedBytes: number | null;
    totalBytes: number | null;
  } | null>(null);

  useEffect(() => {
    // Do not poll from a hidden main window while the HUD is open; the HUD
    // window polls itself.
    if (!isHudWindow && undockedElsewhere) return;
    let alive = true;
    const load = async () => {
      try {
        const info = await fetchServerMemory();
        if (!alive) return;
        if (info.available && typeof info.mem_pct === 'number' && Number.isFinite(info.mem_pct)) {
          setServerMemory({
            pct: info.mem_pct,
            cpuPct: typeof info.cpu_pct === 'number' && Number.isFinite(info.cpu_pct) ? info.cpu_pct : null,
            usedBytes: typeof info.used_bytes === 'number' ? info.used_bytes : null,
            totalBytes: typeof info.total_bytes === 'number' ? info.total_bytes : null,
          });
        } else {
          setServerMemory(null);
        }
      } catch {
        if (alive) setServerMemory(null);
      }
    };
    void load();
    const interval = window.setInterval(() => void load(), 5000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isHudWindow, undockedElsewhere]);

  if (!isHudWindow && undockedElsewhere) return null;

  return (
    <div
      data-hud-ring
      role="button"
      tabIndex={0}
      aria-label="Start or stop voice input"
      className="fixed z-[60] select-none group"
      style={{
        left: pos.x,
        top: pos.y,
        width: size,
        height: size,
        transition: dragging
          ? 'none'
          : gliding
            ? 'left 0.7s cubic-bezier(0.22, 1, 0.36, 1), top 0.7s cubic-bezier(0.22, 1, 0.36, 1), width 0.25s ease-out, height 0.25s ease-out'
            : 'left 0.3s ease-out, top 0.3s ease-out, width 0.25s ease-out, height 0.25s ease-out',
        cursor: dragging ? 'grabbing' : 'pointer',
        filter: 'drop-shadow(0 0 20px var(--color-accent-glow))',
        outline: 'none',
      }}
      onClick={() => {
        // A drag must not start or stop the voice.
        if (movedRef.current) return;
        activate();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerEnter={() => setHovering(true)}
      onPointerLeave={() => setHovering(false)}
    >
      <div
        style={{
          transform: gliding ? 'scale(1.06)' : 'scale(1)',
          transition: 'transform 0.7s cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <JarvisRing
          size={size}
          transparent
          state={ringState}
          showStatus={false}
          recording={speechState === 'recording'}
          memoryPct={serverMemory?.pct ?? null}
          cpuPct={serverMemory?.cpuPct ?? null}
          memoryUsedBytes={serverMemory?.usedBytes ?? null}
          memoryTotalBytes={serverMemory?.totalBytes ?? null}
        />
      </div>

      {hovering && (
        <>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openServerInfo();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            title="Server info"
            aria-label="Server info"
            className="absolute flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold cursor-pointer"
            style={{
              left: infoButtonLeft,
              top: dockButtonTop,
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-secondary)',
              zIndex: 5,
            }}
          >
            <Info size={11} />
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (isHudWindow) {
                if ((window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__) {
                  void closeNativeHud().catch(() => {});
                }
                dockHudWindow();
                return;
              }
              void undock();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            title={isHudWindow ? 'Dock HUD' : 'Undock HUD'}
            aria-label={isHudWindow ? 'Dock HUD' : 'Undock HUD'}
            className="absolute flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold cursor-pointer"
            style={{
              left: dockButtonLeft,
              top: dockButtonTop,
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-secondary)',
              zIndex: 5,
            }}
          >
            {isHudWindow ? <Minimize2 size={11} /> : <PictureInPicture2 size={11} />}
          </button>
        </>
      )}

      {altHeld && hovering && (
      <div
        className="absolute flex items-center gap-1 opacity-100 transition-opacity"
        style={{
          top: -22,
          left: '50%',
          transform: 'translateX(-50%)',
          pointerEvents: 'auto',
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            changeScale(-1);
          }}
          className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold cursor-pointer"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
          title="Kleiner (Alt + -)"
        >
          −
        </button>
        <span
          className="text-[9px] tabular-nums px-1"
          style={{ color: 'var(--color-text-secondary)' }}
        >
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            changeScale(1);
          }}
          className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold cursor-pointer"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
          title="Groter (Alt + +)"
        >
          +
        </button>
      </div>
      )}

      {hint && (
        <div
          className="absolute rounded-lg px-2.5 py-1.5 whitespace-nowrap"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            navigate('/settings#speech');
          }}
          style={{
            top: '100%',
            left: '50%',
            transform: 'translateX(-50%)',
            marginTop: 6,
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
            fontSize: 11,
            boxShadow: '0 6px 18px rgba(0, 0, 0, 0.35)',
            cursor: 'pointer',
          }}
        >
          {hint}
        </div>
      )}
    </div>
  );
}
