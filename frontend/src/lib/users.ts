/** Client for the local user, role and sharing routes. */

import { apiFetch } from './api';

export interface User {
  id: string;
  username: string;
  display_name: string;
  role: string;
  permissions: string[];
  face_name: string;
  has_password: boolean;
  created_at: number;
  last_login: number | null;
}

export interface Role {
  name: string;
  permissions: string[];
  builtin: boolean;
}

export interface Share {
  resource_type: string;
  resource_id: string;
  owner_id: string;
  owner_name: string;
  shares: { user_id: string; user_name: string; permission: string }[];
}

export interface AuthState {
  enabled: boolean;
  users: number;
  user: User | null;
  permissions: Record<string, string>;
}

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json();
    if (typeof body?.detail === 'string') return body.detail;
  } catch {
    // Keep the fallback when the body is not JSON.
  }
  return `${fallback}: ${res.status}`;
}

async function json<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await apiFetch(path, init);
  if (!res.ok) throw new Error(await readError(res, 'Request failed'));
  return res.json() as Promise<T>;
}

export function fetchAuthState(): Promise<AuthState> {
  return json<AuthState>('/v1/auth/state');
}

export function loginRequest(username: string, password: string): Promise<{ token: string; user: User }> {
  return json('/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
}

export function faceLoginRequest(
  image: string,
  threshold?: number,
): Promise<{ token: string; user: User; match: { name: string; score: number } }> {
  return json('/v1/auth/face', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image, threshold }),
  });
}

export function logoutRequest(): Promise<{ ok: boolean }> {
  return json('/v1/auth/logout', { method: 'POST' });
}

export function listUsers(): Promise<{ users: User[] }> {
  return json('/v1/users');
}

export function createUser(body: {
  username: string;
  display_name?: string;
  role?: string;
  password?: string;
  face_name?: string;
}): Promise<{ user: User }> {
  return json('/v1/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateUser(
  id: string,
  body: {
    username?: string;
    display_name?: string;
    role?: string;
    password?: string;
    face_name?: string;
  },
): Promise<{ user: User }> {
  return json(`/v1/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function deleteUser(id: string): Promise<{ ok: boolean }> {
  return json(`/v1/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listRoles(): Promise<{ roles: Role[]; permissions: Record<string, string> }> {
  return json('/v1/roles');
}

export function setRolePermissions(role: string, permissions: string[]): Promise<Role> {
  return json(`/v1/roles/${encodeURIComponent(role)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions }),
  });
}

export function listShares(): Promise<{ resources: Share[]; shares: unknown[] }> {
  return json('/v1/shares');
}

export function createShare(body: {
  resource_type: string;
  resource_id: string;
  user_id: string;
  permission?: string;
}): Promise<{ share: unknown }> {
  return json('/v1/shares', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function deleteShare(resourceType: string, resourceId: string, userId: string): Promise<{ ok: boolean }> {
  const query = new URLSearchParams({
    resource_type: resourceType,
    resource_id: resourceId,
    user_id: userId,
  });
  return json(`/v1/shares?${query.toString()}`, { method: 'DELETE' });
}
