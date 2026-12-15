import { useCallback, useEffect, useRef, useState } from 'react';
import { HandLandmarker } from '@mediapipe/tasks-vision';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import { Box, ExternalLink, Hand, Maximize2, Minimize2, X } from 'lucide-react';
import { useAppStore } from '../lib/store';
import { Hand3DRenderer, readHand3DCal } from '../lib/hand3d';
import { setHandCameraStatus } from '../lib/handStatus';
import { HAND_FRAME_EVENT } from './Chat/Scene3DViewer';
// The MediaPipe wasm runtime ships with the package. `?url` makes Vite emit it
// as an asset next to the bundle, so hand control also works without internet.
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';

const MODEL_URL = `${import.meta.env.BASE_URL}models/hand_landmarker.task`;

// Landmarks we use: wrist 0, thumb tip 4, index tip 8, middle finger base 9.
const WRIST = 0;
const THUMB_TIP = 4;
const INDEX_TIP = 8;
const MIDDLE_MCP = 9;

// The 21-point hand skeleton, as MediaPipe HAND_CONNECTIONS.
const HAND_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

// Pinch thresholds as a ratio of hand size, so they hold at any distance.
// Hysteresis stops the click from flickering while the fingers hover.
// The gap is wide on purpose: a firm pinch must not fail on small jitter.
const PINCH_ON = 0.45;
const PINCH_OFF = 0.65;
// A pinch shorter than this distance is a click; a longer one is a drag.
const DRAG_PIXELS = 8;
const DRAG_MAX_MS = 800;
// Cursor smoothing: 0 = frozen, 1 = no smoothing.
const SMOOTHING = 0.5;
// Release the pinch when the hand disappears for this long.
const HAND_LOST_MS = 350;
// ~24 detections per second is smooth enough and keeps the fans quiet.
const MIN_FRAME_MS = 42;

// Where the separate preview window was last seen. Kept in this browser, so
// it comes back in the same spot after a reload or a restart.
const GEOM_KEY = 'myjarvis-hand-preview-window';
const DEFAULT_GEOM = { x: 80, y: 80, w: 480, h: 360, max: false };

type Geom = typeof DEFAULT_GEOM;
type Status = 'starting' | 'ready' | 'error';

function loadGeom(): Geom {
  try {
    const raw = localStorage.getItem(GEOM_KEY);
    if (!raw) return DEFAULT_GEOM;
    const g = JSON.parse(raw) as Partial<Geom>;
    const num = (v: unknown, fallback: number) =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    return {
      x: num(g.x, DEFAULT_GEOM.x),
      y: num(g.y, DEFAULT_GEOM.y),
      w: Math.max(240, num(g.w, DEFAULT_GEOM.w)),
      h: Math.max(160, num(g.h, DEFAULT_GEOM.h)),
      max: g.max === true,
    };
  } catch {
    return DEFAULT_GEOM;
  }
}

function saveGeom(g: Geom) {
  try {
    localStorage.setItem(GEOM_KEY, JSON.stringify(g));
  } catch {
    // Private mode may block storage; the window still works.
  }
}

function dist(a: NormalizedLandmark, b: NormalizedLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function firePointer(
  el: Element,
  type: string,
  x: number,
  y: number,
  buttons: number,
  pointerId = 1,
) {
  const init: PointerEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: 0,
    buttons,
    view: window,
    pointerId,
    pointerType: 'mouse',
    isPrimary: pointerId <= 1,
  };
  if (type.startsWith('pointer')) {
    el.dispatchEvent(new PointerEvent(type, init));
  } else {
    el.dispatchEvent(new MouseEvent(type, init));
  }
}

// Maps a hand from the mirrored, cover-fitted video onto the preview box, in the
// format Hand3DRenderer expects (x is mirrored there, so it is inverted here).
function previewLandmarks(
  lm: NormalizedLandmark[],
  cw: number,
  ch: number,
  vw: number,
  vh: number,
  dx: number,
  dy: number,
): NormalizedLandmark[] {
  const scale = Math.max(cw / vw, ch / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const ox = (cw - dw) / 2;
  const oy = (ch - dh) / 2;
  return lm.map((p) => {
    const px = ox + (1 - p.x) * dw + dx;
    const py = oy + p.y * dh + dy;
    return { x: 1 - px / cw, y: py / ch, z: ((p.z ?? 0) * dw) / cw } as NormalizedLandmark;
  });
}

function drawHandSkeleton(
  ctx: CanvasRenderingContext2D,
  lm: NormalizedLandmark[],
  map: (i: number) => { x: number; y: number },
  ratio: number,
  realHand: boolean,
  alpha: number,
) {
  ctx.globalAlpha = alpha;

  // Skelet-lijnen (worden subtieler getekend als realHand aan staat)
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = realHand ? 'rgba(165, 243, 252, 0.35)' : 'rgba(34, 211, 238, 0.9)';
  ctx.shadowColor = 'rgba(34, 211, 238, 0.75)';
  ctx.shadowBlur = realHand ? 2 : 6;
  ctx.lineWidth = realHand ? 1 : 1.8;
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    const p = map(a);
    const q = map(b);
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(q.x, q.y);
  }
  ctx.stroke();
  ctx.restore();

  // Gewrichtspunten
  ctx.fillStyle = '#f59e0b';
  for (let i = 0; i < lm.length; i++) {
    const big = i === THUMB_TIP || i === INDEX_TIP;
    const p = map(i);
    ctx.beginPath();
    ctx.arc(p.x, p.y, big ? 3 : 1.8, 0, Math.PI * 2);
    ctx.fill();
  }

  // Pinch-lijn tussen duim en wijsvinger
  const a = map(THUMB_TIP);
  const b = map(INDEX_TIP);
  const pinched = ratio < PINCH_ON;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = pinched
    ? '#22c55e'
    : ratio < PINCH_ON * 1.8
      ? '#f59e0b'
      : 'rgba(239, 68, 68, 0.9)';
  ctx.shadowColor = ctx.strokeStyle;
  ctx.shadowBlur = 6;
  ctx.lineWidth = pinched ? 3 : 2;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  ctx.stroke();
  ctx.restore();

  ctx.globalAlpha = 1;
}

/**
 * Webcam hand control. A pinch works like a mouse click, a pinch plus a move
 * scrubs like a mouse drag. Detection runs in this tab with MediaPipe; no
 * frame leaves the machine. Users turn it on in Settings → Hand control.
 */
export function HandControlOverlay() {
  const updateSettings = useAppStore((s) => s.updateSettings);
  const skeletonOn = useAppStore((s) => s.settings.handSkeleton ?? true);
  const detached = useAppStore((s) => s.settings.handPreviewDetached ?? false);
  const previewOpen = useAppStore((s) => s.settings.handPreviewOpen ?? true);
  const show3dButton = useAppStore((s) => s.settings.show3dButton ?? true);
  const scene3dOpen = useAppStore((s) => s.scene3dOpen);
  const scene3dLast = useAppStore((s) => s.scene3d);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Full-page layer: hand pipes and one pointer per hand, straight on the
  // Jarvis screen, also when the camera preview sits in its own window.
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenWebGLRef = useRef<HTMLCanvasElement | null>(null);
  const previewWebGLRef = useRef<HTMLCanvasElement | null>(null);
  const popupWebGLRef = useRef<HTMLCanvasElement | null>(null);
  const previewHand3dRef = useRef<Hand3DRenderer | null>(null);
  const previewHand3dCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hand3dRef = useRef<Hand3DRenderer | null>(null);
  const cursorRefs = useRef<Array<HTMLDivElement | null>>([null, null]);

  const popupRef = useRef<Window | null>(null);
  const popupCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const popupOpenRef = useRef(false);
  const geomTimerRef = useRef(0);
  const [popupOpen, setPopupOpen] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const [status, setStatus] = useState<Status>('starting');
  const [error, setError] = useState('');

  // Gesture state lives in refs: the detection loop runs at ~30 fps and must
  // not re-render React on every frame. Each hand keeps its own state, so both
  // hands can pinch, click and drag on their own.
  const pinchingRef = useRef([false, false]);
  const downTargetRef = useRef<Array<Element | null>>([null, null]);
  const downAtRef = useRef([
    { x: 0, y: 0, t: 0 },
    { x: 0, y: 0, t: 0 },
  ]);
  const maxMoveRef = useRef([0, 0]);
  const smoothRef = useRef([
    { x: 0.5, y: 0.5, init: false },
    { x: 0.5, y: 0.5, init: false },
  ]);
  const lastSeenRef = useRef([0, 0]);
  const prevTipsRef = useRef<Array<{ x: number; y: number } | null>>([null, null]);
  // Remembers the hand position while it scrolls, so the page moves with the hand.
  const scrollPrevRef = useRef([
    { x: 0.5, y: 0.5, init: false },
    { x: 0.5, y: 0.5, init: false },
  ]);
  const lastVideoTimeRef = useRef(-1);
  const lastTsRef = useRef(0);
  const lastFrameRef = useRef(0);

  const rememberPopupGeom = () => {
    const win = popupRef.current;
    if (!win || win.closed) return;
    const maxed =
      win.outerWidth >= window.screen.availWidth - 16 &&
      win.outerHeight >= window.screen.availHeight - 16;
    saveGeom({
      x: win.screenX || DEFAULT_GEOM.x,
      y: win.screenY || DEFAULT_GEOM.y,
      w: win.outerWidth || DEFAULT_GEOM.w,
      h: win.outerHeight || DEFAULT_GEOM.h,
      max: maxed,
    });
  };

  const closePreviewWindow = useCallback(() => {
    window.clearInterval(geomTimerRef.current);
    const win = popupRef.current;
    popupRef.current = null;
    popupCanvasRef.current = null;
    popupWebGLRef.current = null;
    popupOpenRef.current = false;
    setPopupOpen(false);
    if (win && !win.closed) {
      rememberPopupGeom();
      try {
        win.close();
      } catch {
        // The window may already be gone.
      }
    }
  }, []);

  // A separate window takes the preview off the page, so it can go to a second
  // screen. Its own canvas is drawn from this tab, so detection keeps running.
  const openPreviewWindow = useCallback(() => {
    const g = loadGeom();
    // A named window comes back in the same place in most browsers; moveTo and
    // resizeTo below make it exact.
    const win = window.open(
      '',
      'myjarvis-hand-preview',
      `popup=yes,width=${g.w},height=${g.h},left=${g.x},top=${g.y}`,
    );
    if (!win) {
      setPopupBlocked(true);
      return;
    }
    setPopupBlocked(false);
    popupRef.current = win;

    try {
      const doc = win.document;
      doc.title = 'Jarvis hand preview';
      doc.body.innerHTML = '';
      doc.body.style.cssText = 'margin:0;background:#000;overflow:hidden;height:100vh';
      const canvas = doc.createElement('canvas');
      canvas.style.cssText = 'display:block;width:100vw;height:100vh;pointer-events:none';
      doc.body.appendChild(canvas);
      popupCanvasRef.current = canvas;
      const meshCanvas = doc.createElement('canvas');
      meshCanvas.style.cssText =
        'position:absolute;left:0;top:0;width:100vw;height:100vh;pointer-events:none';
      doc.body.appendChild(meshCanvas);
      popupWebGLRef.current = meshCanvas;
    } catch {
      // Cross-origin window: nothing we can draw into.
      setPopupBlocked(true);
      popupRef.current = null;
      return;
    }

    try {
      win.moveTo(g.x, g.y);
      win.resizeTo(g.w, g.h);
      if (g.max) {
        const s = window.screen as Screen & { availLeft?: number; availTop?: number };
        win.moveTo(s.availLeft ?? 0, s.availTop ?? 0);
        win.resizeTo(s.availWidth, s.availHeight);
      }
    } catch {
      // Some browsers ignore this; the size from the features stays.
    }

    // Save the spot while the user drags or resizes, and notice a close.
    const onMove = () => rememberPopupGeom();
    win.addEventListener('resize', onMove);
    win.addEventListener('beforeunload', onMove);
    window.clearInterval(geomTimerRef.current);
    geomTimerRef.current = window.setInterval(() => {
      const w = popupRef.current;
      if (!w || w.closed) {
        window.clearInterval(geomTimerRef.current);
        popupRef.current = null;
        popupCanvasRef.current = null;
        popupOpenRef.current = false;
        setPopupOpen(false);
        // Closed by the user: remember that the preview is hidden.
        useAppStore.getState().updateSettings({ handPreviewOpen: false });
        return;
      }
      rememberPopupGeom();
    }, 700);

    popupOpenRef.current = true;
    setPopupOpen(true);
    updateSettings({ handPreviewDetached: true, handPreviewOpen: true });
  }, [updateSettings]);

  const dockPreviewInline = useCallback(() => {
    closePreviewWindow();
    updateSettings({ handPreviewDetached: false, handPreviewOpen: true });
  }, [closePreviewWindow, updateSettings]);

  // When hand control comes back, a preview that was undocked comes back too,
  // in the same spot (and maximized if it was). A browser may block this if
  // there was no click; then the panel shows the "Open window" button.
  useEffect(() => {
    const s = useAppStore.getState().settings;
    if (s.handPreviewDetached && s.handPreviewOpen !== false) {
      openPreviewWindow();
    }
    // Only on mount: later changes come from the buttons.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let landmarker: HandLandmarker | null = null;
    let raf = 0;

    const setCursor = (
      index: number,
      x: number,
      y: number,
      visible: boolean,
      pinching: boolean,
      ratio: number,
    ) => {
      const el = cursorRefs.current[index];
      if (!el) return;
      // Amber means the fingers are close enough to click; green means the
      // pinch is active. This gives feedback before the click happens.
      const near = ratio < PINCH_ON * 1.8;
      // The hand that drives the mouse is bigger than the other one.
      const base = index === 0 ? 22 : 16;
      const size = pinching ? base - 8 : near ? base - 4 : base;
      el.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
      el.style.opacity = visible ? '1' : '0';
      el.style.width = `${size}px`;
      el.style.height = `${size}px`;
      el.style.borderColor = pinching
        ? 'var(--color-success, #22c55e)'
        : near
          ? '#f59e0b'
          : 'var(--color-accent, #d4af37)';
    };

    // The preview canvas that is in use: the one in the page, or the one in the
    // separate window.
    const activeCanvas = (): HTMLCanvasElement | null => {
      if (popupOpenRef.current && popupCanvasRef.current) return popupCanvasRef.current;
      return canvasRef.current;
    };

    const clearPreview = () => {
      for (const canvas of [canvasRef.current, popupCanvasRef.current]) {
        const ctx = canvas?.getContext('2d');
        if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    };

    const clearScreen = () => {
      const canvas = screenCanvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    // Hand pipes on the whole page. Screen x is mirrored, the same way as the
    // camera preview and the pointer, so the hand matches what the user sees.
    const paintScreen = (
      hands: NormalizedLandmark[][],
      ratios: number[],
      active: number,
      realHand: boolean,
    ) => {
      const canvas = screenCanvasRef.current;
      if (!canvas) return;
      const cw = window.innerWidth;
      const ch = window.innerHeight;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(cw * dpr);
      const h = Math.round(ch * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      hands.forEach((lm, handIndex) => {
        const isActive = handIndex === active;
        const ratio = ratios[handIndex] ?? 1;
        const pt = (i: number) => ({ x: (1 - lm[i].x) * cw, y: lm[i].y * ch });
        drawHandSkeleton(ctx, lm, pt, ratio, realHand, isActive ? 1 : 0.45);
      });
    };

    // Paint the camera frame plus the 21-point skeleton into the preview
    // canvas. The video is mirrored with CSS, so the frame and x are mirrored
    // here too. The preview crops the 4:3 frame to fit, so map through the same
    // cover scale.
    const paintPreview = (
      hands: NormalizedLandmark[][],
      ratios: number[],
      active: number,
      withSkeleton: boolean,
      realHand: boolean,
    ) => {
      const video = videoRef.current;
      const canvas = activeCanvas();
      if (!video || !canvas) return;
      const cw = Math.round(canvas.clientWidth);
      const ch = Math.round(canvas.clientHeight);
      if (!cw || !ch) return;
      const dpr = canvas.ownerDocument?.defaultView?.devicePixelRatio || 1;
      const w = Math.round(cw * dpr);
      const h = Math.round(ch * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;
      if (!vw || !vh) return;
      const scale = Math.max(cw / vw, ch / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      const ox = (cw - dw) / 2;
      const oy = (ch - dh) / 2;

      // Mirror the video image so the preview matches a mirror.
      ctx.save();
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
      ctx.globalAlpha = 0.75;
      ctx.drawImage(video, ox, oy, dw, dh);
      ctx.restore();
      ctx.globalAlpha = 1;

      if (!withSkeleton || hands.length === 0) return;

      hands.forEach((lm, handIndex) => {
        const isActive = handIndex === active;
        const ratio = ratios[handIndex] ?? 1;
        // The frame is mirrored on the canvas, so mirror the points with it.
        const pt = (i: number) => ({
          x: cw - (ox + lm[i].x * dw),
          y: oy + lm[i].y * dh,
        });
        drawHandSkeleton(ctx, lm, pt, ratio, realHand, isActive ? 1 : 0.45);
      });
    };

    const tick = () => {
      if (cancelled) return;
      raf = requestAnimationFrame(tick);
      const video = videoRef.current;
      if (!video || !landmarker || video.readyState < 2) return;
      if (document.hidden) return;
      const now = performance.now();
      if (now - lastFrameRef.current < MIN_FRAME_MS) return;
      lastFrameRef.current = now;
      if (video.currentTime === lastVideoTimeRef.current) return;
      lastVideoTimeRef.current = video.currentTime;

      // Read the live settings: the loop must follow a change at once.
      const settings = useAppStore.getState().settings;
      const previewVisible =
        settings.handPreviewOpen !== false &&
        (!settings.handPreviewDetached || popupOpenRef.current);

      // detectForVideo wants a strictly growing timestamp.
      const ts = Math.max(performance.now(), lastTsRef.current + 1);
      lastTsRef.current = ts;

      let result;
      try {
        result = landmarker.detectForVideo(video, ts);
      } catch {
        return;
      }

      const detected = (result.landmarks ?? [])
        .filter((hand) => hand && hand.length >= 21)
        .slice(0, 2);

      // Match this frame's hands to the two stable slots, so each hand keeps
      // its own state even when MediaPipe changes the order.
      const slots: Array<NormalizedLandmark[] | null> = [null, null];
      const used = new Set<number>();
      for (let slot = 0; slot < 2; slot++) {
        const pt = prevTipsRef.current[slot];
        if (!pt) continue;
        let best = Infinity;
        let bestIdx = -1;
        detected.forEach((h, idx) => {
          if (used.has(idx)) return;
          const d = Math.hypot(1 - h[INDEX_TIP].x - pt.x, h[INDEX_TIP].y - pt.y);
          if (d < best) {
            best = d;
            bestIdx = idx;
          }
        });
        if (bestIdx >= 0 && best < 0.35) {
          slots[slot] = detected[bestIdx];
          used.add(bestIdx);
        }
      }
      let remaining = detected.map((_, i) => i).filter((i) => !used.has(i));
      for (let slot = 0; slot < 2; slot++) {
        if (slots[slot] === null && remaining.length) {
          const idx = remaining.shift()!;
          slots[slot] = detected[idx];
          used.add(idx);
        }
      }
      for (let slot = 0; slot < 2; slot++) {
        const h = slots[slot];
        prevTipsRef.current[slot] = h
          ? { x: 1 - h[INDEX_TIP].x, y: h[INDEX_TIP].y }
          : null;
      }

      if (detected.length === 0) {
        // Release any pinch that is still open once the hand is gone long enough.
        for (let slot = 0; slot < 2; slot++) {
          if (pinchingRef.current[slot] && now - lastSeenRef.current[slot] > HAND_LOST_MS) {
            const target = downTargetRef.current[slot];
            if (target && target.isConnected) {
              firePointer(target, 'pointerup', downAtRef.current[slot].x, downAtRef.current[slot].y, 0, 9001 + slot);
              firePointer(target, 'mouseup', downAtRef.current[slot].x, downAtRef.current[slot].y, 0);
            }
            pinchingRef.current[slot] = false;
            downTargetRef.current[slot] = null;
          }
        }
        if (previewVisible) paintPreview([], [], 0, false, false);
        else clearPreview();
        clearScreen();
        if (hand3dRef.current) {
          hand3dRef.current.setHands([], window.innerWidth, window.innerHeight, false, 0);
          hand3dRef.current.render();
        }
        for (let slot = 0; slot < 2; slot++) {
          const s = smoothRef.current[slot];
          scrollPrevRef.current[slot].init = false;
          setCursor(slot, s.x * window.innerWidth, s.y * window.innerHeight, false, false, 1);
        }
        return;
      }

      for (let slot = 0; slot < 2; slot++) {
        if (slots[slot]) lastSeenRef.current[slot] = now;
      }

      // Ratios per slot.
      const slotRatios = [0, 0];
      for (let slot = 0; slot < 2; slot++) {
        const h = slots[slot];
        if (!h) continue;
        const handSize = dist(h[WRIST], h[MIDDLE_MCP]) || 1;
        slotRatios[slot] = dist(h[THUMB_TIP], h[INDEX_TIP]) / handSize;
      }

      const withSkeleton = settings.handSkeleton !== false;
      const realHand = settings.handRealHand === true;

      // Build a compact list of present hands for the preview and the pipes.
      const presentSlots = [0, 1].filter((i) => slots[i]);
      const paintHands = presentSlots.map((i) => slots[i]!);
      const paintRatios = presentSlots.map((i) => slotRatios[i]);
      const activePaint = presentSlots.findIndex((i) => pinchingRef.current[i]);
      const activeIndex = activePaint >= 0 ? activePaint : 0;

      if (previewVisible) paintPreview(paintHands, paintRatios, activeIndex, withSkeleton, false);
      const meshTarget = settings.handPreviewDetached ? popupWebGLRef.current : previewWebGLRef.current;
      const meshSource = settings.handPreviewDetached ? popupCanvasRef.current : canvasRef.current;
      if (previewVisible && meshTarget && meshSource) {
        if (previewHand3dCanvasRef.current !== meshTarget) {
          previewHand3dRef.current?.dispose();
          previewHand3dRef.current = null;
          try {
            previewHand3dRef.current = new Hand3DRenderer(meshTarget, { interactive: false });
            previewHand3dCanvasRef.current = meshTarget;
          } catch {
            previewHand3dRef.current = null;
          }
        }
        const pr = previewHand3dRef.current;
        const pcw = Math.round(meshSource.clientWidth);
        const pch = Math.round(meshSource.clientHeight);
        const vid = videoRef.current;
        if (pr && pcw && pch && vid && vid.videoWidth) {
          const cal = readHand3DCal();
          const mapped = paintHands.map((h) =>
            previewLandmarks(h, pcw, pch, vid.videoWidth, vid.videoHeight, cal.previewOffsetX, cal.previewOffsetY),
          );
          pr.setHands(realHand ? mapped : [], pcw, pch, realHand, activeIndex);
          pr.render();
        }
      }
      if (withSkeleton) paintScreen(paintHands, paintRatios, activeIndex, false);
      else clearScreen();

      // 3D rigged hand overlay (WebGL, transparent).
      const webgl = screenWebGLRef.current;
      if (webgl) {
        if (!hand3dRef.current) {
          try { hand3dRef.current = new Hand3DRenderer(webgl); } catch { hand3dRef.current = null; }
        }
        const r = hand3dRef.current;
        if (r) {
          const cw = window.innerWidth;
          const ch = window.innerHeight;
          if (webgl.width !== Math.round(cw * (window.devicePixelRatio || 1)) ||
            webgl.height !== Math.round(ch * (window.devicePixelRatio || 1))) {
            r.resize(cw, ch);
          }
          r.setHands(realHand ? paintHands : [], cw, ch, realHand, activeIndex);
          r.render();
        }
      }



      const clamp = (v: number) => Math.min(1, Math.max(0, v));

      // Process each hand on its own: smoothing, pinch, click and drag.
      for (let slot = 0; slot < 2; slot++) {
        const lm = slots[slot];
        const s = smoothRef.current[slot];
        if (!lm) {
          setCursor(slot, s.x * window.innerWidth, s.y * window.innerHeight, false, false, 1);
          continue;
        }
        const ratio = slotRatios[slot];
        const rawX = 1 - lm[INDEX_TIP].x;
        const rawY = lm[INDEX_TIP].y;
        if (!s.init) {
          s.x = rawX;
          s.y = rawY;
          s.init = true;
        } else {
          s.x += (clamp(rawX) - s.x) * SMOOTHING;
          s.y += (clamp(rawY) - s.y) * SMOOTHING;
        }
        const px = s.x * window.innerWidth;
        const py = s.y * window.innerHeight;

        // A closed fist scrolls instead of clicking. All four fingers curled
        // in means the hand size shrinks, so the average tip distance to the
        // wrist drops well below an open hand.
        const handSize = dist(lm[WRIST], lm[MIDDLE_MCP]) || 1;
        const fistDist =
          (dist(lm[INDEX_TIP], lm[WRIST]) +
            dist(lm[12], lm[WRIST]) +
            dist(lm[16], lm[WRIST]) +
            dist(lm[20], lm[WRIST])) /
          4;
        const isFist = fistDist < handSize * 1.05;

        if (isFist) {
          // Let go of any pinch that was still open before scrolling.
          if (pinchingRef.current[slot]) {
            const t = downTargetRef.current[slot];
            if (t && t.isConnected) {
              firePointer(t, 'pointerup', px, py, 0, 9001 + slot);
              firePointer(t, 'mouseup', px, py, 0);
            }
            pinchingRef.current[slot] = false;
            downTargetRef.current[slot] = null;
          }
          const sp = scrollPrevRef.current[slot];
          if (sp.init) {
            const dx = (s.x - sp.x) * window.innerWidth;
            const dy = (s.y - sp.y) * window.innerHeight;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
              const reverse = useAppStore.getState().settings.handScrollReverse === true;
              const sx = (reverse ? -dx : dx) * 2;
              const sy = (reverse ? -dy : dy) * 2;
              const target = document.elementFromPoint(px, py);
              let node: Element | null = target;
              let scrolled = false;
              while (node && node !== document.body) {
                const st = getComputedStyle(node);
                const canY =
                  (st.overflowY === 'auto' || st.overflowY === 'scroll') &&
                  node.scrollHeight > node.clientHeight + 1;
                const canX =
                  (st.overflowX === 'auto' || st.overflowX === 'scroll') &&
                  node.scrollWidth > node.clientWidth + 1;
                if (canY || canX) {
                  if (canY) node.scrollTop += sy;
                  if (canX) node.scrollLeft += sx;
                  scrolled = true;
                  break;
                }
                node = node.parentElement;
              }
              if (!scrolled) window.scrollBy(sx, sy);
            }
          }
          sp.x = s.x;
          sp.y = s.y;
          sp.init = true;
          setCursor(slot, px, py, false, false, 1);
          continue;
        }
        scrollPrevRef.current[slot].init = false;

        const wantsPinch = pinchingRef.current[slot]
          ? ratio < PINCH_OFF
          : ratio < PINCH_ON;

        const pid = 9001 + slot;
        if (wantsPinch && !pinchingRef.current[slot]) {
          const hit = document.elementFromPoint(px, py);
          pinchingRef.current[slot] = true;
          downTargetRef.current[slot] = hit;
          downAtRef.current[slot] = { x: px, y: py, t: now };
          maxMoveRef.current[slot] = 0;
          if (hit) {
            firePointer(hit, 'pointerdown', px, py, 1, pid);
            firePointer(hit, 'mousedown', px, py, 1);
          }
        } else if (!wantsPinch && pinchingRef.current[slot]) {
          const target = downTargetRef.current[slot];
          const maxMove = maxMoveRef.current[slot];
          const short = now - downAtRef.current[slot].t < DRAG_MAX_MS;
          if (target && target.isConnected) {
            firePointer(target, 'pointerup', px, py, 0, pid);
            firePointer(target, 'mouseup', px, py, 0);
            if (maxMove < DRAG_PIXELS * 2 && short) {
              firePointer(target, 'click', px, py, 0);
            }
          }
          pinchingRef.current[slot] = false;
          downTargetRef.current[slot] = null;
        } else if (pinchingRef.current[slot]) {
          const moved = Math.hypot(px - downAtRef.current[slot].x, py - downAtRef.current[slot].y);
          if (moved > maxMoveRef.current[slot]) maxMoveRef.current[slot] = moved;
          // Only forward movement once it is a real drag. Small jitter must not
          // turn a click into a drag (and must not move a bubble or the HUD).
          if (moved > DRAG_PIXELS) {
            const target = downTargetRef.current[slot]?.isConnected
              ? downTargetRef.current[slot]
              : document.elementFromPoint(px, py);
            if (target) firePointer(target, 'pointermove', px, py, 1, pid);
          }
        }

        // Hover for this hand when it is not pinching.
        if (!pinchingRef.current[slot]) {
          const under = document.elementFromPoint(px, py);
          if (under) {
            firePointer(under, 'pointermove', px, py, 0, 1);
            firePointer(under, 'mousemove', px, py, 0);
          }
        }
        setCursor(slot, px, py, true, pinchingRef.current[slot], ratio);
      }

      window.dispatchEvent(
        new CustomEvent(HAND_FRAME_EVENT, {
          detail: {
            hands: [0, 1].map((slot) =>
              slots[slot]
                ? {
                    x: smoothRef.current[slot].x * window.innerWidth,
                    y: smoothRef.current[slot].y * window.innerHeight,
                    pinching: pinchingRef.current[slot],
                  }
                : null,
            ),
          },
        }),
      );
    };

    (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('This app cannot reach a camera here.');
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
        if (cancelled) return;
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => {});

        const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
        const options = {
          baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' as const },
          runningMode: 'VIDEO' as const,
          numHands: 2,
          minHandDetectionConfidence: 0.6,
          minHandPresenceConfidence: 0.6,
          minTrackingConfidence: 0.6,
        };
        // Some webviews have no WebGL2, so fall back to the CPU delegate
        // instead of failing the whole feature.
        landmarker = await HandLandmarker.createFromOptions(fileset, options).catch(() =>
          HandLandmarker.createFromOptions(fileset, {
            ...options,
            baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
          }),
        );
        if (cancelled) {
          landmarker.close();
          return;
        }
        setStatus('ready');
        raf = requestAnimationFrame(tick);
      } catch (err: any) {
        if (cancelled) return;
        const name = err?.name || '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          setError(
            'Camera access was blocked. Allow the camera for this site in the browser (the camera icon in the address bar), then reload the page.',
          );
        } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
          setError('No camera found.');
        } else {
          setError(err?.message || 'Hand control could not start.');
        }
        setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      for (let slot = 0; slot < 2; slot++) {
        if (!pinchingRef.current[slot]) continue;
        const target = downTargetRef.current[slot];
        if (target && target.isConnected) {
          firePointer(target, 'pointerup', downAtRef.current[slot].x, downAtRef.current[slot].y, 0, 9001 + slot);
          firePointer(target, 'mouseup', downAtRef.current[slot].x, downAtRef.current[slot].y, 0);
        }
        pinchingRef.current[slot] = false;
        downTargetRef.current[slot] = null;
      }
      landmarker?.close();
      stream?.getTracks().forEach((t) => t.stop());
      if (hand3dRef.current) {
        hand3dRef.current.dispose();
        hand3dRef.current = null;
      }
    };
    // Empty deps: the overlay only exists while the setting is on, so the
    // camera starts when it mounts and stops when it unmounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Show the camera state on the icon in the header.
  useEffect(() => {
    setHandCameraStatus(status);
  }, [status]);

  // Close the separate window when hand control itself stops, and tell the
  // header icon that the camera is off.
  useEffect(
    () => () => {
      closePreviewWindow();
      setHandCameraStatus('off');
    },
    [closePreviewWindow],
  );

  return (
    <>
      {/* Hand pipes on the whole Jarvis screen. Never takes a click. */}
      <canvas
        ref={screenCanvasRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          inset: 0,
          width: '100vw',
          height: '100vh',
          pointerEvents: 'none',
          zIndex: 85,
        }}
      />
      <canvas
        ref={screenWebGLRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          inset: 0,
          width: '100vw',
          height: '100vh',
          pointerEvents: 'none',
          zIndex: 86,
        }}
      />

      {/* One pointer per hand. They sit above the UI but never take a click. */}
      {[0, 1].map((i) => (
        <div
          key={i}
          ref={(el) => {
            cursorRefs.current[i] = el;
          }}
          aria-hidden="true"
          style={{
            position: 'fixed',
            left: 0,
            top: 0,
            width: 22,
            height: 22,
            borderRadius: '50%',
            border: '2px solid var(--color-accent, #d4af37)',
            boxShadow: '0 0 12px color-mix(in srgb, var(--color-accent) 55%, transparent)',
            pointerEvents: 'none',
            zIndex: 90,
            opacity: 0,
            transition: 'width 80ms linear, height 80ms linear, opacity 150ms linear',
            willChange: 'transform',
          }}
        />
      ))}

      <div
        style={{
          position: 'fixed',
          right: 16,
          bottom: 16,
          width: 220,
          zIndex: 80,
          borderRadius: 10,
          overflow: 'hidden',
          background: 'var(--color-bg-secondary)',
          border: '1px solid var(--color-border)',
          boxShadow: 'var(--shadow-lg, 0 8px 24px rgba(0,0,0,0.35))',
        }}
      >
        <div
          className="flex items-center gap-2 px-2.5 py-1.5"
          style={{ borderBottom: '1px solid var(--color-border)' }}
        >
          <span
            title={
              previewOpen
                ? 'Hand control'
                : 'Preview hidden. Hand control still runs. Use the arrows to show the preview again.'
            }
            style={{ display: 'inline-flex', cursor: 'help' }}
          >
            <Hand size={12} style={{ color: 'var(--color-accent)' }} />
          </span>
          <span className="text-[11px] font-semibold" style={{ color: 'var(--color-text)' }}>
            Hand control
          </span>
          {detached ? (
            <button
              onClick={dockPreviewInline}
              aria-label="Move the preview back into the page"
              title="Move the preview back into the page"
              className="ml-auto cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              <Minimize2 size={12} />
            </button>
          ) : (
            <button
              onClick={openPreviewWindow}
              aria-label="Open the preview in its own window"
              title="Open the preview in its own window (for a second screen)"
              className="ml-auto cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              <ExternalLink size={12} />
            </button>
          )}
          {show3dButton && (
            <button
              onClick={() => useAppStore.getState().setScene3dOpen(!scene3dOpen)}
              disabled={!scene3dLast}
              aria-label={scene3dOpen ? 'Verberg 3D-model' : 'Toon 3D-model'}
              title={scene3dLast ? (scene3dOpen ? 'Verberg 3D-model' : 'Toon 3D-model') : 'Nog geen 3D-model'}
              className="ml-1 cursor-pointer rounded p-0.5 disabled:opacity-40 disabled:cursor-default"
              style={{ color: scene3dOpen ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}
            >
              <Box size={12} />
            </button>
          )}
          {!detached && (
            <button
              onClick={() => updateSettings({ handPreviewOpen: !previewOpen })}
              aria-label={previewOpen ? 'Hide the camera preview' : 'Show the camera preview'}
              title={previewOpen ? 'Hide preview' : 'Show preview'}
              className="ml-1 cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              {previewOpen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>
          )}
          <button
            onClick={() => updateSettings({ handControl: false })}
            aria-label="Turn hand control off"
            className="ml-1 cursor-pointer rounded p-0.5"
            style={{ color: 'var(--color-text-tertiary)' }}
          >
            <X size={12} />
          </button>
        </div>

        <div
          style={{
            position: 'relative',
            background: '#000',
            // The video element stays mounted and playing when the preview is
            // clipped or moved to its own window; only the box is collapsed.
            height: previewOpen && !detached ? 124 : 0,
            overflow: 'hidden',
            transition: 'height 140ms ease',
          }}
        >
          {/* The canvas paints the frame (mirrored). The video itself stays
              hidden, so it never shows through as a second, unmirrored image. */}
          <video
            ref={videoRef}
            muted
            playsInline
            style={{ display: 'block', width: '100%', height: 124, objectFit: 'cover', opacity: 0 }}
          />
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'block',
              width: '100%',
              height: '100%',
              zIndex: 2,
              pointerEvents: 'none',
            }}
          />
          <canvas
            ref={previewWebGLRef}
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'block',
              width: '100%',
              height: '100%',
              zIndex: 3,
              pointerEvents: 'none',
            }}
          />
          {status !== 'ready' && (
            <div
              className="absolute inset-0 flex items-center justify-center px-3 text-center"
              style={{ fontSize: 10, color: 'var(--color-text-secondary)' }}
            >
              {status === 'error' ? error : 'Starting camera…'}
            </div>
          )}
        </div>

        {!detached && previewOpen && (
          <div className="px-2.5 py-1.5" style={{ fontSize: 10, lineHeight: 1.45, color: 'var(--color-text-tertiary)' }}>
            Point with your index finger. Pinch to click, pinch and move to drag. The green line means the
            pinch is active.
          </div>
        )}

        {detached && (
          <div className="px-2.5 py-1.5" style={{ fontSize: 10, lineHeight: 1.45, color: 'var(--color-text-tertiary)' }}>
            {popupOpen ? (
              <>The preview is in its own window. Drag it to your second screen. Jarvis remembers the spot.</>
            ) : (
              <>
                {popupBlocked
                  ? 'The browser blocked the window. Allow pop-ups for this site, then open it again.'
                  : 'The preview window is closed.'}{' '}
                <button
                  onClick={openPreviewWindow}
                  className="cursor-pointer underline"
                  style={{ color: 'var(--color-accent)' }}
                >
                  Open window
                </button>
              </>
            )}
          </div>
        )}

        {status === 'error' && !detached && !previewOpen && (
          <div className="px-2.5 py-1.5" style={{ fontSize: 10, lineHeight: 1.45, color: 'var(--color-warning, #f59e0b)' }}>
            {error}
          </div>
        )}
        {!skeletonOn && !detached && previewOpen && (
          <div className="px-2.5 pb-1.5" style={{ fontSize: 10, color: 'var(--color-text-tertiary)' }}>
            Skeleton is off. Only the pointer point is shown.
          </div>
        )}
      </div>
    </>
  );
}
