// Shared per-user preferences stored on the server, so every device (Mac app
// and remote browser) for the same user uses the same values.

import { apiFetch } from './api';

export type ServerPreferences = Record<string, unknown>;

export async function fetchServerPreferences(): Promise<ServerPreferences> {
  const res = await apiFetch('/v1/preferences');
  if (!res.ok) throw new Error(`Failed to load preferences: ${res.status}`);
  const data = await res.json();
  return (data.preferences || {}) as ServerPreferences;
}

export async function putServerPreferences(patch: ServerPreferences): Promise<void> {
  const res = await apiFetch('/v1/preferences', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`Failed to save preferences: ${res.status}`);
}
