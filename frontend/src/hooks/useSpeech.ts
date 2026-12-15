import { useState, useCallback, useRef, useEffect } from 'react';
import { transcribeAudio, fetchSpeechHealth } from '../lib/api';
import { useAppStore } from '../lib/store';
import { useTtsStore } from '../lib/tts';
import {
  amplitudeBuckets,
  reportVoiceState,
  reportVoiceWaveform,
} from '../lib/voice-signals';
import { preferredInputDevice } from '../lib/audio-devices';

export type SpeechState = 'idle' | 'recording' | 'transcribing';

export interface UseSpeechOptions {
  /** When true, stop recording automatically after sustained silence. */
  autoStopOnSilence?: boolean;
  /** Silence duration (ms) that triggers auto-stop. Default 1500. */
  silenceMs?: number;
  /** Minimum recording time (ms) before silence can trigger stop. Default 600. */
  minRecordingMs?: number;
  /** Called with the transcribed text when auto-stop completes. */
  onTranscript?: (text: string) => void;
}

export function useSpeech(options?: UseSpeechOptions) {
  const autoStopOnSilence = options?.autoStopOnSilence ?? false;
  const silenceMs = options?.silenceMs ?? 1500;
  const minRecordingMs = options?.minRecordingMs ?? 600;
  const onTranscriptRef = useRef(options?.onTranscript);
  useEffect(() => {
    onTranscriptRef.current = options?.onTranscript;
  }, [options?.onTranscript]);

  const [state, setState] = useState<SpeechState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);

  // VAD refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const recordingStartRef = useRef<number>(0);
  const lastSoundRef = useRef<number>(0);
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

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone not supported in this browser');
      return;
    }

    try {
      const inputId = preferredInputDevice();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: inputId ? { deviceId: { exact: inputId } } : true,
      });
      streamRef.current = stream;

      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      recorder.start();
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
            }
            if (now - lastWaveformRef.current >= 120) {
              lastWaveformRef.current = now;
              analyser.getFloatTimeDomainData(floatArray);
              reportVoiceWaveform(amplitudeBuckets(floatArray));
            }
            const elapsed = now - recordingStartRef.current;
            const silenceDuration = now - lastSoundRef.current;
            if (elapsed >= minRecordingMs && silenceDuration >= silenceMs) {
              // Auto-stop
              stoppingRef.current = true;
              cleanupVad();
              // trigger stopRecording asynchronously
              void (async () => {
                try {
                  const text = (await stopRecordingInternal()).trim();
                  if (text && onTranscriptRef.current) {
                    onTranscriptRef.current(text);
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
      setError('Microphone access denied');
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
        setState('transcribing');
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;

        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        chunksRef.current = [];

        try {
          const chosen = useAppStore.getState().settings.speechLanguage;
          const result = await transcribeAudio(blob, 'recording.webm', chosen === 'auto' ? undefined : chosen);
          setState('idle');
          resolve(result.text);
        } catch (err) {
          setState('idle');
          const msg = err instanceof Error ? err.message : 'Transcription failed';
          setError(msg);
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
    isRecording: state === 'recording',
    isTranscribing: state === 'transcribing',
  };
}
