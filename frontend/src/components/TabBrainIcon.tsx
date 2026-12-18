import { useEffect } from 'react';
import { useAppStore } from '../lib/store';

const FRAME_MS = 125;
const FRAMES = 12;
const ICON_SRC = '/favicon-128x128.png';
const IDLE_ICON = '/favicon-32x32.png';

type BrainState = 'idle' | 'listening' | 'answering';

const STATE_COLOR: Record<Exclude<BrainState, 'idle'>, string> = {
  listening: '#22d3ee',
  answering: '#f59e0b',
};

function setFavicon(href: string) {
  document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]').forEach((el) => el.remove());
  const link = document.createElement('link');
  link.rel = 'icon';
  link.href = href;
  document.head.appendChild(link);
}

/**
 * Animates the tab favicon while Jarvis is listening or answering.
 *
 * The tab icon is the myJarvis app icon. While idle it is static, so the tab
 * does no work. While listening or answering it pulses with a glow in a state
 * colour, drawn onto a small canvas and turned into a PNG data URL.
 */
export function TabBrainIcon() {
  const voiceState = useAppStore((s) => s.voiceState);
  const isStreaming = useAppStore((s) => s.streamState.isStreaming);

  const state: BrainState =
    isStreaming || voiceState === 'transcribing'
      ? 'answering'
      : voiceState === 'recording'
        ? 'listening'
        : 'idle';

  useEffect(() => {
    if (state === 'idle') {
      setFavicon(IDLE_ICON);
      return;
    }

    let cancelled = false;
    let timer: number | undefined;
    let frame = 0;
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    const img = new Image();
    const color = STATE_COLOR[state];

    const draw = () => {
      if (!ctx) return;
      const pulse = 0.5 - 0.5 * Math.cos((frame / FRAMES) * Math.PI * 2);
      const scale = 0.98 + 0.06 * pulse;
      const size = 64 * scale;
      const offset = (64 - size) / 2;
      ctx.clearRect(0, 0, 64, 64);
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 4 + 8 * pulse;
      ctx.drawImage(img, offset, offset, size, size);
      ctx.restore();
    };

    const tick = () => {
      if (cancelled) return;
      if (!document.hidden) {
        draw();
        try {
          setFavicon(canvas.toDataURL('image/png'));
        } catch {
          // Ignore canvas errors; the static icon stays in place.
        }
        frame = (frame + 1) % FRAMES;
      }
      timer = window.setTimeout(tick, FRAME_MS);
    };

    img.onload = () => {
      if (!cancelled) tick();
    };
    img.onerror = () => {
      if (!cancelled) setFavicon(IDLE_ICON);
    };
    img.src = ICON_SRC;

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [state]);

  return null;
}
