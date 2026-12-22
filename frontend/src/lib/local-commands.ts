import { useAppStore } from './store';

// Some commands only touch the HUD in this browser (localStorage + camera) or
// open a page in the HUD. The server/model on the Mac cannot do that for this
// device, so short commands like "zet hand tracking aan" or "open camera view"
// are handled here.

const HAND = /\b(hand\s*(tracking|besturing|control)|handbesturing|handcontrole)\b/;
const ON = /\b(aan|aanzetten|inschakelen|activeren|start|starten|enable|enabled|on)\b/;
const OFF = /\b(uit|uitzetten|uitschakelen|deactiveren|stop|stoppen|disable|disabled|off)\b/;

// Optional lead-in ("open", "toon", "go to", ...) and a trailing view word.
const VIEW_PREFIX =
  /^(?:(?:open|show|toon|toon\s+mij|laat(?:\s+zien)?|ga\s+naar|navigeer\s+naar|go\s+to|navigate\s+to|take\s+me\s+to|switch\s+to)\s+)?(?:the\s+|de\s+|het\s+|mijn\s+|my\s+)?(.+)$/;
const VIEW_SUFFIX = /\s+(?:view|page|pagina|scherm|tab)$/;

// Views of this app that can be opened in the browser where the user is.
const VIEWS: Record<string, { path: string; reply: string }> = {
  browser: { path: '/browser', reply: 'Browser geopend.' },
  dashboard: { path: '/dashboard', reply: 'Dashboard geopend.' },
  mail: { path: '/mail', reply: 'Mail geopend.' },
  inbox: { path: '/mail', reply: 'Mail geopend.' },
  email: { path: '/mail', reply: 'Mail geopend.' },
  'e mail': { path: '/mail', reply: 'Mail geopend.' },
  settings: { path: '/settings', reply: 'Settings geopend.' },
  instellingen: { path: '/settings', reply: 'Settings geopend.' },
  tools: { path: '/tools', reply: 'Tools geopend.' },
  logs: { path: '/logs', reply: 'Logs geopend.' },
  agents: { path: '/agents', reply: 'Agents geopend.' },
  'data sources': { path: '/data-sources', reply: 'Data sources geopend.' },
  databronnen: { path: '/data-sources', reply: 'Data sources geopend.' },
  camera: { path: '/cameras', reply: "Camera's geopend." },
  cameras: { path: '/cameras', reply: "Camera's geopend." },
  globe: { path: '/globe', reply: 'Globe geopend.' },
  wereldbol: { path: '/globe', reply: 'Globe geopend.' },
  aarde: { path: '/globe', reply: 'Globe geopend.' },
  earth: { path: '/globe', reply: 'Globe geopend.' },
};

const normalise = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function matchView(text: string): { path: string; reply: string } | null {
  const words = normalise(text);
  if (!words || words.split(' ').length > 8) return null;
  const match = VIEW_PREFIX.exec(words);
  if (!match) return null;
  let name = match[1].trim();
  const stripped = name.replace(VIEW_SUFFIX, '').trim();
  if (VIEWS[stripped]) return VIEWS[stripped];
  if (VIEWS[name]) return VIEWS[name];
  // "open de camera view" leaves "camera view"; "camera weergave" and the
  // like fall back to the first word when it is a known view.
  const first = name.split(' ')[0];
  if (first && VIEWS[first]) return VIEWS[first];
  return null;
}

function isHandCommand(words: string): boolean {
  if (!HAND.test(words)) return false;
  const on = ON.test(words);
  const off = OFF.test(words);
  return on !== off;
}

/** True when runLocalCommand handles this text, without running it. */
export function isLocalCommand(text: string): boolean {
  const words = normalise(text);
  if (!words || words.split(' ').length > 8) return false;
  if (matchView(text)) return true;
  return isHandCommand(words);
}

function navigateTo(path: string) {
  const event = new CustomEvent('myjarvis-navigate', { detail: path, cancelable: true });
  // The app router cancels the event when it handles the navigation.
  if (!window.dispatchEvent(event)) return;
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/**
 * Runs a small command that changes a browser-only setting or opens a page.
 * Returns the reply to show, or null when this is a normal message.
 */
export function runLocalCommand(text: string): string | null {
  const words = normalise(text);
  // Only short phrases, so a normal question does not trigger a command.
  if (!words || words.split(' ').length > 8) return null;

  const view = matchView(text);
  if (view) {
    navigateTo(view.path);
    return view.reply;
  }

  if (!isHandCommand(words)) return null;

  const { settings, updateSettings } = useAppStore.getState();
  const on = ON.test(words);
  if (on) {
    if (settings.handControl) return 'Hand tracking staat al aan.';
    updateSettings({ handControl: true });
    return 'Hand tracking staat aan. Beweeg je wijsvinger over het scherm en pinch om te klikken.';
  }
  if (!settings.handControl) return 'Hand tracking staat uit.';
  updateSettings({ handControl: false });
  return 'Hand tracking staat uit.';
}
