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
import { conversationLanguage, type LanguageCode } from './language';
import { fetchServerPreferences, putServerPreferences, type ServerPreferences } from './preferences-api';
import { isSyncedSetting } from './settings-scope';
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
  /** Accent color theme id (see lib/appearance.ts). */
  colorTheme: string;
  /** Opacity of the dashboard background image layer, 0.1 to 1. */
  dashboardBackgroundOpacity: number;
  /** Show the model's reasoning above the answer (default off). */
  showReasoning: boolean;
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
  /** Voice engine per reply language: '' = server default, else an engine id. */
  voiceEngines: Partial<Record<LanguageCode, string>>;
  /** Which voice engines may be used at all (toggle per engine). */
  voiceEnginesEnabled: Record<string, boolean>;
  /** Language to listen in; 'auto' lets the transcriber decide. */
  speechLanguage: 'auto' | LanguageCode;
  /** Language a new chat starts in; 'auto' takes it from the first input. */
  defaultChatLanguage: 'auto' | LanguageCode;
  /** Automatically stop recording and send when the user stops speaking. */
  voiceAutoSend: boolean;
  /** Open mike: continuously listen and auto-send (requires voiceAutoSend). */
  openMikeEnabled: boolean;
  /** Global push-to-talk shortcut, e.g. ctrl+space. Hold to record, release to send. */
  voiceHotkey: string;
  /** Adds a system instruction so replies match the question's language. */
  replyInInputLanguage: boolean;
  /** Show Google Drive as a data source (default off). */
  googleDriveEnabled: boolean;
  /** Webcam hand control: pinch to click, pinch and move to drag. */
  handControl: boolean;
  /** Face mesh overlay: camera preview with face identity check. */
  faceOverlay: boolean;
  /** Face preview box is shown. Remembered across reloads. */
  facePreviewOpen: boolean;
  /** The face preview lives in its own window. */
  facePreviewDetached: boolean;
  /** Draw the face mesh on the main screen, also when the preview is hidden. */
  faceMeshOnScreen: boolean;
  /** Run the face identity check automatically. */
  faceAutoIdentify: boolean;
  /** Cosine score that counts as the same person. */
  faceThreshold: number;
  /** Draw the hand skeleton (hand pipes) in the preview. Off = only the pointer point. */
  handSkeleton: boolean;
  /** Draw a realistic hand shape around the pipes, in the pipe color. */
  handRealHand: boolean;
  /** Reverse the scroll direction when scrolling with a fist gesture. */
  handScrollReverse: boolean;
  /** Show a 3D button next to the camera preview. */
  show3dButton: boolean;
  /** The camera preview is shown. Remembered across reloads. */
  handPreviewOpen: boolean;
  /** The preview lives in its own window, so it can go to a second screen. */
  handPreviewDetached: boolean;
  /** Scale of the round HUD orb. Changed with Alt+- and Alt++. */
  hudRingScale: number;
  /** Corner the HUD orb is anchored to. Its spot is kept from that corner. */
  hudRingAnchor: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  /** Open the left menu over the page instead of pushing the page to the right. */
  sidebarOverlay: boolean;
  /** Close the left menu after a click on a chat or a nav item. */
  sidebarCloseOnSelect: boolean;
  /** Mails per page in the Mail view. */
  mailPageSize: number;
  /** Open web pages inside the Jarvis UI (iframe) instead of a separate browser tab. */
  browserOpenInJarvis: boolean;
  /** Undock the HUD into the native macOS app (transparent, borderless) instead of a browser popup. */
  hudNativeApp: boolean;
  /** Whether the HUD orb is currently undocked into its own window. */
  hudUndocked: boolean;
  /** Auto-undock the HUD when the main window is minimized, and dock it back when restored. */
  hudAutoUndockOnMinimize: boolean;
  /** Weather tool enabled (Open-Meteo/OpenWeatherMap). */
  weatherEnabled: boolean;
  /** Activity view: log session replies and actions. */
  activityViewEnabled: boolean;
  /** Wake phrase ("Jarvis") with chime + sleep/resume. Off by default. */
  wakePhraseEnabled: boolean;
  /** Encrypted notes (Fernet). */
  encryptedNotesEnabled: boolean;
  /** Reminders with scheduler. */
  remindersEnabled: boolean;
  /** Desktop app/media actions (gated by JARVIS_DESKTOP_ENABLED). */
  desktopActionsEnabled: boolean;
}

function loadSettings(): Settings {
  const defaults: Settings = {
    theme: 'system',
    colorTheme: 'cyan',
    dashboardBackgroundOpacity: 0.35,
    showReasoning: false,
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
    voiceEngines: {},
    voiceEnginesEnabled: { libra: true, pocket_tts: true, local: true, openai_tts: true, cartesia: true, piper: true, neutts: true, lfm3_tts: true },
    speechLanguage: 'auto',
    defaultChatLanguage: 'auto',
    voiceAutoSend: false,
    openMikeEnabled: false,
    voiceHotkey: 'ctrl+space',
    replyInInputLanguage: true,
    googleDriveEnabled: false,
    handControl: false,
    faceOverlay: false,
    facePreviewOpen: true,
    facePreviewDetached: false,
    faceMeshOnScreen: false,
    faceAutoIdentify: true,
    faceThreshold: 0.55,
    handSkeleton: true,
    handRealHand: false,
    handScrollReverse: false,
    show3dButton: true,
    handPreviewOpen: true,
    handPreviewDetached: false,
    hudRingScale: 1,
    hudRingAnchor: 'top-right',
    sidebarOverlay: false,
    sidebarCloseOnSelect: false,
    mailPageSize: 100,
    browserOpenInJarvis: true,
    hudNativeApp: true,
    hudUndocked: false,
    hudAutoUndockOnMinimize: true,
    weatherEnabled: true,
    activityViewEnabled: true,
    wakePhraseEnabled: false,
    encryptedNotesEnabled: false,
    remindersEnabled: true,
    desktopActionsEnabled: false,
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

interface SttTraceEntry {
  id: string;
  time: number;
  /** Language hint sent with the audio (chat language, else setting). */
  hint: string | null;
  /** Language the transcriber reported back. */
  detectedLanguage: string | null;
  /** Raw transcriber output, before anything else touches it. */
  rawText: string;
  /** Whether the output contains Cyrillic letters (common misrecognition for Latin speech). */
  cyrillic: boolean;
  durationSeconds: number;
  /** Set when the text ran as a local instant command instead of a prompt. */
  instant?: boolean;
  /** The text that was finally sent to the model as the prompt. */
  prompt?: string;
}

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
  scene3d: { title: string; source: string } | null;
  scene3dOpen: boolean;
  setScene3d: (scene: { title: string; source: string } | null) => void;
  setScene3dOpen: (open: boolean) => void;

  // Settings
  settings: Settings;

  // Command palette
  commandPaletteOpen: boolean;

  // Sidebar
  sidebarOpen: boolean;

  // Context Field (desktop only): when it grows over the chat it is a fixed
  // panel, so the HUD header must know how much room is left on the right.
  contextFieldExpanded: boolean;
  /** Expanded panel width as a fraction of the viewport (0.4 - 1). */
  contextFieldWidth: number;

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
  /** Lock the language of a chat. null clears the lock. */
  setConversationLanguage: (id: string, language: LanguageCode | null) => void;
  /** Pull shared preferences (default chat language) from the server. */
  syncServerPreferences: () => Promise<void>;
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

  // Emergency stop (ITACHI-style): blocks sending until resumed.
  emergencyStopped: boolean;
  setEmergencyStopped: (on: boolean) => void;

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
  setContextFieldExpanded: (expanded: boolean) => void;
  setContextFieldWidth: (width: number) => void;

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

  // Speech trace: what each voice recording turned into (not persisted)
  sttTrace: SttTraceEntry[];
  addSttTrace: (entry: SttTraceEntry) => void;
  patchLastSttTrace: (patch: Partial<SttTraceEntry>) => void;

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
    scene3d: null,
    scene3dOpen: false,
    setScene3d: (scene: { title: string; source: string } | null) => set({ scene3d: scene, scene3dOpen: scene !== null }),
    setScene3dOpen: (open: boolean) => set({ scene3dOpen: open }),

    settings: loadSettings(),

    commandPaletteOpen: false,
    sidebarOpen: false,
    contextFieldExpanded: false,
    contextFieldWidth: 0.9,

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
      const preferred = get().settings.defaultChatLanguage;
      const defaultLanguage = preferred && preferred !== 'auto' ? preferred : null;
      const conv: Conversation = {
        id: generateId(),
        title: 'New chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        model: model || get().selectedModel || 'default',
        messages: [],
        ...(defaultLanguage ? { language: defaultLanguage } : {}),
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
        lastReplyLanguage: defaultLanguage,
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
        lastReplyLanguage: conv ? conversationLanguage(conv.language, conv.messages) : null,
      });
    },

    setConversationLanguage: (id: string, language: LanguageCode | null) => {
      const store = loadConversations();
      const conv = store.conversations[id];
      if (!conv || (conv.language ?? null) === language) return;
      if (language) conv.language = language;
      else delete conv.language;
      // Bump the timestamp so the new language wins the cross-device sync.
      conv.updatedAt = Date.now();
      saveConversations(store);
      set({
        conversations: Object.values(store.conversations).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
      });
    },

    syncServerPreferences: async () => {
      let remote: ServerPreferences;
      try {
        remote = await fetchServerPreferences();
      } catch {
        return;
      }
      const current = get().settings as unknown as Record<string, unknown>;
      let changed = false;
      const updated = { ...get().settings } as unknown as Record<string, unknown>;
      for (const key of Object.keys(remote)) {
        if (!isSyncedSetting(key)) continue;
        const value = remote[key];
        if (value === undefined) continue;
        if (JSON.stringify(current[key]) === JSON.stringify(value)) continue;
        updated[key] = value;
        changed = true;
      }
      if (!changed) return;
      const next = updated as unknown as typeof current & Settings;
      saveSettings(next);
      set({ settings: next });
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
    emergencyStopped: false,
    setEmergencyStopped: (on: boolean) => set({ emergencyStopped: on }),

    // ── Models & server ────────────────────────────────────────────

    setModels: (models: ModelInfo[]) =>
      set((state) => {
        // Ollama returns embed-only models (e.g. nomic-embed-text) in the
        // same list as chat models. Auto-picking models[0] selected the
        // embedder and every chat failed with HTTP 400 "does not support
        // chat". Prefer a real chat model for selection / fallback.
        const chatModels = models.filter((m) => !isEmbedOnlyModel(m.id));
        // The server's model order can change (e.g. when a cloud engine is
        // briefly unreachable). Keep the user's last model instead of
        // silently jumping to whichever model happens to be first.
        const recentConversation =
          (state.activeId
            ? state.conversations.find((c) => c.id === state.activeId)
            : state.conversations[0]) || state.conversations[0];
        const recentModel =
          recentConversation?.model &&
          chatModels.some((m) => m.id === recentConversation.model)
            ? recentConversation.model
            : '';
        const preferred =
          (state.settings.defaultModel &&
            chatModels.some((m) => m.id === state.settings.defaultModel) &&
            state.settings.defaultModel) ||
          recentModel ||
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
      const syncedPatch: ServerPreferences = {};
      for (const key of Object.keys(partial)) {
        if (isSyncedSetting(key)) {
          syncedPatch[key] = (updated as unknown as Record<string, unknown>)[key];
        }
      }
      if (Object.keys(syncedPatch).length > 0) {
        putServerPreferences(syncedPatch).catch(() => {
          // Offline: stays local until the next change on a reachable server.
        });
      }
    },

    // ── UI ──────────────────────────────────────────────────────────

    setCommandPaletteOpen: (open: boolean) => set({ commandPaletteOpen: open }),
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarOpen: (open: boolean) => set({ sidebarOpen: open }),
    setContextFieldExpanded: (expanded) => set({ contextFieldExpanded: expanded }),
    setContextFieldWidth: (width) => set({ contextFieldWidth: width }),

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

    // ── Speech trace ────────────────────────────────────────────────
    sttTrace: [],
    addSttTrace: (entry) => set((s) => ({
      sttTrace: [...s.sttTrace.slice(-19), entry],
    })),
    patchLastSttTrace: (patch) => set((s) => {
      if (s.sttTrace.length === 0) return {};
      const last = s.sttTrace[s.sttTrace.length - 1];
      return { sttTrace: [...s.sttTrace.slice(0, -1), { ...last, ...patch }] };
    }),

    // ── Model loading ───────────────────────────────────────────────
    modelLoading: false,
    setModelLoading: (loading) => set({ modelLoading: loading }),
  };
});

export { generateId };
