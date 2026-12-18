/**
 * Login screen.
 *
 * Two ways in: the face check (same model as the face mesh) or a user name
 * with a password. The camera only runs while this page is open.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { FaceLandmarker } from '@mediapipe/tasks-vision';
import type { NormalizedLandmark } from '@mediapipe/tasks-vision';
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';
import { ScanFace, KeyRound, LogIn, X } from 'lucide-react';
import { alignedCrop } from '../lib/face-capture';
import { faceLoginRequest, loginRequest } from '../lib/users';
import { signInWith } from '../lib/auth';

const FACE_MODEL_URL = `${import.meta.env.BASE_URL}models/face_landmarker.task`;

type Mode = 'face' | 'password';
type Status = 'starting' | 'ready' | 'error';

export function LoginPage() {
  const [mode, setMode] = useState<Mode>('face');
  const [status, setStatus] = useState<Status>('starting');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // The preview starts hidden; a failed sign-in shows the button to open it.
  const [showPreview, setShowPreview] = useState(false);
  // True once the camera stream plays, even while the face model still loads.
  const [cameraOn, setCameraOn] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const landmarksRef = useRef<NormalizedLandmark[] | null>(null);
  // Kept in refs so the camera loop can start a login without restarting.
  const busyRef = useRef(false);
  const autoRef = useRef({ frames: 0, lastTry: 0, done: false });
  const timingRef = useRef({ started: performance.now(), camera: 0, model: 0, firstFace: 0 });

  const loginWithFace = useCallback(async (auto = false) => {
    if (busyRef.current) return;
    const video = videoRef.current;
    const landmarks = landmarksRef.current;
    if (!video || !landmarks) {
      if (!auto) setMessage('No face in view. Look at the camera and try again.');
      return;
    }
    const crop = alignedCrop(video, landmarks);
    if (!crop) {
      if (!auto) setMessage('Could not read the camera frame.');
      return;
    }
    busyRef.current = true;
    autoRef.current.lastTry = performance.now();
    setBusy(true);
    setMessage(auto ? 'Face found. Signing you in…' : 'Checking your face…');
    const loginStart = performance.now();
    try {
      const result = await faceLoginRequest(crop);
      autoRef.current.done = true;
      // Handy when a sign-in feels slow: shows where the time went.
      console.info('[face-login]', {
        cameraMs: Math.round(timingRef.current.camera),
        modelMs: Math.round(timingRef.current.model),
        firstFaceMs: Math.round(timingRef.current.firstFace),
        loginMs: Math.round(performance.now() - loginStart),
      });
      signInWith(result.token, result.user);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Face login failed');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const faceLoginRef = useRef(loginWithFace);
  faceLoginRef.current = loginWithFace;

  const loginWithPassword = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) {
      setMessage('Fill in your user name and password.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const result = await loginRequest(username.trim(), password);
      signInWith(result.token, result.user);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setBusy(false);
    }
  }, [username, password]);

  useEffect(() => {
    if (mode !== 'face') return;
    setCameraOn(false);
    let cancelled = false;
    let stream: MediaStream | null = null;
    let face: FaceLandmarker | null = null;
    let raf = 0;
    let lastRun = 0;
    let busyInference = false;

    const drawMesh = (points: NormalizedLandmark[] | null) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!points) return;
      const accent =
        getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() ||
        '#4cc9f0';
      ctx.fillStyle = accent;
      for (let i = 0; i < points.length; i += 1) {
        const point = points[i];
        ctx.beginPath();
        ctx.arc(
          point.x * canvas.width,
          point.y * canvas.height,
          i % 7 === 0 ? 1.9 : 1.2,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      const now = performance.now();
      if (busyInference || now - lastRun < 60) return;
      busyInference = true;
      lastRun = now;
      try {
        if (face) {
          const result = face.detectForVideo(video, now);
          const landmarks = result.faceLandmarks?.[0] ?? null;
          landmarksRef.current = landmarks;
          drawMesh(landmarks);
          const auto = autoRef.current;
          if (!landmarks) {
            auto.frames = 0;
          } else if (!auto.done && !busyRef.current) {
            if (!timingRef.current.firstFace) {
              timingRef.current.firstFace = performance.now() - timingRef.current.started;
            }
            auto.frames += 1;
            // Six steady detections keep a false landmark from logging in.
            if (auto.frames >= 6 && now - auto.lastTry > 4000) {
              auto.frames = 0;
              void faceLoginRef.current(true);
            }
          }
        }
      } catch {
        // One bad frame must not stop the preview.
      } finally {
        busyInference = false;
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
        timingRef.current.camera = performance.now() - timingRef.current.started;
        if (cancelled) return;
        // The stream is live: the camera is on. Do not wait for play() or the model.
        setCameraOn(true);
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play().catch(() => {});
        const canvas = canvasRef.current;
        if (canvas) {
          canvas.width = video.videoWidth || 640;
          canvas.height = video.videoHeight || 480;
        }
        // Let the browser paint the "camera is on" text first. The model
        // compile below blocks the main thread for several seconds, and a
        // state change made after that would only show when it is done.
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        });
        if (cancelled) return;
        const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
        face = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: 'GPU' },
          runningMode: 'VIDEO',
          numFaces: 1,
        }).catch(() =>
          FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: 'CPU' },
            runningMode: 'VIDEO',
            numFaces: 1,
          }),
        );
        if (cancelled) {
          face.close();
          return;
        }
        timingRef.current.model = performance.now() - timingRef.current.started;
        setStatus('ready');
        raf = requestAnimationFrame(tick);
      } catch (err: unknown) {
        if (cancelled) return;
        const name = (err as { name?: string })?.name ?? '';
        setError(
          name === 'NotAllowedError' || name === 'SecurityError'
            ? 'Camera access was blocked. Allow the camera for this site, then reload.'
            : (err as Error)?.message || 'The camera could not start.',
        );
        setStatus('error');
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      face?.close();
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [mode]);

  return (
    <div
      className="min-h-screen w-full flex items-center justify-center p-6"
      style={{ background: 'var(--color-bg)', color: 'var(--color-text)' }}
    >
      <div
        className="w-full max-w-sm rounded-2xl p-6"
        style={{
          background: 'var(--color-surface)',
          border: '1px solid var(--color-border)',
          boxShadow: '0 20px 60px rgba(0,0,0,0.35)',
        }}
      >
        <div className="mb-5">
          <img
            src="/orb-logo.svg"
            alt="myJarvis"
            className="w-14 h-14 mx-auto mb-3"
            draggable={false}
          />
          <div className="text-xs tracking-[0.25em] text-center" style={{ color: 'var(--color-accent)' }}>
            MYJARVIS
          </div>
          <h1 className="text-xl font-semibold mt-1">Sign in</h1>
          <p className="text-xs mt-1" style={{ color: 'var(--color-text-tertiary)' }}>
            Use your face or your user name and password.
          </p>
        </div>

        <div
          className="flex gap-1 p-1 rounded-lg mb-4"
          style={{ background: 'var(--color-bg-tertiary)' }}
        >
          <button
            onClick={() => setMode('face')}
            className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs cursor-pointer"
            style={{
              background: mode === 'face' ? 'var(--color-surface)' : 'transparent',
              color: mode === 'face' ? 'var(--color-text)' : 'var(--color-text-tertiary)',
            }}
          >
            <ScanFace size={14} /> Face
          </button>
          <button
            onClick={() => setMode('password')}
            className="flex-1 flex items-center justify-center gap-1.5 py-1.5 rounded-md text-xs cursor-pointer"
            style={{
              background: mode === 'password' ? 'var(--color-surface)' : 'transparent',
              color: mode === 'password' ? 'var(--color-text)' : 'var(--color-text-tertiary)',
            }}
          >
            <KeyRound size={14} /> Password
          </button>
        </div>

        {mode === 'face' ? (
          <div className="space-y-3">
            {!showPreview && (
              <div
                className="rounded-xl flex flex-col items-center gap-1 px-4 py-6 text-center"
                style={{ background: 'var(--color-bg-tertiary)', border: '1px solid var(--color-border)' }}
              >
                <ScanFace size={26} style={{ color: 'var(--color-accent)' }} />
                <p
                  className="text-xs mt-1"
                  style={{
                    color: status === 'error' ? 'var(--color-error)' : 'var(--color-text-secondary)',
                  }}
                >
                  {status === 'error'
                    ? error
                    : cameraOn
                      ? 'Camera is on. Look at the camera to sign in.'
                      : 'Starting the camera…'}
                </p>
                <button
                  onClick={() => setShowPreview(true)}
                  className="text-[11px] underline cursor-pointer mt-1"
                  style={{ color: 'var(--color-accent)' }}
                >
                  Show camera preview
                </button>
              </div>
            )}
            {/* The video stays mounted offscreen while the preview is hidden,
                so the camera and the face mesh keep running. */}
            <div
              className={showPreview ? 'relative rounded-xl overflow-hidden bg-black' : 'overflow-hidden opacity-0 pointer-events-none'}
              style={
                showPreview
                  ? { aspectRatio: '4 / 3' }
                  : { position: 'fixed', top: 0, left: 0, width: 1, height: 1 }
              }
              aria-hidden={!showPreview}
            >
              <video
                ref={videoRef}
                playsInline
                muted
                onPlaying={() => setCameraOn(true)}
                className="absolute inset-0 w-full h-full object-cover"
                style={{ transform: 'scaleX(-1)' }}
              />
              <canvas
                ref={canvasRef}
                className="absolute inset-0 w-full h-full"
                style={{ transform: 'scaleX(-1)' }}
              />
              {showPreview && status !== 'ready' && (
                <div
                  className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs"
                  style={{ color: status === 'error' ? 'var(--color-error)' : 'var(--color-text-secondary)' }}
                >
                  {status === 'error' ? error : cameraOn ? 'Camera is on.' : 'Starting camera…'}
                </div>
              )}
              {showPreview && (
                <button
                  onClick={() => setShowPreview(false)}
                  title="Hide camera preview"
                  className="absolute top-1.5 right-1.5 p-1.5 rounded-full cursor-pointer"
                  style={{ background: 'rgba(0,0,0,0.5)', color: '#fff' }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <button
              onClick={() => void loginWithFace()}
              disabled={busy || status !== 'ready'}
              className="w-full flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-medium cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-accent)', color: '#04070c' }}
            >
              <LogIn size={15} /> {busy ? 'Signing in…' : 'Sign in with my face'}
            </button>
            <p className="text-[11px] text-center" style={{ color: 'var(--color-text-tertiary)' }}>
              Look at the camera. A face that is linked to a user signs in on its own.
            </p>
          </div>
        ) : (
          <form className="space-y-3" onSubmit={loginWithPassword}>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="User name"
              autoComplete="username"
              className="w-full px-3 py-2 rounded-lg text-sm outline-none"
              style={{
                background: 'var(--color-bg-tertiary)',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text)',
              }}
            />
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              autoComplete="current-password"
              className="w-full px-3 py-2 rounded-lg text-sm outline-none"
              style={{
                background: 'var(--color-bg-tertiary)',
                border: '1px solid var(--color-border)',
                color: 'var(--color-text)',
              }}
            />
            <button
              type="submit"
              disabled={busy}
              className="w-full flex items-center justify-center gap-2 py-2 rounded-lg text-sm font-medium cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--color-accent)', color: '#04070c' }}
            >
              <LogIn size={15} /> {busy ? 'Signing in…' : 'Log in'}
            </button>
          </form>
        )}

        {message && (
          <div className="mt-3 text-xs" style={{ color: 'var(--color-text-secondary)' }}>
            {message}
          </div>
        )}
      </div>
    </div>
  );
}
