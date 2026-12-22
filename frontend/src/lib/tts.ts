import { create } from 'zustand';
import { apiFetch, synthesizeSpeech, fetchTtsHealth, type TtsHealth } from './api';
import { reportVoiceState } from './voice-signals';
import { attachVoiceAnalyser } from './voice-level';
import { applyAudioOutput } from './audio-devices';
import { useAppStore } from './store';

/**
 * The voice engine chosen for a reply language. Undefined means the server
 * default; so does a chosen engine that the user switched off.
 */
export function engineForLanguage(language?: string): string | undefined {
  if (!language) return undefined;
  const s = useAppStore.getState().settings;
  const engine = s.voiceEngines?.[language as keyof typeof s.voiceEngines];
  if (!engine) return undefined;
  if (s.voiceEnginesEnabled?.[engine] === false) return undefined;
  return engine;
}

export type TtsState = 'idle' | 'loading' | 'speaking';

/**
 * Voice output is a single shared resource: one utterance at a time, for the
 * whole app. The state lives in one store rather than per component, because a
 * per-component hook would give every message its own audio element -- two
 * replies would then talk over each other, and autoplay would make that the
 * normal case rather than the exception.
 */
export interface SpeakOptions {
  /** Backend voice id (e.g. a Kokoro or OpenAI voice). Empty = server default. */
  voiceId?: string;
  /** Language of the text, so the server can pick the right engine/voice. */
  language?: string;
}

export interface TtsStore {
  state: TtsState;
  /** id of the message currently loading or speaking, if any. */
  speakingId: string | null;
  error: string | null;
  /** Message whose read-aloud attempt failed, if any. */
  errorId: string | null;
  /** null until the health probe has answered. */
  available: boolean | null;
  /** Last health answer, including the active backend and its voice. */
  health: TtsHealth | null;
  /** Last message spoken by autoplay, so a re-render never repeats it. */
  autoSpokenId: string | null;
  speak: (id: string, text: string, opts?: SpeakOptions) => Promise<void>;
  stop: () => void;
  ensureHealth: () => Promise<void>;
  markAutoSpoken: (id: string) => void;
}

// Playback handles are not render state -- keeping them out of the store avoids
// re-rendering every subscriber when an audio element is swapped.
let audio: HTMLAudioElement | null = null;
let objectUrl: string | null = null;
let detachLevel: (() => void) | null = null;
let controller: AbortController | null = null;
let token = 0;
let healthProbe: Promise<void> | null = null;

// The streaming narrator (tts-stream.ts) plays its own audio element and keeps
// its own queue of sentences. It registers its cancel function here, so one
// Stop button silences both the one-shot utterance and the rest of a streamed
// reply -- no later sentence may start after the user pressed stop.
let extraStop: (() => void) | null = null;

export function registerExtraStop(fn: () => void): void {
  extraStop = fn;
}

/** Only a stream ending in the active conversation may trigger autoplay. */
export function shouldAutoplayFinishedReply(
  previousStreamingConversationId: string | null,
  activeId: string | null,
  streamIsActive: boolean,
  lastMessage: { id: string; role: string } | undefined,
  autoSpokenId: string | null,
): boolean {
  return previousStreamingConversationId !== null
    && previousStreamingConversationId === activeId
    && !streamIsActive
    && lastMessage !== undefined
    && lastMessage.role === 'assistant'
    && lastMessage.id !== autoSpokenId;
}

/**
 * Strips markdown so the speaker never reads asterisks, hashes or URLs.
 * Kept here (not in the store) so every caller gets the same cleanup.
 */
export function spokenForm(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' code block omitted. ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'a link')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\s*\(CET\)/gi, '')
    .replace(/\bCET\b/gi, 'Central European Time')
    .replace(/[*_~`#>]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function teardown(): void {
  if (detachLevel) {
    detachLevel();
    detachLevel = null;
  }
  if (audio) {
    // Detach first: clearing src re-runs the media load algorithm, which fails
    // on an empty source and dispatches an `error` event. With the handler
    // still attached that surfaces as a bogus "Playback failed" after every
    // successful utterance.
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.src = '';
    audio = null;
  }
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  if (controller) {
    controller.abort();
    controller = null;
  }
  // Also drop the streaming narrator: its next sentence must not start.
  extraStop?.();
}

export const useTtsStore = create<TtsStore>((set, get) => ({
  state: 'idle',
  speakingId: null,
  error: null,
  errorId: null,
  available: null,
  health: null,
  autoSpokenId: null,

  ensureHealth: () => {
    if (healthProbe) return healthProbe;
    healthProbe = fetchTtsHealth()
      .then((health) => {
        set({ available: health.available, health });
        if (!health.available) healthProbe = null;
      })
      .catch(() => {
        set({ available: false, health: null });
        healthProbe = null;
      });
    return healthProbe;
  },

  markAutoSpoken: (id: string) => set({ autoSpokenId: id }),

  speak: async (id: string, text: string, opts?: SpeakOptions) => {
    const trimmed = spokenForm(text);
    if (!trimmed) return;

    // Bump before teardown so a synthesis still in flight is both aborted and
    // fenced off by the token, even if the abort loses the race.
    token += 1;
    const mine = token;
    teardown();
    set({ state: 'loading', speakingId: id, error: null, errorId: null });

    const ac = new AbortController();
    controller = ac;

    try {
      const blob = await synthesizeSpeech(trimmed, {
        voiceId: opts?.voiceId || undefined,
        engine: engineForLanguage(opts?.language),
        language: opts?.language || undefined,
        signal: ac.signal,
      });
      if (mine !== token) return;

      const url = URL.createObjectURL(blob);
      objectUrl = url;
      const el = new Audio(url);
      audio = el;
      detachLevel = attachVoiceAnalyser(el);

      el.onended = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null });
        reportVoiceState('idle');
      };
      el.onerror = () => {
        if (mine !== token) return;
        teardown();
        set({ state: 'idle', speakingId: null, error: 'Playback failed', errorId: id });
      };

      await applyAudioOutput(el);
      await el.play();
      if (mine === token) {
        set({ state: 'speaking', speakingId: id });
        reportVoiceState('speaking');
      }
    } catch (err) {
      if (mine !== token) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      teardown();
      set({
        state: 'idle',
        speakingId: null,
        error: err instanceof Error ? err.message : 'Speech synthesis failed',
        errorId: id,
      });
    }
  },

  stop: () => {
    token += 1;
    teardown();
    set({ state: 'idle', speakingId: null, error: null, errorId: null });
    reportVoiceState('idle');
  },
}));

/** Play a spoken reply produced by the screen agent (local audio URL). */
export async function playScreenAudio(url: string): Promise<void> {
  token += 1;
  const mine = token;
  teardown();
  const id = 'screen-reply';
  useTtsStore.setState({ state: 'loading', speakingId: id, error: null, errorId: null });
  try {
    const res = await apiFetch(url);
    if (!res.ok) throw new Error(`Audio fetch failed: ${res.status}`);
    const blob = await res.blob();
    if (mine !== token) return;
    objectUrl = URL.createObjectURL(blob);
    const el = new Audio(objectUrl);
    audio = el;
    detachLevel = attachVoiceAnalyser(el);
    el.onended = () => {
      if (mine !== token) return;
      teardown();
      useTtsStore.setState({ state: 'idle', speakingId: null });
      reportVoiceState('idle');
    };
    el.onerror = () => {
      if (mine !== token) return;
      teardown();
      useTtsStore.setState({ state: 'idle', speakingId: null, error: 'Playback failed', errorId: id });
    };
    await applyAudioOutput(el);
    await el.play();
    if (mine === token) {
      useTtsStore.setState({ state: 'speaking', speakingId: id });
      reportVoiceState('speaking');
    }
  } catch (err) {
    if (mine !== token) return;
    teardown();
    useTtsStore.setState({
      state: 'idle',
      speakingId: null,
      error: err instanceof Error ? err.message : 'Playback failed',
      errorId: id,
    });
  }
}

/** Test seam: reset module-level playback handles between cases. */
export function __resetTtsForTests(): void {
  teardown();
  token = 0;
  healthProbe = null;
  useTtsStore.setState({
    state: 'idle',
    speakingId: null,
    error: null,
    errorId: null,
    available: null,
    health: null,
    autoSpokenId: null,
  });
}
