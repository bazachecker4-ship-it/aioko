import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  EmFieldWorkerInput,
  EmFieldWorkerOutput,
  EmHotspot,
} from "../workers/emFieldFilter.worker";
import type {
  HiddenCameraTarget,
  HiddenCameraWorkerOutput,
} from "../workers/hiddenCamerasFilter.worker";
import type {
  HiddenObjectBox,
  HiddenObjectWorkerOutput,
} from "../workers/hiddenObjectsFilter.worker";
import type { CompassSensorSnapshot } from "./useCompassAndSensors";
import type { StreamFilterId, StreamFilterTelemetry } from "../types";

export interface StreamFilterRenderState {
  hiddenObjects: HiddenObjectBox[];
  hiddenCameras: HiddenCameraTarget[];
  emAnomalyPct: number;
  emAmbientPct: number;
  opticalInterferencePct: number;
  emSpikeDetected: boolean;
  emSpikeStrength: number;
  emHotspots: EmHotspot[];
  emPeak: { cx: number; cy: number } | null;
  emSourcesSummary: string;
  workerComputeMs: Record<StreamFilterId, number>;
  layerCanvases: Partial<Record<StreamFilterId, HTMLCanvasElement>>;
  revision: number;
}

interface UseStreamFilterWorkersOptions {
  activeFilters: StreamFilterId[];
  sensitivity: number;
  magneticGain?: number;
  stream: MediaStream | null;
  fallbackImgUrl?: string;
  compass: CompassSensorSnapshot;
  bluetoothDevicesCount?: number;
  networkRttMs?: number | null;
}

const PROC_W = 224;
const PROC_H = 126;

/**
 * Orchestrates separate, independent Web Workers for each active video filter
 * (hidden-objects, hidden-cameras, em-field) with strict per-worker backpressure
 * so video processing never blocks the UI, camera feed, or live audio assistant.
 */
export function useStreamFilterWorkers({
  activeFilters,
  sensitivity,
  magneticGain = 4,
  stream,
  fallbackImgUrl,
  compass,
  bluetoothDevicesCount = 0,
  networkRttMs = null,
}: UseStreamFilterWorkersOptions) {
  const hasObjects = activeFilters.includes("hidden-objects");
  const hasCameras = activeFilters.includes("hidden-cameras");
  const hasEm = activeFilters.includes("em-field");
  const hasEmVision = activeFilters.includes("em-vision");
  const needEmWorker = hasEm || hasEmVision;
  const anyActive = hasObjects || hasCameras || needEmWorker;

  const [renderState, setRenderState] = useState<StreamFilterRenderState>({
    hiddenObjects: [],
    hiddenCameras: [],
    emAnomalyPct: 0,
    emAmbientPct: 0,
    opticalInterferencePct: 0,
    emSpikeDetected: false,
    emSpikeStrength: 0,
    emHotspots: [],
    emPeak: null,
    emSourcesSummary: "",
    workerComputeMs: {
      "hidden-objects": 0,
      "hidden-cameras": 0,
      "em-field": 0,
      "em-vision": 0,
    },
    layerCanvases: {},
    revision: 0,
  });

  // Hidden offscreen video / img reader strictly scoped for worker sampling
  const probeVideoRef = useRef<HTMLVideoElement | null>(null);
  const probeImgRef = useRef<HTMLImageElement | null>(null);
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  const workersRef = useRef<Partial<Record<StreamFilterId, Worker>>>({});
  const busyRef = useRef<Record<StreamFilterId, boolean>>({
    "hidden-objects": false,
    "hidden-cameras": false,
    "em-field": false,
    "em-vision": false,
  });
  const layerCanvasesRef = useRef<Partial<Record<StreamFilterId, HTMLCanvasElement>>>({});

  const sensitivityRef = useRef(sensitivity);
  sensitivityRef.current = sensitivity;
  const magneticGainRef = useRef(magneticGain);
  magneticGainRef.current = magneticGain;
  const hasEmVisionRef = useRef(hasEmVision);
  hasEmVisionRef.current = hasEmVision;
  const compassRef = useRef(compass);
  compassRef.current = compass;
  const btCountRef = useRef(bluetoothDevicesCount);
  btCountRef.current = bluetoothDevicesCount;
  const rttRef = useRef(networkRttMs);
  rttRef.current = networkRttMs;
  const frameIdRef = useRef(0);

  const listenersRef = useRef<Set<() => void>>(new Set());
  const subscribeLayerDraw = useCallback((cb: () => void) => {
    listenersRef.current.add(cb);
    return () => {
      listenersRef.current.delete(cb);
    };
  }, []);

  const notifyDraw = useCallback(() => {
    for (const cb of listenersRef.current) {
      try {
        cb();
      } catch {
        // ignore listener errors
      }
    }
  }, []);

  const paintWorkerOverlay = useCallback(
    (id: StreamFilterId, w: number, h: number, buf: ArrayBuffer) => {
      let c = layerCanvasesRef.current[id];
      if (!c) {
        c = document.createElement("canvas");
        layerCanvasesRef.current[id] = c;
      }
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      const ctx = c.getContext("2d");
      if (ctx) {
        const imgData = new ImageData(new Uint8ClampedArray(buf), w, h);
        ctx.putImageData(imgData, 0, 0);
      }
      notifyDraw();
    },
    [notifyDraw]
  );

  // Attach MediaStream to private offscreen video reader
  useEffect(() => {
    if (!anyActive || !stream) {
      if (probeVideoRef.current) {
        probeVideoRef.current.srcObject = null;
        probeVideoRef.current = null;
      }
      return;
    }
    const vid = document.createElement("video");
    vid.muted = true;
    vid.playsInline = true;
    vid.autoplay = true;
    vid.srcObject = stream;
    void vid.play().catch(() => {});
    probeVideoRef.current = vid;
    return () => {
      vid.srcObject = null;
      if (probeVideoRef.current === vid) probeVideoRef.current = null;
    };
  }, [anyActive, stream]);

  // Attach fallback JPEG image reader when WebRTC live stream is not yet connected
  useEffect(() => {
    if (!anyActive || stream || !fallbackImgUrl) {
      probeImgRef.current = null;
      return;
    }
    const img = new Image();
    img.src = fallbackImgUrl;
    probeImgRef.current = img;
    return () => {
      if (probeImgRef.current === img) probeImgRef.current = null;
    };
  }, [anyActive, stream, fallbackImgUrl]);

  // Spawn / terminate Worker 1: Hidden Objects
  useEffect(() => {
    if (!hasObjects) {
      workersRef.current["hidden-objects"]?.terminate();
      delete workersRef.current["hidden-objects"];
      delete layerCanvasesRef.current["hidden-objects"];
      busyRef.current["hidden-objects"] = false;
      setRenderState((prev) => ({
        ...prev,
        hiddenObjects: [],
        workerComputeMs: { ...prev.workerComputeMs, "hidden-objects": 0 },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
      notifyDraw();
      return;
    }

    const w = new Worker(
      new URL("../workers/hiddenObjectsFilter.worker.ts", import.meta.url),
      { type: "module" }
    );
    workersRef.current["hidden-objects"] = w;
    w.onmessage = (ev: MessageEvent<HiddenObjectWorkerOutput>) => {
      busyRef.current["hidden-objects"] = false;
      const d = ev.data;
      paintWorkerOverlay("hidden-objects", d.width, d.height, d.overlayBuffer);
      setRenderState((prev) => ({
        ...prev,
        hiddenObjects: d.objects,
        workerComputeMs: {
          ...prev.workerComputeMs,
          "hidden-objects": d.computeMs,
        },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
    };
    w.onerror = () => {
      busyRef.current["hidden-objects"] = false;
    };

    return () => {
      w.terminate();
      if (workersRef.current["hidden-objects"] === w) {
        delete workersRef.current["hidden-objects"];
      }
      busyRef.current["hidden-objects"] = false;
    };
  }, [hasObjects, paintWorkerOverlay, notifyDraw]);

  // Spawn / terminate Worker 2: Hidden Cameras / Optical Glints
  useEffect(() => {
    if (!hasCameras) {
      workersRef.current["hidden-cameras"]?.terminate();
      delete workersRef.current["hidden-cameras"];
      delete layerCanvasesRef.current["hidden-cameras"];
      busyRef.current["hidden-cameras"] = false;
      setRenderState((prev) => ({
        ...prev,
        hiddenCameras: [],
        workerComputeMs: { ...prev.workerComputeMs, "hidden-cameras": 0 },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
      notifyDraw();
      return;
    }

    const w = new Worker(
      new URL("../workers/hiddenCamerasFilter.worker.ts", import.meta.url),
      { type: "module" }
    );
    workersRef.current["hidden-cameras"] = w;
    w.onmessage = (ev: MessageEvent<HiddenCameraWorkerOutput>) => {
      busyRef.current["hidden-cameras"] = false;
      const d = ev.data;
      paintWorkerOverlay("hidden-cameras", d.width, d.height, d.overlayBuffer);
      setRenderState((prev) => ({
        ...prev,
        hiddenCameras: d.targets,
        workerComputeMs: {
          ...prev.workerComputeMs,
          "hidden-cameras": d.computeMs,
        },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
    };
    w.onerror = () => {
      busyRef.current["hidden-cameras"] = false;
    };

    return () => {
      w.terminate();
      if (workersRef.current["hidden-cameras"] === w) {
        delete workersRef.current["hidden-cameras"];
      }
      busyRef.current["hidden-cameras"] = false;
    };
  }, [hasCameras, paintWorkerOverlay, notifyDraw]);

  // Spawn / terminate Worker 3: EM Field & EM Vision Anomaly Fusion
  useEffect(() => {
    if (!needEmWorker) {
      workersRef.current["em-field"]?.terminate();
      delete workersRef.current["em-field"];
      delete layerCanvasesRef.current["em-field"];
      delete layerCanvasesRef.current["em-vision"];
      busyRef.current["em-field"] = false;
      setRenderState((prev) => ({
        ...prev,
        emAnomalyPct: 0,
        emAmbientPct: 0,
        opticalInterferencePct: 0,
        emSpikeDetected: false,
        emSpikeStrength: 0,
        emHotspots: [],
        emPeak: null,
        emSourcesSummary: "",
        workerComputeMs: {
          ...prev.workerComputeMs,
          "em-field": 0,
          "em-vision": 0,
        },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
      notifyDraw();
      return;
    }

    const w = new Worker(
      new URL("../workers/emFieldFilter.worker.ts", import.meta.url),
      { type: "module" }
    );
    workersRef.current["em-field"] = w;
    w.onmessage = (ev: MessageEvent<EmFieldWorkerOutput>) => {
      busyRef.current["em-field"] = false;
      const d = ev.data;
      paintWorkerOverlay("em-field", d.width, d.height, d.overlayBuffer);
      if (d.visionContourBuffer) {
        paintWorkerOverlay("em-vision", d.width, d.height, d.visionContourBuffer);
      }
      setRenderState((prev) => ({
        ...prev,
        emAnomalyPct: d.emAnomalyPct,
        emAmbientPct: d.ambientEmPct,
        opticalInterferencePct: d.opticalInterferencePct,
        emSpikeDetected: d.spikeDetected,
        emSpikeStrength: d.spikeStrength,
        emHotspots: d.hotspots,
        emPeak: { cx: d.peakCx, cy: d.peakCy },
        emSourcesSummary: d.sourcesSummary,
        workerComputeMs: {
          ...prev.workerComputeMs,
          "em-field": d.computeMs,
          "em-vision": hasEmVisionRef.current ? d.computeMs : 0,
        },
        layerCanvases: { ...layerCanvasesRef.current },
        revision: prev.revision + 1,
      }));
    };
    w.onerror = () => {
      busyRef.current["em-field"] = false;
    };

    return () => {
      w.terminate();
      if (workersRef.current["em-field"] === w) {
        delete workersRef.current["em-field"];
      }
      busyRef.current["em-field"] = false;
    };
  }, [needEmWorker, paintWorkerOverlay, notifyDraw]);

  // Independent throttled frame dispatcher (~7.4 fps): sends transferable buffers only to idle workers
  useEffect(() => {
    if (!anyActive) return;

    const dispatchTick = () => {
      if (document.hidden) return;

      const objW = workersRef.current["hidden-objects"];
      const camW = workersRef.current["hidden-cameras"];
      const emW = workersRef.current["em-field"];

      const needObj = Boolean(objW && !busyRef.current["hidden-objects"]);
      const needCam = Boolean(camW && !busyRef.current["hidden-cameras"]);
      const needEm = Boolean(emW && !busyRef.current["em-field"]);
      if (!needObj && !needCam && !needEm) return;

      const vid = probeVideoRef.current;
      const img = probeImgRef.current;
      const source =
        vid && vid.readyState >= 2 && vid.videoWidth > 0
          ? vid
          : img && img.complete && img.naturalWidth > 0
            ? img
            : null;
      if (!source) return;

      if (!scratchCanvasRef.current) {
        scratchCanvasRef.current = document.createElement("canvas");
        scratchCanvasRef.current.width = PROC_W;
        scratchCanvasRef.current.height = PROC_H;
        scratchCtxRef.current = scratchCanvasRef.current.getContext("2d", {
          willReadFrequently: true,
        });
      }
      const ctx = scratchCtxRef.current;
      if (!ctx) return;

      ctx.drawImage(source, 0, 0, PROC_W, PROC_H);
      const imgData = ctx.getImageData(0, 0, PROC_W, PROC_H);
      const baseBytes = imgData.data;
      const fid = ++frameIdRef.current;
      const sens = sensitivityRef.current;

      if (needObj && objW) {
        const copy = new Uint8ClampedArray(baseBytes);
        busyRef.current["hidden-objects"] = true;
        objW.postMessage(
          {
            frameId: fid,
            width: PROC_W,
            height: PROC_H,
            sensitivity: sens,
            pixelsBuffer: copy.buffer,
          },
          [copy.buffer]
        );
      }

      if (needCam && camW) {
        const copy = new Uint8ClampedArray(baseBytes);
        busyRef.current["hidden-cameras"] = true;
        camW.postMessage(
          {
            frameId: fid,
            width: PROC_W,
            height: PROC_H,
            sensitivity: sens,
            pixelsBuffer: copy.buffer,
          },
          [copy.buffer]
        );
      }

      if (needEm && emW) {
        const copy = new Uint8ClampedArray(baseBytes);
        const c = compassRef.current;
        busyRef.current["em-field"] = true;
        const msg: EmFieldWorkerInput = {
          frameId: fid,
          width: PROC_W,
          height: PROC_H,
          sensitivity: sens,
          magneticGain: magneticGainRef.current,
          includeVisionContours: hasEmVisionRef.current,
          magneticUt: c.magneticUt,
          magneticDeltaUt: c.magneticDeltaUt,
          magneticMicroUt: c.magneticMicroUt,
          vectorTiltDeg: c.vectorTiltDeg,
          compassDeg: c.compassDeg,
          headingJitterDeg: c.headingJitterDeg,
          accelVibration: c.accelVibration,
          bluetoothDevicesCount: btCountRef.current,
          networkRttMs: rttRef.current,
          pixelsBuffer: copy.buffer,
        };
        emW.postMessage(msg, [copy.buffer]);
      }
    };

    const timer = window.setInterval(dispatchTick, 135);
    return () => window.clearInterval(timer);
  }, [anyActive]);

  const telemetry: StreamFilterTelemetry = useMemo(
    () => ({
      activeFilters,
      hiddenObjectsCount: renderState.hiddenObjects.length,
      hiddenCamerasCount: renderState.hiddenCameras.length,
      emAnomalyPct: renderState.emAnomalyPct,
      emSourcesSummary: renderState.emSourcesSummary,
      compassDeg: compass.compassDeg,
      compassCardinal: compass.compassCardinal,
      magneticUt: compass.magneticUt,
      magneticDeltaUt: compass.magneticDeltaUt,
      hasMagnetometer: compass.hasMagnetometer,
      hasCompass: compass.hasCompass,
      needsOrientationPermission: compass.needsOrientationPermission,
      workerComputeMs: renderState.workerComputeMs,
    }),
    [activeFilters, renderState, compass]
  );

  const contextSummary = useMemo(() => {
    if (activeFilters.length === 0) return "";
    const notes: string[] = [];
    if (hasObjects) {
      notes.push(`контуры/скрытые объекты: ${renderState.hiddenObjects.length}`);
    }
    if (hasCameras) {
      const desc =
        renderState.hiddenCameras.length > 0
          ? renderState.hiddenCameras
              .slice(0, 3)
              .map((t) => `${t.kind}(${t.confidence}%)`)
              .join(", ")
          : "не обнаружены";
      notes.push(`оптика/ИК-блики: ${desc}`);
    }
    if (hasEm || hasEmVision) {
      notes.push(
        `${hasEmVision ? "ЭМ-зрение" : "ЭМ-фон"}: ${renderState.emAnomalyPct}%${
          renderState.emSpikeDetected ? ` [ВСПЛЕСК ${renderState.emSpikeStrength}%]` : ""
        } (${renderState.emSourcesSummary || "норма"})`
      );
    }
    if (compass.compassDeg !== null) {
      notes.push(`компас: ${compass.compassDeg}° ${compass.compassCardinal}`);
    }
    return `Видеофильтры-воркеры: ${notes.join(" · ")}.`;
  }, [
    activeFilters.length,
    hasObjects,
    hasCameras,
    hasEm,
    hasEmVision,
    renderState.hiddenObjects.length,
    renderState.hiddenCameras,
    renderState.emAnomalyPct,
    renderState.emSpikeDetected,
    renderState.emSpikeStrength,
    renderState.emSourcesSummary,
    compass.compassDeg,
    compass.compassCardinal,
  ]);

  return {
    anyActive,
    renderState,
    telemetry,
    contextSummary,
    layerCanvasesRef,
    subscribeLayerDraw,
  };
}
