// Woorden die de spraakherkenning moet verwachten, per taal. Alleen voor de
// taal waarvoor ze getest zijn: op Engels verslechterden ze de herkenning.
const HOTWORDS: Record<string, string> = {
  nl: 'YouTube, Safari, Google, Spotify, Mail, Agenda, instellingen, dashboard, scroll omlaag, scroll omhoog',
};

export function hotwordsFor(language?: string): string | undefined {
  return language ? HOTWORDS[language] : undefined;
}
