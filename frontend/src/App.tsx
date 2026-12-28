import { useEffect, useState, useCallback, useRef } from 'react';
import { Routes, Route, useNavigate } from 'react-router';
import { Layout } from './components/Layout';
import { ChatPage } from './pages/ChatPage';
import HudPage from './pages/HudPage';
import { DashboardPage } from './pages/DashboardPage';
import { SettingsPage } from './pages/SettingsPage';
import { GetStartedPage } from './pages/GetStartedPage';
import { AgentsPage } from './pages/AgentsPage';
import { DataSourcesPage } from './pages/DataSourcesPage';
import { LogsPage } from './pages/LogsPage';
import { ToolsPage } from './pages/ToolsPage';
import { BehaviorAnalysisPage } from './pages/BehaviorAnalysisPage';
import { MailPage } from './pages/MailPage';
import { BrowserPage } from './pages/BrowserPage';
import { CamerasPage } from './pages/CamerasPage';
import GlobePage from './pages/GlobePage';
import ActivityPage from './pages/ActivityPage';
import { ServerInfoPage } from './pages/ServerInfoPage';
import { LoginPage } from './pages/LoginPage';
import { CommandPalette } from './components/CommandPalette';
import { SetupScreen } from './components/SetupScreen';
import { Toaster } from './components/ui/sonner';
import { useAppStore } from './lib/store';
import { useWakePhrase } from './hooks/useWakePhrase';
import { fetchModels, fetchServerInfo, fetchSavings, isTauri } from './lib/api';
import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { UpdateChecker } from './components/Desktop/UpdateChecker';
import { TabBrainIcon } from './components/TabBrainIcon';
import { track, hashId } from './lib/analytics';
import { refreshAuth, useAuth } from './lib/auth';

export default function App() {
  const [setupDone, setSetupDone] = useState(!isTauri());



  const handleSetupReady = useCallback(() => {
    setSetupDone(true);
    // Only fire once per install — guard against setup screen re-appearing
    // on reinstalls or dev reloads.
    if (!localStorage.getItem('oj-setup-completed')) {
      localStorage.setItem('oj-setup-completed', '1');
      track('setup_completed', { preset: 'default' });
    }
  }, []);
  const prevModelRef = useRef<string>('');
  const setModels = useAppStore((s) => s.setModels);
  const setModelsLoading = useAppStore((s) => s.setModelsLoading);
  const selectedModel = useAppStore((s) => s.selectedModel);
  const setServerInfo = useAppStore((s) => s.setServerInfo);
  const setSavings = useAppStore((s) => s.setSavings);
  const settings = useAppStore((s) => s.settings);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const savings = useAppStore((s) => s.savings);
  const auth = useAuth();
  const navigate = useNavigate();
  useWakePhrase();

  // Ask the server who is logged in before the first screen is drawn.
  useEffect(() => {
    void refreshAuth();
  }, []);

  // Local voice commands such as "open camera view" ask the app to open a page.
  useEffect(() => {
    const onLocalNavigate = (e: Event) => {
      const path = (e as CustomEvent<string>).detail;
      if (!path || typeof path !== 'string') return;
      e.preventDefault();
      if (window.location.pathname.startsWith('/hud')) {
        // The HUD window only shows the orb; open the page in the main window.
        window.opener?.dispatchEvent(
          new CustomEvent('myjarvis-navigate', { detail: path }),
        );
        return;
      }
      navigate(path);
    };
    window.addEventListener('myjarvis-navigate', onLocalNavigate);
    const onWake = () => window.dispatchEvent(new CustomEvent('myjarvis-start-recording'));
    window.addEventListener('myjarvis-wake', onWake);
    return () => {
      window.removeEventListener('myjarvis-navigate', onLocalNavigate);
      window.removeEventListener('myjarvis-wake', onWake);
    };
  }, [navigate]);

  // Native HUD window: make it large enough for the sign-in screen, then
  // shrink it back to the orb once the user is signed in.
  useEffect(() => {
    const post = (window as { __jarvisHudNativePost?: (value: string) => void })
      .__jarvisHudNativePost;
    if (typeof post !== 'function') return;
    if (!window.location.pathname.endsWith('/hud')) return;
    if (!auth.ready) return;
    post(auth.enabled && !auth.user ? 'login' : 'hud');
  }, [auth.ready, auth.enabled, auth.user]);

  // Apply theme class to <html>
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    if (settings.theme === 'dark') root.classList.add('dark');
    else if (settings.theme === 'light') root.classList.add('light');
  }, [settings.theme]);

  // Sync overlay conversations into the main app
  const importOverlay = useAppStore((s) => s.importOverlayConversation);
  useEffect(() => {
    if (!isTauri()) return;
    importOverlay();
    const interval = setInterval(importOverlay, 5000);
    return () => clearInterval(interval);
  }, [importOverlay]);

  // Pull in conversations written by other devices (server-side history),
  // and keep polling so a session started elsewhere appears here too.
  const mergeServerConversations = useAppStore((s) => s.mergeServerConversations);
  useEffect(() => {
    mergeServerConversations();
    const interval = setInterval(mergeServerConversations, 60000);
    return () => clearInterval(interval);
  }, [mergeServerConversations]);

  // Keep shared settings (default chat language) in step with the server.
  const syncServerPreferences = useAppStore((s) => s.syncServerPreferences);
  useEffect(() => {
    syncServerPreferences();
    const interval = setInterval(syncServerPreferences, 60000);
    const onFocus = () => syncServerPreferences();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [syncServerPreferences]);

  // Global keyboard shortcut (Ctrl+Space) to start voice recording, even when
  // the app is minimized. Only active in the Tauri desktop app.
  useEffect(() => {
    if (!isTauri()) return;
    const shortcut = 'CommandOrControl+Space';
    const handler = () => {
      window.dispatchEvent(new CustomEvent('myjarvis-start-recording'));
    };
    register(shortcut, (event) => {
      if (event.state === 'Pressed') handler();
    }).catch((err) => console.error('Failed to register global shortcut:', err));
    return () => {
      unregister(shortcut).catch(() => {});
    };
  }, []);

  // Fetch models on mount
  useEffect(() => {
    fetchModels()
      .then((m) => {
        setModels(m);
      })
      .catch(() => setModels([]))
      .finally(() => setModelsLoading(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch server info
  useEffect(() => {
    fetchServerInfo().then(setServerInfo).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll savings
  useEffect(() => {
    const refresh = () => fetchSavings().then(setSavings).catch(() => {});
    refresh();
    const interval = setInterval(refresh, 30000);
    return () => clearInterval(interval);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Fire model_changed when the user switches models. First mount is
  // not a "change" — only emit when both prev and current are real and
  // differ.
  useEffect(() => {
    const prev = prevModelRef.current;
    const curr = selectedModel || '';
    prevModelRef.current = curr;
    if (!prev || !curr || prev === curr) return;
    void (async () => {
      const [fromHash, toHash] = await Promise.all([
        hashId(prev),
        hashId(curr),
      ]);
      track('model_changed', {
        from_model_hash: fromHash,
        to_model_hash: toHash,
      });
    })();
  }, [selectedModel]);

  // app_opened — one-shot per app launch, fires after analytics has had
  // a chance to initialize. platform + version are super-properties
  // registered in analytics.ts initAnalytics, so no per-call props needed.
  useEffect(() => {
    const t = setTimeout(() => {
      track('app_opened', {});
    }, 500);
    return () => clearTimeout(t);
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setCommandPaletteOpen(!commandPaletteOpen);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [commandPaletteOpen, setCommandPaletteOpen]);

  // Tauri: when the undocked HUD asks to start voice, activate the main
  // window's own mic so the answer lands in this window's chat.
  useEffect(() => {
    if (!isTauri()) return;
    if (window.location.pathname === '/hud') return;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(({ listen }) => {
      listen('jarvis-hud-activate', () => {
        window.dispatchEvent(new CustomEvent('myjarvis-mic-toggle'));
      }).then((fn) => {
        unlisten = fn;
      }).catch(() => {});
    }).catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  // Tauri: tray menu items such as Inbox, Cameras and Dashboard open a page.
  useEffect(() => {
    if (!isTauri()) return;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(({ listen }) => {
      listen<string>('navigate', (event) => {
        if (typeof event.payload === 'string' && event.payload.startsWith('/')) {
          navigate(event.payload);
        }
      }).then((fn) => {
        unlisten = fn;
      }).catch(() => {});
    }).catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [navigate]);


  if (!setupDone) {
    return <SetupScreen onReady={handleSetupReady} />;
  }

  if (!auth.ready) {
    return (
      <div
        className="min-h-screen w-full flex items-center justify-center text-sm"
        style={{ background: 'var(--color-bg)', color: 'var(--color-text-tertiary)' }}
      >
        Connecting…
      </div>
    );
  }

  // Users exist on this machine and nobody is logged in yet.
  if (auth.enabled && !auth.user) {
    return <LoginPage />;
  }

  return (
    <>
      <UpdateChecker />
      <TabBrainIcon />
      <Routes>
        <Route path="hud" element={<HudPage />} />
        <Route element={<Layout />}>
          <Route index element={<ChatPage />} />
          <Route path="dashboard" element={<DashboardPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="tools" element={<ToolsPage />} />
          <Route path="server-info" element={<ServerInfoPage />} />
          <Route path="get-started" element={<GetStartedPage />} />
          <Route path="data-sources" element={<DataSourcesPage />} />
          <Route path="agents" element={<AgentsPage />} />
          <Route path="logs" element={<LogsPage />} />
          <Route path="mail" element={<MailPage />} />
        <Route path="browser" element={<BrowserPage />} />
        <Route path="cameras" element={<CamerasPage />} />
        <Route path="behavior-analysis" element={<BehaviorAnalysisPage />} />
        <Route path="globe" element={<GlobePage />} />
        <Route path="activity" element={<ActivityPage />} />
        </Route>
      </Routes>
      <Toaster position="bottom-right" />
      {commandPaletteOpen && <CommandPalette />}
    </>
  );
}
