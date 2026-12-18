import { useEffect } from 'react';
import { GlobalJarvisRing } from '../components/GlobalJarvisRing';
import { InputArea } from '../components/Chat/InputArea';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  readHudWindowPos,
  readHudWindowSize,
  saveHudWindowPos,
  saveHudWindowSize,
} from '../lib/hudWindow';

const isTauri = () => !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
const isNativeHud = () =>
  !!(window as { __JARVIS_HUD_NATIVE__?: unknown }).__JARVIS_HUD_NATIVE__;
const nativeHudPost = (message: string) => {
  try {
    (
      window as {
        __jarvisHudNativePost?: (value: string) => void;
      }
    ).__jarvisHudNativePost?.(message);
  } catch {
    /* ignore */
  }
};

const UNDOCK_KEY = 'myjarvis-hud-undocked';

export default function HudPage() {
  const delegate = !!window.opener || isTauri() || isNativeHud();

  useEffect(() => {
    const previousTitle = document.title;
    document.title = 'Jarvis HUD';
    return () => {
      document.title = previousTitle;
    };
  }, []);

  // Remember the HUD window position per device. In Tauri the main window owns
  // the saved value, so the HUD reports its position via events; in the browser
  // localStorage is shared, so the popup saves it directly.
  useEffect(() => {
    if (isTauri()) {
      let unlistenMove: (() => void) | undefined;
      let unlistenResize: (() => void) | undefined;
      let cancelled = false;
      void (async () => {
        try {
          const { getCurrentWindow } = await import('@tauri-apps/api/window');
          const { emitTo } = await import('@tauri-apps/api/event');
          const win = getCurrentWindow();
          const report = async () => {
            try {
              const p = await win.outerPosition();
              const s = await win.innerSize();
              const sf = await win.scaleFactor();
              await emitTo('main', 'hud-moved', {
                x: p.x / sf,
                y: p.y / sf,
                width: s.width / sf,
                height: s.height / sf,
              });
            } catch {
              /* ignore */
            }
          };
          void report();
          const offMove = await win.onMoved(() => {
            void report();
          });
          const offResize = await win.onResized(() => {
            void report();
          });
          if (cancelled) {
            offMove();
            offResize();
          } else {
            unlistenMove = offMove;
            unlistenResize = offResize;
          }
        } catch {
          /* ignore */
        }
      })();
      return () => {
        cancelled = true;
        unlistenMove?.();
        unlistenResize?.();
      };
    }
    if (isNativeHud()) return;
    const save = () => {
      // Skip the transient 0,0 some browsers report before positioning.
      if (window.screenX === 0 && window.screenY === 0 && readHudWindowPos()) return;
      saveHudWindowPos(window.screenX, window.screenY);
    };
    const saveSize = () => {
      saveHudWindowSize(window.innerWidth, window.innerHeight);
    };
    save();
    // Keep the stored size for reopening, but do not overwrite an existing
    // value on mount before the browser has applied the popup dimensions.
    if (!readHudWindowSize()) saveSize();
    window.addEventListener('beforeunload', save);
    window.addEventListener('unload', save);
    window.addEventListener('move', save);
    window.addEventListener('resize', saveSize);
    return () => {
      save();
      window.removeEventListener('beforeunload', save);
      window.removeEventListener('unload', save);
      window.removeEventListener('move', save);
      window.removeEventListener('resize', saveSize);
    };
  }, []);

  useEffect(() => {
    // Notify the main window that the HUD is open (Tauri only).
    if (isTauri()) {
      import('@tauri-apps/api/event').then(({ emit }) => emit('hud-opened')).catch(() => {});
    }
    return () => {
      if (isTauri()) {
        import('@tauri-apps/api/event').then(({ emit }) => emit('hud-closed')).catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const prevHtml = document.documentElement.style.background;
    const prevBody = document.body.style.background;
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    document.documentElement.style.backgroundColor = 'transparent';
    document.body.style.backgroundColor = 'transparent';
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    document.documentElement.style.margin = '0';
    document.body.style.margin = '0';
    try {
      localStorage.setItem(UNDOCK_KEY, '1');
      // Restore the setting too: a HUD refresh clears it in onUnload just
      // before this effect runs again. The main window resets the setting to
      // false only after the HUD is really closed (UNDOCK_KEY='0').
      const raw = localStorage.getItem('myjarvis-settings');
      if (raw) {
        const s = JSON.parse(raw);
        if (s && s.hudUndocked !== true) {
          s.hudUndocked = true;
          localStorage.setItem('myjarvis-settings', JSON.stringify(s));
        }
      }
      window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '1' }));
    } catch {
      /* ignore */
    }
    const onUnload = () => {
      try {
        // Only clear the live flag here. The main window sets hudUndocked to
        // false once it sees the HUD is gone, so a fast refresh (flag 0 -> 1)
        // does not leave stale "docked" settings behind.
        localStorage.setItem(UNDOCK_KEY, '0');
        window.dispatchEvent(new StorageEvent('storage', { key: UNDOCK_KEY, newValue: '0' }));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      document.documentElement.style.background = prevHtml;
      document.body.style.background = prevBody;
      onUnload();
    };
  }, []);

  // The orb's hover button toggles dock/undock; no separate Dock button.
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'radial-gradient(circle at 50% 50%, rgba(0,200,255,0.18) 0%, rgba(0,0,0,0) 60%)',
        overflow: 'hidden',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <style>{`
        [data-hud-ring] {
          left: 50% !important;
          top: 50% !important;
          transform: translate(-50%, -50%) !important;
        }
      `}</style    >
      <div
        data-tauri-drag-region
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (isNativeHud()) {
            nativeHudPost('drag');
            return;
          }
          try {
            if ((window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
              getCurrentWindow().startDragging().catch(() => {});
            }
          } catch {
            /* not in Tauri; ignore */
          }
        }}
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          height: 20,
          cursor: 'grab',
          zIndex: 70,
          background: 'rgba(255,255,255,0.04)',
        }}
      />
      <GlobalJarvisRing />
      {!delegate && (
        <div
          style={{
            position: 'absolute',
            left: -9999,
            top: -9999,
            width: 1,
            height: 1,
            overflow: 'hidden',
            opacity: 0,
            pointerEvents: 'none',
          }}
        >
          <InputArea />
        </div>
      )}
    </div>
  );
}
