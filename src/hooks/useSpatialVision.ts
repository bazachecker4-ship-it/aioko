import { useCallback, useEffect, useRef, useState } from "react";
import { getTabSessionId } from "../lib/sessionIdentity";
import {
  buildAliasLookupMap,
  loadLocalSpatialCache,
  resolveLabelWithAliases,
  saveLocalSpatialCache,
  type LabelAliasEntry,
} from "../lib/localDataCache";
import type { CapturedFrame } from "./useCameraStream";
import {
  FastObjectTracker,
  type DetectedFaceInput,
  type DetectedObjectInput,
} from "../lib/fastObjectTracker";
import type { DeviceCapabilityProfile } from "../types";

export interface PeopleRosterHint {
  name: string;
  role?: string;
  appearance?: string;
}

export interface SpatialTelemetryHint {
  pitchDeg?: number | null;
  rollDeg?: number | null;
  compassDeg?: number | null;
  compassCardinal?: string;
  magneticUt?: number | null;
  magneticDeltaUt?: number | null;
  emAnomalyPct?: number;
  emAmbientPct?: number;
}

interface UseSpatialVisionOptions {
  enabled: boolean;
  cameraActive: boolean;
  captureFrame: () => CapturedFrame | null;
  peopleRoster?: PeopleRosterHint[];
  labelAliases?: LabelAliasEntry[];
  deviceProfile?: DeviceCapabilityProfile;
  getTelemetry?: () => SpatialTelemetryHint | null;
  offloadDetect?: (
    base64Image: string
  ) => Promise<{ scene?: string; objects?: unknown[]; faces?: unknown[] } | null>;
}

interface VisionApiResponse {
  scene?: string;
  objects?: DetectedObjectInput[];
  faces?: DetectedFaceInput[];
  error?: string;
}

const SCENE_DIFF_THRESHOLD = 0.024;
const MOVED_RATIO_THRESHOLD = 0.048;
const HOT_RATIO_THRESHOLD = 0.018;
const STATIC_HEARTBEAT_MS = 15_000;

export function useSpatialVision({
  enabled,
  cameraActive,
  captureFrame,
  peopleRoster = [],
  labelAliases = [],
  deviceProfile,
  getTelemetry,
  offloadDetect,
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
  const prevRosterSignatureRef = useRef("");
  const forceScanTriggerRef = useRef<(() => void) | null>(null);

  const aliasMapRef = useRef<Map<string, LabelAliasEntry>>(new Map());
  useEffect(() => {
    aliasMapRef.current = buildAliasLookupMap(labelAliases);
    if (labelAliases.length > 0) {
      trackerRef.current?.applyLabelAliases(labelAliases);
    }
  }, [labelAliases]);

  useEffect(() => {
    peopleRosterRef.current = peopleRoster;
    const sig = peopleRoster
      .slice(0, 15)
      .map((p) => `${p.name}:${p.appearance ?? ""}`)
      .join("|");
    if (prevRosterSignatureRef.current && sig !== prevRosterSignatureRef.current) {
      // People roster changed (e.g. "remember this person") — refresh labels immediately
      forceScanTriggerRef.current?.();
    }
    prevRosterSignatureRef.current = sig;
  }, [peopleRoster]);

  const deviceProfileRef = useRef<DeviceCapabilityProfile | undefined>(deviceProfile);
  deviceProfileRef.current = deviceProfile;
  const getTelemetryRef = useRef(getTelemetry);
  getTelemetryRef.current = getTelemetry;
  const offloadDetectRef = useRef(offloadDetect);
  offloadDetectRef.current = offloadDetect;

  useEffect(() => {
    if (!deviceProfile) return;
    trackerRef.current?.setPerformanceBudget({
      maxWorkers: deviceProfile.maxWorkers,
      frameSkip: deviceProfile.workerFrameSkip,
    });
  }, [deviceProfile]);

  const forceRescan = useCallback(() => {
    forceScanTriggerRef.current?.();
  }, []);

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
    trackerRef.current.setLocalFallbackMode(false);

    // Hydrate from local offline spatial cache immediately before waiting on network
    const cached = loadLocalSpatialCache();
    if (cached) {
      if (cached.sceneDescription) {
        setSceneDescription(cached.sceneDescription);
      }
      if (cached.objects.length > 0 || cached.faces.length > 0) {
        const aliasMap = aliasMapRef.current;
        const aliasedObjs = cached.objects.map((o) => {
          const hit = aliasMap.get(o.label.trim().toLowerCase().replace(/ё/g, "е"));
          return {
            ...o,
            label: hit ? hit.customLabel : resolveLabelWithAliases(o.label, aliasMap),
            detail: hit?.notes ? hit.notes : o.detail,
            notes: hit?.notes ? hit.notes : o.notes,
          };
        });
        const aliasedFaces = cached.faces.map((f) => ({
          ...f,
          matchedName: f.matchedName
            ? resolveLabelWithAliases(f.matchedName, aliasMap)
            : f.matchedName,
        }));
        trackerRef.current.applyDetections(aliasedObjs, performance.now(), aliasedFaces);
        setTrackedCount(trackerRef.current.getTrackCount());
      }
    }

    let cancelled = false;
    let inFlight = false;
    let timerId: number | null = null;
    let consecutiveErrors = 0;
    let lastScanTs = 0;
    let hasScannedOnce = false;
    let staticStreak = 0;
    let rateLimitedUntil = 0;
    let forceNextScan = false;
    let lastCacheSaveMs = 0;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      const safeDelay = Math.max(160, Math.min(300_000, delayMs));
      if (timerId !== null) window.clearTimeout(timerId);
      timerId = window.setTimeout(() => {
        void runDetect();
      }, safeDelay);
    };

    forceScanTriggerRef.current = () => {
      forceNextScan = true;
      if (!inFlight && !cancelled) {
        scheduleNext(120);
      }
    };

    const runDetect = async () => {
      if (cancelled || inFlight) return;
      if (document.hidden) {
        scheduleNext(3000);
        return;
      }

      if (rateLimitedUntil > Date.now()) {
        const remainingMs = rateLimitedUntil - Date.now();
        trackerRef.current?.setLocalFallbackMode(false);
        scheduleNext(Math.min(180_000, remainingMs));
        return;
      }

      const tracker = trackerRef.current;
      const now = performance.now();

      // Respect browser Save-Data / slow links automatically to prevent network overload
      const navConn = (
        navigator as Navigator & {
          connection?: { saveData?: boolean; effectiveType?: string; rtt?: number };
        }
      ).connection;
      const constrainedNet = Boolean(
        navConn?.saveData ||
          navConn?.effectiveType === "2g" ||
          navConn?.effectiveType === "slow-2g" ||
          (typeof navConn?.rtt === "number" && navConn.rtt > 650)
      );
      const effectiveHeartbeatMs =
        (constrainedNet ? STATIC_HEARTBEAT_MS * 2 : STATIC_HEARTBEAT_MS) *
        Math.max(0.85, deviceProfileRef.current?.visionIntervalScale ?? 1);

      // Always sample fresh cheap fingerprint before deciding to hit AI
      const change = tracker
        ? tracker.getSceneChangeSinceLastScan()
        : { diff: 1, movedRatio: 1, hotRatio: 1 };

      const fastObjectMotion = change.hotRatio >= HOT_RATIO_THRESHOLD;
      const sceneChanged =
        forceNextScan ||
        !hasScannedOnce ||
        change.diff >= SCENE_DIFF_THRESHOLD ||
        change.movedRatio >= MOVED_RATIO_THRESHOLD ||
        fastObjectMotion;
      const heartbeatDue =
        hasScannedOnce && now - lastScanTs >= effectiveHeartbeatMs;

      // Smart idle gating: NEVER call the model when nothing changed in frame
      if (!sceneChanged && !heartbeatDue) {
        staticStreak += 1;
        setIsStaticPaused(true);
        const watchMs = Math.min(1800, 520 + staticStreak * 200);
        scheduleNext(watchMs);
        return;
      }

      forceNextScan = false;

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
      const timeoutId = window.setTimeout(() => controller.abort(), 10_000);

      try {
        let data: (VisionApiResponse & { code?: string; retryAfterMs?: number }) | null = null;
        let usedOffload = false;

        if (deviceProfileRef.current?.tier === "low" && offloadDetectRef.current) {
          const offloaded = await offloadDetectRef.current(frame.data).catch(() => null);
          if (offloaded && (Array.isArray(offloaded.objects) || Array.isArray(offloaded.faces))) {
            data = {
              scene: typeof offloaded.scene === "string" ? offloaded.scene : "",
              objects: Array.isArray(offloaded.objects)
                ? (offloaded.objects as DetectedObjectInput[])
                : [],
              faces: Array.isArray(offloaded.faces)
                ? (offloaded.faces as DetectedFaceInput[])
                : [],
            };
            usedOffload = true;
          }
        }

        if (!usedOffload) {
          const roster = peopleRosterRef.current;
          const telemetry = getTelemetryRef.current?.() ?? null;
          const payload: {
            image: string;
            people?: PeopleRosterHint[];
            telemetry?: SpatialTelemetryHint;
          } = { image: frame.data };
          if (roster.length > 0) {
            payload.people = roster.slice(0, 15);
          }
          if (telemetry) {
            payload.telemetry = telemetry;
          }
          const res = await fetch("/api/vision/detect", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Oko-Session": getTabSessionId(),
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });

          const parsed = (await res.json().catch(() => ({}))) as VisionApiResponse & {
            code?: string;
            retryAfterMs?: number;
          };

          if (res.status === 429 || parsed.code === "RATE_LIMIT") {
            tracker?.abortScan();
            tracker?.setLocalFallbackMode(false);
            const retryAfterMs =
              typeof parsed.retryAfterMs === "number" && Number.isFinite(parsed.retryAfterMs)
                ? Math.max(30_000, parsed.retryAfterMs)
                : 120_000;
            rateLimitedUntil = Date.now() + retryAfterMs;
            setIsRateLimited(true);
            setTrackedCount(tracker?.getTrackCount() ?? 0);
            setVisionError(
              parsed.error ||
                "Лимит распознавания ИИ временно исчерпан. Показ текущих меток продолжается."
            );
            if (!cancelled) {
              scheduleNext(Math.min(180_000, retryAfterMs));
            }
            return;
          }

          if (!res.ok) {
            if (res.status === 403 && parsed.error) {
              setVisionError(parsed.error);
            }
            throw new Error(parsed.error || `HTTP ${res.status}`);
          }
          data = parsed;
        }

        if (!data || cancelled) {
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

        const nextScene =
          typeof data.scene === "string" && data.scene.trim().length > 0
            ? data.scene.trim()
            : "";
        if (nextScene) {
          setSceneDescription(nextScene);
        }

        const aliasMap = aliasMapRef.current;
        const objects = (Array.isArray(data.objects) ? data.objects : []).map(
          (o) => {
            const normKey = o.label.trim().toLowerCase().replace(/ё/g, "е");
            const hit = aliasMap.get(normKey);
            return {
              ...o,
              label: hit ? hit.customLabel : resolveLabelWithAliases(o.label, aliasMap),
              detail: hit?.notes ? hit.notes : o.detail,
              notes: hit?.notes ? hit.notes : o.notes,
            };
          }
        );
        const faces = (Array.isArray(data.faces) ? data.faces : []).map((f) => ({
          ...f,
          matchedName: f.matchedName
            ? resolveLabelWithAliases(f.matchedName, aliasMap)
            : f.matchedName,
        }));

        tracker?.setLocalFallbackMode(false);
        tracker?.applyDetections(objects, performance.now(), faces);
        setTrackedCount(tracker?.getTrackCount() ?? objects.length);

        const wallNow = Date.now();
        if (wallNow - lastCacheSaveMs > 4500 && (objects.length > 0 || nextScene)) {
          lastCacheSaveMs = wallNow;
          saveLocalSpatialCache({
            sceneDescription: nextScene,
            objects,
            faces,
            updatedAtMs: wallNow,
          });
        }

        // Fast adaptive AI refresh cadence bridged seamlessly by Web Worker tracking & scaled by device profile
        const shakeLevel = tracker?.getMotionTelemetry().shakeLevel ?? 0;
        const dynamicScene = fastObjectMotion || shakeLevel > 0.16;
        const tierScale = deviceProfileRef.current?.visionIntervalScale ?? 1;
        const baseMin = constrainedNet ? 2800 : dynamicScene ? 950 : 1800;
        const minCooldown = Math.round(baseMin * tierScale);
        const nextDelay = Math.max(
          minCooldown,
          Math.min(Math.round(5600 * Math.max(1, tierScale)), elapsed * (dynamicScene ? 1.3 : 1.85))
        );
        scheduleNext(nextDelay);
      } catch {
        tracker?.abortScan();
        tracker?.setLocalFallbackMode(false);
        if (!cancelled) {
          consecutiveErrors += 1;
          setTrackedCount(tracker?.getTrackCount() ?? 0);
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
      forceScanTriggerRef.current = null;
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
    forceRescan,
  };
}
