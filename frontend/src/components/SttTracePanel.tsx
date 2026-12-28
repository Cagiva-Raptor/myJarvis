import { useAppStore } from '../lib/store';

function Step({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex items-start gap-3 text-xs py-1">
      <span className="w-28 shrink-0" style={{ color: 'var(--color-text-tertiary)' }}>{label}</span>
      <span
        className="font-mono break-all"
        style={{ color: warn ? 'var(--color-error)' : 'var(--color-text)' }}
      >
        {value || '—'}
      </span>
    </div>
  );
}

export function SttTracePanel() {
  const trace = useAppStore((s) => s.sttTrace);
  const clear = () => useAppStore.setState({ sttTrace: [] });

  if (trace.length === 0) {
    return (
      <div className="text-xs px-1" style={{ color: 'var(--color-text-tertiary)' }}>
        Nog geen spraakopnames. Na een opname verschijnt hier per stap wat de STT hoorde en welke prompt verstuurd werd.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {[...trace].reverse().map((e) => (
        <div
          key={e.id}
          className="rounded-lg p-3"
          style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
        >
          <div className="flex items-center justify-between text-xs mb-1" style={{ color: 'var(--color-text-tertiary)' }}>
            <span>{new Date(e.time).toLocaleTimeString()} · {e.durationSeconds.toFixed(1)} s audio</span>
            <span className="flex gap-2">
              {e.cyrillic && <span style={{ color: 'var(--color-error)' }}>Cyrillisch</span>}
              {e.instant && <span style={{ color: 'var(--color-accent)' }}>instant-commando</span>}
            </span>
          </div>
          <Step label="1 · STT ruw" value={e.rawText} warn={e.cyrillic} />
          <Step label="2 · taalhint" value={e.hint ?? 'geen (auto)'} />
          <Step label="3 · STT-taal" value={e.detectedLanguage ?? 'onbekend'} />
          <Step label="4 · prompt" value={e.prompt ?? (e.instant ? '(niet verstuurd)' : 'nog niet verstuurd')} />
        </div>
      ))}
      <button
        type="button"
        onClick={clear}
        className="text-xs px-3 py-1 rounded-lg"
        style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
      >
        Wis spoor
      </button>
    </div>
  );
}
