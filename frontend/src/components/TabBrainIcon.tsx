import { useEffect } from 'react';
import { useAppStore } from '../lib/store';

const FRAME_MS = 125;
const FRAMES = 12;

type BrainState = 'idle' | 'listening' | 'answering';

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
 * The animation used to run forever, swapping and decoding twelve SVGs eight
 * times a second even on a completely idle tab. That kept the browser busy for
 * nothing, so the idle state now paints one static frame and stops the timer.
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
      setFavicon('/brain/idle-0.svg');
      return;
    }

    let frame = 0;
    let timer: number | undefined;

    const tick = () => {
      // Hidden tabs are throttled by the browser anyway; don't queue work that
      // only becomes visible again much later.
      if (!document.hidden) {
        setFavicon(`/brain/${state}-${frame}.svg`);
        frame = (frame + 1) % FRAMES;
      }
      timer = window.setTimeout(tick, FRAME_MS);
    };
    tick();

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [state]);

  return null;
}
