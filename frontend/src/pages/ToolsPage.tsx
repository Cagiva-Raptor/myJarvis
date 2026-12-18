import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { ArrowLeft, RefreshCw, Search, Wrench } from 'lucide-react';
import { fetchAvailableTools, type ToolInfo } from '../lib/api';

export function ToolsPage() {
  const [tools, setTools] = useState<ToolInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [only, setOnly] = useState<'all' | 'on' | 'off'>('all');

  const load = () => {
    setLoading(true);
    setError(null);
    fetchAvailableTools()
      .then((list) => setTools(list))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tools) {
      const key = t.category || 'other';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [tools]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tools
      .filter((t) => {
        if (category !== 'all' && (t.category || 'other') !== category) return false;
        if (only === 'on' && !t.configured) return false;
        if (only === 'off' && t.configured) return false;
        if (!q) return true;
        return (
          t.name.toLowerCase().includes(q) ||
          t.description.toLowerCase().includes(q) ||
          (t.category || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const cat = (a.category || 'other').localeCompare(b.category || 'other');
        return cat !== 0 ? cat : a.name.localeCompare(b.name);
      });
  }, [tools, query, category, only]);

  const configuredCount = tools.filter((t) => t.configured).length;
  const grouped = useMemo(() => {
    const map = new Map<string, ToolInfo[]>();
    for (const t of filtered) {
      const key = t.category || 'other';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(t);
    }
    return Array.from(map.entries());
  }, [filtered]);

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
                <Wrench size={16} style={{ color: 'var(--color-accent)' }} />
                Tools
              </h1>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                {tools.length} tools · {configuredCount} configured
              </span>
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
            Every tool Jarvis can call. Press T anywhere to open this view.
          </p>
        </header>

        <div className="flex flex-wrap items-center gap-2 mb-3 shrink-0">
          <div
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg flex-1 min-w-[200px]"
            style={{ background: 'var(--color-input-bg)', border: '1px solid var(--color-border)' }}
          >
            <Search size={13} style={{ color: 'var(--color-text-tertiary)' }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search tools…"
              className="bg-transparent outline-none text-xs flex-1"
              style={{ color: 'var(--color-text)' }}
            />
          </div>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="text-xs rounded-lg px-2 py-1.5 outline-none cursor-pointer"
            style={{
              background: 'var(--color-input-bg)',
              color: 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          >
            <option value="all">All categories</option>
            {categories.map(([name, count]) => (
              <option key={name} value={name}>
                {name} ({count})
              </option>
            ))}
          </select>
          <div className="flex rounded-lg overflow-hidden" style={{ border: '1px solid var(--color-border)' }}>
            {(['all', 'on', 'off'] as const).map((value) => (
              <button
                key={value}
                onClick={() => setOnly(value)}
                className="px-2.5 py-1.5 text-xs cursor-pointer"
                style={{
                  background: only === value ? 'var(--color-accent-subtle)' : 'var(--color-bg-secondary)',
                  color: only === value ? 'var(--color-accent)' : 'var(--color-text-secondary)',
                }}
              >
                {value === 'all' ? 'All' : value === 'on' ? 'Configured' : 'Not configured'}
              </button>
            ))}
          </div>
        </div>

        <div
          className="flex-1 overflow-y-auto rounded-xl p-4"
          style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
        >
          {loading && (
            <div className="text-center py-12 text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              Loading tools…
            </div>
          )}
          {!loading && error && (
            <div className="text-center py-12 text-xs" style={{ color: 'var(--color-error)' }}>
              Could not load tools: {error}
            </div>
          )}
          {!loading && !error && filtered.length === 0 && (
            <div className="text-center py-12 text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              No tools match this filter.
            </div>
          )}
          {!loading && !error && grouped.map(([cat, list]) => (
            <div key={cat} className="mb-5 last:mb-0">
              <div
                className="text-[10px] font-semibold uppercase tracking-[0.14em] mb-2"
                style={{ color: 'var(--color-text-tertiary)' }}
              >
                {cat} · {list.length}
              </div>
              <div className="flex flex-col gap-1.5">
                {list.map((tool) => (
                  <div
                    key={tool.name}
                    className="rounded-lg px-3 py-2"
                    style={{
                      background: 'var(--color-bg-secondary)',
                      border: '1px solid var(--color-border)',
                      opacity: tool.configured ? 1 : 0.65,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="font-mono text-xs font-semibold"
                        style={{ color: 'var(--color-accent)' }}
                      >
                        {tool.name}
                      </span>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded"
                        style={{
                          background: tool.configured
                            ? 'color-mix(in srgb, var(--color-success) 15%, transparent)'
                            : 'color-mix(in srgb, var(--color-text-tertiary) 15%, transparent)',
                          color: tool.configured ? 'var(--color-success)' : 'var(--color-text-tertiary)',
                        }}
                      >
                        {tool.configured ? 'configured' : 'not configured'}
                      </span>
                    </div>
                    {tool.description && (
                      <p className="text-xs mt-1 leading-snug" style={{ color: 'var(--color-text-secondary)' }}>
                        {tool.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
