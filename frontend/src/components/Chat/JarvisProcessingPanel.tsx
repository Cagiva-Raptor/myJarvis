import { useEffect, useState } from 'react';
import { JarvisRing } from '../JarvisRing';

const STATUS_LINES = [
  'QUERY RECEIVED',
  'NEURAL CORE ENGAGED',
  'ACCESSING MEMORY BANKS',
  'COMPOSING RESPONSE',
];

const BAR_COUNT = 9;

interface Props {
  /** Live phase from the stream (e.g. "Calling gmail_search..."). */
  phase?: string;
}

/**
 * The moment between sending and the first token, styled like the iOS app's
 * boot HUD: a small arc reactor, cycling status lines and a live waveform.
 * Replaces the generic bouncing dots.
 */
export function JarvisProcessingPanel({ phase }: Props) {
  const [index, setIndex] = useState(0);
  // "Generating..." adds nothing over the cycling lines; tool phases do.
  const detail = phase && phase !== 'Generating...' ? phase : '';

  useEffect(() => {
    const id = setInterval(() => {
      setIndex((current) => (current + 1) % STATUS_LINES.length);
    }, 1100);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Jarvis is composing a response"
      className="flex items-center gap-4 px-4 py-3"
      style={{
        background: 'var(--color-accent-subtle)',
        border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
        borderRadius: 'var(--radius-lg)',
        minWidth: 'min(420px, 100%)',
      }}
    >
      <JarvisRing size={64} label="" state="listening" showStatus={false} />

      <div className="flex flex-col gap-1.5 min-w-0">
        <span
          className="font-mono text-[10px] tracking-[0.25em] uppercase"
          style={{ color: 'var(--color-accent)' }}
        >
          J.A.R.V.I.S. — Analysing
        </span>
        <span
          className="font-mono text-xs truncate"
          style={{ color: 'var(--color-text)' }}
          title={detail || STATUS_LINES[index]}
        >
          {detail || STATUS_LINES[index]}
        </span>
        <div className="flex items-end gap-[3px] h-3" aria-hidden="true">
          {Array.from({ length: BAR_COUNT }).map((_, i) => (
            <span
              key={i}
              className="jarvis-bar w-[3px] rounded-full"
              style={{
                background: 'var(--color-accent)',
                animationDelay: `${i * 90}ms`,
              }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
