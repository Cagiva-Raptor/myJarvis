// Webcam head tracking for the fishtank VR view.
//
// MediaPipe Face Landmarker runs locally in the browser and gives the iris
// centers of both eyes. From those points we derive the head position relative
// to the screen in centimeters:
//   x, y: where the head is compared with the calibrated center position.
//   z:    distance to the screen, from the pixel distance between the eyes.
// The result is smoothed, so the 3D view does not shake.

import { FaceLandmarker } from '@mediapipe/tasks-vision';
// The MediaPipe wasm runtime ships with the package; `?url` keeps it offline.
import wasmLoaderUrl from '@mediapipe/tasks-vision/vision_wasm_internal.js?url';
import wasmBinaryUrl from '@mediapipe/tasks-vision/vision_wasm_internal.wasm?url';

const FACE_MODEL_URL = `${import.meta.env.BASE_URL}models/face_landmarker.task`;

// Requirements for the calibration: a few stable frames after the face is
// found, so one bad frame cannot set the reference distance.
const CALIBRATION_FRAMES = 6;
const REFERENCE_DISTANCE_CM = 55;
const MIN_DISTANCE_CM = 25;
const MAX_DISTANCE_CM = 120;
// Typical horizontal field of view of a laptop webcam.
const CAMERA_HFOV_DEGREES = 60;
const MIN_FRAME_GAP_MS = 33;
const FACE_LOST_MS = 400;
// Time constant of the position smoothing.
const SMOOTHING_MS = 90;

export interface HeadPose {
  x: number;
  y: number;
  z: number;
}

export type HeadTrackerStatus = 'starting' | 'tracking' | 'searching' | 'error';

export interface HeadTracker {
  calibrate(): void;
  stop(): void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function pointAt(
  landmarks: { x: number; y: number }[],
  index: number,
): { x: number; y: number } | null {
  const point = landmarks[index];
  return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
}

export function startHeadTracker(options: {
  onPose: (pose: HeadPose | null) => void;
  onStatus: (status: HeadTrackerStatus, error?: string) => void;
}): HeadTracker {
  const { onPose, onStatus } = options;
  let stopped = false;
  let stream: MediaStream | null = null;
  let landmarker: FaceLandmarker | null = null;
  let raf = 0;
  let lastRun = 0;
  let busy = false;
  let video: HTMLVideoElement | null = null;

  // Calibration: the reference eye distance in pixels and the center position
  // of the head at that moment.
  let calibrated = false;
  const samples: { px: number; midX: number; midY: number }[] = [];
  let basePx = 0;
  let baseMidX = 0.5;
  let baseMidY = 0.5;

  const tanHalfH = Math.tan((CAMERA_HFOV_DEGREES * Math.PI) / 360);
  let smoothed: HeadPose | null = null;
  let lastPoseAt = 0;
  let lastSeenAt = 0;
  let reportedTracking = false;

  const resetCalibration = () => {
    calibrated = false;
    samples.length = 0;
    smoothed = null;
  };

  const measure = (landmarks: { x: number; y: number }[], vw: number, vh: number) => {
    // Iris centers (468 left, 473 right) exist in the 478-point face model.
    const leftIris = pointAt(landmarks, 468);
    const rightIris = pointAt(landmarks, 473);
    let left: { x: number; y: number } | null = leftIris;
    let right: { x: number; y: number } | null = rightIris;
    if (!left || !right) {
      const l1 = pointAt(landmarks, 33);
      const l2 = pointAt(landmarks, 133);
      const r1 = pointAt(landmarks, 362);
      const r2 = pointAt(landmarks, 263);
      if (!l1 || !l2 || !r1 || !r2) return null;
      left = { x: (l1.x + l2.x) / 2, y: (l1.y + l2.y) / 2 };
      right = { x: (r1.x + r2.x) / 2, y: (r1.y + r2.y) / 2 };
    }
    const dxPx = (right.x - left.x) * vw;
    const dyPx = (right.y - left.y) * vh;
    const px = Math.hypot(dxPx, dyPx);
    if (!Number.isFinite(px) || px < 4) return null;
    return {
      px,
      midX: (left.x + right.x) / 2,
      midY: (left.y + right.y) / 2,
    };
  };

  const tick = () => {
    if (stopped) return;
    raf = requestAnimationFrame(tick);
    const now = performance.now();
    if (!video || !landmarker || video.readyState < 2) return;
    if (busy || now - lastRun < MIN_FRAME_GAP_MS) return;
    busy = true;
    lastRun = now;
    try {
      const result = landmarker.detectForVideo(video, now);
      const landmarks = result.faceLandmarks?.[0] ?? null;
      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;
      const measured = landmarks ? measure(landmarks, vw, vh) : null;

      if (!measured) {
        if (now - lastSeenAt > FACE_LOST_MS) {
          if (reportedTracking) {
            reportedTracking = false;
            onStatus('searching');
          }
          onPose(null);
        }
        return;
      }
      lastSeenAt = now;
      if (!reportedTracking) {
        reportedTracking = true;
        onStatus('tracking');
      }

      if (!calibrated) {
        samples.push(measured);
        if (samples.length >= CALIBRATION_FRAMES) {
          basePx = samples.reduce((sum, s) => sum + s.px, 0) / samples.length;
          baseMidX = samples.reduce((sum, s) => sum + s.midX, 0) / samples.length;
          baseMidY = samples.reduce((sum, s) => sum + s.midY, 0) / samples.length;
          calibrated = true;
          samples.length = 0;
          smoothed = null;
        }
        return;
      }

      const z = clamp(
        REFERENCE_DISTANCE_CM * (basePx / measured.px),
        MIN_DISTANCE_CM,
        MAX_DISTANCE_CM,
      );
      // The camera image is mirrored: when the head moves to the right on
      // screen, its image position moves to the left.
      const x = (baseMidX - measured.midX) * 2 * tanHalfH * z;
      const tanHalfV = tanHalfH * (vh / vw);
      const y = (baseMidY - measured.midY) * 2 * tanHalfV * z;

      const dt = lastPoseAt > 0 ? Math.min(200, now - lastPoseAt) : 1000;
      lastPoseAt = now;
      const alpha = lastPoseAt > 0 ? 1 - Math.exp(-dt / SMOOTHING_MS) : 1;
      if (!smoothed) {
        smoothed = { x, y, z };
      } else {
        smoothed = {
          x: smoothed.x + (x - smoothed.x) * alpha,
          y: smoothed.y + (y - smoothed.y) * alpha,
          z: smoothed.z + (z - smoothed.z) * alpha,
        };
      }
      onPose({ ...smoothed });
    } catch {
      // One bad frame must not stop the loop.
    } finally {
      busy = false;
    }
  };

  (async () => {
    try {
      onStatus('starting');
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('This app cannot reach a camera here.');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false,
      });
      if (stopped) return;
      video = document.createElement('video');
      video.playsInline = true;
      video.muted = true;
      video.srcObject = stream;
      await video.play().catch(() => {});

      const fileset = { wasmLoaderPath: wasmLoaderUrl, wasmBinaryPath: wasmBinaryUrl };
      const gpu = 'GPU' as const;
      const cpu = 'CPU' as const;
      const base = (delegate: 'GPU' | 'CPU') => ({
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate },
      });
      landmarker = await FaceLandmarker.createFromOptions(fileset, {
        ...base(gpu),
        runningMode: 'VIDEO' as const,
        numFaces: 1,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: false,
      }).catch(() =>
        FaceLandmarker.createFromOptions(fileset, {
          ...base(cpu),
          runningMode: 'VIDEO' as const,
          numFaces: 1,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
          outputFaceBlendshapes: false,
          outputFacialTransformationMatrixes: false,
        }),
      );
      if (stopped) {
        landmarker.close();
        return;
      }
      onStatus('searching');
      raf = requestAnimationFrame(tick);
    } catch (err: unknown) {
      if (stopped) return;
      const name = (err as { name?: string })?.name ?? '';
      let message = (err as Error)?.message || 'Head tracking could not start.';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        message = 'Camera access was blocked. Allow the camera for this site, then reload.';
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        message = 'No camera found.';
      }
      onStatus('error', message);
    }
  })();

  return {
    calibrate() {
      resetCalibration();
    },
    stop() {
      stopped = true;
      cancelAnimationFrame(raf);
      try {
        landmarker?.close();
      } catch {
        /* ignore */
      }
      stream?.getTracks().forEach((track) => track.stop());
      if (video) {
        video.srcObject = null;
        video = null;
      }
    },
  };
}
