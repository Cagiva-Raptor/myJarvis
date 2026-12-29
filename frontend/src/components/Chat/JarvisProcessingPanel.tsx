import { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import { JarvisRing } from '../JarvisRing';
import { agentColor, agentLabel, type AgentKind } from '../../lib/chat-telemetry';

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
  /** Which agent is handling the prompt: cloud or local Guardian. */
  agent?: AgentKind | null;
  /** Actual model handling the prompt (e.g. claude-haiku-5.5 or bonsai). */
  model?: string;
  /** Why Guardian/local was chosen (optional tooltip/detail). */
  reason?: string;
  /** Live reasoning/thinking text streamed by the model. */
  reasoning?: string;
  /** Stop the running prompt. */
  onStop?: () => void;
}

/**
 * The moment between sending and the first token, styled like the iOS app's
 * boot HUD: a small arc reactor, cycling status lines and a live waveform.
 * Replaces the generic bouncing dots.
 */
export function JarvisProcessingPanel({ phase, agent, model, reason, reasoning, onStop }: Props) {
  const [index, setIndex] = useState(0);
  // "Generating..." adds nothing over the cycling lines; tool phases do.
  const detail = phase && phase !== 'Generating...' ? phase : '';
  // Last non-empty line of the model's real thinking process.
  const lastThinkingLine = reasoning
    ? (reasoning.trim().split(/\n+/).filter(Boolean).pop() ?? '')
    : '';
  const kind: AgentKind = agent ?? 'cloud';
  const accent = agentColor(kind);

  useEffect(() => {
    if (lastThinkingLine) return;
    const id = setInterval(() => {
      setIndex((current) => (current + 1) % STATUS_LINES.length);
    }, 1100);
    return () => clearInterval(id);
  }, [lastThinkingLine]);

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Jarvis is composing a response"
      className="flex items-center gap-4 px-4 py-3"
      style={{
        background: 'var(--color-accent-subtle)',
        border: `1px solid color-mix(in srgb, ${accent} 45%, transparent)`,
        borderRadius: 'var(--radius-lg)',
        minWidth: 'min(420px, 100%)',
      }}
    >
      <JarvisRing size={64} label="" state="listening" showStatus={false} />

      <div className="flex flex-col gap-1.5 min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span
            className="font-mono text-[10px] tracking-[0.25em] uppercase"
            style={{ color: 'var(--color-accent)' }}
          >
            J.A.R.V.I.S. — Analysing
          </span>
          <span
            className="font-mono text-[9px] px-1.5 py-0.5 rounded border"
            style={{ color: accent, borderColor: accent }}
            title={reason}
          >
            {agentLabel(kind)}{model ? ` · ${model}` : ''}
          </span>
        </div>
        <span
          className="font-mono text-xs truncate"
          style={{ color: 'var(--color-text)' }}
          title={lastThinkingLine || detail || reason || STATUS_LINES[index]}
        >
          {lastThinkingLine || detail || STATUS_LINES[index]}
        </span>
        <div className="flex items-end gap-[3px] h-3" aria-hidden="true">
          {Array.from({ length: BAR_COUNT }).map((_, i) => (
            <span
              key={i}
              className="jarvis-bar w-[3px] rounded-full"
              style={{
                background: accent,
                animationDelay: `${i * 90}ms`,
              }}
            />
          ))}
        </div>
      </div>

      {onStop && (
        <button
          type="button"
          onClick={onStop}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[10px] font-mono tracking-wider cursor-pointer shrink-0"
          style={{
            background: 'var(--color-error)',
            color: 'var(--color-on-accent)',
            border: '1px solid var(--color-error)',
          }}
          title="Stop generating (Esc)"
        >
          <Square size={9} fill="currentColor" />
          STOPPEN
        </button>
      )}
    </div>
  );
}
