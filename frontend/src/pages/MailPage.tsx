import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Paperclip, RefreshCw, Reply, Search, Send, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  downloadMailAttachment,
  fetchInbox,
  fetchInboxMessage,
  fetchMailAttachments,
  inboxReply,
  inboxAction,
  inboxUnsubscribe,
  inboxUnsubscribeInfo,
  refreshInbox,
  type InboxMail,
  type InboxMessage,
  type InboxQuery,
  type InboxSnapshot,
} from '../lib/api';
import { useAppStore } from '../lib/store';

/**
 * Inbox — the catalogued unread mail with its triage (category, priority,
 * whether an answer is still expected).
 *
 * Two drop targets live in the bottom-right corner: the Archive planet moves a
 * mail out of the inbox while keeping it, and the Black hole deletes it (it
 * lands in Trash, so it stays recoverable). Advertisements offer an
 * unsubscribe button, but only when the mail carries a trustworthy link.
 */

import { useTouchDrag, type DropTarget, type TouchDragState } from '../hooks/useTouchDrag';
type InboxRow = InboxMail & { accountEmail: string };

const CATEGORY_META: Record<
  string,
  { label: string; color: string; background: string }
> = {
  reclame: {
    label: 'Reclame',
    color: 'var(--color-accent-amber)',
    background: 'var(--color-accent-amber-subtle)',
  },
  nieuwsbrief: {
    label: 'Nieuwsbrief',
    color: 'var(--color-accent-purple)',
    background: 'var(--color-accent-purple-subtle)',
  },
  notificatie: {
    label: 'Notificatie',
    color: 'var(--color-text-secondary)',
    background: 'var(--color-bg-tertiary)',
  },
  factuur: {
    label: 'Factuur',
    color: 'var(--color-error)',
    background: 'color-mix(in srgb, var(--color-error) 10%, transparent)',
  },
  persoonlijk: {
    label: 'Persoonlijk',
    color: 'var(--color-accent)',
    background: 'var(--color-accent-subtle)',
  },
};

const PRIORITY_COLOR: Record<string, string> = {
  hoog: 'var(--color-error)',
  normaal: 'var(--color-accent-amber)',
  laag: 'var(--color-text-tertiary)',
};

function senderLabel(mail: InboxMail): string {
  const name = (mail.sender || '').split('<')[0].trim().replace(/^"|"$/g, '');
  return name || mail.sender_addr || 'Onbekende afzender';
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Fancy envelope glyph, used for the drag image and the floating envelope.
 * It is an SVG string so the same drawing works for the HTML5 drag image
 * (which needs real DOM markup) and inside React.
 */
function envelopeSvg(size: number, uid: string): string {
  const body = `env-body-${uid}`;
  const flap = `env-flap-${uid}`;
  const glow = `env-glow-${uid}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 48 48" fill="none">
  <defs>
    <linearGradient id="${body}" x1="6" y1="8" x2="42" y2="42" gradientUnits="userSpaceOnUse">
      <stop stop-color="#22d3ee"/><stop offset="0.5" stop-color="#3b82f6"/><stop offset="1" stop-color="#a855f7"/>
    </linearGradient>
    <linearGradient id="${flap}" x1="10" y1="12" x2="38" y2="30" gradientUnits="userSpaceOnUse">
      <stop stop-color="#fde68a"/><stop offset="1" stop-color="#f59e0b"/>
    </linearGradient>
    <filter id="${glow}" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="2.4" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>
  <rect x="5" y="11" width="38" height="27" rx="6" fill="url(#${body})" filter="url(#${glow})"/>
  <rect x="5.75" y="11.75" width="36.5" height="25.5" rx="5.25" stroke="#e0f2fe" stroke-opacity="0.55" stroke-width="1.5"/>
  <path d="M7 14.5 24 27 41 14.5" stroke="#0b1220" stroke-opacity="0.55" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M8 35 19.5 24M40 35 28.5 24" stroke="#0b1220" stroke-opacity="0.3" stroke-width="1.8" stroke-linecap="round"/>

</svg>`;
}

function EnvelopeGlyph({ size }: { size: number }) {
  return (
    <span
      aria-hidden="true"
      style={{ display: 'block', width: size, height: size }}
      dangerouslySetInnerHTML={{ __html: envelopeSvg(size, 'row') }}
    />
  );
}

function sanitizeMailHtml(html: string, showLinks: boolean): string {
  if (!html) return '';
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  // Remove dangerous / macro elements.
  ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button',
   'textarea', 'select', 'meta', 'base', 'link', 'noscript', 'template'].forEach(
    (tag) => {
      doc.querySelectorAll(tag).forEach((el) => el.remove());
    },
  );
  doc.querySelectorAll('*').forEach((el) => {
    // Strip event handlers (macros).
    Array.from(el.attributes).forEach((attr) => {
      if (attr.name.toLowerCase().startsWith('on')) el.removeAttribute(attr.name);
      const n = attr.name.toLowerCase();
      if (n === 'color' || n === 'bgcolor') el.removeAttribute(attr.name);
    });
    // Links: only keep href when Show links is on.
    if (el.hasAttribute('href')) {
      if (!showLinks) {
        el.removeAttribute('href');
        el.removeAttribute('target');
        el.removeAttribute('rel');
      } else {
        const href = el.getAttribute('href') || '';
        if (!/^https?:\/\//i.test(href) && !/^mailto:/i.test(href)) {
          el.removeAttribute('href');
        }
      }
    }
    // Images: standard image data, and remote images go through the server
    // proxy. The page's CSP allows only same-origin images, so a direct link
    // would be blocked.
    if (el.hasAttribute('src')) {
      const raw = (el.getAttribute('src') || '').trim();
      const src = raw.startsWith('//') ? `https:${raw}` : raw;
      const isImg = el.tagName.toLowerCase() === 'img';
      if (isImg) {
        // Drop 1x1 tracking pixels: nothing to show, and it would only tell
        // the sender that the mail was opened.
        const w = el.getAttribute('width');
        const h = el.getAttribute('height');
        if (w === '1' && h === '1') {
          el.remove();
          return;
        }
        const remote = /^https?:\/\//i.test(src);
        const inline = /^data:image\/(webp|jpeg|jpg|png|gif)/i.test(src);
        if (remote) {
          el.setAttribute(
            'src',
            `/v1/mailbox/image?url=${encodeURIComponent(src)}`,
          );
        } else if (!inline) {
          el.removeAttribute('src');
        }
        el.removeAttribute('srcset');
      } else {
        el.removeAttribute('src');
      }
    }
    // Drop dangerous style, and strip colour/background so the mail text
    // always uses the app's readable colour on a dark background.
    if (el.hasAttribute('style')) {
      const style = el.getAttribute('style') || '';
      if (/javascript:|expression\(|url\(/i.test(style)) {
        el.removeAttribute('style');
      } else {
        const cleaned = style
          .split(';')
          .map((decl) => decl.trim())
          .filter((decl) => {
            const prop = decl.split(':')[0]?.trim().toLowerCase() || '';
            return (
              prop !== 'color' &&
              prop !== 'background' &&
              prop !== 'background-color' &&
              prop !== 'background-image'
            );
          })
          .join('; ')
          .trim();
        if (cleaned) {
          el.setAttribute('style', cleaned.endsWith(';') ? cleaned : cleaned + ';');
        } else {
          el.removeAttribute('style');
        }
      }
    }
    // Remove javascript: in any attribute.
    Array.from(el.attributes).forEach((attr) => {
      const v = attr.value || '';
      if (/javascript:/i.test(v)) el.removeAttribute(attr.name);
    });
  });
  return doc.body.innerHTML;
}

function mailBodyText(message: InboxMessage | null): string {
  if (!message) return '';
  if (message.body && message.body.trim()) return message.body.trim();
  if (message.body_html) {
    const doc = new DOMParser().parseFromString(message.body_html, 'text/html');
    return (doc.body.textContent || '').trim();
  }
  return '';
}

export function MailPage() {
  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [activeAccount, setActiveAccount] = useState<string>('all');
  const [dragItem, setDragItem] = useState<InboxRow | null>(null);
  // Touch drag: iOS (Safari en de WKWebView in de iOS-app) kent geen HTML5
  // drag-and-drop met de vinger. Daarom sleept een lange tik de mail zelf.
  const [touchDrag, setTouchDrag] = useState<TouchDragState<InboxRow> | null>(null);
  const [hover, setHover] = useState<DropTarget | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [unsubBusy, setUnsubBusy] = useState<string | null>(null);
  const [openMail, setOpenMail] = useState<InboxRow | null>(null);
  const [openMessage, setOpenMessage] = useState<InboxMessage | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [askText, setAskText] = useState('');
  const [replyText, setReplyText] = useState('');
  const [replySending, setReplySending] = useState(false);
  const [replyDrafting, setReplyDrafting] = useState(false);
  const [replyImproving, setReplyImproving] = useState(false);
  const [showLinks, setShowLinks] = useState(false);
  const [query, setQuery] = useState('');
  const [includeRead, setIncludeRead] = useState(false);
  const [page, setPage] = useState(0);
  const pageSize = useAppStore((s) => s.settings.mailPageSize) || 100;
  const selectedModel = useAppStore((s) => s.selectedModel);

  const keyOf = (mail: InboxMail) => `${mail.account}:${mail.uid}`;

  const listRef = useRef<HTMLDivElement | null>(null);
  const rowsRef = useRef(new Map<string, InboxRow>());
  const runActionRef = useRef<(mail: InboxRow, target: DropTarget) => Promise<void>>(
    async () => {},
  );
  const suppressClickRef = useRef(false);

  const load = useCallback(async (opts: InboxQuery = {}) => {
    try {
      const data = await fetchInbox(opts);
      setSnapshot(data);
      if (Date.now() / 1000 - data.scanned_at > 600) {
        // The catalogue is older than the background interval; freshen it
        // without blocking the first render.
        refreshInbox(opts)
          .then(setSnapshot)
          .catch(() => {});
      }
    } catch (error) {
      toast.error(errorMessage(error, 'Kon de inbox niet laden'));
    } finally {
      setLoading(false);
    }
  }, []);

  // Het zoekwoord en de gelezen-mails-schakelaar gaan naar de server: het
  // filter moet ook werken op mail die niet meer ongelezen in de mailbox staat.
  useEffect(() => {
    const timer = window.setTimeout(
      () => {
        void load({ query: query.trim(), includeRead });
      },
      query ? 250 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [query, includeRead, load]);

  useEffect(() => {
    setPage(0);
  }, [query, includeRead, activeAccount]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const data = await refreshInbox({ query: query.trim(), includeRead });
      setSnapshot(data);
      setRemoved(new Set());
      toast.success(`${data.total_unread} ongelezen mails gecontroleerd`);
    } catch (error) {
      toast.error(errorMessage(error, 'Verversen mislukt'));
    } finally {
      setRefreshing(false);
    }
  };

  const runAction = async (mail: InboxRow, target: DropTarget) => {
    const key = keyOf(mail);
    setRemoved((prev) => new Set(prev).add(key));
    try {
      await inboxAction(
        mail.account,
        mail.uid,
        target === 'archive' ? 'archive' : 'trash',
      );
      toast.success(
        target === 'archive'
          ? 'Gearchiveerd — de mail is uit de inbox maar blijft bewaard.'
          : 'De black hole heeft de mail opgeslokt (naar prullenbak).',
      );
      fetchInbox({ query: query.trim(), includeRead })
        .then(setSnapshot)
        .catch(() => {});
    } catch (error) {
      setRemoved((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      toast.error(errorMessage(error, 'Actie mislukt'));
    }
  };

  const openIn = async (mail: InboxRow) => {
    setOpenMail(mail);
    setOpenMessage(null);
    setOpenError(null);
    setAskText('');
    setReplyText('');
    setOpening(true);
    try {
      setOpenMessage(await fetchInboxMessage(mail.account, mail.uid));
    } catch (error) {
      setOpenError(errorMessage(error, 'Kon de mail niet openen'));
    } finally {
      setOpening(false);
    }
  };

  const closeOpen = () => {
    setOpenMail(null);
    setOpenMessage(null);
    setOpenError(null);
    setAskText('');
    setReplyText('');
    setShowLinks(false);
  };

  const handleAttachmentClick = async (mail: InboxRow) => {
    try {
      const attachments = await fetchMailAttachments(mail.account, mail.uid);
      if (!attachments.length) {
        toast.error('Geen bijlage gevonden');
        return;
      }
      const names = attachments.map((a) => a.filename).join(', ');
      const ok = window.confirm(
        `Deze mail heeft een bijlage: ${names}. Openen?`,
      );
      if (!ok) return;
      for (const att of attachments) {
        const blob = await downloadMailAttachment(mail.account, mail.uid, att.filename);
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = att.filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (error) {
      toast.error(errorMessage(error, 'Kon de bijlage niet openen'));
    }
  };

  // Ask a question about the mail that is open. Its details and body travel
  // with the question, so the answer is about this mail and not about mail in
  // general. The composer on every view picks the request up and opens chat.
  const askAboutMail = (question: string) => {
    if (!openMail) return;
    const body = mailBodyText(openMessage).slice(0, 4000);
    const lines = [
      'About this email, which I selected in the Inbox:',
      `From: ${openMessage?.from || senderLabel(openMail)}`,
      `Subject: ${openMessage?.subject || openMail.subject}`,
      `Date: ${openMessage?.date || openMail.date}`,
      `Account: ${openMail.accountEmail}`,
    ];
    if (body) lines.push('', 'Body:', body);
    lines.push(
      '',
      `My question: ${
        question.trim() ||
        'Summarize this email. Tell me what it is about and what needs a reply.'
      }`,
    );
    closeOpen();
    window.dispatchEvent(new CustomEvent('myjarvis-quick-send', { detail: lines.join('\n') }));
  };

  const draftReply = async () => {
    if (!openMail || replyDrafting) return;
    setReplyDrafting(true);
    try {
      const body = mailBodyText(openMessage).slice(0, 4000);
      const { apiFetch } = await import('../lib/api');
      const res = await apiFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          stream: false,
          messages: [
            { role: 'system', content: 'Je bent Jarvis. Schrijf een beknopt, beleefd antwoord op de e-mail hieronder, in dezelfde taal als de e-mail. Geef alleen de tekst van het antwoord, zonder uitleg of aanhef-meta.' },
            { role: 'user', content: `Van: ${openMessage?.from || senderLabel(openMail)}\nOnderwerp: ${openMessage?.subject || openMail.subject}\n\n${body}\n\nSchrijf een antwoord.` },
          ],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      setReplyText(text.trim());
    } catch {
      toast.error('Voorzet mislukt');
    } finally {
      setReplyDrafting(false);
    }
  };

  const improveReply = async () => {
    if (!openMail || !replyText.trim() || replyImproving) return;
    setReplyImproving(true);
    try {
      const { apiFetch } = await import('../lib/api');
      const res = await apiFetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: selectedModel,
          stream: false,
          messages: [
            { role: 'system', content: 'Je bent Jarvis. Verbeter de tekst van het antwoord: maak het duidelijker, beleefder en correcter, in dezelfde taal. Geef alleen de verbeterde tekst terug.' },
            { role: 'user', content: replyText },
          ],
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content || '';
      if (text.trim()) setReplyText(text.trim());
    } catch {
      toast.error('Verbeteren mislukt');
    } finally {
      setReplyImproving(false);
    }
  };

  const handleSendReply = async () => {
    if (!openMail || !replyText.trim()) return;
    setReplySending(true);
    try {
      await inboxReply(openMail.account, openMail.uid, replyText.trim());
      toast.success('Antwoord verzonden');
      setReplyText('');
    } catch (error) {
      toast.error(errorMessage(error, 'Versturen mislukt'));
    } finally {
      setReplySending(false);
    }
  };

  const runUnsubscribe = async (mail: InboxRow) => {
    const key = keyOf(mail);
    setUnsubBusy(key);
    try {
      const result = await inboxUnsubscribe(mail.account, mail.uid);
      if (result.ok) {
        toast.success(
          result.detail
            ? `Uitgeschreven — ${result.detail}`
            : 'Uitschrijfverzoek verstuurd en bevestigd.',
        );
      } else if (result.mode === 'mailto') {
        toast.error(
          `Geen betrouwbare link; uitschrijven kan per mail naar ${result.address ?? 'de afzender'}`,
        );
      } else {
        toast.error(result.detail ?? 'Uitschrijven mislukt');
      }
    } catch (error) {
      toast.error(errorMessage(error, 'Uitschrijven mislukt'));
    } finally {
      setUnsubBusy(null);
    }
  };

  useEffect(() => {
    runActionRef.current = runAction;
  }, [runAction]);

  const requestUnsubscribe = async (mail: InboxRow) => {
    const key = keyOf(mail);
    setUnsubBusy(key);
    try {
      const info = await inboxUnsubscribeInfo(mail.account, mail.uid);
      if (!info.available) {
        toast.error(
          info.mailto
            ? `Geen betrouwbare link (${info.reason}). Uitschrijven per mail: ${info.mailto}`
            : `Niet uitschrijven: ${info.reason}`,
        );
        return;
      }
      let host = 'de afzender';
      try {
        host = new URL(info.url).hostname;
      } catch {
        // keep the generic label
      }
      toast(`Uitschrijven via ${host}?`, {
        description: info.reason,
        action: {
          label: 'Ja, uitschrijven',
          onClick: () => {
            void runUnsubscribe(mail);
          },
        },
      });
    } catch (error) {
      toast.error(errorMessage(error, 'Kon de uitschrijflink niet controleren'));
    } finally {
      setUnsubBusy(null);
    }
  };

  const makeDropHandlers = (target: DropTarget) => ({
    onDragOver: (event: React.DragEvent) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setHover(target);
    },
    onDragLeave: () => setHover(null),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      setHover(null);
      const mail = dragItem;
      setDragItem(null);
      if (mail) void runAction(mail, target);
    },
  });

  const rows = useMemo<InboxRow[]>(() => {
    if (!snapshot) return [];
    const accounts =
      activeAccount === 'all'
        ? snapshot.accounts
        : snapshot.accounts.filter((account) => account.id === activeAccount);
    return accounts
      .flatMap((account) =>
        account.items.map((mail) => ({
          ...mail,
          accountEmail: account.email || account.id,
        })),
      )
      .filter((mail) => !removed.has(keyOf(mail)))
      .sort((a, b) => b.date_ts - a.date_ts);
  }, [snapshot, activeAccount, removed]);

  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const pageRows = rows.slice(
    currentPage * pageSize,
    currentPage * pageSize + pageSize,
  );

  const pendingReplies = useMemo(() => {
    if (!snapshot) return 0;
    return snapshot.accounts.reduce((total, account) => total + account.needs_reply, 0);
  }, [snapshot]);

  // Hou de mail per rij bij, zodat de touch-listeners (eenmalig
  // geregistreerd) altijd de actuele rij vinden.
  rows.forEach((mail) => rowsRef.current.set(keyOf(mail), mail));

  useTouchDrag<InboxRow>({
    listRef,
    rowsRef,
    runActionRef,
    setTouchDrag,
    setDragItem,
    setHover,
    suppressClickRef,
  });

  return (
    <div className="flex-1 overflow-y-auto px-6 py-8 relative">
      <div className="max-w-4xl mx-auto pb-48">
        <header className="mb-6">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1
                className="text-lg font-semibold"
                style={{ color: 'var(--color-text)' }}
              >
                Inbox
              </h1>
              <p
                className="text-sm mt-2 max-w-2xl"
                style={{ color: 'var(--color-text-secondary)' }}
              >
                {snapshot
                  ? `${snapshot.total_unread} ongelezen — ${pendingReplies} wachten nog op een antwoord. De nieuwste 25 per account zijn geanalyseerd.`
                  : 'Ongelezen mail wordt op de achtergrond gecatalogiseerd.'}
              </p>
            </div>
            <button
              onClick={handleRefresh}
              disabled={refreshing}
              className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default"
              style={{
                background: 'var(--color-bg-secondary)',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text-secondary)',
              }}
            >
              <RefreshCw size={14} className={refreshing ? 'animate-spin' : undefined} />
              {refreshing ? 'Bezig…' : 'Verversen'}
            </button>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <Search
                size={14}
                className="absolute left-3 top-1/2 -translate-y-1/2"
                style={{ color: 'var(--color-text-tertiary)' }}
              />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Zoek in onderwerp, afzender of adres…"
                aria-label="Mails doorzoeken"
                className="w-full pl-9 pr-9 py-2 rounded-lg text-sm outline-none"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text)',
                }}
              />
              {query && (
                <button
                  onClick={() => setQuery('')}
                  aria-label="Zoekopdracht wissen"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded cursor-pointer"
                  style={{ color: 'var(--color-text-tertiary)' }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <button
              onClick={() => setIncludeRead((value) => !value)}
              aria-pressed={includeRead}
              className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm cursor-pointer transition-colors"
              style={{
                background: includeRead
                  ? 'var(--color-accent-subtle)'
                  : 'var(--color-bg-secondary)',
                color: includeRead
                  ? 'var(--color-accent)'
                  : 'var(--color-text-secondary)',
                border: '1px solid var(--color-border)',
              }}
              title="Toon ook mail die je al gelezen hebt"
            >
              <span
                aria-hidden="true"
                className="relative inline-block w-8 h-4 rounded-full transition-colors"
                style={{
                  background: includeRead
                    ? 'var(--color-accent)'
                    : 'var(--color-bg-tertiary)',
                }}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-3 h-3 rounded-full bg-white transition-transform"
                  style={{ transform: includeRead ? 'translateX(16px)' : 'translateX(0)' }}
                />
              </span>
              Ook gelezen
            </button>
          </div>

          {snapshot && snapshot.errors && snapshot.errors.length > 0 && (
            <div
              className="mt-3 rounded-lg px-3 py-2 text-xs"
              style={{
                background: 'color-mix(in srgb, var(--color-error) 8%, transparent)',
                color: 'var(--color-text-secondary)',
              }}
            >
              {snapshot.errors.map((entry) => (
                <div key={entry.account}>
                  {entry.account}: {entry.error}
                </div>
              ))}
            </div>
          )}

          {snapshot && snapshot.accounts.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-4">
              <button
                onClick={() => setActiveAccount('all')}
                className="px-3 py-1.5 rounded-full text-xs cursor-pointer transition-colors"
                style={{
                  background:
                    activeAccount === 'all'
                      ? 'var(--color-accent-subtle)'
                      : 'var(--color-bg-secondary)',
                  color:
                    activeAccount === 'all'
                      ? 'var(--color-accent)'
                      : 'var(--color-text-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                Alles ({snapshot.total_unread})
              </button>
              {snapshot.accounts.map((account) => (
                <button
                  key={account.id}
                  onClick={() => setActiveAccount(account.id)}
                  title={`${account.catalogued} van ${account.unread} geanalyseerd`}
                  className="px-3 py-1.5 rounded-full text-xs cursor-pointer transition-colors"
                  style={{
                    background:
                      activeAccount === account.id
                        ? 'var(--color-accent-subtle)'
                        : 'var(--color-bg-secondary)',
                    color:
                      activeAccount === account.id
                        ? 'var(--color-accent)'
                        : 'var(--color-text-secondary)',
                    border: '1px solid var(--color-border)',
                  }}
                >
                  {account.email || account.id} ({account.unread})
                </button>
              ))}
            </div>
          )}
        </header>

        {loading && (
          <p className="text-sm" style={{ color: 'var(--color-text-tertiary)' }}>
            Inbox laden…
          </p>
        )}

        {!loading && query.trim() && rows.length === 0 && (
          <div
            className="rounded-xl px-4 py-8 text-center text-sm"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-tertiary)',
            }}
          >
            Geen mail gevonden voor “{query.trim()}”.
          </div>
        )}

        {!loading && !query.trim() && rows.length === 0 && (
          <div
            className="rounded-xl px-4 py-8 text-center text-sm"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-tertiary)',
            }}
          >
            {includeRead
              ? 'Geen mail in deze selectie.'
              : 'Geen ongelezen mail in deze selectie.'}
          </div>
        )}

        <div className="flex flex-col gap-2" ref={listRef}>
          {pageRows.map((mail) => {
            const meta = CATEGORY_META[mail.category] ?? CATEGORY_META.notificatie;
            const needsReply =
              mail.reply_expected && mail.reply_state !== 'replied';
            const replied = mail.reply_state === 'replied';
            const canUnsubscribe =
              (mail.category === 'reclame' || mail.category === 'nieuwsbrief') &&
              Boolean(mail.unsub_url || mail.unsub_mailto);
            const isDragging = dragItem ? keyOf(dragItem) === keyOf(mail) : false;
            return (
              <article
                key={keyOf(mail)}
                data-mail-key={keyOf(mail)}
                draggable
                onClick={() => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  void openIn(mail);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    void openIn(mail);
                  }
                }}
                role="button"
                tabIndex={0}
                aria-label={`Open mail: ${mail.subject}`}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', keyOf(mail));
                  setDragItem(mail);
                  // Drag image: a fancy envelope as wide as the row is high.
                  try {
                    const size = Math.max(
                      48,
                      Math.round(event.currentTarget.getBoundingClientRect().height),
                    );
                    const dragEl = document.createElement('div');
                    dragEl.style.cssText = `position:fixed;top:-2000px;left:-2000px;width:${size}px;height:${size}px;pointer-events:none;`;
                    dragEl.innerHTML = envelopeSvg(size, 'drag');
                    document.body.appendChild(dragEl);
                    event.dataTransfer.setDragImage(dragEl, size / 2, size / 2);
                    window.setTimeout(() => dragEl.remove(), 0);
                  } catch {
                    // ignore
                  }
                }}
                onDragEnd={() => {
                  setDragItem(null);
                  setHover(null);
                }}
                className="rounded-xl px-4 py-3 cursor-grab active:cursor-grabbing transition-all select-none"
                style={{
                  background: isDragging
                    ? 'transparent'
                    : 'var(--color-bg-secondary)',
                  border: isDragging
                    ? '1px dashed var(--color-border)'
                    : '1px solid var(--color-border)',
                }}
              >
                {/* De rij blijft staan als een lege rij; de inhoud wordt
                    onzichtbaar maar houdt de hoogte. */}
                <div
                  aria-hidden={isDragging}
                  style={{ visibility: isDragging ? 'hidden' : 'visible' }}
                >
                <div className="flex items-center gap-2 text-[11px]">
                  <span
                    className="px-2 py-0.5 rounded-full font-medium"
                    style={{ background: meta.background, color: meta.color }}
                  >
                    {meta.label}
                  </span>
                  <span className="flex items-center gap-1" style={{ color: 'var(--color-text-tertiary)' }}>
                    <span
                      className="inline-block w-1.5 h-1.5 rounded-full"
                      style={{
                        background:
                          PRIORITY_COLOR[mail.priority] ?? 'var(--color-text-tertiary)',
                      }}
                    />
                    {mail.priority}
                  </span>
                  <span className="ml-auto" style={{ color: 'var(--color-text-tertiary)' }}>
                    {mail.date}
                  </span>
                </div>

                <div
                  className="mt-1.5 text-sm font-medium leading-snug"
                  style={{ color: 'var(--color-text)' }}
                >
                  {mail.subject}
                </div>

                <div className="flex flex-wrap items-center gap-2 mt-1.5 text-xs">
                  <span style={{ color: 'var(--color-text-secondary)' }}>
                    {senderLabel(mail)}
                  </span>
                  <span style={{ color: 'var(--color-text-tertiary)' }}>
                    · {mail.accountEmail}
                  </span>
                  {needsReply && (
                    <span
                      className="flex items-center gap-1 px-2 py-0.5 rounded-full"
                      style={{
                        background: 'color-mix(in srgb, var(--color-error) 10%, transparent)',
                        color: 'var(--color-error)',
                      }}
                    >
                      <Reply size={11} /> Antwoord nodig
                    </span>
                  )}
                  {replied && (
                    <span
                      className="px-2 py-0.5 rounded-full"
                      style={{
                        background: 'var(--color-accent-subtle)',
                        color: 'var(--color-accent)',
                      }}
                    >
                      Antwoord verzonden
                    </span>
                  )}
                  {mail.state === 'read' && (
                    <span
                      className="px-2 py-0.5 rounded-full"
                      style={{
                        background: 'var(--color-bg-tertiary)',
                        color: 'var(--color-text-tertiary)',
                      }}
                    >
                      Gelezen
                    </span>
                  )}
                  {mail.reply_expected && mail.reply_state === 'unknown' && (
                    <span
                      className="px-2 py-0.5 rounded-full"
                      style={{
                        background: 'var(--color-bg-tertiary)',
                        color: 'var(--color-text-tertiary)',
                      }}
                    >
                      Antwoord onbekend
                    </span>
                  )}
                  {mail.has_attachments && (
                    <button
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleAttachmentClick(mail);
                      }}
                      title="Deze mail heeft een bijlage — klik om te openen"
                      className="flex items-center gap-1 cursor-pointer transition-colors"
                      style={{
                        background: 'transparent',
                        color: 'var(--color-text-tertiary)',
                        border: 'none',
                        padding: 0,
                      }}
                      onMouseEnter={(event) => {
                        event.currentTarget.style.color = 'var(--color-text-secondary)';
                      }}
                      onMouseLeave={(event) => {
                        event.currentTarget.style.color = 'var(--color-text-tertiary)';
                      }}
                    >
                      <Paperclip size={13} />
                    </button>
                  )}
                  {canUnsubscribe && (
                    <button
                      onClick={() => void requestUnsubscribe(mail)}
                      disabled={unsubBusy === keyOf(mail)}
                      className="ml-auto px-2 py-0.5 rounded-full cursor-pointer transition-opacity disabled:opacity-60"
                      style={{
                        background: 'var(--color-bg-tertiary)',
                        color: 'var(--color-accent)',
                        border: '1px solid var(--color-border)',
                      }}
                      title="Alleen via een betrouwbare https-link in de mail"
                    >
                      {unsubBusy === keyOf(mail) ? 'Controleren…' : 'Uitschrijven'}
                    </button>
                  )}
                </div>
                </div>
              </article>
            );
          })}
        </div>

        {pageCount > 1 && (
          <div
            className="flex items-center justify-between gap-3 mt-4 text-xs"
            style={{ color: 'var(--color-text-secondary)' }}
          >
            <span>
              {currentPage * pageSize + 1}–
              {Math.min(rows.length, (currentPage + 1) * pageSize)} van {rows.length}
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => setPage(currentPage - 1)}
                disabled={currentPage === 0}
                className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-default"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                <ChevronLeft size={13} /> Vorige
              </button>
              <span className="tabular-nums">
                {currentPage + 1} / {pageCount}
              </span>
              <button
                onClick={() => setPage(currentPage + 1)}
                disabled={currentPage >= pageCount - 1}
                className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-default"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                }}
              >
                Volgende <ChevronRight size={13} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Drag targets — fixed in the corner of the screen. The planet sits
          above the black hole, so archiving stays the first target. */}
      <div className="fixed bottom-32 right-8 z-30 flex flex-col items-center gap-6">
        <div
          data-drop="archive"
          {...makeDropHandlers('archive')}
          className="flex flex-col items-center gap-2 select-none transition-transform duration-150"
          style={{ transform: hover === 'archive' ? 'scale(1.12)' : 'scale(1)' }}
          title="Sleep een mail op de planeet om te archiveren"
        >
          <div className="relative" style={{ width: 68, height: 68 }}>
            <div
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: '50%',
                background:
                  'radial-gradient(circle at 32% 28%, #93c5fd 0%, #2563eb 52%, #0b1220 100%)',
                boxShadow:
                  '0 0 26px rgba(37, 99, 235, 0.5), inset -7px -9px 16px rgba(0, 0, 0, 0.55)',
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: '50%',
                top: '50%',
                width: 100,
                height: 28,
                transform: 'translate(-50%, -50%) rotate(-18deg)',
                borderRadius: '50%',
                border: '1px solid rgba(147, 197, 253, 0.75)',
                boxShadow: '0 0 12px rgba(147, 197, 253, 0.35)',
              }}
            />
          </div>
          <span
            className="text-[10px] font-semibold tracking-[0.2em]"
            style={{
              color:
                hover === 'archive'
                  ? 'var(--color-accent)'
                  : 'var(--color-text-secondary)',
            }}
          >
            ARCHIVE
          </span>
        </div>

        <div
          data-drop="blackhole"
          {...makeDropHandlers('blackhole')}
          className="flex flex-col items-center gap-2 select-none transition-transform duration-150"
          style={{ transform: hover === 'blackhole' ? 'scale(1.12)' : 'scale(1)' }}
          title="Sleep een mail in het zwarte gat om te verwijderen (prullenbak)"
        >
          <div className="relative" style={{ width: 68, height: 68 }}>
            <div
              className="animate-spin"
              style={{
                position: 'absolute',
                inset: -7,
                borderRadius: '50%',
                animationDuration: '6s',
                background:
                  'conic-gradient(from 0deg, rgba(167,139,250,0) 0deg, rgba(167,139,250,0.9) 120deg, rgba(244,114,182,0.55) 220deg, rgba(167,139,250,0) 320deg)',
                filter: 'blur(3px)',
              }}
            />
            <div
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: '50%',
                background:
                  'radial-gradient(circle, #000 0 44%, #08080d 56%, #1b1730 66%, rgba(10,10,15,0) 74%)',
                boxShadow:
                  'inset 0 0 18px #000, 0 0 28px rgba(139, 92, 246, 0.55)',
              }}
            />
          </div>
          <span
            className="text-[10px] font-semibold tracking-[0.2em]"
            style={{
              color:
                hover === 'blackhole'
                  ? 'var(--color-accent-purple)'
                  : 'var(--color-text-secondary)',
            }}
          >
            BLACK HOLE
          </span>
        </div>
      </div>
      {touchDrag && (
        <div
          className="fixed z-50"
          style={{
            left: touchDrag.x,
            top: touchDrag.y,
            width: touchDrag.size,
            height: touchDrag.size,
            transform: 'translate(-50%, -50%)',
            pointerEvents: 'none',
            filter: 'drop-shadow(0 6px 12px rgba(0, 0, 0, 0.45))',
          }}
        >
          <EnvelopeGlyph size={touchDrag.size} />
        </div>
      )}

      {openMail && (
        <div
          className="fixed inset-0 z-40 flex items-center justify-center p-4"
          style={{ background: 'rgba(0, 0, 0, 0.55)' }}
          onClick={closeOpen}
        >
          <div
            className="w-full max-w-2xl max-h-[80vh] overflow-y-auto rounded-xl p-5"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text)',
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold leading-snug">
                  {openMessage?.subject || openMail.subject}
                </h2>
                <p
                  className="text-xs mt-1"
                  style={{ color: 'var(--color-text-secondary)' }}
                >
                  {openMessage?.from || senderLabel(openMail)}
                  {' · '}
                  {openMessage?.date || openMail.date}
                  {' · '}
                  {openMail.accountEmail}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {openMessage?.body_html && (
                  <button
                    onClick={() => setShowLinks((v) => !v)}
                    className="px-2 py-1 rounded-lg text-xs cursor-pointer transition-colors"
                    style={{
                      background: showLinks
                        ? 'var(--color-accent-subtle)'
                        : 'var(--color-bg-tertiary)',
                      color: showLinks
                        ? 'var(--color-accent)'
                        : 'var(--color-text-secondary)',
                      border: '1px solid var(--color-border)',
                    }}
                    title="Toon of verberg links in de mail"
                  >
                    {showLinks ? 'Verberg links' : 'Show link(s)'}
                  </button>
                )}
                <button
                  onClick={closeOpen}
                  className="p-1.5 rounded-lg cursor-pointer transition-colors"
                  style={{
                    background: 'var(--color-bg-tertiary)',
                    color: 'var(--color-text-secondary)',
                    border: '1px solid var(--color-border)',
                  }}
                  aria-label="Sluiten"
                >
                  <X size={14} />
                </button>
              </div>
            </div>

            <div className="mt-4">
              {opening && (
                <p className="text-sm" style={{ color: 'var(--color-text-tertiary)' }}>
                  Mail laden…
                </p>
              )}
              {!opening && openError && (
                <p className="text-sm" style={{ color: 'var(--color-error)' }}>
                  {openError}
                </p>
              )}
              {!opening && openMessage && (
                openMessage.body_html ? (
                  <div
                    className="text-sm leading-relaxed mail-body-html"
                    style={{ color: 'var(--color-text-secondary)' }}
                    dangerouslySetInnerHTML={{
                      __html: sanitizeMailHtml(openMessage.body_html, showLinks),
                    }}
                  />
                ) : (
                  <p
                    className="text-sm whitespace-pre-wrap leading-relaxed"
                    style={{ color: 'var(--color-text-secondary)' }}
                  >
                    {openMessage.body || '(Deze mail heeft geen leesbare tekst.)'}
                  </p>
                )
              )}
            </div>

            {/* Reply box: write an answer to this mail, with Jarvis help. */}
            <div className="mt-4 flex flex-col gap-2">
              <textarea
                value={replyText}
                onChange={(event) => setReplyText(event.target.value)}
                placeholder="Schrijf hier je antwoord…"
                aria-label="Antwoord op deze mail"
                rows={4}
                className="w-full rounded-lg text-sm outline-none resize-y"
                style={{
                  background: 'var(--color-bg)',
                  border: '1px solid var(--color-border)',
                  color: 'var(--color-text)',
                  padding: '8px 10px',
                  fontFamily: 'inherit',
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void draftReply()}
                  disabled={replyDrafting}
                  className="px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors disabled:opacity-60"
                  style={{
                    background: 'var(--color-accent-subtle)',
                    color: 'var(--color-accent)',
                    border: '1px solid var(--color-border)',
                  }}
                  title="Laat Jarvis een voorzet schrijven"
                >
                  {replyDrafting ? 'Bezig…' : 'Voorzet van Jarvis'}
                </button>
                <button
                  type="button"
                  onClick={() => void improveReply()}
                  disabled={replyImproving || !replyText.trim()}
                  className="px-2.5 py-1.5 rounded-lg text-xs cursor-pointer transition-colors disabled:opacity-60"
                  style={{
                    background: 'var(--color-bg-tertiary)',
                    color: 'var(--color-text-secondary)',
                    border: '1px solid var(--color-border)',
                  }}
                  title="Laat Jarvis je antwoord verbeteren"
                >
                  {replyImproving ? 'Bezig…' : 'Verbeteren'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSendReply()}
                  disabled={replySending || !replyText.trim()}
                  className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs cursor-pointer transition-colors disabled:opacity-60"
                  style={{
                    background: 'var(--color-accent)',
                    color: 'var(--color-on-accent)',
                    border: 'none',
                  }}
                >
                  <Send size={12} /> {replySending ? 'Versturen…' : 'Versturen'}
                </button>
              </div>
            </div>

            {/* Ask about this mail: the question goes to Jarvis with the mail
                as context, and the answer appears in the chat. */}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                askAboutMail(askText);
              }}
              className="mt-4 flex items-center gap-2"
              style={{
                background: 'color-mix(in srgb, var(--color-bg) 70%, transparent)',
                border: '1px solid var(--color-border)',
                borderRadius: 2,
                padding: '4px 4px 4px 9px',
              }}
            >
              <input
                value={askText}
                onChange={(event) => setAskText(event.target.value)}
                placeholder="Ask a question about this mail…"
                aria-label="Ask a question about this mail"
                className="flex-1 min-w-0 bg-transparent outline-none"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: 12,
                  color: 'var(--color-text)',
                }}
              />
              <button
                type="submit"
                title="Ask Jarvis — the answer appears in the chat"
                className="flex items-center gap-1.5 px-2.5 py-1.5 rounded cursor-pointer shrink-0"
                style={{
                  background: 'var(--color-accent)',
                  color: 'var(--color-on-accent)',
                  border: 'none',
                  fontFamily: 'var(--font-hud)',
                  fontSize: 11,
                }}
              >
                <Send size={12} /> Ask
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
