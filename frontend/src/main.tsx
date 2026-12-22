// Must stay the first import: fills in crypto.randomUUID before any module uses it.
import './lib/polyfills';

// MediaPipe (face/hand/pose) writes informational messages to stderr, which
// the browser shows as red errors. Filter that known noise so real errors stay visible.
const _noise = ['GL version:', 'Graph successfully started running', 'Created TensorFlow Lite', 'XNNPACK'];
const _origError = console.error.bind(console);
const _origWarn = console.warn.bind(console);
const _isNoise = (args: unknown[]) =>
  _noise.some((n) => args.map((a) => (typeof a === 'string' ? a : '')).join(' ').includes(n));
console.error = (...args: unknown[]) => {
  if (_isNoise(args)) return;
  _origError(...args);
};
console.warn = (...args: unknown[]) => {
  if (_isNoise(args)) return;
  _origWarn(...args);
};
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ErrorBoundary } from './components/ErrorBoundary';
import App from './App';
import { initApiBase, isTauri } from './lib/api';
import { initAnalytics } from './lib/analytics';
import { applyColorTheme } from './lib/appearance';
import './index.css';

function applyTheme() {
  try {
    const raw = localStorage.getItem('myjarvis-settings');
    const settings = raw ? JSON.parse(raw) : {};
    const theme = settings.theme || 'system';
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
      document.documentElement.classList.remove('light');
    } else if (theme === 'light') {
      document.documentElement.classList.add('light');
      document.documentElement.classList.remove('dark');
    }
    const dark = document.documentElement.classList.contains('dark') ||
      (theme === 'system' && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
    applyColorTheme(settings.colorTheme || 'cyan', dark);
  } catch { /* use system default */ }
}

applyTheme();

// PWA service worker: only in a real web browser. The Tauri app is served
// from tauri://localhost and cannot register a service worker there.
if (import.meta.env.PROD && !isTauri() && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
      // PWA support is optional; never let it break the app.
    });
  });
}

// Fetch the API base URL from the Tauri backend before rendering.
// This ensures JARVIS_PORT is defined in one place (the Rust backend).
// In non-Tauri environments this is a no-op.
initApiBase().finally(() => {
  // Kick off analytics init in the background — it's never awaited so
  // a slow/failed identity fetch never delays UI render.
  void initAnalytics();

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ErrorBoundary>
    </StrictMode>,
  );
});
