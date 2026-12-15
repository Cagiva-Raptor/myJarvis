import type { ChatMessage, Conversation } from '../types';

export interface SessionExportInput {
  conversationId: string | null;
  title: string;
  model: string;
  messages: ChatMessage[];
  conversation?: Conversation | null;
  serverInfo?: unknown;
  selectedModel: string;
  deepResearch: boolean;
  lastReplyLanguage: string | null;
  lastInputWasVoice: boolean;
  streamState?: unknown;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'session'
  );
}

function timestampSlug(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * Keep base64 images out of the export: they are large and add nothing to a
 * debugging session. Record only how many images travelled with the message.
 */
function toIsoOrNull(value: unknown): string | null {
  const date = new Date(value as number | string);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function exportMessage(message: ChatMessage) {
  return {
    id: message.id,
    role: message.role,
    timestamp: message.timestamp,
    timestamp_iso: toIsoOrNull(message.timestamp),
    content: message.content,
    isResearch: message.isResearch ?? false,
    usage: message.usage,
    telemetry: message.telemetry,
    toolCalls: message.toolCalls,
    researchTraces: message.researchTraces,
    researchSources: message.researchSources,
    audio: message.audio ? { url: message.audio.url } : undefined,
    imageCount: message.images?.length ?? 0,
  };
}

export function buildSessionExport(input: SessionExportInput) {
  const exportedAt = new Date();
  const conv = input.conversation ?? null;
  return {
    format: 'jarvis.session.export',
    version: 1,
    exported_at: exportedAt.toISOString(),
    client: {
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : null,
      language: typeof navigator !== 'undefined' ? navigator.language : null,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      page: typeof location !== 'undefined' ? location.href : null,
    },
    session: {
      id: input.conversationId,
      title: input.title,
      model: input.model,
      createdAt: conv?.createdAt,
      updatedAt: conv?.updatedAt,
      deviceId: conv?.deviceId,
      deviceName: conv?.deviceName,
      retentionDays: conv?.retentionDays,
      selectedModel: input.selectedModel,
      deepResearch: input.deepResearch,
      lastReplyLanguage: input.lastReplyLanguage,
      lastInputWasVoice: input.lastInputWasVoice,
      messageCount: input.messages.length,
    },
    server: input.serverInfo ?? null,
    stream: input.streamState ?? null,
    messages: input.messages.map(exportMessage),
  };
}

export function downloadSessionExport(input: SessionExportInput): void {
  const payload = buildSessionExport(input);
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `jarvis-session-${slugify(input.title)}-${timestampSlug(new Date())}.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
