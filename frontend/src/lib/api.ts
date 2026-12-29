import type { ModelInfo, SavingsData, ServerInfo } from '../types';
import { SUPABASE_ANON_KEY, SUPABASE_URL } from './supabase';
import { serializeToolCallArguments } from './tool-call';

// ---------------------------------------------------------------------------
// Supabase config
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export const isTauri = () => typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__;

export type CloudKeyStatus = Record<string, boolean>;

// Pseudo-tool name under which cloud provider keys are persisted. The server
// declares these keys in TOOL_CREDENTIALS ("cloud") and injects them into its
// environment, where cloud_router._load_keys() reads them.
const CLOUD_KEY_TOOL = 'cloud';

export async function getCloudKeyStatus(): Promise<CloudKeyStatus> {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const rows = await invoke<Array<{ key: string; set: boolean }>>('get_cloud_key_status');
      return Object.fromEntries(rows.map((row) => [row.key, row.set]));
    } catch (e: any) {
      throw new Error(e?.message ?? e ?? 'Failed to read cloud key status');
    }
  }
  // Browser session: the server exposes presence-only status (never values).
  return await fetchToolCredentialStatus(CLOUD_KEY_TOOL);
}

export async function saveCloudKey(keyName: string, keyValue: string): Promise<void> {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('save_cloud_key', { keyName, keyValue });
    } catch (e: any) {
      throw new Error(e?.message ?? e ?? 'Failed to save cloud key');
    }
    return;
  }
  await saveToolCredentials(CLOUD_KEY_TOOL, { [keyName]: keyValue });
}

export async function deleteCloudKey(keyName: string): Promise<void> {
  if (isTauri()) {
    return await saveCloudKey(keyName, '');
  }
  await deleteToolCredential(CLOUD_KEY_TOOL, keyName);
}

// Cached API base URL fetched from the Tauri backend at startup.
// This avoids hardcoding the port — the Rust backend is the single
// source of truth for JARVIS_PORT.
let _tauriApiBase: string | null = null;

/** Pre-fetch the API base URL from the Tauri backend (call once at init). */
export async function initApiBase(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    _tauriApiBase = await invoke<string>('get_api_base');
  } catch {
    // Command may not exist on older builds; fall through to default.
  }
}

const DESKTOP_API_FALLBACK = 'http://127.0.0.1:8000';

const getSettingsApiUrl = (): string => {
  try {
    const raw = localStorage.getItem('myjarvis-settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.apiUrl) return parsed.apiUrl.replace(/\/+$/, '');
    }
  } catch {}
  return '';
};

export const getBase = (): string => {
  const settingsUrl = getSettingsApiUrl();
  if (settingsUrl) return settingsUrl;
  if (import.meta.env.VITE_API_URL) return import.meta.env.VITE_API_URL;
  if (isTauri()) return _tauriApiBase || DESKTOP_API_FALLBACK;
  return '';
};

// Resolve the local server API key (MYJARVIS_API_KEY). When `jarvis serve`
// is started with a key, AuthMiddleware 401s every /v1 and /api request that
// lacks a Bearer token — so the frontend must send it (#266). Sourced from the
// same settings blob as the API URL, with an optional build-time env override.
// Returns '' when unset, so a keyless local server keeps working unchanged.
export const getApiKey = (): string => {
  try {
    const raw = localStorage.getItem('myjarvis-settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.apiKey) return String(parsed.apiKey);
    }
  } catch {}
  if (import.meta.env.VITE_MYJARVIS_API_KEY) {
    return import.meta.env.VITE_MYJARVIS_API_KEY as string;
  }
  return '';
};

// Build request headers with the Bearer Authorization token when a local key
// is configured, merging any caller-supplied headers. Adds no Authorization
// header when no key is set, so keyless local dev is byte-for-byte unchanged.
export const authHeaders = (
  extra: Record<string, string> = {},
): Record<string, string> => {
  const key = getApiKey();
  let session = '';
  try {
    session = localStorage.getItem('myjarvis-session') || '';
  } catch {
    // Storage can be blocked; the session cookie still applies.
  }
  const headers: Record<string, string> = { ...extra };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (session) headers['X-Jarvis-Session'] = session;
  return headers;
};

// Centralized fetch for the local server: prepends getBase() and injects the
// Bearer auth header (when a key is set) on every call. Using this everywhere
// guarantees no /v1 or /api request is sent without auth — the bug in #266 was
// that direct fetch() calls omitted the header and 401'd. `path` is the
// server-relative path (e.g. "/v1/savings").
export const apiFetch = (
  path: string,
  init: RequestInit = {},
): Promise<Response> => {
  const headers = authHeaders(
    (init.headers as Record<string, string> | undefined) ?? {},
  );
  return fetch(`${getBase()}${path}`, { ...init, headers });
};

async function tauriInvoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  const apiUrl = getBase();
  return invoke<T>(command, { apiUrl, ...args });
}

// ---------------------------------------------------------------------------
// Setup status (desktop only)
// ---------------------------------------------------------------------------

export interface SetupStatus {
  phase: string;
  detail: string;
  ollama_ready: boolean;
  server_ready: boolean;
  model_ready: boolean;
  error: string | null;
  source: 'unconfigured' | 'ollama' | 'custom';
  requires_source: boolean;
}

export async function getSetupStatus(): Promise<SetupStatus | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<SetupStatus>('get_setup_status');
  } catch {
    return null;
  }
}

/** Start desktop services after an inference source has been persisted. */
export async function startBackend(): Promise<void> {
  if (!isTauri()) throw new Error('The desktop backend is available in the desktop app only.');
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke<void>('start_backend');
  } catch (e: any) {
    throw new Error(e?.message ?? e ?? 'Failed to start the desktop backend');
  }
}

/** Stop an in-flight setup and return the desktop to its inert source chooser. */
export async function resetInferenceSource(): Promise<void> {
  if (!isTauri()) throw new Error('Inference setup recovery is available in the desktop app only.');
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke<void>('reset_inference_source');
  } catch (e: any) {
    throw new Error(e?.message ?? e ?? 'Failed to reset inference setup');
  }
}

// ---------------------------------------------------------------------------
// API functions
// ---------------------------------------------------------------------------

export async function fetchModels(): Promise<ModelInfo[]> {
  if (isTauri()) {
    try {
      const result = await tauriInvoke<{ data?: ModelInfo[] }>('fetch_models');
      return result?.data || [];
    } catch {
      // Fall through to fetch
    }
  }
  const res = await apiFetch(`/v1/models`);
  if (!res.ok) throw new Error(`Failed to fetch models: ${res.status}`);
  const data = await res.json();
  return data.data || [];
}

export interface CopilotModels {
  host: string;
  configured: boolean;
  models: string[];
}

/** Models served by the saved GitHub Copilot token (Settings > Models). */
export async function fetchCopilotModels(): Promise<CopilotModels> {
  const res = await apiFetch(`/v1/copilot/models`);
  if (!res.ok) throw new Error(`Failed to fetch Copilot models: ${res.status}`);
  const data = await res.json();
  return {
    host: data.host || '',
    configured: Boolean(data.configured),
    models: data.models || [],
  };
}

/** Rebuild the Copilot engine after the token changed, so no restart is needed. */
export async function reloadCopilot(): Promise<void> {
  const res = await apiFetch(`/v1/copilot/reload`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed to reload Copilot engine: ${res.status}`);
}

export interface HomeAssistantStatus {
  configured: boolean;
  url: string;
  verify?: boolean;
  tools: string[];
  tool_count: number;
  message: string;
  connected: boolean;
}

export async function fetchHomeAssistantStatus(): Promise<HomeAssistantStatus> {
  const res = await apiFetch(`/v1/home-assistant/status`);
  if (!res.ok) throw new Error(`Failed to fetch Home Assistant status: ${res.status}`);
  return await res.json();
}

export async function reloadHomeAssistant(): Promise<HomeAssistantStatus> {
  const res = await apiFetch(`/v1/home-assistant/reload`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed to reload Home Assistant: ${res.status}`);
  return await res.json();
}

export async function fetchRecommendedModel(): Promise<{ model: string; reason: string }> {
  const res = await apiFetch(`/v1/recommended-model`);
  if (!res.ok) return { model: '', reason: 'Failed to fetch' };
  return res.json();
}

export async function pullModel(modelName: string): Promise<void> {
  // In Tauri, go through the Rust backend directly (avoids CORS / timeout
  // issues with long model downloads via fetch).
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('pull_ollama_model', { modelName });
      return;
    } catch (e: any) {
      throw new Error(e?.message || e || 'Download failed');
    }
  }
  const res = await apiFetch(`/v1/models/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelName }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`Failed to pull model: ${detail}`);
  }
}

export async function deleteModel(modelName: string): Promise<void> {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('delete_ollama_model', { modelName });
      return;
    } catch (e: any) {
      throw new Error(e?.message || e || 'Delete failed');
    }
  }
  const res = await apiFetch(`/v1/models/${encodeURIComponent(modelName)}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => res.statusText);
    throw new Error(`Failed to delete model: ${detail}`);
  }
}

const _CLOUD_PREFIXES = ['gpt-', 'o1-', 'o3-', 'o4-', 'claude-', 'gemini-', 'openrouter/'];

export async function preloadModel(modelName: string, owner?: string): Promise<void> {
  // Cloud models don't need Ollama preloading
  if (owner === 'litellm' || _CLOUD_PREFIXES.some(p => modelName.startsWith(p))) {
    return;
  }
  // Trigger Ollama to load the model into memory (empty prompt, no generation).
  try {
    const res = await apiFetch(`/v1/ollama/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName, prompt: '', keep_alive: '5m' }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`Preload failed: ${res.status}`);
  } catch (e: any) {
    if (e.name === 'TimeoutError') throw new Error('Model load timed out (120s)');
    throw e;
  }
}

export async function fetchSavings(): Promise<SavingsData> {
  const res = await apiFetch(`/v1/savings`);
  if (!res.ok) throw new Error(`Failed to fetch savings: ${res.status}`);
  return res.json();
}

export async function fetchServerInfo(): Promise<ServerInfo> {
  const res = await apiFetch(`/v1/info`);
  if (!res.ok) throw new Error(`Failed to fetch server info: ${res.status}`);
  return res.json();
}

export interface ServerMemoryInfo {
  available: boolean;
  mem_pct?: number | null;
  cpu_pct?: number | null;
  used_bytes?: number | null;
  total_bytes?: number | null;
  reason?: string;
}

export async function fetchServerMemory(): Promise<ServerMemoryInfo> {
  const res = await apiFetch(`/v1/server/memory`);
  if (!res.ok) throw new Error(`Failed to fetch server memory: ${res.status}`);
  return res.json();
}

export interface ServerProcessInfo {
  pid: number;
  user: string;
  cpu_pct: number;
  mem_pct: number;
  rss_bytes: number;
  name: string;
  command: string;
}

export interface ServerStats {
  available: boolean;
  reason?: string;
  hostname?: string;
  platform?: string;
  cpu_pct?: number;
  cpu_count?: number;
  load_avg?: number[];
  mem_total_bytes?: number;
  mem_used_bytes?: number;
  mem_available_bytes?: number;
  mem_pct?: number;
  swap_total_bytes?: number;
  swap_used_bytes?: number;
  swap_pct?: number;
  uptime_seconds?: number;
  processes?: ServerProcessInfo[];
}

export async function fetchServerStats(): Promise<ServerStats> {
  const res = await apiFetch(`/v1/server/stats`);
  if (!res.ok) throw new Error(`Failed to fetch server stats: ${res.status}`);
  return res.json();
}

export interface ServerProcessDetail {
  pid: number;
  ppid: number;
  parent_name: string;
  name: string;
  user: string;
  status: string;
  command: string;
  cmdline: string[];
  exe: string;
  cwd: string;
  cpu_pct: number;
  mem_pct: number;
  rss_bytes: number;
  vms_bytes: number;
  threads: number;
  nice: number;
  open_files: number | null;
  create_time: number;
  uptime_seconds: number;
  own_server: boolean;
}

export async function fetchServerProcess(pid: number): Promise<ServerProcessDetail> {
  const res = await apiFetch(`/v1/server/process/${pid}`);
  if (!res.ok) {
    let detail = `Failed to fetch process: ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) detail = String(body.detail);
    } catch {}
    throw new Error(detail);
  }
  return res.json();
}

export async function killServerProcess(pid: number): Promise<void> {
  const res = await apiFetch(`/v1/server/process/${pid}/kill`, { method: 'POST' });
  if (!res.ok) {
    let detail = `Failed to kill process: ${res.status}`;
    try {
      const body = await res.json();
      if (body?.detail) detail = String(body.detail);
    } catch {}
    throw new Error(detail);
  }
}

export async function checkHealth(): Promise<boolean> {
  if (isTauri()) {
    try {
      await tauriInvoke('check_health', { apiUrl: getBase() });
      return true;
    } catch {
      return false;
    }
  }
  // In the browser, hit /health relative to the page origin so the request
  // flows through whatever path is already serving the SPA — the Vite
  // proxy in dev, FastAPI's static mount in prod. This avoids the
  // false-negative "Cannot reach backend" banner when getBase() points at
  // an absolute URL the browser can't reach directly.
  //
  // If /health itself fails for any reason (proxy quirk, stale service
  // worker, etc.) fall back to an arbitrary API endpoint we know the rest
  // of the app polls successfully. If THAT also fails we genuinely can't
  // reach the backend.
  const probe = async (url: string): Promise<boolean> => {
    try {
      const res = await fetch(url, { cache: 'no-store' });
      return res.ok;
    } catch {
      return false;
    }
  };
  // In browser mode Vite serves the SPA on a different port than the API.
  // Probe the configured API base first; the relative fallback supports
  // production deployments where both are served from one origin.
  const base = getBase().replace(/\/+$/, '');
  if (base && await probe(`${base}/health`)) return true;
  if (await probe('/health')) return true;
  if (base && await probe(`${base}/v1/connectors`)) return true;
  return probe('/v1/connectors');
}

export async function fetchEnergy(): Promise<unknown> {
  if (isTauri()) {
    try {
      return await tauriInvoke('fetch_energy', { apiUrl: getBase() });
    } catch {}
  }
  const res = await apiFetch(`/v1/telemetry/energy`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function fetchTelemetry(): Promise<unknown> {
  if (isTauri()) {
    try {
      return await tauriInvoke('fetch_telemetry', { apiUrl: getBase() });
    } catch {}
  }
  const res = await apiFetch(`/v1/telemetry/stats`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function fetchTraces(limit: number = 50): Promise<unknown> {
  if (isTauri()) {
    try {
      return await tauriInvoke('fetch_traces', { apiUrl: getBase(), limit });
    } catch {}
  }
  const res = await apiFetch(`/v1/traces?limit=${limit}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export interface LoggedAction {
  ts: number;
  channel: string;
  tool: string;
  args: string;
  result: string;
  success: boolean;
  latency_ms: number | null;
}

/** The redacted action log: every tool call that Jarvis really ran. */
export async function fetchActions(limit: number = 100): Promise<LoggedAction[]> {
  const capped = Math.max(1, Math.min(Math.floor(limit), 500));
  const res = await apiFetch(`/v1/actions?limit=${capped}`);
  if (!res.ok) throw new Error(`Failed to load actions: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.actions) ? data.actions : [];
}

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

export interface TranscriptionResult {
  text: string;
  language: string | null;
  confidence: number | null;
  duration_seconds: number;
}

export interface SpeechHealth {
  available: boolean;
  backend?: string;
  reason?: string;
}

export interface VoiceIdStatus {
  active: boolean;
  enrolled: boolean;
  model: boolean;
  enabled?: boolean;
  lines: string[];
  threshold: number;
}

/** Local Voice ID (speaker verification) status of the server. */
export async function fetchVoiceIdStatus(): Promise<VoiceIdStatus> {
  const res = await apiFetch('/v1/voice/me');
  if (!res.ok) throw new Error(`Failed to load Voice ID status: ${res.status}`);
  return res.json();
}

/** Upload the owner's clips and save the voiceprint on the server Mac. */
export async function enrollVoiceId(clips: Blob[]): Promise<void> {
  const form = new FormData();
  clips.forEach((clip, i) => form.append(`clip${i}`, clip, `clip${i}.wav`));
  const res = await apiFetch('/v1/voice/me', { method: 'POST', body: form });
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : '';
    } catch {
      // keep the status-only message
    }
    throw new Error(detail || `Voice enrollment failed: ${res.status}`);
  }
}

/** Delete the voiceprint; everyone is heard again. */
export async function forgetVoiceId(): Promise<void> {
  const res = await apiFetch('/v1/voice/me', { method: 'DELETE' });
  if (!res.ok) throw new Error(`Failed to delete the voiceprint: ${res.status}`);
}

export async function transcribeAudio(
  audioBlob: Blob,
  filename = 'recording.webm',
  language?: string,
  hotwords?: string,
): Promise<TranscriptionResult> {
  if (isTauri()) {
    try {
      const buffer = await audioBlob.arrayBuffer();
      return await tauriInvoke<TranscriptionResult>('transcribe_audio', {
        audioData: Array.from(new Uint8Array(buffer)),
        filename,
        language: language || null,
        hotwords: hotwords || null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(msg || 'Transcription failed');
    }
  }
  const formData = new FormData();
  formData.append('file', audioBlob, filename);
  // Forcing a language keeps short clips from being auto-detected wrong.
  if (language) formData.append('language', language);
  if (hotwords) formData.append('hotwords', hotwords);
  const res = await apiFetch(`/v1/speech/transcribe`, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) {
    let detail = "";
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : "";
    } catch {
      // Keep the status-only message below when the body is not JSON.
    }
    throw new Error(detail || `Transcription failed: ${res.status}`);
  }
  return res.json();
}

export interface InstantCommandResult {
  matched: boolean;
  ok?: boolean;
  text?: string;
  lines?: string[];
  error?: string;
  results?: Array<{ line: string; status: string; reason?: string }>;
}

/** Try a short voice command (e.g. "scroll down", "open Safari") before the model.
 *
 * Gives up after 3 seconds so normal speech never waits on a slow or
 * unreachable server: on timeout or error it reports no match and the
 * transcript goes to the model as usual.
 */
export async function tryInstantCommand(text: string): Promise<InstantCommandResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await apiFetch('/v1/screen/instant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!res.ok) return { matched: false };
    return await res.json();
  } catch {
    return { matched: false };
  } finally {
    clearTimeout(timer);
  }
}

export interface ScreenAgentStatus {
  mode: string;
  stopped: boolean;
  private_capture: boolean;
  macos: boolean;
}

export async function fetchScreenStatus(): Promise<ScreenAgentStatus | null> {
  try {
    const res = await apiFetch('/v1/screen/status');
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function setScreenMode(mode: string): Promise<boolean> {
  try {
    const res = await apiFetch('/v1/screen/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function stopScreenAgent(): Promise<boolean> {
  try {
    const res = await apiFetch('/v1/screen/stop', { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}

export async function resetScreenAgent(): Promise<boolean> {
  try {
    const res = await apiFetch('/v1/screen/reset', { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}

export async function transcribeLipRead(
  videoBlob: Blob,
  filename = 'clip.webm',
): Promise<{ text: string }> {
  const formData = new FormData();
  formData.append('file', videoBlob, filename);
  const res = await apiFetch(`/v1/speech/lipread`, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : '';
    } catch {
      // Keep the status-only message below when the body is not JSON.
    }
    throw new Error(detail || `Lip-read failed: ${res.status}`);
  }
  return res.json();
}

export interface TtsHealth {
  available: boolean;
  backend?: string;
  voice_id?: string;
  speed?: number;
  /** Voice ids the active backend offers (empty when it cannot list them). */
  voices?: string[];
  reason?: string;
}

export interface TtsEngine {
  id: string;
  available: boolean;
  default_voice?: string;
  voices?: string[];
  /** Display names per voice id, when the engine publishes them. */
  voice_names?: Record<string, string>;
}

export async function fetchTtsEngines(): Promise<TtsEngine[]> {
  const res = await apiFetch(`/v1/speech/tts/engines`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.engines || [];
}

export async function synthesizeSpeech(
  text: string,
  opts: { voiceId?: string; speed?: number; language?: string; engine?: string; allowFallback?: boolean; signal?: AbortSignal } = {},
): Promise<Blob> {
  const res = await apiFetch(`/v1/speech/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      voice_id: opts.voiceId,
      speed: opts.speed,
      engine: opts.engine,
      // false: a failed engine must report its error, not be replaced by another.
      allow_fallback: opts.allowFallback,
      // The local backend speaks every language with one Supertonic 3 model.
      language: opts.language,
    }),
    signal: opts.signal,
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : '';
    } catch {
      // Keep the status-only message below when the body is not JSON.
    }
    throw new Error(detail || `Speech synthesis failed: ${res.status}`);
  }
  return res.blob();
}

export interface TranslateResponse {
  text: string;
  target_language: string;
}

/** Translate one chat message with the selected chat model. */
export async function translateText(
  text: string,
  targetLanguage: string,
  model?: string,
  signal?: AbortSignal,
): Promise<TranslateResponse> {
  const res = await apiFetch(`/v1/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      target_language: targetLanguage,
      ...(model ? { model } : {}),
    }),
    signal,
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = typeof body.detail === 'string' ? body.detail : '';
    } catch {
      // Keep the status-only message below when the body is not JSON.
    }
    throw new Error(detail || `Translation failed: ${res.status}`);
  }
  return res.json();
}

export type VoiceSignalState = 'idle' | 'listening' | 'thinking' | 'speaking';

/** Mirror the browser's voice state to the server's local signal bus. */
export async function postVoiceState(state: VoiceSignalState): Promise<void> {
  const res = await apiFetch(`/v1/speech/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state }),
  });
  if (!res.ok) throw new Error(`Voice state failed: ${res.status}`);
}

/** Mirror a listening waveform (amplitudes 0..1) to the signal bus. */
export async function postVoiceWaveform(samples: number[]): Promise<void> {
  const res = await apiFetch(`/v1/speech/waveform`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples }),
  });
  if (!res.ok) throw new Error(`Voice waveform failed: ${res.status}`);
}

export async function fetchTtsHealth(): Promise<TtsHealth> {
  const res = await apiFetch(`/v1/speech/tts/health`);
  if (!res.ok) return { available: false };
  return res.json();
}

export async function fetchSpeechHealth(): Promise<SpeechHealth> {
  if (isTauri()) {
    try {
      return await tauriInvoke<SpeechHealth>('speech_health');
    } catch {
      return { available: false };
    }
  }
  const res = await apiFetch(`/v1/speech/health`);
  if (!res.ok) return { available: false };
  return res.json();
}

// ---------------------------------------------------------------------------
// Agent Manager
// ---------------------------------------------------------------------------

export interface ManagedAgentConfig extends Record<string, unknown> {
  schedule_type?: string;
  schedule_value?: string | number;
}

export interface ManagedAgent {
  id: string;
  name: string;
  agent_type: string;
  config: ManagedAgentConfig;
  status: 'idle' | 'running' | 'paused' | 'error' | 'archived' | 'needs_attention' | 'budget_exceeded' | 'stalled';
  summary_memory: string;
  created_at: number;
  updated_at: number;
  // Runtime stats
  total_runs?: number;
  total_cost?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  last_run_at?: number | null;
  // Budget
  budget?: number;
  // Learning
  learning_enabled?: boolean;
  // Live progress
  current_activity?: string;
}

export interface AgentTask {
  id: string;
  agent_id: string;
  description: string;
  status: 'pending' | 'active' | 'completed' | 'failed';
  progress: Record<string, unknown>;
  findings: unknown[];
  created_at: number;
}

export interface ChannelBinding {
  id: string;
  agent_id: string;
  channel_type: string;
  config: Record<string, unknown>;
  session_id: string;
  routing_mode: string;
}

export interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  source: 'built-in' | 'user';
  agent_type: string;
  [key: string]: unknown;
}

export interface PersistedToolCall {
  tool: string;
  arguments: string;
  result?: string;
  success?: boolean;
  latency?: number;
}

export interface AgentMessage {
  id: string;
  agent_id: string;
  direction: 'user_to_agent' | 'agent_to_user';
  content: string;
  mode: 'immediate' | 'queued';
  status: 'pending' | 'delivered' | 'responded';
  created_at: number;
  tool_calls?: PersistedToolCall[] | null;
}

export async function fetchManagedAgents(): Promise<ManagedAgent[]> {
  const res = await apiFetch(`/v1/managed-agents`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.agents || [];
}

export async function fetchManagedAgent(agentId: string): Promise<ManagedAgent> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function createManagedAgent(body: {
  name: string;
  agent_type?: string;
  template_id?: string;
  config?: Record<string, unknown>;
}): Promise<ManagedAgent> {
  const res = await apiFetch(`/v1/managed-agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function updateManagedAgent(
  agentId: string,
  body: Partial<{ name: string; agent_type: string; config: Record<string, unknown> }>,
): Promise<ManagedAgent> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function deleteManagedAgent(agentId: string): Promise<void> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export async function pauseManagedAgent(agentId: string): Promise<void> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/pause`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export async function resumeManagedAgent(agentId: string): Promise<void> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/resume`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export async function fetchAgentTasks(agentId: string): Promise<AgentTask[]> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/tasks`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.tasks || [];
}

export async function createAgentTask(agentId: string, description: string): Promise<AgentTask> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ description }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function fetchAgentChannels(agentId: string): Promise<ChannelBinding[]> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/channels`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.bindings || [];
}

export async function bindAgentChannel(
  agentId: string,
  channelType: string,
  config?: Record<string, unknown>,
): Promise<ChannelBinding> {
  const res = await fetch(
    `${getBase()}/v1/managed-agents/${agentId}/channels`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel_type: channelType,
        config: config || {},
        routing_mode: 'dedicated',
      }),
    },
  );
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function unbindAgentChannel(
  agentId: string,
  bindingId: string,
): Promise<void> {
  const res = await fetch(
    `${getBase()}/v1/managed-agents/${agentId}/channels/${bindingId}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

// -- SendBlue auto-setup helpers ------------------------------------------

export async function sendblueVerify(
  apiKeyId: string,
  apiSecretKey: string,
): Promise<{ valid: boolean; numbers: string[]; raw: unknown }> {
  const res = await apiFetch(`/v1/channels/sendblue/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key_id: apiKeyId, api_secret_key: apiSecretKey }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || `Verification failed: ${res.status}`);
  }
  return res.json();
}

export async function sendblueRegisterWebhook(
  apiKeyId: string,
  apiSecretKey: string,
  webhookUrl: string,
): Promise<{ registered: boolean; status: number }> {
  const res = await apiFetch(`/v1/channels/sendblue/register-webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key_id: apiKeyId,
      api_secret_key: apiSecretKey,
      webhook_url: webhookUrl,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || `Webhook registration failed: ${res.status}`);
  }
  return res.json();
}

export async function sendblueTest(
  apiKeyId: string,
  apiSecretKey: string,
  fromNumber: string,
  toNumber: string,
): Promise<{ sent: boolean; status: number }> {
  const res = await apiFetch(`/v1/channels/sendblue/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key_id: apiKeyId,
      api_secret_key: apiSecretKey,
      from_number: fromNumber,
      to_number: toNumber,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(err.detail || `Test message failed: ${res.status}`);
  }
  return res.json();
}

export async function sendblueHealth(): Promise<{ channel_connected: boolean; bridge_wired: boolean; ready: boolean }> {
  const res = await apiFetch(`/v1/channels/sendblue/health`);
  if (!res.ok) return { channel_connected: false, bridge_wired: false, ready: false };
  return res.json();
}

export async function fetchTemplates(): Promise<AgentTemplate[]> {
  const res = await apiFetch(`/v1/templates`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.templates || [];
}

export async function runManagedAgent(agentId: string): Promise<void> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/run`, { method: 'POST' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(body.detail || `Failed: ${res.status}`);
  }
}

export async function recoverManagedAgent(agentId: string): Promise<{ recovered: boolean; checkpoint: unknown }> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/recover`, { method: 'POST' });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: res.statusText }));
    throw new Error(body.detail || `Failed: ${res.status}`);
  }
  return res.json();
}

export async function fetchAgentState(agentId: string): Promise<{
  agent: ManagedAgent;
  tasks: AgentTask[];
  channels: ChannelBinding[];
  messages: AgentMessage[];
  checkpoint: unknown;
}> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/state`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export interface AgentToolCallStart {
  tool: string;
  arguments: string;
}

export interface AgentToolCallEnd {
  tool: string;
  success: boolean;
  latency: number;
  result?: string;
}

export async function sendAgentMessage(
  agentId: string,
  content: string,
  mode: 'immediate' | 'queued' = 'queued',
  callbacks?: {
    onProgress?: (label: string) => void;
    onContentDelta?: (delta: string, fullContent: string) => void;
    onToolCallStart?: (info: AgentToolCallStart) => void;
    onToolCallEnd?: (info: AgentToolCallEnd) => void;
    onDone?: (fullContent: string, usage?: Record<string, number>, telemetry?: Record<string, unknown>) => void;
  },
): Promise<AgentMessage> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, mode, stream: true }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);

  // If streaming, consume the SSE response so the agent runs
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/event-stream') && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let fullContent = '';
    let buffer = '';
    let lastUsage: Record<string, number> | undefined;
    let lastTelemetry: Record<string, unknown> | undefined;
    let currentEvent: string | undefined;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('event: ')) {
            currentEvent = line.slice(7).trim();
            continue;
          }
          if (!line.startsWith('data: ')) {
            if (line.trim() === '') currentEvent = undefined;
            continue;
          }
          const data = line.slice(6);
          if (data === '[DONE]') {
            currentEvent = undefined;
            continue;
          }
          const evName = currentEvent;
          currentEvent = undefined;

          if (evName === 'tool_call_start') {
            try {
              const parsed = JSON.parse(data);
              callbacks?.onToolCallStart?.({
                tool: parsed.tool,
                arguments: serializeToolCallArguments(parsed.arguments),
              });
            } catch {
              /* skip */
            }
            continue;
          }
          if (evName === 'tool_call_end') {
            try {
              const parsed = JSON.parse(data);
              callbacks?.onToolCallEnd?.({
                tool: parsed.tool,
                success: !!parsed.success,
                latency: typeof parsed.latency === 'number' ? parsed.latency : 0,
                result: parsed.result,
              });
            } catch {
              /* skip */
            }
            continue;
          }

          try {
            const chunk = JSON.parse(data);
            // Deep-research branch still uses tool_progress in a data chunk
            const toolProgress = chunk.choices?.[0]?.tool_progress;
            if (toolProgress) {
              callbacks?.onProgress?.(toolProgress);
            }
            const delta = chunk.choices?.[0]?.delta?.content || '';
            if (delta) {
              fullContent += delta;
              callbacks?.onContentDelta?.(delta, fullContent);
            }
            if (chunk.usage) lastUsage = chunk.usage;
            if (chunk.telemetry) lastTelemetry = chunk.telemetry;
          } catch {
            /* skip malformed chunks */
          }
        }
      }
    } catch { /* stream ended */ }

    callbacks?.onDone?.(fullContent, lastUsage, lastTelemetry);

    return {
      id: '',
      agent_id: agentId,
      direction: 'agent_to_user',
      content: fullContent,
      mode,
      status: 'delivered',
      created_at: Date.now() / 1000,
    };
  }

  return res.json();
}

/**
 * Ask the agent a question by triggering an ad-hoc run.
 *
 * Posts the question as an `immediate`, non-streamed message — the backend
 * stores it and spawns a real agent tick (`execute_tick`) that consumes it as
 * the run's input (tools, trace, and all), rather than a raw one-shot chat.
 * Returns immediately with the stored user message; progress is observed via
 * the `/v1/agents/events` WebSocket and the resulting trace.
 */
export async function askAgent(agentId: string, content: string): Promise<AgentMessage> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, mode: 'immediate', stream: false }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

export async function fetchAgentMessages(agentId: string): Promise<AgentMessage[]> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/messages`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.messages || [];
}

export async function fetchErrorAgents(): Promise<ManagedAgent[]> {
  const res = await apiFetch(`/v1/agents/errors`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.agents || [];
}

// ---------------------------------------------------------------------------
// Agent Learning + Traces
// ---------------------------------------------------------------------------

export interface LearningLogEntry {
  id: string;
  agent_id: string;
  event_type: string;
  description: string;
  data: Record<string, unknown>;
  created_at: number;
}

export interface AgentTrace {
  id: string;
  outcome: string;
  duration: number;
  started_at: number;
  steps: number;
  error_message?: string;
  metadata?: Record<string, unknown>;
}

export interface ToolInfo {
  name: string;
  description: string;
  category: string;
  source: 'tool' | 'channel';
  requires_credentials: boolean;
  credential_keys: string[];
  configured: boolean;
}

export async function fetchAvailableTools(): Promise<ToolInfo[]> {
  const res = await apiFetch(`/v1/tools`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.tools || [];
}

export async function saveToolCredentials(
  toolName: string,
  credentials: Record<string, string>,
): Promise<void> {
  const res = await apiFetch(`/v1/tools/${toolName}/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(credentials),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export async function fetchToolCredentialStatus(
  toolName: string,
): Promise<Record<string, boolean>> {
  const res = await apiFetch(`/v1/tools/${toolName}/credentials/status`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return await res.json();
}

export async function deleteToolCredential(
  toolName: string,
  keyName: string,
): Promise<void> {
  const res = await apiFetch(
    `/v1/tools/${encodeURIComponent(toolName)}/credentials/${encodeURIComponent(keyName)}`,
    { method: 'DELETE' },
  );
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export interface AgentTraceDetail {
  id: string;
  agent: string;
  outcome: string;
  duration: number;
  started_at: number;
  steps: Array<{
    step_type: string;
    input: unknown;
    output: string;
    duration: number;
    metadata: Record<string, unknown>;
  }>;
}

export async function fetchLearningLog(agentId: string): Promise<LearningLogEntry[]> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/learning`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.learning_log || [];
}

export async function triggerLearning(agentId: string): Promise<void> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/learning/run`, { method: 'POST' });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

export async function fetchAgentTraces(agentId: string, limit = 20): Promise<AgentTrace[]> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/traces?limit=${limit}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.traces || [];
}

export async function fetchAgentTrace(agentId: string, traceId: string): Promise<AgentTraceDetail> {
  const res = await apiFetch(`/v1/managed-agents/${agentId}/traces/${traceId}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Leaderboard savings submission (Supabase)
// ---------------------------------------------------------------------------

export interface SavingsSubmission {
  anon_id: string;
  display_name: string;
  email: string;
  total_calls: number;
  total_tokens: number;
  dollar_savings: number;
  energy_wh_saved: number;
  flops_saved: number;
  token_counting_version?: number;
}

export async function submitSavings(data: SavingsSubmission): Promise<boolean> {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return false;
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/savings_entries?on_conflict=anon_id`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          Prefer: 'resolution=merge-duplicates',
        },
        body: JSON.stringify(data),
      },
    );
    return res.ok || res.status === 201 || res.status === 200;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

export interface MemorySearchResult {
  content: string;
  score: number;
  metadata: Record<string, unknown>;
}

export interface MemoryStats {
  entries: number;
  backend: string;
  [key: string]: unknown;
}

export interface MemoryConfig {
  backend: string;
  // Set by the server when the native `myjarvis_rust` extension is missing,
  // so the UI can show the real cause instead of a healthy-looking config.
  available?: boolean;
  detail?: string | null;
  context_from_memory: boolean;
  context_top_k: number;
  context_min_score: number;
  context_max_tokens: number;
}

/**
 * Extract the server's `detail` message from a failed JSON response so the UI
 * surfaces the real cause (e.g. "myjarvis_rust extension is not installed")
 * instead of a blanket fallback string (#502).
 */
async function memoryErrorDetail(res: Response, fallback: string): Promise<string> {
  try {
    const data = await res.json();
    if (data && typeof data.detail === 'string' && data.detail) return data.detail;
  } catch {
    // Non-JSON body — fall through to the generic message below.
  }
  return fallback;
}

export async function getMemoryStats(): Promise<MemoryStats> {
  let res: Response;
  try {
    res = await apiFetch(`/v1/memory/stats`);
  } catch {
    throw new Error('Could not reach the myJarvis API. Check the server status and API URL, then retry.');
  }
  if (!res.ok) {
    const detail = await memoryErrorDetail(res, 'Memory status request failed');
    throw new Error(`${detail} (HTTP ${res.status})`);
  }
  return res.json();
}

export async function searchMemory(query: string, topK: number = 5): Promise<MemorySearchResult[]> {
  const res = await apiFetch(`/v1/memory/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, top_k: topK }),
  });
  if (!res.ok) throw new Error('Failed to search memory');
  const data = await res.json();
  return data.results;
}

export interface ArchivedEmail {
  docId: string;
  subject: string;
  from: string;
  date: string;
  body: string;
  url: string;
  source: string;
  /** The indexing account exposes IMAP write actions for this message. */
  actionable: boolean;
}

export type ArchivedMailAction = 'read' | 'trash';

/** Mark an archived mail read, or move it to Trash, in its own mailbox. */
export async function actOnEmail(
  docId: string,
  action: ArchivedMailAction,
): Promise<string> {
  const res = await apiFetch('/v1/emails/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ doc_id: docId, action }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(String(data?.detail ?? 'Mail action failed'));
  return String(data?.message ?? 'Done');
}

/** Mail from the local connector index that involves one address. */
export async function fetchEmailsForAddress(
  address: string,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<ArchivedEmail[]> {
  const params = new URLSearchParams({ address });
  if (opts.limit) params.set('limit', String(opts.limit));
  const res = await apiFetch(`/v1/emails?${params.toString()}`, { signal: opts.signal });
  if (!res.ok) throw new Error('Could not load mail for this address');
  const data = await res.json();
  const messages = Array.isArray(data?.messages) ? data.messages : [];
  return messages.map(
    (message: Record<string, unknown>): ArchivedEmail => ({
      docId: String(message.doc_id ?? ''),
      subject: String(message.subject ?? ''),
      from: String(message.from ?? ''),
      date: String(message.date ?? ''),
      body: String(message.body ?? ''),
      url: String(message.url ?? ''),
      source: String(message.source ?? ''),
      actionable: message.actionable === true,
    }),
  );
}

// ---------------------------------------------------------------------------
// Inbox (catalogued unread mail + archive/black-hole/unsubscribe actions)
// ---------------------------------------------------------------------------

export interface InboxMail {
  account: string;
  uid: string;
  subject: string;
  sender: string;
  sender_addr: string;
  date: string;
  date_ts: number;
  category: string;
  priority: string;
  reply_expected: boolean;
  reply_state: string;
  unsub_url: string;
  unsub_mailto: string;
  /** 'unread', or 'read' when the mail was already seen in the mailbox. */
  state: string;
  /** Whether the mail carries at least one attachment. */
  has_attachments: boolean;
}

export interface InboxAccount {
  id: string;
  email: string;
  unread: number;
  catalogued: number;
  needs_reply: number;
  items: InboxMail[];
}

export interface InboxSnapshot {
  accounts: InboxAccount[];
  total_unread: number;
  scanned_at: number;
  errors?: { account: string; error: string }[];
  busy?: boolean;
}

function mapInbox(data: Record<string, unknown>): InboxSnapshot {
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  return {
    total_unread: Number(data.total_unread ?? 0),
    scanned_at: Number(data.scanned_at ?? 0),
    busy: data.busy === true,
    errors: Array.isArray(data.errors)
      ? (data.errors as { account: string; error: string }[])
      : undefined,
    accounts: accounts.map((raw) => {
      const account = raw as Record<string, unknown>;
      const items = Array.isArray(account.items) ? account.items : [];
      return {
        id: String(account.id ?? ''),
        email: String(account.email ?? ''),
        unread: Number(account.unread ?? 0),
        catalogued: Number(account.catalogued ?? items.length),
        needs_reply: Number(account.needs_reply ?? 0),
        items: items.map((entry) => {
          const mail = entry as Record<string, unknown>;
          return {
            account: String(mail.account ?? ''),
            uid: String(mail.uid ?? ''),
            subject: String(mail.subject ?? '(geen onderwerp)'),
            sender: String(mail.sender ?? ''),
            sender_addr: String(mail.sender_addr ?? ''),
            date: String(mail.date ?? ''),
            date_ts: Number(mail.date_ts ?? 0),
            category: String(mail.category ?? ''),
            priority: String(mail.priority ?? ''),
            reply_expected: mail.reply_expected === true,
            reply_state: String(mail.reply_state ?? ''),
            unsub_url: String(mail.unsub_url ?? ''),
            unsub_mailto: String(mail.unsub_mailto ?? ''),
            state: String(mail.state ?? 'unread'),
            has_attachments: mail.has_attachments === true,
          };
        }),
      };
    }),
  };
}

export interface InboxQuery {
  /** Free text matched against subject, sender and sender address. */
  query?: string;
  /** Also return mail that is no longer unread. */
  includeRead?: boolean;
}

export async function fetchInbox(opts: InboxQuery = {}): Promise<InboxSnapshot> {
  const params = new URLSearchParams();
  if (opts.query) params.set('q', opts.query);
  if (opts.includeRead) params.set('include_read', 'true');
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const res = await apiFetch(`/v1/mailbox${suffix}`);
  if (!res.ok) throw new Error('Kon de inbox niet laden');
  return mapInbox(await res.json());
}

export async function refreshInbox(opts: InboxQuery = {}): Promise<InboxSnapshot> {
  const params = new URLSearchParams();
  if (opts.query) params.set('q', opts.query);
  if (opts.includeRead) params.set('include_read', 'true');
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const res = await apiFetch(`/v1/mailbox/refresh${suffix}`, { method: 'POST' });
  if (!res.ok) throw new Error('Kon de inbox niet verversen');
  return mapInbox(await res.json());
}

export interface InboxMessage {
  uid: string;
  subject: string;
  from: string;
  to: string;
  date: string;
  body: string;
  body_html?: string;
}

export async function fetchInboxMessage(
  account: string,
  uid: string,
): Promise<InboxMessage> {
  const params = new URLSearchParams({ account, uid });
  const res = await apiFetch(`/v1/mailbox/message?${params.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Kon de mail niet openen'));
  return data.message as InboxMessage;
}

export async function inboxAction(
  account: string,
  uid: string,
  action: 'archive' | 'trash',
): Promise<{ ok: boolean; message?: string; detail?: string }> {
  const res = await apiFetch('/v1/mailbox/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, uid, action }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Actie mislukt'));
  return data as { ok: boolean; message?: string; detail?: string };
}

export interface UnsubscribeInfo {
  available: boolean;
  url: string;
  mailto: string;
  trusted: boolean;
  reason: string;
}

export async function inboxUnsubscribeInfo(account: string, uid: string): Promise<UnsubscribeInfo> {
  const params = new URLSearchParams({ account, uid });
  const res = await apiFetch(`/v1/mailbox/unsubscribe?${params.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Geen uitschrijfinfo'));
  return data as UnsubscribeInfo;
}

export async function inboxUnsubscribe(
  account: string,
  uid: string,
): Promise<{ ok: boolean; detail?: string; address?: string; mode?: string }> {
  const res = await apiFetch('/v1/mailbox/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, uid }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Uitschrijven mislukt'));
  return data as { ok: boolean; detail?: string; address?: string; mode?: string };
}

export interface MailAttachment {
  filename: string;
  size: number;
  content_type: string;
}

export async function fetchMailAttachments(
  account: string,
  uid: string,
): Promise<MailAttachment[]> {
  const params = new URLSearchParams({ account, uid });
  const res = await apiFetch(`/v1/mailbox/attachments?${params.toString()}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Kon bijlagen niet laden'));
  const list = Array.isArray(data?.attachments) ? data.attachments : [];
  return list.map((entry: Record<string, unknown>) => ({
    filename: String(entry.filename ?? ''),
    size: Number(entry.size ?? 0),
    content_type: String(entry.content_type ?? 'application/octet-stream'),
  }));
}

export async function inboxReply(
  account: string,
  uid: string,
  body: string,
  subject = '',
): Promise<{ ok: boolean; detail?: string }> {
  const res = await apiFetch('/v1/mailbox/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account, uid, body, subject }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(data?.detail ?? 'Versturen mislukt'));
  return data as { ok: boolean; detail?: string };
}

export async function downloadMailAttachment(
  account: string,
  uid: string,
  filename: string,
): Promise<Blob> {
  const params = new URLSearchParams({ account, uid, filename });
  const res = await apiFetch(`/v1/mailbox/attachment?${params.toString()}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? 'Kon bijlage niet downloaden'));
  }
  return await res.blob();
}

export async function storeMemory(content: string, metadata?: Record<string, unknown>): Promise<void> {
  const res = await apiFetch(`/v1/memory/store`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, metadata }),
  });
  if (!res.ok) throw new Error(await memoryErrorDetail(res, 'Failed to store memory'));
}

export async function indexMemoryPath(path: string): Promise<{ chunks_indexed: number; note?: string }> {
  const res = await apiFetch(`/v1/memory/index`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) throw new Error(await memoryErrorDetail(res, 'Failed to index path'));
  return res.json();
}

export async function getMemoryConfig(): Promise<MemoryConfig> {
  const res = await apiFetch(`/v1/memory/config`);
  if (!res.ok) throw new Error('Failed to fetch memory config');
  return res.json();
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export interface ApprovalScope {
  kind: 'once' | 'url' | 'urls' | 'file' | 'folder' | 'folders' | 'tool' | 'all' | string;
  value?: string;
  label: string;
}

export interface PendingApproval {
  id: string;
  action_type: string;
  description: string;
  payload: Record<string, unknown>;
  permission_key: string;
  tier: 'trivial' | 'low' | 'medium' | 'high';
  status: string;
  created_at: string;
  expires_at: string;
  scopes?: ApprovalScope[];
}

export async function fetchPendingApprovals(): Promise<PendingApproval[]> {
  const res = await apiFetch(`/v1/approvals/pending`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return data.actions || [];
}

export async function approveAction(
  actionId: string,
  scope: string = 'once',
  reason?: string,
): Promise<{ scope?: string; remembered?: { key: string; label: string } }> {
  const res = await apiFetch(`/v1/approvals/${actionId}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope, ...(reason?.trim() ? { reason: reason.trim() } : {}) }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  return res.json().catch(() => ({}));
}

export async function denyAction(actionId: string, reason?: string): Promise<void> {
  const res = await apiFetch(`/v1/approvals/${actionId}/deny`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason?.trim() ? { reason: reason.trim() } : {}),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

// ---------------------------------------------------------------------------
// Home Assistant cameras
// ---------------------------------------------------------------------------

export interface HACamera {
  entity_id: string;
  name: string;
  state: string;
  supported_features?: number | null;
  supported?: boolean;
}

export interface HAEntity {
  entity_id: string;
  name: string;
  state: string;
  supported_features?: number | null;
  supported?: boolean;
}

export async function fetchHACameras(): Promise<HACamera[]> {
  const res = await apiFetch(`/v1/home-assistant/cameras`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.cameras) ? data.cameras : [];
}

export async function fetchHACameraSnapshot(entityId: string): Promise<Blob> {
  const res = await apiFetch(`/v1/home-assistant/camera/${encodeURIComponent(entityId)}/snapshot`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? `Failed: ${res.status}`));
  }
  return await res.blob();
}

// Generic Home Assistant entity listing (camera, light, media_player, ...).
export async function fetchHAEntities(domain: string): Promise<HAEntity[]> {
  const res = await apiFetch(`/v1/home-assistant/entities/${encodeURIComponent(domain)}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.entities) ? data.entities : [];
}

export async function getHaSelection(domain: string): Promise<string[] | null> {
  const res = await apiFetch(`/v1/ha-selection/${encodeURIComponent(domain)}`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.entity_ids) ? data.entity_ids : null;
}

export async function setHaSelection(domain: string, entityIds: string[] | null): Promise<void> {
  const res = await apiFetch(`/v1/ha-selection/${encodeURIComponent(domain)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity_ids: entityIds }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

// ---------------------------------------------------------------------------
// Combined cameras (HA selection + direct brand cameras)
// ---------------------------------------------------------------------------

export interface CombinedCamera {
  id: string;
  name: string;
  brand: string;
  source: 'ha' | 'direct';
  entity_id?: string;
  state?: string;
  url?: string;
}

export async function fetchCameras(): Promise<CombinedCamera[]> {
  const res = await apiFetch(`/v1/cameras`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.cameras) ? data.cameras : [];
}

export interface CameraGroup {
  id: string;
  name: string;
  camera_ids: string[];
  default_id: string;
}

export async function fetchCameraGroups(): Promise<CameraGroup[]> {
  const res = await apiFetch(`/v1/cameras/groups`);
  if (!res.ok) throw new Error(`Failed to load camera groups: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.groups) ? data.groups : [];
}

export async function saveCameraGroups(groups: CameraGroup[]): Promise<CameraGroup[]> {
  const res = await apiFetch(`/v1/cameras/groups`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groups }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? `Failed to save camera groups: ${res.status}`));
  }
  const data = await res.json();
  return Array.isArray(data.groups) ? data.groups : [];
}

export async function fetchCameraSnapshot(id: string): Promise<Blob> {
  const res = await apiFetch(`/v1/cameras/${encodeURIComponent(id)}/snapshot`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? `Failed: ${res.status}`));
  }
  return await res.blob();
}

export async function addCamera(payload: {
  name: string;
  brand: string;
  url: string;
  username?: string;
  password?: string;
  verify_ssl?: boolean;
}): Promise<CombinedCamera> {
  const res = await apiFetch(`/v1/cameras`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? `Failed: ${res.status}`));
  }
  return await res.json();
}

export async function deleteCamera(id: string): Promise<void> {
  const res = await apiFetch(`/v1/cameras/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(String(data?.detail ?? `Failed: ${res.status}`));
  }
}

export async function getHaCameraSelection(): Promise<string[] | null> {
  const res = await apiFetch(`/v1/cameras/ha-selection`);
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
  const data = await res.json();
  return Array.isArray(data.entity_ids) ? data.entity_ids : data.entity_ids ?? null;
}

export async function setHaCameraSelection(entityIds: string[] | null): Promise<void> {
  const res = await apiFetch(`/v1/cameras/ha-selection`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity_ids: entityIds }),
  });
  if (!res.ok) throw new Error(`Failed: ${res.status}`);
}

// ---------------------------------------------------------------------------
// Inference source (desktop only)
// ---------------------------------------------------------------------------

export type InferenceSource = {
  kind: 'ollama' | 'custom';
  model?: string;
  host?: string;
  engine?: string;
};

export async function getInferenceSource(): Promise<InferenceSource> {
  if (isTauri()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      return await invoke<InferenceSource>('get_inference_source');
    } catch (e: any) {
      throw new Error(e?.message ?? e ?? 'Failed to read inference source');
    }
  }
  return { kind: 'ollama' };
}

export async function setInferenceSource(
  src: InferenceSource & { apiKey?: string },
  options: { pending?: boolean } = {},
): Promise<void> {
  if (!isTauri()) throw new Error('Inference source is configurable in the desktop app only.');
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke<void>('set_inference_source', {
      kind: src.kind,
      model: src.model ?? null,
      host: src.host ?? null,
      engine: src.engine ?? null,
      apiKey: src.apiKey ?? null,
      pending: options.pending ?? null,
    });
  } catch (e: any) {
    // Surface the backend's actionable error strings (e.g. "A server URL is
    // required…", "Could not store the API key…") as proper Error instances.
    throw new Error(e?.message ?? e ?? 'Failed to save inference source');
  }
}

/** Stage a first-run choice; Rust confirms it only after backend readiness. */
export const stageInferenceSource = (
  src: InferenceSource & { apiKey?: string },
): Promise<void> => setInferenceSource(src, { pending: true });

/** Fetch the current URL/title of the shared headless browser session. */
export async function fetchBrowserState(): Promise<{ url: string | null; title: string | null; obscura_enabled?: boolean; obscura_url?: string }> {
  const res = await fetch('/v1/browser/state');
  if (!res.ok) throw new Error(`fetchBrowserState failed: ${res.status}`);
  return res.json();
}

export async function navigateBrowser(url: string): Promise<{ success: boolean; content?: string; metadata?: Record<string, unknown>; error?: string }> {
  const res = await fetch('/v1/browser/navigate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) throw new Error(`navigateBrowser failed: ${res.status}`);
  return res.json();
}

export async function screenshotBrowser(fullPage = true, pageUrl = 'about:blank'): Promise<{ success: boolean; metadata?: Record<string, unknown>; content?: string; error?: string }> {
  const res = await fetch('/v1/browser/screenshot', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ full_page: fullPage, url: pageUrl }),
  });
  if (!res.ok) throw new Error(`screenshotBrowser failed: ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Native macOS HUD helper (always-on-top NSPanel)
// ---------------------------------------------------------------------------

export interface NativeHudOpenRequest {
  x?: number | null;
  y?: number | null;
  width?: number | null;
  height?: number | null;
  settings?: Record<string, unknown>;
  sessionToken?: string;
}

export interface NativeHudOpenResult {
  opened: boolean;
  available?: boolean;
  reason?: string;
}

export async function closeNativeHud(): Promise<void> {
  try {
    await apiFetch('/v1/hud/native/close', { method: 'POST' });
  } catch {
    /* ignore */
  }
}

export async function openNativeHud(payload: NativeHudOpenRequest): Promise<NativeHudOpenResult> {
  const res = await apiFetch('/v1/hud/native/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`Native HUD failed: ${res.status}`);
  return res.json();
}

export async function fetchNativeHudStatus(): Promise<{
  available: boolean;
  running: boolean;
  /** True when the reporting HUD runs on another machine (the Windows PC). */
  remote?: boolean;
  seq: number;
}> {
  const res = await apiFetch('/v1/hud/native/status');
  if (!res.ok) throw new Error(`Native HUD status failed: ${res.status}`);
  return res.json();
}

export async function pushNativeHudPageState(
  pageId: string,
): Promise<{ closed: boolean }> {
  const res = await apiFetch('/v1/hud/native/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      page: true,
      page_id: pageId,
      confirmed: true,
    }),
  });
  if (!res.ok) throw new Error(`Native HUD state failed: ${res.status}`);
  const data = await res.json();
  return { closed: data?.closed === true };
}

export async function fetchNativeHudEvents(
  since: number,
): Promise<{ seq: number; events: Array<{ seq: number; type: string }> }> {
  const res = await apiFetch(`/v1/hud/native/events?since=${encodeURIComponent(String(since))}`);
  if (!res.ok) throw new Error(`Native HUD events failed: ${res.status}`);
  return res.json();
}

export async function pushNativeHudEvent(type: string): Promise<void> {
  try {
    await apiFetch('/v1/hud/native/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type }),
    });
  } catch {
    /* best effort; the HUD polls again next tick */
  }
}

export async function fetchWindowsHudInstaller(): Promise<string> {
  const res = await apiFetch('/v1/hud/native/windows-installer.ps1');
  if (!res.ok) throw new Error(`Windows HUD installer download failed: ${res.status}`);
  return res.text();
}

export async function fetchMacHudInstaller(): Promise<string> {
  const res = await apiFetch('/v1/hud/native/macos-installer.sh');
  if (!res.ok) throw new Error(`macOS HUD installer download failed: ${res.status}`);
  return res.text();
}

export interface WindowsNativeHudRequest {
  url: string;
  apiBase: string;
  x?: number | null;
  y?: number | null;
  width?: number | null;
  height?: number | null;
  settings?: Record<string, unknown>;
  sessionToken?: string;
}

export async function openWindowsNativeHud(payload: WindowsNativeHudRequest): Promise<boolean> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch('http://127.0.0.1:47321/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.ok === true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function closeWindowsNativeHud(): Promise<void> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 1000);
  try {
    await fetch('http://127.0.0.1:47321/close', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
  } catch {
    /* helper is not running */
  } finally {
    window.clearTimeout(timer);
  }
}
