import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Reply, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  fetchInbox,
  fetchInboxMessage,
  inboxAction,
  inboxUnsubscribe,
  inboxUnsubscribeInfo,
  refreshInbox,
  type InboxMail,
  type InboxMessage,
  type InboxSnapshot,
} from '../lib/api';

/**
 * Inbox — the catalogued unread mail with its triage (category, priority,
 * whether an answer is still expected).
 *
 * Two drop targets live in the bottom-right corner: the Archive planet moves a
 * mail out of the inbox while keeping it, and the Black hole deletes it (it
 * lands in Trash, so it stays recoverable). Advertisements offer an
 * unsubscribe button, but only when the mail carries a trustworthy link.
 */

type DropTarget = 'archive' | 'blackhole';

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

export function MailPage() {
  const [snapshot, setSnapshot] = useState<InboxSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [activeAccount, setActiveAccount] = useState<string>('all');
  const [dragItem, setDragItem] = useState<InboxRow | null>(null);
  const [hover, setHover] = useState<DropTarget | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [unsubBusy, setUnsubBusy] = useState<string | null>(null);
  const [openMail, setOpenMail] = useState<InboxRow | null>(null);
  const [openMessage, setOpenMessage] = useState<InboxMessage | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const keyOf = (mail: InboxMail) => `${mail.account}:${mail.uid}`;

  const load = useCallback(async () => {
    try {
      const data = await fetchInbox();
      setSnapshot(data);
      if (Date.now() / 1000 - data.scanned_at > 600) {
        // The catalogue is older than the background interval; freshen it
        // without blocking the first render.
        refreshInbox()
          .then(setSnapshot)
          .catch(() => {});
      }
    } catch (error) {
      toast.error(errorMessage(error, 'Kon de inbox niet laden'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const data = await refreshInbox();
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
      fetchInbox()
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
  };

  const runUnsubscribe = async (mail: InboxRow) => {
    const key = keyOf(mail);
    setUnsubBusy(key);
    try {
      const result = await inboxUnsubscribe(mail.account, mail.uid);
      if (result.ok) {
        toast.success('Uitschrijfverzoek verstuurd');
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

  const pendingReplies = useMemo(() => {
    if (!snapshot) return 0;
    return snapshot.accounts.reduce((total, account) => total + account.needs_reply, 0);
  }, [snapshot]);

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

        {!loading && rows.length === 0 && (
          <div
            className="rounded-xl px-4 py-8 text-center text-sm"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-tertiary)',
            }}
          >
            Geen ongelezen mail in deze selectie.
          </div>
        )}

        <div className="flex flex-col gap-2">
          {rows.map((mail) => {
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
                draggable
                onClick={() => void openIn(mail)}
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
                }}
                onDragEnd={() => {
                  setDragItem(null);
                  setHover(null);
                }}
                className="rounded-xl px-4 py-3 cursor-grab active:cursor-grabbing transition-all"
                style={{
                  background: 'var(--color-bg-secondary)',
                  border: '1px solid var(--color-border)',
                  opacity: isDragging ? 0.45 : 1,
                }}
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
              </article>
            );
          })}
        </div>
      </div>

      {/* Drag targets — fixed in the corner of the screen. The planet sits
          above the black hole, so archiving stays the first target. */}
      <div className="fixed bottom-6 right-8 z-30 flex flex-col items-center gap-6">
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setHover('archive');
          }}
          onDragLeave={() => setHover(null)}
          onDrop={(event) => {
            event.preventDefault();
            setHover(null);
            const mail = dragItem;
            setDragItem(null);
            if (mail) void runAction(mail, 'archive');
          }}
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
          onDragOver={(event) => {
            event.preventDefault();
            setHover('blackhole');
          }}
          onDragLeave={() => setHover(null)}
          onDrop={(event) => {
            event.preventDefault();
            setHover(null);
            const mail = dragItem;
            setDragItem(null);
            if (mail) void runAction(mail, 'blackhole');
          }}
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
                <p
                  className="text-sm whitespace-pre-wrap leading-relaxed"
                  style={{ color: 'var(--color-text-secondary)' }}
                >
                  {openMessage.body || '(Deze mail heeft geen leesbare tekst.)'}
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
