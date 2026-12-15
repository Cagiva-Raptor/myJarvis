import { useCallback, useEffect, useState } from 'react';
import { useAppStore } from '../lib/store';
import { fetchBrowserState } from '../lib/api';

export function BrowserPage() {
  const browserOpenInJarvis = useAppStore((s) => s.settings.browserOpenInJarvis ?? true);
  const [url, setUrl] = useState<string>('');
  const [inputUrl, setInputUrl] = useState<string>('');
  const [title, setTitle] = useState<string | null>(null);
  const [pendingExternal, setPendingExternal] = useState<string | null>(null);

  const openExternal = useCallback((u: string) => {
    const w = window.open(u, '_blank', 'noopener,noreferrer');
    if (!w) setPendingExternal(u);
  }, []);

  const sync = useCallback(async () => {
    try {
      const s = await fetchBrowserState();
      if (s.url && s.url !== url) {
        setUrl(s.url);
        setInputUrl(s.url);
        if (!browserOpenInJarvis) openExternal(s.url);
      }
      if (s.title) setTitle(s.title);
    } catch {
      /* ignore */
    }
  }, [url, browserOpenInJarvis, openExternal]);

  useEffect(() => {
    sync();
    const id = setInterval(sync, 2000);
    return () => clearInterval(id);
  }, [sync]);

  const navigate = () => {
    const v = inputUrl.trim();
    if (!v) return;
    if (browserOpenInJarvis) {
      setUrl(v);
    } else {
      openExternal(v);
    }
  };

  return (
    <div className="flex flex-col h-full w-full" style={{ background: 'transparent' }}>
      {/* URL bar */}
      <div
        className="flex items-center gap-2 px-3 py-2 shrink-0"
        style={{ borderBottom: '1px solid var(--color-border)' }}
      >
        <input
          type="text"
          value={inputUrl}
          onChange={(e) => setInputUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') navigate();
          }}
          placeholder="https://…"
          className="flex-1 px-3 py-1.5 rounded-lg text-sm outline-none"
          style={{
            background: 'var(--color-bg-secondary)',
            color: 'var(--color-text)',
            border: '1px solid var(--color-border)',
          }}
        />
        <button
          onClick={navigate}
          className="px-3 py-1.5 rounded-lg text-sm cursor-pointer"
          style={{
            background: 'var(--color-accent)',
            color: 'var(--color-bg)',
          }}
        >
          Go
        </button>
        {title && (
          <span
            className="text-xs truncate max-w-[200px]"
            style={{ color: 'var(--color-text-tertiary)' }}
            title={title}
          >
            {title}
          </span>
        )}
      </div>

      {pendingExternal && (
        <div
          className="flex items-center gap-2 px-3 py-2 text-sm shrink-0"
          style={{
            background: 'color-mix(in srgb, var(--color-accent) 8%, transparent)',
            borderBottom: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
        >
          <span>Popup blocked. Open manually:</span>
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
              Enter a URL above, or ask Jarvis to open one.
            </div>
          )
        ) : (
          <div
            className="flex flex-col items-center justify-center h-full gap-3 text-sm"
            style={{ color: 'var(--color-text-tertiary)' }}
          >
            <span>Web pages open in a separate browser tab.</span>
            {url && (
              <button
                onClick={() => openExternal(url)}
                className="px-3 py-1.5 rounded-lg text-sm cursor-pointer"
                style={{
                  background: 'var(--color-accent)',
                  color: 'var(--color-bg)',
                }}
              >
                Open current page
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}