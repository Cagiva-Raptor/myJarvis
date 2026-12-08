import { useEffect, useState } from 'react';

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
}

export function JarvisRing({ size = 190, state = 'idle', amplitude = 0 }: JarvisRingProps) {
  const active = state !== 'idle';
  const accent = 'var(--color-accent)';
  const warm = 'var(--color-accent-amber)';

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
  const coreR = 32;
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
      <circle cx="100" cy="100" r="96" fill="var(--color-bg-secondary)" stroke={accent} strokeWidth="1" opacity={active ? 1 : 0.6} />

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

      {/* Buitenste gestippelde ring (roteert) */}
      <g className="jarvis-spin">
        <circle cx="100" cy="100" r="94" fill="none" stroke={accent} strokeWidth="1" strokeDasharray="2 8" opacity="0.30" />
      </g>

      {/* Roterende groep: cyan boog + oranje accentboog */}
      <g className="jarvis-spin">
        <circle cx="100" cy="100" r="74" fill="none" stroke={accent} strokeWidth="3" strokeDasharray="120 340" strokeLinecap="round" opacity={active ? 1 : 0.7} />
        <circle cx="100" cy="100" r="74" fill="none" stroke={warm} strokeWidth="2.5" strokeDasharray="40 420" strokeLinecap="round" opacity={active ? 1 : 0.7} />
      </g>

      {/* Tegenroterende gestippelde ring */}
      <g className="jarvis-spin-reverse">
        <circle cx="100" cy="100" r="62" fill="none" stroke={accent} strokeWidth="1.5" strokeDasharray="6 10" opacity="0.6" />
      </g>

      {/* Secundaire boog (roteert) */}
      <g className="jarvis-spin">
        <circle cx="100" cy="100" r="68" fill="none" stroke={accent} strokeWidth="2" strokeDasharray="80 340" strokeLinecap="round" opacity="0.5" />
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
      <circle cx="100" cy="100" r="36" fill="black" stroke={accent} strokeWidth="2" opacity="0.9" />
      <g opacity={active ? 0.98 : 0.7}>
        {lines.map((l, i) => (
          <g key={i}>
            <line
              x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
              stroke={accent}
              strokeWidth={0.9}
              strokeOpacity={l.shade}
              strokeLinecap="round"
            />
            <line
              x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2}
              stroke={accent}
              strokeWidth={2.2}
              strokeOpacity={l.shade * 0.35}
              strokeLinecap="round"
            />
          </g>
        ))}
      </g>

      {/* Kleine witte kern */}
      <circle cx="100" cy="100" r="6" fill={accent} opacity="0.95" />
    </svg>
  );
}
