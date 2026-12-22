import { useEffect, useRef, useState } from 'react';
import type { SpeechState } from '../../hooks/useSpeech';
import { useAppStore } from '../../lib/store';
import { conversationLanguage, type LanguageCode } from '../../lib/language';

interface MicButtonProps {
  state: SpeechState;
  onClick: () => void;
  disabled?: boolean;
  reason?: 'not-enabled' | 'no-backend' | 'streaming';
  audioLevel?: number;
}

type Choice = 'auto' | LanguageCode;

const LANGUAGE_CHOICES: ReadonlyArray<{ code: Choice; label: string }> = [
  { code: 'auto', label: 'Auto (volgt audio)' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Español' },
];

/** How long the button must be held before the language menu opens. */
const LONG_PRESS_MS = 450;

export function MicButton({ state, onClick, disabled, reason, audioLevel = 0 }: MicButtonProps) {
  const [showTooltip, setShowTooltip] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const speechLanguage = useAppStore((s) => s.settings.speechLanguage ?? 'auto');
  const updateSettings = useAppStore((s) => s.updateSettings);
  const activeId = useAppStore((s) => s.activeId);
  const conversations = useAppStore((s) => s.conversations);
  const setConversationLanguage = useAppStore((s) => s.setConversationLanguage);
  const setLastReplyLanguage = useAppStore((s) => s.setLastReplyLanguage);
  const activeConversation = activeId ? conversations.find((c) => c.id === activeId) : undefined;
  // The locked language of this chat is what the mic listens in and speaks.
  const chatLanguage = conversationLanguage(activeConversation?.language, activeConversation?.messages);
  const defaultChatLanguage = useAppStore((s) => s.settings.defaultChatLanguage ?? 'auto');
  const activeLanguage: Choice =
    chatLanguage ??
    (defaultChatLanguage !== 'auto'
      ? defaultChatLanguage
      : speechLanguage === 'auto'
        ? 'auto'
        : speechLanguage);

  const timerRef = useRef<number | undefined>(undefined);
  const longPressedRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const isInactive = disabled || state === 'transcribing';
  const activeLabel =
    LANGUAGE_CHOICES.find((choice) => choice.code === activeLanguage)?.label ?? 'Auto (volgt audio)';

  const tooltipText =
    reason === 'not-enabled'
      ? 'Enable in Settings'
      : reason === 'no-backend'
        ? 'Speech backend not configured'
        : reason === 'streaming'
          ? 'Wait for response'
          : state === 'recording'
            ? 'Stop recording'
            : state === 'transcribing'
              ? 'Transcribing...'
              : `Voice input · ${activeLabel} — hold for language`;

  // Close the menu on an outside click, so it behaves like a popover.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  useEffect(
    () => () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const startPress = () => {
    // While recording, a press means "stop" — don't hijack it for the menu.
    if (isInactive || state === 'recording') return;
    longPressedRef.current = false;
    timerRef.current = window.setTimeout(() => {
      longPressedRef.current = true;
      setMenuOpen(true);
      setShowTooltip(false);
    }, LONG_PRESS_MS);
  };

  const endPress = () => {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  };

  // A long press already opened the menu, so the trailing click must not start
  // a recording as well.
  const handleClick = () => {
    if (longPressedRef.current) {
      longPressedRef.current = false;
      return;
    }
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    onClick();
  };

  const chooseLanguage = (code: Choice) => {
    if (activeId) {
      const next = code === 'auto' ? null : code;
      setConversationLanguage(activeId, next);
      setLastReplyLanguage(next);
    } else {
      updateSettings({ speechLanguage: code });
    }
    setMenuOpen(false);
  };

  return (
    <div
      ref={rootRef}
      className="relative"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <button
        onPointerDown={startPress}
        onPointerUp={endPress}
        onPointerLeave={endPress}
        onPointerCancel={endPress}
        onClick={handleClick}
        onContextMenu={(e) => e.preventDefault()}
        disabled={isInactive}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`Voice input (${activeLabel}). Hold to pick the language.`}
        className="inline-flex items-center justify-center transition-all shrink-0"
        style={{
          width: 38,
          height: 38,
          borderRadius: '50%',
          background: state === 'recording'
            ? `color-mix(in srgb, var(--color-error) ${Math.round(60 + audioLevel * 40)}%, var(--color-accent-subtle))`
            : 'var(--color-accent-subtle)',
          border: `1px solid ${
            state === 'recording'
              ? `color-mix(in srgb, var(--color-error) ${Math.round(60 + audioLevel * 40)}%, transparent)`
              : 'color-mix(in srgb, var(--color-accent) 45%, transparent)'
          }`,
          color: state === 'recording'
            ? 'var(--color-on-accent)'
            : isInactive
              ? 'var(--color-text-tertiary)'
              : 'var(--color-accent)',
          boxShadow: state === 'recording'
            ? `0 0 ${Math.round(4 + audioLevel * 12)}px ${Math.round(audioLevel * 4)}px color-mix(in srgb, var(--color-error) ${Math.round(40 + audioLevel * 60)}%, transparent)`
            : '0 0 10px -3px var(--color-accent-glow)',
          cursor: isInactive ? 'default' : 'pointer',
          opacity: isInactive ? 0.35 : 1,
          animation: state === 'recording' ? 'pulse 1.5s ease-in-out infinite' : 'none',
        }}
      >
        {state === 'transcribing' ? (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="28" strokeDashoffset="10">
              <animateTransform attributeName="transform" type="rotate" from="0 8 8" to="360 8 8" dur="1s" repeatCount="indefinite" />
            </circle>
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <path d="M5 3a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0V3z" />
            <path d="M3.5 6.5A.5.5 0 0 1 4 7v1a4 4 0 0 0 8 0V7a.5.5 0 0 1 1 0v1a5 5 0 0 1-4.5 4.975V15h3a.5.5 0 0 1 0 1h-7a.5.5 0 0 1 0-1h3v-2.025A5 5 0 0 1 3 8V7a.5.5 0 0 1 .5-.5z" />
          </svg>
        )}
      </button>

      {/* Badge: the locked chat language (NL / EN / ES) or a dot for auto. */}
      {activeLanguage === 'auto' ? (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            bottom: 1,
            right: 1,
            width: 10,
            height: 10,
            borderRadius: '50%',
            background: 'var(--color-text-tertiary)',
            border: '2px solid var(--color-input-bg)',
            pointerEvents: 'none',
          }}
        />
      ) : (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            bottom: -3,
            right: -4,
            padding: '0 3px',
            borderRadius: 4,
            background: 'var(--color-accent)',
            color: 'var(--color-on-accent)',
            fontFamily: 'var(--font-hud)',
            fontSize: 8,
            fontWeight: 700,
            letterSpacing: '0.04em',
            lineHeight: '12px',
            border: '1px solid var(--color-input-bg)',
            pointerEvents: 'none',
          }}
        >
          {activeLanguage.toUpperCase()}
        </span>
      )}

      {showTooltip && !menuOpen && (isInactive || state === 'idle') && (
        <div
          className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 px-2.5 py-1.5 rounded-lg text-xs whitespace-nowrap pointer-events-none"
          style={{
            background: 'var(--color-text)',
            color: 'var(--color-bg)',
            boxShadow: '0 2px 8px rgba(0,0,0,0.15)',
          }}
        >
          {tooltipText}
        </div>
      )}

      {menuOpen && (
        <div
          role="menu"
          aria-label="Spoken language"
          className="absolute bottom-full right-0 mb-2 p-1 rounded-xl z-50"
          style={{
            minWidth: 190,
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
          }}
        >
          <div
            className="px-2 py-1 uppercase tracking-wider"
            style={{ color: 'var(--color-text-tertiary)', fontFamily: 'var(--font-hud)', fontSize: 9 }}
          >
            Taal van deze chat
          </div>
          {LANGUAGE_CHOICES.map((choice) => {
            const active = choice.code === activeLanguage;
            return (
              <button
                key={choice.code}
                role="menuitemradio"
                aria-checked={active}
                onClick={() => chooseLanguage(choice.code)}
                className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs text-left cursor-pointer transition-colors"
                style={{
                  color: active ? 'var(--color-accent)' : 'var(--color-text)',
                  background: active ? 'var(--color-accent-subtle)' : 'transparent',
                  fontFamily: 'var(--font-hud)',
                }}
              >
                <span>{choice.label}</span>
                {active && <span aria-hidden="true">✓</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
