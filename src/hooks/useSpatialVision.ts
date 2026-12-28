import { useEffect, useRef, useState } from "react";
import type { CapturedFrame } from "./useCameraStream";
import {
  FastObjectTracker,
  type DetectedFaceInput,
  type DetectedObjectInput,
} from "../lib/fastObjectTracker";

export interface PeopleRosterHint {
  name: string;
  role?: string;
  appearance?: string;
}

interface UseSpatialVisionOptions {
  enabled: boolean;
  cameraActive: boolean;
  captureFrame: () => CapturedFrame | null;
  peopleRoster?: PeopleRosterHint[];
}

interface VisionApiResponse {
  scene?: string;
  objects?: DetectedObjectInput[];
  faces?: DetectedFaceInput[];
  error?: string;
}

const SCENE_DIFF_THRESHOLD = 0.055;
const MOVED_RATIO_THRESHOLD = 0.11;
const HOT_RATIO_THRESHOLD = 0.045;
const STATIC_HEARTBEAT_MS = 90_000;

export function useSpatialVision({
  enabled,
  cameraActive,
  captureFrame,
  peopleRoster = [],
}: UseSpatialVisionOptions) {
  const [sceneDescription, setSceneDescription] = useState("");
  const [trackedCount, setTrackedCount] = useState(0);
  const [detectMs, setDetectMs] = useState<number | null>(null);
  const [isStaticPaused, setIsStaticPaused] = useState(false);
  const [isRateLimited, setIsRateLimited] = useState(false);
  const [visionError, setVisionError] = useState<string | null>(null);

  const trackerRef = useRef<FastObjectTracker | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = new FastObjectTracker();
  }

  useEffect(() => {
    if (!trackerRef.current) {
      trackerRef.current = new FastObjectTracker();
    }
    return () => {
      trackerRef.current?.dispose();
      trackerRef.current = null;
    };
  }, []);

  const captureFrameRef = useRef(captureFrame);
  useEffect(() => {
    captureFrameRef.current = captureFrame;
  }, [captureFrame]);

  const peopleRosterRef = useRef<PeopleRosterHint[]>(peopleRoster);
  useEffect(() => {
    peopleRosterRef.current = peopleRoster;
  }, [peopleRoster]);

  useEffect(() => {
    if (!enabled || !cameraActive) {
      trackerRef.current?.clear();
      setSceneDescription("");
      setTrackedCount(0);
      setDetectMs(null);
      setIsStaticPaused(false);
      setIsRateLimited(false);
      setVisionError(null);
      return;
    }
    if (!trackerRef.current) {
      trackerRef.current = new FastObjectTracker();
    }

    let cancelled = false;
    let inFlight = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;
    let lastScanTs = 0;
    let hasScannedOnce = false;
    let staticStreak = 0;
    let rateLimitedUntil = 0;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      const safeDelay = Math.max(250, Math.min(300_000, delayMs));
      timerId = window.setTimeout(() => {
        void runDetect();
      }, safeDelay);
    };

    const runDetect = async () => {
      if (cancelled || inFlight) return;
      if (document.hidden) {
        scheduleNext(3000);
        return;
      }

      if (rateLimitedUntil > Date.now()) {
        const remainingMs = rateLimitedUntil - Date.now();
        // If quota is exhausted for more than 10 minutes, stop polling to avoid wasting requests;
        // local 60 FPS Web Worker tracking remains active for tracked objects and pins.
        if (remainingMs > 600_000) {
          return;
        }
        scheduleNext(remainingMs);
        return;
      }

      const tracker = trackerRef.current;
      const now = performance.now();

      // Always sample fresh cheap fingerprint before deciding to hit AI
      const change = tracker
        ? tracker.getSceneChangeSinceLastScan()
        : { diff: 1, movedRatio: 1, hotRatio: 1 };

      const fastObjectMotion = change.hotRatio >= HOT_RATIO_THRESHOLD;
      const sceneChanged =
        !hasScannedOnce ||
        change.diff >= SCENE_DIFF_THRESHOLD ||
        change.movedRatio >= MOVED_RATIO_THRESHOLD ||
        fastObjectMotion;
      const heartbeatDue =
        hasScannedOnce && now - lastScanTs >= STATIC_HEARTBEAT_MS;

      // Smart idle gating: NEVER call the model when nothing changed in frame
      if (!sceneChanged && !heartbeatDue) {
        staticStreak += 1;
        setIsStaticPaused(true);
        const watchMs = Math.min(2500, 800 + staticStreak * 250);
        scheduleNext(watchMs);
        return;
      }

      // Start tracking cumulative camera shake/pan right when capturing the frame
      tracker?.beginScan();
      const frame = captureFrameRef.current();
      if (!frame) {
        tracker?.abortScan();
        scheduleNext(900);
        return;
      }

      staticStreak = 0;
      setIsStaticPaused(false);
      inFlight = true;
      const t0 = performance.now();
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 8000);

      try {
        const roster = peopleRosterRef.current;
        const payload =
          roster.length > 0
            ? { image: frame.data, people: roster.slice(0, 15) }
            : { image: frame.data };
        const res = await fetch("/api/vision/detect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        const data = (await res.json().catch(() => ({}))) as VisionApiResponse & {
          code?: string;
          retryAfterMs?: number;
        };

        if (res.status === 429 || data.code === "RATE_LIMIT") {
          tracker?.abortScan();
          const retryAfterMs =
            typeof data.retryAfterMs === "number" && Number.isFinite(data.retryAfterMs)
              ? Math.max(30_000, data.retryAfterMs)
              : 120_000;
          rateLimitedUntil = Date.now() + retryAfterMs;
          setIsRateLimited(true);
          setVisionError(
            data.error ||
              "Дневной лимит распознавания ИИ исчерпан. Локальный трекер продолжает работу."
          );
          if (!cancelled && retryAfterMs <= 600_000) {
            scheduleNext(retryAfterMs);
          }
          return;
        }

        if (!res.ok) {
          if (res.status === 403 && data.error) {
            setVisionError(data.error);
          }
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (cancelled) {
          tracker?.abortScan();
          return;
        }

        const elapsed = Math.round(performance.now() - t0);
        setDetectMs(elapsed);
        consecutiveErrors = 0;
        hasScannedOnce = true;
        lastScanTs = performance.now();
        setIsRateLimited(false);
        setVisionError(null);
        tracker?.markFrameScanned();

        if (typeof data.scene === "string" && data.scene.trim().length > 0) {
          setSceneDescription(data.scene.trim());
        }

        const objects = Array.isArray(data.objects) ? data.objects : [];
        const faces = Array.isArray(data.faces) ? data.faces : [];
        tracker?.applyDetections(objects, performance.now(), faces);
        setTrackedCount(tracker?.getTrackCount() ?? objects.length);

        // Conservative AI refresh cadence: local 60 FPS Web Workers bridge motion smoothly between scans
        const shakeLevel = tracker?.getMotionTelemetry().shakeLevel ?? 0;
        const dynamicScene = fastObjectMotion || shakeLevel > 0.2;
        const minCooldown = dynamicScene ? 2800 : 4500;
        const nextDelay = Math.max(
          minCooldown,
          Math.min(7000, elapsed * (dynamicScene ? 2.2 : 3.2))
        );
        scheduleNext(nextDelay);
      } catch {
        tracker?.abortScan();
        if (!cancelled) {
          consecutiveErrors += 1;
          const backoff = Math.min(30_000, 4000 * consecutiveErrors);
          scheduleNext(backoff);
        }
      } finally {
        window.clearTimeout(timeoutId);
        inFlight = false;
      }
    };

    scheduleNext(400);

    return () => {
      cancelled = true;
      trackerRef.current?.abortScan();
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [enabled, cameraActive]);

  return {
    trackerRef,
    sceneDescription,
    trackedCount,
    detectMs,
    isStaticPaused,
    isRateLimited,
    visionError,
  };
}
