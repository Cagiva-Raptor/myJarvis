import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Activity,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  FileText,
  Loader2,
  Mail,
  Maximize2,
  Minimize2,
  Send,
  Sparkles,
  Square,
  Trash2,
  Volume2,
} from 'lucide-react';
import { HudFrame } from '../HudChrome';
import { useAppStore } from '../../lib/store';
import { actOnEmail, fetchEmailsForAddress, type ArchivedEmail } from '../../lib/api';
import { useTts } from '../../hooks/useTts';
import { detectLanguage } from '../../lib/language';
import type { ChatMessage } from '../../types';
import {
  buildContextGraph,
  type ContextGraph,
  type ContextKind,
  type ContextNode,
} from '../../lib/context-graph';

/**
 * Context Field — a live, desktop-only map of everything the current
 * conversation is about: files that were mentioned, email addresses and the
 * concepts that keep coming back. It stays out of the way of the transcript
 * and is deliberately not rendered on narrow / touch layouts.
 */

const KIND_META: Record<
  ContextKind,
  { label: string; short: string; color: string; icon: typeof FileText }
> = {
  file: { label: 'Files', short: 'FILE', color: 'var(--color-accent-amber)', icon: FileText },
  email: { label: 'Email', short: 'MAIL', color: 'var(--color-accent-purple)', icon: Mail },
  event: { label: 'Events', short: 'EVENT', color: 'var(--color-success)', icon: CalendarDays },
  concept: { label: 'Concepts', short: 'CONCEPT', color: 'var(--color-accent)', icon: Sparkles },
};

const MAX_PER_KIND: Record<ContextKind, number> = { file: 5, email: 4, event: 3, concept: 6 };
const KINDS: ContextKind[] = ['file', 'email', 'event', 'concept'];

const OPEN_KEY = 'myjarvis-context-field-open';
const WIDTH_KEY = 'myjarvis-context-field-width';

// Expanded mode: the panel grows over the chat surface. It opens at 90% of the
// viewport width by default and the user can drag its left edge from 40% to
// the full width; the chosen width is remembered per browser.
const DEFAULT_EXPANDED_PCT = 0.9;
const MIN_EXPANDED_PCT = 0.4;
const MAX_EXPANDED_PCT = 1;
// A strip of the HUD stays visible on the left, even at full width. Without
// it the header text sits behind the panel and cannot be read.
const HUD_STRIP_PX = 240;
// The expanded panel starts below the top bar instead of covering it, so the
// camera and approval buttons stay reachable. HudHeader publishes its height
// in this CSS variable.
const HUD_HEADER_HEIGHT = 'var(--hud-header-height, 0px)';

function maxPct(): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
  if (!vw) return MAX_EXPANDED_PCT;
  return Math.max(MIN_EXPANDED_PCT, Math.min(MAX_EXPANDED_PCT, (vw - HUD_STRIP_PX) / vw));
}

function clampPct(value: number): number {
  return Math.min(maxPct(), Math.max(MIN_EXPANDED_PCT, value));
}

function persistWidth(pct: number): void {
  try {
    localStorage.setItem(WIDTH_KEY, String(pct));
  } catch {
    // Private mode / storage full: the width is a cosmetic preference.
  }
}

function readExpandedWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(raw) && raw > 0) return clampPct(raw);
  } catch {
    // Fall through to the default.
  }
  // The default follows the same limit: a strip of the HUD stays free, so the
  // orb has room next to the panel.
  return clampPct(DEFAULT_EXPANDED_PCT);
}

const VIEW_W = 340;
const VIEW_H = 350;
const CX = 178;
const CY = 168;
const BASE_ANGLE: Record<ContextKind, number> = { file: -132, email: -44, event: 28, concept: 140 };
const ANGLE_STEP = 17;
const OVERFLOW_POS: Record<ContextKind, { x: number; y: number; anchor: 'start' | 'middle' | 'end' }> = {
  file: { x: 18, y: 24, anchor: 'start' },
  email: { x: VIEW_W - 18, y: 24, anchor: 'end' },
  event: { x: VIEW_W - 18, y: 48, anchor: 'end' },
  concept: { x: VIEW_W / 2, y: VIEW_H - 12, anchor: 'middle' },
};

interface PlacedNode {
  node: ContextNode;
  x: number;
  y: number;
  angle: number;
  anchor: 'start' | 'middle' | 'end';
}

interface PlacedOverflow {
  kind: ContextKind;
  count: number;
  x: number;
  y: number;
}

function polar(angleDeg: number, radius: number): { x: number; y: number } {
  const rad = (angleDeg * Math.PI) / 180;
  return { x: CX + Math.cos(rad) * radius, y: CY + Math.sin(rad) * radius };
}

function placeNodes(nodes: ContextNode[]): {
  placed: PlacedNode[];
  overflow: PlacedOverflow[];
} {
  const placed: PlacedNode[] = [];
  const overflow: PlacedOverflow[] = [];

  for (const kind of KINDS) {
    const all = nodes.filter((n) => n.kind === kind);
    const shown = all.slice(0, MAX_PER_KIND[kind]);
    const hidden = all.length - shown.length;
    const step = shown.length > 1 ? ANGLE_STEP : 0;
    const radius = kind === 'concept' ? 110 : 102;

    shown.forEach((node, index) => {
      const angle = BASE_ANGLE[kind] + (index - (shown.length - 1) / 2) * step;
      const lane = index % 2 === 1 ? radius + 26 : radius;
      const { x, y } = polar(angle, lane);
      const cos = Math.cos((angle * Math.PI) / 180);
      let anchor: PlacedNode['anchor'] = cos > 0.25 ? 'start' : cos < -0.25 ? 'end' : 'middle';
      // Flip labels that would run off the left or right edge inward.
      if (anchor === 'end' && x < 100) anchor = 'start';
      if (anchor === 'start' && x > VIEW_W - 64) anchor = 'end';
      placed.push({ node, x, y, angle, anchor });
    });

    if (hidden > 0) {
      const spot = OVERFLOW_POS[kind];
      overflow.push({ kind, count: hidden, x: spot.x, y: spot.y });
    }
  }

  return { placed, overflow };
}

function useStreamingGraph(messages: ChatMessage[], isStreaming: boolean) {
  const [graph, setGraph] = useState<ContextGraph>(() => buildContextGraph(messages));

  useEffect(() => {
    // Rebuilding the entity map on every token would be wasteful; wait for a
    // pause in the stream, then settle on the final transcript.
    if (!isStreaming) {
      setGraph(buildContextGraph(messages));
      return;
    }
    const timer = window.setTimeout(() => setGraph(buildContextGraph(messages)), 900);
    return () => window.clearTimeout(timer);
  }, [messages, isStreaming]);

  return graph;
}

function jumpToMessage(messageId: string) {
  window.dispatchEvent(new CustomEvent('myjarvis-focus-message', { detail: messageId }));
}

function formatEmailDate(raw: string): string {
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw.slice(0, 16).replace('T', ' ');
  return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function NodeLabel({ placed, selected }: { placed: PlacedNode; selected: boolean }) {
  const { node, x, y, anchor } = placed;
  const color = KIND_META[node.kind].color;
  // Keep the label clear of the icon and its selection ring, which grow with
  // the mention count.
  const size = Math.min(20, 12 + Math.sqrt(node.count) * 1.8);
  const gap = size * 0.72 + 5;
  const offsetX = anchor === 'start' ? gap : anchor === 'end' ? -gap : 0;
  const offsetY = anchor === 'middle' ? (y < CY ? -(size * 0.72 + 6) : gap + 3) : 4;
  const label = node.label.length > 15 ? `${node.label.slice(0, 14)}…` : node.label;

  return (
    <text
      x={x + offsetX}
      y={y + offsetY}
      textAnchor={anchor}
      style={{
        fontFamily: 'var(--font-hud)',
        fontSize: selected ? 9.5 : 8.5,
        letterSpacing: '0.04em',
        fill: selected ? color : 'var(--color-text-secondary)',
        pointerEvents: 'none',
      }}
    >
      {label}
    </text>
  );
}

export function ContextField() {
  const messages = useAppStore((s) => s.messages);
  const isStreaming = useAppStore((s) => s.streamState.isStreaming);
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(OPEN_KEY) !== '0';
    } catch {
      return true;
    }
  });
  const [hiddenKinds, setHiddenKinds] = useState<Set<ContextKind>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [askText, setAskText] = useState('');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  // Expanded state lives in the store: the HUD header shifts left while the
  // panel covers the chat, so both components must see the same width.
  const expanded = useAppStore((s) => s.contextFieldExpanded);
  const setExpanded = useAppStore((s) => s.setContextFieldExpanded);
  const expandedWidth = useAppStore((s) => s.contextFieldWidth);
  const setExpandedWidth = useAppStore((s) => s.setContextFieldWidth);
  // Readability of the detail pane is a user setting: every label, snippet and
  // mail body in the rail scales with it.
  const detailTextScale = useAppStore((s) => s.settings.contextFieldTextScale ?? 1.75);
  const detailFont = (px: number) => Math.round(px * detailTextScale * 2) / 2;
  const detailRailWidth = Math.round(340 * Math.max(1, Math.min(1.35, detailTextScale)));
  const [resizing, setResizing] = useState(false);
  const draggingRef = useRef(false);
  // User-arranged node positions, in SVG user units. They survive graph
  // rebuilds because they are keyed by the stable node id.
  const [offsets, setOffsets] = useState<Record<string, { x: number; y: number }>>({});
  const svgRef = useRef<SVGSVGElement | null>(null);
  const nodeDrag = useRef<{
    id: string;
    pointerId: number;
    grabX: number;
    grabY: number;
    moved: boolean;
  } | null>(null);
  const suppressNodeClick = useRef(false);

  // Opening an email node also shows the archived mail behind the address, so
  // the message can be read -- and spoken -- right from the map.
  const { speak, stop, state: ttsState, speakingId, error: ttsError, errorId: ttsErrorId } = useTts();
  const voiceIds = useAppStore((s) => s.settings.voiceIds);
  const [archivedMail, setArchivedMail] = useState<{
    address: string;
    messages: ArchivedEmail[];
    loading: boolean;
    error: string | null;
  }>({ address: '', messages: [], loading: false, error: null });

  // Triage from the map: Read and Trash go through the IMAP account that
  // indexed the mail, so a noisy sender can be dealt with without leaving
  // Jarvis. Trash asks for a second click because it changes the mailbox.
  const [mailActionBusy, setMailActionBusy] = useState<string | null>(null);
  const [mailActionConfirm, setMailActionConfirm] = useState<string | null>(null);
  const [mailActionNotice, setMailActionNotice] = useState<
    Record<string, { text: string; ok: boolean }>
  >({});

  // A question from the panel goes to the composer as a sent message. The
  // panel collapses first: an expanded panel covers the answer.
  const ask = (prompt: string) => {
    const text = prompt.trim();
    if (!text) return;
    setExpanded(false);
    window.dispatchEvent(new CustomEvent('myjarvis-quick-send', { detail: text }));
  };

  const submitAsk = () => {
    const text = askText.trim();
    if (text) {
      setAskText('');
      ask(text);
      return;
    }
    if (selected) {
      ask(`Tell me what "${selected.label}" is about and how it relates to this conversation.`);
    }
  };

  const summarizeFile = (label: string) => {
    ask(
      `Summarize the file "${label}". Give me a short summary of what it contains and the key points. ` +
        'If it is an email attachment, find that mail first and read the file with email_read_attachment.',
    );
  };

  const runMailAction = async (docId: string, action: 'read' | 'trash') => {
    setMailActionBusy(docId);
    setMailActionNotice((prev) => {
      const next = { ...prev };
      delete next[docId];
      return next;
    });
    try {
      const text = await actOnEmail(docId, action);
      if (action === 'trash') {
        // The mail is no longer in the inbox, so its card goes away at once
        // instead of waiting for the next reload of the panel.
        setArchivedMail((prev) => ({
          ...prev,
          messages: prev.messages.filter((message) => message.docId !== docId),
        }));
        return;
      }
      setMailActionNotice((prev) => ({ ...prev, [docId]: { text, ok: true } }));
    } catch (error) {
      setMailActionNotice((prev) => ({
        ...prev,
        [docId]: {
          text: error instanceof Error ? error.message : 'Mail action failed',
          ok: false,
        },
      }));
    } finally {
      setMailActionBusy(null);
      setMailActionConfirm(null);
    }
  };

  // Escape closes the expanded view and the page behind it must not scroll.
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [expanded, setExpanded]);

  // Restore the width the user picked in this browser.
  useEffect(() => {
    setExpandedWidth(readExpandedWidth());
  }, [setExpandedWidth]);

  // A smaller window must not push the panel over the HUD strip.
  useEffect(() => {
    const onResize = () => setExpandedWidth(clampPct(expandedWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [expandedWidth, setExpandedWidth]);

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = true;
    setResizing(true);
  };

  const moveResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    // The panel is anchored to the right edge, so the pointer position is the
    // width. Clamped to the allowed range.
    setExpandedWidth(clampPct((window.innerWidth - event.clientX) / window.innerWidth));
  };

  const endResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setResizing(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    persistWidth(expandedWidth);
  };

  const nudgeWidth = (delta: number) => {
    const next = clampPct(expandedWidth + delta);
    setExpandedWidth(next);
    persistWidth(next);
  };

  const graph = useStreamingGraph(messages, isStreaming);
  const activeKinds = useMemo(
    () => new Set(KINDS.filter((k) => !hiddenKinds.has(k))),
    [hiddenKinds],
  );
  const visibleNodes = useMemo(
    () => graph.nodes.filter((n) => activeKinds.has(n.kind)),
    [graph.nodes, activeKinds],
  );
  const { placed, overflow } = useMemo(() => {
    const base = placeNodes(visibleNodes);
    return {
      placed: base.placed.map((p) => {
        const moved = offsets[p.node.id];
        if (!moved) return p;
        // Labels flip to the outside of the new position as the node moves.
        const anchor: PlacedNode['anchor'] =
          moved.x > CX + 24 ? 'start' : moved.x < CX - 24 ? 'end' : 'middle';
        return { ...p, x: moved.x, y: moved.y, anchor };
      }),
      overflow: base.overflow,
    };
  }, [offsets, visibleNodes]);

  const selected = useMemo(
    () => graph.nodes.find((n) => n.id === selectedId) ?? null,
    [graph.nodes, selectedId],
  );
  const highlightedId = hoveredId ?? selected?.id ?? null;
  const neighbourIds = useMemo(() => {
    if (!highlightedId) return new Set<string>();
    const set = new Set<string>();
    for (const link of graph.links) {
      if (link.a === highlightedId) set.add(link.b);
      if (link.b === highlightedId) set.add(link.a);
    }
    return set;
  }, [graph.links, highlightedId]);

  // Screen coordinates -> SVG user units, so dragging stays accurate whether
  // the map is compact or stretched across the expanded panel.
  const toViewPoint = (clientX: number, clientY: number) => {
    const svg = svgRef.current;
    const ctm = svg?.getScreenCTM();
    if (!ctm) return null;
    const point = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return { x: point.x, y: point.y };
  };

  const beginNodeDrag = (event: ReactPointerEvent<SVGGElement>, target: PlacedNode) => {
    const point = toViewPoint(event.clientX, event.clientY);
    if (!point) return;
    nodeDrag.current = {
      id: target.node.id,
      pointerId: event.pointerId,
      grabX: point.x - target.x,
      grabY: point.y - target.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveNodeDrag = (event: ReactPointerEvent<SVGGElement>) => {
    const drag = nodeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = toViewPoint(event.clientX, event.clientY);
    if (!point) return;
    const x = Math.min(VIEW_W - 14, Math.max(14, point.x - drag.grabX));
    const y = Math.min(VIEW_H - 14, Math.max(14, point.y - drag.grabY));
    drag.moved = true;
    setOffsets((prev) => ({ ...prev, [drag.id]: { x, y } }));
  };

  const endNodeDrag = (event: ReactPointerEvent<SVGGElement>) => {
    const drag = nodeDrag.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    nodeDrag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag.moved) {
      // The click that follows a drag must not toggle the selection.
      suppressNodeClick.current = true;
      window.setTimeout(() => {
        suppressNodeClick.current = false;
      }, 0);
    }
  };

  const selectedEmailAddress = selected?.kind === 'email' ? selected.label : null;

  useEffect(() => {
    if (!selectedEmailAddress) return;
    const address = selectedEmailAddress;
    const controller = new AbortController();
    let cancelled = false;
    setArchivedMail({ address, messages: [], loading: true, error: null });
    fetchEmailsForAddress(address, { limit: 3, signal: controller.signal })
      .then((messages) => {
        if (!cancelled) setArchivedMail({ address, messages, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setArchivedMail({
          address,
          messages: [],
          loading: false,
          error: err instanceof Error ? err.message : 'Could not load mail',
        });
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [selectedEmailAddress]);

  const setOpenPersisted = (next: boolean) => {
    setOpen(next);
    if (!next) setExpanded(false);
    try {
      localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {
      // Private mode / storage full: the panel state is cosmetic.
    }
  };

  const toggleKind = (kind: ContextKind) => {
    setHiddenKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const total = graph.nodes.length;
  const shownCount = visibleNodes.length;

  if (!open) {
    return (
      <aside
        data-hud-inset="context-field"
        className="hidden xl:flex shrink-0 flex-col items-center gap-3 py-4"
        style={{
          width: 44,
          borderLeft: '1px solid var(--color-border)',
          // Solid instead of a blurred translucent strip: a backdrop blur here
          // re-blurred the whole chat behind the panel on every repaint.
          background: 'color-mix(in srgb, var(--color-bg-secondary) 94%, transparent)',
        }}
        aria-label="Context field collapsed"
      >
        <button
          type="button"
          onClick={() => setOpenPersisted(true)}
          title="Open Context Field"
          className="cursor-pointer p-1.5"
          style={{
            color: 'var(--color-accent)',
            border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
            borderRadius: 2,
            background: 'transparent',
          }}
        >
          <ChevronLeft size={14} />
        </button>
        <div
          style={{
            writingMode: 'vertical-rl',
            fontFamily: 'var(--font-hud)',
            fontSize: 8,
            letterSpacing: '0.28em',
            color: 'color-mix(in srgb, var(--color-accent) 60%, transparent)',
          }}
        >
          CONTEXT FIELD
        </div>
        <div
          style={{
            fontFamily: 'var(--font-hud)',
            fontSize: 10,
            color: 'var(--color-text-tertiary)',
            marginTop: 'auto',
          }}
        >
          {total}
        </div>
      </aside>
    );
  }

  return (
    <>
      {expanded && (
        <div
          className="hidden xl:block fixed inset-x-0 bottom-0 z-40"
          aria-hidden="true"
          onClick={() => setExpanded(false)}
          style={{
            top: HUD_HEADER_HEIGHT,
            background: 'color-mix(in srgb, var(--color-bg) 62%, transparent)',
          }}
        />
      )}
      <aside
        data-hud-inset="context-field"
        className={
          expanded
            ? 'hidden xl:flex fixed right-0 bottom-0 z-50 flex-col min-h-0'
            : 'hidden xl:flex shrink-0 flex-col min-h-0'
        }
        style={{
          top: expanded ? HUD_HEADER_HEIGHT : undefined,
          width: expanded ? `${expandedWidth * 100}vw` : 348,
          borderLeft: '1px solid var(--color-border)',
          // No backdrop blur: the panel is opaque enough on its own and the
          // blur had to be recomputed over the whole chat behind it.
          background:
            'linear-gradient(180deg, color-mix(in srgb, var(--color-accent) 3%, transparent), transparent 42%), color-mix(in srgb, var(--color-bg-secondary) 96%, transparent)',
          boxShadow: expanded ? '-24px 0 60px rgba(0, 0, 0, 0.55)' : undefined,
          userSelect: resizing ? 'none' : undefined,
        }}
        aria-label="Context Field"
      >
        {expanded && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize Context Field"
            aria-valuemin={Math.round(MIN_EXPANDED_PCT * 100)}
            aria-valuemax={Math.round(maxPct() * 100)}
            aria-valuenow={Math.round(expandedWidth * 100)}
            tabIndex={0}
            title="Drag to resize · double-click for 90%"
            onPointerDown={beginResize}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={() => nudgeWidth(DEFAULT_EXPANDED_PCT - expandedWidth)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault();
                nudgeWidth(0.02);
              } else if (event.key === 'ArrowRight') {
                event.preventDefault();
                nudgeWidth(-0.02);
              }
            }}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              bottom: 0,
              width: 10,
              transform: 'translateX(-5px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'col-resize',
              touchAction: 'none',
              zIndex: 5,
              background: 'transparent',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 2,
                height: resizing ? 72 : 44,
                borderRadius: 1,
                background: 'color-mix(in srgb, var(--color-accent) 45%, transparent)',
                transition: 'height 120ms ease',
              }}
            />
          </div>
        )}

      {/* Header */}
      <div className="flex items-center gap-2 px-3.5 pt-3 pb-2 shrink-0">
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: 9999,
            background: isStreaming ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
            boxShadow: isStreaming ? '0 0 8px var(--color-accent)' : 'none',
            animation: isStreaming ? 'hud-wave-bar 1.05s ease-in-out infinite' : 'none',
          }}
        />
        <div className="min-w-0 flex-1">
          <div
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: 10,
              letterSpacing: '0.22em',
              color: 'var(--color-accent)',
              textShadow: '0 0 10px var(--color-accent-glow)',
            }}
          >
            CONTEXT FIELD
          </div>
          <div
            className="truncate"
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: 7.5,
              letterSpacing: '0.18em',
              color: 'var(--color-text-tertiary)',
              marginTop: 2,
            }}
          >
            {isStreaming ? 'SYNCING LIVE SIGNALS' : `${total} SIGNALS · ${messages.length} MESSAGES`}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          title={expanded ? 'Shrink Context Field' : 'Expand Context Field'}
          aria-label={expanded ? 'Shrink Context Field' : 'Expand Context Field'}
          aria-pressed={expanded}
          className="cursor-pointer p-1"
          style={{
            color: expanded ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
            background: 'transparent',
            border: 'none',
          }}
        >
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
        <button
          type="button"
          onClick={() => setOpenPersisted(false)}
          title="Collapse Context Field"
          aria-label="Collapse Context Field"
          className="cursor-pointer p-1"
          style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}
        >
          <ChevronRight size={14} />
        </button>
      </div>

      {/* Ask bar: a place to type while the panel is open */}
      <div className="shrink-0 px-3 pb-2">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitAsk();
          }}
          className="flex items-center gap-1.5"
          style={{
            background: 'color-mix(in srgb, var(--color-bg) 70%, transparent)',
            border: '1px solid var(--color-border)',
            borderRadius: 2,
            padding: '3px 4px 3px 7px',
          }}
        >
          <input
            value={askText}
            onChange={(event) => setAskText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                setAskText('');
              }
            }}
            placeholder={
              selected ? `Ask about ${selected.label}…` : 'Ask Jarvis about this context…'
            }
            aria-label="Ask Jarvis about this context"
            className="flex-1 min-w-0 bg-transparent outline-none"
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: detailFont(10),
              color: 'var(--color-text)',
            }}
          />
          <button
            type="submit"
            title="Send to Jarvis"
            aria-label="Send to Jarvis"
            className="cursor-pointer p-1"
            style={{
              color: askText.trim() || selected ? 'var(--color-accent)' : 'var(--color-text-tertiary)',
              background: 'transparent',
              border: 'none',
              flexShrink: 0,
            }}
          >
            <Send size={12} />
          </button>
        </form>
      </div>

      {/* Body: map next to (or above) the details rail */}
      <div className={expanded ? 'flex flex-1 min-h-0' : 'flex flex-1 flex-col min-h-0'}>
      {/* Map */}
      <div className={expanded ? 'flex-1 min-h-0 px-2 pb-2' : 'px-2 shrink-0'}>
        <HudFrame
          accent="color-mix(in srgb, var(--color-accent) 55%, transparent)"
          style={{
            background: 'color-mix(in srgb, var(--color-bg) 55%, transparent)',
            border: '1px solid var(--color-border-subtle)',
            borderRadius: 2,
            padding: 4,
            height: expanded ? '100%' : undefined,
          }}
        >
          {graph.nodes.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center"
              style={{ height: expanded ? '100%' : VIEW_H - 30 }}
            >
              <Activity size={22} style={{ color: 'var(--color-text-tertiary)' }} />
              <div
                className="mt-3 text-center px-6"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: 9,
                  letterSpacing: '0.16em',
                  color: 'var(--color-text-tertiary)',
                  lineHeight: 1.8,
                }}
              >
                NO CONTEXT YET
                <br />
                <span style={{ letterSpacing: '0.04em', opacity: 0.8 }}>
                  Mention a file, a mail, a calendar event or a topic — it turns up here.
                </span>
              </div>
            </div>
          ) : (
            <svg
              ref={svgRef}
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              width="100%"
              role="img"
              aria-label={`Context map with ${graph.counts.file} files, ${graph.counts.email} email addresses, ${graph.counts.event} events and ${graph.counts.concept} concepts`}
              style={{ display: 'block', height: expanded ? '100%' : undefined }}
            >
              <defs>
                <radialGradient id="context-core-glow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stopColor="var(--color-accent)" stopOpacity="0.35" />
                  <stop offset="100%" stopColor="var(--color-accent)" stopOpacity="0" />
                </radialGradient>
              </defs>

              {/* Radar rings */}
              {[54, 88, 126].map((r) => (
                <circle
                  key={r}
                  cx={CX}
                  cy={CY}
                  r={r}
                  fill="none"
                  stroke="var(--color-border-subtle)"
                  strokeWidth="1"
                  strokeDasharray={r === 88 ? '2 6' : undefined}
                />
              ))}
              <g className="context-orbit" style={{ transformOrigin: `${CX}px ${CY}px` }}>
                <circle
                  cx={CX}
                  cy={CY}
                  r={142}
                  fill="none"
                  stroke="color-mix(in srgb, var(--color-accent) 22%, transparent)"
                  strokeWidth="1"
                  strokeDasharray="1 10"
                />
              </g>

              {/* Co-occurrence links */}
              {graph.links.map((link) => {
                const a = placed.find((p) => p.node.id === link.a);
                const b = placed.find((p) => p.node.id === link.b);
                if (!a || !b) return null;
                const active = highlightedId === link.a || highlightedId === link.b;
                if (highlightedId && !active) return null;
                return (
                  <line
                    key={`${link.a}-${link.b}`}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={active ? 'var(--color-accent)' : 'var(--color-text-tertiary)'}
                    strokeOpacity={active ? 0.5 : 0.14}
                    strokeWidth={active ? 1.2 : 0.8}
                  />
                );
              })}

              {/* Spokes to the core */}
              {placed.map((p) => {
                const active = highlightedId === p.node.id;
                const related = neighbourIds.has(p.node.id);
                const dim = highlightedId !== null && !active && !related;
                return (
                  <line
                    key={`spoke-${p.node.id}`}
                    x1={CX}
                    y1={CY}
                    x2={p.x}
                    y2={p.y}
                    stroke={KIND_META[p.node.kind].color}
                    strokeOpacity={dim ? 0.06 : active ? 0.7 : 0.22}
                    strokeWidth={active ? 1.4 : 0.9}
                  />
                );
              })}

              {/* Core */}
              <circle cx={CX} cy={CY} r={40} fill="url(#context-core-glow)" />
              <circle
                cx={CX}
                cy={CY}
                r={20}
                fill="color-mix(in srgb, var(--color-bg) 78%, transparent)"
                stroke="var(--color-accent)"
                strokeWidth="1"
                strokeOpacity={0.7}
              />
              <circle
                cx={CX}
                cy={CY}
                r={25}
                fill="none"
                stroke="var(--color-accent)"
                strokeWidth="0.8"
                strokeOpacity={0.28}
              />
              <text
                x={CX}
                y={CY + 1}
                textAnchor="middle"
                dominantBaseline="middle"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: 13,
                  fill: 'var(--color-accent)',
                }}
              >
                {shownCount}
              </text>
              <text
                x={CX}
                y={CY + 38}
                textAnchor="middle"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: 7,
                  letterSpacing: '0.24em',
                  fill: 'var(--color-text-tertiary)',
                }}
              >
                IN FOCUS
              </text>

              {/* Nodes */}
              {placed.map((p) => {
                const meta = KIND_META[p.node.kind];
                const isSelected = selected?.id === p.node.id;
                const isFocused = focusedId === p.node.id;
                const isActive = highlightedId === p.node.id;
                const dim =
                  highlightedId !== null &&
                  !isActive &&
                  !neighbourIds.has(p.node.id);
                const Icon = meta.icon;
                // Size still encodes how often the signal was mentioned, but the
                // glyph itself now tells files, mail and topics apart at a glance.
                const size = Math.min(20, 12 + Math.sqrt(p.node.count) * 1.8);

                return (
                  <g
                    key={p.node.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${meta.label}: ${p.node.label}, ${p.node.count} mentions`}
                    onClick={() => {
                      if (suppressNodeClick.current) return;
                      setSelectedId(isSelected ? null : p.node.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setSelectedId(isSelected ? null : p.node.id);
                      }
                    }}
                    onPointerDown={(event) => beginNodeDrag(event, p)}
                    onPointerMove={moveNodeDrag}
                    onPointerUp={endNodeDrag}
                    onPointerCancel={endNodeDrag}
                    onFocus={(event) =>
                      // Only keyboard focus gets a ring; a mouse click already
                      // shows the selection ring.
                      setFocusedId(
                        event.currentTarget.matches(':focus-visible') ? p.node.id : null,
                      )
                    }
                    onBlur={() => setFocusedId(null)}
                    onMouseEnter={() => setHoveredId(p.node.id)}
                    onMouseLeave={() => setHoveredId(null)}
                    style={{
                      cursor: 'grab',
                      opacity: dim ? 0.22 : 1,
                      touchAction: 'none',
                      userSelect: 'none',
                      // The browser's focus ring is a rectangle around the
                      // group's bounding box, which looks wrong on a round
                      // node. The rings below replace it.
                      outline: 'none',
                    }}
                  >
                    <circle cx={p.x} cy={p.y} r={size / 2 + 8} fill="transparent" />
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={size * 0.72}
                      fill={`color-mix(in srgb, ${meta.color} ${
                        isSelected ? 45 : isActive ? 32 : 16
                      }%, transparent)`}
                      stroke={meta.color}
                      strokeWidth={isSelected ? 1.8 : isActive ? 1.2 : 0.8}
                      strokeOpacity={isSelected ? 1 : isActive ? 0.9 : 0.5}
                    />
                    {isSelected && (
                      <>
                        <circle
                          cx={p.x}
                          cy={p.y}
                          r={size * 0.72 + 3}
                          fill="none"
                          stroke={meta.color}
                          strokeWidth={1.6}
                          strokeOpacity={0.95}
                        />
                        <circle
                          cx={p.x}
                          cy={p.y}
                          r={size * 0.72 + 5.5}
                          fill="none"
                          stroke={meta.color}
                          strokeWidth={2.4}
                          strokeOpacity={0.18}
                        />
                      </>
                    )}
                    {isFocused && !isSelected && (
                      <circle
                        cx={p.x}
                        cy={p.y}
                        r={size * 0.72 + 3}
                        fill="none"
                        stroke={meta.color}
                        strokeWidth={1.2}
                        strokeDasharray="2 2"
                        strokeOpacity={0.9}
                      />
                    )}
                    <g
                      transform={`translate(${p.x - size / 2} ${p.y - size / 2}) scale(${size / 24})`}
                      style={{ pointerEvents: 'none' }}
                    >
                      <Icon size={24} color={meta.color} strokeWidth={1.9} />
                    </g>
                  </g>
                );
              })}

              {placed.map((p) => (
                <NodeLabel key={`label-${p.node.id}`} placed={p} selected={selected?.id === p.node.id} />
              ))}

              {overflow.map((o) => {
                const anchor = OVERFLOW_POS[o.kind].anchor;
                const dx = anchor === 'start' ? 11 : anchor === 'end' ? -11 : 0;
                return (
                  <g key={`overflow-${o.kind}`}>
                    <circle
                      cx={o.x}
                      cy={o.y}
                      r={7}
                      fill="color-mix(in srgb, var(--color-bg) 70%, transparent)"
                      stroke={KIND_META[o.kind].color}
                      strokeOpacity={0.5}
                      strokeDasharray="2 2"
                    />
                    <text
                      x={o.x + dx}
                      y={o.y + 2.5}
                      textAnchor={anchor}
                      style={{
                        fontFamily: 'var(--font-hud)',
                        fontSize: 7,
                        fill: 'var(--color-text-tertiary)',
                      }}
                    >
                      +{o.count} more
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </HudFrame>
      </div>

      {/* Details rail: filters, selection details and the footer */}
      <div
        className={
          expanded
            ? 'flex shrink-0 flex-col min-h-0'
            : 'flex flex-1 flex-col min-h-0'
        }
        style={
          expanded
            ? { borderLeft: '1px solid var(--color-border)', width: detailRailWidth }
            : undefined
        }
      >
      {/* Filters */}
      <div className="flex items-center gap-1.5 px-3 pt-2.5 shrink-0">
        {KINDS.map((kind) => {
          const meta = KIND_META[kind];
          const active = activeKinds.has(kind);
          const count = graph.counts[kind];
          const Icon = meta.icon;
          return (
            <button
              key={kind}
              type="button"
              onClick={() => toggleKind(kind)}
              aria-pressed={active}
              title={`${active ? 'Hide' : 'Show'} ${meta.label.toLowerCase()}`}
              className="flex items-center gap-1 px-1.5 py-1 cursor-pointer"
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: detailFont(8),
                letterSpacing: '0.1em',
                color: active ? meta.color : 'var(--color-text-tertiary)',
                background: active
                  ? `color-mix(in srgb, ${meta.color} 10%, transparent)`
                  : 'transparent',
                border: `1px solid ${active ? `color-mix(in srgb, ${meta.color} 40%, transparent)` : 'var(--color-border)'}`,
                borderRadius: 2,
                opacity: count === 0 ? 0.45 : 1,
              }}
            >
              <Icon size={10} />
              {meta.short}
              <span style={{ opacity: 0.75 }}>{count}</span>
            </button>
          );
        })}
      </div>

      {/* Details */}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2.5">
        {selected ? (
          <div>
            <div className="flex items-start gap-2">
              <span
                style={{
                  width: 5,
                  height: 5,
                  marginTop: 5,
                  borderRadius: 9999,
                  background: KIND_META[selected.kind].color,
                  flexShrink: 0,
                }}
              />
              <div className="min-w-0 flex-1">
                <div
                  className="break-words"
                  style={{
                    fontFamily: 'var(--font-hud)',
                    fontSize: detailFont(11),
                    color: 'var(--color-text)',
                  }}
                >
                  {selected.label}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--font-hud)',
                    fontSize: detailFont(7.5),
                    letterSpacing: '0.16em',
                    color: 'var(--color-text-tertiary)',
                    marginTop: 3,
                  }}
                >
                  {KIND_META[selected.kind].short} · {selected.count}{' '}
                  {selected.count === 1 ? 'MENTION' : 'MENTIONS'} · {selected.messageIds.length}{' '}
                  {selected.messageIds.length === 1 ? 'MESSAGE' : 'MESSAGES'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                aria-label="Clear selection"
                className="cursor-pointer p-0.5"
                style={{ color: 'var(--color-text-tertiary)', background: 'transparent', border: 'none' }}
              >
                <Crosshair size={12} />
              </button>
            </div>

            {selected.kind === 'email' && (
              <div className="mt-3">
                <div
                  style={{
                    fontFamily: 'var(--font-hud)',
                    fontSize: detailFont(9),
                    letterSpacing: '0.18em',
                    color: 'var(--color-text-tertiary)',
                    marginBottom: 6,
                  }}
                >
                  ARCHIVED MAIL
                </div>
                {archivedMail.loading ? (
                  <div
                    style={{
                      fontFamily: 'var(--font-hud)',
                      fontSize: detailFont(10),
                      color: 'var(--color-text-tertiary)',
                    }}
                  >
                    Searching the mail index…
                  </div>
                ) : archivedMail.error ? (
                  <div
                    role="alert"
                    style={{
                      fontFamily: 'var(--font-hud)',
                      fontSize: detailFont(10),
                      lineHeight: 1.6,
                      color: 'var(--color-error)',
                    }}
                  >
                    {archivedMail.error}
                  </div>
                ) : archivedMail.messages.length === 0 ? (
                  <div
                    style={{
                      fontFamily: 'var(--font-hud)',
                      fontSize: detailFont(10),
                      lineHeight: 1.6,
                      color: 'var(--color-text-tertiary)',
                    }}
                  >
                    No archived mail from this address.
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {archivedMail.messages.map((message) => {
                      const readId = `email:${message.docId}`;
                      const isMine = speakingId === readId;
                      const busy = isMine && (ttsState === 'loading' || ttsState === 'speaking');
                      const spokenText = [message.subject, message.body]
                        .filter(Boolean)
                        .join('. ');
                      const language = detectLanguage(spokenText);
                      return (
                        <div
                          key={message.docId}
                          style={{
                            background: 'color-mix(in srgb, var(--color-accent) 4%, transparent)',
                            borderLeft:
                              '1px solid color-mix(in srgb, var(--color-accent-purple) 55%, transparent)',
                            borderRadius: 1,
                            padding: '6px 8px',
                          }}
                        >
                          <div className="flex items-start gap-2">
                            <div className="min-w-0 flex-1">
                              <div
                                style={{
                                  fontFamily: 'var(--font-hud)',
                                  fontSize: detailFont(11.5),
                                  lineHeight: 1.35,
                                  color: 'var(--color-text)',
                                }}
                              >
                                {message.subject || '(no subject)'}
                              </div>
                              <div
                                style={{
                                  fontFamily: 'var(--font-hud)',
                                  fontSize: detailFont(9),
                                  color: 'var(--color-text-tertiary)',
                                  marginTop: 2,
                                }}
                              >
                                {[message.from, formatEmailDate(message.date)]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                busy
                                  ? stop()
                                  : speak(readId, spokenText, {
                                      voiceId: language ? voiceIds?.[language] : undefined,
                                      language: language ?? undefined,
                                    })
                              }
                              title={
                                busy
                                  ? ttsState === 'loading'
                                    ? 'Synthesizing…'
                                    : 'Stop reading'
                                  : 'Read this email aloud'
                              }
                              aria-label={busy ? 'Stop reading email' : 'Read email aloud'}
                              className="cursor-pointer p-1"
                              style={{
                                color: busy
                                  ? 'var(--color-accent)'
                                  : 'var(--color-text-tertiary)',
                                background: 'transparent',
                                border: 'none',
                                flexShrink: 0,
                              }}
                            >
                              {busy ? <Square size={13} /> : <Volume2 size={13} />}
                            </button>
                          </div>
                          <div
                            style={{
                              maxHeight: 200,
                              overflowY: 'auto',
                              marginTop: 6,
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                              fontFamily: 'var(--font-hud)',
                              fontSize: detailFont(11),
                              lineHeight: 1.6,
                              color: 'var(--color-text-secondary)',
                            }}
                          >
                            {message.body || '(no body)'}
                          </div>
                          {ttsErrorId === readId && ttsError && (
                            <div
                              role="alert"
                              style={{
                                fontFamily: 'var(--font-hud)',
                                fontSize: detailFont(9.5),
                                marginTop: 4,
                                color: 'var(--color-error)',
                              }}
                            >
                              {ttsError}
                            </div>
                          )}
                          {message.actionable && (
                            <div
                              className="flex flex-wrap items-center gap-2"
                              style={{ marginTop: 6 }}
                            >
                              <button
                                type="button"
                                disabled={mailActionBusy === message.docId}
                                onClick={() => runMailAction(message.docId, 'read')}
                                title="Mark this email as read in the mailbox"
                                className="cursor-pointer flex items-center gap-1"
                                style={{
                                  fontFamily: 'var(--font-hud)',
                                  fontSize: detailFont(9),
                                  padding: '2px 7px',
                                  borderRadius: 1,
                                  border:
                                    '1px solid color-mix(in srgb, var(--color-accent) 32%, transparent)',
                                  background: 'transparent',
                                  color: 'var(--color-text-secondary)',
                                  opacity: mailActionBusy === message.docId ? 0.45 : 1,
                                }}
                              >
                                {mailActionBusy === message.docId ? (
                                  <Loader2 size={10} className="animate-spin" />
                                ) : (
                                  <Check size={10} />
                                )}
                                Mark read
                              </button>
                              <button
                                type="button"
                                disabled={mailActionBusy === message.docId}
                                onClick={() => {
                                  if (mailActionConfirm === message.docId) {
                                    runMailAction(message.docId, 'trash');
                                  } else {
                                    setMailActionConfirm(message.docId);
                                  }
                                }}
                                title="Move this email to Trash (recoverable in your mail client)"
                                className="cursor-pointer flex items-center gap-1"
                                style={{
                                  fontFamily: 'var(--font-hud)',
                                  fontSize: detailFont(9),
                                  padding: '2px 7px',
                                  borderRadius: 1,
                                  border:
                                    mailActionConfirm === message.docId
                                      ? '1px solid var(--color-error)'
                                      : '1px solid color-mix(in srgb, var(--color-error) 32%, transparent)',
                                  background:
                                    mailActionConfirm === message.docId
                                      ? 'color-mix(in srgb, var(--color-error) 14%, transparent)'
                                      : 'transparent',
                                  color:
                                    mailActionConfirm === message.docId
                                      ? 'var(--color-error)'
                                      : 'var(--color-text-secondary)',
                                  opacity: mailActionBusy === message.docId ? 0.45 : 1,
                                }}
                              >
                                <Trash2 size={10} />
                                {mailActionConfirm === message.docId ? 'Confirm?' : 'Trash'}
                              </button>
                              {mailActionNotice[message.docId] && (
                                <span
                                  style={{
                                    fontFamily: 'var(--font-hud)',
                                    fontSize: detailFont(9),
                                    color: mailActionNotice[message.docId].ok
                                      ? 'var(--color-accent)'
                                      : 'var(--color-error)',
                                  }}
                                >
                                  {mailActionNotice[message.docId].text}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {selected.snippets.length > 0 ? (
              <div className="mt-2.5 flex flex-col gap-1.5">
                {selected.snippets.map((snippet, index) => (
                  <button
                    key={`${snippet.messageId}-${index}`}
                    type="button"
                    onClick={() => jumpToMessage(snippet.messageId)}
                    title="Jump to this message"
                    className="text-left cursor-pointer px-2 py-1.5"
                    style={{
                      background: 'color-mix(in srgb, var(--color-accent) 4%, transparent)',
                      borderLeft: `1px solid color-mix(in srgb, ${KIND_META[selected.kind].color} 55%, transparent)`,
                      borderRadius: 1,
                      fontFamily: 'var(--font-hud)',
                      fontSize: detailFont(9),
                      lineHeight: 1.6,
                      color: 'var(--color-text-secondary)',
                    }}
                  >
                    <span
                      style={{
                        fontSize: detailFont(7),
                        letterSpacing: '0.16em',
                        color: KIND_META[selected.kind].color,
                        marginRight: 6,
                      }}
                    >
                      {snippet.role === 'user' ? 'YOU' : 'JARVIS'}
                    </span>
                    {snippet.text}
                  </button>
                ))}
              </div>
            ) : (
              <div
                className="mt-2"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: detailFont(8.5),
                  color: 'var(--color-text-tertiary)',
                  lineHeight: 1.7,
                }}
              >
                No quotable context yet — the reference lives in an attachment.
              </div>
            )}

            {selected.kind === 'file' && (
              <button
                type="button"
                onClick={() => summarizeFile(selected.label)}
                className="mt-2 w-full cursor-pointer py-1.5 flex items-center justify-center gap-1.5"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: detailFont(8),
                  letterSpacing: '0.18em',
                  color: 'var(--color-accent)',
                  background: 'color-mix(in srgb, var(--color-accent) 8%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--color-accent) 45%, transparent)',
                  borderRadius: 2,
                }}
              >
                <Sparkles size={10} />
                SUMMARIZE FILE
              </button>
            )}
            <button
              type="button"
              onClick={() => jumpToMessage(selected.messageIds[0])}
              className="mt-2 w-full cursor-pointer py-1.5"
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: detailFont(8),
                letterSpacing: '0.18em',
                color: 'var(--color-accent)',
                background: 'color-mix(in srgb, var(--color-accent) 6%, transparent)',
                border: '1px solid color-mix(in srgb, var(--color-accent) 32%, transparent)',
                borderRadius: 2,
              }}
            >
              LOCATE IN TRANSCRIPT
            </button>
            <button
              type="button"
              onClick={() =>
                ask(
                  `Tell me what "${selected.label}" is about and how it relates to this conversation.`,
                )
              }
              className="mt-2 w-full cursor-pointer py-1.5"
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: detailFont(8),
                letterSpacing: '0.18em',
                color: 'var(--color-text-secondary)',
                background: 'transparent',
                border: '1px solid color-mix(in srgb, var(--color-accent) 25%, transparent)',
                borderRadius: 2,
              }}
            >
              ASK ABOUT THIS
            </button>
          </div>
        ) : graph.nodes.length > 0 ? (
          <div>
            <div
              style={{
                fontFamily: 'var(--font-hud)',
                fontSize: detailFont(9.5),
                letterSpacing: '0.18em',
                color: 'var(--color-text-tertiary)',
                marginBottom: 8,
              }}
            >
              LINKED SIGNALS
            </div>
            <div className="flex flex-col gap-0.5">
              {visibleNodes.slice(0, 8).map((node) => {
                const MetaIcon = KIND_META[node.kind].icon;
                return (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(node.id);
                      jumpToMessage(node.messageIds[0]);
                    }}
                    className="flex items-center gap-2 px-1.5 py-1.5 cursor-pointer text-left"
                    style={{ background: 'transparent', border: 'none', borderRadius: 2 }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'color-mix(in srgb, var(--color-accent) 5%, transparent)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <MetaIcon
                      size={13}
                      style={{ color: KIND_META[node.kind].color, flexShrink: 0 }}
                    />
                    <span
                      className="truncate"
                      style={{
                        fontFamily: 'var(--font-hud)',
                        fontSize: detailFont(11.5),
                        lineHeight: 1.4,
                        color: 'var(--color-text-secondary)',
                        flex: 1,
                      }}
                    >
                      {node.label}
                    </span>
                    <span
                      style={{
                        fontFamily: 'var(--font-hud)',
                        fontSize: detailFont(10),
                        color: 'var(--color-text-tertiary)',
                        flexShrink: 0,
                      }}
                    >
                      {node.count}
                    </span>
                  </button>
                );
              })}
            </div>
            {graph.nodes.length > 8 && (
              <div
                className="mt-1.5 px-1.5"
                style={{
                  fontFamily: 'var(--font-hud)',
                  fontSize: detailFont(9.5),
                  color: 'var(--color-text-tertiary)',
                }}
              >
                +{graph.nodes.length - 8} more in the map
              </div>
            )}
          </div>
        ) : (
          <div
            style={{
              fontFamily: 'var(--font-hud)',
              fontSize: detailFont(8.5),
              lineHeight: 1.9,
              color: 'var(--color-text-tertiary)',
            }}
          >
            Files, email addresses, calendar events and recurring topics are mapped automatically as you talk.
          </div>
        )}
      </div>

      <div
        className="shrink-0 px-3 py-1.5 flex items-center justify-between"
        style={{ borderTop: '1px solid var(--color-border-subtle)' }}
      >
        <span
          style={{
            fontFamily: 'var(--font-hud)',
            fontSize: detailFont(7),
            letterSpacing: '0.2em',
            color: 'var(--color-text-tertiary)',
          }}
        >
          DESKTOP ONLY
        </span>
        <span
          style={{
            fontFamily: 'var(--font-hud)',
            fontSize: detailFont(7),
            letterSpacing: '0.2em',
            color: 'color-mix(in srgb, var(--color-accent) 50%, transparent)',
          }}
        >
          CLICK A NODE
        </span>
      </div>
      </div>
      </div>
      </aside>
    </>
  );
}

