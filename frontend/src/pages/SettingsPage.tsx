import { Children, useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router';
import {
  Palette,
  Globe,
  Cpu,
  Database,
  Info,
  Check,
  Sun,
  Moon,
  Monitor,
  Download,
  Upload,
  Trash2,
  Mic,
  Key,
  Search,
  Brain,
  RefreshCw,
  Play,
  Hand,
  ChevronDown,
} from 'lucide-react';
import { useAppStore, type ThemeMode } from '../lib/store';
import { UsersSettings } from '../components/UsersSettings';
import {
  INPUT_KEY,
  OUTPUT_KEY,
  listAudioDevices,
  playTestTone,
  preferredInputDevice,
  preferredOutputDevice,
  type AudioDevice,
} from '../lib/audio-devices';
import {
  checkHealth,
  getBase,
  fetchSpeechHealth,
  fetchTtsHealth,
  fetchTtsEngines,
  synthesizeSpeech,
  getMemoryStats,
  getInferenceSource,
  setInferenceSource,
  getCloudKeyStatus,
  fetchCopilotModels,
  reloadCopilot,
  fetchHomeAssistantStatus,
  reloadHomeAssistant,
  fetchHAEntities,
  getHaSelection,
  setHaSelection,
  type HAEntity,
  saveCloudKey,
  deleteCloudKey,
  fetchToolCredentialStatus,
  saveToolCredentials,
  deleteToolCredential,
  isTauri,
  type InferenceSource,
  type MemoryStats,
  type TtsHealth,
  type TtsEngine,
} from '../lib/api';
import { isAutoUpdateDisabled, setAutoUpdateDisabled } from '../components/Desktop/UpdateChecker';
import { HandControlDemo } from '../components/HandControlDemo';
import { readHand3DCal } from '../lib/hand3d';
import { isEmbedOnlyModel } from '../lib/model-capabilities';
import { LANGUAGES } from '../lib/language';

const CLOUD_KEY_STATUS_CHANGED = 'myjarvis-cloud-key-status-changed';

// Fallback when the server cannot list its voices: Supertonic 3's built-ins.
const DEFAULT_TTS_VOICES = ['M1', 'M2', 'M3', 'M4', 'M5', 'F1', 'F2', 'F3', 'F4', 'F5'];

const VOICE_ENGINE_LABELS: Array<{ id: string; label: string }> = [
  { id: 'libra', label: 'Libra TTS' },
  { id: 'pocket_tts', label: 'Pocket TTS (Dutch, daan)' },
  { id: 'local', label: 'Local (Supertonic)' },
  { id: 'openai_tts', label: 'OpenAI TTS' },
  { id: 'piper', label: 'Piper (local, Flemish)' },
  { id: 'cartesia', label: 'Cartesia' },
];

function ttsVoiceLabel(id: string): string {
  const match = /^([MF])(\d)$/.exec(id);
  if (!match) return id;
  return `${id} (${match[1] === 'M' ? 'male' : 'female'})`;
}

function OllamaModelList() {
  const [models, setModels] = useState<Array<{ name: string; size: number }>>([]);
  useEffect(() => {
    fetch('/v1/ollama/tags')
      .then(r => r.json())
      .then(data => setModels((data.models || []).map((m: any) => ({ name: m.name, size: m.size }))))
      .catch(() => setModels([]));
  }, []);
  if (models.length === 0) return <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>No models loaded</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {models.map(m => (
        <span key={m.name} className="flex items-center gap-1 px-2 py-0.5 rounded text-[10px]"
          style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text)' }}>
          <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--color-success)', display: 'inline-block' }} />
          {m.name} ({(m.size / 1e9).toFixed(1)} GB)
        </span>
      ))}
    </div>
  );
}

function CopilotModelList() {
  const selectedModel = useAppStore((s) => s.selectedModel);
  const setSelectedModel = useAppStore((s) => s.setSelectedModel);
  const updateSettings = useAppStore((s) => s.updateSettings);
  // Keep the choice after a reload: setModels prefers settings.defaultModel.
  const choose = (id: string) => {
    setSelectedModel(id);
    updateSettings({ defaultModel: id });
  };
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setNote('');
    try {
      // A saved token only reaches the engine after a rebuild.
      await reloadCopilot();
    } catch {
      // The list request below reports the real problem.
    }
    try {
      const data = await fetchCopilotModels();
      // Embedding models cannot serve a chat, so they are not offered here.
      const chatModels = data.models.filter((id) => !isEmbedOnlyModel(id));
      setModels(chatModels);
      if (!data.configured) setNote('Add your GitHub Copilot token to load models.');
      else if (chatModels.length === 0) setNote('The Copilot endpoint returned no models.');
    } catch (e: any) {
      setModels([]);
      setNote(e?.message || 'Could not read Copilot models');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onKeyChange = () => void load();
    window.addEventListener(CLOUD_KEY_STATUS_CHANGED, onKeyChange);
    return () => window.removeEventListener(CLOUD_KEY_STATUS_CHANGED, onKeyChange);
  }, [load]);

  if (loading) {
    return <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Loading Copilot models...</span>;
  }
  if (note) {
    return <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>{note}</span>;
  }
  return (
    <div className="flex flex-wrap gap-1 max-w-md">
      {models.map((id) => {
        const active = id === selectedModel;
        return (
          <button
            key={id}
            onClick={() => choose(id)}
            className="px-2 py-1 rounded text-[10px] cursor-pointer"
            style={{
              background: active ? 'var(--color-accent-subtle)' : 'var(--color-bg-tertiary)',
              color: active ? 'var(--color-accent)' : 'var(--color-text)',
            }}
          >
            {id}{active ? ' (active)' : ''}
          </button>
        );
      })}
    </div>
  );
}

function HomeAssistantConnect() {
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [hasToken, setHasToken] = useState(false);
  const [status, setStatus] = useState<{ connected: boolean; tools: string[]; message: string; verify?: boolean } | null>(null);
  const [verify, setVerify] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const s = await fetchToolCredentialStatus('home_assistant');
      setHasToken(!!s.HOME_ASSISTANT_TOKEN);
    } catch {}
    try {
      const st = await fetchHomeAssistantStatus();
      setStatus({ connected: st.connected, tools: st.tools, message: st.message, verify: st.verify });
      if (st.url) setUrl(st.url);
      if (typeof st.verify === 'boolean') setVerify(st.verify);
    } catch (e: any) {
      setError(e?.message || 'Could not read Home Assistant status');
    }
  }, []);

  useEffect(() => {
    void refresh();
    window.addEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
    return () => window.removeEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
  }, [refresh]);

  const saveUrl = async (v: string) => {
    const next = v.trim();
    if (!next) return;
    try {
      await saveToolCredentials('home_assistant', { HOME_ASSISTANT_URL: next });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e?.message || 'Failed to save URL');
    }
  };

  const saveVerify = async (v: boolean) => {
    try {
      await saveToolCredentials('home_assistant', { HOME_ASSISTANT_VERIFY_SSL: v ? 'true' : 'false' });
      setVerify(v);
      setSaved(true);
      window.dispatchEvent(new Event(CLOUD_KEY_STATUS_CHANGED));
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e?.message || 'Failed to save verify setting');
    }
  };

  const saveToken = async (v: string) => {
    const next = v.trim();
    if (!next) return;
    try {
      await saveToolCredentials('home_assistant', { HOME_ASSISTANT_TOKEN: next });
      setHasToken(true);
      setSaved(true);
      window.dispatchEvent(new Event(CLOUD_KEY_STATUS_CHANGED));
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e?.message || 'Failed to save token');
    }
  };

  const removeToken = async () => {
    try {
      await deleteToolCredential('home_assistant', 'HOME_ASSISTANT_TOKEN');
      setHasToken(false);
      window.dispatchEvent(new Event(CLOUD_KEY_STATUS_CHANGED));
    } catch (e: any) {
      setError(e?.message || 'Failed to remove token');
    }
  };

  const connect = async () => {
    setLoading(true);
    setError('');
    try {
      // persist url/token first if typed
      if (url.trim()) await saveUrl(url);
      if (token.trim()) await saveToken(token);
      await saveVerify(verify);
      setToken('');
      const st = await reloadHomeAssistant();
      setStatus({ connected: st.connected, tools: st.tools, message: st.message });
      if (st.message && !st.connected) setError(st.message);
    } catch (e: any) {
      setError(e?.message || 'Connection failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 w-full">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onBlur={() => { if (url.trim()) void saveUrl(url); }}
          placeholder="http://homeassistant.local:8123"
          className="w-48 px-2 py-1 rounded text-xs"
          style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
        />
        <span className="text-[10px]" style={{ color: 'var(--color-text-tertiary)' }}>URL</span>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          onBlur={() => { if (token.trim()) void saveToken(token); }}
          placeholder={hasToken ? 'Saved by local server' : 'Long-lived access token'}
          className="w-48 px-2 py-1 rounded text-xs"
          style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
        />
        {hasToken && (
          <button onClick={() => void removeToken()} className="px-2 py-1 rounded text-[10px] cursor-pointer" style={{ color: 'var(--color-error)', border: '1px solid var(--color-error)' }}>Remove</button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1 text-[10px] cursor-pointer" style={{ color: 'var(--color-text-tertiary)' }}>
          <input
            type="checkbox"
            checked={verify}
            onChange={(e) => { const v = e.target.checked; setVerify(v); void saveVerify(v); }}
          />
          Verify SSL certificate
        </label>
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={() => void connect()}
          disabled={loading}
          className="px-3 py-1 rounded text-xs cursor-pointer"
          style={{ background: 'var(--color-accent-subtle)', color: 'var(--color-accent)' }}
        >
          {loading ? 'Connecting...' : 'Connect'}
        </button>
        {saved && <span className="text-[10px]" style={{ color: 'var(--color-success)' }}>Saved</span>}
        {error && <span className="text-[10px]" style={{ color: 'var(--color-error)' }}>{error}</span>}
      </div>
      {status && (
        <div className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
          {status.connected
            ? `Connected · ${status.tools.length} tool${status.tools.length === 1 ? '' : 's'}: ${status.tools.slice(0, 6).join(', ')}${status.tools.length > 6 ? '…' : ''}`
            : status.message || 'Not connected'}
        </div>
      )}
    </div>
  );
}

function HaDomainSelection({ domain }: { domain: 'camera' | 'light' | 'media_player' | 'switch' | 'climate' | 'cover' | 'fan' | 'lock' }) {
  const [all, setAll] = useState<HAEntity[]>([]);
  const [selected, setSelected] = useState<string[] | null>(null); // null = all
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const supportedIds = all.filter(e => e.supported !== false).map(e => e.entity_id);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await fetchHAEntities(domain);
      setAll(list);
      const sel = await getHaSelection(domain);
      setSelected(sel);
    } catch (e: any) {
      setError(e?.message || 'Failed to load entities');
    } finally {
      setLoading(false);
    }
  }, [domain]);

  useEffect(() => { void load(); }, [load]);

  const toggle = async (eid: string) => {
    const base = selected === null ? [...supportedIds] : [...(selected || [])];
    const next = base.includes(eid) ? base.filter(x => x !== eid) : [...base, eid];
    const filtered = next.filter(id => supportedIds.includes(id));
    const isAll = filtered.length === supportedIds.length && supportedIds.every(id => filtered.includes(id));
    const toSave = isAll ? null : filtered;
    setSelected(toSave);
    try {
      await setHaSelection(domain, toSave);
    } catch (e: any) {
      setError(e?.message || 'Failed to save selection');
    }
  };

  const toggleShowAll = async (showAll: boolean) => {
    const toSave = showAll ? null : [...supportedIds];
    setSelected(toSave);
    try {
      await setHaSelection(domain, toSave);
    } catch (e: any) {
      setError(e?.message || 'Failed to save selection');
    }
  };

  if (loading) return <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Loading…</span>;
  if (error) return <span className="text-xs" style={{ color: 'var(--color-error)' }}>{error}</span>;
  if (all.length === 0) return <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>No HA entities found</span>;

  const showAll = selected === null;

  return (
    <div className="flex flex-col gap-1 max-h-40 overflow-auto">
      <label className="flex items-center gap-2 text-xs cursor-pointer" style={{ color: 'var(--color-text)' }}>
        <input type="checkbox" checked={showAll} onChange={(e) => void toggleShowAll(e.target.checked)} />
        <span>Show all</span>
        <span style={{ color: 'var(--color-text-tertiary)', fontSize: 10 }}>({supportedIds.length} selectable)</span>
      </label>
      {!showAll && all.map(c => {
        const supported = c.supported !== false;
        const checked = (selected || []).includes(c.entity_id);
        return (
          <label key={c.entity_id} className="flex items-center gap-2 text-xs" style={{ color: supported ? 'var(--color-text)' : 'var(--color-text-tertiary)', cursor: supported ? 'pointer' : 'not-allowed', opacity: supported ? 1 : 0.5 }}>
            <input type="checkbox" checked={supported && checked} disabled={!supported} onChange={() => void toggle(c.entity_id)} />
            <span className="truncate">{c.name}</span>
            <span style={{ color: 'var(--color-text-tertiary)', fontSize: 10 }}>{c.state}{!supported ? ' (no snapshot)' : ''}</span>
          </label>
        );
      })}
    </div>
  );
}

function ApiKeyInput({
  keyName,
  placeholder,
  toolName,
}: {
  keyName: string;
  placeholder: string;
  toolName?: string;
}) {
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [error, setError] = useState('');
  const desktopKeyStorage = isTauri();
  // Tool credential (e.g. TAVILY) vs. cloud provider key: both are persisted
  // by the server, the former under its own tool, the latter under "cloud".
  const useToolStorage = !desktopKeyStorage && !!toolName;

  const refresh = useCallback(async () => {
    try {
      const status = useToolStorage
        ? await fetchToolCredentialStatus(toolName!)
        : await getCloudKeyStatus();
      setHasKey(!!status[keyName]);
    } catch {
      setHasKey(false);
    }
  }, [useToolStorage, keyName, toolName]);

  useEffect(() => {
    void refresh();
    window.addEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
    return () => window.removeEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
  }, [refresh]);

  const save = async (v: string) => {
    const next = v.trim();
    if (!next) return;
    setError('');
    try {
      if (useToolStorage) {
        await saveToolCredentials(toolName!, { [keyName]: next });
      } else {
        await saveCloudKey(keyName, next);
      }
      setValue('');
      setHasKey(true);
      setSaved(true);
      window.dispatchEvent(new Event(CLOUD_KEY_STATUS_CHANGED));
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e?.message || 'Failed to save API key');
    }
  };

  const remove = async () => {
    setError('');
    try {
      if (useToolStorage) {
        await deleteToolCredential(toolName!, keyName);
      } else {
        await deleteCloudKey(keyName);
      }
      setValue('');
      setHasKey(false);
      setSaved(true);
      window.dispatchEvent(new Event(CLOUD_KEY_STATUS_CHANGED));
      setTimeout(() => setSaved(false), 2000);
    } catch (e: any) {
      setError(e?.message || 'Failed to remove API key');
    }
  };

  return (
    <div className="flex items-center gap-2">
      <input
        type="password"
        value={value}
        onChange={e => setValue(e.target.value)}
        onBlur={() => { if (value.trim()) void save(value); }}
        placeholder={hasKey ? (desktopKeyStorage ? 'Saved in secure storage' : 'Saved by local server') : placeholder}
        className="w-48 px-2 py-1 rounded text-xs"
        style={{ background: 'var(--color-bg)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }} />
      {hasKey && (
        <button
          onClick={() => void remove()}
          className="px-2 py-1 rounded text-[10px] cursor-pointer"
          style={{ color: 'var(--color-error)', border: '1px solid var(--color-error)' }}
        >
          Remove
        </button>
      )}
      {saved && <span className="text-[10px]" style={{ color: 'var(--color-success)' }}>Saved</span>}
      {error && <span className="text-[10px]" style={{ color: 'var(--color-error)' }}>{error}</span>}
    </div>
  );
}

function CloudProviderStatus({ label, keyName }: { label: string; keyName: string }) {
  const [hasKey, setHasKey] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const status = await getCloudKeyStatus();
      setHasKey(!!status[keyName]);
    } catch {
      setHasKey(false);
    }
  }, [keyName]);

  useEffect(() => {
    void refresh();
    window.addEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
    return () => window.removeEventListener(CLOUD_KEY_STATUS_CHANGED, refresh);
  }, [refresh]);

  return (
    <span className="flex items-center gap-1 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
      <span style={{
        width: 6, height: 6, borderRadius: '50%', display: 'inline-block',
        background: hasKey ? 'var(--color-success)' : 'var(--color-text-tertiary)',
      }} />
      {label}
    </span>
  );
}

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/**
 * A settings block. A block with more than three rows starts closed, so the
 * page stays short. Open it with the header button, or go straight to it with
 * a hash link such as /settings#hand-control.
 */
function Section({
  title,
  children,
  id,
  collapsible: collapsibleProp,
}: {
  title: string;
  children: React.ReactNode;
  id?: string;
  collapsible?: boolean;
}) {
  const rows = Children.toArray(children).filter(Boolean);
  const collapsible = collapsibleProp ?? rows.length > 3;
  const anchor = id ?? slugify(title);
  const hashTarget = () => window.location.hash.replace(/^#/, '');
  const [open, setOpen] = useState(() => !collapsible || hashTarget() === anchor);
  const ref = useRef<HTMLDivElement>(null);

  // A direct link to this block opens it and scrolls to it.
  useEffect(() => {
    if (!collapsible) return;
    const onHash = () => {
      if (hashTarget() !== anchor) return;
      setOpen(true);
      window.requestAnimationFrame(() =>
        ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      );
    };
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, collapsible]);

  return (
    <div
      ref={ref}
      id={anchor}
      className="rounded-xl p-5"
      style={{ background: 'var(--color-surface)', border: '1px solid var(--color-border)' }}
    >
      {collapsible ? (
        <button
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls={`${anchor}-body`}
          className="flex items-center justify-between gap-3 w-full text-left cursor-pointer"
          style={{ marginBottom: open ? 16 : 0 }}
        >
          <h3 className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
            {title}
          </h3>
          <ChevronDown
            size={16}
            style={{
              color: 'var(--color-text-tertiary)',
              transform: open ? 'rotate(180deg)' : 'none',
              transition: 'transform 160ms ease',
            }}
          />
        </button>
      ) : (
        <h3 className="text-sm font-semibold mb-4" style={{ color: 'var(--color-text)' }}>
          {title}
        </h3>
      )}
      <div id={`${anchor}-body`} hidden={collapsible && !open}>
        {children}
      </div>
    </div>
  );
}

function SettingRow({ label, description, descriptionColor, children }: { label: string; description?: React.ReactNode; descriptionColor?: string; children: React.ReactNode }) {
  return (
    <div className="setting-row flex items-center justify-between py-3">
      <div className="min-w-0">
        <div className="text-sm" style={{ color: 'var(--color-text)' }}>{label}</div>
        {description && (
          <div className="text-xs mt-0.5 break-words" style={{ color: descriptionColor ?? 'var(--color-text-tertiary)' }}>{description}</div>
        )}
      </div>
      <div>{children}</div>
    </div>
  );
}

type MemoryStatus =
  | { kind: 'loading' }
  | { kind: 'ready'; stats: MemoryStats }
  | { kind: 'error'; message: string };

export function ProxmoxStatusRow() {
  const [info, setInfo] = useState<{ connected: boolean; host?: string; port?: number } | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(`${getBase()}/v1/connectors`)
      .then((r) => r.json())
      .then((data: { connectors?: Array<{ connector_id: string; connected: boolean; details?: { host?: string; port?: number } }> }) => {
        if (!alive) return;
        const nodes = (data?.connectors ?? []).filter((c) => String(c.connector_id).startsWith('proxmox'));
        const first = nodes.find((c) => c.connected) ?? nodes[0];
        if (!first) { setInfo(null); return; }
        setInfo({ connected: Boolean(first.connected), host: first.details?.host, port: first.details?.port });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const target = info?.host ? `${info.host}${info.port ? `:${info.port}` : ''}` : '';
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs" style={{ color: info?.connected ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}>
        {info?.connected ? `Connected${target ? ` \u00b7 ${target}` : ''}` : 'Not connected'}
      </span>
      <Link to="/data-sources" className="text-xs underline" style={{ color: 'var(--color-accent)' }}>
        Manage
      </Link>
    </div>
  );
}

export function MemoryStatusRow({
  status,
  onRetry,
}: {
  status: MemoryStatus;
  onRetry: () => void;
}) {
  const stats = status.kind === 'ready' ? status.stats : null;
  const description = status.kind === 'error'
    ? status.message
    : status.kind === 'loading'
      ? 'Checking memory backend...'
      : stats?.backend === 'none'
        ? 'Memory is not configured'
        : `${stats?.backend} backend — ${stats?.entries} entries`;
  const label = status.kind === 'loading'
    ? 'Checking...'
    : stats?.backend === 'none'
      ? 'Not configured'
      : stats
        ? `${stats.entries} entries`
        : 'Unavailable';

  return (
    <SettingRow label="Memory status" description={description}>
      <div className="flex items-center gap-2">
        <Brain size={14} style={{ color: stats && stats.backend !== 'none' ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }} />
        <span className="text-xs whitespace-nowrap" style={{ color: 'var(--color-text-secondary)' }}>
          {label}
        </span>
        {status.kind === 'error' && (
          <button
            type="button"
            onClick={onRetry}
            className="text-xs underline cursor-pointer whitespace-nowrap"
            style={{ color: 'var(--color-accent)' }}
          >
            Retry
          </button>
        )}
      </div>
    </SettingRow>
  );
}

const themeOptions: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
];

export function SettingsPage() {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const conversations = useAppStore((s) => s.conversations);
  const serverInfo = useAppStore((s) => s.serverInfo);
  const [healthy, setHealthy] = useState<boolean | null>(null);
  const [speechBackendAvailable, setSpeechBackendAvailable] = useState<boolean | null>(null);
  const [ttsBackend, setTtsBackend] = useState<TtsHealth | null>(null);
  const [voiceEngines, setVoiceEngines] = useState<TtsEngine[]>([]);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<{ code: string; message: string } | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const [audioInputs, setAudioInputs] = useState<AudioDevice[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<AudioDevice[]>([]);
  const [inputDevice, setInputDevice] = useState(() => preferredInputDevice());
  const [outputDevice, setOutputDevice] = useState(() => preferredOutputDevice());
  const [testingAudio, setTestingAudio] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void listAudioDevices()
      .then(({ inputs, outputs }) => {
        if (!alive) return;
        setAudioInputs(inputs);
        setAudioOutputs(outputs);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const handleTestAudio = useCallback(async () => {
    setTestingAudio(true);
    setAudioError(null);
    try {
      await playTestTone(outputDevice || undefined);
    } catch (err) {
      setAudioError(err instanceof Error ? err.message : 'Test failed');
    } finally {
      setTestingAudio(false);
    }
  }, [outputDevice]);

  const playVoicePreview = useCallback(async (voiceId: string | undefined, languageCode: string, engine?: string) => {
    const sample =
      languageCode === 'nl' ? 'Hallo, dit is een voorbeeld van deze stem.'
      : languageCode === 'es' ? 'Hola, este es un ejemplo de esta voz.'
      : 'Hello, this is a preview of this voice.';
    const key = voiceId || 'default';
    setPreviewingVoice(key);
    setPreviewError(null);
    try {
      // allowFallback: false -- a preview must fail loudly, never play another voice.
      const blob = await synthesizeSpeech(sample, { voiceId: voiceId || undefined, language: languageCode, engine: engine || undefined, allowFallback: false });
      if (previewAudioRef.current) { previewAudioRef.current.pause(); }
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      previewAudioRef.current = audio;
      audio.onended = () => { URL.revokeObjectURL(url); setPreviewingVoice(null); };
      audio.onerror = () => { URL.revokeObjectURL(url); setPreviewingVoice(null); };
      await audio.play();
    } catch (err) {
      setPreviewingVoice(null);
      setPreviewError({
        code: languageCode,
        message: err instanceof Error ? err.message : 'Voice preview failed',
      });
    }
  }, []);
  const [saved, setSaved] = useState(false);

  const [autoUpdateEnabled, setAutoUpdateEnabled] = useState(() => !isAutoUpdateDisabled());
  const [updateCheckState, setUpdateCheckState] = useState<'idle' | 'checking' | 'available' | 'latest'>('idle');

  const handleAutoUpdateToggle = useCallback((enabled: boolean) => {
    setAutoUpdateEnabled(enabled);
    setAutoUpdateDisabled(!enabled);
  }, []);

  const handleCheckNow = useCallback(async () => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    setUpdateCheckState('checking');
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check();
      setUpdateCheckState(update ? 'available' : 'latest');
      setTimeout(() => setUpdateCheckState('idle'), 4000);
    } catch {
      setUpdateCheckState('idle');
    }
  }, []);

  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus>({ kind: 'loading' });
  const memoryRequestId = useRef(0);
  const [memoryEnabled, setMemoryEnabled] = useState(() => {
    try { return localStorage.getItem('myjarvis-memory-enabled') !== 'false'; } catch { return true; }
  });
  const [memoryBackend, setMemoryBackend] = useState(() => {
    try { return localStorage.getItem('myjarvis-memory-backend') || 'sqlite'; } catch { return 'sqlite'; }
  });
  const [memoryTopK, setMemoryTopK] = useState(() => {
    try { return parseInt(localStorage.getItem('myjarvis-memory-top-k') || '5'); } catch { return 5; }
  });
  const [memoryMinScore, setMemoryMinScore] = useState(() => {
    try { return parseFloat(localStorage.getItem('myjarvis-memory-min-score') || '0.1'); } catch { return 0.1; }
  });
  const [memoryMaxTokens, setMemoryMaxTokens] = useState(() => {
    try { return parseInt(localStorage.getItem('myjarvis-memory-max-tokens') || '2048'); } catch { return 2048; }
  });

  const [srcKind, setSrcKind] = useState<InferenceSource['kind']>('ollama');
  const [customHost, setCustomHost] = useState('http://localhost:1234/v1');
  const [customModel, setCustomModel] = useState('');
  const [customEngine, setCustomEngine] = useState('lmstudio');
  const [customKey, setCustomKey] = useState('');
  const [srcMsg, setSrcMsg] = useState('');

  useEffect(() => {
    getInferenceSource().then((s) => {
      setSrcKind(s.kind);
      if (s.host) setCustomHost(s.host);
      if (s.model) setCustomModel(s.model);
      if (s.engine) setCustomEngine(s.engine);
    }).catch(() => {});
  }, []);

  const saveSource = useCallback(async () => {
    try {
      if (srcKind === 'custom') {
        await setInferenceSource({ kind: 'custom', host: customHost, model: customModel, engine: customEngine, apiKey: customKey || undefined });
      } else {
        await setInferenceSource({ kind: 'ollama' });
      }
      setSrcMsg('Saved — restart the app to apply.');
    } catch (e: any) {
      setSrcMsg(e?.message ?? 'Failed to save.');
    }
  }, [srcKind, customHost, customModel, customEngine, customKey]);

  const refreshMemoryStatus = useCallback(async () => {
    const requestId = ++memoryRequestId.current;
    setMemoryStatus({ kind: 'loading' });
    try {
      const stats = await getMemoryStats();
      if (requestId === memoryRequestId.current) {
        setMemoryStatus({ kind: 'ready', stats });
      }
    } catch (error) {
      if (requestId === memoryRequestId.current) {
        setMemoryStatus({
          kind: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }, []);

  useEffect(() => {
    void refreshMemoryStatus();
    const onFocus = () => { void refreshMemoryStatus(); };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      ++memoryRequestId.current;
    };
  }, [refreshMemoryStatus, settings.apiUrl]);

  useEffect(() => {
    checkHealth().then(setHealthy);
    fetchSpeechHealth()
      .then((h) => setSpeechBackendAvailable(h.available))
      .catch(() => setSpeechBackendAvailable(false));
    fetchTtsHealth()
      .then((h) => setTtsBackend(h))
      .catch(() => setTtsBackend({ available: false }));
    fetchTtsEngines().then(setVoiceEngines);
  }, []);

  const showSaved = () => {
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  const handleExport = () => {
    const data = localStorage.getItem('myjarvis-conversations') || '{}';
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `myjarvis-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImport = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const data = JSON.parse(ev.target?.result as string);
          if (data.version === 1) {
            localStorage.setItem('myjarvis-conversations', JSON.stringify(data));
            useAppStore.getState().loadConversations();
            showSaved();
          }
        } catch {}
      };
      reader.readAsText(file);
    };
    input.click();
  };

  const [confirmClear, setConfirmClear] = useState(false);
  const handleClear = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      setTimeout(() => setConfirmClear(false), 3000);
      return;
    }
    localStorage.removeItem('myjarvis-conversations');
    useAppStore.getState().loadConversations();
    setConfirmClear(false);
    showSaved();
  };

  return (
    <div className="flex-1 overflow-y-auto px-6 py-10">
      <div className="max-w-2xl mx-auto">
        <header className="mb-6">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-lg font-semibold" style={{ color: 'var(--color-text)' }}>
              Settings
            </h1>
            {saved && (
              <span className="flex items-center gap-1 text-xs px-2 py-1 rounded-full" style={{
                background: 'var(--color-accent-subtle)',
                color: 'var(--color-success)',
              }}>
                <Check size={12} /> Saved
              </span>
            )}
          </div>
          <p className="text-sm mt-2 max-w-2xl" style={{ color: 'var(--color-text-secondary)' }}>
            App preferences — appearance, model defaults, keyboard shortcuts, and data management.
          </p>
        </header>

        <div className="flex flex-col gap-4">
          {/* Appearance */}
          <Section title="Appearance">
            <SettingRow label="Theme" description="Choose how myJarvis looks">
              <div className="flex gap-1 p-0.5 rounded-lg" style={{ background: 'var(--color-bg-secondary)' }}>
                {themeOptions.map((opt) => {
                  const isActive = settings.theme === opt.value;
                  return (
                    <button
                      key={opt.value}
                      onClick={() => { updateSettings({ theme: opt.value }); showSaved(); }}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer"
                      style={{
                        background: isActive ? 'var(--color-surface)' : 'transparent',
                        color: isActive ? 'var(--color-text)' : 'var(--color-text-tertiary)',
                        boxShadow: isActive ? 'var(--shadow-sm)' : 'none',
                      }}
                    >
                      <opt.icon size={14} />
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </SettingRow>
            <SettingRow label="Font size">
              <select
                value={settings.fontSize}
                onChange={(e) => { updateSettings({ fontSize: e.target.value as any }); showSaved(); }}
                className="text-sm px-3 py-1.5 rounded-lg outline-none cursor-pointer"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <option value="small">Small</option>
                <option value="default">Default</option>
                <option value="large">Large</option>
              </select>
            </SettingRow>
            <SettingRow
              label="Context Field text size"
              description="Size of the labels, snippets and mail bodies in the Context Field detail pane"
            >
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={1}
                  max={2.5}
                  step={0.05}
                  value={settings.contextFieldTextScale}
                  aria-label="Context Field text size"
                  onChange={(e) => {
                    updateSettings({ contextFieldTextScale: Number(e.target.value) });
                    showSaved();
                  }}
                  className="cursor-pointer"
                  style={{ width: 140, accentColor: 'var(--color-accent)' }}
                />
                <span
                  className="text-sm tabular-nums"
                  style={{ color: 'var(--color-text-secondary)', minWidth: 44, textAlign: 'right' }}
                >
                  {Math.round(settings.contextFieldTextScale * 100)}%
                </span>
              </div>
            </SettingRow>
            <SettingRow
              label="Menu over the page"
              description="The left menu opens over the page instead of pushing the page to the right. Click next to the menu to close it."
            >
              <button
                onClick={() => {
                  updateSettings({ sidebarOverlay: !settings.sidebarOverlay });
                  showSaved();
                }}
                aria-pressed={settings.sidebarOverlay}
                aria-label="Menu over the page"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.sidebarOverlay
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.sidebarOverlay
                      ? 'translateX(20px)'
                      : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Close the menu after a click"
              description="When the left menu is open, opening a chat or another view (Inbox, Cameras, ...) closes it again. Off keeps the menu open."
            >
              <button
                onClick={() => {
                  updateSettings({ sidebarCloseOnSelect: !settings.sidebarCloseOnSelect });
                  showSaved();
                }}
                aria-pressed={settings.sidebarCloseOnSelect}
                aria-label="Close the menu after a click"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.sidebarCloseOnSelect
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.sidebarCloseOnSelect
                      ? 'translateX(20px)'
                      : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Mails per page"
              description="How many mails the Mail view shows per page."
            >
              <select
                value={settings.mailPageSize}
                onChange={(event) => {
                  updateSettings({ mailPageSize: Number(event.target.value) });
                  showSaved();
                }}
                aria-label="Mails per page"
                className="px-2 py-1.5 rounded-lg text-sm cursor-pointer"
                style={{
                  background: 'var(--color-bg-tertiary)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text-secondary)',
                }}
              >
                {[25, 50, 100, 200, 500].map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
            </SettingRow>
            <SettingRow
              label="Background scan beam"
              description="The light band that scrolls down the backdrop. Turn it off to save GPU work."
            >
              <button
                onClick={() => {
                  updateSettings({ backgroundBeam: !settings.backgroundBeam });
                  showSaved();
                }}
                aria-pressed={settings.backgroundBeam}
                aria-label="Background scan beam"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.backgroundBeam
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.backgroundBeam ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
          </Section>

          {/* HUD orb */}
          <Section title="HUD orb">
            <SettingRow
              label="Anchor corner"
              description="The corner the orb keeps its distance from. Change the corner and the orb stays on the same spot."
            >
              <select
                value={settings.hudRingAnchor ?? 'top-right'}
                onChange={(e) => {
                  updateSettings({
                    hudRingAnchor: e.target.value as
                      | 'top-left'
                      | 'top-right'
                      | 'bottom-left'
                      | 'bottom-right',
                  });
                  showSaved();
                }}
                className="text-sm px-3 py-1.5 rounded-lg outline-none cursor-pointer"
                style={{
                  background: 'var(--color-bg-tertiary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <option value="top-right">Top right (default)</option>
                <option value="top-left">Top left</option>
                <option value="bottom-right">Bottom right</option>
                <option value="bottom-left">Bottom left</option>
              </select>
            </SettingRow>
          </Section>

          {/* Hand control */}
          <Section title="Hand control">
            <SettingRow
              label="Control the interface with your hands"
              description="Uses the webcam to follow your index finger. Pinch to click, pinch and move to drag. Camera frames stay on this Mac."
            >
              <div className="flex items-center gap-2">
                {settings.handControl && (
                  <span className="flex items-center gap-1 text-xs" style={{ color: 'var(--color-accent)' }}>
                    <Hand size={12} /> On
                  </span>
                )}
                <button
                  onClick={() => {
                    updateSettings({ handControl: !settings.handControl });
                    showSaved();
                  }}
                  aria-pressed={settings.handControl}
                  aria-label="Control the interface with your hands"
                  className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                  style={{
                    background: settings.handControl
                      ? 'var(--color-accent)'
                      : 'var(--color-bg-tertiary)',
                  }}
                >
                  <span
                    className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                    style={{
                      transform: settings.handControl ? 'translateX(20px)' : 'translateX(0)',
                      boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                    }}
                  />
                </button>
              </div>
            </SettingRow>
            <SettingRow
              label="Show the hand skeleton"
              description="On draws all hand points and bones in the camera preview. Off shows only the single pointer point on the screen."
            >
              <button
                onClick={() => {
                  updateSettings({ handSkeleton: !(settings.handSkeleton ?? true) });
                  showSaved();
                }}
                aria-pressed={settings.handSkeleton ?? true}
                aria-label="Show the hand skeleton"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background:
                    (settings.handSkeleton ?? true)
                      ? 'var(--color-accent)'
                      : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.handSkeleton ?? true) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Show a realistic hand around the pipes"
              description="On draws a hand shape around the skeleton, in the same color as the pipes."
            >
              <button
                onClick={() => {
                  updateSettings({ handRealHand: !(settings.handRealHand ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.handRealHand ?? false}
                aria-label="Show a realistic hand around the pipes"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background:
                    (settings.handRealHand ?? false)
                      ? 'var(--color-accent)'
                      : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.handRealHand ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Reverse scroll direction"
              description="On reverses the scroll direction when scrolling with a fist gesture."
            >
              <button
                onClick={() => {
                  updateSettings({ handScrollReverse: !(settings.handScrollReverse ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.handScrollReverse ?? false}
                aria-label="Reverse scroll direction"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background:
                    (settings.handScrollReverse ?? false)
                      ? 'var(--color-accent)'
                      : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.handScrollReverse ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Camera preview in its own window"
              description="Opens the preview in a separate window that you can drag to a second screen. Jarvis remembers the spot and whether the preview was open."
            >
              <button
                onClick={() => {
                  updateSettings({ handPreviewDetached: !(settings.handPreviewDetached ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.handPreviewDetached ?? false}
                aria-label="Camera preview in its own window"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background:
                    (settings.handPreviewDetached ?? false)
                      ? 'var(--color-accent)'
                      : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.handPreviewDetached ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="3D hand calibration"
              description="Saved values from the 3D hand calibration. Press Alt+C (or the button) while hand control is on."
            >
              <div className="flex items-center gap-2">
                {(() => {
                  const c = readHand3DCal();
                  return (
                    <span className="text-xs font-mono" style={{ color: 'var(--color-text-secondary)' }}>
                      rotX {c.rotX}° rotY {c.rotY}° rotZ {c.rotZ}° mirror {c.mirror} scale {c.scaleMult.toFixed(2)} depth {c.offsetZ}
                    </span>
                  );
                })()}
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent('myjarvis-hand3d-toggle-cal'))}
                  className="px-2 py-1 text-xs rounded"
                  style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-primary)' }}
                >
                  Kalibreren
                </button>
              </div>
            </SettingRow>
            <SettingRow
              label="Demo"
              description="See what hand control can do and how to use it"
            >
              <HandControlDemo />
            </SettingRow>
          </Section>

          {/* Face recognition */}
          <Section title="Face recognition">
            <SettingRow
              label="Show the face mesh overlay"
              description="Uses the webcam to detect a face and check who it is. Camera frames stay on this Mac."
            >
              <button
                onClick={() => {
                  updateSettings({ faceOverlay: !(settings.faceOverlay ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.faceOverlay ?? false}
                aria-label="Show the face mesh overlay"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.faceOverlay ?? false)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.faceOverlay ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Show the camera preview"
              description="The small preview in the bottom-right corner, in the same spot as the hand preview."
            >
              <button
                onClick={() => {
                  updateSettings({ facePreviewOpen: !(settings.facePreviewOpen ?? true) });
                  showSaved();
                }}
                aria-pressed={settings.facePreviewOpen ?? true}
                aria-label="Show the camera preview"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.facePreviewOpen ?? true)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.facePreviewOpen ?? true) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Preview in its own window"
              description="Move the preview to a second screen. Jarvis remembers the spot and the setting."
            >
              <button
                onClick={() => {
                  updateSettings({ facePreviewDetached: !(settings.facePreviewDetached ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.facePreviewDetached ?? false}
                aria-label="Preview in its own window"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.facePreviewDetached ?? false)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.facePreviewDetached ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Show the face mesh on the main screen"
              description="Draws the 478-point mesh over the whole Jarvis screen, like the hand pipes."
            >
              <button
                onClick={() => {
                  updateSettings({ faceMeshOnScreen: !(settings.faceMeshOnScreen ?? false) });
                  showSaved();
                }}
                aria-pressed={settings.faceMeshOnScreen ?? false}
                aria-label="Show the face mesh on the main screen"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.faceMeshOnScreen ?? false)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.faceMeshOnScreen ?? false) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Automatic face check"
              description="Checks every 3 seconds who is in front of the camera while a person is in view."
            >
              <button
                onClick={() => {
                  updateSettings({ faceAutoIdentify: !(settings.faceAutoIdentify ?? true) });
                  showSaved();
                }}
                aria-pressed={settings.faceAutoIdentify ?? true}
                aria-label="Automatic face check"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.faceAutoIdentify ?? true)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.faceAutoIdentify ?? true) ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow
              label="Match threshold"
              description="A higher value is stricter. 0.55 is the default for this model."
            >
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={0.3}
                  max={0.85}
                  step={0.01}
                  value={settings.faceThreshold ?? 0.55}
                  aria-label="Face match threshold"
                  onChange={(e) => {
                    updateSettings({ faceThreshold: Number(e.target.value) });
                    showSaved();
                  }}
                  className="cursor-pointer"
                  style={{ width: 120, accentColor: 'var(--color-accent)' }}
                />
                <span className="text-sm tabular-nums" style={{ color: 'var(--color-text-secondary)' }}>
                  {(settings.faceThreshold ?? 0.55).toFixed(2)}
                </span>
              </div>
            </SettingRow>
          </Section>

          {/* Users and roles */}
          <Section title="Users and roles" collapsible>
            <UsersSettings />
          </Section>

          {/* Browser */}
          <Section title="Browser">
            <SettingRow
              label="Open web pages inside Jarvis"
              description="When on, Jarvis shows the page in the in-app Browser view. When off, it opens in a separate browser tab."
            >
              <button
                onClick={() => {
                  updateSettings({ browserOpenInJarvis: !(settings.browserOpenInJarvis ?? true) });
                  showSaved();
                }}
                aria-pressed={settings.browserOpenInJarvis ?? true}
                aria-label="Open web pages inside Jarvis"
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: (settings.browserOpenInJarvis ?? true)
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: (settings.browserOpenInJarvis ?? true)
                      ? 'translateX(20px)'
                      : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
          </Section>

          {/* Connection */}
          <Section title="Connection">
            <SettingRow label="Server status" description={serverInfo ? `${serverInfo.engine} / ${serverInfo.model}` : 'Not connected'}>
              <div className="flex items-center gap-2">
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ background: healthy === true ? 'var(--color-success)' : healthy === false ? 'var(--color-error)' : 'var(--color-text-tertiary)' }}
                />
                <span className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                  {healthy === true ? 'Connected' : healthy === false ? 'Disconnected' : 'Checking...'}
                </span>
              </div>
            </SettingRow>
            <SettingRow label="API URL" description="Set if backend runs on a different port or host">
              <input
                type="text"
                value={settings.apiUrl}
                onChange={(e) => { updateSettings({ apiUrl: e.target.value }); showSaved(); }}
                placeholder="http://localhost:8000"
                className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              />
            </SettingRow>
            <SettingRow label="API key" description="Required only if the server was started with an API key">
              <input
                type="password"
                value={settings.apiKey}
                onChange={(e) => { updateSettings({ apiKey: e.target.value }); showSaved(); }}
                placeholder="MYJARVIS_API_KEY"
                autoComplete="off"
                className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              />
            </SettingRow>
          </Section>

          {/* Inference source */}
          <Section title="Inference source">
            <SettingRow label="Source" description="Where the app runs models. Applies after restart.">
              <select
                value={srcKind}
                onChange={(e) => { setSrcKind(e.target.value as InferenceSource['kind']); setSrcMsg(''); }}
                className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}
              >
                <option value="ollama">Bundled Ollama (default)</option>
                <option value="custom">Custom OpenAI-compatible server</option>
              </select>
            </SettingRow>
            {srcKind === 'custom' && (
              <>
                <SettingRow label="Server URL" description="e.g. LM Studio: http://localhost:1234/v1">
                  <input type="text" value={customHost} onChange={(e) => { setCustomHost(e.target.value); setSrcMsg(''); }} placeholder="http://localhost:1234/v1"
                    className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                    style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }} />
                </SettingRow>
                <SettingRow label="Model" description="Model id served by your endpoint">
                  <input type="text" value={customModel} onChange={(e) => { setCustomModel(e.target.value); setSrcMsg(''); }} placeholder="qwen2.5-7b-instruct"
                    className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                    style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }} />
                </SettingRow>
                <SettingRow label="Server type" description="OpenAI-compatible engine">
                  <select value={customEngine} onChange={(e) => { setCustomEngine(e.target.value); setSrcMsg(''); }}
                    className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                    style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}>
                    <option value="lmstudio">LM Studio</option>
                    <option value="vllm">vLLM</option>
                    <option value="sglang">SGLang</option>
                    <option value="llamacpp">llama.cpp</option>
                    <option value="mlx">MLX</option>
                  </select>
                </SettingRow>
                <SettingRow label="API key (optional)" description="Only if your server requires one">
                  <input type="password" value={customKey} onChange={(e) => { setCustomKey(e.target.value); setSrcMsg(''); }} placeholder="leave blank if none"
                    className="text-sm px-3 py-1.5 rounded-lg outline-none w-56"
                    style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text)', border: '1px solid var(--color-border)' }} />
                </SettingRow>
              </>
            )}
            <SettingRow label="" description={srcMsg}>
              <button onClick={saveSource}
                className="text-sm px-3 py-1.5 rounded-lg outline-none cursor-pointer"
                style={{ background: 'var(--color-accent, var(--color-bg-tertiary))', color: 'var(--color-text)', border: '1px solid var(--color-border)' }}>
                Save inference source
              </button>
            </SettingRow>
          </Section>

          {/* Models */}
          <Section title="Models">
            <SettingRow label="Local models (Ollama)" description="Models available for local inference">
              <OllamaModelList />
            </SettingRow>
            <div className="text-xs mt-2 px-1" style={{ color: 'var(--color-text-tertiary)' }}>
              Run <code className="px-1 py-0.5 rounded text-[11px]" style={{ background: 'var(--color-bg-tertiary)' }}>ollama pull &lt;model-name&gt;</code> in your terminal to add more models
            </div>
            <SettingRow label="Cloud providers" description="Green dot means API key is configured">
              <div className="flex flex-wrap gap-3">
                <CloudProviderStatus label="OpenAI" keyName="OPENAI_API_KEY" />
                <CloudProviderStatus label="Anthropic" keyName="ANTHROPIC_API_KEY" />
                <CloudProviderStatus label="Google" keyName="GEMINI_API_KEY" />
                <CloudProviderStatus label="OpenRouter" keyName="OPENROUTER_API_KEY" />
                <CloudProviderStatus label="Atlas Cloud" keyName="ATLASCLOUD_API_KEY" />
              </div>
            </SettingRow>
          </Section>

          {/* API Keys */}
          <Section title="API Keys">
            <SettingRow label="OpenAI" description="GPT-4, GPT-3.5, etc.">
              <ApiKeyInput keyName="OPENAI_API_KEY" placeholder="sk-..." />
            </SettingRow>
            <SettingRow label="Anthropic" description="Claude models">
              <ApiKeyInput keyName="ANTHROPIC_API_KEY" placeholder="sk-ant-..." />
            </SettingRow>
            <SettingRow label="Google" description="Gemini models">
              <ApiKeyInput keyName="GEMINI_API_KEY" placeholder="AI..." />
            </SettingRow>
            <SettingRow label="OpenRouter" description="Multi-provider routing">
              <ApiKeyInput keyName="OPENROUTER_API_KEY" placeholder="sk-or-..." />
            </SettingRow>
            <SettingRow label="Atlas Cloud" description="Models routed through Atlas Cloud">
              <ApiKeyInput keyName="ATLASCLOUD_API_KEY" placeholder="Atlas Cloud API key" />
            </SettingRow>
          </Section>

          {/* GitHub Copilot */}
          <Section title="GitHub Copilot">
            <SettingRow
              label="Token"
              description="Copilot token for the OpenAI-compatible endpoint. Saved on this machine in credentials.toml, never in git."
            >
              <ApiKeyInput keyName="UZU_API_KEY" placeholder="Copilot token" toolName="copilot" />
            </SettingRow>
            <SettingRow label="Models" description="Models this token serves. Click one to use it in chat.">
              <CopilotModelList />
            </SettingRow>
          </Section>

          {/* Tools */}
          <Section title="Tools">
            <SettingRow label="Web Search" description="Tavily key for web search tool">
              <ApiKeyInput keyName="TAVILY_API_KEY" placeholder="tvly-..." toolName="web_search" />
            </SettingRow>
          </Section>

          {/* Data sources */}
          <Section title="Data sources">
            <SettingRow label="Proxmox VE" description="Nodes, VMs and containers as a data source">
              <ProxmoxStatusRow />
            </SettingRow>
            <SettingRow
              label="Home Assistant"
              description="Connect to a local Home Assistant instance through its MCP server. URL and token are saved on this machine, never in git."
            >
              <HomeAssistantConnect />
            </SettingRow>
            <SettingRow label="HA cameras to show" description="Select which Home Assistant cameras appear on the Cameras page. Unsupported cameras (no snapshot) are disabled.">
              <HaDomainSelection domain="camera" />
            </SettingRow>
            <SettingRow label="HA lights to show" description="Select which Home Assistant lights are shown. All by default.">
              <HaDomainSelection domain="light" />
            </SettingRow>
            <SettingRow label="HA media players to show" description="Select which Home Assistant media players are shown. All by default.">
              <HaDomainSelection domain="media_player" />
            </SettingRow>
            <SettingRow label="HA switches to show" description="Select which Home Assistant switches are shown. All by default.">
              <HaDomainSelection domain="switch" />
            </SettingRow>
            <SettingRow label="HA climate to show" description="Select which Home Assistant climate devices are shown. All by default.">
              <HaDomainSelection domain="climate" />
            </SettingRow>
            <SettingRow label="HA covers to show" description="Select which Home Assistant covers are shown. All by default.">
              <HaDomainSelection domain="cover" />
            </SettingRow>
            <SettingRow label="HA fans to show" description="Select which Home Assistant fans are shown. All by default.">
              <HaDomainSelection domain="fan" />
            </SettingRow>
            <SettingRow label="HA locks to show" description="Select which Home Assistant locks are shown. All by default.">
              <HaDomainSelection domain="lock" />
            </SettingRow>
            <SettingRow label="Google Drive" description="Show Google Drive as a connectable data source (default off)">
              <button
                onClick={() => { updateSettings({ googleDriveEnabled: !settings.googleDriveEnabled }); showSaved(); }}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.googleDriveEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.googleDriveEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
          </Section>

          {/* Memory */}
          <Section title="Memory">
            <MemoryStatusRow status={memoryStatus} onRetry={() => { void refreshMemoryStatus(); }} />
            <SettingRow label="Use memory context" description="Automatically inject relevant memories into conversations">
              <button
                onClick={() => {
                  const next = !memoryEnabled;
                  setMemoryEnabled(next);
                  try { localStorage.setItem('myjarvis-memory-enabled', String(next)); } catch {}
                  showSaved();
                }}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: memoryEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: memoryEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Memory backend" description="Which retrieval engine to use">
              <select
                value={memoryBackend}
                onChange={(e) => {
                  setMemoryBackend(e.target.value);
                  try { localStorage.setItem('myjarvis-memory-backend', e.target.value); } catch {}
                  showSaved();
                }}
                className="text-sm px-3 py-1.5 rounded-lg outline-none cursor-pointer"
                style={{
                  background: 'var(--color-bg-secondary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <option value="sqlite">sqlite</option>
                <option value="faiss">faiss</option>
                <option value="bm25">bm25</option>
                <option value="colbert">colbert</option>
                <option value="hybrid">hybrid</option>
              </select>
            </SettingRow>
            <SettingRow label="Results to inject" description={`${memoryTopK}`}>
              <input
                type="range"
                min="1"
                max="20"
                step="1"
                value={memoryTopK}
                onChange={(e) => {
                  const v = parseInt(e.target.value);
                  setMemoryTopK(v);
                  try { localStorage.setItem('myjarvis-memory-top-k', String(v)); } catch {}
                  showSaved();
                }}
                className="w-32 cursor-pointer accent-[var(--color-accent)]"
              />
            </SettingRow>
            <SettingRow label="Min relevance score" description={`${memoryMinScore}`}>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={memoryMinScore}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  setMemoryMinScore(v);
                  try { localStorage.setItem('myjarvis-memory-min-score', String(v)); } catch {}
                  showSaved();
                }}
                className="w-32 cursor-pointer accent-[var(--color-accent)]"
              />
            </SettingRow>
            <SettingRow label="Max context tokens" description={`${memoryMaxTokens}`}>
              <input
                type="range"
                min="256"
                max="8192"
                step="256"
                value={memoryMaxTokens}
                onChange={(e) => {
                  const v = parseInt(e.target.value);
                  setMemoryMaxTokens(v);
                  try { localStorage.setItem('myjarvis-memory-max-tokens', String(v)); } catch {}
                  showSaved();
                }}
                className="w-32 cursor-pointer accent-[var(--color-accent)]"
              />
            </SettingRow>
          </Section>

          {/* Model defaults */}
          <Section title="Model Defaults">
            <SettingRow label="Temperature" description={`${settings.temperature}`}>
              <input
                type="range"
                min="0"
                max="2"
                step="0.1"
                value={settings.temperature}
                onChange={(e) => { updateSettings({ temperature: parseFloat(e.target.value) }); showSaved(); }}
                className="w-32 cursor-pointer accent-[var(--color-accent)]"
              />
            </SettingRow>
            <SettingRow label="Max tokens" description={`${settings.maxTokens}`}>
              <input
                type="range"
                min="256"
                max="32768"
                step="256"
                value={settings.maxTokens}
                onChange={(e) => { updateSettings({ maxTokens: parseInt(e.target.value) }); showSaved(); }}
                className="w-32 cursor-pointer accent-[var(--color-accent)]"
              />
            </SettingRow>
          </Section>

          {/* Speech */}
          <Section title="Speech">
            <SettingRow label="Speech-to-Text" description="Enable microphone input for voice dictation">
              <button
                onClick={() => { updateSettings({ speechEnabled: !settings.speechEnabled }); showSaved(); }}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.speechEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.speechEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Auto-send after silence" description="Stop recording and send automatically when you stop speaking">
              <button
                onClick={() => { updateSettings({ voiceAutoSend: !settings.voiceAutoSend }); showSaved(); }}
                disabled={!settings.speechEnabled}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.voiceAutoSend && settings.speechEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                  opacity: settings.speechEnabled ? 1 : 0.4,
                  cursor: settings.speechEnabled ? 'pointer' : 'default',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.voiceAutoSend && settings.speechEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Text-to-Speech" description="Show a read-aloud button on assistant replies">
              <button
                onClick={() => { updateSettings({ voiceOutputEnabled: !settings.voiceOutputEnabled }); showSaved(); }}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.voiceOutputEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.voiceOutputEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Speak replies to spoken questions" description="Read a reply aloud only when you asked by voice. Typed questions stay silent.">
              <button
                onClick={() => { updateSettings({ voiceAutoplay: !settings.voiceAutoplay }); showSaved(); }}
                disabled={!settings.voiceOutputEnabled}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.voiceAutoplay && settings.voiceOutputEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                  opacity: settings.voiceOutputEnabled ? 1 : 0.4,
                  cursor: settings.voiceOutputEnabled ? 'pointer' : 'default',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.voiceAutoplay && settings.voiceOutputEnabled ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Voice" description="Backend and voice used for spoken replies">
              <div className="flex items-center gap-2">
                <span
                  className="w-2 h-2 rounded-full"
                  style={{
                    background: ttsBackend?.available ? 'var(--color-success)' : 'var(--color-text-tertiary)',
                  }}
                />
                <span className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                  {ttsBackend === null ? 'Checking...'
                    : ttsBackend.available ? `${ttsBackend.backend}${ttsBackend.voice_id ? ` / ${ttsBackend.voice_id}` : ''}`
                    : 'Not configured'}
                </span>
              </div>
            </SettingRow>
            {VOICE_ENGINE_LABELS.map(({ id, label }) => {
              const info = voiceEngines.find((e) => e.id === id);
              const enabled = settings.voiceEnginesEnabled?.[id] ?? true;
              const available = info?.available === true;
              return (
                <SettingRow
                  key={`engine-${id}`}
                  label={label}
                  description={voiceEngines.length === 0
                    ? 'Checking availability...'
                    : available ? 'Available on this server' : 'Not available right now; the default voice is used'}
                  descriptionColor={voiceEngines.length === 0 || available ? undefined : '#f59e0b'}
                >
                  <button
                    disabled={!available}
                    onClick={() => {
                      if (!available) return;
                      updateSettings({ voiceEnginesEnabled: { ...settings.voiceEnginesEnabled, [id]: !enabled } });
                      showSaved();
                    }}
                    className="relative w-11 h-6 rounded-full transition-colors"
                    style={{
                      background: enabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                      opacity: available ? 1 : 0.4,
                      cursor: available ? 'pointer' : 'not-allowed',
                    }}
                    aria-pressed={enabled}
                  >
                    <span
                      className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                      style={{
                        transform: enabled ? 'translateX(20px)' : 'translateX(0)',
                        boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                      }}
                    />
                  </button>
                </SettingRow>
              );
            })}
            <SettingRow
              label="Reply in the language of the question"
              description="Detects Dutch, English or Spanish and instructs the model to answer in that same language"
            >
              <button
                onClick={() => { updateSettings({ replyInInputLanguage: !settings.replyInInputLanguage }); showSaved(); }}
                className="relative w-11 h-6 rounded-full transition-colors cursor-pointer"
                style={{
                  background: settings.replyInInputLanguage ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform bg-white"
                  style={{
                    transform: settings.replyInInputLanguage ? 'translateX(20px)' : 'translateX(0)',
                    boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                  }}
                />
              </button>
            </SettingRow>
            {LANGUAGES.map(({ code, label, native }) => (
              <SettingRow
                key={code}
                label={`${label} voice`}
                description={previewError?.code === code
                  ? previewError.message
                  : `Voice used when a reply in ${native} is read aloud`}
                descriptionColor={previewError?.code === code ? 'var(--color-error)' : undefined}
              >
                <select
                  value={settings.voiceEngines?.[code] ?? ''}
                  onChange={(e) => {
                    // A voice id from one engine does not exist in another, so reset it.
                    updateSettings({
                      voiceEngines: { ...settings.voiceEngines, [code]: e.target.value },
                      voiceIds: { ...settings.voiceIds, [code]: '' },
                    });
                    showSaved();
                  }}
                  className="w-36 px-2 py-1.5 mr-2 rounded-lg text-xs outline-none cursor-pointer"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    border: '1px solid var(--color-border)',
                    color: 'var(--color-text)',
                  }}
                  aria-label={`Engine for ${label}`}
                >
                  <option value="">Default engine</option>
                  {VOICE_ENGINE_LABELS.map(({ id, label: engineLabel }) => {
                    const info = voiceEngines.find((e) => e.id === id);
                    const enabled = settings.voiceEnginesEnabled?.[id] ?? true;
                    const usable = enabled && info?.available === true;
                    return (
                      <option key={id} value={id} disabled={!usable}>
                        {engineLabel}{usable ? '' : ' (unavailable)'}
                      </option>
                    );
                  })}
                </select>
                <select
                  value={settings.voiceIds?.[code] ?? ''}
                  onChange={(e) => {
                    updateSettings({ voiceIds: { ...settings.voiceIds, [code]: e.target.value } });
                    showSaved();
                  }}
                  className="w-44 px-3 py-1.5 rounded-lg text-xs outline-none cursor-pointer"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    border: '1px solid var(--color-border)',
                    color: 'var(--color-text)',
                  }}
                >
                  <option value="">
                    Default{ttsBackend?.voice_id ? ` (${ttsBackend.voice_id})` : ''}
                  </option>
                  {(() => {
                    const engineId = settings.voiceEngines?.[code];
                    const engineInfo = engineId
                      ? voiceEngines.find((e) => e.id === engineId)
                      : undefined;
                    const list = engineId
                      ? engineInfo?.voices ?? []
                      : ttsBackend?.voices?.length ? ttsBackend.voices : DEFAULT_TTS_VOICES;
                    // Cartesia and others publish a name per voice; show it
                    // instead of the raw id.
                    const names = engineInfo?.voice_names;
                    return list.map((id) => (
                      <option key={id} value={id}>{names?.[id] ?? ttsVoiceLabel(id)}</option>
                    ));
                  })()}
                </select>
                <button
                  type="button"
                  onClick={() => void playVoicePreview(settings.voiceIds?.[code] || undefined, code, settings.voiceEngines?.[code] || undefined)}
                  disabled={previewingVoice !== null || !ttsBackend?.available}
                  title="Preview this voice"
                  className="ml-2 px-2 py-1 rounded text-xs cursor-pointer inline-flex items-center gap-1"
                  style={{
                    background: 'var(--color-bg-secondary)',
                    border: '1px solid var(--color-border)',
                    color: 'var(--color-text)',
                    opacity: (previewingVoice !== null || !ttsBackend?.available) ? 0.5 : 1,
                  }}
                >
                  <Play size={12} />
                  {previewingVoice === (settings.voiceIds?.[code] || 'default') ? '...' : 'Play'}
                </button>
              </SettingRow>
            ))}
            <SettingRow label="Backend status" description="Requires Whisper, Deepgram, or another speech backend">
              <div className="flex items-center gap-2">
                <span
                  className="w-2 h-2 rounded-full"
                  style={{
                    background: speechBackendAvailable === true ? 'var(--color-success)'
                      : speechBackendAvailable === false ? 'var(--color-text-tertiary)'
                      : 'var(--color-text-tertiary)',
                  }}
                />
                <span className="text-xs" style={{ color: 'var(--color-text-secondary)' }}>
                  {speechBackendAvailable === null ? 'Checking...'
                    : speechBackendAvailable ? 'Available'
                    : 'Not configured'}
                </span>
              </div>
            </SettingRow>
            {!speechBackendAvailable && speechBackendAvailable !== null && (
              <div className="text-xs mt-2 px-1" style={{ color: 'var(--color-text-tertiary)' }}>
                Set up a speech backend to use voice input.
              </div>
            )}
          </Section>

          {/* Audio devices */}
          <Section title="Audio devices">
            <SettingRow label="Microphone" description="Used for voice input and the wake word">
              <select
                value={inputDevice}
                onChange={(e) => {
                  setInputDevice(e.target.value);
                  try { localStorage.setItem(INPUT_KEY, e.target.value); } catch { /* ignore */ }
                }}
                className="w-52 px-3 py-1.5 rounded-lg text-xs outline-none cursor-pointer"
                style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              >
                <option value="">System default</option>
                {audioInputs.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                ))}
              </select>
            </SettingRow>
            <SettingRow label="Speakers" description="Used for spoken replies. Browsers without device choice use the system output.">
              <select
                value={outputDevice}
                onChange={(e) => {
                  setOutputDevice(e.target.value);
                  try { localStorage.setItem(OUTPUT_KEY, e.target.value); } catch { /* ignore */ }
                }}
                className="w-52 px-3 py-1.5 rounded-lg text-xs outline-none cursor-pointer"
                style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              >
                <option value="">System default</option>
                {audioOutputs.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>{d.label}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => void handleTestAudio()}
                disabled={testingAudio}
                className="ml-2 px-2 py-1 rounded text-xs cursor-pointer inline-flex items-center gap-1"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text)',
                  opacity: testingAudio ? 0.5 : 1,
                }}
              >
                <Play size={12} />
                {testingAudio ? '...' : 'Test'}
              </button>
            </SettingRow>
            {audioError && (
              <div className="text-xs mt-2 px-1" style={{ color: 'var(--color-text-tertiary)' }}>
                {audioError}
              </div>
            )}
          </Section>

          {/* Data */}
          <Section title="Data">
            <SettingRow label="Conversations" description={`${conversations.length} stored locally`}>
              <div className="flex gap-2">
                <button
                  onClick={handleExport}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                  style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-tertiary)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
                >
                  <Download size={12} /> Export
                </button>
                <button
                  onClick={handleImport}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                  style={{ background: 'var(--color-bg-secondary)', color: 'var(--color-text-secondary)', border: '1px solid var(--color-border)' }}
                  onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--color-bg-tertiary)')}
                  onMouseLeave={(e) => (e.currentTarget.style.background = 'var(--color-bg-secondary)')}
                >
                  <Upload size={12} /> Import
                </button>
              </div>
            </SettingRow>
            <SettingRow label="Clear all data" description="Permanently delete all conversations">
              <button
                onClick={handleClear}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer"
                style={{
                  color: confirmClear ? 'white' : 'var(--color-error)',
                  background: confirmClear ? 'var(--color-error)' : 'transparent',
                  border: '1px solid var(--color-error)',
                }}
                onMouseEnter={(e) => { if (!confirmClear) e.currentTarget.style.background = 'rgba(220,38,38,0.1)'; }}
                onMouseLeave={(e) => { if (!confirmClear) e.currentTarget.style.background = 'transparent'; }}
              >
                <Trash2 size={12} /> {confirmClear ? 'Click again to confirm' : 'Clear'}
              </button>
            </SettingRow>
          </Section>

          {/* Updates */}
          <Section title="Updates">
            <SettingRow label="Auto-update" description="Check for new desktop builds automatically every 30 minutes">
              <button
                onClick={() => handleAutoUpdateToggle(!autoUpdateEnabled)}
                className="relative inline-flex h-5 w-9 items-center rounded-full transition-colors"
                style={{ background: autoUpdateEnabled ? 'var(--color-accent)' : 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
              >
                <span
                  className="inline-block h-3.5 w-3.5 rounded-full transition-transform"
                  style={{
                    background: 'white',
                    transform: autoUpdateEnabled ? 'translateX(18px)' : 'translateX(2px)',
                  }}
                />
              </button>
            </SettingRow>
            <SettingRow label="Check for updates" description="Manually check for a new version right now">
              <button
                onClick={handleCheckNow}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors"
                style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)', cursor: 'pointer' }}
                disabled={updateCheckState === 'checking'}
              >
                <RefreshCw size={12} className={updateCheckState === 'checking' ? 'animate-spin' : ''} />
                {updateCheckState === 'checking' && 'Checking...'}
                {updateCheckState === 'available' && 'Update available — see banner above'}
                {updateCheckState === 'latest' && 'Already up to date'}
                {updateCheckState === 'idle' && 'Check now'}
              </button>
            </SettingRow>
          </Section>

          {/* About */}
          <Section title="About">
            <div className="text-sm" style={{ color: 'var(--color-text-secondary)' }}>
              <p className="mb-2">
                <span className="font-semibold" style={{ color: 'var(--color-text)' }}>myJarvis</span> — Programming abstractions for on-device AI.
              </p>
              <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
                Part of Intelligence Per Watt, a research initiative at Stanford SAIL.
              </p>
              <div className="flex gap-3 mt-3 text-xs">
                <a
                  href="https://myjarvis.stanford.edu/"
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: 'var(--color-accent)' }}
                >
                  Project site
                </a>
              </div>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}
