import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Camera,
  Compass,
  Download,
  Eye,
  EyeOff,
  Loader2,
  RotateCcw,
  Sparkles,
  Volume2,
  VolumeX,
  Waves,
  X,
} from "lucide-react";
import type { CompassSensorSnapshot } from "../hooks/useCompassAndSensors";
import type { StreamFilterRenderState } from "../hooks/useStreamFilterWorkers";
import type { FastObjectTracker } from "../lib/fastObjectTracker";
import { triggerHaptic } from "../lib/haptics";
import { getTabSessionId } from "../lib/sessionIdentity";
import { pluginAssetManager } from "../lib/pluginAssetManager";
import type {
  ConnectedBluetoothDevice,
  MeshNodeTelemetry,
  StreamFilterId,
} from "../types";

export interface EmSpikeEvent {
  id: number;
  ts: number;
  strength: number;
  excessPct: number;
  phantom: boolean;
  source: string;
  deltaUt: number | null;
  anomalyPct: number;
  snapshotDataUrl?: string;
}

interface EmVisionOverlayProps {
  active: boolean;
  hideVideo: boolean;
  anomalySearchMode: boolean;
  magneticGain: number;
  hasVideoStream: boolean;
  trackerRef: MutableRefObject<FastObjectTracker | null>;
  renderState: StreamFilterRenderState;
  layerCanvasesRef: MutableRefObject<Partial<Record<StreamFilterId, HTMLCanvasElement>>>;
  compass: CompassSensorSnapshot;
  bluetoothDevices: ConnectedBluetoothDevice[];
  externalNodes: MeshNodeTelemetry[];
  viewerBearingDeg: number;
  facingMode?: "environment" | "user";
  zoom?: number;
  offsetX?: number;
  compact?: boolean;
  hapticsEnabled?: boolean;
  onCaptureFrame?: () => string | null;
  onToggleHideVideo?: () => void;
  onToggleAnomalySearch?: () => void;
  onChangeGain?: (gain: number) => void;
  onRecalibrate?: () => void;
  onRequestOrientationPermission?: () => void;
}

const ELECTRONIC_REGEX =
  /телефон|смартфон|ноутбук|компьютер|монитор|экран|телевизор|тв|планшет|роутер|модем|камера|заряд|кабел|провод|розетк|лампа|светиль|микроволн|прибор|час|наушник|колонк|принтер|пульт|клавиатур|мышь|блок|датчик|phone|laptop|monitor|screen|tv|router|camera|lamp|charger|cable|device|speaker|watch/i;

const HISTORY_LEN = 76;
const PHANTOM_EXCESS_MIN_PCT = 10;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function normalizeAngleDelta(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d < -180) d += 360;
  return d;
}

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function describeSector(cx: number, cy: number): string {
  const h = cx < 0.36 ? "слева" : cx > 0.64 ? "справа" : "по центру";
  const v = cy < 0.32 ? "вверху" : cy > 0.7 ? "внизу" : "";
  return v ? `${h}-${v}` : h;
}

function mirrorSectorX(cx: number, facingMode: "environment" | "user"): number {
  return facingMode === "user" ? 1 - cx : cx;
}

/**
 * Checks whether a hotspot coordinate (0..1 normalized in raw camera space)
 * overlaps any currently tracked physical object, person, device, or face.
 */
function findExplainingObject(
  cx: number,
  cy: number,
  tracker: FastObjectTracker | null
): string | null {
  if (!tracker) return null;
  const margin = 0.065;
  for (let s = 0; s < 15; s++) {
    const tr = tracker.getSlotSnapshot(s);
    if (!tr || tr.confidence < 0.18) continue;
    const hw = Math.max(0.05, tr.w * 0.5) + margin;
    const hh = Math.max(0.05, tr.h * 0.5) + margin;
    if (Math.abs(cx - tr.cx) <= hw && Math.abs(cy - tr.cy) <= hh) {
      return tr.label || "предмет";
    }
  }
  const faces = tracker.getFacePool();
  for (let j = 0; j < faces.length; j++) {
    const f = faces[j];
    if (!f || f.confidence < 0.25) continue;
    const hw = Math.max(0.045, f.w * 0.55) + margin;
    const hh = Math.max(0.05, f.h * 0.6) + margin;
    if (Math.abs(cx - f.cx) <= hw && Math.abs(cy - f.cy) <= hh) {
      return f.matchedName || f.label || "человек";
    }
  }
  return null;
}

/** Plays a crisp, unobtrusive dual-tone Web Audio sonar alert on real EM spikes. */
function playEmSpikeTone(
  ctxRef: MutableRefObject<AudioContext | null>,
  strengthPct: number,
  isPhantom: boolean
): void {
  if (typeof window === "undefined") return;
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!ctxRef.current) {
      ctxRef.current = new AudioCtx();
    }
    const ctx = ctxRef.current;
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const baseFreq = isPhantom
      ? 620 + clamp(strengthPct, 0, 100) * 3.2
      : 460 + clamp(strengthPct, 0, 100) * 2.4;
    const peakGain = clamp(0.04 + (strengthPct / 100) * 0.06, 0.04, 0.1);

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    osc1.type = "sine";
    osc2.type = "triangle";
    osc1.frequency.setValueAtTime(baseFreq, now);
    osc1.frequency.exponentialRampToValueAtTime(baseFreq * 1.18, now + 0.14);
    osc2.frequency.setValueAtTime(baseFreq * 1.5, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peakGain, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + (isPhantom ? 0.34 : 0.22));

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.36);
    osc2.stop(now + 0.36);
  } catch {
    // ignore audio errors under strict autoplay policies
  }
}

/**
 * Full-viewport electromagnetic worldview renderer driven exclusively by real data:
 * - Real Sobel/EMI silhouettes & rolling-shutter banding from the camera stream (even with raw video hidden)
 * - Real 3-axis hardware Magnetometer vector lines & sub-microtesla micro-variations
 * - Real multi-device EM network topology (all connected BLE + mesh nodes with their sensorField data)
 * - Strict phantom anomaly rule: no physical object at location AND EM >= ambient + 10%
 * - Smooth breathing pulse visualization + Web Audio spike ping + Gemini AI analysis
 */
export function EmVisionOverlay({
  active,
  hideVideo,
  anomalySearchMode,
  magneticGain,
  hasVideoStream,
  trackerRef,
  renderState,
  layerCanvasesRef,
  compass,
  bluetoothDevices,
  externalNodes,
  viewerBearingDeg,
  facingMode = "environment",
  zoom = 1,
  offsetX = 0,
  compact = false,
  hapticsEnabled = true,
  onCaptureFrame,
  onToggleHideVideo,
  onToggleAnomalySearch,
  onChangeGain,
  onRecalibrate,
  onRequestOrientationPermission,
}: EmVisionOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sparkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const [spikesOpen, setSpikesOpen] = useState(false);
  const [spikeLog, setSpikeLog] = useState<EmSpikeEvent[]>([]);
  const [logFilter, setLogFilter] = useState<"all" | "phantom" | "strong">("all");
  const [previewEvent, setPreviewEvent] = useState<EmSpikeEvent | null>(null);
  const [liveSpikeCount, setLiveSpikeCount] = useState(0);
  const [phantomCount, setPhantomCount] = useState(0);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [aiAnalysis, setAiAnalysis] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  const buildSnapshotCanvas = useCallback(
    (
      meta: {
        ts: number;
        source: string;
        strength: number;
        excessPct: number;
        phantom: boolean;
        deltaUt: number | null;
        anomalyPct: number;
      },
      bgImage?: HTMLImageElement | null
    ): string | undefined => {
      try {
        const out = document.createElement("canvas");
        const w = 640;
        const h = 360;
        out.width = w;
        out.height = h;
        const ctx = out.getContext("2d");
        if (!ctx) return undefined;

        ctx.fillStyle = "#04070d";
        ctx.fillRect(0, 0, w, h);

        if (bgImage) {
          ctx.drawImage(bgImage, 0, 0, w, h);
          ctx.fillStyle = "rgba(4, 7, 13, 0.25)";
          ctx.fillRect(0, 0, w, h);
        }

        const emCanvas = canvasRef.current;
        if (emCanvas && emCanvas.width > 0 && emCanvas.height > 0) {
          ctx.drawImage(emCanvas, 0, 0, w, h);
        }

        ctx.strokeStyle = meta.phantom
          ? "rgba(251, 113, 133, 0.78)"
          : "rgba(34, 211, 238, 0.62)";
        ctx.lineWidth = 2;
        ctx.strokeRect(1, 1, w - 2, h - 2);

        ctx.fillStyle = "rgba(4, 7, 13, 0.82)";
        ctx.fillRect(0, 0, w, 30);
        ctx.font = "bold 12px monospace";
        ctx.fillStyle = meta.phantom ? "#fda4af" : "#67e8f9";
        const tag = meta.phantom ? "ФАНТОМНАЯ АНОМАЛИЯ" : "ЭМ-СНИМОК";
        ctx.fillText(`${tag} · ${formatTimeShort(meta.ts)}`, 10, 19);

        ctx.fillStyle = "rgba(4, 7, 13, 0.88)";
        ctx.fillRect(0, h - 46, w, 46);
        ctx.font = "12px monospace";
        ctx.fillStyle = "#f8fafc";
        const utStr =
          meta.deltaUt !== null ? `Δ${meta.deltaUt.toFixed(2)} мкТл` : "Δ—";
        const metricsLine = `Аномалия: ${meta.anomalyPct}%  |  Сила: ${meta.strength}%  |  +${meta.excessPct}%  |  ${utStr}`;
        ctx.fillText(metricsLine, 10, h - 25);
        ctx.font = "11px monospace";
        ctx.fillStyle = "#cbd5e1";
        ctx.fillText(meta.source.slice(0, 86), 10, h - 9);

        return out.toDataURL("image/png");
      } catch {
        return undefined;
      }
    },
    []
  );

  const captureAnnotatedSnapshot = useCallback(
    (
      meta: {
        ts: number;
        source: string;
        strength: number;
        excessPct: number;
        phantom: boolean;
        deltaUt: number | null;
        anomalyPct: number;
      },
      eventId?: number
    ): string | undefined => {
      const immediate = buildSnapshotCanvas(meta, null);
      const frameDataUrl = !hideVideo && onCaptureFrame ? onCaptureFrame() : null;
      if (frameDataUrl && typeof eventId === "number") {
        const img = new Image();
        img.onload = () => {
          const composited = buildSnapshotCanvas(meta, img);
          if (!composited) return;
          setSpikeLog((prev) =>
            prev.map((item) =>
              item.id === eventId ? { ...item, snapshotDataUrl: composited } : item
            )
          );
          setPreviewEvent((prev) =>
            prev && prev.id === eventId
              ? { ...prev, snapshotDataUrl: composited }
              : prev
          );
        };
        img.src = frameDataUrl;
      }
      return immediate;
    },
    [buildSnapshotCanvas, hideVideo, onCaptureFrame]
  );

  const downloadDataFile = useCallback(
    (filename: string, content: string, mime: string) => {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1200);
    },
    []
  );

  const exportLogJson = useCallback(() => {
    const payload = {
      exportedAt: new Date().toISOString(),
      count: spikeLog.length,
      events: spikeLog.map((s) => ({
        id: s.id,
        timestamp: new Date(s.ts).toISOString(),
        phantom: s.phantom,
        strengthPct: s.strength,
        excessPct: s.excessPct,
        anomalyPct: s.anomalyPct,
        deltaUt: s.deltaUt,
        source: s.source,
        hasSnapshot: Boolean(s.snapshotDataUrl),
      })),
    };
    downloadDataFile(
      `oko-em-log-${Date.now()}.json`,
      JSON.stringify(payload, null, 2),
      "application/json"
    );
  }, [downloadDataFile, spikeLog]);

  const exportLogCsv = useCallback(() => {
    const header = "id,timestamp,phantom,strengthPct,excessPct,anomalyPct,deltaUt,source";
    const rows = spikeLog.map((s) => {
      const safeSource = `"${s.source.replace(/"/g, '""')}"`;
      return [
        s.id,
        new Date(s.ts).toISOString(),
        s.phantom,
        s.strength,
        s.excessPct,
        s.anomalyPct,
        s.deltaUt !== null ? s.deltaUt.toFixed(3) : "",
        safeSource,
      ].join(",");
    });
    downloadDataFile(
      `oko-em-log-${Date.now()}.csv`,
      [header, ...rows].join("\n"),
      "text/csv;charset=utf-8"
    );
  }, [downloadDataFile, spikeLog]);

  const handleManualSnapshot = useCallback(() => {
    const now = Date.now();
    const emPct = renderState.emAnomalyPct;
    const ambient = renderState.emAmbientPct;
    const excess = Math.max(0, emPct - ambient);
    const meta = {
      ts: now,
      strength: clamp(emPct, 1, 100),
      excessPct: excess,
      phantom: excess >= PHANTOM_EXCESS_MIN_PCT,
      source: `ручной снимок (фон ${ambient}%)`,
      deltaUt: compass.magneticDeltaUt,
      anomalyPct: emPct,
    };
    const nextId = spikeIdRef.current++;
    const snapshotDataUrl = captureAnnotatedSnapshot(meta, nextId);
    const ev: EmSpikeEvent = {
      id: nextId,
      ...meta,
      snapshotDataUrl,
    };
    setSpikeLog((prev) => [ev, ...prev].slice(0, 24));
    setLiveSpikeCount((c) => c + 1);
    setSpikesOpen(true);
    setPreviewEvent(ev);
  }, [
    captureAnnotatedSnapshot,
    compass.magneticDeltaUt,
    renderState.emAmbientPct,
    renderState.emAnomalyPct,
  ]);

  const historyRef = useRef<Float32Array>(new Float32Array(HISTORY_LEN));
  const spikeHistoryRef = useRef<Uint8Array>(new Uint8Array(HISTORY_LEN));
  const historyIdxRef = useRef<number>(0);
  const lastSpikeAtRef = useRef<number>(0);
  const spikeIdRef = useRef<number>(1);
  const lastMagValRef = useRef<number | null>(null);
  const soundEnabledRef = useRef<boolean>(soundEnabled);
  soundEnabledRef.current = soundEnabled;

  // Smooth canvas pulse intensity when a sharp spike occurs
  const spikeFlashRef = useRef<number>(0);
  // Expanding viewport-wide shockwave rings spawned on real anomaly / spike detections
  const shockwavesRef = useRef<
    Array<{
      cx: number;
      cy: number;
      bornMs: number;
      durationMs: number;
      strength: number;
      isPhantom: boolean;
      seed: number;
    }>
  >([]);

  const dataRef = useRef({
    hideVideo,
    anomalySearchMode,
    magneticGain,
    hasVideoStream,
    renderState,
    compass,
    bluetoothDevices,
    externalNodes,
    viewerBearingDeg,
    facingMode,
    zoom,
    offsetX,
    compact,
  });
  dataRef.current = {
    hideVideo,
    anomalySearchMode,
    magneticGain,
    hasVideoStream,
    renderState,
    compass,
    bluetoothDevices,
    externalNodes,
    viewerBearingDeg,
    facingMode,
    zoom,
    offsetX,
    compact,
  };

  useEffect(() => {
    return () => {
      try {
        void audioCtxRef.current?.close();
      } catch {
        // ignore
      }
      audioCtxRef.current = null;
    };
  }, []);

  // Detect real EM anomalies & spikes strictly enforcing:
  // Phantom anomaly = NO physical object at spot AND EM exceeds surrounding ambient by >= 10%
  useEffect(() => {
    if (!active) {
      shockwavesRef.current = [];
      return;
    }
    const tracker = trackerRef.current;
    const magDelta = compass.magneticDeltaUt ?? 0;
    const magMicro = compass.magneticMicroUt ?? 0;
    const magBase = compass.magneticBaselineUt ?? compass.magneticUt ?? 48;
    const emPct = renderState.emAnomalyPct;
    const ambientPct = renderState.emAmbientPct;
    const workerSpike = renderState.emSpikeDetected;

    let instantJump = 0;
    if (compass.magneticUt !== null) {
      if (lastMagValRef.current !== null) {
        instantJump = Math.abs(compass.magneticUt - lastMagValRef.current);
      }
      lastMagValRef.current = compass.magneticUt;
    }

    // Check camera hotspots against real tracked objects
    const phantomHotspots = renderState.emHotspots.filter(
      (h) =>
        h.excessPct >= PHANTOM_EXCESS_MIN_PCT &&
        !findExplainingObject(h.cx, h.cy, tracker)
    );
    setPhantomCount(phantomHotspots.length);

    // Check hardware magnetometer relative excess over baseline (>= +10%)
    const magExcessPct = magBase > 1 ? (magDelta / magBase) * 100 : 0;
    const hasUnexplainedMagAnomaly =
      magExcessPct >= PHANTOM_EXCESS_MIN_PCT &&
      (!tracker || !findExplainingObject(0.5, 0.5, tracker));

    const gainMul = 0.55 + magneticGain * 0.18;
    const magScore = Math.min(
      100,
      (magDelta * 4.2 + magMicro * 36 + instantJump * 28) * gainMul
    );
    const combinedSignal = Math.min(100, Math.max(emPct, magScore));

    // Push into ring buffer for live oscillogram
    const idx = historyIdxRef.current % HISTORY_LEN;
    historyRef.current[idx] = combinedSignal;

    const topPhantom = phantomHotspots[0] ?? null;
    const sharpMagSpike =
      instantJump * gainMul > Math.max(0.32, 1.2 - magneticGain * 0.08) ||
      magMicro * gainMul > Math.max(0.25, 1.08 - magneticGain * 0.075);

    const isPhantomTrigger =
      anomalySearchMode && (Boolean(topPhantom) || hasUnexplainedMagAnomaly);
    const isSharpSpike =
      anomalySearchMode &&
      (workerSpike || sharpMagSpike || (topPhantom && topPhantom.kind === "spike"));

    spikeHistoryRef.current[idx] = isSharpSpike ? 2 : isPhantomTrigger ? 1 : 0;
    historyIdxRef.current += 1;

    if (isSharpSpike || isPhantomTrigger) {
      spikeFlashRef.current = Math.max(
        spikeFlashRef.current,
        isSharpSpike ? 1.0 : 0.6
      );

      const now = Date.now();
      const cooldownMs = isSharpSpike ? 1400 : 2600;
      if (now - lastSpikeAtRef.current >= cooldownMs) {
        lastSpikeAtRef.current = now;
        const ringCx = topPhantom ? topPhantom.cx : 0.5;
        const ringCy = topPhantom ? topPhantom.cy : 0.5;
        const waveList = shockwavesRef.current;
        waveList.push({
          cx: ringCx,
          cy: ringCy,
          bornMs: performance.now(),
          durationMs: isSharpSpike ? 1850 : 2300,
          strength: clamp(combinedSignal / 100, 0.35, 1),
          isPhantom: Boolean(isPhantomTrigger),
          seed: Math.random() * Math.PI * 2,
        });
        if (waveList.length > 8) waveList.splice(0, waveList.length - 8);
        const sourceParts: string[] = [];
        let maxExcess = topPhantom ? topPhantom.excessPct : Math.round(magExcessPct);

        if (topPhantom) {
          const sec = describeSector(mirrorSectorX(topPhantom.cx, facingMode), topPhantom.cy);
          sourceParts.push(`нет объекта, ${sec} (+${topPhantom.excessPct}% над фоном)`);
        }
        if (hasUnexplainedMagAnomaly) {
          maxExcess = Math.max(maxExcess, Math.round(magExcessPct));
          sourceParts.push(
            `магнитометр +${Math.round(magExcessPct)}% (${magDelta.toFixed(2)} мкТл)`
          );
        } else if (sharpMagSpike) {
          sourceParts.push(`резкий скачок ${instantJump.toFixed(2)} мкТл`);
        }
        if (compass.headingJitterDeg >= 2.2) {
          sourceParts.push(`девиация ${compass.headingJitterDeg.toFixed(1)}°`);
        }
        const source =
          sourceParts.join(" · ") ||
          (ambientPct > 0
            ? `всплеск над фоном ${ambientPct}%`
            : "резкий ЭМ-всплеск");
        const strength = clamp(
          Math.max(
            renderState.emSpikeStrength,
            topPhantom?.intensity ?? 0,
            Math.round(combinedSignal)
          ),
          1,
          100
        );
        const meta = {
          ts: now,
          strength,
          excessPct: Math.max(0, maxExcess),
          phantom: Boolean(isPhantomTrigger),
          source,
          deltaUt: compass.magneticDeltaUt,
          anomalyPct: emPct,
        };
        const nextId = spikeIdRef.current++;
        const snapshotDataUrl =
          isPhantomTrigger && !compact
            ? captureAnnotatedSnapshot(meta, nextId)
            : undefined;
        const ev: EmSpikeEvent = {
          id: nextId,
          ...meta,
          snapshotDataUrl,
        };
        setLiveSpikeCount((c) => c + 1);
        setSpikeLog((prev) => [ev, ...prev].slice(0, 24));

        if (!compact) {
          if (hapticsEnabled) {
            triggerHaptic(isSharpSpike ? "tap" : "tap", true);
          }
          if (soundEnabledRef.current && (isSharpSpike || maxExcess >= 15)) {
            playEmSpikeTone(audioCtxRef, strength, Boolean(isPhantomTrigger));
          }
        }
      }
    }
  }, [
    active,
    anomalySearchMode,
    compact,
    compass.headingJitterDeg,
    compass.magneticBaselineUt,
    compass.magneticDeltaUt,
    compass.magneticMicroUt,
    compass.magneticUt,
    facingMode,
    hapticsEnabled,
    magneticGain,
    renderState.emAmbientPct,
    renderState.emAnomalyPct,
    renderState.emHotspots,
    renderState.emSpikeDetected,
    renderState.emSpikeStrength,
    renderState.revision,
    trackerRef,
  ]);

  // Run real Gemini AI analysis over all connected devices, sensors, objects & phantom anomalies
  const handleRunAiAnalysis = useCallback(async () => {
    if (aiLoading) return;
    setAiLoading(true);
    setAiError(null);

    try {
      const tracker = trackerRef.current;
      const lines: string[] = [
        `Локальный ЭМ-фон: ${renderState.emAnomalyPct}% (окружающий фон: ${renderState.emAmbientPct}%).`,
        `Оптические EMI-наводки камеры: ${renderState.opticalInterferencePct}%.`,
      ];
      if (compass.magneticUt !== null) {
        const base = compass.magneticBaselineUt ?? compass.magneticUt;
        const pct = base > 1 ? (((compass.magneticDeltaUt ?? 0) / base) * 100).toFixed(1) : "0";
        lines.push(
          `Магнитометр: ${compass.magneticUt.toFixed(2)} мкТл (база ${base.toFixed(
            2
          )}, Δ ${compass.magneticDeltaUt?.toFixed(2) ?? 0} мкТл, отклонение ${pct}%, микро-Δ ${
            compass.magneticMicroUt?.toFixed(3) ?? 0
          } мкТл, наклон вектора ${compass.vectorTiltDeg?.toFixed(1) ?? 0}°).`
        );
      }
      if (compass.compassDeg !== null) {
        lines.push(
          `Компас: ${compass.compassDeg}° ${compass.compassCardinal} (дрожание ${compass.headingJitterDeg.toFixed(
            2
          )}°).`
        );
      }
      if (compass.pitchDeg !== null || compass.rollDeg !== null) {
        lines.push(
          `Ориентация камеры: наклон ${compass.pitchDeg?.toFixed(1) ?? "—"}°, крен ${
            compass.rollDeg?.toFixed(1) ?? "—"
          }°.`
        );
      }

      const spatialSummary = tracker?.getSpatialSceneSummary();
      if (spatialSummary) {
        lines.push(spatialSummary);
      } else {
        const trackedObjects: string[] = [];
        if (tracker) {
          for (let s = 0; s < 15; s++) {
            const tr = tracker.getSlotSnapshot(s);
            if (tr) {
              trackedObjects.push(
                `${tr.label} (${tr.kind}, ${tr.distance || ""}, ${describeSector(
                  tr.cx,
                  tr.cy
                )})`
              );
            }
          }
        }
        lines.push(
          `Обнаруженные физические предметы в кадре (${trackedObjects.length}): ${
            trackedObjects.slice(0, 8).join(", ") || "нет"
          }.`
        );
      }

      const activeBt = bluetoothDevices.filter((b) => b.status === "connected");
      if (activeBt.length > 0) {
        lines.push(
          `Bluetooth-устройства (${activeBt.length}): ${activeBt
            .slice(0, 6)
            .map(
              (b) =>
                `${b.name}${
                  b.telemetry.distanceM !== null ? ` ~${b.telemetry.distanceM.toFixed(1)}м` : ""
                }${b.telemetry.batteryPct !== null ? ` (${b.telemetry.batteryPct}%)` : ""}`
            )
            .join(", ")}.`
        );
      }

      if (externalNodes.length > 0) {
        lines.push(
          `Сетевые узлы и их датчики (${externalNodes.length}): ${externalNodes
            .slice(0, 6)
            .map((n) => {
              const sf = n.sensorField;
              const magInfo = sf?.magneticUt !== null && sf?.magneticUt !== undefined
                ? `${sf.magneticUt.toFixed(1)} мкТл (Δ${sf.magneticDeltaUt?.toFixed(1) ?? 0})`
                : "нет магнитометра";
              return `${n.name} (${Math.round(n.bearingDeg)}°): ${magInfo}, ЭМ ${
                sf?.emAnomalyPct ?? 0
              }%${n.bleSummary ? `, BLE: ${n.bleSummary}` : ""}`;
            })
            .join("; ")}.`
        );
      }

      const phantoms = renderState.emHotspots.filter(
        (h) =>
          h.excessPct >= PHANTOM_EXCESS_MIN_PCT &&
          !findExplainingObject(h.cx, h.cy, tracker)
      );
      if (phantoms.length > 0) {
        lines.push(
          `ФАНТОМНЫЕ АНОМАЛИИ без объекта (+10% и выше над фоном): ${phantoms
            .map(
              (p) =>
                `[${describeSector(mirrorSectorX(p.cx, facingMode), p.cy)}, x=${Math.round(
                  p.cx * 100
                )}%, y=${Math.round(p.cy * 100)}%] +${
                  p.excessPct
                }% (интенсивность ${p.intensity}%, тип ${p.kind})`
            )
            .join(", ")}.`
        );
      } else {
        lines.push("Фантомных аномалий без объекта (+10% над фоном) сейчас не зафиксировано.");
      }

      if (spikeLog.length > 0) {
        lines.push(
          `Последние всплески: ${spikeLog
            .slice(0, 3)
            .map((s) => `${formatTimeShort(s.ts)} ${s.source} (${s.strength}%)`)
            .join("; ")}.`
        );
      }

      const emCatalog = pluginAssetManager.getEmSignatures();
      if (emCatalog.length > 0) {
        lines.push(
          `Подключён локальный каталог ЭМ-сигнатур (${emCatalog.length} профилей гармоник 50/60 Гц, ШИМ и 2.4/5 ГГц).`
        );
      }

      const rawFrame = onCaptureFrame?.() ?? "";
      const frameBase64 = rawFrame
        .replace(/^data:image\/[a-zA-Z]+;base64,/, "")
        .trim();

      const res = await fetch("/api/em/analyze", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-oko-session": getTabSessionId(),
        },
        body: JSON.stringify({
          summary: lines.join("\n"),
          frameBase64: frameBase64 || undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        analysis?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || `Ошибка сервера (${res.status})`);
      }
      setAiAnalysis(data.analysis?.trim() || "Анализ завершён.");
    } catch (err) {
      setAiError(err instanceof Error ? err.message : "Ошибка ИИ-анализа.");
    } finally {
      setAiLoading(false);
    }
  }, [
    aiLoading,
    bluetoothDevices,
    compass,
    externalNodes,
    facingMode,
    onCaptureFrame,
    renderState.emAmbientPct,
    renderState.emAnomalyPct,
    renderState.emHotspots,
    renderState.emSpikeDetected,
    renderState.opticalInterferencePct,
    spikeLog,
    trackerRef,
  ]);

  // 60fps real-data EM field canvas loop
  useEffect(() => {
    if (!active) return;
    let rafId = 0;

    const draw = (nowMs: number) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        rafId = window.requestAnimationFrame(draw);
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (cw <= 0 || ch <= 0) {
        rafId = window.requestAnimationFrame(draw);
        return;
      }
      const targetW = Math.round(cw * dpr);
      const targetH = Math.round(ch * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const d = dataRef.current;
      const tracker = trackerRef.current;
      const mirror = d.facingMode === "user";
      const t = nowMs * 0.001;
      const gainNorm = 0.55 + d.magneticGain * 0.16;
      const emNorm = clamp(d.renderState.emAnomalyPct / 100, 0, 1);
      const magUt = d.compass.magneticUt;
      const magDelta = d.compass.magneticDeltaUt ?? 0;
      const magMicro = d.compass.magneticMicroUt ?? 0;
      const magVec = d.compass.magneticVector;

      // Decay flash smoothly
      spikeFlashRef.current *= 0.93;
      const flash = spikeFlashRef.current;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      const centerX = cw * 0.5 + d.offsetX;
      const centerY = ch * 0.5;

      // 0) Enhanced pure EM Vision obsidian backdrop with radial polar telemetry grid
      if (d.hideVideo || !d.hasVideoStream) {
        const bgGrad = ctx.createRadialGradient(
          centerX,
          centerY * 0.96,
          10,
          centerX,
          centerY,
          Math.max(cw, ch) * 0.78
        );
        if (flash > 0.25 || emNorm > 0.58) {
          bgGrad.addColorStop(
            0,
            `rgba(${Math.round(28 + flash * 42)}, 12, ${Math.round(26 + flash * 16)}, 0.99)`
          );
          bgGrad.addColorStop(0.52, "rgba(7, 10, 22, 0.995)");
          bgGrad.addColorStop(1, "rgba(2, 4, 9, 1)");
        } else {
          bgGrad.addColorStop(0, "rgba(6, 26, 40, 0.995)");
          bgGrad.addColorStop(0.56, "rgba(4, 11, 22, 0.995)");
          bgGrad.addColorStop(1, "rgba(2, 4, 8, 1)");
        }
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, cw, ch);

        // Crisp polar azimuth rings & radial compass ticks
        ctx.save();
        const maxR = Math.min(cw, ch) * 0.46;
        for (let rIdx = 1; rIdx <= 4; rIdx++) {
          const rad = (maxR * rIdx) / 4;
          ctx.strokeStyle =
            rIdx === 4 ? "rgba(56, 189, 248, 0.16)" : "rgba(34, 211, 238, 0.08)";
          ctx.lineWidth = rIdx === 4 ? 1.0 : 0.75;
          ctx.setLineDash(rIdx % 2 === 0 ? [] : [4, 6]);
          ctx.beginPath();
          ctx.arc(centerX, centerY, rad, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        // Horizontal EM horizon reference line
        ctx.strokeStyle = "rgba(56, 189, 248, 0.1)";
        ctx.lineWidth = 0.75;
        ctx.beginPath();
        ctx.moveTo(0, centerY);
        ctx.lineTo(cw, centerY);
        ctx.moveTo(centerX, 0);
        ctx.lineTo(centerX, ch);
        ctx.stroke();
        ctx.restore();
      }

      // 1) Real Camera Sobel/EMI silhouettes (shows physical room geometry & objects without raw video)
      const contourCanvas = layerCanvasesRef.current["em-vision"];
      if (contourCanvas && contourCanvas.width > 0 && contourCanvas.height > 0) {
        ctx.save();
        ctx.globalCompositeOperation = "screen";
        ctx.globalAlpha = d.hideVideo ? 0.96 : 0.56;
        ctx.translate(centerX, centerY);
        ctx.scale((mirror ? -1 : 1) * d.zoom, d.zoom);
        const cRatio = contourCanvas.width / contourCanvas.height;
        const vRatio = cw / ch;
        let dw = cw;
        let dh = ch;
        if (cRatio > vRatio) {
          dh = ch;
          dw = ch * cRatio;
        } else {
          dw = cw;
          dh = cw / cRatio;
        }
        ctx.drawImage(contourCanvas, -dw * 0.5, -dh * 0.5, dw, dh);
        ctx.restore();
      }

      // 2) Real 3-Axis Hardware Magnetometer Dipole Field Lines
      const fieldAngle = magVec
        ? Math.atan2(magVec.y, magVec.x)
        : d.compass.compassDeg !== null
          ? ((d.compass.compassDeg - 90) * Math.PI) / 180
          : -Math.PI * 0.5;
      const tiltNorm = d.compass.vectorTiltDeg
        ? clamp(d.compass.vectorTiltDeg / 45, 0, 1)
        : 0;
      const fieldStrength = clamp(
        (magUt !== null
          ? Math.max(0.18, magDelta * 0.08 + magMicro * 0.95 + tiltNorm * 0.5)
          : 0.16 + emNorm * 0.72) * gainNorm,
        0.14,
        1.45
      );

      ctx.save();
      ctx.translate(centerX, centerY);
      ctx.rotate(fieldAngle);
      const lineCount = d.compact ? 8 : 14;
      const baseSpan = Math.min(cw, ch) * 0.58;
      for (let i = 0; i < lineCount; i++) {
        const side = i % 2 === 0 ? 1 : -1;
        const rank = Math.floor(i / 2) + 1;
        const spreadY = side * rank * (d.compact ? 24 : 29) * (0.72 + fieldStrength * 0.28);
        const waveAmp =
          (3 + fieldStrength * 14 + magMicro * 18 + flash * 10) *
          Math.sin(t * (1.7 + emNorm * 2.6 + flash * 2.0) + rank * 0.85);
        const isHigh = fieldStrength > 0.88 || emNorm > 0.6 || flash > 0.4;
        ctx.strokeStyle = isHigh
          ? `rgba(251, 146, 60, ${(0.14 + Math.min(0.32, emNorm * 0.25 + flash * 0.2)).toFixed(3)})`
          : `rgba(56, 189, 248, ${(0.11 + Math.min(0.26, fieldStrength * 0.18)).toFixed(3)})`;
        ctx.lineWidth = isHigh ? 1.25 : 0.85;
        ctx.beginPath();
        ctx.moveTo(-baseSpan * 1.18, spreadY * 0.1);
        ctx.bezierCurveTo(
          -baseSpan * 0.45,
          spreadY + waveAmp,
          baseSpan * 0.45,
          spreadY - waveAmp * 0.7,
          baseSpan * 1.18,
          spreadY * 0.1
        );
        ctx.stroke();

        const flowT = (t * (0.28 + fieldStrength * 0.26) + rank * 0.17) % 1;
        const px = -baseSpan * 1.08 + flowT * baseSpan * 2.16;
        const bell = Math.sin(flowT * Math.PI);
        const py = spreadY * (0.1 + 0.9 * bell) + waveAmp * bell * 0.45;
        ctx.fillStyle = isHigh
          ? "rgba(253, 186, 116, 0.62)"
          : "rgba(103, 232, 249, 0.5)";
        ctx.beginPath();
        ctx.arc(px, py, isHigh ? 1.9 : 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // 3) Real Tracked Objects & Electronic Devices from FastObjectTracker (known physical sources)
      if (tracker) {
        for (let s = 0; s < 15; s++) {
          const tr = tracker.getSlotSnapshot(s);
          if (!tr) continue;
          const rawX = mirror ? 1 - tr.cx : tr.cx;
          const sx = centerX + (rawX * cw - cw * 0.5) * d.zoom;
          const sy = centerY + (tr.cy * ch - ch * 0.5) * d.zoom;
          if (sx < -40 || sx > cw + 40 || sy < -40 || sy > ch + 40) continue;

          const isElectronic =
            ELECTRONIC_REGEX.test(tr.label || "") ||
            ELECTRONIC_REGEX.test(tr.customNotes || tr.detail || "");
          const isPerson = tr.kind === "person";
          const radius = clamp(Math.max(tr.w * cw, tr.h * ch) * 0.42, 18, 88);

          const rings = isElectronic ? 3 : isPerson ? 2 : 1;
          for (let r = 0; r < rings; r++) {
            const pulse = (t * (isElectronic ? 1.0 : 0.46) + r / rings + s * 0.21) % 1;
            const rad = radius * (0.45 + pulse * (isElectronic ? 1.1 : 0.72));
            const alpha = (1 - pulse) * (isElectronic ? 0.56 : isPerson ? 0.34 : 0.22);
            ctx.strokeStyle = isElectronic
              ? `rgba(251, 191, 36, ${alpha.toFixed(3)})`
              : isPerson
                ? `rgba(52, 211, 153, ${alpha.toFixed(3)})`
                : `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
            ctx.lineWidth = isElectronic ? 1.4 : 0.95;
            ctx.beginPath();
            ctx.arc(sx, sy, rad, 0, Math.PI * 2);
            ctx.stroke();
          }

          const aura = ctx.createRadialGradient(sx, sy, 2, sx, sy, radius * 0.85);
          if (isElectronic) {
            aura.addColorStop(0, "rgba(251, 191, 36, 0.28)");
            aura.addColorStop(1, "rgba(251, 191, 36, 0)");
          } else if (isPerson) {
            aura.addColorStop(0, "rgba(52, 211, 153, 0.2)");
            aura.addColorStop(1, "rgba(52, 211, 153, 0)");
          } else {
            aura.addColorStop(0, "rgba(56, 189, 248, 0.14)");
            aura.addColorStop(1, "rgba(56, 189, 248, 0)");
          }
          ctx.fillStyle = aura;
          ctx.beginPath();
          ctx.arc(sx, sy, radius * 0.85, 0, Math.PI * 2);
          ctx.fill();

          if (!d.compact && d.hideVideo) {
            ctx.font = "600 10px ui-monospace, SFMono-Regular, monospace";
            ctx.fillStyle = isElectronic
              ? "rgba(254, 240, 138, 0.92)"
              : isPerson
                ? "rgba(167, 243, 208, 0.9)"
                : "rgba(186, 230, 253, 0.78)";
            ctx.textAlign = "center";
            ctx.fillText(
              isElectronic ? `⚡ ${tr.label}` : tr.label,
              sx,
              sy - radius * 0.35 - 5
            );
          }
        }
      }

      // 4) Connected Bluetooth BLE Devices + Curved EM Topology Links to Center Device
      const activeBt = d.bluetoothDevices.filter((b) => b.status === "connected");
      if (activeBt.length > 0 && !d.compact) {
        activeBt.slice(0, 6).forEach((dev, i) => {
          const angle =
            -Math.PI * 0.72 +
            (i / Math.max(1, activeBt.length - 1 || 1)) * Math.PI * 0.44;
          const distFactor =
            dev.telemetry.distanceM !== null
              ? clamp(dev.telemetry.distanceM / 12, 0.28, 0.92)
              : 0.56;
          const bx = centerX + Math.cos(angle) * Math.min(cw, ch) * 0.38 * distFactor;
          const by = centerY + Math.sin(angle) * Math.min(cw, ch) * 0.28 * distFactor + 18;

          // Curved induction link line connecting BLE device to local sensor
          ctx.strokeStyle = "rgba(56, 189, 248, 0.22)";
          ctx.lineWidth = 0.85;
          ctx.setLineDash([3, 5]);
          ctx.beginPath();
          ctx.moveTo(centerX, centerY);
          ctx.quadraticCurveTo(
            (centerX + bx) * 0.5,
            Math.min(centerY, by) - 24,
            bx,
            by
          );
          ctx.stroke();
          ctx.setLineDash([]);

          const p = (t * 0.9 + i * 0.31) % 1;
          ctx.strokeStyle = `rgba(125, 211, 252, ${((1 - p) * 0.55).toFixed(3)})`;
          ctx.lineWidth = 1.1;
          ctx.beginPath();
          ctx.arc(bx, by, 10 + p * 34, 0, Math.PI * 2);
          ctx.stroke();

          ctx.fillStyle = "#38bdf8";
          ctx.beginPath();
          ctx.arc(bx, by, 3.2, 0, Math.PI * 2);
          ctx.fill();

          ctx.font = "600 9px ui-monospace, SFMono-Regular, monospace";
          ctx.fillStyle = "rgba(186, 230, 253, 0.92)";
          ctx.textAlign = "center";
          const distLabel =
            dev.telemetry.distanceM !== null
              ? ` ${dev.telemetry.distanceM.toFixed(1)}м`
              : "";
          ctx.fillText(`RF ${dev.name}${distLabel}`, bx, by + 16);
        });
      }

      // 5) Remote Mesh Devices & their Real Sensor Field Readings projected by Compass Bearing
      if (d.externalNodes.length > 0 && !d.compact) {
        d.externalNodes.slice(0, 8).forEach((node) => {
          const relDeg = normalizeAngleDelta(node.bearingDeg - d.viewerBearingDeg);
          const nx = clamp(0.5 + relDeg / 140, 0.08, 0.92);
          const mx = nx * cw;
          const my = ch * 0.24;
          const sf = node.sensorField;
          const nodeMag = sf?.magneticUt ?? null;
          const nodeDelta = sf?.magneticDeltaUt ?? 0;
          const nodeEmPct = sf?.emAnomalyPct ?? 0;
          const hasNodeMag = typeof nodeMag === "number" && Number.isFinite(nodeMag);
          const nodeHigh =
            (nodeMag !== null && nodeMag > 1 && nodeDelta / nodeMag >= 0.1) ||
            nodeEmPct >= 35;
          const breath = 0.5 + 0.5 * Math.sin(t * (nodeHigh ? 4.2 : 1.8) + node.bearingDeg * 0.1);
          const p = (t * (nodeHigh ? 1.15 : 0.72) + (node.bearingDeg % 30) * 0.03) % 1;

          // Curved EM network field link from peer to local device
          ctx.strokeStyle = nodeHigh
            ? `rgba(251, 113, 133, ${(0.22 + breath * 0.24).toFixed(3)})`
            : "rgba(167, 139, 250, 0.2)";
          ctx.lineWidth = nodeHigh ? 1.15 : 0.85;
          ctx.beginPath();
          ctx.moveTo(centerX, centerY);
          ctx.quadraticCurveTo(
            (centerX + mx) * 0.5,
            my + (centerY - my) * 0.15,
            mx,
            my
          );
          ctx.stroke();

          ctx.strokeStyle = nodeHigh
            ? `rgba(251, 113, 133, ${((1 - p) * 0.75).toFixed(3)})`
            : `rgba(167, 139, 250, ${((1 - p) * 0.5).toFixed(3)})`;
          ctx.lineWidth = nodeHigh ? 1.5 : 1.1;
          ctx.beginPath();
          ctx.arc(mx, my, 9 + p * (nodeHigh ? 36 : 26), 0, Math.PI * 2);
          ctx.stroke();

          ctx.fillStyle = nodeHigh ? "#fb7185" : "#a78bfa";
          ctx.beginPath();
          ctx.arc(mx, my, nodeHigh ? 3.5 + breath * 1.2 : 3.0, 0, Math.PI * 2);
          ctx.fill();

          ctx.font = "600 9px ui-monospace, SFMono-Regular, monospace";
          ctx.fillStyle = nodeHigh ? "#fecdd3" : "#ddd6fe";
          ctx.textAlign = "center";
          ctx.fillText(
            hasNodeMag
              ? `${node.name} · ${nodeMag.toFixed(1)} мкТл${
                  nodeHigh ? ` (+${Math.round((nodeDelta / Math.max(1, nodeMag)) * 100)}%)` : ""
                }`
              : `${node.name} · ${Math.round(node.bearingDeg)}°`,
            mx,
            my - 11
          );
        });
      }

      // 6) Phantom EM Anomaly Detection (+10% over ambient with NO physical object)
      // Rendered with smooth harmonic breathing glow, sonar pulse rings & rotating diamond lock
      if (d.anomalySearchMode && d.renderState.emHotspots.length > 0) {
        d.renderState.emHotspots.forEach((spot, idx) => {
          if (spot.excessPct < PHANTOM_EXCESS_MIN_PCT) return;
          const explainingObj = findExplainingObject(spot.cx, spot.cy, tracker);
          const isPhantom = !explainingObj;

          const rx = mirror ? 1 - spot.cx : spot.cx;
          const hx = centerX + (rx * cw - cw * 0.5) * d.zoom;
          const hy = centerY + (spot.cy * ch - ch * 0.5) * d.zoom;

          if (!isPhantom) {
            // Known object explains EM -> calm amber ring, NOT phantom anomaly
            ctx.strokeStyle = "rgba(251, 191, 36, 0.42)";
            ctx.lineWidth = 1.0;
            ctx.beginPath();
            ctx.arc(hx, hy, d.compact ? 11 : 16, 0, Math.PI * 2);
            ctx.stroke();
            return;
          }

          // Smooth breathing pulse for true phantom EM anomaly
          const isSpike = spot.kind === "spike";
          const col = isSpike ? "251, 113, 133" : "244, 63, 94";
          const breath = 0.5 + 0.5 * Math.sin(t * (isSpike ? 5.0 : 2.8) + idx * 1.1);
          const baseR = d.compact ? 16 : 24;

          // Soft pulsing radial bloom
          const bloomR = baseR * (1.55 + breath * 0.7);
          const bloom = ctx.createRadialGradient(hx, hy, 2, hx, hy, bloomR);
          bloom.addColorStop(0, `rgba(${col}, ${(0.28 + breath * 0.22).toFixed(3)})`);
          bloom.addColorStop(0.55, `rgba(${col}, ${(0.1 + breath * 0.1).toFixed(3)})`);
          bloom.addColorStop(1, `rgba(${col}, 0)`);
          ctx.fillStyle = bloom;
          ctx.beginPath();
          ctx.arc(hx, hy, bloomR, 0, Math.PI * 2);
          ctx.fill();

          // Triple staggered undulating wave rings with harmonic interference glow
          for (let w = 0; w < 3; w++) {
            const ringP = (t * (isSpike ? 1.35 : 0.72) + w / 3 + idx * 0.17) % 1;
            const eased = 1 - Math.pow(1 - ringP, 2.3);
            const ringR = baseR * (0.48 + eased * (isSpike ? 2.45 : 1.95));
            const ringAlpha = Math.sin(ringP * Math.PI) * (1 - ringP * 0.48) * (isSpike ? 0.85 : 0.68);
            const rippleAmp = (isSpike ? 3.2 : 1.8) * (0.4 + ringP * 0.8);
            const lobes = isSpike ? 10 : 7;
            const segs = 48;
            const ringCol =
              w === 2 ? "56, 189, 248" : w === 1 ? "251, 191, 36" : col;

            ctx.beginPath();
            for (let k = 0; k <= segs; k++) {
              const ang = (k / segs) * Math.PI * 2;
              const mod =
                Math.sin(ang * lobes + t * (w === 1 ? -3.4 : 4.1) + idx * 1.3) *
                rippleAmp;
              const px = hx + Math.cos(ang) * (ringR + mod);
              const py = hy + Math.sin(ang) * (ringR + mod);
              if (k === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.strokeStyle = `rgba(${ringCol}, ${clamp(ringAlpha, 0, 0.9).toFixed(3)})`;
            ctx.lineWidth = w === 0 ? (isSpike ? 2.1 : 1.55) : 1.1;
            ctx.stroke();
          }

          // Gently rotating precision diamond reticle
          ctx.save();
          ctx.translate(hx, hy);
          ctx.rotate(Math.PI * 0.25 + t * (isSpike ? 1.2 : 0.35));
          ctx.strokeStyle = `rgba(${col}, ${(0.75 + breath * 0.25).toFixed(3)})`;
          ctx.lineWidth = 1.4;
          const half = baseR * (0.52 + breath * 0.1);
          ctx.strokeRect(-half, -half, half * 2, half * 2);
          ctx.restore();

          // Solid center dot
          ctx.fillStyle = `rgba(255, 228, 230, ${(0.8 + breath * 0.2).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(hx, hy, 2.5 + breath * 1.0, 0, Math.PI * 2);
          ctx.fill();

          if (!d.compact) {
            ctx.font = "700 10px ui-monospace, SFMono-Regular, monospace";
            ctx.fillStyle = `rgba(254, 205, 211, ${(0.86 + breath * 0.14).toFixed(3)})`;
            ctx.textAlign = "left";
            const sector = describeSector(rx, spot.cy);
            const label = isSpike
              ? `ВСПЛЕСК +${spot.excessPct}% · ${sector}`
              : `АНОМАЛИЯ +${spot.excessPct}% · ${sector}`;
            ctx.fillText(label, hx + baseR * 0.92, hy - 1);
            ctx.font = "500 8.5px ui-monospace, SFMono-Regular, monospace";
            ctx.fillStyle = "rgba(251, 113, 133, 0.85)";
            ctx.fillText("объект не найден", hx + baseR * 0.92, hy + 10);
          }
        });
      }

      // 6b) Viewport-wide expanding shockwave rings spawned on real anomaly/spike triggers
      const waves = shockwavesRef.current;
      if (waves.length > 0) {
        const maxWaveR = Math.hypot(cw, ch) * 0.56;
        for (let i = waves.length - 1; i >= 0; i--) {
          const wv = waves[i];
          const rawProg = (nowMs - wv.bornMs) / wv.durationMs;
          if (!Number.isFinite(rawProg) || rawProg >= 1) {
            waves.splice(i, 1);
            continue;
          }
          if (rawProg < 0) continue;
          const prog = rawProg;
          const rx = mirror ? 1 - wv.cx : wv.cx;
          const wx = centerX + (rx * cw - cw * 0.5) * d.zoom;
          const wy = centerY + (wv.cy * ch - ch * 0.5) * d.zoom;
          const eased = 1 - Math.pow(1 - prog, 2.8);
          const rad = 18 + eased * maxWaveR * (0.68 + wv.strength * 0.36);
          const alpha = (1 - prog) * (1 - prog * 0.35) * (wv.isPhantom ? 0.62 : 0.45);
          const col = wv.isPhantom ? "251, 113, 133" : "56, 189, 248";
          const segs = 64;
          const amp = (2.5 + wv.strength * 4.5) * (1 - prog * 0.55);

          // Main expanding harmonic wave ring
          ctx.beginPath();
          for (let k = 0; k <= segs; k++) {
            const ang = (k / segs) * Math.PI * 2;
            const mod = Math.sin(ang * 9 + wv.seed + t * 4.8) * amp;
            const px = wx + Math.cos(ang) * (rad + mod);
            const py = wy + Math.sin(ang) * (rad + mod);
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          ctx.strokeStyle = `rgba(${col}, ${alpha.toFixed(3)})`;
          ctx.lineWidth = (1.1 + wv.strength * 1.4) * (1 - prog * 0.45);
          ctx.stroke();

          // Soft trailing echo wave ring slightly behind the main crest
          if (prog > 0.08) {
            const echoR = Math.max(12, rad - (24 + wv.strength * 18));
            ctx.beginPath();
            ctx.arc(wx, wy, echoR, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(${wv.isPhantom ? "251, 191, 36" : "103, 232, 249"}, ${(
              alpha * 0.42
            ).toFixed(3)})`;
            ctx.lineWidth = 0.9;
            ctx.stroke();
          }
        }
      }

      // 7) Subtle edge pulse frame on sharp EM spike
      if (flash > 0.08 && !d.compact) {
        ctx.save();
        ctx.strokeStyle = `rgba(251, 113, 133, ${(flash * 0.5).toFixed(3)})`;
        ctx.lineWidth = 2 + flash * 4;
        ctx.strokeRect(1, 1, cw - 2, ch - 2);
        ctx.restore();
      }

      // 8) Render Live Oscillogram Sparkline (real µT / EMI history + spike markers)
      const spark = sparkCanvasRef.current;
      if (spark && !d.compact) {
        const sw = spark.width;
        const sh = spark.height;
        const sctx = spark.getContext("2d");
        if (sctx) {
          sctx.clearRect(0, 0, sw, sh);
          // Ambient threshold reference line (+10%)
          const ambY =
            sh -
            3 -
            clamp((d.renderState.emAmbientPct + PHANTOM_EXCESS_MIN_PCT) / 100, 0, 1) *
              (sh - 7);
          sctx.strokeStyle = "rgba(251, 191, 36, 0.35)";
          sctx.lineWidth = 0.75;
          sctx.setLineDash([2, 2]);
          sctx.beginPath();
          sctx.moveTo(0, ambY);
          sctx.lineTo(sw, ambY);
          sctx.stroke();
          sctx.setLineDash([]);

          const head = historyIdxRef.current;
          sctx.beginPath();
          for (let i = 0; i < HISTORY_LEN; i++) {
            const bi = (head + i) % HISTORY_LEN;
            const val = clamp(historyRef.current[bi] / 100, 0, 1);
            const x = (i / (HISTORY_LEN - 1)) * sw;
            const y = sh - 3 - val * (sh - 7);
            if (i === 0) sctx.moveTo(x, y);
            else sctx.lineTo(x, y);
          }
          const hot = flash > 0.25 || d.renderState.emSpikeDetected;
          sctx.strokeStyle = hot ? "#fb7185" : "#22d3ee";
          sctx.lineWidth = 1.4;
          sctx.stroke();

          for (let i = 0; i < HISTORY_LEN; i++) {
            const bi = (head + i) % HISTORY_LEN;
            const mark = spikeHistoryRef.current[bi];
            if (mark > 0) {
              const x = (i / (HISTORY_LEN - 1)) * sw;
              sctx.fillStyle =
                mark === 2 ? "rgba(251, 113, 133, 0.95)" : "rgba(251, 191, 36, 0.85)";
              sctx.fillRect(x - 1, 0, 2, mark === 2 ? 6 : 4);
            }
          }
        }
      }

      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [active, layerCanvasesRef, trackerRef]);

  if (!active) return null;

  const isAlert =
    phantomCount > 0 || renderState.emSpikeDetected || renderState.emAnomalyPct >= 58;
  const activeBtCount = bluetoothDevices.filter((b) => b.status === "connected").length;
  const devicesTotal = activeBtCount + externalNodes.length;
  const hasAnyRealSensor =
    compass.magneticUt !== null ||
    compass.compassDeg !== null ||
    hasVideoStream ||
    devicesTotal > 0;

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden z-[6]">
      <canvas
        ref={canvasRef}
        className="w-full h-full block"
        aria-label="Слой электромагнитного зрения"
      />

      {!compact && (
        <div className="pointer-events-auto absolute left-3 bottom-20 sm:bottom-16 z-[12] flex flex-col gap-1.5 max-w-[92vw]">
          {/* Gemini AI Analysis Card */}
          {(aiAnalysis || aiError) && (
            <div className="bg-zinc-950/92 backdrop-blur-sm border border-sky-400/40 px-3 py-2 max-w-sm text-[11px] leading-snug text-slate-100 flex items-start gap-2">
              <Sparkles className="w-3.5 h-3.5 text-sky-300 shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                {aiError ? (
                  <span className="text-rose-300 font-mono text-[10px]">{aiError}</span>
                ) : (
                  <span>{aiAnalysis}</span>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setAiAnalysis(null);
                  setAiError(null);
                }}
                className="text-white/50 hover:text-white cursor-pointer shrink-0"
                aria-label="Закрыть анализ ИИ"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Snapshot Preview Card */}
          {previewEvent?.snapshotDataUrl && (
            <div className="bg-zinc-950/95 border border-cyan-400/50 p-2 max-w-sm flex flex-col gap-1.5 shadow-2xl">
              <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                <span className="text-cyan-200 font-semibold truncate">
                  Снимок · {formatTimeShort(previewEvent.ts)}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  <a
                    href={previewEvent.snapshotDataUrl}
                    download={`oko-em-snapshot-${previewEvent.id}.png`}
                    className="inline-flex items-center gap-1 text-emerald-300 hover:text-emerald-200"
                  >
                    <Download className="w-3 h-3" />
                    <span>PNG</span>
                  </a>
                  <button
                    type="button"
                    onClick={() => setPreviewEvent(null)}
                    className="text-white/55 hover:text-white cursor-pointer"
                    aria-label="Закрыть снимок"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              <img
                src={previewEvent.snapshotDataUrl}
                alt={`ЭМ-снимок ${previewEvent.source}`}
                className="w-full h-auto border border-white/10 block"
              />
            </div>
          )}

          {/* Smarter Spike & Phantom Anomaly Log with Filters + JSON/CSV Export */}
          {spikesOpen && (
            <div className="bg-zinc-950/94 backdrop-blur-sm border border-rose-400/40 px-2.5 py-2 w-[310px] max-w-[90vw] max-h-56 overflow-y-auto flex flex-col gap-1.5 text-[10px] font-mono">
              <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-1.5">
                <span className="text-rose-200 font-semibold truncate">
                  Журнал ЭМ ({spikeLog.length})
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={spikeLog.length === 0}
                    onClick={exportLogJson}
                    className="px-1.5 py-0.5 border border-cyan-400/35 text-cyan-200 hover:bg-cyan-500/15 disabled:opacity-35 cursor-pointer"
                    title="Скачать журнал в JSON"
                  >
                    JSON
                  </button>
                  <button
                    type="button"
                    disabled={spikeLog.length === 0}
                    onClick={exportLogCsv}
                    className="px-1.5 py-0.5 border border-emerald-400/35 text-emerald-200 hover:bg-emerald-500/15 disabled:opacity-35 cursor-pointer"
                    title="Скачать журнал в CSV"
                  >
                    CSV
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSpikeLog([]);
                      setLiveSpikeCount(0);
                      setPreviewEvent(null);
                    }}
                    className="text-white/50 hover:text-white cursor-pointer"
                  >
                    сброс
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-1 text-[9.5px]">
                {(
                  [
                    ["all", "все"],
                    ["phantom", "фантом"],
                    ["strong", "сильные"],
                  ] as const
                ).map(([fid, label]) => (
                  <button
                    key={fid}
                    type="button"
                    onClick={() => setLogFilter(fid)}
                    className={`px-1.5 py-0.5 border cursor-pointer ${
                      logFilter === fid
                        ? "border-rose-400/60 bg-rose-500/15 text-rose-100"
                        : "border-white/10 text-white/55 hover:text-white"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {(() => {
                const filtered = spikeLog.filter((s) =>
                  logFilter === "phantom"
                    ? s.phantom
                    : logFilter === "strong"
                      ? s.strength >= 60 || s.excessPct >= 20
                      : true
                );
                if (filtered.length === 0) {
                  return (
                    <div className="text-white/45 py-2 text-center">
                      Событий по фильтру пока нет
                    </div>
                  );
                }
                return filtered.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-2 text-white/85 border-b border-white/5 pb-1 last:border-b-0"
                  >
                    {s.snapshotDataUrl && (
                      <button
                        type="button"
                        onClick={() => setPreviewEvent(s)}
                        className="w-8 h-5 border border-cyan-400/40 overflow-hidden shrink-0 cursor-pointer hover:border-cyan-200"
                        title="Открыть аннотированный снимок"
                      >
                        <img
                          src={s.snapshotDataUrl}
                          alt=""
                          className="w-full h-full object-cover block"
                        />
                      </button>
                    )}
                    <span className="text-white/45 tabular-nums shrink-0">
                      {formatTimeShort(s.ts)}
                    </span>
                    <span className="truncate flex-1">{s.source}</span>
                    <span
                      className={`font-semibold tabular-nums shrink-0 ${
                        s.phantom ? "text-rose-300" : "text-amber-300"
                      }`}
                    >
                      {s.excessPct > 0 ? `+${s.excessPct}%` : `${s.strength}%`}
                    </span>
                  </div>
                ));
              })()}
            </div>
          )}

          {/* Minimalist precision EM Vision control bar */}
          <div
            className={`bg-zinc-950/88 backdrop-blur-sm border px-2.5 py-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[10px] font-mono tabular-nums transition-colors duration-300 ${
              isAlert
                ? "border-rose-400/70 shadow-[0_0_16px_rgba(251,113,133,0.22)]"
                : "border-cyan-400/30"
            }`}
          >
            <div className="flex items-center gap-1.5">
              <Waves
                className={`w-3.5 h-3.5 ${
                  isAlert ? "text-rose-400 hud-live-pulse" : "text-cyan-300"
                }`}
              />
              <span className="text-white font-semibold">ЭМ</span>
            </div>

            <canvas
              ref={sparkCanvasRef}
              width={78}
              height={22}
              className="border border-white/10 bg-black/50 shrink-0"
              aria-hidden="true"
            />

            <span className={isAlert ? "text-rose-300 font-semibold" : "text-cyan-200"}>
              {renderState.emAnomalyPct}%
              <span className="text-white/45">/{renderState.emAmbientPct}%</span>
            </span>

            {compass.magneticUt !== null ? (
              <span className="text-white/85">
                {compass.magneticUt.toFixed(1)}мкТл
                {compass.magneticDeltaUt !== null && (
                  <span className="text-cyan-300/90">
                    {" "}
                    Δ{compass.magneticDeltaUt.toFixed(1)}
                  </span>
                )}
              </span>
            ) : compass.needsOrientationPermission && onRequestOrientationPermission ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRequestOrientationPermission();
                }}
                className="text-amber-300 underline hover:text-amber-200 cursor-pointer flex items-center gap-1"
              >
                <Compass className="w-3 h-3" />
                <span>датчики</span>
              </button>
            ) : (
              <span className="text-white/50">
                {hasAnyRealSensor ? `устр:${devicesTotal}` : "ожидание"}
              </span>
            )}

            {(compass.compassDeg !== null || compass.pitchDeg !== null) && (
              <span className="hidden sm:inline text-white/60">
                {compass.compassDeg !== null
                  ? `${compass.compassDeg}°${compass.compassCardinal}`
                  : ""}
                {compass.compassDeg !== null && compass.pitchDeg !== null ? " " : ""}
                {compass.pitchDeg !== null ? `${compass.pitchDeg > 0 ? "+" : ""}${Math.round(compass.pitchDeg)}°` : ""}
              </span>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSpikesOpen((v) => !v);
              }}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 border cursor-pointer ${
                phantomCount > 0 || liveSpikeCount > 0
                  ? "border-rose-400/55 bg-rose-500/15 text-rose-200"
                  : "border-white/15 text-white/65"
              }`}
              title="Журнал фантомных аномалий и всплесков (+10% без объекта)"
            >
              <AlertTriangle className="w-3 h-3" />
              <span>
                {phantomCount > 0 ? `${phantomCount} / ${liveSpikeCount}` : liveSpikeCount}
              </span>
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleManualSnapshot();
              }}
              className="p-1 border border-cyan-400/35 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 cursor-pointer"
              title="Сделать аннотированный ЭМ-снимок в журнал"
              aria-label="Сделать ЭМ-снимок"
            >
              <Camera className="w-3 h-3" />
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void handleRunAiAnalysis();
              }}
              disabled={aiLoading}
              className="inline-flex items-center gap-1 px-2 py-0.5 border border-sky-400/45 bg-sky-500/15 hover:bg-sky-500/25 text-sky-200 cursor-pointer disabled:opacity-50"
              title="ИИ-анализ данных всех устройств, датчиков и аномалий"
            >
              {aiLoading ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Sparkles className="w-3 h-3" />
              )}
              <span>ИИ</span>
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSoundEnabled((v) => {
                  const next = !v;
                  if (next) {
                    // Warm up AudioContext on explicit user gesture
                    playEmSpikeTone(audioCtxRef, 30, false);
                  }
                  return next;
                });
              }}
              className={`p-1 border cursor-pointer transition-colors ${
                soundEnabled
                  ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200"
                  : "border-white/15 text-white/45"
              }`}
              title={soundEnabled ? "Выключить звуковой сигнал всплесков" : "Включить звуковой сигнал всплесков"}
              aria-label={soundEnabled ? "Выключить звук ЭМ-сигналов" : "Включить звук ЭМ-сигналов"}
            >
              {soundEnabled ? (
                <Volume2 className="w-3 h-3" />
              ) : (
                <VolumeX className="w-3 h-3" />
              )}
            </button>

            {onToggleHideVideo && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleHideVideo();
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 border cursor-pointer transition-colors ${
                  hideVideo
                    ? "border-cyan-400/70 bg-cyan-500/20 text-cyan-100"
                    : "border-white/15 text-white/75 hover:border-white/35"
                }`}
                title="Показать мир только глазами ЭМ-зрения без отображения видеопотока"
              >
                {hideVideo ? (
                  <EyeOff className="w-3 h-3" />
                ) : (
                  <Eye className="w-3 h-3" />
                )}
                <span>{hideVideo ? "без видео" : "с видео"}</span>
              </button>
            )}

            {onToggleAnomalySearch && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleAnomalySearch();
                }}
                className={`inline-flex items-center gap-1 px-2 py-0.5 border cursor-pointer transition-colors ${
                  anomalySearchMode
                    ? "border-amber-400/60 bg-amber-500/15 text-amber-200"
                    : "border-white/15 text-white/65"
                }`}
              >
                <Activity className="w-3 h-3" />
                <span>поиск</span>
              </button>
            )}

            {onChangeGain && (
              <label
                className="inline-flex items-center gap-1 text-white/70"
                onClick={(e) => e.stopPropagation()}
              >
                <span>×{magneticGain}</span>
                <input
                  type="range"
                  min={1}
                  max={10}
                  step={1}
                  value={magneticGain}
                  onChange={(e) => onChangeGain(Number(e.target.value))}
                  className="w-11 accent-cyan-400 cursor-pointer"
                  aria-label="Усиление ЭМ-поля"
                />
              </label>
            )}

            {onRecalibrate && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRecalibrate();
                }}
                className="p-1 border border-white/15 text-white/70 hover:text-cyan-200 hover:border-cyan-400/40 cursor-pointer"
                title="Калибровать базовый магнитный фон"
                aria-label="Калибровать базовый магнитный фон"
              >
                <RotateCcw className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
