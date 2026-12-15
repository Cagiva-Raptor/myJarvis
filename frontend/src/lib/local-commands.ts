import { useAppStore } from './store';

// Some settings only exist in this browser (localStorage + camera). The model
// on the server cannot read or change them, so short commands like
// "zet hand tracking aan" are handled here instead of being sent to the model.

const HAND = /\b(hand\s*(tracking|besturing|control)|handbesturing|handcontrole)\b/;
const ON = /\b(aan|aanzetten|inschakelen|activeren|start|starten|enable|enabled|on)\b/;
const OFF = /\b(uit|uitzetten|uitschakelen|deactiveren|stop|stoppen|disable|disabled|off)\b/;

const normalise = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Runs a small command that changes a browser-only setting.
 * Returns the reply to show, or null when this is a normal message.
 */
export function runLocalCommand(text: string): string | null {
  const words = normalise(text);
  // Only short phrases, so a normal question about a hand does not switch it on.
  if (!words || words.split(' ').length > 8) return null;
  if (!HAND.test(words)) return null;
  const on = ON.test(words);
  const off = OFF.test(words);
  if (on === off) return null;

  const { settings, updateSettings } = useAppStore.getState();
  if (on) {
    if (settings.handControl) return 'Hand tracking staat al aan.';
    updateSettings({ handControl: true });
    return 'Hand tracking staat aan. Beweeg je wijsvinger over het scherm en pinch om te klikken.';
  }
  if (!settings.handControl) return 'Hand tracking staat al uit.';
  updateSettings({ handControl: false });
  return 'Hand tracking staat uit.';
}
