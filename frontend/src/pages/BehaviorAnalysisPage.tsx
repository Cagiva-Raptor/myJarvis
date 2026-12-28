import { useEffect, useRef, useState } from 'react';
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { apiFetch } from '../lib/api';

/** Experimental behavioral measurements. Never produces a lie/truth verdict. */

type Metrics = {
  headTiltDeg: number;
  irisDistanceNorm: number;
  mouthOpeningNorm: number;
  blinkRatePerMin: number;
  frameCount: number;
  landmarkCount: number;
};

const emptyMetrics = (): Metrics => ({
  headTiltDeg: 0,
  irisDistanceNorm: 0,
  mouthOpeningNorm: 0,
  blinkRatePerMin: 0,
  frameCount: 0,
  landmarkCount: 478,
});

function distance(a: { x: number; y: number; z?: number }, b: { x: number; y: number; z?: number }) {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function calcMetrics(points: Array<{ x: number; y: number; z?: number }>, previous: Metrics): Metrics {
  if (points.length < 478) return previous;
  const leftEye = points[33];
  const rightEye = points[263];
  const leftEyeInner = points[133];
  const rightEyeInner = points[362];
  const upperLip = points[13];
  const lowerLip = points[14];
  const dx = rightEye.x - leftEye.x;
  const dy = rightEye.y - leftEye.y;
  const eyeSpan = Math.max(distance(leftEye, rightEye), 1e-5);
  const mouthOpening = distance(upperLip, lowerLip) / eyeSpan;
  const irisDistance = (distance(leftEyeInner, rightEyeInner) / eyeSpan);
  const headTilt = Math.atan2(dy, dx) * 180 / Math.PI;
  return {
    headTiltDeg: Math.round(headTilt * 10) / 10,
    irisDistanceNorm: Math.round(irisDistance * 1000) / 1000,
    mouthOpeningNorm: Math.round(mouthOpening * 1000) / 1000,
    blinkRatePerMin: previous.blinkRatePerMin,
    frameCount: previous.frameCount + 1,
    landmarkCount: points.length,
  };
}

export function BehaviorAnalysisPage() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const landmarkerRef = useRef<FaceLandmarker | null>(null);
  const rafRef = useRef(0);
  const webcamStreamRef = useRef<MediaStream | null>(null);
  const lastFrameRef = useRef(-1);
  const lastTimestampRef = useRef(0);
  const [claim, setClaim] = useState('');
  const [status, setStatus] = useState<'idle' | 'loading' | 'scanning' | 'done' | 'error'>('idle');
  const [error, setError] = useState('');
  const [metrics, setMetrics] = useState<Metrics>(emptyMetrics);
  const [sourceName, setSourceName] = useState('');
  const [sourceType, setSourceType] = useState<'idle' | 'webcam' | 'file' | 'live'>('idle');
  const [liveUrl, setLiveUrl] = useState('');
  const [history, setHistory] = useState<Array<Record<string, unknown>>>([]);

  const loadHistory = async () => {
    try {
      const res = await apiFetch('/v1/behavior-analysis/scans');
      if (res.ok) setHistory((await res.json()).scans ?? []);
    } catch { /* history is optional */ }
  };

  useEffect(() => {
    void loadHistory();
    let alive = true;
    (async () => {
      setStatus('loading');
      try {
        const fileset = await FilesetResolver.forVisionTasks('/models/face');
        const face = await FaceLandmarker.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: '/models/face_landmarker.task',
            delegate: 'CPU',
          },
          runningMode: 'VIDEO',
          numFaces: 1,
          outputFacialTransformationMatrixes: true,
          outputFaceBlendshapes: true,
        });
        if (!alive) { face.close(); return; }
        landmarkerRef.current = face;
        setStatus('idle');
      } catch (e) {
        if (alive) { setError(String(e)); setStatus('error'); }
      }
    })();
    return () => {
      alive = false;
      cancelAnimationFrame(rafRef.current);
      webcamStreamRef.current?.getTracks().forEach((track) => track.stop());
      webcamStreamRef.current = null;
      landmarkerRef.current?.close();
      landmarkerRef.current = null;
    };
  }, []);

  const scan = () => {
    cancelAnimationFrame(rafRef.current);
    const video = videoRef.current;
    const face = landmarkerRef.current;
    if (!video || !face) return;
    setStatus('scanning');
    setMetrics(emptyMetrics());
    lastFrameRef.current = -1;
    lastTimestampRef.current = 0;
    const tick = () => {
      if (video.readyState >= 2 && video.currentTime !== lastFrameRef.current) {
        lastFrameRef.current = video.currentTime;
        const ts = sourceType === 'file'
          ? Math.max(performance.now(), (video.currentTime * 1000))
          : Math.max(performance.now(), lastTimestampRef.current + 1);
        lastTimestampRef.current = ts;
        const result = face.detectForVideo(video, ts);
        const points = result.faceLandmarks?.[0];
        if (points) {
          setMetrics((old) => calcMetrics(points as Array<{ x: number; y: number; z?: number }>, old));
        }
      }
      if (sourceType === 'file' && video.ended) {
        setStatus('done');
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    video.play().then(() => { rafRef.current = requestAnimationFrame(tick); }).catch((e) => setError(String(e)));
  };

  const stop = () => {
    cancelAnimationFrame(rafRef.current);
    videoRef.current?.pause();
    setStatus((s) => s === 'scanning' ? 'done' : s);
  };

  const save = async () => {
    const video = videoRef.current;
    try {
      const res = await apiFetch('/v1/behavior-analysis/scans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: sourceName ? 'file' : 'live',
          filename: sourceName,
          duration_seconds: video?.duration && Number.isFinite(video.duration) ? video.duration : 0,
          claim,
          status: 'inconclusive',
          frame_count: metrics.frameCount,
          landmark_count: metrics.landmarkCount,
          metrics,
        }),
      });
      if (!res.ok) throw new Error(`Save failed: ${res.status}`);
      await loadHistory();
    } catch (e) {
      setError(String(e));
    }
  };

  const stopWebcam = () => {
    webcamStreamRef.current?.getTracks().forEach((track) => track.stop());
    webcamStreamRef.current = null;
  };

  const useWebcam = async () => {
    stop();
    if (sourceType === 'webcam') {
      stopWebcam();
      const video = videoRef.current;
      if (video) {
        video.pause();
        video.srcObject = null;
      }
      setSourceType('idle');
      setSourceName('');
      setStatus('idle');
      setError('');
      return;
    }
    stopWebcam();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      webcamStreamRef.current = stream;
      const video = videoRef.current;
      if (!video) { stopWebcam(); return; }
      if (video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
      video.srcObject = stream;
      video.muted = true;
      video.loop = false;
      await video.play();
      setSourceType('webcam');
      setSourceName('Webcam');
      setMetrics(emptyMetrics());
      setStatus('idle');
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  };

  const useLiveUrl = () => {
    stop();
    stopWebcam();
    const url = liveUrl.trim();
    if (!url) { setError('Voer een live stream URL in'); return; }
    if (/^rtsp:/i.test(url)) {
      setError('RTSP wordt niet door de browser afgespeeld. Gebruik een HLS-, WebRTC- of HTTPS-stream-URL.');
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
    video.srcObject = null;
    video.src = url;
    video.muted = true;
    video.loop = true;
    video.load();
    setSourceType('live');
    setSourceName(url);
    setMetrics(emptyMetrics());
    setStatus('idle');
    setError('');
  };

  const fileChosen = (file: File) => {
    const video = videoRef.current;
    if (!video) return;
    if (video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
    video.src = URL.createObjectURL(file);
    video.load();
    setSourceName(file.name);
    setSourceType('file');
    stopWebcam();
    setMetrics(emptyMetrics());
    setStatus('idle');
  };

  return (
    <div className="h-full overflow-auto p-6">
      <div className="max-w-5xl mx-auto space-y-4">
        <header>
          <h1 className="text-lg font-semibold" style={{ color: 'var(--color-text)' }}>Behavior Analysis</h1>
          <p className="text-xs" style={{ color: 'var(--color-text-tertiary)' }}>
            Experimental behavioral measurements. This is not a lie detector and produces no truth verdict.
          </p>
        </header>

        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_260px] gap-4">
          <div className="rounded-lg overflow-hidden" style={{ background: '#05070c', border: '1px solid var(--color-border)' }}>
            <video ref={videoRef} controls muted={false} className="block w-full max-h-[480px] object-contain" />
          </div>
          <div className="space-y-3">
            <label className="block text-xs" style={{ color: 'var(--color-text-secondary)' }}>
              Claim or question
              <textarea
                value={claim}
                onChange={(e) => setClaim(e.target.value)}
                rows={4}
                className="mt-1 w-full px-3 py-2 rounded-lg text-sm outline-none resize-none"
                style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
              />
            </label>

            <input
              ref={fileRef}
              type="file"
              accept="video/*,audio/*"
              className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) fileChosen(f); e.target.value = ''; }}
            />
            <div className="grid grid-cols-2 gap-2">
              <button onClick={useWebcam} className="px-2 py-2 rounded-lg text-xs cursor-pointer" style={{ background: sourceType === 'webcam' ? 'var(--color-accent)' : 'var(--color-bg-tertiary)', color: sourceType === 'webcam' ? 'var(--color-on-accent)' : 'var(--color-text)' }}>{sourceType === 'webcam' ? 'Webcam off' : 'Webcam'}</button>
              <button onClick={() => fileRef.current?.click()} className="px-2 py-2 rounded-lg text-xs cursor-pointer" style={{ background: sourceType === 'file' ? 'var(--color-accent)' : 'var(--color-bg-tertiary)', color: sourceType === 'file' ? 'var(--color-on-accent)' : 'var(--color-text)' }}>Video/audio</button>
            </div>

            <label className="block text-xs" style={{ color: 'var(--color-text-secondary)' }}>
              Live stream URL
              <div className="flex gap-2 mt-1">
                <input
                  value={liveUrl}
                  onChange={(e) => setLiveUrl(e.target.value)}
                  placeholder="https://…/stream.m3u8"
                  className="flex-1 min-w-0 px-2 py-1.5 rounded-lg text-xs outline-none"
                  style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)', color: 'var(--color-text)' }}
                />
                <button onClick={useLiveUrl} className="px-2 py-1.5 rounded-lg text-xs cursor-pointer" style={{ background: sourceType === 'live' ? 'var(--color-accent)' : 'var(--color-bg-tertiary)', color: sourceType === 'live' ? 'var(--color-on-accent)' : 'var(--color-text)' }}>Open</button>
              </div>
            </label>

            {status === 'scanning' ? (
              <button onClick={stop} className="w-full px-3 py-2 rounded-lg text-xs cursor-pointer" style={{ background: 'var(--color-error, #ef4444)', color: 'white' }}>Stop scan</button>
            ) : (
              <button onClick={scan} disabled={status === 'loading' || status === 'error'} className="w-full px-3 py-2 rounded-lg text-xs cursor-pointer disabled:opacity-50" style={{ background: 'var(--color-accent)', color: 'var(--color-on-accent)' }}>Start scan</button>
            )}

            <button onClick={save} disabled={metrics.frameCount === 0} className="w-full px-3 py-2 rounded-lg text-xs cursor-pointer disabled:opacity-50" style={{ border: '1px solid var(--color-border)', color: 'var(--color-text)' }}>Save audit</button>

            {error && <div className="text-xs" style={{ color: 'var(--color-error)' }}>{error}</div>}
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
          {[
            ['Status', 'INCONCLUSIVE'],
            ['Head tilt', `${metrics.headTiltDeg.toFixed(1)}°`],
            ['Iris distance', metrics.irisDistanceNorm.toFixed(3)],
            ['Lip opening', metrics.mouthOpeningNorm.toFixed(3)],
            ['Frames', String(metrics.frameCount)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg px-3 py-2" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
              <div className="text-[9px] uppercase tracking-wider" style={{ color: 'var(--color-text-tertiary)' }}>{label}</div>
              <div className="font-mono text-sm mt-1" style={{ color: 'var(--color-text)' }}>{value}</div>
            </div>
          ))}
        </div>

        {history.length > 0 && (
          <details className="rounded-lg px-3 py-2" style={{ background: 'var(--color-bg-secondary)', border: '1px solid var(--color-border)' }}>
            <summary className="text-xs cursor-pointer" style={{ color: 'var(--color-text)' }}>Saved audits ({history.length})</summary>
            <div className="mt-2 space-y-1 text-[10px] font-mono" style={{ color: 'var(--color-text-tertiary)' }}>
              {history.slice(0, 10).map((h) => (
                <div key={String(h.id)}>#{String(h.id)} · {String(h.source)} · {String(h.filename || 'live')} · {String(h.status)}</div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
