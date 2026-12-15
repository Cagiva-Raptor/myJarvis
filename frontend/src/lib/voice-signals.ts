import { postVoiceState, postVoiceWaveform, type VoiceSignalState } from './api';

/**
 * Best-effort mirror of the browser's voice state to the server's local signal
 * bus. A HUD (or any local tool) can poll the bus files without a socket.
 *
 * These calls never throw and never block the caller: the bus is a side channel,
 * so a server that does not answer must not break recording or playback.
 */
export function reportVoiceState(state: VoiceSignalState): void {
  void postVoiceState(state).catch(() => {});
}

export function reportVoiceWaveform(samples: number[]): void {
  if (samples.length === 0) return;
  void postVoiceWaveform(samples).catch(() => {});
}

/** Downsample a live analyser buffer into `buckets` peak amplitudes (0..1). */
export function amplitudeBuckets(samples: Float32Array, buckets = 64): number[] {
  if (samples.length === 0) return [];
  const perBucket = Math.max(1, Math.floor(samples.length / buckets));
  const out: number[] = [];
  for (let i = 0; i < buckets; i += 1) {
    let peak = 0;
    const start = i * perBucket;
    for (let j = start; j < start + perBucket && j < samples.length; j += 1) {
      const value = Math.abs(samples[j]);
      if (value > peak) peak = value;
    }
    out.push(Math.min(1, peak));
  }
  return out;
}
