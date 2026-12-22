import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';

/**
 * The model's reasoning in a read-only textarea. Collapsed it is one line high;
 * the arrow opens it. While the model is still thinking it follows the newest text.
 */
export function ReasoningBox({ text, live }: { text: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (live && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text, live]);

  return (
    <div
      className="mb-2 rounded-md"
      style={{ border: '1px solid var(--color-border)', background: 'var(--color-bg-secondary)' }}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="w-full flex items-center gap-1.5 px-2 py-1 cursor-pointer font-mono text-[10px] tracking-[0.15em] uppercase"
        style={{ color: 'var(--color-text-tertiary)' }}
      >
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        Reasoning{live ? ' — thinking…' : ''}
      </button>
      <textarea
        ref={ref}
        readOnly
        rows={open ? 14 : 1}
        value={text}
        className="w-full resize-none bg-transparent outline-none font-mono text-[11px] px-2 pb-1.5"
        style={{ color: 'var(--color-text-secondary)', lineHeight: 1.4 }}
      />
    </div>
  );
}
