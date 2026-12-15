/**
 * Face mesh overlay.
 *
 * Camera frames never leave this Mac except for one small aligned crop when the
 * user asks "who is this?" or logs in with a face. The browser does detection,
 * presence and the mesh; the server only computes a face vector from that crop.
 *
 * The camera preview works like the hand preview: it sits in the same corner,
 * can be collapsed, and can be moved to its own window on a second screen. The
 * spot and the open/docked state are remembered. The mesh can also be drawn on
 * the whole main screen, like the hand pipes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { FaceLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
// The MediaPipe wasm runtime ships with the package; `?url` keeps it offline.
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import { ScanFace, ExternalLink, Minimize2, Maximize2, X } from 'lucide-react';
import { useAppStore } from '../lib/store';
import { enrollFace, identifyFace, listFaces, deleteFace, type EnrolledFace } from '../lib/faces';
import { alignedCrop } from '../lib/face-capture';
import { transcribeLipRead } from '../lib/api';

const FACE_MODEL_URL = `${import.meta.env.BASE_URL}models/face_landmarker.task`;
const POSE_MODEL_URL = `${import.meta.env.BASE_URL}models/pose_landmarker_lite.task`;

// Inference budget: ~15 processed frames per second. The preview keeps running
// at full rate; only the detector skips frames.
const MIN_FRAME_GAP_MS = 66;
const PRESENCE_INTERVAL_MS = 250;
const AUTO_IDENTIFY_MS = 3000;

// Where the separate preview window was last seen. The face preview starts
// from the hand preview spot, so both cameras open in the same place.
const GEOM_KEY = 'myjarvis-face-preview-window';
const HAND_GEOM_KEY = 'myjarvis-hand-preview-window';
const DEFAULT_GEOM = { x: 80, y: 80, w: 480, h: 360, max: false };

type Geom = typeof DEFAULT_GEOM;
type Status = 'starting' | 'ready' | 'error';

function loadGeom(): Geom {
  try {
    const raw = localStorage.getItem(GEOM_KEY) ?? localStorage.getItem(HAND_GEOM_KEY);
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

function poseVisible(landmarks: NormalizedLandmark[]): boolean {
  const nose = landmarks[0];
  const shoulders = [landmarks[11], landmarks[12]];
  const visibleShoulders = shoulders.filter((s) => s && (s.visibility ?? 0) > 0.5).length;
  return Boolean(nose && (nose.visibility ?? 0) > 0.5) && visibleShoulders >= 1;
}

function accentColor(): string {
  return (
    getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() ||
    '#4cc9f0'
  );
}

/** Draw the mesh dots on a canvas. */
function drawMesh(
  canvas: HTMLCanvasElement,
  points: NormalizedLandmark[] | null,
  options: { dark?: boolean } = {},
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  if (options.dark) {
    ctx.fillStyle = '#05070c';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  if (!points) return;
  ctx.fillStyle = accentColor();
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    ctx.beginPath();
    ctx.arc(
      point.x * canvas.width,
      point.y * canvas.height,
      i % 7 === 0 ? 1.7 : 1.1,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
}

/** Draw the mirrored camera frame plus the mesh, for the detached window. */
function drawMirroredFrame(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  points: NormalizedLandmark[] | null,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.save();
  ctx.translate(w, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, w, h);
  ctx.restore();
  if (!points) return;
  ctx.fillStyle = accentColor();
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    ctx.beginPath();
    ctx.arc((1 - point.x) * w, point.y * h, i % 7 === 0 ? 2 : 1.3, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Draw the face on the whole main screen. The face maps to a tall box on the
 * left side, so the mesh is visible while the user works.
 */
function drawScreenMesh(canvas: HTMLCanvasElement, points: NormalizedLandmark[] | null) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!points || points.length === 0) return;

  // Size the box to the real face: the spread of the landmarks, not a fixed
  // ratio. The camera face is wider than the old fixed box, so the mesh matches it.
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const faceW = Math.max(0.0001, maxX - minX);
  const faceH = Math.max(0.0001, maxY - minY);
  const targetH = canvas.height * 0.62;
  const scale = targetH / faceH;
  const boxW = faceW * scale;
  const boxH = targetH;
  const ox = 24;
  const oy = (canvas.height - boxH) / 2;
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = accentColor();
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    ctx.beginPath();
    ctx.arc(
      ox + (1 - (point.x - minX) / faceW) * boxW,
      oy + ((point.y - minY) / faceH) * boxH,
      i % 7 === 0 ? 2.4 : 1.5,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

export function FaceOverlay() {
  const updateSettings = useAppStore((s) => s.updateSettings);
  const previewOpen = useAppStore((s) => s.settings.facePreviewOpen ?? true);
  const detached = useAppStore((s) => s.settings.facePreviewDetached ?? false);
  const meshOnScreen = useAppStore((s) => s.settings.faceMeshOnScreen ?? false);
  const autoIdentify = useAppStore((s) => s.settings.faceAutoIdentify ?? true);
  const threshold = useAppStore((s) => s.settings.faceThreshold ?? 0.55);
  const handControl = useAppStore((s) => s.settings.handControl ?? false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const popupRef = useRef<Window | null>(null);
  const popupCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const geomTimerRef = useRef(0);
  const landmarksRef = useRef<NormalizedLandmark[] | null>(null);
  const smoothedRef = useRef<NormalizedLandmark[] | null>(null);
  // Lip-reading recorder state (camera is owned by this component).
  const lipRecorderRef = useRef<MediaRecorder | null>(null);
  const lipChunksRef = useRef<Blob[]>([]);
  const lipTimerRef = useRef<number | null>(null);
  const lipStateRef = useRef<'idle' | 'recording' | 'transcribing'>('idle');

  const [status, setStatus] = useState<Status>('starting');
  const [error, setError] = useState('');
  const [hideCamera, setHideCamera] = useState(false);
  const [person, setPerson] = useState(false);
  const [meshCount, setMeshCount] = useState(0);
  const [match, setMatch] = useState<string>('');
  const [matchScore, setMatchScore] = useState<number | null>(null);
  const [matchKnown, setMatchKnown] = useState<boolean>(false);
  const [recent, setRecent] = useState<{ name: string; score: number; known: boolean; at: number }[]>([]);
  const [candidates, setCandidates] = useState<{ id: string; name: string; score: number }[]>([]);
  const [checking, setChecking] = useState(false);
  const [name, setName] = useState('');
  const [faces, setFaces] = useState<EnrolledFace[]>([]);
  const [note, setNote] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [popupOpen, setPopupOpen] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const refreshFaces = useCallback(() => {
    listFaces()
      .then(setFaces)
      .catch(() => setFaces([]));
  }, []);

  useEffect(() => {
    refreshFaces();
  }, [refreshFaces]);

  const identifyNow = useCallback(async (quiet = false) => {
    const video = videoRef.current;
    const landmarks = landmarksRef.current;
    if (!video || !landmarks) {
      if (!quiet) setMatch('No face in view');
      return;
    }
    const crop = alignedCrop(video, landmarks);
    if (!crop) {
      if (!quiet) setMatch('Could not read the frame');
      return;
    }
    setChecking(true);
    try {
      const result = await identifyFace(crop, threshold);
      setMatchKnown(result.known);
      setMatchScore(result.score);
      setCandidates(result.candidates ?? []);
      setMatch(result.known ? `${result.name} (${result.score.toFixed(2)})` : 'Unknown face');
      setRecent((prev) => [
        { name: result.known ? result.name : 'Unknown', score: result.score, known: result.known, at: Date.now() },
        ...prev,
      ].slice(0, 6));
    } catch (err) {
      setMatch(err instanceof Error ? err.message : 'Face check failed');
    } finally {
      setChecking(false);
    }
  }, [threshold]);

  const rememberFace = useCallback(async () => {
    const clean = name.trim();
    if (!clean) {
      setNote('Give the face a name first.');
      return;
    }
    const video = videoRef.current;
    if (!video) {
      setNote('No face in view.');
      return;
    }
    setEnrolling(true);
    setNote('Capturing 3 samples...');
    let saved = 0;
    try {
      // Burst enrollment: three crops taken a moment apart give the model
      // three slightly different views, which makes later matches far more
      // reliable than a single frozen frame.
      for (let i = 0; i < 3; i += 1) {
        const landmarks = landmarksRef.current;
        if (!landmarks) {
          setNote('Lost the face. Try again.');
          break;
        }
        const crop = alignedCrop(video, landmarks);
        if (!crop) {
          setNote('Could not read the frame.');
          break;
        }
        await enrollFace(clean, crop);
        saved += 1;
        setNote(`Saved ${saved}/3 samples...`);
        if (i < 2) await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (saved > 0) {
        setNote(`Saved ${clean} (${saved} sample${saved === 1 ? '' : 's'}).`);
        setName('');
        refreshFaces();
      }
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setEnrolling(false);
    }
  }, [name, refreshFaces]);

  const handleDeleteFace = useCallback(async (id: string, faceName: string) => {
    setDeletingId(id);
    try {
      await deleteFace(id);
      setNote(`Removed ${faceName}.`);
      refreshFaces();
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'Could not remove.');
    } finally {
      setDeletingId(null);
    }
  }, [refreshFaces]);

  const rememberPopupGeom = useCallback(() => {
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
  }, []);

  const closePreviewWindow = useCallback(() => {
    window.clearInterval(geomTimerRef.current);
    const win = popupRef.current;
    popupRef.current = null;
    popupCanvasRef.current = null;
    setPopupOpen(false);
    if (win && !win.closed) {
      rememberPopupGeom();
      try {
        win.close();
      } catch {
        // The window may already be gone.
      }
    }
  }, [rememberPopupGeom]);

  const openPreviewWindow = useCallback(() => {
    const g = loadGeom();
    const win = window.open(
      '',
      'myjarvis-face-preview',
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
      doc.title = 'Jarvis face mesh';
      doc.body.innerHTML = '';
      doc.body.style.cssText = 'margin:0;background:#000;overflow:hidden;height:100vh';
      const canvas = doc.createElement('canvas');
      canvas.width = 960;
      canvas.height = 720;
      canvas.style.cssText = 'display:block;width:100vw;height:100vh;object-fit:contain';
      doc.body.appendChild(canvas);
      popupCanvasRef.current = canvas;
    } catch {
      setPopupBlocked(true);
      popupRef.current = null;
      return;
    }
    try {
      win.moveTo(g.x, g.y);
      win.resizeTo(g.w, g.h);
      if (g.max) {
        const screen = window.screen as Screen & { availLeft?: number; availTop?: number };
        win.moveTo(screen.availLeft ?? 0, screen.availTop ?? 0);
        win.resizeTo(screen.availWidth, screen.availHeight);
      }
    } catch {
      // Some browsers ignore this; the size from the features stays.
    }

    window.clearInterval(geomTimerRef.current);
    geomTimerRef.current = window.setInterval(() => {
      const w = popupRef.current;
      if (!w || w.closed) {
        window.clearInterval(geomTimerRef.current);
        popupRef.current = null;
        popupCanvasRef.current = null;
        setPopupOpen(false);
        useAppStore.getState().updateSettings({ facePreviewDetached: false });
        return;
      }
      rememberPopupGeom();
    }, 700);

    setPopupOpen(true);
    updateSettings({ facePreviewDetached: true, facePreviewOpen: true });
  }, [rememberPopupGeom, updateSettings]);

  const dockPreviewInline = useCallback(() => {
    closePreviewWindow();
    updateSettings({ facePreviewDetached: false, facePreviewOpen: true });
  }, [closePreviewWindow, updateSettings]);

  // A preview that was undocked comes back after a reload. A browser may block
  // the window without a click; then the panel shows the "Open window" button.
  useEffect(() => {
    const s = useAppStore.getState().settings;
    if (s.facePreviewDetached && s.facePreviewOpen !== false) {
      openPreviewWindow();
    }
    // Only on mount: later changes come from the buttons.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => closePreviewWindow(), [closePreviewWindow]);

  // Lip-reading: while the prompt textarea has focus and a face is in view,
  // record short video clips from the camera and transcribe them to text.
  useEffect(() => {
    const MAX_CLIP_MS = 4000;

    const startRecording = () => {
      if (lipStateRef.current !== 'idle') return;
      const video = videoRef.current;
      if (!video) return;
      const stream = video.srcObject as MediaStream | null;
      if (!stream) return;
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      if (!landmarksRef.current) return; // no face in view

      const recStream = new MediaStream([track]);
      let mimeType = 'video/webm;codecs=vp8';
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        mimeType = 'video/webm';
        if (!MediaRecorder.isTypeSupported(mimeType)) mimeType = '';
      }
      let recorder: MediaRecorder;
      try {
        recorder = new MediaRecorder(recStream, mimeType ? { mimeType } : undefined);
      } catch {
        return;
      }
      lipChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) lipChunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        lipStateRef.current = 'transcribing';
        const blob = new Blob(lipChunksRef.current, { type: recorder.mimeType || 'video/webm' });
        lipChunksRef.current = [];
        if (blob.size > 0) {
          try {
            const result = await transcribeLipRead(blob, 'clip.webm');
            const text = (result.text || '').trim();
            if (text) {
              window.dispatchEvent(new CustomEvent('myjarvis-lipread-text', { detail: { text } }));
            }
          } catch {
            // Transcription failed; ignore and keep going.
          }
        }
        lipStateRef.current = 'idle';
        // Start a new clip if the textarea is still focused.
        window.setTimeout(() => {
          if (document.activeElement instanceof HTMLTextAreaElement && lipStateRef.current === 'idle') {
            startRecording();
          }
        }, 300);
      };
      try {
        recorder.start();
      } catch {
        return;
      }
      lipRecorderRef.current = recorder;
      lipStateRef.current = 'recording';
      lipTimerRef.current = window.setTimeout(() => {
        const r = lipRecorderRef.current;
        if (r && r.state === 'recording') r.stop();
      }, MAX_CLIP_MS);
    };

    const stopRecording = () => {
      if (lipTimerRef.current) {
        clearTimeout(lipTimerRef.current);
        lipTimerRef.current = null;
      }
      const r = lipRecorderRef.current;
      if (r && r.state === 'recording') r.stop();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (target instanceof HTMLTextAreaElement) startRecording();
    };
    const onFocusOut = (e: FocusEvent) => {
      const target = e.target as Element | null;
      if (target instanceof HTMLTextAreaElement) {
        window.setTimeout(() => {
          if (!(document.activeElement instanceof HTMLTextAreaElement)) stopRecording();
        }, 100);
      }
    };

    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      stopRecording();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let face: FaceLandmarker | null = null;
    let pose: PoseLandmarker | null = null;
    let raf = 0;
    let lastRun = 0;
    let lastPose = 0;
    let busy = false;
    let present = false;

    const render = () => {
      const points = smoothedRef.current;
      const inline = canvasRef.current;
      if (inline) drawMesh(inline, points, { dark: hideCamera });
      const popup = popupCanvasRef.current;
      const video = videoRef.current;
      if (popup && video && video.readyState >= 2) {
        drawMirroredFrame(popup, video, points);
      }
      const screen = screenCanvasRef.current;
      if (screen) drawScreenMesh(screen, points);
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      const now = performance.now();
      // Drop frames while inference is busy. Without this the mesh drifts
      // behind the image while the frame rate still looks healthy.
      if (busy || now - lastRun < MIN_FRAME_GAP_MS) {
        render();
        return;
      }
      busy = true;
      lastRun = now;
      try {
        if (pose && now - lastPose > PRESENCE_INTERVAL_MS) {
          lastPose = now;
          const poses = pose.detectForVideo(video, now);
          present = poses.landmarks.some((landmarks) => poseVisible(landmarks));
          setPerson(present);
        }
        if (present && face) {
          const result = face.detectForVideo(video, now);
          const landmarks = result.faceLandmarks?.[0] ?? null;
          if (landmarks) {
            if (!smoothedRef.current || smoothedRef.current.length !== landmarks.length) {
              smoothedRef.current = landmarks.map((point) => ({ ...point }));
            } else {
              // Light smoothing keeps the dots from shaking on every frame.
              smoothedRef.current = smoothedRef.current.map((old, index) => {
                const next = landmarks[index];
                return {
                  ...next,
                  x: old.x * 0.45 + next.x * 0.55,
                  y: old.y * 0.45 + next.y * 0.55,
                  z: (old.z ?? 0) * 0.45 + (next.z ?? 0) * 0.55,
                };
              });
            }
            landmarksRef.current = landmarks;
            setMeshCount(landmarks.length);
          } else {
            smoothedRef.current = null;
            landmarksRef.current = null;
          }
        } else {
          smoothedRef.current = null;
          landmarksRef.current = null;
          setMeshCount(0);
        }
        render();
      } catch {
        // One bad frame must not stop the loop.
      } finally {
        busy = false;
      }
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

        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = video.videoWidth || 640;
          canvas.height = video.videoHeight || 480;
        }
        const screen = screenCanvasRef.current;
        if (screen) {
          screen.width = window.innerWidth;
          screen.height = window.innerHeight;
        }

        const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
        const gpu = 'GPU' as const;
        const cpu = 'CPU' as const;
        const base = (path: string, delegate: 'GPU' | 'CPU') => ({
          baseOptions: { modelAssetPath: path, delegate },
        });

        face = await FaceLandmarker.createFromOptions(fileset, {
          ...base(FACE_MODEL_URL, gpu),
          runningMode: 'VIDEO' as const,
          numFaces: 1,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
          outputFaceBlendshapes: false,
          outputFacialTransformationMatrixes: false,
        }).catch(() =>
          FaceLandmarker.createFromOptions(fileset, {
            ...base(FACE_MODEL_URL, cpu),
            runningMode: 'VIDEO' as const,
            numFaces: 1,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          }),
        );
        pose = await PoseLandmarker.createFromOptions(fileset, {
          ...base(POSE_MODEL_URL, gpu),
          runningMode: 'VIDEO' as const,
          numPoses: 1,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        }).catch(() =>
          PoseLandmarker.createFromOptions(fileset, {
            ...base(POSE_MODEL_URL, cpu),
            runningMode: 'VIDEO' as const,
            numPoses: 1,
            minPoseDetectionConfidence: 0.5,
            minPosePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          }),
        );
        if (cancelled) {
          face.close();
          pose.close();
          return;
        }
        setStatus('ready');
        raf = requestAnimationFrame(tick);
      } catch (err: unknown) {
        if (cancelled) return;
        const name = (err as { name?: string })?.name ?? '';
        if (name === 'NotAllowedError' || name === 'SecurityError') {
          setError('Camera access was blocked. Allow the camera for this site, then reload.');
        } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
          setError('No camera found.');
        } else {
          setError((err as Error)?.message || 'Face mesh could not start.');
        }
        setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      face?.close();
      pose?.close();
      stream?.getTracks().forEach((track) => track.stop());
    };
    // The camera and both models are owned by this effect for its whole life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the full-screen mesh canvas the size of the window.
  useEffect(() => {
    if (!meshOnScreen) return;
    const resize = () => {
      const canvas = screenCanvasRef.current;
      if (!canvas) return;
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [meshOnScreen]);

  // Redraw when the camera image is hidden, so the dots keep their last frame.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawMesh(canvas, smoothedRef.current, { dark: hideCamera });
  }, [hideCamera]);

  useEffect(() => {
    if (!autoIdentify || !person) return;
    const timer = window.setInterval(() => {
      void identifyNow(true);
    }, AUTO_IDENTIFY_MS);
    return () => window.clearInterval(timer);
  }, [autoIdentify, person, identifyNow]);

  const panelBottom = handControl ? 326 : 16;

  return (
    <>
      {/* Face mesh on the whole main screen, like the hand pipes. */}
      {meshOnScreen && (
        <canvas
          ref={screenCanvasRef}
          aria-hidden="true"
          style={{
            position: 'fixed',
            inset: 0,
            width: '100vw',
            height: '100vh',
            pointerEvents: 'none',
            zIndex: 45,
          }}
        />
      )}

      <div
        style={{
          position: 'fixed',
          right: 16,
          bottom: panelBottom,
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
            title={previewOpen ? 'Face mesh' : 'Preview hidden. The mesh still runs.'}
            style={{ display: 'inline-flex', cursor: 'help' }}
          >
            <ScanFace size={12} style={{ color: 'var(--color-accent)' }} />
          </span>
          <span className="text-[11px] font-semibold" style={{ color: 'var(--color-text)' }}>
            Face mesh
          </span>
          <span className="text-[9px] tabular-nums" style={{ color: 'var(--color-text-tertiary)' }}>
            {status === 'ready' ? `${meshCount} pts` : status}
          </span>
          {detached ? (
            <button
              onClick={dockPreviewInline}
              aria-label="Move the face preview back into the page"
              title="Move the preview back into the page"
              className="ml-auto cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              <Minimize2 size={12} />
            </button>
          ) : (
            <button
              onClick={openPreviewWindow}
              aria-label="Open the face preview in its own window"
              title="Open the preview in its own window (for a second screen)"
              className="ml-auto cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              <ExternalLink size={12} />
            </button>
          )}
          {!detached && (
            <button
              onClick={() => updateSettings({ facePreviewOpen: !previewOpen })}
              aria-label={previewOpen ? 'Hide the face preview' : 'Show the face preview'}
              title={previewOpen ? 'Hide preview' : 'Show preview'}
              className="ml-1 cursor-pointer rounded p-0.5"
              style={{ color: 'var(--color-text-tertiary)' }}
            >
              {previewOpen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            </button>
          )}
          <button
            onClick={() => updateSettings({ faceOverlay: false })}
            aria-label="Turn the face overlay off"
            className="ml-1 cursor-pointer rounded p-0.5"
            style={{ color: 'var(--color-text-tertiary)' }}
          >
            <X size={12} />
          </button>
        </div>

        {/* The video stays mounted when the preview is closed or detached:
            the camera and the full-screen mesh must keep running. */}
        <div
          className="relative bg-black"
          style={{
            height: previewOpen && !detached ? 124 : 0,
            overflow: 'hidden',
            position: previewOpen && !detached ? 'relative' : 'absolute',
            left: previewOpen && !detached ? undefined : -9999,
            top: previewOpen && !detached ? undefined : 0,
            width: 220,
          }}
        >
            <video
              ref={videoRef}
              playsInline
              muted
              style={{
                display: 'block',
                width: '100%',
                height: '100%',
                objectFit: 'cover',
                transform: 'scaleX(-1)',
                opacity: hideCamera ? 0 : 1,
              }}
            />
            <canvas
              ref={canvasRef}
              aria-hidden="true"
              style={{
                position: 'absolute',
                inset: 0,
                width: '100%',
                height: '100%',
                transform: 'scaleX(-1)',
                pointerEvents: 'none',
              }}
            />
            {status !== 'ready' && previewOpen && !detached && (
              <div
                className="absolute inset-0 flex items-center justify-center px-3 text-center"
                style={{ fontSize: 10, color: status === 'error' ? 'var(--color-error)' : 'var(--color-text-secondary)' }}
              >
                {status === 'error' ? error : 'Starting camera…'}
              </div>
            )}
        </div>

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

        {previewOpen && (
        <div className="px-2.5 py-1.5 text-[10px] space-y-1" style={{ color: 'var(--color-text-secondary)' }}>
          <div className="flex items-center justify-between gap-2">
            <span>{person ? 'Person in view' : 'No person'}</span>
            <span
              style={{
                color: matchKnown
                  ? 'var(--color-success)'
                  : matchScore !== null && matchScore >= 0.4
                    ? 'var(--color-warning, #f59e0b)'
                    : 'var(--color-text-tertiary)',
              }}
            >
              {status === 'ready' ? (match || 'Not checked') : '—'}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => void identifyNow(false)}
              disabled={checking || status !== 'ready'}
              className="px-1.5 py-0.5 rounded cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            >
              {checking ? 'Checking…' : 'Who is this?'}
            </button>
            <button
              onClick={() => updateSettings({ faceAutoIdentify: !autoIdentify })}
              className="px-1.5 py-0.5 rounded cursor-pointer"
              style={{
                background: autoIdentify ? 'var(--color-accent)' : 'var(--color-bg-tertiary)',
                border: '1px solid var(--color-border)',
                color: autoIdentify ? '#04070c' : 'var(--color-text)',
              }}
            >
              Auto {autoIdentify ? 'on' : 'off'}
            </button>
            <button
              onClick={() => setHideCamera((v) => !v)}
              className="px-1.5 py-0.5 rounded cursor-pointer"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            >
              {hideCamera ? 'Show cam' : 'Hide cam'}
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name this face"
              className="flex-1 min-w-0 px-1.5 py-0.5 rounded outline-none"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            />
            <button
              onClick={() => void rememberFace()}
              disabled={status !== 'ready' || enrolling}
              className="px-1.5 py-0.5 rounded cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
            >
              {enrolling ? 'Saving…' : 'Remember'}
            </button>
          </div>
          {candidates.length > 0 && status === 'ready' && (
            <div className="text-[9px]" style={{ color: 'var(--color-text-tertiary)' }}>
              Closest: {candidates.map((c) => `${c.name || 'unnamed'} ${c.score.toFixed(2)}`).join(' · ')}
            </div>
          )}
          {faces.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {faces.map((f) => (
                <span
                  key={f.id}
                  className="inline-flex items-center gap-1 px-1 py-0.5 rounded text-[9px]"
                  style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
                >
                  {f.name}
                  <button
                    onClick={() => void handleDeleteFace(f.id, f.name)}
                    disabled={deletingId === f.id}
                    aria-label={`Remove ${f.name}`}
                    className="cursor-pointer"
                    style={{ color: 'var(--color-text-tertiary)' }}
                  >
                    {deletingId === f.id ? '…' : '×'}
                  </button>
                </span>
              ))}
            </div>
          )}
          {note && <div className="text-[9px]">{note}</div>}
        </div>
        )}
      </div>
    </>
  );
}
