import { useEffect, useRef, useState } from 'react';
import { Languages, X } from 'lucide-react';
import { translateText } from '../../lib/api';
import { LANGUAGES, type LanguageCode } from '../../lib/language';
import { useAppStore } from '../../lib/store';

interface TranslationState {
  language: LanguageCode;
  /** null while the request is still running. */
  text: string | null;
  error: string | null;
}

// The last target is shared between messages, so translating a second reply
// does not ask for the language again.
let lastTarget: LanguageCode = 'nl';

interface Props {
  content: string;
}

/**
 * Translates one message through the server's chat model. The button sits next
 * to the read-aloud icon; picking a language shows the translation right below
 * the message.
 */
export function TranslateMessageButton({ content }: Props) {
  const selectedModel = useAppStore((s) => s.selectedModel);
  const [menuOpen, setMenuOpen] = useState(false);
  const [translation, setTranslation] = useState<TranslationState | null>(null);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  // Drop a late answer when the message unmounts (e.g. switching chats).
  useEffect(() => () => void (requestRef.current += 1), []);

  if (!content.trim()) return null;

  const translate = async (language: LanguageCode) => {
    lastTarget = language;
    setMenuOpen(false);
    const request = (requestRef.current += 1);
    setTranslation({ language, text: null, error: null });
    try {
      const result = await translateText(content, language, selectedModel || undefined);
      if (request !== requestRef.current) return;
      setTranslation({ language, text: result.text, error: null });
    } catch (err) {
      if (request !== requestRef.current) return;
      setTranslation({
        language,
        text: null,
        error: err instanceof Error ? err.message : 'Translation failed',
      });
    }
  };

  const active = translation !== null;
  const languageLabel =
    LANGUAGES.find((l) => l.code === translation?.language)?.native ?? '';

  return (
    <>
      <span ref={wrapperRef} className="relative inline-flex">
        <button
          onClick={() => setMenuOpen((open) => !open)}
          className="p-1 rounded transition-opacity cursor-pointer"
          style={{
            color: active ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
            opacity: active || menuOpen ? 1 : undefined,
          }}
          title="Translate message"
          aria-label="Translate message"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        >
          <Languages size={14} />
        </button>

        {menuOpen && (
          <div
            role="menu"
            aria-label="Translate to"
            className="absolute bottom-full left-0 mb-2 p-1 rounded-xl z-50"
            style={{
              minWidth: 170,
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
            }}
          >
            <div
              className="px-2 py-1 uppercase tracking-wider"
              style={{
                color: 'var(--color-text-tertiary)',
                fontFamily: 'var(--font-hud)',
                fontSize: 9,
              }}
            >
              Vertaal naar
            </div>
            {LANGUAGES.map((language) => {
              const selected = lastTarget === language.code;
              return (
                <button
                  key={language.code}
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => void translate(language.code)}
                  className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-xs text-left cursor-pointer transition-colors"
                  style={{
                    color: selected ? 'var(--color-accent)' : 'var(--color-text)',
                    background: selected ? 'var(--color-accent-subtle)' : 'transparent',
                    fontFamily: 'var(--font-hud)',
                  }}
                >
                  <span>{language.native}</span>
                  {selected && <span aria-hidden="true">✓</span>}
                </button>
              );
            })}
          </div>
        )}
      </span>

      {translation && (
        <div
          className="basis-full order-10 mt-1 rounded-lg px-3 py-2"
          style={{
            background: 'color-mix(in srgb, var(--color-accent) 5%, transparent)',
            border: '1px solid color-mix(in srgb, var(--color-accent) 22%, transparent)',
          }}
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <span
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: 9,
                letterSpacing: '0.22em',
                color: 'color-mix(in srgb, var(--color-accent) 65%, transparent)',
              }}
            >
              {languageLabel.toUpperCase()}
            </span>
            <button
              onClick={() => {
                requestRef.current += 1;
                setTranslation(null);
              }}
              className="p-0.5 rounded cursor-pointer"
              style={{ color: 'var(--color-text-tertiary)' }}
              title="Hide translation"
              aria-label="Hide translation"
            >
              <X size={12} />
            </button>
          </div>

          {translation.text ? (
            <div
              style={{
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontSize: 13.5,
                lineHeight: 1.6,
                color: 'var(--color-text)',
              }}
            >
              {translation.text}
            </div>
          ) : translation.error ? (
            <span role="alert" className="text-xs" style={{ color: 'var(--color-error)' }}>
              {translation.error}
            </span>
          ) : (
            <span className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
              Vertalen…
            </span>
          )}
        </div>
      )}
    </>
  );
}
