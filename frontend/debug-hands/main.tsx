import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { HandLandmarker } from '@mediapipe/tasks-vision';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import { Hand3DRenderer } from '../src/lib/hand3d';

const MODEL_URL = '/models/hand_landmarker.task';
const SAVE_URL = '/api/capture';
const COUNTDOWN_S = 3;
const GAP_MS = 700;
const POSE_GAP_MS = 2500;
const FLASH_STEP_MS = 180;

const HAND_CONNECTIONS: Array<[number, number]> = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

type Pose = { id: string; hand: string | null; label: string };

const POSES: Pose[] = [
  { id: '1-open-palm', hand: null, label: 'Open hand, palm naar de camera, vingers gespreid' },
  { id: '2-open-zijkant', hand: null, label: 'Open hand, zijkant (duim naar de camera)' },
  { id: '3-vuist-ring', hand: 'linker', label: 'Vuist, met de ring zichtbaar' },
  { id: '4-pinch', hand: null, label: 'Pinch: duim en wijsvinger tegen elkaar' },
  { id: '5-back-of-hand', hand: null, label: 'Hand gedraaid, back of hand naar de camera' },
];

type Mode = 'zonder' | 'pipes' | 'mesh';
const SHOTS: Mode[] = ['zonder', 'pipes', 'mesh'];

// Landmarks are in camera space. The overlays mirror x themselves, so the
// canvases are never flipped with CSS. Only the video is mirrored, like the preview.
function drawPipes(ctx: CanvasRenderingContext2D, lm: NormalizedLandmark[], w: number, h: number) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.9)';
  ctx.shadowColor = 'rgba(34, 211, 238, 0.75)';
  ctx.shadowBlur = 6;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    ctx.moveTo((1 - lm[a].x) * w, lm[a].y * h);
    ctx.lineTo((1 - lm[b].x) * w, lm[b].y * h);
  }
  ctx.stroke();
  ctx.fillStyle = '#f59e0b';
  for (let i = 0; i < lm.length; i++) {
    ctx.beginPath();
    ctx.arc((1 - lm[i].x) * w, lm[i].y * h, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function beep() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.2;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.18);
    osc.onended = () => ctx.close();
  } catch {
    /* no audio available */
  }
}

function App() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayRef = useRef<HTMLCanvasElement | null>(null);
  const meshRef = useRef<HTMLCanvasElement | null>(null);
  const meshRendererRef = useRef<Hand3DRenderer | null>(null);
  const meshSnapRef = useRef<HTMLCanvasElement | null>(null);
  const snapWantedRef = useRef(false);
  const modeRef = useRef<Mode>('zonder');
  const [mode, setMode] = useState<Mode>('zonder');
  const [status, setStatus] = useState('Camera starten…');
  const [poseIndex, setPoseIndex] = useState(0);
  const [running, setRunning] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [flashOn, setFlashOn] = useState(false);
  const [tiles, setTiles] = useState<{ name: string; url: string }[]>([]);
  const [showTiles, setShowTiles] = useState(false);

  useEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useEffect(() => {
    let stopped = false;
    let landmarker: HandLandmarker | null = null;
    let raf = 0;
    let last = 0;

    (async () => {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      const video = videoRef.current;
      if (!video || stopped) return;
      video.srcObject = stream;
      await video.play().catch(() => {});

      const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
      landmarker = await HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.6,
        minTrackingConfidence: 0.6,
      }).catch(() =>
        HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
          runningMode: 'VIDEO',
          numHands: 2,
        }),
      );
      if (stopped) return;
      setStatus('Klaar');

      let lastTs = 0;
      const tick = () => {
        raf = requestAnimationFrame(tick);
        const v = videoRef.current;
        const overlay = overlayRef.current;
        const mesh = meshRef.current;
        if (!v || !overlay || !mesh || !v.videoWidth || !landmarker) return;
        const now = performance.now();
        if (now - last < 1000 / 30) return;
        last = now;
        const ts = Math.max(now, lastTs + 1);
        lastTs = ts;
        const hands = landmarker.detectForVideo(v, ts).landmarks ?? [];

        const w = overlay.clientWidth;
        const h = overlay.clientHeight;
        if (overlay.width !== w) overlay.width = w;
        if (overlay.height !== h) overlay.height = h;
        const ctx = overlay.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, w, h);
          if (modeRef.current === 'pipes') {
            for (const lm of hands) drawPipes(ctx, lm, w, h);
          }
        }

        if (modeRef.current === 'mesh') {
          if (!meshRendererRef.current) {
            try {
              meshRendererRef.current = new Hand3DRenderer(mesh, { interactive: false });
            } catch {
              meshRendererRef.current = null;
            }
          }
          const r = meshRendererRef.current;
          if (r) {
            r.setHands(hands, w, h, true, 0);
            r.render();
            // WebGL output is cleared after the frame, so copy it right now.
            if (snapWantedRef.current && meshSnapRef.current) {
              const sc = meshSnapRef.current.getContext('2d');
              if (sc) {
                sc.clearRect(0, 0, meshSnapRef.current.width, meshSnapRef.current.height);
                sc.drawImage(mesh, 0, 0, meshSnapRef.current.width, meshSnapRef.current.height);
              }
              snapWantedRef.current = false;
            }
          }
        }
      };
      tick();
    })().catch((err) => setStatus(`Fout: ${err?.message ?? err}`));

    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      landmarker?.close();
      meshRendererRef.current?.dispose();
      meshRendererRef.current = null;
    };
  }, []);

  const pose = POSES[poseIndex];

  const snap = async (m: Mode): Promise<void> => {
    modeRef.current = m;
    setMode(m);
    // Let one render frame draw the chosen layers before the capture.
    await new Promise((r) => setTimeout(r, 120));
    const video = videoRef.current;
    const overlay = overlayRef.current;
    const mesh = meshRef.current;
    if (!video || !overlay || !mesh) throw new Error('canvas niet klaar');

    const out = document.createElement('canvas');
    out.width = video.videoWidth;
    out.height = video.videoHeight;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('geen 2d-context');
    ctx.save();
    ctx.translate(out.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, out.width, out.height);
    ctx.restore();
    if (m === 'pipes') ctx.drawImage(overlay, 0, 0, out.width, out.height);
    if (m === 'mesh') {
      const snapCanvas = meshSnapRef.current ?? document.createElement('canvas');
      snapCanvas.width = out.width;
      snapCanvas.height = out.height;
      meshSnapRef.current = snapCanvas;
      snapWantedRef.current = true;
      for (let i = 0; i < 30 && snapWantedRef.current; i++) {
        await new Promise((r) => setTimeout(r, 30));
      }
      ctx.drawImage(snapCanvas, 0, 0, out.width, out.height);
    }

    const blob: Blob = await new Promise((resolve, reject) =>
      out.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob mislukt'))), 'image/jpeg', 0.92),
    );
    const name = `${pose.id}__${m}.jpg`;
    const res = await fetch(`${SAVE_URL}?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob,
    });
    if (!res.ok) throw new Error(`opslaan mislukt (${res.status})`);
    setLog((l) => [...l, name]);
    const url = URL.createObjectURL(blob);
    setTiles((t) => [...t, { name, url }]);
  };

  const announcePose = async (p: number) => {
    setPoseIndex(p);
    beep();
    // Two short yellow flashes of the instruction.
    for (let i = 0; i < 4; i++) {
      setFlashOn(i % 2 === 0);
      await new Promise((r) => setTimeout(r, FLASH_STEP_MS));
    }
    setFlashOn(false);
  };

  const runCapture = async () => {
    if (running) return;
    setRunning(true);
    try {
      for (let p = 0; p < POSES.length; p++) {
        await announcePose(p);
        for (let s = COUNTDOWN_S; s > 0; s--) {
          setCountdown(s);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setCountdown(0);
        // All three shots at the same hand position, so only the layers differ.
        for (const m of SHOTS) {
          await snap(m);
          await new Promise((r) => setTimeout(r, GAP_MS));
        }
        await new Promise((r) => setTimeout(r, POSE_GAP_MS));
      }
      setStatus('Alle foto\u2019s opgeslagen');
      setShowTiles(true);
    } catch (err: any) {
      setStatus(`Fout: ${err?.message ?? err}`);
    } finally {
      setCountdown(null);
      setRunning(false);
    }
  };

  const stage: React.CSSProperties = {
    position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
    width: 'min(100vw, 133.33vh)', height: 'min(100vh, 75vw)',
  };
  const layer: React.CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%' };

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', background: '#000' }}>
      <div style={stage}>
        <video
          ref={videoRef}
          muted
          playsInline
          style={{ ...layer, objectFit: 'fill', transform: 'scaleX(-1)' }}
        />
        <canvas ref={overlayRef} style={{ ...layer, pointerEvents: 'none' }} />
        <canvas ref={meshRef} style={{ ...layer, pointerEvents: 'none', visibility: mode === 'mesh' ? 'visible' : 'hidden' }} />
      </div>

      <div
        style={{
          position: 'absolute', top: 16, right: 16, padding: '12px 16px', borderRadius: 10,
          background: 'rgba(0,0,0,0.7)', maxWidth: 420, zIndex: 10, textAlign: 'right',
        }}
      >
        <div style={{ fontSize: 12, opacity: 0.7 }}>
          Gebaar {poseIndex + 1}/{POSES.length}{pose.hand ? ` · ${pose.hand} hand` : ''}
        </div>
        <div style={{ fontSize: 20, fontWeight: 600, marginTop: 4, color: flashOn ? '#facc15' : '#fff' }}>
          {pose.label}
        </div>
        <div style={{ fontSize: 12, marginTop: 6, opacity: 0.8 }}>Status: {status}</div>
        {countdown !== null && countdown > 0 && (
          <div style={{ fontSize: 56, fontWeight: 700, marginTop: 8 }}>{countdown}</div>
        )}
        {countdown === 0 && <div style={{ fontSize: 28, marginTop: 8 }}>📸</div>}
        <div style={{ marginTop: 10 }}>
          <button onClick={runCapture} disabled={running || status !== 'Klaar'} style={btn(running || status !== 'Klaar', true)}>
            {running ? 'Bezig…' : 'Start opnames'}
          </button>
          <div style={{ display: 'flex', gap: 6, marginTop: 8, justifyContent: 'flex-end' }}>
            {(['zonder', 'pipes', 'mesh'] as Mode[]).map((m) => (
              <button
                key={m}
                onClick={() => { modeRef.current = m; setMode(m); }}
                disabled={running}
                style={{ ...btn(running), outline: mode === m ? '2px solid #facc15' : 'none' }}
              >
                {m === 'zonder' ? 'Zonder pipes' : m === 'pipes' ? 'Pipes' : '3D mesh'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {tiles.length > 0 && (
        <button onClick={() => setShowTiles(true)} style={{ ...btn(false), position: 'absolute', bottom: 16, right: 16, zIndex: 10 }}>
          Overzicht ({tiles.length})
        </button>
      )}

      {showTiles && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 20, background: 'rgba(0,0,0,0.92)', overflow: 'auto', padding: 24 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
            <div style={{ fontSize: 18, fontWeight: 600 }}>Opnames ({tiles.length})</div>
            <button onClick={() => setShowTiles(false)} style={btn(false)}>Sluiten</button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
            {tiles.map((t) => (
              <figure key={t.name} style={{ margin: 0, background: '#111', borderRadius: 8, overflow: 'hidden' }}>
                <img src={t.url} alt={t.name} style={{ display: 'block', width: '100%' }} />
                <figcaption style={{ fontSize: 11, padding: '6px 8px', opacity: 0.8 }}>{t.name}</figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function btn(disabled: boolean, primary = false): React.CSSProperties {
  return {
    padding: '8px 12px', borderRadius: 8, border: 'none',
    background: disabled ? '#555' : primary ? '#0ea5e9' : '#333',
    color: '#fff', cursor: disabled ? 'default' : 'pointer',
  };
}

function PhotoTest({ name }: { name: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [text, setText] = useState('Laden…');
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const img = new Image();
      img.src = `/api/photo?name=${encodeURIComponent(name)}`;
      await img.decode();
      const { FilesetResolver: _f, HandLandmarker: HL } = await import('@mediapipe/tasks-vision');
      const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
      const lmk = await HL.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        numHands: 2,
      });
      // Saved photos are mirrored (like the preview). The live pipeline detects on the
      // raw camera frame, so flip the photo back before detection.
      const raw = document.createElement('canvas');
      raw.width = img.naturalWidth;
      raw.height = img.naturalHeight;
      const rctx = raw.getContext('2d')!;
      rctx.translate(raw.width, 0);
      rctx.scale(-1, 1);
      rctx.drawImage(img, 0, 0);
      const res = lmk.detect(raw);
      const hands = res.landmarks ?? [];
      const canvas = canvasRef.current!;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const mesh = document.createElement('canvas');
      mesh.width = img.naturalWidth;
      mesh.height = img.naturalHeight;
      const r = new Hand3DRenderer(mesh, { interactive: false });
      // Wait for the rig to load before rendering.
      for (let i = 0; i < 100 && !(r as any).loaded; i++) await new Promise((x) => setTimeout(x, 100));
      (globalThis as any).localStorage?.setItem('myjarvis-hand3d-debug', '1');
      for (let k = 0; k < 31; k++) r.setHands(hands, mesh.width, mesh.height, true, 0);
      r.render();
      ctx.drawImage(mesh, 0, 0);
      const rigs = (r as any).rigs as any[];
      const dump: any[] = [];
      for (const rg of rigs) {
        rg.group.traverse((o: any) => {
          if (o.isMesh || o.isSkinnedMesh) dump.push({ type: o.type, parent: o.parent?.name, visible: o.visible, wire: !!o.material?.wireframe, inGroup: rg.group.children.includes(o) });
        });
      }
      const scn = (r as any).scene;
      const all: any[] = [];
      scn.traverse((o: any) => {
        if (o.isMesh || o.isSkinnedMesh) {
          const wp = new (rigs[0].group.position.constructor)();
          o.getWorldPosition(wp);
          const chain: string[] = [];
          let cur: any = o;
          while (cur) { chain.push(`${cur.type}:${cur.name}:${cur.visible ? 1 : 0}`); cur = cur.parent; }
          all.push({ chain: chain.join(' < '), type: o.type, vis: o.visible, wire: !!o.material?.wireframe, world: wp.toArray().map((v: number) => +v.toFixed(2)), vcount: o.geometry?.attributes?.position?.count });
        }
      });
      const rigInfo = rigs.map((rg: any, i: number) => ({ i, uuid: rg.group.uuid, vis: rg.group.visible, parent: rg.group.parent?.type, inScene: rg.group.parent === scn, pos: rg.group.position.toArray().map((v: number) => +v.toFixed(1)) }));
      console.log('MESHES ' + JSON.stringify({ dump, all, rigInfo, sceneKids: scn.children.map((c: any) => `${c.type}:${c.name}:${c.uuid}`) }));
      const info = rigs.map((rg, i) => ({
        i,
        visible: rg.group.visible,
        restHandSize: rg.restHandSize,
        scale: rg.group.scale.toArray().map((v: number) => +v.toFixed(3)),
        pos: rg.group.position.toArray().map((v: number) => +v.toFixed(1)),
        wristWorld: rg.bones[0]?.getWorldPosition(new (rg.group.position.constructor)()).toArray().map((v: number) => +v.toFixed(3)),
      }));
      console.log('RIGINFO ' + JSON.stringify({ size: [mesh.width, mesh.height], lm0: hands[0]?.[0], lm9: hands[0]?.[9], rigs: info }));
      if (!cancelled) setText(`hands=${hands.length} ${JSON.stringify(hands.map((h) => h.length))}`);
      document.title = 'done';
    })().catch((e) => setText(`fout: ${e?.message ?? e}`));
    return () => { cancelled = true; };
  }, [name]);
  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
      <div style={{ position: 'absolute', top: 4, left: 4, color: '#fff', background: '#000a', fontSize: 12 }}>{text}</div>
    </div>
  );
}

const params = new URLSearchParams(location.search);
const testName = params.get('test');
createRoot(document.getElementById('root')!).render(testName ? <PhotoTest name={testName} /> : <App />);
