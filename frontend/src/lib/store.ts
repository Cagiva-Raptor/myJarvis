import { create } from 'zustand';
import type {
  Conversation,
  ChatMessage,
  LogEntry,
  ModelInfo,
  MessageTelemetry,
  ResearchSearchTrace,
  ResearchSource,
  SavingsData,
  ServerInfo,
  StreamState,
  ToolCallInfo,
  TokenUsage,
} from '../types';
import type { ManagedAgent } from './api';
import {
  deleteServerConversation,
  fetchServerConversations,
  putServerConversation,
  setServerConversationRetention,
} from './conversations-api';
import { getDeviceIdentity } from './device';
import type { LanguageCode } from './language';
import { isEmbedOnlyModel } from './model-capabilities';
import { serializeToolCallArguments } from './tool-call';

export type VoiceState = 'idle' | 'recording' | 'transcribing';

export interface CachedConnector {
  connector_id: string;
  display_name: string;
  connected: boolean;
  chunks: number;
  auth_type: string;
  /** Non-secret connector settings used for the list subtitle. */
  details?: Record<string, unknown> | null;
}

export interface AgentEvent {
  type: string;
  timestamp: number;
  data: Record<string, unknown>;
}

// ── localStorage persistence ──────────────────────────────────────────

const CONVERSATIONS_KEY = 'myjarvis-conversations';
const SETTINGS_KEY = 'myjarvis-settings';
// Keys used before the OpenJarvis → myJarvis rename. Read once and copy over so
// existing chats and preferences are not orphaned by the new names.
const LEGACY_CONVERSATIONS_KEY = 'openjarvis-conversations';
const LEGACY_SETTINGS_KEY = 'openjarvis-settings';

function readWithLegacy(key: string, legacyKey: string): string | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return raw;
    const legacy = localStorage.getItem(legacyKey);
    if (!legacy) return null;
    localStorage.setItem(key, legacy);
    return legacy;
  } catch {
    return null;
  }
}

interface ConversationStore {
  version: 1;
  conversations: Record<string, Conversation>;
  activeId: string | null;
}

function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function loadConversations(): ConversationStore {
  try {
    const raw = readWithLegacy(CONVERSATIONS_KEY, LEGACY_CONVERSATIONS_KEY);
    if (!raw) return { version: 1, conversations: {}, activeId: null };
    const parsed = JSON.parse(raw);
    if (parsed.version === 1) {
      let repaired = false;
      for (const conversation of Object.values(parsed.conversations ?? {}) as Conversation[]) {
        for (const message of conversation.messages ?? []) {
          for (const toolCall of message.toolCalls ?? []) {
            const argumentsText = serializeToolCallArguments(toolCall.arguments);
            if (argumentsText !== toolCall.arguments) {
              toolCall.arguments = argumentsText;
              repaired = true;
            }
          }
        }
      }
      if (repaired) {
        try {
          localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(parsed));
        } catch {
          // Keep the repaired conversations usable in memory when storage is
          // read-only or full. A failed best-effort writeback must not make
          // otherwise readable conversation history disappear from the UI.
        }
      }
      return parsed;
    }
    return { version: 1, conversations: {}, activeId: null };
  } catch {
    return { version: 1, conversations: {}, activeId: null };
  }
}

// ── cross-device sync ─────────────────────────────────────────────────
// Every conversation is also written to the server so the same history is
// visible on the other devices. Writes are debounced: streaming updates touch
// the conversation on every token.
const syncedUpdatedAt = new Map<string, number>();
const pendingSyncIds = new Set<string>();
let syncTimer: ReturnType<typeof setTimeout> | null = null;

/** Default retention window, matching the server-side default. */
export const DEFAULT_RETENTION_DAYS = 7;

function stampDevice(store: ConversationStore): void {
  const device = getDeviceIdentity();
  for (const conversation of Object.values(store.conversations)) {
    if (!conversation.deviceId) {
      conversation.deviceId = device.id;
      conversation.deviceName = device.name;
    }
    if (conversation.retentionDays === undefined) {
      conversation.retentionDays = DEFAULT_RETENTION_DAYS;
    }
  }
}

function queueConversationSync(conversations: Record<string, Conversation>): void {
  for (const conversation of Object.values(conversations)) {
    if (syncedUpdatedAt.get(conversation.id) === conversation.updatedAt) continue;
    pendingSyncIds.add(conversation.id);
  }
  if (pendingSyncIds.size === 0) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void flushConversationSync();
  }, 1200);
}

async function flushConversationSync(): Promise<void> {
  syncTimer = null;
  const ids = Array.from(pendingSyncIds);
  pendingSyncIds.clear();
  const store = loadConversations();
  const device = getDeviceIdentity();
  for (const id of ids) {
    const conversation = store.conversations[id];
    if (!conversation) continue;
    conversation.deviceId = device.id;
    conversation.deviceName = device.name;
    const updatedAt = conversation.updatedAt;
    try {
      await putServerConversation(conversation);
      syncedUpdatedAt.set(id, updatedAt);
    } catch {
      // Offline or server unreachable: the next save retries this chat.
    }
  }
}

function saveConversations(store: ConversationStore): void {
  stampDevice(store);
  localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(store));
  queueConversationSync(store.conversations);
}

export type ThemeMode = 'light' | 'dark' | 'system';

interface Settings {
  theme: ThemeMode;
  apiUrl: string;
  // Local server API key (MYJARVIS_API_KEY). Sent as a Bearer token on
  // /v1 + /api requests so a key-protected `jarvis serve` doesn't 401 the
  // frontend (#266). Empty = no auth header (keyless local default).
  apiKey: string;
  fontSize: 'small' | 'default' | 'large';
  /** Text scale for the Context Field detail pane (1 = old size). */
  contextFieldTextScale: number;
  /** Slow light band that drifts down the backdrop; off saves GPU work. */
  backgroundBeam: boolean;
  defaultModel: string;
  defaultAgent: string;
  temperature: number;
  maxTokens: number;
  speechEnabled: boolean;
  voiceOutputEnabled: boolean;
  voiceAutoplay: boolean;
  /** Voice id per reply language; empty means the server default. */
  voiceIds: Partial<Record<LanguageCode, string>>;
  /** Language to listen in; 'auto' lets the transcriber decide. */
  speechLanguage: 'auto' | LanguageCode;
  /** Automatically stop recording and send when the user stops speaking. */
  voiceAutoSend: boolean;
  /** Adds a system instruction so replies match the question's language. */
  replyInInputLanguage: boolean;
  /** Show Google Drive as a data source (default off). */
  googleDriveEnabled: boolean;
}

function loadSettings(): Settings {
  const defaults: Settings = {
    theme: 'system',
    apiUrl: '',
    apiKey: '',
    fontSize: 'default',
    contextFieldTextScale: 1.75,
    backgroundBeam: true,
    defaultModel: '',
    defaultAgent: '',
    temperature: 0.7,
    maxTokens: 4096,
    speechEnabled: false,
    voiceOutputEnabled: false,
    voiceAutoplay: false,
    voiceIds: {},
    speechLanguage: 'auto',
    voiceAutoSend: false,
    replyInInputLanguage: true,
    googleDriveEnabled: false,
  };
  try {
    const raw = readWithLegacy(SETTINGS_KEY, LEGACY_SETTINGS_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...JSON.parse(raw) };
  } catch {
    return defaults;
  }
}

function saveSettings(settings: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

// ── Store ─────────────────────────────────────────────────────────────

const INITIAL_STREAM: StreamState = {
  conversationId: null,
  isStreaming: false,
  phase: '',
  elapsedMs: 0,
  activeToolCalls: [],
  content: '',
};

interface AppState {
  // Conversations
  conversations: Conversation[];
  activeId: string | null;
  messages: ChatMessage[];
  streamState: StreamState;

  // Models & server
  models: ModelInfo[];
  modelsLoading: boolean;
  selectedModel: string;
  serverInfo: ServerInfo | null;
  savings: SavingsData | null;

  // Settings
  settings: Settings;

  // Command palette
  commandPaletteOpen: boolean;

  // Sidebar
  sidebarOpen: boolean;

  // Actions: conversations
  loadConversations: () => void;
  importOverlayConversation: () => Promise<void>;
  createConversation: (model?: string) => string;
  selectConversation: (id: string) => void;
  deleteConversation: (id: string) => void;
  /** Pull conversations written by other devices into this browser. */
  mergeServerConversations: () => Promise<void>;
  /** Change how long one conversation is kept (0 = forever). */
  setConversationRetention: (id: string, days: number | null) => void;
  loadMessages: (conversationId: string | null) => void;
  addMessage: (conversationId: string, message: ChatMessage) => void;
  updateLastAssistant: (
    conversationId: string,
    content: string,
    toolCalls?: ToolCallInfo[],
    usage?: TokenUsage,
    telemetry?: MessageTelemetry,
    audio?: { url: string },
    researchTraces?: ResearchSearchTrace[],
    researchSources?: ResearchSource[],
  ) => void;
  setStreamState: (state: Partial<StreamState>) => void;
  resetStream: () => void;
  voiceState: VoiceState;
  setVoiceState: (state: VoiceState) => void;

  // Language of the last request, used to pick the spoken reply's voice.
  lastReplyLanguage: LanguageCode | null;
  lastInputWasVoice: boolean;
  setLastReplyLanguage: (code: LanguageCode | null) => void;
  setLastInputWasVoice: (spoken: boolean) => void;

  // Deep Research toggle
  deepResearch: boolean;
  setDeepResearch: (on: boolean) => void;

  // Actions: models & server
  setModels: (models: ModelInfo[]) => void;
  setModelsLoading: (loading: boolean) => void;
  setSelectedModel: (model: string) => void;
  setServerInfo: (info: ServerInfo | null) => void;
  setSavings: (data: SavingsData | null) => void;
  incrementSavings: (usage: TokenUsage) => void;

  // Actions: settings
  updateSettings: (partial: Partial<Settings>) => void;

  // Actions: UI
  setCommandPaletteOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;

  // Data sources (cached between visits to avoid empty-state flicker)
  cachedConnectors: CachedConnector[] | null;
  setCachedConnectors: (list: CachedConnector[] | null) => void;

  // Agents
  managedAgents: ManagedAgent[];
  managedAgentsLoading: boolean;
  selectedAgentId: string | null;

  // Actions: agents
  setManagedAgents: (agents: ManagedAgent[]) => void;
  setManagedAgentsLoading: (loading: boolean) => void;
  setSelectedAgentId: (id: string | null) => void;

  // Agent events (live stream)
  agentEvents: AgentEvent[];
  addAgentEvent: (event: AgentEvent) => void;
  clearAgentEvents: () => void;

  // Logs
  logEntries: LogEntry[];
  addLogEntry: (entry: LogEntry) => void;
  clearLogs: () => void;

  // Model loading
  modelLoading: boolean;
  setModelLoading: (loading: boolean) => void;
}

export const useAppStore = create<AppState>((set, get) => {
  const initial = loadConversations();
  const convList = Object.values(initial.conversations).sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );

  return {
    conversations: convList,
    activeId: initial.activeId,
    messages:
      initial.activeId && initial.conversations[initial.activeId]
        ? initial.conversations[initial.activeId].messages
        : [],
    streamState: INITIAL_STREAM,
    voiceState: 'idle',
    lastReplyLanguage: null,
    lastInputWasVoice: false,

    models: [],
    modelsLoading: true,
    selectedModel: '',
    serverInfo: null,
    savings: null,

    settings: loadSettings(),

    commandPaletteOpen: false,
    sidebarOpen: false,

    // ── Conversations ───────────────────────────────────────────────

    loadConversations: () => {
      const store = loadConversations();
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
        activeId: store.activeId,
      });
    },

    importOverlayConversation: async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const raw = await invoke<string>('get_overlay_conversation');
        if (!raw || raw === '[]') return;
        const overlay = JSON.parse(raw);
        if (!overlay.id || !overlay.messages?.length) return;
        const store = loadConversations();
        const existing = store.conversations[overlay.id];
        // Only update if the overlay has newer/more messages
        if (existing && existing.messages.length >= overlay.messages.length) return;
        // Track first use of overlay for this conversation
        if (!existing) {
          import('../lib/analytics').then(({ track }) => {
            track('feature_used', { feature_name: 'overlay' });
          });
        }
        store.conversations[overlay.id] = {
          id: overlay.id,
          title: overlay.title || 'Overlay chat',
          createdAt: overlay.createdAt || Date.now(),
          updatedAt: overlay.updatedAt || Date.now(),
          model: overlay.model || 'default',
          messages: overlay.messages,
        };
        saveConversations(store);
        set({
          conversations: Object.values(store.conversations).sort(
            (a, b) => b.updatedAt - a.updatedAt,
          ),
        });
      } catch {
        // Overlay command unavailable (non-Tauri or no overlay data)
      }
    },

    createConversation: (model?: string) => {
      const store = loadConversations();
      const conv: Conversation = {
        id: generateId(),
        title: 'New chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: model || get().selectedModel || 'default',
        messages: [],
      };
      store.conversations[conv.id] = conv;
      store.activeId = conv.id;
      saveConversations(store);
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
        activeId: conv.id,
        messages: [],
      });
      return conv.id;
    },

    selectConversation: (id: string) => {
      const store = loadConversations();
      store.activeId = id;
      saveConversations(store);
      const conv = store.conversations[id];
      set({
        activeId: id,
        messages: conv ? conv.messages : [],
      });
    },

    deleteConversation: (id: string) => {
      const streamState = get().streamState;
      if (streamState.isStreaming && streamState.conversationId === id) return;

      const store = loadConversations();
      delete store.conversations[id];
      if (store.activeId === id) {
        const remaining = Object.keys(store.conversations);
        store.activeId = remaining.length > 0 ? remaining[0] : null;
      }
      saveConversations(store);
      syncedUpdatedAt.delete(id);
      pendingSyncIds.delete(id);
      deleteServerConversation(id).catch(() => {
        // Offline: the server copy stays until the retention window expires.
      });
      const convList = Object.values(store.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      const activeConv = store.activeId
        ? store.conversations[store.activeId]
        : null;
      set({
        conversations: convList,
        activeId: store.activeId,
        messages: activeConv ? activeConv.messages : [],
      });
    },

    mergeServerConversations: async () => {
      let server: Conversation[] = [];
      try {
        server = await fetchServerConversations();
      } catch {
        return;
      }

      const store = loadConversations();
      const device = getDeviceIdentity();
      let changed = false;

      // Conversations created before this feature existed have no device tag.
      for (const conversation of Object.values(store.conversations)) {
        if (!conversation.deviceId) {
          conversation.deviceId = device.id;
          conversation.deviceName = device.name;
          changed = true;
        }
      }

      // Newest copy wins, so a chat written elsewhere shows up here and a
      // local edit is never silently overwritten by an older server copy.
      for (const remote of server) {
        const local = store.conversations[remote.id];
        if (!local || remote.updatedAt > local.updatedAt) {
          store.conversations[remote.id] = { ...remote };
          changed = true;
        }
        syncedUpdatedAt.set(remote.id, remote.updatedAt);
      }

      if (!changed) return;

      saveConversations(store);
      const conversations = Object.values(store.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      const activeId = get().activeId;
      const active = activeId ? store.conversations[activeId] : null;
      set({
        conversations,
        messages: activeId ? (active ? active.messages : []) : get().messages,
      });
    },

    setConversationRetention: (id: string, days: number | null) => {
      const store = loadConversations();
      const conversation = store.conversations[id];
      if (!conversation) return;

      const retention = days === null ? DEFAULT_RETENTION_DAYS : days;
      conversation.retentionDays = retention;
      conversation.expiresAt =
        retention === 0 ? null : conversation.updatedAt + retention * 86400000;
      saveConversations(store);
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
      });

      setServerConversationRetention(id, days)
        .then((updated) => {
          if (!updated) return;
          const fresh = loadConversations();
          const target = fresh.conversations[id];
          if (!target) return;
          target.retentionDays = updated.retentionDays;
          target.expiresAt = updated.expiresAt ?? null;
          // Persist without re-queueing a content sync for a mere setting.
          localStorage.setItem(CONVERSATIONS_KEY, JSON.stringify(fresh));
          set({
            conversations: Object.values(fresh.conversations).sort(
              (a, b) => b.updatedAt - a.updatedAt,
            ),
          });
        })
        .catch(() => {
          // Retention stays local until the server is reachable again.
        });
    },

    loadMessages: (conversationId: string | null) => {
      if (!conversationId) {
        set({ messages: [] });
        return;
      }
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      set({ messages: conv ? conv.messages : [] });
    },

    addMessage: (conversationId: string, message: ChatMessage) => {
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv) return;
      conv.messages.push(message);
      conv.updatedAt = Date.now();
      if (message.role === 'user' && conv.title === 'New chat') {
        const titleText = message.content.trim() || (message.images && message.images.length > 0 ? 'Image' : '');
        conv.title =
          titleText.slice(0, 50) +
          (titleText.length > 50 ? '...' : '');
      }
      saveConversations(store);
      const conversations = Object.values(store.conversations).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      if (get().activeId === conversationId) {
        set({ messages: [...conv.messages], conversations });
      } else {
        set({ conversations });
      }
    },

    updateLastAssistant: (
      conversationId: string,
      content: string,
      toolCalls?: ToolCallInfo[],
      usage?: TokenUsage,
      telemetry?: MessageTelemetry,
      audio?: { url: string },
      researchTraces?: ResearchSearchTrace[],
      researchSources?: ResearchSource[],
    ) => {
      const store = loadConversations();
      const conv = store.conversations[conversationId];
      if (!conv) return;
      const lastMsg = conv.messages[conv.messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant') {
        lastMsg.content = content;
        if (toolCalls) lastMsg.toolCalls = toolCalls;
        if (usage) lastMsg.usage = usage;
        if (telemetry) lastMsg.telemetry = telemetry;
        if (audio) lastMsg.audio = audio;
        if (researchTraces) lastMsg.researchTraces = researchTraces;
        if (researchSources) lastMsg.researchSources = researchSources;
        conv.updatedAt = Date.now();
        saveConversations(store);
        if (get().activeId === conversationId) {
          set({ messages: [...conv.messages] });
        }
      }
    },

    setStreamState: (partial: Partial<StreamState>) => {
      set((s) => ({ streamState: { ...s.streamState, ...partial } }));
    },

    resetStream: () => {
      set({ streamState: INITIAL_STREAM });
    },

    setVoiceState: (state: VoiceState) => {
      set({ voiceState: state });
    },

    setLastReplyLanguage: (code: LanguageCode | null) => {
      set({ lastReplyLanguage: code });
    },

    setLastInputWasVoice: (spoken: boolean) => {
      set({ lastInputWasVoice: spoken });
    },

    // ── Deep Research ─────────────────────────────────────────────
    deepResearch: false,
    setDeepResearch: (on: boolean) => set({ deepResearch: on }),

    // ── Models & server ────────────────────────────────────────────

    setModels: (models: ModelInfo[]) =>
      set((state) => {
        // Ollama returns embed-only models (e.g. nomic-embed-text) in the
        // same list as chat models. Auto-picking models[0] selected the
        // embedder and every chat failed with HTTP 400 "does not support
        // chat". Prefer a real chat model for selection / fallback.
        const chatModels = models.filter((m) => !isEmbedOnlyModel(m.id));
        const preferred =
          (state.settings.defaultModel &&
            chatModels.some((m) => m.id === state.settings.defaultModel) &&
            state.settings.defaultModel) ||
          chatModels[0]?.id ||
          models.find((m) => !isEmbedOnlyModel(m.id))?.id ||
          '';

        const currentIsBad =
          !!state.selectedModel && isEmbedOnlyModel(state.selectedModel);
        const currentMissing =
          !!state.selectedModel &&
          !models.some((m) => m.id === state.selectedModel);

        if (!state.selectedModel || currentIsBad || currentMissing) {
          // Prefer a real chat model. If none exist, clear a bad/missing
          // selection rather than keeping an embed-only id that 400s on chat.
          return {
            models,
            selectedModel: preferred,
          };
        }
        return { models };
      }),
    setModelsLoading: (loading: boolean) => set({ modelsLoading: loading }),
    setSelectedModel: (model: string) => set({ selectedModel: model }),
    setServerInfo: (info: ServerInfo | null) => set({ serverInfo: info }),
    setSavings: (data: SavingsData | null) => set({ savings: data }),
    incrementSavings: (usage: TokenUsage) => {
      const cur = get().savings;
      const prompt = usage.prompt_tokens ?? 0;
      const completion = usage.completion_tokens ?? 0;
      const total = usage.total_tokens ?? prompt + completion;
      set({
        savings: {
          total_calls: (cur?.total_calls ?? 0) + 1,
          total_prompt_tokens: (cur?.total_prompt_tokens ?? 0) + prompt,
          total_completion_tokens: (cur?.total_completion_tokens ?? 0) + completion,
          total_tokens: (cur?.total_tokens ?? 0) + total,
          local_cost: cur?.local_cost ?? 0,
          per_provider: cur?.per_provider ?? [],
          token_counting_version: cur?.token_counting_version,
        },
      });
    },

    cachedConnectors: null,
    setCachedConnectors: (list) => set({ cachedConnectors: list }),

    // ── Settings ───────────────────────────────────────────────────

    updateSettings: (partial: Partial<Settings>) => {
      const updated = { ...get().settings, ...partial };
      saveSettings(updated);
      set({ settings: updated });
    },

    // ── UI ──────────────────────────────────────────────────────────

    setCommandPaletteOpen: (open: boolean) => set({ commandPaletteOpen: open }),
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),

    // ── Agents ─────────────────────────────────────────────────────

    managedAgents: [],
    managedAgentsLoading: false,
    selectedAgentId: null,

    setManagedAgents: (agents) => set({ managedAgents: agents }),
    setManagedAgentsLoading: (loading) => set({ managedAgentsLoading: loading }),
    setSelectedAgentId: (id) => set({ selectedAgentId: id }),

    agentEvents: [],
    addAgentEvent: (event) => set((s) => ({
      agentEvents: [...s.agentEvents.slice(-99), event],
    })),
    clearAgentEvents: () => set({ agentEvents: [] }),

    // ── Logs ────────────────────────────────────────────────────────
    logEntries: [],
    addLogEntry: (entry) => set((s) => ({
      logEntries: [...s.logEntries.slice(-499), entry],
    })),
    clearLogs: () => set({ logEntries: [] }),

    // ── Model loading ───────────────────────────────────────────────
    modelLoading: false,
    setModelLoading: (loading) => set({ modelLoading: loading }),
  };
});

export { generateId };
