import { useEffect, useRef } from 'react';
import { useAppStore } from '../lib/store';

/**
 * Minimal wake-phrase listener. Off by default (settings.wakePhraseEnabled).
 * When the phrase "jarvis" is heard, dispatches a CustomEvent
 * 'myjarvis-wake' so the app can start recording. Uses the browser
 * SpeechRecognition API when available; no-op otherwise.
 */
export function useWakePhrase() {
  const enabled = useAppStore((s) => s.settings.wakePhraseEnabled);
  const recognitionRef = useRef<any>(null);

  useEffect(() => {
    if (!enabled) return;
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.onresult = (event: any) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = (event.results[i][0].transcript || '').toLowerCase();
        if (transcript.includes('jarvis')) {
          window.dispatchEvent(new CustomEvent('myjarvis-wake'));
        }
      }
    };
    rec.onerror = () => {};
    try { rec.start(); } catch {}
    recognitionRef.current = rec;
    return () => {
      try { rec.stop(); } catch {}
      recognitionRef.current = null;
    };
  }, [enabled]);
}