import { memo, useEffect, useState } from 'react';
import { useVoiceLevel } from '../lib/voice-level';

// Geodetische bol (Icosahedron subdivision level 2) — wired triangles in de kern.
function icosahedronVertices(): number[][] {
  const phi = (1 + Math.sqrt(5)) / 2;
  const raw = [
    [0, 1, phi], [0, 1, -phi], [0, -1, phi], [0, -1, -phi],
    [1, phi, 0], [1, -phi, 0], [-1, phi, 0], [-1, -phi, 0],
    [phi, 0, 1], [phi, 0, -1], [-phi, 0, 1], [-phi, 0, -1],
  ];
  return raw.map((v) => {
    const len = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / len, v[1] / len, v[2] / len];
  });
}

const STD_FACES: number[][] = [
  [0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],
  [1,5,9],[5,11,4],[11,10,2],[10,7,6],[7,1,8],
  [3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],
  [4,9,5],[2,4,11],[6,2,10],[8,6,7],[9,8,1],
];

function subdivideEdges(level: number): [number[], number[]][] {
  let verts = icosahedronVertices();
  let triangles = STD_FACES.map((f) => [f[0], f[1], f[2]]);
  for (let lvl = 0; lvl < level; lvl++) {
    const newTris: number[][] = [];
    const midCache = new Map<string, number>();
    const getMid = (a: number, b: number) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (midCache.has(key)) return midCache.get(key)!;
      const va = verts[a], vb = verts[b];
      const m = [(va[0]+vb[0])/2, (va[1]+vb[1])/2, (va[2]+vb[2])/2];
      const len = Math.hypot(m[0], m[1], m[2]);
      const nv = [m[0]/len, m[1]/len, m[2]/len];
      const idx = verts.length;
      verts.push(nv);
      midCache.set(key, idx);
      return idx;
    };
    for (const t of triangles) {
      const a = getMid(t[0], t[1]);
      const b = getMid(t[1], t[2]);
      const c = getMid(t[2], t[0]);
      newTris.push([t[0], a, c]);
      newTris.push([t[1], b, a]);
      newTris.push([t[2], c, b]);
      newTris.push([a, b, c]);
    }
    triangles = newTris;
  }
  const edgeSet = new Set<string>();
  const edges: [number[], number[]][] = [];
  for (const t of triangles) {
    const pairs: [number, number][] = [[t[0],t[1]],[t[1],t[2]],[t[2],t[0]]];
    for (const [u, v] of pairs) {
      const key = u < v ? `${u}_${v}` : `${v}_${u}`;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      edges.push([verts[u], verts[v]]);
    }
  }
  return edges;
}

const GEODESIC_EDGES = subdivideEdges(1);

export type RingState = 'idle' | 'listening' | 'processing' | 'speaking';

interface JarvisRingProps {
  size?: number;
  state?: RingState;
  amplitude?: number;
  label?: string;
  showStatus?: boolean;
  recording?: boolean;
  /** Server memory usage (0-100). Null hides the gauge. */
  memoryPct?: number | null;
  /** Server CPU usage (0-100). Drives the orange arc; null keeps the default arc. */
  cpuPct?: number | null;
  memoryUsedBytes?: number | null;
  memoryTotalBytes?: number | null;
  /** When true, the orb has no solid background circles (fully transparent). */
  transparent?: boolean;
}

function formatGigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

// Smooth colour gradient along the outer ring: cyan below ~20%, amber around
// 75% and red at 100%. Drawn as small arc segments because SVG cannot fill a
// stroke with an angular gradient directly.
function memorySegmentColor(pct: number): string {
  if (pct <= 75) {
    const t = Math.max(0, Math.min(100, (pct / 75) * 100));
    return `color-mix(in srgb, var(--color-accent-amber) ${t.toFixed(0)}%, var(--color-accent))`;
  }
  const t = Math.max(0, Math.min(100, ((pct - 75) / 25) * 100));
  return `color-mix(in srgb, var(--color-error) ${t.toFixed(0)}%, var(--color-accent-amber))`;
}

// Kleurverloop voor de CPU-boog: groen bij 0%, amber rond 50%, rood bij 100%.
function cpuSegmentColor(pct: number): string {
  if (pct <= 50) {
    const t = Math.max(0, Math.min(100, (pct / 50) * 100));
    return `color-mix(in srgb, var(--color-accent-amber, #f59e0b) ${t.toFixed(0)}%, #22c55e)`;
  }
  const t = Math.max(0, Math.min(100, ((pct - 50) / 50) * 100));
  return `color-mix(in srgb, #ef4444 ${t.toFixed(0)}%, var(--color-accent-amber, #f59e0b))`;
}

const MemoryRing = memo(function MemoryRing({
  memoryPct,
  memoryUsedBytes,
  memoryTotalBytes,
}: {
  memoryPct: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
}) {
  const accent = 'var(--color-accent)';
  const radius = 94;
  const circumference = 2 * Math.PI * radius;
  const safeMemory =
    typeof memoryPct === 'number' && Number.isFinite(memoryPct)
      ? Math.max(0, Math.min(100, memoryPct))
      : null;

  if (safeMemory === null) {
    return (
      <g className="jarvis-spin">
        <circle cx="100" cy="100" r="94" fill="none" stroke={accent} strokeWidth="1" strokeDasharray="2 8" opacity="0.30" />
      </g>
    );
  }

  const segments = 72;
  const filled = safeMemory / 100;
  const title =
    `Servergeheugen: ${Math.round(safeMemory)}%` +
    (typeof memoryUsedBytes === 'number' && typeof memoryTotalBytes === 'number'
      ? ` (${formatGigabytes(memoryUsedBytes)} van ${formatGigabytes(memoryTotalBytes)})`
      : '');

  return (
    <g>
      <title>{title}</title>
      <circle
        cx="100" cy="100" r={radius} fill="none"
        stroke={accent} strokeWidth="2.6" opacity="0.16"
      />
      {Array.from({ length: segments }, (_, i) => {
        const start = i / segments;
        if (start >= filled) return null;
        const fill = Math.min(1, (filled - start) * segments);
        if (fill <= 0) return null;
        const midPct = (start + fill / segments / 2) * 100;
        const length = circumference * (fill / segments) + 0.18;
        const angle = -90 + (i * 360) / segments;
        return (
          <circle
            key={i}
            cx="100" cy="100" r={radius} fill="none"
            style={{ stroke: memorySegmentColor(midPct) }}
            strokeWidth="3.2"
            strokeDasharray={`${length} ${circumference}`}
            transform={`rotate(${angle} 100 100)`}
          />
        );
      })}
    </g>
  );
});

export function JarvisRing({
  size = 190,
  state = 'idle',
  amplitude = 0,
  recording = false,
  memoryPct = null,
  cpuPct = null,
  memoryUsedBytes = null,
  memoryTotalBytes = null,
  transparent = false,
}: JarvisRingProps) {
  const active = state !== 'idle';
  // Lip-sync: the core grows with the loudness of the voice that is playing.
  const voiceLevel = useVoiceLevel((s) => s.level);
  const live = Math.max(amplitude, voiceLevel);
  const pulse = 1 + Math.min(0.55, live * 0.8);
  const accent = 'var(--color-accent)';
  const warm = 'var(--color-accent-amber)';
  const orangeRadius = 70;
  const orangeCircumference = 2 * Math.PI * orangeRadius;
  const safeCpu =
    typeof cpuPct === 'number' && Number.isFinite(cpuPct)
      ? Math.max(0, Math.min(100, cpuPct))
      : null;
  const cpuSegments = 72;
  const coreColor = recording ? warm : accent;

  // 3D-rotatie van de sphere (tumbling in alle richtingen).
  //
  // Every frame re-renders the whole geodesic wireframe, so it runs at ~30fps
  // instead of the display refresh rate and skips work while the tab is
  // hidden. The tumble reads the same; the SVG work is halved.
  const [t, setT] = useState(0);
  useEffect(() => {
    const FRAME_MS = 33;
    let raf = 0;
    let start: number | null = null;
    let last = 0;
    const step = (now: number) => {
      raf = requestAnimationFrame(step);
      if (start === null) start = now;
      if (document.hidden || now - last < FRAME_MS) return;
      last = now;
      setT((now - start) / 1000);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);

  const rotY = t * 0.7;
  const rotX = 0.4 + 0.2 * Math.sin(t * 0.35);
  const cosX = Math.cos(rotX), sinX = Math.sin(rotX);
  const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
  const coreR = 32 * pulse;
  const cx = 100, cy = 100;
  const lines = GEODESIC_EDGES.map(([a, b]) => {
    const proj = (v: number[]) => {
      const x1 = v[0] * cosY + v[2] * sinY;
      const z1 = -v[0] * sinY + v[2] * cosY;
      const y2 = v[1] * cosX - z1 * sinX;
      const z2 = v[1] * sinX + z1 * cosX;
      return { x: cx + x1 * coreR, y: cy + y2 * coreR, z: z2 };
    };
    const pa = proj(a), pb = proj(b);
    const midZ = (pa.z + pb.z) / 2;
    const shade = 0.4 + 0.6 * ((midZ + 1) / 2);
    return { x1: pa.x, y1: pa.y, x2: pb.x, y2: pb.y, shade };
  });

  // 60 tick marks
  const ticks = Array.from({ length: 60 }, (_, i) => i);


  return (
    <svg width={size} height={size} viewBox="0 0 200 200" className="jarvis-ring">
      {/* Achtergrondcirkel */}
      <circle cx="100" cy="100" r="96" fill={transparent ? 'none' : 'var(--color-bg-secondary)'} stroke={accent} strokeWidth="1" opacity={active ? 1 : 0.6} />

      {/* 60 maatstreepjes */}
      {ticks.map((i) => {
        const long = i % 5 === 0;
        const r1 = long ? 96 * 0.81 : 96 * 0.875;
        const r2 = 96 * 0.96;
        const angle = (i * 6 * Math.PI) / 180;
        const x1 = 100 + Math.cos(angle) * r1;
        const y1 = 100 + Math.sin(angle) * r1;
        const x2 = 100 + Math.cos(angle) * r2;
        const y2 = 100 + Math.sin(angle) * r2;
        return (
          <line
            key={i}
            x1={x1} y1={y1} x2={x2} y2={y2}
            stroke={accent}
            strokeWidth={long ? 1.6 : 1.0}
            opacity={long ? 0.85 : 0.45}
            strokeLinecap="round"
          />
        );
      })}

      {/* Buitenste ring: servergeheugen als kleurgradient, of de oude stippelring als er geen data is. */}
      <MemoryRing
        memoryPct={memoryPct}
        memoryUsedBytes={memoryUsedBytes}
        memoryTotalBytes={memoryTotalBytes}
      />

      {/* Oranje accentboog draait de andere kant op; lengte en kleur volgen %CPU. */}
      <g className="jarvis-spin-reverse">
        {safeCpu === null ? (
          <circle cx="100" cy="100" r={orangeRadius} fill="none" stroke={warm} strokeWidth="2.5" strokeDasharray="40 420" strokeLinecap="round" opacity={active ? 1 : 0.7} />
        ) : (
          <g opacity={active ? 1 : 0.7}>
            <title>{`Server-CPU: ${Math.round(safeCpu)}%`}</title>
            <circle
              cx="100" cy="100" r={orangeRadius} fill="none"
              stroke={warm} strokeWidth="2.5" opacity="0.16"
            />
            {Array.from({ length: cpuSegments }, (_, i) => {
              const start = i / cpuSegments;
              const filled = safeCpu / 100;
              if (start >= filled) return null;
              const fill = Math.min(1, (filled - start) * cpuSegments);
              if (fill <= 0) return null;
              const midPct = (start + fill / cpuSegments / 2) * 100;
              const length = orangeCircumference * (fill / cpuSegments) + 0.18;
              const angle = -90 + (i * 360) / cpuSegments;
              return (
                <circle
                  key={i}
                  cx="100" cy="100" r={orangeRadius} fill="none"
                  style={{ stroke: cpuSegmentColor(midPct) }}
                  strokeWidth="2.5"
                  strokeDasharray={`${length} ${orangeCircumference}`}
                  transform={`rotate(${angle} 100 100)`}
                />
              );
            })}
          </g>
        )}
      </g>

      {/* Roterende groep: cyan boog (boven de oranje boog) */}
      <g className="jarvis-spin">
        <circle cx="100" cy="100" r="74" fill="none" stroke={accent} strokeWidth="3" strokeDasharray="120 340" strokeLinecap="round" opacity={active ? 1 : 0.7} />
      </g>

      {/* Tegenroterende gestippelde ring */}
      <g className="jarvis-spin-reverse">
        <circle cx="100" cy="100" r="60" fill="none" stroke={accent} strokeWidth="1.5" strokeDasharray="6 10" opacity="0.6" />
      </g>

      {/* Secundaire boog (roteert trager dan de buitenste blauwe boog) */}
      <g className="jarvis-spin" style={{ animationDuration: '24s' }}>
        <circle cx="100" cy="100" r="64" fill="none" stroke={accent} strokeWidth="2" strokeDasharray="80 340" strokeLinecap="round" opacity="0.5" />
      </g>

      {/* 12 radiale streepjes */}
      {Array.from({ length: 12 }).map((_, i) => {
        const angle = (i * 30 * Math.PI) / 180;
        const x = 100 + Math.cos(angle) * 0;
        const y = 100 + Math.sin(angle) * (-30);
        return (
          <rect
            key={i}
            x={98.5} y={60}
            width={3} height={10}
            fill={accent}
            opacity="0.45"
            transform={`rotate(${i * 30} 100 100)`}
            rx={1.5}
          />
        );
      })}

      {/* Binnenste cirkel (strakke rand) met geodetische bol in het center. */}
      <defs>
        <filter id="jarvis-gold-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      <circle cx="100" cy="100" r={36 * pulse} fill={transparent ? 'none' : 'var(--color-bg)'} stroke={coreColor} strokeWidth="2" opacity="0.9" filter={recording ? 'url(#jarvis-gold-glow)' : undefined} />
      <g opacity={active ? 0.98 : 0.7} filter={recording ? 'url(#jarvis-gold-glow)' : undefined}>
        {lines.map((l, i) => (
          <g key={i}>
            <line
              x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
              stroke={coreColor}
              strokeWidth={recording ? 1.2 : 0.9}
              strokeOpacity={recording ? Math.min(1, l.shade + 0.2) : l.shade}
              strokeLinecap="round"
            />
            <line
              x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
              stroke={coreColor}
              strokeWidth={recording ? 3.2 : 2.2}
              strokeOpacity={recording ? l.shade * 0.55 : l.shade * 0.35}
              strokeLinecap="round"
            />
          </g>
        ))}
      </g>

      {/* Kleine witte kern */}
      <circle cx="100" cy="100" r={6 * (0.85 + live * 0.9)} fill={coreColor} opacity="0.95" filter={recording ? 'url(#jarvis-gold-glow)' : undefined} />
    </svg>
  );
}
