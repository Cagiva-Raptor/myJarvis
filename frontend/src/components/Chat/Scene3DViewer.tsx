import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { Box } from 'lucide-react';
import { useAppStore } from '../../lib/store';
import {
  startHeadTracker,
  type HeadPose,
  type HeadTracker,
  type HeadTrackerStatus,
} from '../../lib/head3d';

const VR_KEY = 'myjarvis-fishtank-vr';
const VR_WIDTH_KEY = 'myjarvis-fishtank-screen-width-cm';
// The model floats this far behind the screen plane (in centimeters).
const MODEL_DEPTH_CM = 30;
// Distance the head tracker calibrates against (see head3d.ts).
const REFERENCE_DISTANCE_CM = 55;
// How much of the sideways head motion moves the eye in the off-axis
// projection. The rest is turned into model rotation.
const PARALLAX_DAMPING = 0.35;
// Head motion turns the model in place so the sides can be inspected.
const HEAD_YAW_DEG_PER_CM = 4.5;
const HEAD_YAW_MAX_DEG = 65;
const HEAD_PITCH_DEG_PER_CM = 3;
const HEAD_PITCH_MAX_DEG = 40;
// Moving closer than the calibration distance zooms the model in.
const ZOOM_MIN = 0.45;
const ZOOM_MAX = 3;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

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

  const [vrOn, setVrOn] = useState(() => {
    try {
      return localStorage.getItem(VR_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [vrStatus, setVrStatus] = useState<HeadTrackerStatus>('starting');
  const [vrError, setVrError] = useState('');
  const [screenWidthCm, setScreenWidthCm] = useState(() => {
    try {
      const raw = Number(localStorage.getItem(VR_WIDTH_KEY));
      return Number.isFinite(raw) && raw >= 25 && raw <= 150 ? raw : 55;
    } catch {
      return 55;
    }
  });
  const vrOnRef = useRef(vrOn);
  vrOnRef.current = vrOn;
  const screenWidthRef = useRef(screenWidthCm);
  screenWidthRef.current = screenWidthCm;
  const poseRef = useRef<HeadPose | null>(null);
  const trackerRef = useRef<HeadTracker | null>(null);

  // Track the head with the webcam while fishtank VR is on.
  useEffect(() => {
    if (!vrOn) return;
    setVrError('');
    setVrStatus('starting');
    poseRef.current = null;
    const tracker = startHeadTracker({
      onPose: (pose) => {
        poseRef.current = pose;
      },
      onStatus: (status, error) => {
        setVrStatus(status);
        if (error) setVrError(error);
      },
    });
    trackerRef.current = tracker;
    return () => {
      trackerRef.current = null;
      poseRef.current = null;
      tracker.stop();
    };
  }, [vrOn]);

  const toggleVr = () => {
    const next = !vrOn;
    setVrOn(next);
    try {
      localStorage.setItem(VR_KEY, next ? '1' : '0');
    } catch {
      /* ignore */
    }
  };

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
    // The stage places the model in the fishtank scene (centimeters); in
    // normal mode it stays at identity so the old view is unchanged.
    const stage = new THREE.Group();
    stage.add(holder);
    threeScene.add(stage);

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
    let inVr = false;
    let savedQuat: THREE.Quaternion | null = null;
    let camX = 0;
    let camY = 0;
    let camZ = 60;
    let lastT = performance.now();
    const loop = () => {
      const now = performance.now();
      const dt = Math.min(0.1, (now - lastT) / 1000);
      lastT = now;
      const rect = size();
      const cw = Math.max(1, Math.round(rect.width));
      const ch = Math.max(1, Math.round(rect.height));
      const pixelRatio = window.devicePixelRatio || 1;
      if (
        canvas.width !== Math.round(cw * pixelRatio) ||
        canvas.height !== Math.round(ch * pixelRatio)
      ) {
        renderer.setSize(cw, ch);
      }
      if (vrOnRef.current) {
        if (!inVr) {
          inVr = true;
          savedQuat = holder.quaternion.clone();
        }
        // The head position is in centimeters, relative to the screen center.
        // Without a face the camera returns to a neutral spot in front of it.
        const pose = poseRef.current;
        const target = pose ?? { x: 0, y: 0, z: 60 };
        const k = pose ? 1 : 1 - Math.exp(-dt * 4);
        camX += (target.x - camX) * k;
        camY += (target.y - camY) * k;
        camZ += (target.z - camZ) * k;
        camZ = Math.min(200, Math.max(5, camZ));

        const W = Math.max(20, screenWidthRef.current);
        const H = W * (ch / cw);
        // Moving closer to the screen makes the model clearly larger.
        const zoom = clamp(REFERENCE_DISTANCE_CM / camZ, ZOOM_MIN, ZOOM_MAX);
        stage.scale.setScalar(((Math.min(W, H) * 0.34) / radius) * zoom);
        stage.position.set(0, 0, -MODEL_DEPTH_CM);

        // Head movement mostly turns the model in place so the sides can be
        // inspected. Only a small part moves the eye sideways for parallax.
        const yawDeg = clamp(-camX * HEAD_YAW_DEG_PER_CM, -HEAD_YAW_MAX_DEG, HEAD_YAW_MAX_DEG);
        const pitchDeg = clamp(camY * HEAD_PITCH_DEG_PER_CM, -HEAD_PITCH_MAX_DEG, HEAD_PITCH_MAX_DEG);
        holder.quaternion.setFromEuler(
          new THREE.Euler(
            THREE.MathUtils.degToRad(pitchDeg),
            THREE.MathUtils.degToRad(yawDeg),
            0,
            'YXZ',
          ),
        );
        const eyeX = camX * PARALLAX_DAMPING;
        const eyeY = camY * PARALLAX_DAMPING;

        // Off-axis (asymmetric) frustum: the eye moves slightly with the head
        // and keeps looking straight ahead. The screen edges stay fixed.
        camera.position.set(eyeX, eyeY, camZ);
        camera.rotation.set(0, 0, 0);
        camera.updateMatrixWorld();
        const near = 1;
        const far = 1000;
        const s = near / camZ;
        camera.projectionMatrix.makePerspective(
          (-W / 2 - eyeX) * s,
          (W / 2 - eyeX) * s,
          (H / 2 - eyeY) * s,
          (-H / 2 - eyeY) * s,
          near,
          far,
        );
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      } else {
        if (inVr) {
          inVr = false;
          stage.scale.setScalar(1);
          stage.position.set(0, 0, 0);
          if (savedQuat) {
            holder.quaternion.copy(savedQuat);
            savedQuat = null;
          }
          camera.aspect = cw / ch;
          camera.updateProjectionMatrix();
        }
        if (camera.aspect !== cw / ch) {
          camera.aspect = cw / ch;
          camera.updateProjectionMatrix();
        }
        camera.position.set(0, radius * 0.6, radius * 2.8);
        camera.lookAt(0, 0, 0);
      }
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

  return (
    <div className="absolute inset-0">
      <div ref={hostRef} className="absolute inset-0" />
      <div
        className="absolute top-12 right-3 z-20 flex flex-col items-end gap-2 text-xs"
        style={{ color: 'var(--color-text-secondary)' }}
      >
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={toggleVr}
            className="px-3 py-1.5 rounded-lg cursor-pointer"
            style={{
              background: vrOn ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
              color: vrOn ? 'var(--color-on-accent)' : 'var(--color-text)',
              border: '1px solid var(--color-border)',
            }}
          >
            {vrOn ? 'Fishtank VR: aan' : 'Fishtank VR: uit'}
          </button>
          {vrOn && (
            <button
              type="button"
              onClick={() => trackerRef.current?.calibrate()}
              className="px-3 py-1.5 rounded-lg cursor-pointer"
              style={{
                background: 'var(--color-bg-tertiary)',
                color: 'var(--color-text)',
                border: '1px solid var(--color-border)',
              }}
            >
              Kalibreer
            </button>
          )}
        </div>
        {vrOn && (
          <div
            className="flex items-center gap-3 px-2.5 py-1.5 rounded-lg"
            style={{
              background: 'var(--color-bg-secondary)',
              border: '1px solid var(--color-border)',
            }}
          >
            <span>
              {vrStatus === 'starting'
                ? 'Camera start…'
                : vrStatus === 'tracking'
                  ? 'Hoofd gevolgd'
                  : vrStatus === 'searching'
                    ? 'Zoek gezicht…'
                    : vrError || 'Fout'}
            </span>
            <label className="flex items-center gap-1">
              Scherm
              <input
                type="number"
                min={25}
                max={150}
                step={1}
                value={screenWidthCm}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 25 && v <= 150) {
                    setScreenWidthCm(v);
                    try {
                      localStorage.setItem(VR_WIDTH_KEY, String(v));
                    } catch {
                      /* ignore */
                    }
                  }
                }}
                className="w-12 px-1 py-0.5 rounded outline-none text-center"
                style={{
                  background: 'var(--color-bg-tertiary)',
                  color: 'var(--color-text)',
                  border: '1px solid var(--color-border)',
                }}
              />
              cm
            </label>
          </div>
        )}
      </div>
    </div>
  );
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
