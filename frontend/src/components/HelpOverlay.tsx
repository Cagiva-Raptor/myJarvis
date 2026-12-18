import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export type ShortcutAction =
  | 'help'
  | 'chat'
  | 'mail'
  | 'dashboard'
  | 'data-sources'
  | 'agents'
  | 'settings'
  | 'tools'
  | 'logs'
  | 'model'
  | 'close'
  | 'orb-smaller'
  | 'orb-bigger'
  | 'camera-cal'
  | 'face-mesh';

type Row = { keys: string[]; label: string; note?: string; action?: ShortcutAction };

const NAV: Row[] = [
  { keys: ['H'], label: 'Help — this overview', action: 'help' },
  { keys: ['C'], label: 'Chat', action: 'chat' },
  { keys: ['E'], label: 'Email overview', action: 'mail' },
  { keys: ['D'], label: 'Dashboard', action: 'dashboard' },
  { keys: ['Shift', 'D'], label: 'Data sources', action: 'data-sources' },
  { keys: ['A'], label: 'Agents', action: 'agents' },
  { keys: ['Shift', 'S'], label: 'Settings', action: 'settings' },
  { keys: ['T'], label: 'Tools', action: 'tools' },
  { keys: ['L'], label: 'Logs', action: 'logs' },
];

const CHAT: Row[] = [
  { keys: ['M'], label: 'Model selector', action: 'model' },
  { keys: ['Ctrl', 'Space'], label: 'Hold to talk', note: 'release to send' },
  { keys: ['Esc'], label: 'Close this view or the 3D view', action: 'close' },
];

const VIEW: Row[] = [
  { keys: ['Alt', '−'], label: 'Smaller HUD orb', action: 'orb-smaller' },
  { keys: ['Alt', '+'], label: 'Bigger HUD orb', action: 'orb-bigger' },
  { keys: ['F'], label: 'Face mesh', action: 'face-mesh' },
];

// Short spoken commands handled directly by the screen agent (no model).
const VOICE: Row[] = [
  { keys: [], label: 'Scroll', note: 'scroll down / scroll omlaag' },
  { keys: [], label: 'Click', note: 'klik / dubbelklik / rechtsklik' },
  { keys: [], label: 'Open an app or link', note: 'open Safari' },
  { keys: [], label: 'Type text', note: 'typ "appeltaart"' },
  { keys: [], label: 'Keyboard shortcut', note: 'druk op cmd+t' },
  { keys: [], label: 'Tabs, zoom, find', note: 'volgende tab / inzoomen / zoek' },
];

function Key({ children }: { children: string }) {
  return (
    <kbd
      className="font-mono text-[11px] px-1.5 py-0.5 rounded-md"
      style={{
        background: 'var(--color-bg-tertiary)',
        border: '1px solid var(--color-border)',
        color: 'var(--color-text)',
      }}
    >
      {children}
    </kbd>
  );
}

function Group({ title, rows, onRun }: { title: string; rows: Row[]; onRun: (a: ShortcutAction) => void }) {
  return (
    <div>
      <div
        className="text-[10px] font-semibold uppercase tracking-[0.14em] mb-2"
        style={{ color: 'var(--color-text-tertiary)' }}
      >
        {title}
      </div>
      <div className="flex flex-col">
        {rows.map((row) => {
          const clickable = Boolean(row.action);
          const content = (
            <>
              <span className="text-sm text-left" style={{ color: 'var(--color-text-secondary)' }}>
                {row.label}
                {row.note && (
                  <span className="text-xs ml-1" style={{ color: 'var(--color-text-tertiary)' }}>
                    ({row.note})
                  </span>
                )}
              </span>
              <span className="flex items-center gap-1 shrink-0">
                {row.keys.map((k) => (
                  <Key key={k}>{k}</Key>
                ))}
              </span>
            </>
          );
          const className =
            'flex items-center justify-between gap-4 w-full px-2 py-1.5 rounded-md text-left transition-colors';
          return clickable ? (
            <button
              key={row.label + row.keys.join()}
              type="button"
              onClick={() => onRun(row.action as ShortcutAction)}
              className={className + ' cursor-pointer'}
              style={{ background: 'transparent', borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)' }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-tertiary)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            >
              {content}
            </button>
          ) : (
            <div
              key={row.label + row.keys.join()}
              className={className}
              style={{ borderBottom: '1px solid color-mix(in srgb, var(--color-border) 55%, transparent)' }}
            >
              {content}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function HelpOverlay({
  open,
  onClose,
  cameraEnabled,
  onRun,
}: {
  open: boolean;
  onClose: () => void;
  cameraEnabled: boolean;
  onRun: (action: ShortcutAction) => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const view = [...VIEW];
  if (cameraEnabled) {
    view.push({ keys: ['Alt', 'C'], label: 'Hand camera calibration', note: 'camera on', action: 'camera-cal' });
  }

  return (
    <div
      className="fixed inset-0 z-[80] flex items-start justify-center pt-[15vh]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Keyboard shortcuts"
    >
      <div className="fixed inset-0" style={{ background: 'rgba(0,0,0,0.5)' }} />

      <div
        className="relative w-full max-w-lg rounded-xl overflow-hidden"
        style={{
          background: 'var(--color-surface)',
          border: '1px solid var(--color-border)',
          boxShadow: 'var(--shadow-lg)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center gap-3 px-4 py-3"
          style={{ borderBottom: '1px solid var(--color-border)' }}
        >
          <div className="flex-1">
            <div className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>
              Keyboard shortcuts
            </div>
            <div className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              Click a row to run it. Shortcuts do not work inside a text field.
            </div>
          </div>
          <button
            ref={closeRef}
            onClick={onClose}
            aria-label="Close"
            className="p-1 rounded cursor-pointer"
            style={{ color: 'var(--color-text-tertiary)' }}
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-4 py-4 max-h-[60vh] overflow-y-auto flex flex-col gap-4">
          <Group title="Navigate" rows={NAV} onRun={onRun} />
          <Group title="Chat and speech" rows={CHAT} onRun={onRun} />
          <Group title="Voice commands" rows={VOICE} onRun={onRun} />
          <Group title="View" rows={view} onRun={onRun} />
        </div>
      </div>
    </div>
  );
}
