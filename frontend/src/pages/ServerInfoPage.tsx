import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ArrowDown, ArrowLeft, ArrowUp, Cpu, Info, MemoryStick, RefreshCw, Skull, X } from 'lucide-react';
import {
  fetchServerProcess,
  fetchServerStats,
  killServerProcess,
  type ServerProcessDetail,
  type ServerStats,
} from '../lib/api';

const HISTORY_LENGTH = 60;
const POLL_MS = 2000;

type SortKey = 'pid' | 'user' | 'cpu' | 'mem' | 'rss' | 'command';
type SortDir = 'asc' | 'desc';

const NUMERIC_SORT: Record<SortKey, boolean> = {
  pid: true,
  user: false,
  cpu: true,
  mem: true,
  rss: true,
  command: false,
};

function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatUptime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}u`;
  if (hours > 0) return `${hours}u ${minutes}m`;
  return `${minutes}m`;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function HistoryChart({
  values,
  color,
  max = 100,
}: {
  values: number[];
  color: string;
  max?: number;
}) {
  const points = values.length;
  const coords = values
    .map((v, i) => {
      const x = points <= 1 ? 100 : (i / (points - 1)) * 100;
      const y = 100 - (clampPct(v) / max) * 100;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  const area = points > 1 ? `0,100 ${coords} 100,100` : '';
  return (
    <svg
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      className="w-full h-24 block"
      style={{ background: 'var(--color-bg-secondary)', borderRadius: 8 }}
    >
      {[25, 50, 75].map((y) => (
        <line
          key={y}
          x1="0"
          x2="100"
          y1={y}
          y2={y}
          stroke="var(--color-border)"
          strokeWidth="0.4"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {points > 1 && <polygon points={area} fill={color} opacity={0.18} />}
      {points > 1 && (
        <polyline
          points={coords}
          fill="none"
          stroke={color}
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

function MeterCell({ pct, color }: { pct: number; color: string }) {
  const width = clampPct(pct);
  return (
    <div className="relative flex items-center justify-end h-5 min-w-[64px] overflow-hidden rounded px-1.5">
      <div
        className="absolute left-0 top-0 bottom-0"
        style={{ width: `${width}%`, background: color, opacity: 0.28 }}
      />
      <span className="relative tabular-nums">{pct.toFixed(1)}</span>
    </div>
  );
}

export function ServerInfoPage() {
  const [stats, setStats] = useState<ServerStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ cpu: number[]; mem: number[] }>({ cpu: [], mem: [] });
  const [sortKey, setSortKey] = useState<SortKey>('mem');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [detail, setDetail] = useState<ServerProcessDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);
  const [killing, setKilling] = useState(false);
  const [killError, setKillError] = useState<string | null>(null);

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(NUMERIC_SORT[key] ? 'desc' : 'asc');
    }
  };
  const aliveRef = useRef(true);

  const load = () => {
    fetchServerStats()
      .then((next) => {
        if (!aliveRef.current) return;
        setStats(next);
        setError(next.available ? null : next.reason || 'Server stats are not available.');
        if (next.available) {
          const cpu = typeof next.cpu_pct === 'number' ? next.cpu_pct : 0;
          const mem = typeof next.mem_pct === 'number' ? next.mem_pct : 0;
          setHistory((prev) => ({
            cpu: [...prev.cpu, cpu].slice(-HISTORY_LENGTH),
            mem: [...prev.mem, mem].slice(-HISTORY_LENGTH),
          }));
        }
      })
      .catch((e) => {
        if (!aliveRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  };

  useEffect(() => {
    aliveRef.current = true;
    load();
    const interval = window.setInterval(load, POLL_MS);
    return () => {
      aliveRef.current = false;
      window.clearInterval(interval);
    };
  }, []);

  const openProcess = (pid: number) => {
    setSelectedPid(pid);
    setDetail(null);
    setDetailError(null);
    setConfirmKill(false);
    setKillError(null);
    setDetailLoading(true);
    fetchServerProcess(pid)
      .then((next) => {
        if (!aliveRef.current) return;
        setDetail(next);
      })
      .catch((e) => {
        if (!aliveRef.current) return;
        setDetailError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (aliveRef.current) setDetailLoading(false);
      });
  };

  const closeProcess = () => {
    setSelectedPid(null);
    setDetail(null);
    setDetailError(null);
    setConfirmKill(false);
    setKillError(null);
    setKilling(false);
  };

  const handleKill = () => {
    if (selectedPid == null) return;
    setKilling(true);
    setKillError(null);
    killServerProcess(selectedPid)
      .then(() => {
        closeProcess();
        load();
      })
      .catch((e) => {
        setKillError(e instanceof Error ? e.message : String(e));
        setKilling(false);
      });
  };

  const processes = useMemo(() => {
    const list = [...(stats?.processes ?? [])];
    const dir = sortDir === 'desc' ? -1 : 1;
    const value = (p: (typeof list)[number]): number | string => {
      switch (sortKey) {
        case 'pid':
          return p.pid;
        case 'user':
          return p.user.toLowerCase();
        case 'cpu':
          return p.cpu_pct;
        case 'mem':
          return p.mem_pct;
        case 'rss':
          return p.rss_bytes;
        case 'command':
          return p.command.toLowerCase();
      }
    };
    list.sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      const cmp =
        typeof va === 'number' && typeof vb === 'number'
          ? va - vb
          : String(va).localeCompare(String(vb));
      const primary = cmp * dir;
      if (primary !== 0) return primary;
      return sortKey === 'mem' || sortKey === 'rss'
        ? b.rss_bytes - a.rss_bytes || b.mem_pct - a.mem_pct
        : b.mem_pct - a.mem_pct || b.rss_bytes - a.rss_bytes;
    });
    return list;
  }, [stats, sortKey, sortDir]);

  const cpuPct = clampPct(stats?.cpu_pct ?? 0);
  const memPct = clampPct(stats?.mem_pct ?? 0);

  return (
    <div className="flex-1 flex flex-col overflow-hidden px-6 py-10">
      <div className="max-w-4xl mx-auto w-full flex flex-col flex-1 overflow-hidden">
        <header className="mb-4 shrink-0">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Link
                to="/settings"
                className="inline-flex items-center gap-1 text-xs rounded-lg px-2 py-1"
                style={{
                  color: 'var(--color-text-secondary)',
                  border: '1px solid var(--color-border)',
                  background: 'var(--color-bg-secondary)',
                }}
              >
                <ArrowLeft size={12} /> Settings
              </Link>
              <h1 className="text-lg font-semibold flex items-center gap-2" style={{ color: 'var(--color-text)' }}>
                <Info size={16} style={{ color: 'var(--color-accent)' }} />
                Server
              </h1>
            </div>
            <div className="flex items-center gap-2">
              {stats?.hostname && (
                <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                  {stats.hostname}
                </span>
              )}
              <button
                onClick={load}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
          </div>
          <p className="text-sm mt-2 max-w-2xl" style={{ color: 'var(--color-text-secondary)' }}>
            Live CPU, memory and the busiest processes on the machine that runs Jarvis.
          </p>
        </header>

        {error && (
          <div
            className="mb-3 text-xs rounded-lg px-3 py-2 shrink-0"
            style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-error, var(--color-text-secondary))', border: '1px solid var(--color-border)' }}
          >
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4 shrink-0">
          <section
            className="rounded-xl p-4"
            style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
          >
            <div className="flex items-center justify-between mb-1">
              <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--color-text-secondary)' }}>
                <Cpu size={13} /> CPU
              </span>
              <span className="text-xl font-semibold tabular-nums" style={{ color: 'var(--color-text)' }}>
                {cpuPct.toFixed(1)}%
              </span>
            </div>
            <HistoryChart values={history.cpu} color="var(--color-accent)" />
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] mt-2" style={{ color: 'var(--color-text-tertiary)' }}>
              <span>{stats?.cpu_count ?? '—'} cores</span>
              <span>load {stats?.load_avg?.length ? stats.load_avg.join(' / ') : '—'}</span>
              <span>uptime {formatUptime(stats?.uptime_seconds)}</span>
            </div>
          </section>

          <section
            className="rounded-xl p-4"
            style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
          >
            <div className="flex items-center justify-between mb-1">
              <span className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--color-text-secondary)' }}>
                <MemoryStick size={13} /> Memory
              </span>
              <span className="text-xl font-semibold tabular-nums" style={{ color: 'var(--color-text)' }}>
                {memPct.toFixed(1)}%
              </span>
            </div>
            <HistoryChart values={history.mem} color="var(--color-accent-purple, #a78bfa)" />
            <div className="mt-2 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--color-bg-secondary)' }}>
              <div
                className="h-full rounded-full"
                style={{ width: `${memPct}%`, background: 'var(--color-accent-purple, #a78bfa)' }}
              />
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] mt-2" style={{ color: 'var(--color-text-tertiary)' }}>
              <span>
                {formatBytes(stats?.mem_used_bytes)} / {formatBytes(stats?.mem_total_bytes)}
              </span>
              <span>swap {formatBytes(stats?.swap_used_bytes)} / {formatBytes(stats?.swap_total_bytes)}</span>
            </div>
          </section>
        </div>

        <section
          className="rounded-xl flex flex-col flex-1 min-h-0 overflow-hidden"
          style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        >
          <div
            className="flex items-center justify-between px-3 py-2 shrink-0"
            style={{ borderBottom: '1px solid var(--color-border)' }}
          >
            <span className="text-xs font-medium" style={{ color: 'var(--color-text-secondary)' }}>
              Top processes
            </span>
            <span className="text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
              Click a column to sort
            </span>
          </div>
          <div className="flex-1 overflow-y-auto min-h-0">
            <table className="w-full table-fixed text-[11px] font-mono border-collapse">
              <thead className="sticky top-0" style={{ background: 'var(--color-surface)' }}>
                <tr style={{ color: 'var(--color-text-tertiary)' }}>
                  {(
                    [
                      { key: 'pid', label: 'PID', align: 'text-left', pad: 'px-3', w: 'w-[64px]' },
                      { key: 'user', label: 'USER', align: 'text-left', pad: 'px-2', w: 'w-[84px]' },
                      { key: 'cpu', label: 'CPU % (machine)', align: 'text-right', pad: 'px-2', w: 'w-[150px]' },
                      { key: 'mem', label: 'MEM%', align: 'text-right', pad: 'px-2', w: 'w-[150px]' },
                      { key: 'rss', label: 'RSS', align: 'text-right', pad: 'px-2', w: 'w-[80px]' },
                      { key: 'command', label: 'COMMAND', align: 'text-left', pad: 'px-2', w: '' },
                    ] as const
                  ).map((col) => {
                    const active = sortKey === col.key;
                    return (
                      <th key={col.key} className={`${col.align} ${col.w} font-medium ${col.pad} py-1.5`}>
                        <button
                          type="button"
                          onClick={() => toggleSort(col.key)}
                          className={`inline-flex items-center gap-0.5 cursor-pointer select-none font-medium ${
                            col.align === 'text-right' ? 'flex-row-reverse' : ''
                          }`}
                          style={{ color: active ? 'var(--color-accent)' : 'inherit' }}
                          title={`Sort by ${col.label}`}
                        >
                          {col.label}
                          {active &&
                            (sortDir === 'desc' ? <ArrowDown size={10} /> : <ArrowUp size={10} />)}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {processes.map((p) => (
                  <tr
                    key={`${p.pid}-${p.command}`}
                    onClick={() => openProcess(p.pid)}
                    className="cursor-pointer"
                    style={{
                      borderTop: '1px solid var(--color-border)',
                      background: selectedPid === p.pid ? 'var(--color-accent-subtle)' : undefined,
                    }}
                  >
                    <td className="px-3 py-1 tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>{p.pid}</td>
                    <td className="px-2 py-1 truncate max-w-[110px]" style={{ color: 'var(--color-text-tertiary)' }}>{p.user}</td>
                    <td className="px-1 py-0.5">
                      <MeterCell pct={p.cpu_pct} color="var(--color-accent)" />
                    </td>
                    <td className="px-1 py-0.5">
                      <MeterCell pct={p.mem_pct} color="var(--color-accent-secondary, #38bdf8)" />
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums whitespace-nowrap" style={{ color: 'var(--color-text-secondary)' }}>
                      {formatBytes(p.rss_bytes)}
                    </td>
                    <td
                      className="px-2 py-1 truncate max-w-0 w-full"
                      style={{ color: 'var(--color-text)' }}
                      title={p.command}
                    >
                      {p.command}
                    </td>
                  </tr>
                ))}
                {!processes.length && (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center font-sans text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                      {stats ? 'No processes found.' : 'Loading…'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {selectedPid != null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.55)' }}
          onClick={closeProcess}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="rounded-xl w-full max-w-lg max-h-[85vh] overflow-y-auto p-4"
            style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 mb-3">
              <h2 className="text-sm font-semibold truncate" style={{ color: 'var(--color-text)' }}>
                {detail?.name || `Process ${selectedPid}`}
                <span className="ml-2 font-mono text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                  PID {selectedPid}
                </span>
              </h2>
              <button
                type="button"
                onClick={closeProcess}
                className="p-1 rounded cursor-pointer"
                style={{ color: 'var(--color-text-tertiary)' }}
                title="Close"
              >
                <X size={16} />
              </button>
            </div>

            {detailLoading && (
              <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Loading…</p>
            )}
            {detailError && (
              <p className="text-xs" style={{ color: 'var(--color-error, var(--color-text-secondary))' }}>
                {detailError}
              </p>
            )}
            {detail && (
              <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1.5 text-[11px] font-mono">
                {(
                  [
                    ['USER', detail.user],
                    ['STATUS', detail.status],
                    ['CPU%', detail.cpu_pct.toFixed(1)],
                    ['MEM%', `${detail.mem_pct.toFixed(1)} (${formatBytes(detail.rss_bytes)})`],
                    ['VIRTUAL', formatBytes(detail.vms_bytes)],
                    ['THREADS', String(detail.threads)],
                    ['NICE', String(detail.nice)],
                    ['OPEN FILES', detail.open_files == null ? '—' : String(detail.open_files)],
                    ['PARENT', detail.ppid > 0 ? `${detail.ppid} ${detail.parent_name}` : '—'],
                    ['STARTED', new Date(detail.create_time * 1000).toLocaleString()],
                    ['UPTIME', formatUptime(detail.uptime_seconds)],
                    ['EXE', detail.exe || '—'],
                    ['CWD', detail.cwd || '—'],
                    ['COMMAND', detail.command || '—'],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="contents">
                    <dt style={{ color: 'var(--color-text-tertiary)' }}>{label}</dt>
                    <dd className="break-all whitespace-pre-wrap" style={{ color: 'var(--color-text)' }}>
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}

            {detail && !detail.own_server && (
              <div className="mt-4 flex items-center justify-end gap-2">
                {killError && (
                  <span className="text-[11px] mr-auto" style={{ color: 'var(--color-error, var(--color-text-secondary))' }}>
                    {killError}
                  </span>
                )}
                {!confirmKill ? (
                  <button
                    type="button"
                    onClick={() => setConfirmKill(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
                    style={{
                      background: 'var(--color-bg-secondary)',
                      color: 'var(--color-error, #ef4444)',
                      border: '1px solid var(--color-border)',
                    }}
                  >
                    <Skull size={12} /> Kill process
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirmKill(false)}
                      disabled={killing}
                      className="px-3 py-1.5 rounded-lg text-xs cursor-pointer"
                      style={{
                        background: 'var(--color-bg-secondary)',
                        color: 'var(--color-text-secondary)',
                        border: '1px solid var(--color-border)',
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleKill}
                      disabled={killing}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-60"
                      style={{ background: '#dc2626', color: '#fff', border: '1px solid #dc2626' }}
                    >
                      <Skull size={12} /> {killing ? 'Killing…' : 'Confirm hard kill (SIGKILL)'}
                    </button>
                  </>
                )}
              </div>
            )}
            {detail?.own_server && (
              <p className="mt-4 text-[11px]" style={{ color: 'var(--color-text-tertiary)' }}>
                This is the Jarvis server itself. It cannot be killed from here.
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
