import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { Bell, CheckCircle, ChevronDown, ChevronUp, Clock, XCircle, Cctv } from 'lucide-react';
import { approveAction, denyAction, fetchPendingApprovals } from '../lib/api';
import { CHROME_Z_INDEX } from '../lib/zIndex';
import { HandCameraIndicator } from './HandCameraIndicator';
import { FaceCameraIndicator } from './FaceCameraIndicator';
import type { PendingApproval } from '../lib/api';

const TIER_STYLES: Record<string, { label: string; color: string; bg: string }> = {
  trivial: { label: 'Trivial', color: 'var(--color-text-secondary)', bg: 'color-mix(in srgb, var(--color-text-secondary) 10%, transparent)' },
  low:     { label: 'Low',     color: '#3b82f6',                    bg: 'rgba(59,130,246,0.12)' },
  medium:  { label: 'Medium',  color: 'var(--color-warning)',       bg: 'color-mix(in srgb, var(--color-warning) 12%, transparent)' },
  high:    { label: 'High',    color: 'var(--color-error)',         bg: 'color-mix(in srgb, var(--color-error) 12%, transparent)' },
};

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function ApprovalBell() {
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [processing, setProcessing] = useState<Record<string, boolean>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [scopeMenu, setScopeMenu] = useState<string | null>(null);
  const [scopeMenuRect, setScopeMenuRect] = useState<{ top: number; left: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const scopeMenuRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setApprovals(await fetchPendingApprovals());
    } catch {
      // backend may not be running yet
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 10000);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (containerRef.current && containerRef.current.contains(target)) return;
      if (scopeMenuRef.current && scopeMenuRef.current.contains(target)) return;
      setOpen(false);
      setScopeMenu(null);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [open]);

  const afterDecision = async (id: string) => {
    setReasons(r => {
      const next = { ...r };
      delete next[id];
      return next;
    });
    try {
      const next = await fetchPendingApprovals();
      setApprovals(next);
      if (next.length === 0) setOpen(false);
    } catch {
      setApprovals(prev => {
        const next = prev.filter(a => a.id !== id);
        if (next.length === 0) setOpen(false);
        return next;
      });
    }
  };

  const handleApprove = async (id: string, scope: string = 'once', reason?: string) => {
    setProcessing(p => ({ ...p, [id]: true }));
    setScopeMenu(null);
    setScopeMenuRect(null);
    try {
      const result = await approveAction(id, scope, reason ?? reasons[id]);
      if (result?.remembered?.label) {
        setNotice(`Remembered: ${result.remembered.label}`);
        window.setTimeout(() => setNotice(null), 4000);
      } else {
        setNotice('Approved');
        window.setTimeout(() => setNotice(null), 2000);
      }
      await afterDecision(id);
    } catch (e: any) {
      const msg = e?.message || 'Approve failed';
      setNotice(`Error: ${msg}`);
      window.setTimeout(() => setNotice(null), 5000);
    } finally {
      setProcessing(p => ({ ...p, [id]: false }));
    }
  };

  const handleDeny = async (id: string) => {
    setProcessing(p => ({ ...p, [id]: true }));
    try {
      await denyAction(id, reasons[id]);
      await afterDecision(id);
    } catch (e: any) {
      const msg = e?.message || 'Deny failed';
      setNotice(`Error: ${msg}`);
      window.setTimeout(() => setNotice(null), 5000);
    } finally {
      setProcessing(p => ({ ...p, [id]: false }));
    }
  };

  const count = approvals.length;

  // ITACHI-style keyboard shortcuts: Y approves the first pending, N denies it.
  useEffect(() => {
    if (count === 0) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (e.key === 'y' || e.key === 'Y') {
        e.preventDefault();
        void handleApprove(approvals[0].id);
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        void handleDeny(approvals[0].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [count, approvals]);

  return (
    <div
      ref={containerRef}
      className="fixed top-2 right-3 flex items-center gap-1"
      style={{ zIndex: open ? 1000 : CHROME_Z_INDEX }}
    >
      <button
        onClick={() => navigate('/cameras')}
        className="p-2 rounded-lg transition-colors cursor-pointer"
        title="Cameras"
        aria-label="Open the cameras view"
        style={{ color: 'var(--color-text-secondary)' }}
      >
        <Cctv size={17} />
      </button>
      <HandCameraIndicator />
      <FaceCameraIndicator />
      <button
        onClick={() => setOpen(o => !o)}
        className="relative p-2 rounded-lg transition-colors cursor-pointer"
        title="Agent approvals"
        style={{
          color: count > 0 ? 'var(--color-text)' : 'var(--color-text-secondary)',
          background: open
            ? 'var(--color-bg-tertiary)'
            : count > 0
            ? 'color-mix(in srgb, #c2410c 10%, transparent)'
            : 'transparent',
        }}
      >
        <Bell size={17} />
        {count > 0 && (
          <span
            className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 flex items-center justify-center rounded-full text-[10px] font-bold px-1 leading-none"
            style={{ background: '#c2410c', color: '#fff' }}
          >
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>

      {open && (
        <div
          className="absolute right-0 top-full mt-1 rounded-xl shadow-2xl overflow-hidden flex flex-col"
          style={{
            width: '340px',
            maxHeight: '500px',
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
          }}
        >
          <div
            className="flex items-center justify-between px-4 py-3 shrink-0"
            style={{ borderBottom: '1px solid var(--color-border)' }}
          >
            <div className="flex items-center gap-2">
              <Bell size={13} style={{ color: 'var(--color-accent)' }} />
              <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
                Agent Approvals
              </span>
            </div>
            {count > 0 && (
              <span
                className="text-[11px] font-medium px-2 py-0.5 rounded-full"
                style={{
                  background: 'color-mix(in srgb, #c2410c 14%, transparent)',
                  color: '#ea580c',
                }}
              >
                {count} pending
              </span>
            )}
          </div>

          {notice && (
            <div
              className="px-4 py-2 text-[11px] shrink-0"
              style={{
                color: notice.startsWith('Error') ? 'var(--color-error)' : 'var(--color-success)',
                background: notice.startsWith('Error')
                  ? 'color-mix(in srgb, var(--color-error) 8%, transparent)'
                  : 'color-mix(in srgb, var(--color-success) 8%, transparent)',
                borderBottom: '1px solid var(--color-border)',
              }}
            >
              {notice}
            </div>
          )}

          <div className="overflow-y-auto flex-1">
            {count === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 gap-2">
                <CheckCircle size={26} style={{ color: 'var(--color-text-secondary)', opacity: 0.35 }} />
                <span className="text-sm" style={{ color: 'var(--color-text-secondary)' }}>
                  No pending approvals
                </span>
              </div>
            ) : (
              approvals.map((action, idx) => {
                const tier = TIER_STYLES[action.tier] ?? TIER_STYLES.medium;
                const isExpanded = !!expanded[action.id];
                const isLoading = !!processing[action.id];
                const hasPayload = Object.keys(action.payload ?? {}).length > 0;
                const alwaysScopes = (action.scopes ?? []).filter(s => s.kind !== 'once');

                return (
                  <div
                    key={action.id}
                    className="px-4 py-3"
                    style={{
                      borderBottom: idx < count - 1 ? '1px solid var(--color-border)' : 'none',
                    }}
                  >
                    <div className="flex items-center justify-between mb-1.5">
                      <span
                        className="text-[11px] font-mono font-semibold"
                        style={{ color: 'var(--color-accent)' }}
                      >
                        {action.action_type}
                      </span>
                      <div className="flex items-center gap-2">
                        <span
                          className="text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded"
                          style={{ background: tier.bg, color: tier.color }}
                        >
                          {tier.label}
                        </span>
                        <span
                          className="text-[10px] flex items-center gap-0.5"
                          style={{ color: 'var(--color-text-secondary)' }}
                        >
                          <Clock size={9} />
                          {timeAgo(action.created_at)}
                        </span>
                      </div>
                    </div>

                    <p
                      className="text-[13px] mb-2.5 leading-snug"
                      style={{ color: 'var(--color-text)' }}
                    >
                      {action.description}
                    </p>

                    {hasPayload && (
                      <button
                        className="flex items-center gap-1 text-[11px] mb-2 cursor-pointer"
                        style={{ color: 'var(--color-text-secondary)' }}
                        onClick={() =>
                          setExpanded(e => ({ ...e, [action.id]: !e[action.id] }))
                        }
                      >
                        {isExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                        {isExpanded ? 'Hide details' : 'View details'}
                      </button>
                    )}

                    {isExpanded && (
                      <pre
                        className="text-[10px] rounded-lg p-2.5 mb-2.5 overflow-x-auto"
                        style={{
                          background: 'var(--color-bg-tertiary)',
                          color: 'var(--color-text-secondary)',
                          fontFamily: 'monospace',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-all',
                          lineHeight: '1.5',
                        }}
                      >
                        {JSON.stringify(action.payload, null, 2)}
                      </pre>
                    )}

                    <input
                      type="text"
                      value={reasons[action.id] ?? ''}
                      onChange={(e) => setReasons(r => ({ ...r, [action.id]: e.target.value }))}
                      onKeyDown={(e) => e.stopPropagation()}
                      placeholder="Reason (optional): why approve or deny?"
                      aria-label="Reason for this decision"
                      className="w-full text-[11px] rounded-lg px-2.5 py-1.5 mb-2 outline-none"
                      style={{
                        background: 'var(--color-input-bg)',
                        color: 'var(--color-text)',
                        border: '1px solid var(--color-border)',
                      }}
                    />

                    <div className="relative flex gap-2">
                      <button
                        onClick={() => handleApprove(action.id)}
                        disabled={isLoading}
                        className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-semibold transition-opacity cursor-pointer disabled:opacity-40"
                        style={{
                          background: 'color-mix(in srgb, var(--color-success) 12%, transparent)',
                          color: 'var(--color-success)',
                          border: '1px solid color-mix(in srgb, var(--color-success) 22%, transparent)',
                        }}
                      >
                        <CheckCircle size={12} />
                        Approve
                      </button>
                      {alwaysScopes.length > 0 && (
                        <button
                          onClick={(e) => {
                            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                            setScopeMenuRect({ top: rect.bottom + 4, left: rect.left });
                            setScopeMenu(scopeMenu === action.id ? null : action.id);
                          }}
                          disabled={isLoading}
                          title="Approve always…"
                          aria-label="Approve always"
                          className="px-2 flex items-center justify-center rounded-lg cursor-pointer disabled:opacity-40"
                          style={{
                            background: 'color-mix(in srgb, var(--color-success) 8%, transparent)',
                            color: 'var(--color-success)',
                            border: '1px solid color-mix(in srgb, var(--color-success) 22%, transparent)',
                          }}
                        >
                          <ChevronDown size={12} />
                        </button>
                      )}
                      <button
                        onClick={() => handleDeny(action.id)}
                        disabled={isLoading}
                        className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-lg text-xs font-semibold transition-opacity cursor-pointer disabled:opacity-40"
                        style={{
                          background: 'color-mix(in srgb, var(--color-error) 12%, transparent)',
                          color: 'var(--color-error)',
                          border: '1px solid color-mix(in srgb, var(--color-error) 22%, transparent)',
                        }}
                      >
                        <XCircle size={12} />
                        Deny
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {scopeMenu && scopeMenuRect && createPortal(
        <div
          ref={scopeMenuRef}
          className="rounded-xl shadow-2xl overflow-hidden"
          style={{
            position: 'fixed',
            top: scopeMenuRect.top,
            left: scopeMenuRect.left,
            width: '300px',
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            zIndex: 9999,
          }}
        >
          <div
            className="px-3 py-2 text-[11px] font-semibold"
            style={{
              color: 'var(--color-text-secondary)',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            Approve always?
          </div>
          {approvals
            .find(a => a.id === scopeMenu)
            ?.scopes?.filter(s => s.kind !== 'once')
            .map(scope => (
              <button
                key={`${scope.kind}:${scope.value ?? '*'}`}
                onClick={() => handleApprove(scopeMenu, scope.kind, reasons[scopeMenu])}
                className="block w-full text-left px-3 py-2 text-[12px] cursor-pointer hover:opacity-80"
                style={{ color: 'var(--color-text)' }}
              >
                {scope.label}
              </button>
            ))}
        </div>,
        document.body,
      )}
    </div>
  );
}