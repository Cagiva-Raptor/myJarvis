import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Volume2, Square } from 'lucide-react';
import { useTts } from '../../hooks/useTts';
import { useAppStore } from '../../lib/store';
import { useTtsStore } from '../../lib/tts';
import { detectLanguage, languageLabel, type LanguageCode } from '../../lib/language';
import { fetchTtsEngines, type TtsEngine } from '../../lib/api';

const ENGINE_NAMES: Record<string, string> = {
  local: 'Supertonic',
  libra: 'Libra TTS',
  pocket_tts: 'Pocket TTS',
  openai_tts: 'OpenAI TTS',
  piper: 'Piper',
  cartesia: 'Cartesia',
  neutts: 'NeuTTS',
  lfm3_tts: 'LFM3-Omni',
};

const ENGINE_DEFAULT_VOICES: Record<string, string> = {
  local: 'M1',
  libra: 'nina',
  pocket_tts: 'daan',
  openai_tts: 'onyx',
  piper: 'nl_BE-nathalie-medium',
  cartesia: 'a0e99841-438c-4a64-b679-ae501e7d6091',
  neutts: 'amelia',
  lfm3_tts: 'female',
};

const CARTESIA_DEFAULT_VOICE = 'a0e99841-438c-4a64-b679-ae501e7d6091';

function ttsVoiceLabel(id: string): string {
  if (id === CARTESIA_DEFAULT_VOICE) return 'British Butler (default)';
  const match = /^([MF])(\d)$/.exec(id);
  if (!match) return id;
  return `${id} (${match[1] === 'M' ? 'male' : 'female'})`;
}

// Every message mounts a read-aloud button; share one engine-list request.
let enginesCache: TtsEngine[] = [];
let enginesRequest: Promise<TtsEngine[]> | null = null;

function useTtsEngines(): TtsEngine[] {
  const [engines, setEngines] = useState<TtsEngine[]>(() => enginesCache);

  useEffect(() => {
    if (enginesCache.length > 0) {
      setEngines(enginesCache);
      return;
    }
    let alive = true;
    if (!enginesRequest) {
      enginesRequest = fetchTtsEngines()
        .then((list) => {
          enginesCache = list;
          return list;
        })
        .catch(() => {
          enginesRequest = null;
          return [];
        });
    }
    void enginesRequest.then((list) => {
      if (alive) setEngines(list);
    });
    return () => {
      alive = false;
    };
  }, []);

  return engines;
}

interface Props {
  messageId: string;
  content: string;
  /** Language to speak in; defaults to the language detected from the text. */
  language?: LanguageCode | null;
  /** Show the language name in front of the voice summary. */
  showLanguage?: boolean;
  /** Keep the button visible even when voice output is off or TTS is unavailable. */
  alwaysVisible?: boolean;
}

/** Reads one assistant message aloud through the server's TTS backend. */
export function SpeakMessageButton({
  messageId,
  content,
  language: languageOverride,
  showLanguage = false,
  alwaysVisible = false,
}: Props) {
  const navigate = useNavigate();
  const settings = useAppStore((s) => s.settings);
  const voiceOutputEnabled = settings.voiceOutputEnabled;
  const voiceIds = settings.voiceIds;
  const { speak, stop, speakingId, available, state, error, errorId } = useTts();
  const health = useTtsStore((s) => s.health);
  const engines = useTtsEngines();

  // Speak a message with the voice configured for its own language, so a
  // Spanish reply does not come out with an English voice.
  const language = languageOverride !== undefined ? languageOverride : detectLanguage(content);
  const voiceId = language ? voiceIds?.[language] : undefined;

  // Show which engine and voice the button will use for this message.
  const chosenEngine = language ? settings.voiceEngines?.[language] : undefined;
  const chosenUsable = !!chosenEngine && settings.voiceEnginesEnabled?.[chosenEngine] !== false;
  const fallbackEngine = health?.backend || '';
  const engineId = (chosenUsable ? chosenEngine : undefined) || fallbackEngine;
  const engineInfo = engineId ? engines.find((engine) => engine.id === engineId) : undefined;
  let expectedVoice = voiceId || '';
  if (!expectedVoice && engineId) {
    if (engineId === fallbackEngine && health?.voice_id) {
      expectedVoice = health.voice_id;
    } else {
      expectedVoice = engineInfo?.default_voice || ENGINE_DEFAULT_VOICES[engineId] || '';
    }
  }
  const voiceSummary = engineId
    ? `${ENGINE_NAMES[engineId] ?? engineId} · ${
        expectedVoice
          ? engineInfo?.voice_names?.[expectedVoice] ?? ttsVoiceLabel(expectedVoice)
          : 'default voice'
      }`
    : null;

  const buttonSummary = showLanguage
    ? voiceSummary
      ? `${languageLabel(language ?? null)} · ${voiceSummary}`
      : languageLabel(language ?? null)
    : voiceSummary;

  if (!alwaysVisible && (!voiceOutputEnabled || !available)) return null;

  // Playback is global, so this button reflects the shared utterance only when
  // that utterance is this message.
  const isMine = speakingId === messageId;
  const busy = isMine && (state === 'loading' || state === 'speaking');
  const messageError = errorId === messageId ? error : null;

  return (
    <>
      <button
        onClick={() =>
          busy ? stop() : speak(messageId, content, { voiceId, language: language ?? undefined })
        }
        className="p-1 rounded transition-opacity cursor-pointer opacity-100"
        style={{
          color: busy ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
          opacity: busy ? 1 : undefined,
        }}
        title={
          messageError ||
          (isMine && state === 'loading'
            ? 'Synthesizing...'
            : isMine && state === 'speaking'
              ? 'Stop'
              : buttonSummary
                ? `Read aloud with ${buttonSummary}`
                : 'Read aloud')
        }
        aria-label={busy ? 'Stop reading message' : 'Read message aloud'}
      >
        {busy ? <Square size={14} /> : <Volume2 size={14} />}
      </button>
      {buttonSummary && (
        <button
          type="button"
          onClick={() => navigate('/settings#speech')}
          className="text-[11px] truncate cursor-pointer"
          style={{ color: 'var(--color-text-tertiary)', maxWidth: 220, background: 'transparent', border: 'none', padding: 0 }}
          title={`Speech settings — ${buttonSummary}`}
        >
          {buttonSummary}
        </button>
      )}
      {messageError && (
        <span role="alert" className="text-xs" style={{ color: 'var(--color-error)' }}>
          {messageError}
        </span>
      )}
    </>
  );
}
