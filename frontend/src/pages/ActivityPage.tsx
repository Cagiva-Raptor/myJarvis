import { useCallback, useEffect, useState } from 'react';
import { fetchActions, type LoggedAction } from '../lib/api';
import { useAppStore } from '../lib/store';

function formatTime(ts: number): string {
  const d = new Date(ts * 1000);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function short(value: string, max = 240): string {
  const text = (value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export default function ActivityPage() {
  const events = useAppStore((s) => s.agentEvents);
  const messages = useAppStore((s) => s.messages);
  const clear = useAppStore((s) => s.clearAgentEvents);
  const [actions, setActions] = useState<LoggedAction[]>([]);
  const [actionsError, setActionsError] = useState('');
  const [loading, setLoading] = useState(false);

  const loadActions = useCallback(async () => {
    setLoading(true);
    try {
      setActions(await fetchActions(100));
      setActionsError('');
    } catch (err) {
      setActionsError(err instanceof Error ? err.message : 'Could not load actions');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadActions();
    const timer = setInterval(() => void loadActions(), 5000);
    return () => clearInterval(timer);
  }, [loadActions]);

  return (
    <div className="flex-1 overflow-y-auto px-6 py-10">
      <div className="max-w-3xl mx-auto">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-lg font-semibold" style={{ color: 'var(--color-text)' }}>Activity</h1>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void loadActions()}
              disabled={loading}
              className="text-xs px-3 py-1 rounded-lg cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
            >
              {loading ? 'Refreshing…' : 'Refresh actions'}
            </button>
            <button
              onClick={clear}
              className="text-xs px-3 py-1 rounded-lg cursor-pointer"
              style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
            >
              Clear events
            </button>
          </div>
        </div>

        <section className="mb-8">
          <h2 className="text-sm font-semibold mb-1" style={{ color: 'var(--color-text)' }}>Actions</h2>
          <p className="text-xs mb-3" style={{ color: 'var(--color-text-tertiary)' }}>
            Every tool call Jarvis really ran, with secrets hidden. No row means no tool ran.
          </p>
          {actionsError && (
            <p className="text-xs mb-2" style={{ color: 'var(--color-error)' }}>{actionsError}</p>
          )}
          {actions.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>No actions yet.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {actions.map((a, i) => (
                <li
                  key={`${a.ts}-${i}`}
                  className="rounded-lg p-3 text-xs"
                  style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
                >
                  <div className="flex items-center justify-between gap-2 mb-1">
                    <span className="font-medium flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
                      <span
                        className="text-[10px] font-mono px-1.5 py-0.5 rounded"
                        style={{
                          color: a.success ? 'var(--color-success, #16a34a)' : 'var(--color-error)',
                          border: '1px solid currentColor',
                        }}
                      >
                        {a.success ? 'OK' : 'FAILED'}
                      </span>
                      {a.tool}
                    </span>
                    <span style={{ color: 'var(--color-text-tertiary)' }}>
                      {formatTime(a.ts)}
                      {a.latency_ms != null ? ` · ${Math.round(a.latency_ms)} ms` : ''}
                    </span>
                  </div>
                  {a.args && a.args !== '{}' && (
                    <div className="whitespace-pre-wrap break-words" style={{ color: 'var(--color-text-tertiary)' }}>
                      args: {short(a.args)}
                    </div>
                  )}
                  {a.result && (
                    <div className="whitespace-pre-wrap break-words mt-0.5" style={{ color: 'var(--color-text-secondary)' }}>
                      {short(a.result)}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="mb-8">
          <h2 className="text-sm font-semibold mb-3" style={{ color: 'var(--color-text)' }}>Agent events</h2>
          {events.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>No events yet.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {events.map((e, i) => (
                <li key={i} className="rounded-lg p-3 text-xs" style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-medium" style={{ color: 'var(--color-accent)' }}>{e.type}</span>
                    <span style={{ color: 'var(--color-text-tertiary)' }}>{new Date(e.timestamp).toLocaleTimeString()}</span>
                  </div>
                  <pre className="whitespace-pre-wrap break-words" style={{ color: 'var(--color-text-secondary)' }}>
                    {JSON.stringify(e.data, null, 1)}
                  </pre>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h2 className="text-sm font-semibold mb-3" style={{ color: 'var(--color-text)' }}>Session replies</h2>
          {messages.length === 0 ? (
            <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>No messages in this chat.</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {messages.map((m, i) => (
                <li key={i} className="rounded-lg p-3 text-xs" style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}>
                  <div className="font-medium mb-1" style={{ color: m.role === 'user' ? 'var(--color-text)' : 'var(--color-accent)' }}>
                    {m.role}
                  </div>
                  <div className="whitespace-pre-wrap break-words" style={{ color: 'var(--color-text-secondary)' }}>
                    {typeof m.content === 'string' ? m.content.slice(0, 500) : ''}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
