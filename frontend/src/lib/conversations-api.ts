// Cross-device conversation sync. The backend keeps a server-side copy of
// every web-chat session, tagged with the device that wrote it, so the same
// history is visible on every device that points at this server.

import { apiFetch } from './api';
import { getDeviceIdentity } from './device';
import type { Conversation } from '../types';

interface ServerConversationRecord {
  id: string;
  device_id?: string;
  device_name?: string;
  title?: string;
  model?: string;
  created_at?: number;
  updated_at?: number;
  retention_days?: number;
  retention_is_default?: boolean;
  expires_at?: number | null;
  messages?: Conversation['messages'];
  language?: string;
}

function fromServer(record: ServerConversationRecord): Conversation {
  return {
    id: record.id,
    title: record.title || 'Untitled chat',
    createdAt: record.created_at || 0,
    updatedAt: record.updated_at || 0,
    model: record.model || 'default',
    messages: Array.isArray(record.messages) ? record.messages : [],
    deviceId: record.device_id || '',
    deviceName: record.device_name || '',
    retentionDays: typeof record.retention_days === 'number' ? record.retention_days : 7,
    expiresAt: typeof record.expires_at === 'number' ? record.expires_at : null,
    ...(record.language ? { language: record.language } : {}),
  };
}

function toServer(conversation: Conversation) {
  const device = getDeviceIdentity();
  return {
    device_id: conversation.deviceId || device.id,
    device_name: conversation.deviceName || device.name,
    title: conversation.title,
    model: conversation.model,
    created_at: conversation.createdAt,
    updated_at: conversation.updatedAt,
    messages: conversation.messages ?? [],
    language: conversation.language || '',
  };
}

export async function fetchServerConversations(): Promise<Conversation[]> {
  const res = await apiFetch('/v1/conversations?limit=500');
  if (!res.ok) throw new Error(`Failed to load history: ${res.status}`);
  const data = await res.json();
  const records: ServerConversationRecord[] = data.conversations || [];
  return records.map(fromServer);
}

export async function putServerConversation(conversation: Conversation): Promise<Conversation | null> {
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conversation.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(toServer(conversation)),
  });
  if (!res.ok) throw new Error(`Failed to sync conversation: ${res.status}`);
  const data = await res.json();
  return data.conversation ? fromServer(data.conversation) : null;
}

export async function deleteServerConversation(id: string): Promise<void> {
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  // A 404 means another device already removed it; that is the desired state.
  if (!res.ok && res.status !== 404) {
    throw new Error(`Failed to delete conversation: ${res.status}`);
  }
}

export async function setServerConversationRetention(
  id: string,
  retentionDays: number | null,
): Promise<Conversation | null> {
  const res = await apiFetch(`/v1/conversations/${encodeURIComponent(id)}/retention`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ retention_days: retentionDays }),
  });
  if (!res.ok) throw new Error(`Failed to set retention: ${res.status}`);
  const data = await res.json();
  return data.conversation ? fromServer(data.conversation) : null;
}

/** Retention options shown in the history list. 0 means "keep forever". */
export const RETENTION_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1, label: '1 day' },
  { value: 7, label: '7 days' },
  { value: 30, label: '30 days' },
  { value: 90, label: '90 days' },
  { value: 0, label: 'Keep forever' },
];

export function retentionLabel(days: number | undefined): string {
  if (days === 0) return 'kept';
  if (typeof days === 'number' && days > 0) return `${days}d keep`;
  return '7d keep';
}
