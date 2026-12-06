import { useEffect, useRef } from 'react';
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

export function TabBrainIcon() {
  const voiceState = useAppStore((s) => s.voiceState);
  const isStreaming = useAppStore((s) => s.streamState.isStreaming);
  const stateRef = useRef<BrainState>('idle');
  stateRef.current =
    isStreaming || voiceState === 'transcribing'
      ? 'answering'
      : voiceState === 'recording'
        ? 'listening'
        : 'idle';

  useEffect(() => {
    let frame = 0;
    let timer: number | undefined;

    const tick = () => {
      setFavicon(`/brain/${stateRef.current}-${frame}.svg`);
      frame = (frame + 1) % FRAMES;
      timer = window.setTimeout(tick, FRAME_MS);
    };
    tick();

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);

  return null;
}
