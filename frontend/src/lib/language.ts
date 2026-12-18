/**
 * Small language layer for the chat: detects Dutch/English/Spanish from a
 * message, so a reply can be forced into the same language and spoken with a
 * matching voice. Heuristic on purpose — no model, no network, no dependency.
 */

export type LanguageCode = 'nl' | 'en' | 'es';

export const LANGUAGES: ReadonlyArray<{
  code: LanguageCode;
  label: string;
  native: string;
}> = [
  { code: 'nl', label: 'Dutch', native: 'Nederlands' },
  { code: 'en', label: 'English', native: 'English' },
  { code: 'es', label: 'Spanish', native: 'Español' },
];

const STOPWORDS: Record<LanguageCode, Set<string>> = {
  nl: new Set([
    'de', 'het', 'een', 'en', 'van', 'ik', 'je', 'jij', 'wij', 'we', 'is', 'zijn',
    'was', 'waren', 'niet', 'geen', 'wat', 'wie', 'waar', 'wanneer', 'waarom',
    'hoe', 'kan', 'kun', 'kunt', 'wil', 'wilt', 'moet', 'mag', 'heb', 'hebt',
    'heeft', 'heb', 'met', 'voor', 'naar', 'bij', 'uit', 'dat', 'die', 'dit',
    'deze', 'mijn', 'jouw', 'ons', 'onze', 'graag', 'ook', 'maar', 'als', 'dan',
    'om', 'er', 'nog', 'wel', 'geef', 'vertel', 'zoek', 'maak', 'even', 'goed',
  ]),
  en: new Set([
    'the', 'a', 'an', 'and', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be',
    'been', 'i', 'you', 'we', 'they', 'he', 'she', 'it', 'my', 'your', 'our',
    'their', 'this', 'that', 'these', 'those', 'what', 'who', 'where', 'when',
    'why', 'how', 'can', 'could', 'would', 'should', 'will', 'do', 'does', 'did',
    'have', 'has', 'had', 'with', 'for', 'from', 'about', 'please', 'tell',
    'give', 'show', 'make', 'there', 'here', 'not', 'but', 'or', 'if', 'then',
  ]),
  es: new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'y', 'de', 'del',
    'que', 'en', 'es', 'son', 'era', 'fue', 'yo', 'tú', 'tu', 'usted', 'nosotros',
    'ellos', 'mi', 'mis', 'su', 'sus', 'este', 'esta', 'estos', 'estas', 'eso',
    'qué', 'quien', 'quién', 'dónde', 'cuándo', 'por', 'para', 'con', 'sin',
    'como', 'cómo', 'puedes', 'puede', 'quiero', 'dame', 'dime', 'muestra',
    'haz', 'porque', 'pero', 'también', 'muy', 'más', 'no', 'sí', 'hola',
  ]),
};

export function replyInstruction(code: LanguageCode): string {
  switch (code) {
    case 'nl':
      return 'Antwoord in het Nederlands.';
    case 'en':
      return 'Answer in English.';
    case 'es':
      return 'Responde en español.';
  }
}

/** Map a language code or name from Whisper (e.g. "nl", "en-US") to a known code. */
export function normalizeLanguage(value: string | null | undefined): LanguageCode | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (v === 'nl' || v.startsWith('nl-') || v === 'dutch' || v === 'nederlands') return 'nl';
  if (v === 'en' || v.startsWith('en-') || v === 'english' || v === 'engels') return 'en';
  if (v === 'es' || v.startsWith('es-') || v === 'spanish' || v === 'español' || v === 'spaans') return 'es';
  return null;
}

/**
 * Language a chat already uses: the stored value, or detected from the
 * earlier user messages so older chats get it too.
 */
export function conversationLanguage(
  stored: string | null | undefined,
  messages: ReadonlyArray<{ role: string; content: string }> | null | undefined,
): LanguageCode | null {
  const known = normalizeLanguage(stored);
  if (known) return known;
  if (!messages) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const lang = detectLanguage(m.content);
    if (lang) return lang;
  }
  return null;
}

const SWITCH_TARGET_NAMES: Record<string, LanguageCode> = {
  dutch: 'nl', nederlands: 'nl', nederlandse: 'nl',
  english: 'en', engels: 'en',
  spanish: 'es', español: 'es', espanol: 'es', spaans: 'es',
};

/**
 * Recognise a short spoken or typed command that switches the chat language,
 * like "switch to Dutch" or "wissel naar Engels". Returns null for anything
 * that is not such a command.
 */
export function parseLanguageSwitchCommand(text: string): LanguageCode | null {
  const cleaned = text.trim().toLowerCase().replace(/[.!?,;:]+$/g, '');
  if (!cleaned || cleaned.split(/\s+/).length > 6) return null;
  const patterns = [
    /^(?:switch|change|set|go)\s+(?:the\s+)?(?:language\s+)?to\s+(?:the\s+)?(.+)$/,
    /^(?:speak|talk|reply|answer|respond|write)\s+(?:in\s+|to\s+)?(?:the\s+)?(.+)$/,
    /^(?:use|language)\s+(?:the\s+)?(.+)$/,
    /^(?:wissel|schakel|ga|verander|zet)\s+(?:de\s+taal\s+)?(?:naar|op)\s+(?:het\s+)?(.+)$/,
    /^(?:spreek|praat|antwoord|reageer|schrijf)\s+(?:in\s+)?(?:het\s+)?(.+)$/,
    /^(?:gebruik|taal)\s+(?:het\s+)?(.+)$/,
    /^(?:cambia|habla|responde|escribe)\s+(?:el\s+idioma\s+)?(?:a\s+|en\s+)?(.+)$/,
  ];
  for (const re of patterns) {
    const match = re.exec(cleaned);
    if (!match) continue;
    const target = match[1].trim();
    const code = SWITCH_TARGET_NAMES[target] ?? normalizeLanguage(target);
    if (code) return code;
  }
  return null;
}

/** Short confirmation in the new chat language. */
export function languageSwitchReply(code: LanguageCode): string {
  switch (code) {
    case 'nl':
      return 'De taal van deze chat staat nu op Nederlands.';
    case 'en':
      return 'The language of this chat is now English.';
    case 'es':
      return 'El idioma de este chat es ahora español.';
  }
}

export function languageLabel(code: LanguageCode | null | undefined): string {
  return LANGUAGES.find((l) => l.code === code)?.native ?? 'Auto';
}

/**
 * Returns the most likely language, or null when the text is too short or
 * ambiguous. Two matching stop words are required, so a single shared word
 * ("is", "no") never flips the language.
 */
export function detectLanguage(text: string): LanguageCode | null {
  if (!text) return null;

  // Characters that are decisive on their own.
  if (/[¿¡ñ]/.test(text)) return 'es';
  if (/ij/i.test(text)) return 'nl';

  const words = text.toLowerCase().match(/[a-zà-öø-ÿ]+/gi) ?? [];
  if (words.length === 0) return null;

  const scores: Record<LanguageCode, number> = { nl: 0, en: 0, es: 0 };
  for (const word of words) {
    for (const code of ['nl', 'en', 'es'] as const) {
      if (STOPWORDS[code].has(word)) scores[code] += 1;
    }
  }

  const ranked = (Object.entries(scores) as Array<[LanguageCode, number]>)
    .sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = ranked[0];
  const runnerUp = ranked[1][1];

  if (bestScore < 2) return null;
  if (bestScore === runnerUp) return null;
  return best;
}
