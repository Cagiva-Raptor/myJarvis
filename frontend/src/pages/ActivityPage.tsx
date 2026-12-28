import { useAppStore } from '../lib/store';

export default function ActivityPage() {
  const events = useAppStore((s) => s.agentEvents);
  const messages = useAppStore((s) => s.messages);
  const clear = useAppStore((s) => s.clearAgentEvents);

  return (
    <div className="flex-1 overflow-y-auto px-6 py-10">
      <div className="max-w-3xl mx-auto">
        <div className="flex items-center justify-between mb-6">
          <h1 className="text-lg font-semibold" style={{ color: 'var(--color-text)' }}>Activity</h1>
          <button
            onClick={clear}
            className="text-xs px-3 py-1 rounded-lg cursor-pointer"
            style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
          >
            Clear events
          </button>
        </div>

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
