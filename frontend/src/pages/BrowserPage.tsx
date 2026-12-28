import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, RotateCw, ExternalLink, Search } from 'lucide-react';
import { useAppStore } from '../lib/store';
import { fetchBrowserState, navigateBrowser, screenshotBrowser } from '../lib/api';
import { Camera, Download } from 'lucide-react';

export function BrowserPage() {
  const browserOpenInJarvis = useAppStore((s) => s.settings.browserOpenInJarvis ?? true);
  const [url, setUrl] = useState<string>('');
  const [inputUrl, setInputUrl] = useState<string>('');
  const [title, setTitle] = useState<string | null>(null);
  const [pendingExternal, setPendingExternal] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [historyStack, setHistoryStack] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [obscuraEnabled, setObscuraEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const pushHistory = useCallback((nextUrl: string) => {
    setHistoryStack((stack) => {
      const trimmed = stack.slice(0, historyIndex + 1);
      if (trimmed[trimmed.length - 1] === nextUrl) return trimmed;
      const next = [...trimmed, nextUrl].slice(-40);
      setHistoryIndex(next.length - 1);
      return next;
    });
  }, [historyIndex]);

  const goBack = () => {
    if (historyIndex > 0) {
      const nextIndex = historyIndex - 1;
      const nextUrl = historyStack[nextIndex];
      setHistoryIndex(nextIndex);
      setUrl(nextUrl);
      setInputUrl(nextUrl);
    }
  };

  const goForward = () => {
    if (historyIndex >= 0 && historyIndex < historyStack.length - 1) {
      const nextIndex = historyIndex + 1;
      const nextUrl = historyStack[nextIndex];
      setHistoryIndex(nextIndex);
      setUrl(nextUrl);
      setInputUrl(nextUrl);
    }
  };

  const reload = () => {
    const frame = iframeRef.current;
    if (frame) {
      try { frame.contentWindow?.location.reload(); } catch { frame.src = frame.src; }
    }
  };

  const openExternal = useCallback((u: string) => {
    const w = window.open(u, '_blank', 'noopener,noreferrer');
    if (!w) setPendingExternal(u);
  }, []);

  const sync = useCallback(async () => {
    try {
      const s = await fetchBrowserState();
      setObscuraEnabled(s.obscura_enabled === true);
      if (s.url && s.url !== url) {
        setUrl(s.url);
        setInputUrl(s.url);
        pushHistory(s.url);
        if (!browserOpenInJarvis) openExternal(s.url);
      }
      if (s.title) setTitle(s.title);
    } catch {
      /* ignore */
    }
  }, [url, browserOpenInJarvis, openExternal, pushHistory]);

  useEffect(() => {
    sync();
    const id = setInterval(sync, 2000);
    return () => clearInterval(id);
  }, [sync]);

  const navigate = async () => {
    const v = inputUrl.trim();
    if (!v) return;
    setActionError('');
    setBusy(true);
    try {
      if (obscuraEnabled) {
        const result = await navigateBrowser(v);
        if (!result.success) throw new Error(result.error || result.content || 'Navigeren mislukt');
        const returnedTitle = typeof result.metadata?.title === 'string' ? result.metadata.title : null;
        if (returnedTitle) setTitle(returnedTitle);
      }
      if (browserOpenInJarvis) {
        setUrl(v);
        setInputUrl(v);
        pushHistory(v);
      } else {
        openExternal(v);
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const takeScreenshot = async () => {
    setActionError('');
    setBusy(true);
    try {
      const result = await screenshotBrowser(true, url || 'about:blank');
      if (!result.success) throw new Error(result.error || 'Screenshot mislukt');
      const base64 = String(result.metadata?.screenshot_base64 || '');
      if (!base64) throw new Error('Geen screenshotdata ontvangen');
      const link = document.createElement('a');
      link.href = `data:image/png;base64,${base64}`;
      link.download = 'jarvis-browser-screenshot.png';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col h-full w-full" style={{ background: 'transparent' }}>
      {/* Compacte adresbalk */}
      <div
        className="flex items-center gap-1.5 px-2 py-1.5 shrink-0"
        style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}
      >
        <button onClick={goBack} disabled={historyIndex <= 0} className="p-2 rounded-md cursor-pointer disabled:opacity-35" title="Terug" aria-label="Terug" style={{ color: 'var(--color-text-secondary)' }}>
          <ArrowLeft size={16} />
        </button>
        <button onClick={goForward} disabled={historyIndex < 0 || historyIndex >= historyStack.length - 1} className="p-2 rounded-md cursor-pointer disabled:opacity-35" title="Vooruit" aria-label="Vooruit" style={{ color: 'var(--color-text-secondary)' }}>
          <ArrowRight size={16} />
        </button>
        <button onClick={reload} className="p-2 rounded-md cursor-pointer" title="Pagina herladen" aria-label="Pagina herladen" style={{ color: 'var(--color-text-secondary)' }}>
          <RotateCw size={15} />
        </button>
        <div className="relative flex-1 min-w-0">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--color-text-tertiary)' }} />
          <input
            type="text"
            value={inputUrl}
            onChange={(e) => setInputUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') navigate();
            }}
            placeholder="Voer een adres in…"
            className="w-full h-8 pl-8 pr-3 rounded-md text-sm outline-none"
            style={{
              background: 'var(--color-surface)',
              color: 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          />
        </div>
        <button
          onClick={navigate}
          className="h-8 px-3 rounded-md text-sm cursor-pointer"
          title="Openen"
          style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}
        >
          Openen
        </button>
        {url && (
          <>
            <button
              onClick={takeScreenshot}
              disabled={busy}
              className="p-2 rounded-md cursor-pointer disabled:opacity-50"
              title="Screenshot maken"
              aria-label="Screenshot maken"
              style={{ color: obscuraEnabled ? 'var(--color-accent)' : 'var(--color-text-secondary)' }}
            >
              <Camera size={15} />
            </button>
            <button
              onClick={() => openExternal(url)}
              className="p-2 rounded-md cursor-pointer"
              title="Openen in browser"
              aria-label="Openen in browser"
              style={{ color: 'var(--color-text-secondary)' }}
            >
              <ExternalLink size={15} />
            </button>
          </>
        )}
      </div>

      {(actionError || obscuraEnabled) && (
        <div
          className="flex items-center gap-2 px-3 py-1.5 text-xs shrink-0"
          style={{ borderBottom: '1px solid var(--color-border)', color: actionError ? 'var(--color-error)' : 'var(--color-text-tertiary)' }}
        >
          {actionError || 'Obscura automation staat aan (zonder stealth)'}
        </div>
      )}

      {pendingExternal && (
        <div
          className="flex items-center gap-2 px-3 py-2 text-sm shrink-0"
          style={{
            background: 'color-mix(in srgb, var(--color-accent) 8%, transparent)',
            borderBottom: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
        >
          <span>Pop-up geblokkeerd. Open handmatig:</span>
          <button
            onClick={() => {
              window.open(pendingExternal, '_blank', 'noopener,noreferrer');
              setPendingExternal(null);
            }}
            className="underline cursor-pointer"
            style={{ color: 'var(--color-accent)' }}
          >
            {pendingExternal}
          </button>
        </div>
      )}

      {/* Page view */}
      <div className="flex-1 min-h-0 relative">
        {browserOpenInJarvis ? (
          url ? (
            <iframe
              ref={iframeRef}
              src={url}
              title={title || 'browser'}
              className="w-full h-full border-0"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            />
          ) : (
            <div
              className="flex items-center justify-center h-full text-sm"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              Voer hierboven een adres in, of vraag Jarvis er een te openen.
            </div>
          )
        ) : (
          <div
            className="flex flex-col items-center justify-center h-full gap-3 text-sm"
            style={{ color: 'var(--color-text-tertiary)' }}
          >
            <span>Webpagina's openen in een apart browsertabblad.</span>
            {url && (
              <button
                onClick={() => openExternal(url)}
                className="px-3 py-1.5 rounded-lg text-sm cursor-pointer"
                style={{
                  background: 'var(--color-accent)',
                  color: 'var(--color-bg)',
                }}
              >
                Open huidige pagina
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}