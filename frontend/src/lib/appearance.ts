/** Color themes and the dashboard background. Applied as CSS variables on <html>. */

export const COLOR_THEMES = [
  { id: 'cyan', label: 'Cyan (standaard)', accent: '#0891b2', accentHover: '#0e7490', accentGlow: 'rgba(8, 145, 178, 0.25)', accentDark: '#22d3ee' },
  { id: 'amber', label: 'Amber', accent: '#d97706', accentHover: '#b45309', accentGlow: 'rgba(217, 119, 6, 0.25)', accentDark: '#fbbf24' },
  { id: 'emerald', label: 'Emerald', accent: '#059669', accentHover: '#047857', accentGlow: 'rgba(5, 150, 105, 0.25)', accentDark: '#34d399' },
  { id: 'violet', label: 'Violet', accent: '#7c3aed', accentHover: '#6d28d9', accentGlow: 'rgba(124, 58, 237, 0.25)', accentDark: '#a78bfa' },
  { id: 'rose', label: 'Rose', accent: '#e11d48', accentHover: '#be123c', accentGlow: 'rgba(225, 29, 72, 0.25)', accentDark: '#fb7185' },
  { id: 'graphite', label: 'Graphite', accent: '#52525b', accentHover: '#3f3f46', accentGlow: 'rgba(82, 82, 91, 0.25)', accentDark: '#d4d4d8' },
] as const;

export type ColorThemeId = (typeof COLOR_THEMES)[number]['id'];

export const BACKGROUND_KEY = 'myjarvis-dashboard-background';
const MAX_BACKGROUND_CHARS = 1_500_000;

export function getColorTheme(id: string) {
  return COLOR_THEMES.find((t) => t.id === id) ?? COLOR_THEMES[0];
}

/** Sets the accent variables for the active color theme; dark mode uses the brighter accent. */
export function applyColorTheme(id: string, dark: boolean) {
  const t = getColorTheme(id);
  const root = document.documentElement;
  root.style.setProperty('--color-accent', dark ? t.accentDark : t.accent);
  root.style.setProperty('--color-accent-hover', t.accentHover);
  root.style.setProperty('--color-accent-glow', t.accentGlow);
  root.style.setProperty('--color-accent-subtle', dark ? `${t.accentGlow.replace('0.25', '0.12')}` : `${t.accentGlow.replace('0.25', '0.08')}`);
}

export function loadDashboardBackground(): string {
  try {
    return localStorage.getItem(BACKGROUND_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Resizes an image file to at most 1920px and stores it as a JPEG data URL. */
export function imageFileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1920 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        URL.revokeObjectURL(url);
        reject(new Error('Canvas niet beschikbaar'));
        return;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      URL.revokeObjectURL(url);
      if (dataUrl.length > MAX_BACKGROUND_CHARS) {
        reject(new Error('Afbeelding is te groot na verkleinen; kies een kleinere.'));
        return;
      }
      resolve(dataUrl);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Dit bestand is geen afbeelding'));
    };
    img.src = url;
  });
}

export const BACKGROUND_EVENT = 'myjarvis-background-changed';

export function saveDashboardBackground(dataUrl: string): void {
  try {
    if (dataUrl) localStorage.setItem(BACKGROUND_KEY, dataUrl);
    else localStorage.removeItem(BACKGROUND_KEY);
  } catch {
    throw new Error('Opslaan van de achtergrond is mislukt (opslagruimte vol)');
  }
  window.dispatchEvent(new Event(BACKGROUND_EVENT));
}
