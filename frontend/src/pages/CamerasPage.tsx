import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Camera, RefreshCw, Plus, Trash2, GripVertical, X, Layers, Star } from 'lucide-react';
import {
  apiFetch,
  fetchCameras,
  fetchCameraGroups,
  saveCameraGroups,
  fetchCameraSnapshot,
  addCamera,
  deleteCamera,
  type CameraGroup,
  type CombinedCamera,
  isTauri,
} from '../lib/api';

const MAX_FAILURES = 3;
const ORDER_KEY = 'myjarvis-cameras-order';

const BRANDS = [
  { value: 'unifi', label: 'UniFi' },
  { value: 'reolink', label: 'Reolink' },
  { value: 'generic', label: 'Other (URL)' },
];

const CAMERA_FRAME_DOC = `<!doctype html>
<html>
  <head>
    <style>
      html, body { margin: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
      img { display: block; width: 100%; height: 100%; object-fit: contain; }
    </style>
  </head>
  <body><img id="camera-frame" alt="" /></body>
</html>`;

function readCameraOrder(): string[] {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function applyCameraOrder(list: CombinedCamera[]): CombinedCamera[] {
  const order = readCameraOrder();
  if (order.length === 0) return list;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...list].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra === undefined && rb === undefined) return 0;
    if (ra === undefined) return 1;
    if (rb === undefined) return -1;
    return ra - rb;
  });
}

function saveCameraOrder(list: CombinedCamera[]): void {
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(list.map(cam => cam.id)));
  } catch {
    // Storage can be blocked; the order still works for this session.
  }
}

type CameraTile =
  | { kind: 'camera'; camera: CombinedCamera }
  | { kind: 'group'; group: CameraGroup; defaultCamera: CombinedCamera; cameras: CombinedCamera[] };

function buildCameraTiles(cameras: CombinedCamera[], groups: CameraGroup[]): CameraTile[] {
  const byId = new Map(cameras.map(cam => [cam.id, cam]));
  const validGroups = groups
    .map(group => {
      const ids = group.camera_ids.filter(id => byId.has(id));
      const defaultId = ids.includes(group.default_id) ? group.default_id : ids[0] || '';
      return { ...group, camera_ids: ids, default_id: defaultId };
    })
    .filter(group => group.camera_ids.length >= 2);
  const groupByCamera = new Map<string, CameraGroup>();
  for (const group of validGroups) {
    for (const id of group.camera_ids) {
      if (!groupByCamera.has(id)) groupByCamera.set(id, group);
    }
  }
  const renderedGroups = new Set<string>();
  const tiles: CameraTile[] = [];
  const pushGroup = (group: CameraGroup) => {
    if (renderedGroups.has(group.id)) return;
    renderedGroups.add(group.id);
    const members = group.camera_ids
      .map(id => byId.get(id))
      .filter((cam): cam is CombinedCamera => Boolean(cam));
    tiles.push({
      kind: 'group',
      group,
      defaultCamera: byId.get(group.default_id) ?? members[0],
      cameras: members,
    });
  };
  // A bundle sits at the position of its default camera, so dragging the
  // bundle moves that camera in the saved order.
  for (const camera of cameras) {
    const group = groupByCamera.get(camera.id);
    if (!group) {
      tiles.push({ kind: 'camera', camera });
      continue;
    }
    if (group.default_id === camera.id) pushGroup(group);
  }
  for (const group of validGroups) pushGroup(group);
  return tiles;
}

function findJpegMarker(buf: Uint8Array, marker: number, from: number): number {
  for (let i = from; i <= buf.length - 2; i++) {
    if (buf[i] === 0xff && buf[i + 1] === marker) return i;
  }
  return -1;
}

async function readMjpegFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: Blob) => void,
  isStopped: () => boolean,
): Promise<void> {
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  try {
    while (!isStopped()) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      const merged = new Uint8Array(buffer.length + value.length);
      merged.set(buffer);
      merged.set(value, buffer.length);
      buffer = merged;
      let start = findJpegMarker(buffer, 0xd8, 0);
      while (start !== -1) {
        const end = findJpegMarker(buffer, 0xd9, start + 2);
        if (end === -1) break;
        onFrame(new Blob([buffer.slice(start, end + 2)], { type: 'image/jpeg' }));
        buffer = buffer.slice(end + 2);
        if (isStopped()) return;
        start = findJpegMarker(buffer, 0xd8, 0);
      }
      if (start === -1 && buffer.length > 1_000_000) buffer = buffer.slice(-2);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed.
    }
  }
}

export function CamerasPage() {
  const [cameras, setCameras] = useState<CombinedCamera[]>([]);
  const [groups, setGroups] = useState<CameraGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const urlsRef = useRef<Record<string, string>>({});
  const failedCounts = useRef<Record<string, number>>({});
  const disabled = useRef<Set<string>>(new Set());
  const camerasRef = useRef<CombinedCamera[]>([]);
  const groupsRef = useRef<CameraGroup[]>([]);
  const newGroupCounter = useRef(0);

  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const suppressClick = useRef(false);
  const [viewCameraId, setViewCameraId] = useState<string | null>(null);
  const [viewNonce, setViewNonce] = useState(0);
  const [frameReady, setFrameReady] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const currentFrameUrlRef = useRef<string | null>(null);

  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', brand: 'unifi', url: '', username: '', password: '' });
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const [showGroups, setShowGroups] = useState(false);
  const [draftGroups, setDraftGroups] = useState<CameraGroup[]>([]);
  const [savingGroups, setSavingGroups] = useState(false);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [defaultSaving, setDefaultSaving] = useState(false);

  const loadCameras = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, savedGroups] = await Promise.all([fetchCameras(), fetchCameraGroups()]);
      setCameras(applyCameraOrder(list));
      groupsRef.current = savedGroups;
      setGroups(savedGroups);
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

  useEffect(() => {
    camerasRef.current = cameras;
  }, [cameras]);

  useEffect(() => {
    groupsRef.current = groups;
  }, [groups]);

  const refreshAll = useCallback(() => {
    const visible = new Set<string>();
    const grouped = new Map<string, CameraGroup>();
    for (const group of groupsRef.current) {
      for (const id of group.camera_ids) {
        if (!grouped.has(id)) grouped.set(id, group);
      }
    }
    for (const cam of camerasRef.current) {
      const group = grouped.get(cam.id);
      if (!group || group.default_id === cam.id) visible.add(cam.id);
    }
    camerasRef.current.forEach(c => {
      if (visible.has(c.id) && !disabled.current.has(c.id)) refreshSnapshot(c);
    });
  }, [refreshSnapshot]);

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

  const hasCameras = cameras.length > 0;
  useEffect(() => {
    if (!hasCameras) return;
    refreshAll();
    const id = setInterval(refreshAll, 8000);
    return () => clearInterval(id);
  }, [hasCameras, refreshAll]);

  useEffect(() => {
    return () => {
      Object.values(urlsRef.current).forEach(u => URL.revokeObjectURL(u));
      if (currentFrameUrlRef.current) URL.revokeObjectURL(currentFrameUrlRef.current);
    };
  }, []);

  const reorderCamera = useCallback((dragged: string, target: string) => {
    setCameras(prev => {
      const from = prev.findIndex(c => c.id === dragged);
      const to = prev.findIndex(c => c.id === target);
      if (from === -1 || to === -1 || from === to) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      saveCameraOrder(next);
      return next;
    });
  }, []);

  const openCamera = useCallback((id: string) => {
    setViewNonce(n => n + 1);
    setViewCameraId(id);
  }, []);

  const viewCamera = viewCameraId ? cameras.find(c => c.id === viewCameraId) ?? null : null;

  useEffect(() => {
    if (!viewCameraId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setViewCameraId(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewCameraId]);

  // Stream the selected camera into the iframe as JPEG frames. Live MJPEG is
  // parsed frame by frame; a single snapshot response is refreshed every 2s.
  useEffect(() => {
    const camId = viewCameraId;
    if (!camId) return;
    const controller = new AbortController();
    let stopped = false;
    let retryTimer: number | undefined;
    // The Tauri webview cannot read streaming fetch responses, so ask the
    // server for one frame at a time there and poll it.
    const tauri = isTauri();

    setFrameReady(false);
    setViewError(null);

    const showFrame = (blob: Blob) => {
      const url = URL.createObjectURL(blob);
      const previous = currentFrameUrlRef.current;
      currentFrameUrlRef.current = url;
      setFrameUrl(url);
      setFrameReady(true);
      if (previous) window.setTimeout(() => URL.revokeObjectURL(previous), 1000);
    };

    const run = async () => {
      try {
        const res = await apiFetch(
          `/v1/cameras/${encodeURIComponent(camId)}/stream${tauri ? '?single=1' : ''}`,
          { signal: controller.signal },
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(String((data as { detail?: string })?.detail ?? `Failed: ${res.status}`));
        }
        const ctype = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.body) throw new Error('No stream');
        if (tauri || !ctype.includes('multipart')) {
          showFrame(await res.blob());
          if (!stopped) retryTimer = window.setTimeout(run, tauri ? 500 : 2000);
          return;
        }
        await readMjpegFrames(res.body, showFrame, () => stopped);
        if (!stopped && !controller.signal.aborted) retryTimer = window.setTimeout(run, 1000);
      } catch (e: any) {
        if (stopped || controller.signal.aborted) return;
        setViewError(e?.message || 'Failed to load stream');
        retryTimer = window.setTimeout(run, 3000);
      }
    };

    run();
    return () => {
      stopped = true;
      controller.abort();
      if (retryTimer) window.clearTimeout(retryTimer);
      if (currentFrameUrlRef.current) {
        URL.revokeObjectURL(currentFrameUrlRef.current);
        currentFrameUrlRef.current = null;
      }
      setFrameUrl(null);
    };
  }, [viewCameraId, viewNonce]);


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
      if (viewCameraId === id) setViewCameraId(null);
      await loadCameras();
    } catch (e: any) {
      setError(e?.message || 'Failed to delete camera');
    }
  };

  const openGroupsPanel = () => {
    if (!showGroups) {
      setDraftGroups(groups.map(group => ({ ...group, camera_ids: [...group.camera_ids] })));
      setGroupsError(null);
    }
    setShowGroups(open => !open);
  };

  const addDraftGroup = () => {
    newGroupCounter.current += 1;
    setDraftGroups(prev => [
      ...prev,
      {
        id: `group:new-${Date.now()}-${newGroupCounter.current}`,
        name: '',
        camera_ids: [],
        default_id: '',
      },
    ]);
  };

  const updateDraftGroup = (id: string, updater: (group: CameraGroup) => CameraGroup) => {
    setDraftGroups(prev => prev.map(group => (group.id === id ? updater(group) : group)));
  };

  const toggleDraftCamera = (groupId: string, cameraId: string) => {
    updateDraftGroup(groupId, group => {
      const has = group.camera_ids.includes(cameraId);
      const camera_ids = has
        ? group.camera_ids.filter(id => id !== cameraId)
        : [...group.camera_ids, cameraId];
      const default_id = camera_ids.includes(group.default_id)
        ? group.default_id
        : camera_ids[0] || '';
      return { ...group, camera_ids, default_id };
    });
  };

  const removeDraftGroup = (groupId: string) => {
    setDraftGroups(prev => prev.filter(group => group.id !== groupId));
  };

  const draftGroupsInvalid = draftGroups.some(
    group => !group.name.trim() || group.camera_ids.length < 2,
  );

  const handleSaveGroups = async () => {
    setSavingGroups(true);
    setGroupsError(null);
    try {
      const saved = await saveCameraGroups(
        draftGroups.map(group => ({
          ...group,
          name: group.name.trim(),
          default_id: group.camera_ids.includes(group.default_id)
            ? group.default_id
            : group.camera_ids[0] || '',
        })),
      );
      groupsRef.current = saved;
      setGroups(saved);
      setShowGroups(false);
      refreshAll();
    } catch (e: any) {
      setGroupsError(e?.message || 'Failed to save bundles');
    } finally {
      setSavingGroups(false);
    }
  };

  const handleSetDefault = async (groupId: string, cameraId: string) => {
    const next = groups.map(group =>
      group.id === groupId ? { ...group, default_id: cameraId } : group,
    );
    setDefaultSaving(true);
    try {
      const saved = await saveCameraGroups(next);
      groupsRef.current = saved;
      setGroups(saved);
      refreshAll();
    } catch (e: any) {
      setViewError(e?.message || 'Failed to save default camera');
    } finally {
      setDefaultSaving(false);
    }
  };

  const viewGroup = viewCamera
    ? groups.find(group => group.camera_ids.includes(viewCamera.id)) ?? null
    : null;

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-4 pr-[152px]">
        <div className="flex items-center gap-2">
          <Camera size={20} style={{ color: 'var(--color-accent)' }} />
          <h1 className="text-xl font-semibold" style={{ color: 'var(--color-text)' }}>Cameras</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={openGroupsPanel}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
            style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
          >
            <Layers size={13} />
            Bundles
          </button>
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

      {showGroups && (
        <div className="mb-4 p-4 rounded-xl" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
          <div className="flex items-center justify-between gap-2 mb-2">
            <div>
              <div className="flex items-center gap-1.5 text-sm font-medium" style={{ color: 'var(--color-text)' }}>
                <Layers size={14} style={{ color: 'var(--color-accent)' }} />
                Bundles
              </div>
              <p className="text-[11px] mt-0.5" style={{ color: 'var(--color-text-tertiary)' }}>
                Combine cameras that show the same view. The default camera is shown in the overview.
              </p>
            </div>
            <button
              onClick={addDraftGroup}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer shrink-0"
              style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
            >
              <Plus size={13} />
              New bundle
            </button>
          </div>

          {draftGroups.length === 0 && (
            <p className="text-xs py-2" style={{ color: 'var(--color-text-secondary)' }}>
              No bundles yet. Choose New bundle to group cameras.
            </p>
          )}

          <div className="flex flex-col gap-3 mt-3">
            {draftGroups.map(group => (
              <div
                key={group.id}
                className="p-3 rounded-lg"
                style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)' }}
              >
                <div className="flex items-center gap-2 mb-2">
                  <input
                    value={group.name}
                    onChange={e => updateDraftGroup(group.id, g => ({ ...g, name: e.target.value }))}
                    placeholder="Bundle name (e.g. Garden)"
                    style={{ flex: 1, padding: '7px 10px', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 12 }}
                  />
                  <button
                    onClick={() => removeDraftGroup(group.id)}
                    title="Delete bundle"
                    aria-label="Delete bundle"
                    className="p-1.5 rounded cursor-pointer"
                    style={{ background: 'transparent', border: 'none', color: 'var(--color-error)' }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>

                <div
                  className="grid gap-1 mb-2"
                  style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}
                >
                  {cameras.map(cam => {
                    const checked = group.camera_ids.includes(cam.id);
                    const usedByOther = draftGroups.some(
                      other => other.id !== group.id && other.camera_ids.includes(cam.id),
                    );
                    const locked = usedByOther && !checked;
                    return (
                      <label
                        key={cam.id}
                        className="flex items-center gap-1.5 text-[11px] px-1 py-0.5 rounded"
                        title={locked ? 'This camera is already in another bundle' : undefined}
                        style={{
                          color: locked ? 'var(--color-text-tertiary)' : 'var(--color-text)',
                          opacity: locked ? 0.55 : 1,
                          cursor: locked ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={locked}
                          onChange={() => toggleDraftCamera(group.id, cam.id)}
                        />
                        <span className="truncate">{cam.name}</span>
                      </label>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-[11px] flex items-center gap-1" style={{ color: 'var(--color-text-secondary)' }}>
                    <Star size={11} />
                    Default shown:
                  </span>
                  <select
                    value={group.default_id}
                    disabled={group.camera_ids.length === 0}
                    onChange={e => updateDraftGroup(group.id, g => ({ ...g, default_id: e.target.value }))}
                    style={{ padding: '5px 8px', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 11 }}
                  >
                    {group.camera_ids.length === 0 && <option value="">Select cameras first</option>}
                    {group.camera_ids.map(cameraId => (
                      <option key={cameraId} value={cameraId}>
                        {cameras.find(cam => cam.id === cameraId)?.name ?? cameraId}
                      </option>
                    ))}
                  </select>
                  {group.camera_ids.length < 2 && (
                    <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>
                      Pick at least 2 cameras
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          {groupsError && <p style={{ color: 'var(--color-error)', fontSize: 12, marginTop: 8 }}>{groupsError}</p>}
          <div className="flex gap-2 mt-3">
            <button
              onClick={() => void handleSaveGroups()}
              disabled={savingGroups || draftGroupsInvalid}
              className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
              style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)', opacity: savingGroups || draftGroupsInvalid ? 0.5 : 1 }}
            >
              {savingGroups ? 'Saving…' : 'Save bundles'}
            </button>
            <button
              onClick={() => setShowGroups(false)}
              className="px-3 py-1.5 rounded-lg text-xs font-medium cursor-pointer"
              style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}
            >
              Cancel
            </button>
            {draftGroupsInvalid && draftGroups.length > 0 && (
              <span className="text-[11px] self-center" style={{ color: 'var(--color-text-tertiary)' }}>
                Give each bundle a name and choose at least 2 cameras.
              </span>
            )}
          </div>
        </div>
      )}

      {loading && <p style={{ color: 'var(--color-text-secondary)' }}>Loading cameras…</p>}
      {error && <p style={{ color: 'var(--color-error)' }}>{error}</p>}

      {!loading && !error && cameras.length === 0 && (
        <p style={{ color: 'var(--color-text-secondary)' }}>No cameras found.</p>
      )}

      <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
        {buildCameraTiles(cameras, groups).map(tile => {
          const cam = tile.kind === 'group' ? tile.defaultCamera : tile.camera;
          const group = tile.kind === 'group' ? tile.group : null;
          const memberCount = tile.kind === 'group' ? tile.cameras.length : 0;
          const tileId = cam.id;
          const snap = snapshots[cam.id];
          const err = errors[cam.id];
          const isDisabled = disabled.current.has(cam.id);
          const isDragging = draggedId === tileId;
          const isDropTarget = !!draggedId && dragOverId === tileId && draggedId !== tileId;
          return (
            <div
              key={group ? group.id : cam.id}
              draggable
              onDragStart={e => {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', tileId);
                setDraggedId(tileId);
                suppressClick.current = true;
              }}
              onDragOver={e => {
                if (!draggedId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (tileId !== draggedId) setDragOverId(tileId);
              }}
              onDrop={e => {
                e.preventDefault();
                if (draggedId && draggedId !== tileId) reorderCamera(draggedId, tileId);
                setDraggedId(null);
                setDragOverId(null);
              }}
              onDragEnd={() => {
                setDraggedId(null);
                setDragOverId(null);
                window.setTimeout(() => { suppressClick.current = false; }, 60);
              }}
              onClick={() => {
                if (suppressClick.current) {
                  suppressClick.current = false;
                  return;
                }
                openCamera(cam.id);
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  openCamera(cam.id);
                }
              }}
              role="button"
              tabIndex={0}
              title={group ? 'Click to open bundle · drag to reorder' : 'Click to enlarge · drag to reorder'}
              className="rounded-xl overflow-hidden cursor-pointer"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
                opacity: isDragging ? 0.45 : 1,
                boxShadow: isDropTarget ? '0 0 0 2px var(--color-accent)' : undefined,
                transition: 'box-shadow 120ms ease, opacity 120ms ease',
              }}
            >
              <div className="aspect-video bg-black flex items-center justify-center p-2 relative">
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
                    alt={group ? group.name : cam.name}
                    className="w-full h-full object-contain"
                  />
                )}
                {tile.kind === 'group' && (
                  <span
                    className="absolute top-2 right-2 flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px]"
                    style={{ background: 'rgba(0,0,0,0.65)', color: '#fff' }}
                  >
                    <Layers size={10} />
                    {tile.cameras.length}
                  </span>
                )}
              </div>
              <div className="px-3 py-2 flex items-center justify-between">
                <div className="flex items-center gap-1.5 min-w-0">
                  {group ? (
                    <Layers size={14} aria-hidden className="shrink-0" style={{ color: 'var(--color-accent)' }} />
                  ) : (
                    <GripVertical size={14} aria-hidden className="shrink-0" style={{ color: 'var(--color-text-tertiary)' }} />
                  )}
                  <div className="flex flex-col min-w-0">
                    <span className="text-sm truncate" style={{ color: 'var(--color-text)' }}>
                      {group ? group.name : cam.name}
                    </span>
                    <span className="text-[10px] truncate" style={{ color: 'var(--color-text-tertiary)' }}>
                      {group ? `${memberCount} cameras · Default: ${cam.name}` : cam.brand}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {(tile.kind === 'group' ? tile.cameras.some(c => c.state === 'recording') : cam.state === 'recording') ? (
                    <span
                      aria-label="Recording"
                      title="Recording"
                      className="inline-block rounded-full"
                      style={{
                        width: 9,
                        height: 9,
                        background: 'var(--color-error)',
                        boxShadow: '0 0 6px 2px rgba(239, 68, 68, 0.85), 0 0 14px 5px rgba(239, 68, 68, 0.45)',
                        animation: 'pulse-glow 1.6s ease-in-out infinite',
                      }}
                    />
                  ) : (
                    <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>
                      {cam.state}
                    </span>
                  )}
                  {!group && cam.source === 'direct' && (
                    <button
                      onClick={e => { e.stopPropagation(); handleDelete(cam.id); }}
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

      {viewCamera && createPortal(
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center p-4 md:p-8"
          style={{ background: 'rgba(0, 0, 0, 0.8)' }}
          onClick={() => setViewCameraId(null)}
        >
          <div
            className="w-full max-w-6xl rounded-xl overflow-hidden flex flex-col"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              boxShadow: '0 24px 80px rgba(0, 0, 0, 0.55)',
            }}
            onClick={e => e.stopPropagation()}
          >
            <div
              className="flex items-center justify-between gap-3 px-4 py-2.5"
              style={{ borderBottom: '1px solid var(--color-border)' }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <Camera size={16} style={{ color: 'var(--color-accent)' }} />
                <span className="text-sm font-medium truncate" style={{ color: 'var(--color-text)' }}>{viewCamera.name}</span>
                <span className="text-[10px] shrink-0" style={{ color: 'var(--color-text-tertiary)' }}>{viewCamera.brand}</span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={() => setViewNonce(n => n + 1)}
                  title="Reload"
                  aria-label="Reload camera"
                  className="p-1.5 rounded cursor-pointer"
                  style={{ background: 'transparent', border: 'none', color: 'var(--color-text-secondary)' }}
                >
                  <RefreshCw size={14} />
                </button>
                <button
                  onClick={() => setViewCameraId(null)}
                  title="Close"
                  aria-label="Close camera"
                  className="p-1.5 rounded cursor-pointer"
                  style={{ background: 'transparent', border: 'none', color: 'var(--color-text-secondary)' }}
                >
                  <X size={16} />
                </button>
              </div>
            </div>
                        {viewGroup && (
              <div
                className="flex flex-wrap items-center gap-2 px-4 py-2"
                style={{ borderBottom: '1px solid var(--color-border)', background: 'var(--color-bg-tertiary)' }}
              >
                <Layers size={13} style={{ color: 'var(--color-accent)' }} />
                <span className="text-xs font-medium" style={{ color: 'var(--color-text)' }}>{viewGroup.name}</span>
                <select
                  value={viewCamera.id}
                  onChange={e => openCamera(e.target.value)}
                  aria-label="Choose camera in bundle"
                  style={{ padding: '4px 8px', background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', borderRadius: 4, color: 'var(--color-text)', fontSize: 11 }}
                >
                  {viewGroup.camera_ids.map(cameraId => {
                    const member = cameras.find(cam => cam.id === cameraId);
                    return member ? (
                      <option key={cameraId} value={cameraId}>{member.name}</option>
                    ) : null;
                  })}
                </select>
                {viewGroup.default_id === viewCamera.id ? (
                  <span className="text-[10px] flex items-center gap-1" style={{ color: 'var(--color-accent)' }}>
                    <Star size={11} /> Default in overview
                  </span>
                ) : (
                  <button
                    onClick={() => void handleSetDefault(viewGroup.id, viewCamera.id)}
                    disabled={defaultSaving}
                    className="flex items-center gap-1 px-2 py-1 rounded text-[10px] cursor-pointer"
                    style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)', opacity: defaultSaving ? 0.5 : 1 }}
                  >
                    <Star size={11} /> Set as default
                  </button>
                )}
              </div>
            )}
            <div
              className="relative w-full bg-black flex items-center justify-center" style={{ aspectRatio: '16 / 9', maxHeight: '80vh' }}>
              {frameUrl ? (
                <img
                  src={frameUrl}
                  alt={viewCamera.name}
                  className="w-full h-full object-contain"
                  style={{ background: '#000' }}
                />
              ) : !viewError ? (
                <div
                  className="absolute inset-0 flex items-center justify-center text-xs pointer-events-none"
                  style={{ color: 'var(--color-text-secondary)' }}
                >
                  Loading camera…
                </div>
              ) : null}
              {viewError && (
                <div
                  className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm pointer-events-none"
                  style={{ color: 'var(--color-error)' }}
                >
                  {viewError}
                </div>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}