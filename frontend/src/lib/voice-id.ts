import { isTauri } from './api';

const TARGET_RATE = 16000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/// Encode mono float samples at 16 kHz as a 16-bit PCM WAV blob.
function encodeWav(samples: Float32Array, sampleRate = TARGET_RATE): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeString(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/// Decode any browser recording and convert it to mono 16 kHz WAV.
export async function toWav16k(blob: Blob): Promise<Blob> {
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error('Audio decoding is not available in this browser.');
  const context = new Ctor();
  let decoded: AudioBuffer;
  try {
    decoded = await context.decodeAudioData(await blob.arrayBuffer());
  } finally {
    void context.close?.();
  }
  const channels = decoded.numberOfChannels;
  const length = decoded.length;
  const mixed = new Float32Array(length);
  for (let c = 0; c < channels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < length; i++) mixed[i] += data[i] / channels;
  }
  const outLength = Math.max(1, Math.round(decoded.duration * TARGET_RATE));
  const resampled = new Float32Array(outLength);
  const ratio = length / outLength;
  for (let i = 0; i < outLength; i++) {
    const position = i * ratio;
    const low = Math.floor(position);
    const high = Math.min(length - 1, low + 1);
    const frac = position - low;
    resampled[i] = mixed[low] * (1 - frac) + mixed[high] * frac;
  }
  return encodeWav(resampled);
}

/// Record one short clip for Voice ID. Returns 16 kHz mono WAV bytes.
export async function recordVoiceClip(seconds = 3): Promise<Blob> {
  if (isTauri()) {
    // The macOS WebView delivers silent audio through getUserMedia, so record
    // with the native CoreAudio commands (same path as speech input).
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('audio_start_recording', { deviceName: null });
    await sleep(seconds * 1000);
    const bytes = await invoke<number[]>('audio_stop_recording');
    const data = new Uint8Array(bytes);
    if (data.length < 256) throw new Error('The recording was empty. Check your microphone.');
    return new Blob([data], { type: 'audio/wav' });
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('No microphone is available in this browser.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find(
      (type) => typeof MediaRecorder.isTypeSupported !== 'function' || MediaRecorder.isTypeSupported(type),
    );
    const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    const finished = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
      recorder.onerror = () => reject(new Error('Recording failed.'));
    });
    recorder.start(100);
    await sleep(seconds * 1000);
    recorder.stop();
    return await toWav16k(await finished);
  } finally {
    stream.getTracks().forEach((track) => track.stop());
  }
}
