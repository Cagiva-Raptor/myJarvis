import type { ChatMessage } from '../types';

/**
 * Derives a small, deterministic entity map from a conversation: the files,
 * email addresses and recurring concepts that were actually discussed. The
 * Context Field panel renders this so the user can see what Jarvis is holding
 * in working memory instead of scrolling back through the transcript.
 */

export type ContextKind = 'file' | 'email' | 'event' | 'concept';

export interface ContextSnippet {
  messageId: string;
  role: 'user' | 'assistant';
  text: string;
}

export interface ContextNode {
  /** Stable id: `${kind}:${normalizedKey}`. */
  id: string;
  kind: ContextKind;
  label: string;
  /** Number of mentions across the conversation. */
  count: number;
  messageIds: string[];
  snippets: ContextSnippet[];
  firstSeen: number;
  lastSeen: number;
}

export interface ContextLink {
  a: string;
  b: string;
  weight: number;
}

export interface ContextGraph {
  nodes: ContextNode[];
  links: ContextLink[];
  counts: Record<ContextKind, number>;
}

export const EMPTY_GRAPH: ContextGraph = {
  nodes: [],
  links: [],
  counts: { file: 0, email: 0, event: 0, concept: 0 },
};

// Calendar answers arrive as readable blocks: a title line, then "Date:",
// "Calendar:" and sometimes "Location:". These helpers turn such blocks into
// event nodes so an agenda answer also shows up in the Context Field.
const EVENT_DATE_RE = /^\s*(?:date|datum)\s*:/i;
const EVENT_FIELD_RE = /^\s*(?:date|datum|calendar|agenda|location|locatie|plaats|tijd|time)\s*:/i;

function eventTitle(lines: string[], dateIndex: number): string {
  for (let i = dateIndex - 1; i >= 0 && i >= dateIndex - 4; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (EVENT_FIELD_RE.test(line)) continue;
    return line.replace(/^[\s\-\*•·>]+/, '').replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '').trim();
  }
  return '';
}

function findEvents(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!EVENT_DATE_RE.test(lines[i])) continue;
    const title = eventTitle(lines, i);
    if (title && title.length <= 90 && !isFileToken(title) && !EMAIL_RE.test(title)) {
      out.push(title);
    }
    EMAIL_RE.lastIndex = 0;
  }
  return out;
}

const STRONG_FILE_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'tsv', 'rtf',
  'md', 'txt', 'json', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'log', 'xml',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'svg', 'bmp', 'tiff',
  'mp3', 'wav', 'm4a', 'mp4', 'mov', 'webm', 'zip', 'tar', 'gz', 'epub',
  'html', 'htm',
]);

const CODE_FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'py', 'rs', 'go', 'swift', 'kt', 'java',
  'c', 'h', 'cpp', 'hpp', 'sh', 'sql', 'css', 'scss', 'rb', 'php',
]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const FILE_TOKEN_RE = /(?:[A-Za-z]:\\|\/)?(?:[\w.@~-]+\/)*[\w@~-][\w.@~-]*\.[A-Za-z][A-Za-z0-9]{0,5}\b/g;
const URL_RE = /(?:https?:\/\/|www\.)\S+/gi;
const CODE_FENCE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`]*`/g;
const MARKDOWN_LINK_RE = /\[[^\]]*\]\([^)]*\)/g;
const WORD_RE = /[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9'+#.-]{2,}/g;
const CAPITALIZED_PHRASE_RE = /\b[A-ZÀ-ÖØ-Þ][A-Za-zÀ-ÖØ-öø-ÿ0-9'+#-]{2,}(?:\s+[A-ZÀ-ÖØ-Þ][A-Za-zÀ-ÖØ-öø-ÿ0-9'+#-]{1,}){1,2}\b/g;

const STOPWORDS = new Set(
  `a about above after again against all almost also always am among an and another any anyone
  anything are around as ask asked at available back be became because become been before being
  below best better between both but by call called can cannot could day did do does doing done
  down during each early either else enough even ever every few find first for found from further
  get gets give given go going good got great had has have having he hello help her here hers
  herself him himself his how however i if in into is it its itself just keep kind know last
  least less let like little long look lot made make many may maybe me mean might mine more most
  much must my myself need needs never new next no nor not nothing now of off often on once one
  only or other others our ours ourselves out over own part per perhaps please plus put quite
  rather really said same say see seem seems several shall she should show since so some
  something sometimes still such sure take tell than thank thanks that the their theirs them
  themselves then there these they thing things think this those though through thus time to
  today together too took toward two under until up upon us use used using very via want wants
  was way we well went were what when where whether which while who whom whose why will with
  within without work would yes yet you your yours yourself yourselves
  aan al als altijd andere bij beiden dan dat de deze die dit door dus een eens eerst er geen
  gewoon haar had heb hebben heeft hem het hier hij hoe hun ik in is ja je kan kon kunnen maar
  meer met mij mijn na naar niet nog nu of om ook op ons onze over per te tegen ter toch toen
  tot tussen uit van veel voor was wat we wel werd waren wie wij zal ze zijn zo zonder zou
  kunnen maken maakt moet moeten iets niets waar waarom wanneer welke wordt worden
  wilt wil willen wordt geworden werd konden moest maak gemaakt doen doet deed zeggen zegt zei
  geven geeft gaf nemen neemt nam vinden vindt vond zoeken zoekt zoek gebruiken gebruikt gebruikte
  even graag misschien eigenlijk gewoon bedankt dank alsjeblieft oke oké top mooi fijn hallo hoi groet groeten
  jarvis openjarvis myjarvis assistent assistant gebruiker`.split(/\s+/),
);

/**
 * Calendar and mailbox chrome. Month names, weekdays, Gmail/IMAP labels and the
 * Dutch mail vocabulary that appears verbatim in fetched message bodies recur
 * often enough to rank as "concepts", yet say nothing about the subject of the
 * conversation. They are dropped before a candidate is scored.
 */
const NOISE_WORDS = new Set(
  `januari februari maart april mei juni juli augustus september oktober november december
  jan feb mrt apr jun jul aug sep sept okt nov dec
  maandag dinsdag woensdag donderdag vrijdag zaterdag zondag
  january february march april june july august september october november december
  monday tuesday wednesday thursday friday saturday sunday
  inbox inbo inboxen postvak postvakken verzonden verstuurd versturen verzend verzenden
  ontvangen ontvangt ontving afzender onderwerp bericht berichten mail mails mailtje
  mailtjes email emails bijlage bijlagen
  concept concepten prullenbak prullenbakken archief gearchiveerd archiveren archiveer
  gemarkeerd gemarkeerde markeer markeren markeert gelezen ongelezen lees lezen leest las
  verwijderd verwijderde verwijderen verwijdert
  spam ongewenst belangrijk belangrijke ster sterren label labels categorie categorieen
  melding meldingen nieuwsbrief nieuwsbrieven afmelden uitschrijven
  laat staan staat sta liet gelaten blijven blijft bleef kom komt kwam gaan gaat ging
  zet zetten zette krijgt kreeg zien ziet zag weten weet wist`.split(/\s+/),
);

function isNoiseKey(key: string): boolean {
  if (!key) return true;
  if (STOPWORDS.has(key) || NOISE_WORDS.has(key)) return true;
  // Plural/inflected label forms ("berichten", "verwijderde") are covered above;
  // a trailing dot or apostrophe never reaches here because words are cleaned.
  return false;
}

interface Mention {
  messageId: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
}

interface ConceptCandidate {
  key: string;
  display: string;
  count: number;
  userCount: number;
  score: number;
}

function normalizeId(value: string): string {
  return value.trim().toLowerCase();
}

function trimFileToken(token: string): string {
  return token.replace(/^[\s("'`[{<]+/, '').replace(/[\s)"'`,.;:!?\]}>]+$/, '');
}

function isFileToken(token: string): boolean {
  if (!token || token.length > 96) return false;
  if (/^https?:/i.test(token) || token.includes('://')) return false;
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return false;
  const ext = token.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]+$/.test(ext)) return false;
  if (STRONG_FILE_EXTENSIONS.has(ext)) return true;
  if (CODE_FILE_EXTENSIONS.has(ext) && /[\\/]/.test(token)) return true;
  return false;
}

function findFiles(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(FILE_TOKEN_RE)) {
    const token = trimFileToken(match[0]);
    if (!isFileToken(token)) continue;
    out.push(token);
  }
  return out;
}

function findEmails(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(EMAIL_RE)) {
    out.push(match[0]);
  }
  return out;
}

function stripNoise(text: string): string {
  return text
    .replace(CODE_FENCE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ')
    .replace(MARKDOWN_LINK_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(EMAIL_RE, ' ')
    .replace(FILE_TOKEN_RE, ' ');
}

function cleanWord(word: string): string {
  return word.replace(/^[.'+#-]+/, '').replace(/[.'+#-]+$/, '');
}

function pushCandidate(
  map: Map<string, { count: number; userCount: number; forms: Map<string, number> }>,
  raw: string,
  isUser: boolean,
): void {
  const key = normalizeId(raw);
  if (!key) return;
  let entry = map.get(key);
  if (!entry) {
    entry = { count: 0, userCount: 0, forms: new Map() };
    map.set(key, entry);
  }
  entry.count += 1;
  if (isUser) entry.userCount += 1;
  entry.forms.set(raw, (entry.forms.get(raw) ?? 0) + 1);
}

function bestForm(forms: Map<string, number>): string {
  let label = '';
  let best = -1;
  for (const [form, count] of forms) {
    const capitalised = /[A-ZÀ-Þ]/.test(form) ? 0.5 : 0;
    const value = count + capitalised;
    if (value > best) {
      best = value;
      label = form;
    }
  }
  return label;
}

function collectConcepts(
  mentions: Mention[],
  conceptMap: Map<string, { count: number; userCount: number; forms: Map<string, number> }>,
): void {
  for (const mention of mentions) {
    const text = stripNoise(mention.text);
    if (!text) continue;
    const isUser = mention.role === 'user';

    for (const raw of text.match(WORD_RE) ?? []) {
      const word = cleanWord(raw);
      const key = normalizeId(word);
      if (!key || /^\d+$/.test(key)) continue;
      // Hyphenated compounds ("Kubernetes-migratie") also count as their parts
      // so the topic itself is recognised, not just the compound.
      const parts = key.includes('-') ? [word, ...word.split('-')] : [word];
      for (const part of parts) {
        const partKey = normalizeId(cleanWord(part));
        if (partKey.length < 3 || isNoiseKey(partKey)) continue;
        if (/^\d+$/.test(partKey)) continue;
        pushCandidate(conceptMap, cleanWord(part), isUser);
      }
    }

    for (const raw of text.match(CAPITALIZED_PHRASE_RE) ?? []) {
      const phrase = raw.replace(/\s+/g, ' ').trim();
      const words = phrase.toLowerCase().split(' ');
      if (words.some((w) => isNoiseKey(w))) continue;
      pushCandidate(conceptMap, phrase, isUser);
    }
  }
}

function selectConcepts(
  conceptMap: Map<string, { count: number; userCount: number; forms: Map<string, number> }>,
  excluded: Set<string>,
  limit = 14,
): ConceptCandidate[] {
  const candidates: ConceptCandidate[] = [];
  for (const [key, entry] of conceptMap) {
    if (excluded.has(key)) continue;
    const isPhrase = key.includes(' ');
    // Unigrams must recur: a word said once is usually just grammar. Named
    // phrases ("Atomic Design") stay even at one mention.
    if (!isPhrase && entry.count < 2) continue;
    const base = isPhrase ? entry.count * 2.6 + 1 : entry.count;
    const userBoost = entry.userCount > 0 ? 1.35 : 1;
    const score = base * userBoost;
    candidates.push({
      key,
      display: bestForm(entry.forms),
      count: entry.count,
      userCount: entry.userCount,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.display.localeCompare(b.display));

  const chosen: ConceptCandidate[] = [];
  for (const candidate of candidates) {
    if (chosen.length >= limit) break;
    const overlaps = chosen.some(
      (c) => c.key.includes(candidate.key) || candidate.key.includes(c.key),
    );
    if (overlaps) continue;
    chosen.push(candidate);
  }
  return chosen;
}

function sentenceAround(text: string, needle: string): string {
  const lower = text.toLowerCase();
  const index = lower.indexOf(needle.toLowerCase());
  if (index === -1) return '';
  let start = index;
  while (start > 0 && !/[.!?;\n]/.test(text[start - 1])) start -= 1;
  let end = index + needle.length;
  while (end < text.length && !/[.!?;\n]/.test(text[end])) end += 1;
  let snippet = text.slice(start, end + 1).replace(/\s+/g, ' ').trim();
  if (snippet.length > 190) snippet = `${snippet.slice(0, 187).trimEnd()}…`;
  return snippet;
}

function createNode(
  kind: ContextKind,
  key: string,
  label: string,
  mentions: Mention[],
  needle: string,
): ContextNode {
  const matched = mentions.filter((m) => m.text.toLowerCase().includes(needle.toLowerCase()));
  const messageIds: string[] = [];
  const snippets: ContextSnippet[] = [];
  let firstSeen = Number.POSITIVE_INFINITY;
  let lastSeen = 0;

  for (const mention of matched) {
    if (!messageIds.includes(mention.messageId)) messageIds.push(mention.messageId);
    firstSeen = Math.min(firstSeen, mention.timestamp);
    lastSeen = Math.max(lastSeen, mention.timestamp);
    const snippet = sentenceAround(mention.text, needle);
    if (snippet && snippets.length < 3 && !snippets.some((s) => s.text === snippet)) {
      snippets.push({ messageId: mention.messageId, role: mention.role, text: snippet });
    }
  }

  // Files and emails count one mention per message; the caller overrides the
  // count for concepts (every occurrence in the transcript).
  const count = matched.length;

  return {
    id: `${kind}:${key}`,
    kind,
    label,
    count,
    messageIds,
    snippets,
    firstSeen: Number.isFinite(firstSeen) ? firstSeen : 0,
    lastSeen,
  };
}

function mentionsFor(messages: ChatMessage[]): Mention[] {
  const out: Mention[] = [];
  for (const message of messages) {
    const text = typeof message.content === 'string' ? message.content : '';
    if (!text.trim()) continue;
    out.push({
      messageId: message.id,
      role: message.role,
      text,
      timestamp: message.timestamp || 0,
    });
  }
  return out;
}

function countOccurrences(text: string, needle: string): number {
  const haystack = text.toLowerCase();
  const target = needle.toLowerCase();
  if (!target) return 0;
  let count = 0;
  let index = haystack.indexOf(target);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(target, index + target.length);
  }
  return count;
}

export function buildContextGraph(messages: ChatMessage[]): ContextGraph {
  const mentions = mentionsFor(messages);
  if (mentions.length === 0) return EMPTY_GRAPH;

  const fileForms = new Map<string, { count: number; display: string }>();
  const emailForms = new Map<string, number>();
  const eventForms = new Map<string, { count: number; display: string }>();
  const conceptMap = new Map<
    string,
    { count: number; userCount: number; forms: Map<string, number> }
  >();
  const photoMentions: Mention[] = [];

  for (const mention of mentions) {
    for (const file of findFiles(mention.text)) {
      const key = normalizeId(file);
      const entry = fileForms.get(key);
      if (entry) entry.count += 1;
      else fileForms.set(key, { count: 1, display: file });
    }
    for (const email of findEmails(mention.text)) {
      const key = normalizeId(email);
      emailForms.set(key, (emailForms.get(key) ?? 0) + 1);
    }
    for (const title of findEvents(mention.text)) {
      const key = normalizeId(title);
      const entry = eventForms.get(key);
      if (entry) entry.count += 1;
      else eventForms.set(key, { count: 1, display: title });
    }
    const images = messages.find((m) => m.id === mention.messageId)?.images;
    if (images && images.length > 0) photoMentions.push(mention);
  }

  collectConcepts(mentions, conceptMap);

  // Never repeat a file or address as a concept.
  const excluded = new Set<string>([...fileForms.keys()]);
  for (const key of emailForms.keys()) {
    excluded.add(key);
    for (const part of key.split(/[@.]/)) if (part.length > 2) excluded.add(part);
  }

  const nodes: ContextNode[] = [];

  for (const [key, entry] of fileForms) {
    const node = createNode('file', key, entry.display, mentions, entry.display);
    node.count = entry.count;
    nodes.push(node);
  }
  for (const [key, count] of emailForms) {
    const node = createNode('email', key, key, mentions, key);
    node.count = count;
    nodes.push(node);
  }
  for (const [key, entry] of eventForms) {
    const node = createNode('event', key, entry.display, mentions, entry.display);
    node.count = entry.count;
    nodes.push(node);
  }
  if (photoMentions.length > 0) {
    const node = createNode('file', 'photo-attachment', 'Photo attachment', photoMentions, '');
    node.count = photoMentions.reduce(
      (total, m) => total + (messages.find((msg) => msg.id === m.messageId)?.images?.length ?? 0),
      0,
    );
    node.messageIds = photoMentions.map((m) => m.messageId);
    node.snippets = [];
    nodes.push(node);
  }

  for (const candidate of selectConcepts(conceptMap, excluded)) {
    const matched = mentions.filter((m) =>
      m.text.toLowerCase().includes(candidate.key.toLowerCase()),
    );
    if (matched.length === 0) continue;
    const node = createNode('concept', candidate.key, candidate.display, mentions, candidate.display);
    node.count = mentions.reduce(
      (total, m) => total + countOccurrences(m.text, candidate.display),
      0,
    );
    node.snippets = node.snippets.slice(0, 2);
    nodes.push(node);
  }

  nodes.sort((a, b) => {
    const order: Record<ContextKind, number> = { file: 0, email: 1, event: 2, concept: 3 };
    return order[a.kind] - order[b.kind] || b.count - a.count || a.label.localeCompare(b.label);
  });

  // Co-occurrence: entities that show up in the same message are related.
  const visible = new Set(nodes.map((n) => n.id));
  const pairs = new Map<string, number>();
  for (const message of messages) {
    const text = (message.content ?? '').toLowerCase();
    if (!text) continue;
    const hits = nodes
      .filter((node) => {
        if (!visible.has(node.id)) return false;
        if (node.kind === 'concept') return text.includes(node.label.toLowerCase());
        if (node.id === 'file:photo-attachment') return false;
        return text.includes(node.label.toLowerCase());
      })
      .map((node) => node.id);
    for (let i = 0; i < hits.length; i += 1) {
      for (let j = i + 1; j < hits.length; j += 1) {
        const key = hits[i] < hits[j] ? `${hits[i]}|${hits[j]}` : `${hits[j]}|${hits[i]}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
  }

  const links: ContextLink[] = [...pairs.entries()]
    .map(([key, weight]) => {
      const [a, b] = key.split('|');
      return { a, b, weight };
    })
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 18);

  return {
    nodes,
    links,
    counts: {
      file: nodes.filter((n) => n.kind === 'file').length,
      email: nodes.filter((n) => n.kind === 'email').length,
      event: nodes.filter((n) => n.kind === 'event').length,
      concept: nodes.filter((n) => n.kind === 'concept').length,
    },
  };
}
