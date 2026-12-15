import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, RefreshCw, Plus, Trash2 } from 'lucide-react';
import { fetchCameras, fetchCameraSnapshot, addCamera, deleteCamera, type CombinedCamera } from '../lib/api';

const MAX_FAILURES = 3;

const BRANDS = [
  { value: 'unifi', label: 'UniFi' },
  { value: 'reolink', label: 'Reolink' },
  { value: 'generic', label: 'Other (URL)' },
];

export function CamerasPage() {
  const [cameras, setCameras] = useState<CombinedCamera[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const urlsRef = useRef<Record<string, string>>({});
  const failedCounts = useRef<Record<string, number>>({});
  const disabled = useRef<Set<string>>(new Set());

  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', brand: 'unifi', url: '', username: '', password: '' });
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const loadCameras = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await fetchCameras();
      setCameras(list);
    } catch (e: any) {
      setError(e?.message || 'Failed to load cameras');
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshSnapshot = useCallback(async (cam: CombinedCamera) => {
    if (disabled.current.has(cam.id)) return;
    try {
      const blob = await fetchCameraSnapshot(cam.id);
      const url = URL.createObjectURL(blob);
      setSnapshots(prev => {
        const old = urlsRef.current[cam.id];
        if (old) URL.revokeObjectURL(old);
        urlsRef.current[cam.id] = url;
        return { ...prev, [cam.id]: url };
      });
      setErrors(prev => {
        if (!prev[cam.id]) return prev;
        const next = { ...prev };
        delete next[cam.id];
        return next;
      });
      failedCounts.current[cam.id] = 0;
    } catch (e: any) {
      const msg = e?.message || 'Failed';
      setSnapshots(prev => ({ ...prev, [cam.id]: '' }));
      setErrors(prev => ({ ...prev, [cam.id]: msg }));
      const c = (failedCounts.current[cam.id] || 0) + 1;
      failedCounts.current[cam.id] = c;
      if (c >= MAX_FAILURES) disabled.current.add(cam.id);
    }
  }, []);

  const refreshAll = useCallback(() => {
    cameras.forEach(c => {
      if (!disabled.current.has(c.id)) refreshSnapshot(c);
    });
  }, [cameras, refreshSnapshot]);

  const resetAndRefresh = useCallback(() => {
    disabled.current = new Set();
    failedCounts.current = {};
    setErrors({});
    setSnapshots({});
    Object.values(urlsRef.current).forEach(u => URL.revokeObjectURL(u));
    urlsRef.current = {};
    refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    loadCameras();
  }, [loadCameras]);

  useEffect(() => {
    if (cameras.length === 0) return;
    refreshAll();
    const id = setInterval(refreshAll, 8000);
    return () => clearInterval(id);
  }, [cameras, refreshAll]);

  useEffect(() => {
    return () => {
      Object.values(urlsRef.current).forEach(u => URL.revokeObjectURL(u));
    };
  }, []);

  const handleAdd = async () => {
    setAdding(true);
    setAddError(null);
    try {
      await addCamera({
        name: addForm.name.trim(),
        brand: addForm.brand,
        url: addForm.url.trim(),
        username: addForm.username.trim() || undefined,
        password: addForm.password || undefined,
      });
      setAddForm({ name: '', brand: 'unifi', url: '', username: '', password: '' });
      setShowAdd(false);
      await loadCameras();
    } catch (e: any) {
      setAddError(e?.message || 'Failed to add camera');
    } finally {
      setAdding(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await deleteCamera(id);
      await loadCameras();
    } catch (e: any) {
      setError(e?.message || 'Failed to delete camera');
    }
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-4 pr-[152px]">
        <div className="flex items-center gap-2">
          <Camera size={20} style={{ color: 'var(--color-accent)' }} />
          <h1 className="text-xl font-semibold" style={{ color: 'var(--color-text)' }}>Cameras</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowAdd(s => !s)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
            style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}
          >
            <Plus size={13} />
            Add camera
          </button>
          <button
            onClick={() => { loadCameras(); resetAndRefresh(); }}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
            style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
        </div>
      </div>

      {showAdd && (
        <div className="mb-4 p-4 rounded-xl" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          <div className="grid gap-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <input
              value={addForm.name}
              onChange={e => setAddForm(f => ({ ...f, name: e.target.value }))}
              placeholder="Name"
              style={{ padding: '7px 10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
            />
            <select
              value={addForm.brand}
              onChange={e => setAddForm(f => ({ ...f, brand: e.target.value }))}
              style={{ padding: '7px 10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
            >
              {BRANDS.map(b => <option key={b.value} value={b.value}>{b.label}</option>)}
            </select>
            <input
              value={addForm.url}
              onChange={e => setAddForm(f => ({ ...f, url: e.target.value }))}
              placeholder="Snapshot URL"
              style={{ gridColumn: '1 / -1', padding: '7px 10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
            />
            <input
              value={addForm.username}
              onChange={e => setAddForm(f => ({ ...f, username: e.target.value }))}
              placeholder="Username (optional)"
              style={{ padding: '7px 10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
            />
            <input
              type="password"
              value={addForm.password}
              onChange={e => setAddForm(f => ({ ...f, password: e.target.value }))}
              placeholder="Password (optional)"
              style={{ padding: '7px 10px', background: 'var(--color-bg)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
            />
          </div>
          {addError && <p style={{ color: 'var(--color-error)', fontSize: 12, marginTop: 8 }}>{addError}</p>}
          <div className="flex gap-2 mt-3">
            <button
              onClick={handleAdd}
              disabled={adding || !addForm.name.trim() || !addForm.url.trim()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
              style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)', opacity: adding ? 0.5 : 1 }}
            >
              {adding ? 'Adding…' : 'Add'}
            </button>
            <button
              onClick={() => setShowAdd(false)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
              style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {loading && <p style={{ color: 'var(--color-text-secondary)' }}>Loading cameras…</p>}
      {error && <p style={{ color: 'var(--color-error)' }}>{error}</p>}

      {!loading && !error && cameras.length === 0 && (
        <p style={{ color: 'var(--color-text-secondary)' }}>No cameras found.</p>
      )}

      <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
        {cameras.map(cam => {
          const snap = snapshots[cam.id];
          const err = errors[cam.id];
          const isDisabled = disabled.current.has(cam.id);
          return (
            <div
              key={cam.id}
              className="rounded-xl overflow-hidden"
              style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}
            >
              <div className="aspect-video bg-black flex items-center justify-center p-2">
                {snap === undefined ? (
                  <span className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>Loading…</span>
                ) : snap === '' ? (
                  <span className="text-xs text-center" style={{ color: 'var(--color-error)' }}>
                    {err || 'No image'}
                    {isDisabled && <div className="mt-1 text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>Polling stopped</div>}
                  </span>
                ) : (
                  <img
                    src={snap}
                    alt={cam.name}
                    className="w-full h-full object-contain"
                  />
                )}
              </div>
              <div className="px-3 py-2 flex items-center justify-between">
                <div className="flex flex-col">
                  <span className="text-sm truncate" style={{ color: 'var(--color-text)' }}>{cam.name}</span>
                  <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>{cam.brand}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[10px]" style={{ color: cam.state === 'recording' ? 'var(--color-error)' : 'var(--color-text-tertiary)' }}>
                    {cam.state}
                  </span>
                  {cam.source === 'direct' && (
                    <button
                      onClick={() => handleDelete(cam.id)}
                      title="Remove"
                      style={{ color: 'var(--color-error)', background: 'transparent', border: 'none', cursor: 'pointer' }}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}