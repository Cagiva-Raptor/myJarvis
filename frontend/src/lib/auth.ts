/**
 * Login state for the whole app.
 *
 * The session token is kept in localStorage and sent with every API call as
 * `X-Jarvis-Session`. The server also sets a HttpOnly cookie, so a reload
 * stays logged in even before the token is read back.
 */

import { useSyncExternalStore } from 'react';
import { fetchAuthState, logoutRequest, type User } from './users';

const TOKEN_KEY = 'myjarvis-session';

export interface AuthSnapshot {
  /** First check with the server is done. */
  ready: boolean;
  /** Login is needed (users exist on this machine). */
  enabled: boolean;
  user: User | null;
  error: string;
}

let state: AuthSnapshot = { ready: false, enabled: false, user: null, error: '' };
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function getSessionToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setSessionToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private mode may block storage; the cookie still keeps the session.
  }
}

export function setAuthState(next: Partial<AuthSnapshot>): void {
  state = { ...state, ...next };
  emit();
}

export function currentUser(): User | null {
  return state.user;
}

export function hasPermission(permission: string): boolean {
  if (!state.enabled) return true;
  const permissions = state.user?.permissions ?? [];
  return permissions.includes(permission);
}

export function useAuth(): AuthSnapshot {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

/** Ask the server who is logged in. Keeps the last user on a network error. */
export async function refreshAuth(): Promise<void> {
  try {
    const info = await fetchAuthState();
    if (info.user) {
      setAuthState({ ready: true, enabled: info.enabled, user: info.user, error: '' });
    } else {
      setAuthState({ ready: true, enabled: info.enabled, user: null, error: '' });
    }
  } catch (err) {
    setAuthState({
      ready: true,
      enabled: state.enabled,
      user: state.user,
      error: err instanceof Error ? err.message : 'Could not reach the server',
    });
  }
}

export async function signOut(): Promise<void> {
  try {
    await logoutRequest();
  } catch {
    // The local token is dropped anyway.
  }
  setSessionToken('');
  setAuthState({ user: null });
}

export function signInWith(token: string, user: User): void {
  setSessionToken(token);
  setAuthState({ ready: true, enabled: true, user, error: '' });
}
