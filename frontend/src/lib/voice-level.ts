import { create } from 'zustand';

/**
 * Live loudness of the voice being played, 0..1.
 *
 * The HUD reads this to grow and shrink its core while the voice speaks, the
 * same way a mouth moves with the words. One shared value: only one voice plays
 * at a time.
 */
interface VoiceLevelStore {
  level: number;
  setLevel: (level: number) => void;
}

export const useVoiceLevel = create<VoiceLevelStore>((set) => ({
  level: 0,
  setLevel: (level) => set({ level }),
}));

let context: AudioContext | null = null;

function ensureContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) return null;
  if (!context) context = new Ctor();
  return context;
}

/**
 * Measure the loudness of one audio element. Returns a cleanup function.
 *
 * A media element that feeds an AudioContext plays only through that graph, so
 * the analyser is wired to the speakers as well. If the browser refuses, the
 * element keeps playing on its own and the level stays 0.
 */
export function attachVoiceAnalyser(el: HTMLMediaElement): () => void {
  const ctx = ensureContext();
  if (!ctx) return () => {};

  let source: MediaElementAudioSourceNode;
  let analyser: AnalyserNode;
  try {
    source = ctx.createMediaElementSource(el);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    analyser.connect(ctx.destination);
  } catch {
    return () => {};
  }

  const buffer = new Uint8Array(analyser.fftSize);
  let alive = true;
  let raf = 0;

  const tick = () => {
    if (!alive) return;
    analyser.getByteTimeDomainData(buffer);
    let sum = 0;
    for (let i = 0; i < buffer.length; i += 1) {
      const v = (buffer[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / buffer.length);
    useVoiceLevel.getState().setLevel(Math.min(1, rms * 3));
    raf = requestAnimationFrame(tick);
  };

  if (ctx.state === 'suspended') void ctx.resume();
  raf = requestAnimationFrame(tick);

  return () => {
    alive = false;
    cancelAnimationFrame(raf);
    try {
      source.disconnect();
      analyser.disconnect();
    } catch {
      /* already gone */
    }
    useVoiceLevel.getState().setLevel(0);
  };
}
