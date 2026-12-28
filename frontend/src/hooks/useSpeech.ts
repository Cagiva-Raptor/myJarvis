import { useState, useCallback, useRef, useEffect } from 'react';
import { transcribeAudio, fetchSpeechHealth, tryInstantCommand, isTauri } from '../lib/api';
import { hotwordsFor } from '../lib/stt-hotwords';
import { isLocalCommand } from '../lib/local-commands';
import { toast } from 'sonner';
import { useAppStore } from '../lib/store';
import { useTtsStore } from '../lib/tts';
import {
  amplitudeBuckets,
  reportVoiceState,
  reportVoiceWaveform,
} from '../lib/voice-signals';
import { preferredInputDevice, preferredInputLabel } from '../lib/audio-devices';
import { conversationLanguage, normalizeLanguage, type LanguageCode } from '../lib/language';

export type SpeechState = 'idle' | 'recording' | 'transcribing';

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
  /** Open mike: continuously listen and auto-send. */
  openMike?: boolean;
}

export function useSpeech(options?: UseSpeechOptions) {
  const autoStopOnSilence = options?.autoStopOnSilence ?? false;
  const silenceMs = options?.silenceMs ?? 1500;
  const minRecordingMs = options?.minRecordingMs ?? 600;
  const openMike = options?.openMike ?? false;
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
  const [audioLevel, setAudioLevel] = useState<number>(0);
  const [available, setAvailable] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const recordingActiveRef = useRef(false);

  // VAD refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const vadTimerRef = useRef<number | null>(null);
  const vadRunningRef = useRef(false);
  const recordingStartRef = useRef<number>(0);
  const lastSoundRef = useRef<number>(0);
  const hasSpokenRef = useRef<boolean>(false);
  const lastLanguageRef = useRef<string | null>(null);
  const stoppingRef = useRef(false);
  const lastWaveformRef = useRef<number>(0);

  useEffect(() => {
    useAppStore.getState().setVoiceState(state);
    if (state !== 'recording') setAudioLevel(0);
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
    vadRunningRef.current = false;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (vadTimerRef.current !== null) {
      clearTimeout(vadTimerRef.current);
      vadTimerRef.current = null;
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

  const openMikeRef = useRef(openMike);
  useEffect(() => {
    openMikeRef.current = openMike;
  }, [openMike]);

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
      // Shared silence detector for both browser (AnalyserNode) and desktop
      // (native Rust capture polled via `audio_level`).
      const startVadLoop = (
        read: () =>
          | Promise<{ rms: number; waveform?: Float32Array }>
          | { rms: number; waveform?: Float32Array },
        schedule: (fn: () => void) => void,
        threshold: number | (() => number) = 0.015,
      ) => {
        vadRunningRef.current = true;
        const loop = async () => {
          if (!vadRunningRef.current || stoppingRef.current || !recordingActiveRef.current) {
            return;
          }
          let reading: { rms: number; waveform?: Float32Array } = { rms: 0 };
          try {
            reading = await read();
          } catch {
            // A failed level read is treated as silence.
          }
          if (!vadRunningRef.current || stoppingRef.current || !recordingActiveRef.current) {
            return;
          }
          const now = Date.now();
          const rms = reading.rms;
          const gate = typeof threshold === 'function' ? threshold() : threshold;
          // Update audio level for UI color intensity (0-1).
          setAudioLevel(Math.min(1, rms * 5));
          if (rms > gate) {
            lastSoundRef.current = now;
            hasSpokenRef.current = true;
          }
          if (reading.waveform && now - lastWaveformRef.current >= 120) {
            lastWaveformRef.current = now;
            reportVoiceWaveform(amplitudeBuckets(reading.waveform));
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
            vadRunningRef.current = false;
            stoppingRef.current = true;
            cleanupVad();
            // trigger stopRecording asynchronously
            void (async () => {
              try {
                const text = (await stopRecordingInternal()).trim();
                if (text && onTranscriptRef.current) {
                  onTranscriptRef.current(text, lastLanguageRef.current);
                }
                // Open mike: restart recording after sending.
                if (openMikeRef.current) {
                  stoppingRef.current = false;
                  await new Promise((r) => setTimeout(r, 500));
                  await startRecording();
                }
              } catch {
                // error captured in useSpeech
              }
            })();
            return;
          }
          schedule(() => {
            void loop();
          });
        };
        schedule(() => {
          void loop();
        });
      };

      let inputId = preferredInputDevice();
      if (inputId && navigator.mediaDevices.enumerateDevices) {
        // A saved microphone that is no longer connected makes getUserMedia fail
        // slowly. Check first and fall back to the system default at once.
        const present = (await navigator.mediaDevices.enumerateDevices()).some(
          (d) => d.kind === 'audioinput' && d.deviceId === inputId,
        );
        if (!present) {
          inputId = '';
          try {
            localStorage.removeItem('myjarvis-audio-input');
          } catch {
            /* ignore */
          }
        }
      }
      if (isTauri()) {
        // Desktop app: the macOS WebView delivered silent audio, so record
        // natively in Rust (CoreAudio) instead of getUserMedia.
        const { invoke } = await import('@tauri-apps/api/core');
        const wanted = preferredInputLabel();
        await invoke('audio_start_recording', { deviceName: wanted || null });
        mediaRecorderRef.current = null;
        recordingActiveRef.current = true;
        setState('recording');
        recordingStartRef.current = Date.now();
        lastSoundRef.current = Date.now();
        if (autoStopOnSilence) {
          // Raw CoreAudio input has no browser noise suppression, so track
          // the ambient level and treat only clearly louder sound as speech.
          let noiseFloor = 0;
          startVadLoop(
            async () => {
              const rms = await invoke<number>('audio_level');
              if (rms > 0) {
                noiseFloor = noiseFloor > 0 ? Math.min(noiseFloor, rms) : rms;
              }
              return { rms };
            },
            (fn) => {
              vadTimerRef.current = window.setTimeout(fn, 100);
            },
            () => Math.max(0.015, noiseFloor * 2),
          );
        }
        return;
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: inputId ? { deviceId: { exact: inputId } } : true,
        });
      } catch (e) {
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

      {
        // Browser: webm/opus is the best supported container.
        const mimeCandidates = [
          'audio/webm;codecs=opus',
          'audio/webm',
          'audio/mp4',
          'audio/mp4;codecs=mp4a.40.2',
        ];
        const mimeType =
          typeof MediaRecorder.isTypeSupported === 'function'
            ? mimeCandidates.find((t) => MediaRecorder.isTypeSupported(t))
            : undefined;
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
        recorder.onerror = (ev) => {
        };
        chunksRef.current = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunksRef.current.push(e.data);
        };
        recorder.start(100);
        mediaRecorderRef.current = recorder;
        recordingActiveRef.current = true;
        setState('recording');
        recordingStartRef.current = Date.now();
        lastSoundRef.current = Date.now();
      }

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
          startVadLoop(
            () => {
              analyser.getByteTimeDomainData(dataArray);
              let sum = 0;
              for (let i = 0; i < dataArray.length; i++) {
                const v = (dataArray[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / dataArray.length);
              analyser.getFloatTimeDomainData(floatArray);
              return { rms, waveform: floatArray };
            },
            (fn) => {
              rafRef.current = requestAnimationFrame(fn);
            },
          );
        } catch {
          // VAD unavailable — fall back to manual stop
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      setError('Microfoonfout: ' + msg);
      setState('idle');
    }
  }, [autoStopOnSilence, silenceMs, minRecordingMs, cleanupVad]);

  // Shared tail of a recording: turn the audio blob into text.
  const finishWithBlob = useCallback(async (blob: Blob, ext: string, elapsed: number): Promise<string> => {
    // A double-click or very short press has no speech. Do not send it to
    // Whisper, because silence can be turned into a fake transcript.
    if (elapsed < 200) {
      setState('idle');
      return '';
    }
    if (blob.size < 256) {
      setState('idle');
      setError('Geen audio opgenomen. Controleer de microfoon.');
      return '';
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
      const result = await transcribeAudio(blob, `recording.${ext}`, hint, hotwordsFor(hint));
      lastLanguageRef.current = normalizeLanguage(result.language) ?? hint ?? null;
      useAppStore.getState().addSttTrace({
        id: `${Date.now()}`,
        time: Date.now(),
        hint: hint ?? null,
        detectedLanguage: result.language ?? null,
        rawText: result.text,
        cyrillic: /[\u0400-\u04ff]/.test(result.text),
        durationSeconds: result.duration_seconds,
      });
      if (!skipInstantCommandsRef.current && !isLocalCommand(result.text)) {
        // Short commands like "scroll down" or "open Safari" run without a model.
        const instant = await tryInstantCommand(result.text);
        if (instant.matched) {
          useAppStore.getState().patchLastSttTrace({ instant: true });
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
          return '';
        }
      }
      setState('idle');
      return result.text;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Transcription failed';
      setState('idle');
      setError(msg);
      toast.error(msg);
      throw err;
    }
  }, []);

  // Internal stop that resolves with text (mirrors stopRecording)
  const stopRecordingInternal = useCallback(async (): Promise<string> => {
    recordingActiveRef.current = false;
    // Desktop app: finish the Web Audio PCM capture and encode it as WAV.
    if (isTauri()) {
      const elapsed = Date.now() - recordingStartRef.current;
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const bytes = await invoke<number[]>('audio_stop_recording');
        const audioBytes = new Uint8Array(bytes);
        if (elapsed < 200 || audioBytes.length < 256) {
          setState('idle');
          return '';
        }
        const blob = new Blob([audioBytes], { type: 'audio/wav' });
        return await finishWithBlob(blob, 'wav', elapsed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setState('idle');
        setError(msg);
        toast.error(msg, { duration: 8000 });
        throw err;
      }
    }

    return new Promise((resolve, reject) => {
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== 'recording') {
        reject(new Error('Not recording'));
        return;
      }

      recorder.onstop = async () => {
        const stream = streamRef.current;
        if (stream) {
          // Always close the stream fully so the OS recording indicator turns off.
          stream.getTracks().forEach((track) => track.stop());
        }
        streamRef.current = null;

        const elapsed = Date.now() - recordingStartRef.current;
        const blob = new Blob(chunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        chunksRef.current = [];
        const recType = (recorder.mimeType || '').toLowerCase();
        const ext = recType.includes('mp4') ? 'mp4' : recType.includes('ogg') ? 'ogg' : 'webm';
        try {
          resolve(await finishWithBlob(blob, ext, elapsed));
        } catch (err) {
          reject(err);
        }
      };

      recorder.stop();
    });
  }, [finishWithBlob]);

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
    audioLevel,
  };
}