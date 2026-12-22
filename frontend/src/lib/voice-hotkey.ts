const isTauri = () => !!(window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;

/** Registers the global push-to-talk shortcut in the desktop app. Browser: no-op. */
export async function applyVoiceHotkey(spec: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    await invoke('set_voice_hotkey', { spec });
    return null;
  } catch (err) {
    return String(err);
  }
}

/** Listens for the global shortcut: `down` starts recording, `up` stops and sends. */
export function listenVoiceHotkey(onState: (state: 'down' | 'up') => void): () => void {
  if (!isTauri()) return () => {};
  let unlisten: (() => void) | undefined;
  void import('@tauri-apps/api/event').then(({ listen }) =>
    listen<string>('voice-hotkey', (e) => {
      if (e.payload === 'down' || e.payload === 'up') onState(e.payload);
    }).then((fn) => {
      unlisten = fn;
    }),
  ).catch(() => {});
  return () => {
    if (unlisten) unlisten();
  };
}
