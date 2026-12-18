import { useState, useCallback, useRef, useEffect } from 'react';
import { transcribeAudio, fetchSpeechHealth, tryInstantCommand, isTauri } from '../lib/api';
import { isLocalCommand } from '../lib/local-commands';
import { toast } from 'sonner';
import { useAppStore } from '../lib/store';
import { useTtsStore } from '../lib/tts';
import {
  amplitudeBuckets,
  reportVoiceState,
  reportVoiceWaveform,
} from '../lib/voice-signals';
import { preferredInputDevice } from '../lib/audio-devices';
import { conversationLanguage, normalizeLanguage, type LanguageCode } from '../lib/language';

export type SpeechState = 'idle' | 'recording' | 'transcribing';

/** Encode raw PCM (Float32, mono) as a 16-bit WAV Blob. */
function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = samples.length * (bitsPerSample / 8);
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}

export interface UseSpeechOptions {
  /** When true, stop recording automatically after sustained silence. */
  autoStopOnSilence?: boolean;
  /** Silence duration (ms) that triggers auto-stop. Default 1500. */
  silenceMs?: number;
  /** Minimum recording time (ms) before silence can trigger stop. Default 600. */
  minRecordingMs?: number;
  /** Called with the transcribed text when auto-stop completes. */
  onTranscript?: (text: string, language?: string | null) => void;
  /** When true, only transcribe and do not run instant voice commands. */
  skipInstantCommands?: boolean;
}

export function useSpeech(options?: UseSpeechOptions) {
  const autoStopOnSilence = options?.autoStopOnSilence ?? false;
  const silenceMs = options?.silenceMs ?? 1500;
  const minRecordingMs = options?.minRecordingMs ?? 600;
  const onTranscriptRef = useRef(options?.onTranscript);
  const skipInstantCommandsRef = useRef(options?.skipInstantCommands ?? false);
  useEffect(() => {
    onTranscriptRef.current = options?.onTranscript;
  }, [options?.onTranscript]);
  useEffect(() => {
    skipInstantCommandsRef.current = options?.skipInstantCommands ?? false;
  }, [options?.skipInstantCommands]);

  const [state, setState] = useState<SpeechState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const pcmChunksRef = useRef<Float32Array[]>([]);
  const sampleRateRef = useRef<number>(44100);
  const processorRef = useRef<ScriptProcessorNode | null>(null);

  // VAD refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const recordingStartRef = useRef<number>(0);
  const lastSoundRef = useRef<number>(0);
  const hasSpokenRef = useRef<boolean>(false);
  const lastLanguageRef = useRef<string | null>(null);
  const stoppingRef = useRef(false);
  const lastWaveformRef = useRef<number>(0);

  useEffect(() => {
    useAppStore.getState().setVoiceState(state);
  }, [state]);

  // Mirror the recording state to the server's voice signal bus, so an
  // external HUD shows the same state. Idle is skipped while Jarvis speaks:
  // voice output owns that state.
  useEffect(() => {
    if (state === 'recording') reportVoiceState('listening');
    else if (state === 'transcribing') reportVoiceState('thinking');
    else if (useTtsStore.getState().state === 'idle') reportVoiceState('idle');
  }, [state]);

  // Check if speech backend is available on mount
  useEffect(() => {
    fetchSpeechHealth()
      .then((health) => setAvailable(health.available))
      .catch(() => setAvailable(false));
  }, []);

  const cleanupVad = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (processorRef.current) {
      try {
        processorRef.current.disconnect();
      } catch {
        /* ignore */
      }
      processorRef.current = null;
    }
    if (analyserRef.current) {
      analyserRef.current.disconnect();
      analyserRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
  }, []);

  const startRecording = useCallback(async (): Promise<void> => {
    setError(null);
    stoppingRef.current = false;
    hasSpokenRef.current = false;
    lastLanguageRef.current = null;

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone not supported in this browser');
      return;
    }

    try {
      const inputId = preferredInputDevice();
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: inputId ? { deviceId: { exact: inputId } } : true,
        });

      } catch (e) {
        // A stored device id may be invalid (for example after a Tauri update
        // or on a different machine). Fall back to the default microphone
        // instead of failing the whole recording.
        if (inputId) {
          try {
            localStorage.removeItem('myjarvis-audio-input');
          } catch {
            /* ignore */
          }
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } else {
          throw e;
        }
      }
      streamRef.current = stream;

      // Safari/WKWebView (the desktop app) prefers audio/mp4 and only emits
      // data while recording when a timeslice is given. Without the timeslice
      // the stop handler can see an empty blob and drop the recording.
      // Set the mime type explicitly in the desktop app too, so the chunks
      // have the right container. In a normal browser prefer webm/opus.
      const mimeCandidates = isTauri()
        ? ['audio/mp4', 'audio/mp4;codecs=mp4a.40.2']
        : [
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/mp4',
            'audio/mp4;codecs=mp4a.40.2',
          ];
      const mimeType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? mimeCandidates.find((t) => MediaRecorder.isTypeSupported(t))
          : isTauri()
            ? 'audio/mp4'
            : undefined;
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.start(250);
      mediaRecorderRef.current = recorder;
      setState('recording');
      recordingStartRef.current = Date.now();
      lastSoundRef.current = Date.now();

      // Voice activity detection: auto-stop after sustained silence.
      if (autoStopOnSilence) {
        try {
          const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
          audioCtxRef.current = audioCtx;
          const source = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 512;
          analyser.smoothingTimeConstant = 0.3;
          source.connect(analyser);
          analyserRef.current = analyser;

          const dataArray = new Uint8Array(analyser.frequencyBinCount);
          const floatArray = new Float32Array(analyser.fftSize);
          const tick = () => {
            if (stoppingRef.current) return;
            const rec = mediaRecorderRef.current;
            if (!rec || rec.state !== 'recording') return;
            analyser.getByteTimeDomainData(dataArray);
            let sum = 0;
            for (let i = 0; i < dataArray.length; i++) {
              const v = (dataArray[i] - 128) / 128;
              sum += v * v;
            }
            const rms = Math.sqrt(sum / dataArray.length);
            const now = Date.now();
            if (rms > 0.015) {
              lastSoundRef.current = now;
              hasSpokenRef.current = true;
            }
            if (now - lastWaveformRef.current >= 120) {
              lastWaveformRef.current = now;
              analyser.getFloatTimeDomainData(floatArray);
              reportVoiceWaveform(amplitudeBuckets(floatArray));
            }
            const elapsed = now - recordingStartRef.current;
            const silenceDuration = now - lastSoundRef.current;
            if (
              (hasSpokenRef.current &&
                elapsed >= minRecordingMs &&
                silenceDuration >= silenceMs) ||
              (!hasSpokenRef.current && elapsed >= 30000)
            ) {
              // Auto-stop
              stoppingRef.current = true;
              cleanupVad();
              // trigger stopRecording asynchronously
              void (async () => {
                try {
                  const text = (await stopRecordingInternal()).trim();
                  if (text && onTranscriptRef.current) {
                    onTranscriptRef.current(text, lastLanguageRef.current);
                  }
                } catch {
                  // error captured in useSpeech
                }
              })();
              return;
            }
            rafRef.current = requestAnimationFrame(tick);
          };
          rafRef.current = requestAnimationFrame(tick);
        } catch {
          // VAD unavailable — fall back to manual stop
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      setError('Microphone access denied: ' + msg);
      setState('idle');

    }
  }, [autoStopOnSilence, silenceMs, minRecordingMs, cleanupVad]);

  // Internal stop that resolves with text (mirrors stopRecording)
  const stopRecordingInternal = useCallback(async (): Promise<string> => {
    return new Promise((resolve, reject) => {
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== 'recording') {
        reject(new Error('Not recording'));
        return;
      }

      recorder.onstop = async () => {
        const stream = streamRef.current;
        stream?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;

        const elapsed = Date.now() - recordingStartRef.current;
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || (isTauri() ? 'audio/mp4' : 'audio/webm'),
        });
        chunksRef.current = [];

        // A double-click or very short press has no speech. Do not send it to
        // Whisper, because silence can be turned into a fake transcript.
        if (elapsed < 200) {
          setState('idle');
          resolve('');
          return;
        }
        if (blob.size < 256) {
          setState('idle');
          setError('Geen audio opgenomen. Controleer de microfoon.');
          resolve('');
          return;
        }

        setState('transcribing');
        try {
          const appState = useAppStore.getState();
          const chosen = appState.settings.speechLanguage;
          // The locked language of this chat wins, so speech recognition and
          // the voice always stay in the same language. Short clips make the
          // auto-detect pick the wrong language far too often.
          let hint: LanguageCode | undefined;
          if (appState.activeId) {
            const conv = appState.conversations.find((c) => c.id === appState.activeId);
            hint = conv ? conversationLanguage(conv.language, conv.messages) ?? undefined : undefined;
          }
          if (!hint) {
            const preferredChatLang = appState.settings.defaultChatLanguage;
            if (preferredChatLang && preferredChatLang !== 'auto') hint = preferredChatLang;
          }
          if (!hint && chosen !== 'auto') hint = chosen;
          const recType = (recorder.mimeType || '').toLowerCase();
          const ext = recType.includes('mp4') ? 'mp4' : recType.includes('ogg') ? 'ogg' : 'webm';
          const result = await transcribeAudio(blob, `recording.${ext}`, hint);
          lastLanguageRef.current = normalizeLanguage(result.language) ?? hint ?? null;
          if (!skipInstantCommandsRef.current && !isLocalCommand(result.text)) {
            // Short commands like "scroll down" or "open Safari" run without a model.
            const instant = await tryInstantCommand(result.text);
            if (instant.matched) {
              if (instant.ok) {
                toast.success('Command uitgevoerd');
              } else if (instant.error) {
                toast.error(instant.error);
              } else {
                const pending = instant.results?.find(
                  (r) =>
                    r.status === 'needs_confirmation' ||
                    r.status === 'denied' ||
                    r.status === 'error',
                );
                if (pending) toast.info(pending?.reason || 'Command niet uitgevoerd');
              }
              setState('idle');
              resolve('');
              return;
            }
          }
          setState('idle');
          resolve(result.text);
        } catch (err) {
          setState('idle');
          const msg = err instanceof Error ? err.message : 'Transcription failed';
          setError(msg);
          toast.error(msg);
          reject(err);
        }
      };

      recorder.stop();
    });
  }, []);

  const stopRecording = useCallback(async (): Promise<string> => {
    cleanupVad();
    stoppingRef.current = true;
    return stopRecordingInternal();
  }, [cleanupVad, stopRecordingInternal]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      cleanupVad();
    };
  }, [cleanupVad]);

  return {
    state,
    error,
    available,
    startRecording,
    stopRecording,
    /** Language reported by the last transcription, if any. */
    getLastLanguage: () => lastLanguageRef.current,
    isRecording: state === 'recording',
    isTranscribing: state === 'transcribing',
  };
}
