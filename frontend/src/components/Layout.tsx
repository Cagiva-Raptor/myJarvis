import { useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router';
import { ApprovalBell } from './ApprovalBell';
import { useDesktopEscStop } from '../lib/desktop-stop';
import { applyVoiceHotkey, listenVoiceHotkey } from '../lib/voice-hotkey';
import { Sidebar } from './Sidebar/Sidebar';
import { SystemPulse } from './SystemPulse';
import { HudFrame } from './HudChrome';
import { GlobalJarvisRing } from './GlobalJarvisRing';
import { HandControlOverlay } from './HandControlOverlay';
import { FaceOverlay } from './FaceOverlay';
import { HelpOverlay, type ShortcutAction } from './HelpOverlay';
import { BACKGROUND_EVENT, loadDashboardBackground } from '../lib/appearance';
import { InputArea } from './Chat/InputArea';
import { useAppStore } from '../lib/store';
import { checkHealth } from '../lib/api';

export function Layout() {
  useDesktopEscStop();
  const voiceHotkey = useAppStore((s) => s.settings.voiceHotkey ?? 'ctrl+space');
  useEffect(() => { void applyVoiceHotkey(voiceHotkey); }, [voiceHotkey]);
  useEffect(() => listenVoiceHotkey((state) => {
    window.dispatchEvent(new CustomEvent('myjarvis-voice-hotkey', { detail: state }));
  }), []);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarOverlay = useAppStore((s) => s.settings.sidebarOverlay ?? false);
  const sidebarCloseOnSelect = useAppStore((s) => s.settings.sidebarCloseOnSelect ?? false);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const location = useLocation();
  const backgroundBeam = useAppStore((s) => s.settings.backgroundBeam ?? true);
  const bgOpacity = useAppStore((s) => s.settings.dashboardBackgroundOpacity ?? 0.35);
  const [background, setBackground] = useState(loadDashboardBackground);
  useEffect(() => {
    const refresh = () => {
      const next = loadDashboardBackground();
      setBackground(next);
      document.documentElement.classList.toggle('has-custom-bg', Boolean(next));
    };
    refresh();
    window.addEventListener(BACKGROUND_EVENT, refresh);
    return () => window.removeEventListener(BACKGROUND_EVENT, refresh);
  }, []);
  // Webcam hand control is opt-in. The overlay owns the camera and stops it
  // again the moment the user switches the setting off.
  const handControl = useAppStore((s) => s.settings.handControl ?? false);
  const faceOverlay = useAppStore((s) => s.settings.faceOverlay ?? false);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const [apiReachable, setApiReachable] = useState<boolean | null>(null);
  const scene3d = useAppStore((s) => s.scene3d);
  const scene3dOpen = useAppStore((s) => s.scene3dOpen);
  const setScene3dOpen = useAppStore((s) => s.setScene3dOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    const check = () => checkHealth().then(setApiReachable);
    check();
    const interval = setInterval(check, 30000);
    const onFocus = () => check();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const navigate = useNavigate();

  // Opening another view (chat, inbox, cameras, ...) closes the menu when the
  // user turned that on in Settings.
  useEffect(() => {
    if (sidebarCloseOnSelect) setSidebarOpen(false);
  }, [location.pathname, sidebarCloseOnSelect, setSidebarOpen]);

  useEffect(() => {
    if (!scene3dOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setScene3dOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scene3dOpen, setScene3dOpen]);

  // Runs one shortcut from the help view, so a click on a row does the same
  // thing as the key combination.
  const runShortcut = useCallback((action: ShortcutAction) => {
    const go = (to: string) => {
      setHelpOpen(false);
      navigate(to);
    };
    const press = (code: string, key: string, altKey = false) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code, key, altKey, bubbles: true }));
    };
    switch (action) {
      case 'help': setHelpOpen((v) => !v); break;
      case 'chat': go('/'); break;
      case 'mail': go('/mail'); break;
      case 'dashboard': go('/dashboard'); break;
      case 'data-sources': go('/data-sources'); break;
      case 'agents': go('/agents'); break;
      case 'settings': go('/settings'); break;
      case 'tools': go('/tools'); break;
      case 'logs': go('/logs'); break;
      case 'model':
        setHelpOpen(false);
        setCommandPaletteOpen(true);
        break;
      case 'close':
        setHelpOpen(false);
        setScene3dOpen(false);
        break;
      case 'orb-smaller': press('Minus', '-', true); break;
      case 'orb-bigger': press('Equal', '+', true); break;
      case 'camera-cal': window.dispatchEvent(new Event('myjarvis-hand3d-toggle-cal')); break;
      case 'face-mesh': updateSettings({ faceOverlay: !faceOverlay }); break;
    }
  }, [navigate, setCommandPaletteOpen, setScene3dOpen, updateSettings, faceOverlay]);

  // Single-key navigation and help shortcuts. They stay out of the way while
  // the user types, and while a palette or the 3D view owns the keyboard.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;

      if (e.key === 'Escape') {
        setHelpOpen(false);
        return;
      }
      if (commandPaletteOpen || scene3dOpen) return;

      const keys: Record<string, ShortcutAction> = {
        h: 'help',
        m: 'model',
        c: 'chat',
        e: 'mail',
        d: 'dashboard',
        D: 'data-sources',
        a: 'agents',
        S: 'settings',
        t: 'tools',
        l: 'logs',
        f: 'face-mesh',
      };
      const action = keys[e.key];
      if (action) {
        e.preventDefault();
        runShortcut(action);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commandPaletteOpen, scene3dOpen, runShortcut]);

  return (
    <div className="flex flex-col h-full w-full overflow-hidden relative" style={{ paddingTop: '3px' }}>
      <div className="hud-backdrop" aria-hidden="true" />
      {background && (
        <div
          aria-hidden="true"
          className="fixed inset-0 pointer-events-none bg-cover bg-center"
          style={{ backgroundImage: `url(${background})`, opacity: bgOpacity, zIndex: 0 }}
        />
      )}
      {/* The drifting beam is the expensive part; the static scanline texture
          stays when the user turns it off in Settings. */}
      <div
        className={backgroundBeam ? 'hud-scanlines' : 'hud-scanlines hud-scanlines-still'}
        aria-hidden="true"
      />
      {/* Persistent viewport reticle — keeps the HUD present on every page. */}
      <HudFrame
        className="pointer-events-none fixed inset-2 z-[25] opacity-50"
        accent="color-mix(in srgb, var(--color-accent) 45%, transparent)"
      >
        <span />
      </HudFrame>
      <SystemPulse apiReachable={apiReachable} />
      <ApprovalBell />
      <GlobalJarvisRing />
      {handControl && <HandControlOverlay />}
      {faceOverlay && <FaceOverlay />}
      <HelpOverlay
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        cameraEnabled={handControl}
        onRun={runShortcut}
      />

      {/* Health check banner */}
      {apiReachable === false && (
        <div
          className="flex items-center gap-3 px-4 py-2 text-sm shrink-0"
          style={{
            background: 'color-mix(in srgb, var(--color-error) 8%, transparent)',
            borderBottom: '1px solid color-mix(in srgb, var(--color-error) 15%, transparent)',
            color: 'var(--color-text)',
          }}
        >
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ background: 'var(--color-error)' }}
          />
          <span>Cannot reach myJarvis backend</span>
          <button
            onClick={() => navigate('/settings#connection')}
            className="text-sm underline cursor-pointer ml-auto shrink-0"
            style={{ color: 'var(--color-accent)' }}
          >
            Change URL
          </button>
        </div>
      )}

      <div className="flex flex-1 min-h-0 relative z-10">
        <Sidebar />
        {sidebarOpen && (
          <div
            className={`fixed inset-0 z-20 bg-black/40 ${sidebarOverlay ? '' : 'md:hidden'}`}
            onClick={() => useAppStore.getState().setSidebarOpen(false)}
          />
        )}
        <main className="flex-1 flex flex-col min-w-0 h-full relative overflow-hidden" style={{ background: 'transparent' }}>
          <div className="flex-1 flex flex-col min-w-0 min-h-0 relative z-[2]">
            <Outlet />
          </div>
          {/* The prompt bar lives on every view, in the same place as in the
              chat: directly below the view content. */}
          <div className="relative z-20 shrink-0">
            <InputArea />
          </div>
        </main>
      </div>
    </div>
  );
}
