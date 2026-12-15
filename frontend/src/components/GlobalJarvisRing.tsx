import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useAppStore } from '../lib/store';
import { JarvisRing } from './JarvisRing';

// The orb keeps its distance from one corner, so it follows the window when the
// browser grows or shrinks. Only the offsets are saved, never a screen position.
const OFFSET_KEY = 'myjarvis-hud-ring-offsets';
const SCALE_KEY = 'myjarvis-hud-ring-scales';
const LEGACY_KEY = 'myjarvis-hud-ring-pos';
const MARGIN = 16;
// The header row with the bell and the camera icon; keep the orb below it.
const TOP_MARGIN = 52;
const MIN_SCALE = 0.6;
const MAX_SCALE = 2;
const SCALE_STEP = 0.1;
// The panels publish themselves with these attributes. The orb uses their
// inner edges as the borders of its stage, so it never sits on top of the left
// menu or the Context Field.
const SIDEBAR_SELECTOR = '[data-hud-inset="sidebar"]';
const CONTEXT_SELECTOR = '[data-hud-inset="context-field"]';

type Anchor = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
interface Offset {
  dx: number;
  dy: number;
}
type OffsetMap = Record<string, Offset>;
interface Pos {
  x: number;
  y: number;
}
interface Viewport {
  w: number;
  h: number;
}
interface Insets {
  left: number;
  right: number;
}
const NO_INSETS: Insets = { left: 0, right: 0 };

const DEFAULT_ANCHOR: Anchor = 'top-right';
const DEFAULT_OFFSET: Offset = { dx: MARGIN, dy: TOP_MARGIN };

const viewKey = (pathname: string) => pathname || '/';

function isOffset(value: unknown): value is Offset {
  const o = value as Offset | null;
  return (
    !!o &&
    typeof o.dx === 'number' &&
    typeof o.dy === 'number' &&
    Number.isFinite(o.dx) &&
    Number.isFinite(o.dy)
  );
}

function isPos(value: unknown): value is Pos {
  const p = value as Pos | null;
  return !!p && typeof p.x === 'number' && typeof p.y === 'number';
}

function readMap(): OffsetMap {
  try {
    const raw = localStorage.getItem(OFFSET_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out: OffsetMap = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (isOffset(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeOffset(pathname: string, off: Offset) {
  try {
    const map = readMap();
    map[viewKey(pathname)] = { dx: Math.round(off.dx), dy: Math.round(off.dy) };
    localStorage.setItem(OFFSET_KEY, JSON.stringify(map));
  } catch {
    /* storage may be blocked; the orb still works */
  }
}

function readScaleMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SCALE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeScale(pathname: string, scale: number) {
  try {
    const map = readScaleMap();
    map[viewKey(pathname)] = scale;
    localStorage.setItem(SCALE_KEY, JSON.stringify(map));
  } catch {
    /* storage may be blocked; the orb still works */
  }
}

// Older versions saved a screen position per view. Read it once so the orb
// does not jump after the update.
function readLegacyPos(pathname: string): Pos | null {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (isPos(data)) return data;
    if (data && typeof data === 'object') {
      const map = data as Record<string, unknown>;
      const hit = map[viewKey(pathname)] ?? map['*'];
      if (isPos(hit)) return hit;
    }
  } catch {
    /* ignore */
  }
  return null;
}

// ── The one place calculation ─────────────────────────────────────────
// Size and spot follow from the offsets, the scale, the anchor and the
// viewport. Nothing else sets the spot, so the orb cannot jump.

function ringSize(scale: number, emptyChat: boolean, viewport: Viewport): number {
  const min = Math.min(viewport.w, viewport.h);
  const base = Math.min(200, Math.max(64, min * 0.16));
  return Math.round(base * scale * (emptyChat ? 1.25 : 1));
}

// The free area between the left menu and the Context Field. The offsets are
// measured from that area, so the orb slides along when a panel opens and back
// when it closes.
function stage(viewport: Viewport, insets: Insets): { left: number; right: number } {
  const left = Math.max(0, insets.left);
  const right = Math.max(left + MARGIN * 2 + 1, viewport.w - Math.max(0, insets.right));
  return { left, right };
}

function place(
  off: Offset,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Pos {
  const { left, right } = stage(viewport, insets);
  const maxDx = Math.max(MARGIN, right - left - size - MARGIN);
  const maxDy = Math.max(MARGIN, viewport.h - size - MARGIN);
  const dx = Math.min(Math.max(MARGIN, off.dx), maxDx);
  const dy = Math.min(Math.max(MARGIN, off.dy), maxDy);
  const rawX = anchor.endsWith('right') ? right - size - dx : left + dx;
  return {
    // Never off-screen, also when the orb is bigger than the free strip.
    x: Math.min(Math.max(left + MARGIN, rawX), Math.max(left + MARGIN, right - size - MARGIN)),
    y: anchor.startsWith('bottom') ? viewport.h - size - dy : dy,
  };
}

function offsetOf(
  p: Pos,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Offset {
  const { left, right } = stage(viewport, insets);
  return {
    dx: anchor.endsWith('right') ? right - size - p.x : p.x - left,
    dy: anchor.startsWith('bottom') ? viewport.h - size - p.y : p.y,
  };
}

function clampPos(p: Pos, size: number, viewport: Viewport, insets: Insets = NO_INSETS): Pos {
  const { left, right } = stage(viewport, insets);
  const maxX = Math.max(left + MARGIN, right - size - MARGIN);
  const maxY = Math.max(MARGIN, viewport.h - size - MARGIN);
  return {
    x: Math.min(Math.max(left + MARGIN, p.x), maxX),
    y: Math.min(Math.max(MARGIN, p.y), maxY),
  };
}

// On a new (empty) chat the orb belongs in the open space above the
// "AWAITING INSTRUCTION" title, not in a corner.
function emptyChatOffset(
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  insets: Insets = NO_INSETS,
): Offset | null {
  const el = document.querySelector('[data-hud-anchor="empty-chat"]');
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  const y = rect.top - size - 24;
  if (y < MARGIN) return null;
  return offsetOf(
    { x: rect.left + rect.width / 2 - size / 2, y },
    size,
    anchor,
    viewport,
    insets,
  );
}

/** Saved spot of a view, or the default spot of that view. */
function offsetsForView(
  pathname: string,
  size: number,
  anchor: Anchor,
  viewport: Viewport,
  emptyChat: boolean,
  insets: Insets = NO_INSETS,
): { offsets: Offset; isNew: boolean } {
  const saved = readMap()[viewKey(pathname)];
  if (saved) return { offsets: saved, isNew: false };
  const legacy = readLegacyPos(pathname);
  if (legacy) {
    return { offsets: offsetOf(legacy, size, anchor, viewport, insets), isNew: true };
  }
  const spot = emptyChat ? emptyChatOffset(size, anchor, viewport, insets) : null;
  return { offsets: spot ?? DEFAULT_OFFSET, isNew: true };
}

// Measure the free area from the real panels. A panel that is not mounted or
// has no width does not narrow the stage.
function readInsets(): Insets {
  if (typeof document === 'undefined') return NO_INSETS;
  let left = 0;
  let right = 0;
  const sidebar = document.querySelector<HTMLElement>(SIDEBAR_SELECTOR);
  if (sidebar) {
    const rect = sidebar.getBoundingClientRect();
    if (rect.width > 0 && rect.left <= 1) left = Math.max(0, Math.round(rect.right));
  }
  const panel = document.querySelector<HTMLElement>(CONTEXT_SELECTOR);
  if (panel) {
    const rect = panel.getBoundingClientRect();
    if (rect.width > 0 && rect.right >= window.innerWidth - 1) {
      right = Math.max(0, Math.round(window.innerWidth - rect.left));
    }
  }
  return { left, right };
}

function useInsets(): Insets {
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const contextExpanded = useAppStore((s) => s.contextFieldExpanded);
  const contextWidth = useAppStore((s) => s.contextFieldWidth);
  const [insets, setInsets] = useState<Insets>(NO_INSETS);

  useEffect(() => {
    const update = () => setInsets(readInsets());
    update();
    // The menu slides in 200 ms, and the panel can start after this effect.
    const fast = window.setTimeout(update, 60);
    const slow = window.setTimeout(update, 260);
    const nodes = [
      document.querySelector<HTMLElement>(SIDEBAR_SELECTOR),
      document.querySelector<HTMLElement>(CONTEXT_SELECTOR),
    ].filter((node): node is HTMLElement => node !== null);
    const observer = new ResizeObserver(update);
    nodes.forEach((node) => observer.observe(node));
    window.addEventListener('resize', update);
    return () => {
      window.clearTimeout(fast);
      window.clearTimeout(slow);
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [sidebarOpen, contextExpanded, contextWidth]);

  return insets;
}

export function GlobalJarvisRing() {
  const location = useLocation();
  const navigate = useNavigate();
  const streamState = useAppStore((s) => s.streamState);
  const messages = useAppStore((s) => s.messages);
  const initialScale =
    readScaleMap()[viewKey(location.pathname)] ??
    (useAppStore.getState().settings.hudRingScale ?? 1);
  const [scale, setScale] = useState<number>(initialScale);
  const anchor: Anchor =
    (useAppStore((s) => s.settings.hudRingAnchor) ?? DEFAULT_ANCHOR) as Anchor;
  const speechEnabled = useAppStore((s) => s.settings.speechEnabled ?? false);

  const [speechState, setSpeechState] = useState<'idle' | 'recording' | 'transcribing'>('idle');
  const speechStateRef = useRef(speechState);
  speechStateRef.current = speechState;

  const [hint, setHint] = useState('');
  const [viewport, setViewport] = useState<Viewport>(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));
  // Room taken by the left menu and the Context Field. The orb stays inside
  // the strip that is left, and moves with it when either panel opens.
  const insets = useInsets();

  const isEmptyChat =
    (location.pathname === '/' || location.pathname === '') &&
    messages.length === 0 &&
    !streamState.isStreaming;

  const [offsets, setOffsets] = useState<Offset>(() => {
    const vp = { w: window.innerWidth, h: window.innerHeight };
    const size = ringSize(scale, isEmptyChat, vp);
    return offsetsForView(location.pathname, size, anchor, vp, isEmptyChat).offsets;
  });
  // A temporary spot while Jarvis answers. It never overwrites the saved spot.
  const [parked, setParked] = useState<Offset | null>(null);
  const [dragging, setDragging] = useState(false);
  const [gliding, setGliding] = useState(false);
  // De grootte-knoppen (−/+) worden alleen getoond als Option/Alt ingedrukt is.
  const [altHeld, setAltHeld] = useState(false);
  const [hovering, setHovering] = useState(false);

  // Derived spot: the only place the position is computed.
  const size = ringSize(scale, isEmptyChat, viewport);
  const pos = place(parked ?? offsets, size, anchor, viewport, insets);

  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;
  const posRef = useRef(pos);
  posRef.current = pos;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const insetsRef = useRef(insets);
  insetsRef.current = insets;
  const emptyRef = useRef(isEmptyChat);
  emptyRef.current = isEmptyChat;

  const dragOffset = useRef<Pos>({ x: 0, y: 0 });
  const movedRef = useRef(false);
  const downRef = useRef<Pos>({ x: 0, y: 0 });
  const hintTimer = useRef(0);
  const glideTimer = useRef(0);

  const glide = () => {
    setGliding(true);
    window.clearTimeout(glideTimer.current);
    glideTimer.current = window.setTimeout(() => setGliding(false), 700);
  };

  const showHint = (text: string) => {
    setHint(text);
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => setHint(''), 4000);
  };

  useEffect(() => {
    const onState = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      if (detail === 'idle' || detail === 'recording' || detail === 'transcribing') {
        setSpeechState(detail);
      }
    };
    window.addEventListener('myjarvis-speech-state', onState);
    return () => window.removeEventListener('myjarvis-speech-state', onState);
  }, []);

  useEffect(
    () => () => {
      window.clearTimeout(hintTimer.current);
      window.clearTimeout(glideTimer.current);
    },
    [],
  );

  // One effect for the spot of a view: load it, save it when it is new, glide
  // to it. It runs on a route change only. A first message changes the size,
  // not the spot, so the orb does not jump.
  useEffect(() => {
    const t = window.setTimeout(() => {
      const vp = viewportRef.current;
      const nextScale =
        readScaleMap()[viewKey(location.pathname)] ??
        (useAppStore.getState().settings.hudRingScale ?? 1);
      setScale(nextScale);
      scaleRef.current = nextScale;
      const s = ringSize(nextScale, emptyRef.current, vp);
      const { offsets: next, isNew } = offsetsForView(
        location.pathname,
        s,
        anchorRef.current,
        vp,
        emptyRef.current,
        insetsRef.current,
      );
      if (isNew) writeOffset(location.pathname, next);
      setOffsets(next);
      glide();
    }, 140);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname]);

  // Moving the anchor keeps the orb where it is on screen, then stores the
  // offsets from the new corner.
  const prevAnchor = useRef(anchor);
  useEffect(() => {
    if (prevAnchor.current === anchor) return;
    const old = prevAnchor.current;
    prevAnchor.current = anchor;
    const vp = viewportRef.current;
    const s = sizeRef.current;
    const abs = place(offsetsRef.current, s, old, vp, insetsRef.current);
    const next = offsetOf(abs, s, anchor, vp, insetsRef.current);
    setOffsets(next);
    writeOffset(location.pathname, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor]);

  // Only the viewport changes here; size and spot follow from it.
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Alt+- and Alt++ change the scale. The value is saved per view, like the offset.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      let dir = 0;
      // macOS levert met Option vaak een speciaal teken (–, ±, ≠) in e.key,
      // dus we kijken eerst naar de fysieke toets (e.code) en vallen daarna
      // terug op e.key.
      if (e.code === 'Minus' || e.key === '-' || e.key === '_' || e.key === '–' || e.key === '—') dir = -1;
      else if (e.code === 'Equal' || e.key === '+' || e.key === '=' || e.key === '±' || e.key === '≠') dir = 1;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      changeScale(dir);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [location.pathname]);

  // Houd bij of Option/Alt ingedrukt is, zodat de grootte-knoppen alleen dan
  // zichtbaar zijn.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || e.altKey) setAltHeld(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === 'Alt' || !e.altKey) setAltHeld(false);
    };
    const reset = () => setAltHeld(false);
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, []);

  // While Jarvis answers, the orb steps aside if it sits in the middle.
  useEffect(() => {
    if (!streamState.isStreaming || dragging) return;
    const p = posRef.current;
    const s = sizeRef.current;
    const inCenter =
      Math.abs(p.x + s / 2 - window.innerWidth / 2) < window.innerWidth * 0.3 &&
      Math.abs(p.y + s / 2 - window.innerHeight / 2) < window.innerHeight * 0.3;
    if (inCenter) setParked(DEFAULT_OFFSET);
  }, [streamState.isStreaming, dragging]);

  useEffect(() => {
    if (!streamState.isStreaming) setParked(null);
  }, [streamState.isStreaming]);

  const changeScale = (dir: number) => {
    const next =
      Math.round(
        Math.min(MAX_SCALE, Math.max(MIN_SCALE, scaleRef.current + dir * SCALE_STEP)) * 100,
      ) / 100;
    setScale(next);
    scaleRef.current = next;
    writeScale(location.pathname, next);
  };

  const activate = () => {
    if (!speechEnabled) {
      showHint('Voice is off. Turn it on in Settings.');
      return;
    }
    window.dispatchEvent(new CustomEvent('myjarvis-mic-toggle'));
    window.clearTimeout(hintTimer.current);
    hintTimer.current = window.setTimeout(() => {
      if (speechStateRef.current !== 'recording') {
        showHint('Voice did not start. Check Settings → Speech.');
      }
    }, 1500);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    movedRef.current = false;
    downRef.current = { x: e.clientX, y: e.clientY };
    setDragging(true);
    setParked(null);
    dragOffset.current = { x: e.clientX - pos.x, y: e.clientY - pos.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!dragging) return;
    if (Math.hypot(e.clientX - downRef.current.x, e.clientY - downRef.current.y) > 5) {
      movedRef.current = true;
    }
    const vp = viewportRef.current;
    const s = sizeRef.current;
    const next = clampPos(
      { x: e.clientX - dragOffset.current.x, y: e.clientY - dragOffset.current.y },
      s,
      vp,
      insetsRef.current,
    );
    setOffsets(offsetOf(next, s, anchorRef.current, vp, insetsRef.current));
  };

  const onPointerUp = () => {
    if (!dragging) return;
    setDragging(false);
    writeOffset(location.pathname, offsetsRef.current);
  };

  const ringState =
    streamState.isStreaming ? 'processing' : speechState === 'recording' ? 'listening' : 'idle';

  return (
    <div
      data-hud-ring
      role="button"
      tabIndex={0}
      aria-label="Start or stop voice input"
      className="fixed z-[60] select-none group"
      style={{
        left: pos.x,
        top: pos.y,
        width: size,
        height: size,
        transition: dragging
          ? 'none'
          : gliding
            ? 'left 0.7s cubic-bezier(0.22, 1, 0.36, 1), top 0.7s cubic-bezier(0.22, 1, 0.36, 1), width 0.25s ease-out, height 0.25s ease-out'
            : 'left 0.3s ease-out, top 0.3s ease-out, width 0.25s ease-out, height 0.25s ease-out',
        cursor: dragging ? 'grabbing' : 'pointer',
        filter: 'drop-shadow(0 0 20px var(--color-accent-glow))',
        outline: 'none',
      }}
      onClick={() => {
        // A drag must not start or stop the voice.
        if (movedRef.current) return;
        activate();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onPointerEnter={() => setHovering(true)}
      onPointerLeave={() => setHovering(false)}
    >
      <div
        style={{
          transform: gliding ? 'scale(1.06)' : 'scale(1)',
          transition: 'transform 0.7s cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <JarvisRing
          size={size}
          state={ringState}
          showStatus={false}
          recording={speechState === 'recording'}
        />
      </div>

      {altHeld && hovering && (
      <div
        className="absolute flex items-center gap-1 opacity-100 transition-opacity"
        style={{
          top: -22,
          left: '50%',
          transform: 'translateX(-50%)',
          pointerEvents: 'auto',
        }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            changeScale(-1);
          }}
          className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold cursor-pointer"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
          title="Kleiner (Alt + -)"
        >
          −
        </button>
        <span
          className="text-[9px] tabular-nums px-1"
          style={{ color: 'var(--color-text-secondary)' }}
        >
          {Math.round(scale * 100)}%
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            changeScale(1);
          }}
          className="w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-bold cursor-pointer"
          style={{
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
          }}
          title="Groter (Alt + +)"
        >
          +
        </button>
      </div>
      )}

      {hint && (
        <div
          className="absolute rounded-lg px-2.5 py-1.5 whitespace-nowrap"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            navigate('/settings#speech');
          }}
          style={{
            top: '100%',
            left: '50%',
            transform: 'translateX(-50%)',
            marginTop: 6,
            background: 'var(--color-bg-secondary)',
            border: '1px solid var(--color-border)',
            color: 'var(--color-text)',
            fontSize: 11,
            boxShadow: '0 6px 18px rgba(0, 0, 0, 0.35)',
            cursor: 'pointer',
          }}
        >
          {hint}
        </div>
      )}
    </div>
  );
}
