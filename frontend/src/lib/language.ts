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
