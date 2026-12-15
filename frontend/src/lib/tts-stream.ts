import { synthesizeSpeech } from './api';
import { registerExtraStop, spokenForm, useTtsStore, engineForLanguage } from './tts';
import { reportVoiceState } from './voice-signals';
import { attachVoiceAnalyser } from './voice-level';
import { applyAudioOutput } from './audio-devices';

/**
 * Incremental read-aloud for a streaming reply.
 *
 * The reply text arrives in pieces. This class cuts it into sentences as soon
 * as a sentence is complete, synthesizes each one and plays them in order, so
 * the first words are heard long before the full answer exists.
 *
 * One reply speaks at a time: starting a new one cancels the previous one, and
 * `cancel()` stops playback within the same tick (barge-in).
 */
export interface ReplySpeech {
  /** Feed the full reply text so far. Safe to call on every token. */
  push(fullText: string): void;
  /** No more text will come: flush the tail. */
  end(): void;
  /** Stop now and throw away the queue. */
  cancel(): void;
}

/** Cut complete sentences off the front of *text*. */
export function splitForSpeech(
  text: string,
): { pieces: string[]; rest: string } {
  const pieces: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const hardStop = ch === '\n';
    const sentenceStop =
      (ch === '.' || ch === '!' || ch === '?' || ch === '…') &&
      (i + 1 >= text.length || /\s/.test(text[i + 1]));
    const softStop = (ch === ',' || ch === ';') && i - start > 140;
    if (!hardStop && !sentenceStop && !softStop) continue;
    const piece = text.slice(start, i + 1);
    // Short pieces still join the queue: they are spoken with the next one in
    // practice, because an empty `spokenForm` result is skipped at playback.
    if (piece.trim()) {
      pieces.push(piece);
    }
    start = i + 1;
  }
  return { pieces, rest: text.slice(start) };
}

let active: ReplyStream | null = null;
let currentAudio: HTMLAudioElement | null = null;

class ReplyStream implements ReplySpeech {
  private readonly messageId: string;
  private readonly voiceId?: string;
  private readonly language?: string;
  private consumed = 0;
  private queue: string[] = [];
  private cancelled = false;
  private ended = false;
  private pumping = false;
  /** Set while a sentence plays, so `cancel()` can release the wait at once. */
  private unblock: (() => void) | null = null;

  constructor(messageId: string, voiceId?: string, language?: string) {
    this.messageId = messageId;
    this.voiceId = voiceId;
    this.language = language;
  }

  push(fullText: string): void {
    if (this.cancelled || this.ended) return;
    if (fullText.length <= this.consumed) return;
    const pending = fullText.slice(this.consumed);
    const { pieces, rest } = splitForSpeech(pending);
    if (pieces.length > 0) {
      this.consumed = fullText.length - rest.length;
      this.queue.push(...pieces);
      void this.pump();
    }
  }

  end(): void {
    if (this.cancelled || this.ended) return;
    this.ended = true;
    // Fence the finished message right away: the falling-edge autoplay must not
    // start a second voice on top of this one.
    useTtsStore.getState().markAutoSpoken(this.messageId);
    void this.pump();
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.queue = [];
    this.stopAudio();
    // Release the playback wait, so the pump loop leaves at once instead of
    // hanging on a sentence that will never finish.
    const release = this.unblock;
    this.unblock = null;
    release?.();
    // Stopping counts as "already spoken": the falling-edge autoplay must not
    // start the same reply again from the first sentence.
    useTtsStore.getState().markAutoSpoken(this.messageId);
    if (useTtsStore.getState().speakingId === this.messageId) {
      useTtsStore.setState({ state: 'idle', speakingId: null });
      reportVoiceState('idle');
    }
  }

  private stopAudio(): void {
    if (!currentAudio) return;
    currentAudio.onended = null;
    currentAudio.onerror = null;
    try {
      currentAudio.pause();
      currentAudio.src = '';
    } catch {
      // Element already torn down.
    }
    currentAudio = null;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.cancelled && this.queue.length > 0) {
        const piece = this.queue.shift() as string;
        const text = spokenForm(piece);
        if (!text) continue;
        let url: string | null = null;
        let detachLevel: (() => void) | null = null;
        try {
          useTtsStore.setState({ state: 'loading', speakingId: this.messageId });
          const blob = await synthesizeSpeech(text, {
            voiceId: this.voiceId,
            engine: engineForLanguage(this.language),
            language: this.language,
          });
          if (this.cancelled) return;
          url = URL.createObjectURL(blob);
          const el = new Audio(url);
          currentAudio = el;
          detachLevel = attachVoiceAnalyser(el);
          await applyAudioOutput(el);
          await new Promise<void>((resolve, reject) => {
            this.unblock = resolve;
            el.onended = () => resolve();
            el.onerror = () => reject(new Error('Playback failed'));
            el.play()
              .then(() => {
                useTtsStore.setState({ state: 'speaking', speakingId: this.messageId });
                reportVoiceState('speaking');
              })
              .catch(reject);
          });
        } catch {
          // A single failing chunk must not silence the rest of the reply.
          if (this.cancelled) return;
        } finally {
          this.unblock = null;
          if (url) URL.revokeObjectURL(url);
          detachLevel?.();
          currentAudio = null;
        }
      }
    } finally {
      this.pumping = false;
    }

    if (!this.cancelled && this.ended && this.queue.length === 0) {
      if (useTtsStore.getState().speakingId === this.messageId) {
        useTtsStore.setState({ state: 'idle', speakingId: null });
        reportVoiceState('idle');
      }
    }
  }
}

/** Start speaking a reply that is still being generated. */
export function startReplySpeech(opts: {
  messageId: string;
  voiceId?: string;
  language?: string;
}): ReplySpeech {
  stopReplySpeech();
  const stream = new ReplyStream(opts.messageId, opts.voiceId, opts.language);
  active = stream;
  return stream;
}

export function stopReplySpeech(): void {
  if (active) {
    active.cancel();
    active = null;
  }
}

/** Barge-in: stop every voice, both a live reply and a one-shot utterance. */
export function stopAllSpeech(): void {
  stopReplySpeech();
  useTtsStore.getState().stop();
}

/** Test seam. */
export function __resetTtsStreamForTests(): void {
  stopReplySpeech();
  currentAudio = null;
}

// One Stop button silences everything: the shared store calls this on stop().
registerExtraStop(stopReplySpeech);
