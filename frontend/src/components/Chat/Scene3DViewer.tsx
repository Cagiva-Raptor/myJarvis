import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { Box } from 'lucide-react';
import { useAppStore } from '../../lib/store';

export const HAND_FRAME_EVENT = 'hand3d:frame';

type Part = {
  type: 'box' | 'cylinder' | 'sphere';
  position?: number[];
  size?: number[];
  radius?: number;
  height?: number;
  color?: string;
};

type Scene = { title?: string; parts: Part[] };

type ScenePatchOperation =
  | { op: 'add'; part: Part }
  | { op: 'update'; index: number; part: Partial<Part> }
  | { op: 'remove'; index: number }
  | { op: 'clear' }
  | { op: 'title'; title: string };

type ScenePatch = { title?: string; operations: ScenePatchOperation[] };

export type DerivedScene3D = {
  key: string;
  open: boolean;
  scene: { title: string; source: string } | null;
};

export type HandPoint = { x: number; y: number; pinching: boolean } | null;

type Grab = { x: number; y: number; on: boolean };

const FRAME_GAP_MS = 250;

function parseScene(source: string | null): Scene | null {
  if (!source) return null;
  try {
    const data = JSON.parse(source);
    return Array.isArray(data?.parts) ? (data as Scene) : null;
  } catch {
    return null;
  }
}

/** Read a fenced block from a tool result, such as ```scene3d ... ```. */
function readFence(result: string | undefined, language: string): string | null {
  if (!result) return null;
  const match = new RegExp('```' + language + '\\n([\\s\\S]*?)\\n```').exec(result);
  return match ? match[1] : null;
}

/** Apply an edit_3d patch to the scene source and return the new source. */
export function applyScenePatch(source: string | null, patch: ScenePatch): string | null {
  let scene = parseScene(source);
  if (!scene) {
    if (patch.operations.every((op) => op.op !== 'add' && op.op !== 'clear')) return null;
    scene = { title: '3D-model', parts: [] };
  }
  const next: Scene = {
    title: scene.title ?? '3D-model',
    parts: scene.parts.map((part) => ({ ...part })),
  };
  if (patch.title) next.title = patch.title;
  for (const op of patch.operations) {
    if (op.op === 'add') {
      next.parts.push({ ...op.part });
    } else if (op.op === 'update') {
      const part = next.parts[op.index];
      if (part) Object.assign(part, op.part);
    } else if (op.op === 'remove') {
      if (op.index >= 0 && op.index < next.parts.length) next.parts.splice(op.index, 1);
    } else if (op.op === 'clear') {
      next.parts = [];
    } else if (op.op === 'title') {
      next.title = op.title;
    }
  }
  if (next.parts.length === 0) return null;
  return JSON.stringify(next, null, 2);
}

/**
 * Work out the model from all successful 3D tool calls and scene3d blocks in a
 * conversation. The result is deterministic, so a reload shows the same model.
 */
export function deriveScene3D(
  messages: {
    id: string;
    role?: string;
    content?: string;
    toolCalls?: { id: string; tool: string; status: string; result?: string }[];
  }[],
): DerivedScene3D | null {
  let scene: { title: string; source: string } | null = null;
  let open = false;
  const keys: string[] = [];
  const showBlock = (source: string, key: string) => {
    const parsed = parseScene(source);
    if (!parsed) return;
    scene = { title: parsed.title || '3D-model', source };
    open = true;
    keys.push(key);
  };
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      if (call.status !== 'success') continue;
      if (call.tool === 'show_3d') {
        const source = readFence(call.result, 'scene3d');
        if (source) showBlock(source, call.id);
      } else if (call.tool === 'edit_3d') {
        const raw = readFence(call.result, 'scene3d-patch');
        if (!raw) continue;
        try {
          const next = applyScenePatch(scene?.source ?? null, JSON.parse(raw) as ScenePatch);
          if (next) {
            const parsed = parseScene(next);
            scene = { title: parsed?.title || '3D-model', source: next };
            open = true;
            keys.push(call.id);
          }
        } catch {
          // A malformed patch must not break the viewer.
        }
      } else if (call.tool === 'hide_3d') {
        open = false;
        keys.push(call.id);
      }
    }
    // A scene3d block in the answer is also a request to show that model.
    if (message.role !== 'user' && message.content) {
      const block = readFence(message.content, 'scene3d');
      if (block) showBlock(block, `${message.id}:block:${block}`);
    }
  }
  if (keys.length === 0) return null;
  return { key: keys.join('|'), open, scene };
}

function buildModel(scene: Scene): THREE.Group {
  const group = new THREE.Group();
  for (const part of scene.parts) {
    let geometry: THREE.BufferGeometry;
    if (part.type === 'box') {
      const s = part.size ?? [1, 1, 1];
      geometry = new THREE.BoxGeometry(s[0], s[1], s[2]);
    } else if (part.type === 'cylinder') {
      const r = part.radius ?? 0.5;
      geometry = new THREE.CylinderGeometry(r, r, part.height ?? 1, 32);
    } else {
      geometry = new THREE.SphereGeometry(part.radius ?? 0.5, 32, 16);
    }
    const material = new THREE.MeshStandardMaterial({ color: part.color ?? '#8b5a2b', roughness: 0.6 });
    const mesh = new THREE.Mesh(geometry, material);
    const p = part.position ?? [0, 0, 0];
    mesh.position.set(p[0], p[1], p[2]);
    group.add(mesh);
  }
  return group;
}

export function Scene3DCanvas({ source }: { source: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scene = useMemo(() => parseScene(source), [source]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !scene) return;

    const width = host.clientWidth || 480;
    const height = host.clientHeight || 480;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setSize(width, height);
    const canvas = renderer.domElement;
    canvas.style.touchAction = 'none';
    canvas.style.cursor = 'grab';
    host.appendChild(canvas);

    const threeScene = new THREE.Scene();
    threeScene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.2));
    const key = new THREE.DirectionalLight(0xffffff, 1.5);
    key.position.set(3, 5, 4);
    threeScene.add(key);

    const model = buildModel(scene);
    const box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.1);
    model.position.sub(center);
    const holder = new THREE.Group();
    holder.add(model);
    threeScene.add(holder);

    const camera = new THREE.PerspectiveCamera(40, width / height, radius * 0.01, radius * 100);
    camera.position.set(0, radius * 0.6, radius * 2.8);
    camera.lookAt(0, 0, 0);

    const size = () => canvas.getBoundingClientRect();
    const panUnit = radius * 3;

    // A hand pinch turns a quarter turn per screen width. A mouse drag keeps
    // the original, faster rate.
    const HAND_ROTATE_RADIANS_PER_SCREEN = Math.PI * 0.5;
    const MOUSE_ROTATE_RADIANS_PER_SCREEN = Math.PI * 2;
    const rotateBy = (
      dxPx: number,
      dyPx: number,
      radiansPerScreen: number = HAND_ROTATE_RADIANS_PER_SCREEN,
    ) => {
      const r = size();
      const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (dxPx / r.width) * radiansPerScreen);
      const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (dyPx / r.height) * radiansPerScreen);
      holder.quaternion.premultiply(qy).premultiply(qx);
    };

    const scaleBy = (factor: number) => {
      const s = Math.min(5, Math.max(0.2, holder.scale.x * factor));
      holder.scale.setScalar(s);
    };

    const panBy = (dxPx: number, dyPx: number) => {
      const r = size();
      holder.position.x += (dxPx / r.width) * panUnit;
      holder.position.y -= (dyPx / r.height) * panUnit;
    };

    const grabs: (Grab | null)[] = [null, null];
    let lastFrame = 0;

    const inside = (x: number, y: number) => {
      const r = size();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };

    const onHandFrame = (event: Event) => {
      const now = performance.now();
      if (now - lastFrame > FRAME_GAP_MS) grabs.fill(null);
      lastFrame = now;
      const hands = (event as CustomEvent<{ hands: HandPoint[] }>).detail.hands;

      const cur: { x: number; y: number }[] = [];
      const prev: { x: number; y: number }[] = [];
      for (let i = 0; i < 2; i++) {
        const hand = hands[i];
        if (!hand || !hand.pinching) {
          grabs[i] = null;
          continue;
        }
        const g = grabs[i];
        if (!g) {
          grabs[i] = { x: hand.x, y: hand.y, on: inside(hand.x, hand.y) };
          continue;
        }
        if (g.on) {
          cur.push({ x: hand.x, y: hand.y });
          prev.push({ x: g.x, y: g.y });
        }
        g.x = hand.x;
        g.y = hand.y;
      }

      if (cur.length === 1) {
        rotateBy(cur[0].x - prev[0].x, cur[0].y - prev[0].y);
      } else if (cur.length === 2) {
        const dCur = Math.hypot(cur[1].x - cur[0].x, cur[1].y - cur[0].y);
        const dPrev = Math.hypot(prev[1].x - prev[0].x, prev[1].y - prev[0].y);
        if (dPrev > 1) scaleBy(dCur / dPrev);

        const midCur = { x: (cur[0].x + cur[1].x) / 2, y: (cur[0].y + cur[1].y) / 2 };
        const midPrev = { x: (prev[0].x + prev[1].x) / 2, y: (prev[0].y + prev[1].y) / 2 };
        panBy(midCur.x - midPrev.x, midCur.y - midPrev.y);

        const angCur = Math.atan2(cur[1].y - cur[0].y, cur[1].x - cur[0].x);
        const angPrev = Math.atan2(prev[1].y - prev[0].y, prev[1].x - prev[0].x);
        let twist = angCur - angPrev;
        if (twist > Math.PI) twist -= 2 * Math.PI;
        if (twist < -Math.PI) twist += 2 * Math.PI;
        holder.quaternion.premultiply(
          new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -twist),
        );
      }
    };

    let drag: { x: number; y: number } | null = null;
    const onDown = (e: PointerEvent) => {
      drag = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
      canvas.style.cursor = 'grabbing';
    };
    const onMove = (e: PointerEvent) => {
      if (!drag) return;
      rotateBy(
        e.clientX - drag.x,
        e.clientY - drag.y,
        MOUSE_ROTATE_RADIANS_PER_SCREEN,
      );
      drag = { x: e.clientX, y: e.clientY };
    };
    const onUp = () => {
      drag = null;
      canvas.style.cursor = 'grab';
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      scaleBy(e.deltaY < 0 ? 1.1 : 0.9);
    };

    window.addEventListener(HAND_FRAME_EVENT, onHandFrame);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });

    let frame = 0;
    const loop = () => {
      renderer.render(threeScene, camera);
      frame = requestAnimationFrame(loop);
    };
    loop();

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener(HAND_FRAME_EVENT, onHandFrame);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onUp);
      canvas.removeEventListener('wheel', onWheel);
      threeScene.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          (obj.material as THREE.Material).dispose();
        }
      });
      renderer.dispose();
      canvas.remove();
    };
  }, [scene]);

  return <div ref={hostRef} className="absolute inset-0" />;
}

export function Scene3DButton({ source }: { source: string }) {
  const setScene3d = useAppStore((s) => s.setScene3d);
  const title = useMemo(() => {
    const data = parseScene(source);
    return data?.title || '3D-model';
  }, [source]);
  const valid = useMemo(() => parseScene(source) !== null, [source]);
  if (!valid) {
    return <pre className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>Ongeldige 3D-scène</pre>;
  }
  return (
    <button
      onClick={() => setScene3d({ title, source })}
      className="my-2 flex items-center gap-2 px-3 py-1.5 text-sm rounded cursor-pointer"
      style={{ background: 'var(--color-bg-tertiary)', color: 'var(--color-text-secondary)' }}
    >
      <Box size={14} /> {title} tonen in 3D
    </button>
  );
}
