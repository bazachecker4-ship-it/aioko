import { useEffect, useRef, type MutableRefObject } from "react";
import type {
  FastObjectTracker,
  PlaneKind,
  TrackKind,
} from "../lib/fastObjectTracker";
import type { SpatialPin } from "../types";

export interface AnchoredRoomPin extends SpatialPin {
  baseCumX: number;
  baseCumY: number;
}

interface SpatialLabelsLayerProps {
  trackerRef: MutableRefObject<FastObjectTracker | null>;
  stream: MediaStream | null;
  enabled: boolean;
  facingMode: "environment" | "user";
  offsetX?: number;
  zoom?: number;
  lensDistortion?: number;
  hudConvergencePx?: number;
  eyeSign?: -1 | 0 | 1;
  compact?: boolean;
  showFaceMask?: boolean;
  showSkeletons?: boolean;
  showRoomPins?: boolean;
  showReticle?: boolean;
  gazeInteract?: boolean;
  floorTiltOffsetDeg?: number;
  horizonRollOffsetDeg?: number;
  stereoDepthScale?: number;
  faceMaskScale?: number;
  calibrating?: boolean;
  roomPins?: AnchoredRoomPin[];
  peopleProfiles?: Array<{ name: string; role?: string; notes?: string }>;
  onPlayPin?: (pin: AnchoredRoomPin) => void;
  onRemovePin?: (pinId: string) => void;
  onEditLabel?: (info: {
    trackId: number;
    label: string;
    kind: TrackKind;
    isSelected?: boolean;
    isSegmented?: boolean;
    customNotes?: string;
  }) => void;
  onSelectTrack?: (trackId: number, segment?: boolean) => void;
}

const MAX_NODES = 15;
const MAX_PINS = 12;
const TWO_PI = Math.PI * 2;
const DEG2RAD = Math.PI / 180;
const SVG_NS = "http://www.w3.org/2000/svg";

// Ultra-responsive One Euro Filter + adaptive velocity lead for zero-lag fast motion
const EURO_MIN_CUTOFF = 1.6;
const EURO_BETA = 0.14;
const EURO_D_CUTOFF = 1.2;
const VELOCITY_LEAD_BASE_SEC = 0.0;
const VELOCITY_LEAD_BOOST_SEC = 0.022;

const PLANE_LABELS: Record<PlaneKind, string> = {
  wall: "стена",
  floor: "пол",
  table: "стол",
  ceiling: "потолок",
  angled: "угол",
  front: "",
};

interface LabelNodeRefs {
  anchorRoot: HTMLDivElement;
  surfaceRing: HTMLSpanElement;
  anchorShadow: HTMLSpanElement;
  anchorCore: HTMLSpanElement;
  anchorPulse: HTMLSpanElement;
  labelRoot: HTMLDivElement;
  contentWrap: HTMLDivElement;
  accentBar: HTMLSpanElement;
  title: HTMLSpanElement;
  distBadge: HTMLSpanElement;
  detail: HTMLSpanElement;
  tetherHalo: SVGPathElement;
  tetherLine: SVGPathElement;
  boundId: number;
  enteredAtMs: number;
  kind: TrackKind;
  hasFilter: boolean;
  xPrev: number;
  yPrev: number;
  dxPrev: number;
  dyPrev: number;
  lastFilterMs: number;
  smoothX: number;
  smoothY: number;
  labelX: number;
  labelY: number;
  smoothDepth: number;
  smoothScale: number;
  smoothTiltX: number;
  smoothTiltY: number;
  smoothRoll: number;
  smoothOpacity: number;
  boxW: number;
  boxH: number;
  occluded: boolean;
  lastAnchorTransform: string;
  lastRingTransform: string;
  lastShadowTransform: string;
  lastLabelTransform: string;
  lastOpacity: string;
  lastZIndex: string;
  lastTetherState: string;
  lastKindStyle: string;
  lastTitle: string;
  lastDist: string;
  lastDetail: string;
  segPath: SVGPathElement;
  cornerPath: SVGPathElement;
  lastSegState: string;
  ocrLine: HTMLSpanElement;
  lastOcrText: string;
}

interface PlacedRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/** Exact inverse of VideoPane WebGL pincushion pre-warp (u * (1 + k * |u|^2) = v). */
function warpBarrelPx(
  px: number,
  py: number,
  cw: number,
  ch: number,
  distortion: number
): [number, number] {
  if (distortion <= 0.005 || cw <= 0 || ch <= 0) return [px, py];
  const k = distortion * 0.42;
  const vx = (px / cw) * 2 - 1;
  const vy = (py / ch) * 2 - 1;
  let ux = vx;
  let uy = vy;
  for (let it = 0; it < 3; it++) {
    const f = 1 + k * (ux * ux + uy * uy);
    ux = vx / f;
    uy = vy / f;
  }
  return [(ux * 0.5 + 0.5) * cw, (uy * 0.5 + 0.5) * ch];
}

function euroAlpha(cutoffHz: number, dtSec: number): number {
  const tau = 1 / (TWO_PI * cutoffHz);
  return 1 / (1 + tau / dtSec);
}

function rectsOverlap(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  b: PlacedRect
): boolean {
  return ax1 < b.x2 && ax2 > b.x1 && ay1 < b.y2 && ay2 > b.y1;
}

/** Converts normalized tracker depth [0..1] to human-friendly fallback distance when AI omits exact meters. */
function estimateDisplayDistance(depth: number, explicitDistance: string): string {
  if (explicitDistance) return explicitDistance;
  const meters = clamp(0.55 + (1 - depth) * 4.4, 0.5, 6.0);
  return `${meters.toFixed(1)}м`;
}

/**
 * Lightweight 60 FPS GPU-composited Spatial AR Layer:
 * - True Z-depth projection (perspective translate3d Z, continuous depth scale, atmospheric attenuation)
 * - Depth-weighted motion & gyroscope parallax illusion across foreground vs background planes
 * - Grounded 3D surface rings, hairline holographic tethers, and sleek obsidian architectural plaques
 * - Interactive spatial Room Voice Pins & Gaze-Focus dwell reticle
 */
export function SpatialLabelsLayer({
  trackerRef,
  stream,
  enabled,
  facingMode,
  offsetX = 0,
  zoom = 1,
  lensDistortion = 0,
  hudConvergencePx = 0,
  eyeSign = 0,
  compact = false,
  showRoomPins = true,
  showReticle = true,
  gazeInteract = true,
  floorTiltOffsetDeg = 0,
  horizonRollOffsetDeg = 0,
  stereoDepthScale = 1,
  calibrating = false,
  roomPins = [],
  peopleProfiles = [],
  onPlayPin,
  onRemovePin,
  onEditLabel,
}: SpatialLabelsLayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodesRef = useRef<LabelNodeRefs[]>([]);
  const pinElsRef = useRef<Array<HTMLDivElement | null>>([]);
  const calGroupRef = useRef<SVGGElement | null>(null);
  const calHorizonRef = useRef<SVGLineElement | null>(null);
  const calGridLinesRef = useRef<SVGLineElement[]>([]);
  const gazeRingRef = useRef<SVGCircleElement | null>(null);
  const horizonTickLRef = useRef<SVGLineElement | null>(null);
  const horizonTickRRef = useRef<SVGLineElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const gyroRollRef = useRef<number>(0);
  const gyroPitchRef = useRef<number>(0);
  const onPlayPinRef = useRef(onPlayPin);
  useEffect(() => {
    onPlayPinRef.current = onPlayPin;
  }, [onPlayPin]);
  const onEditLabelRef = useRef(onEditLabel);
  useEffect(() => {
    onEditLabelRef.current = onEditLabel;
  }, [onEditLabel]);
  const peopleLookupRef = useRef<Map<string, { role: string; notes: string }>>(
    new Map()
  );
  useEffect(() => {
    const map = new Map<string, { role: string; notes: string }>();
    for (const p of peopleProfiles) {
      const key = p.name.trim().toLowerCase().replace(/ё/g, "е");
      if (key) {
        map.set(key, {
          role: (p.role || "").trim(),
          notes: (p.notes || "").trim(),
        });
      }
    }
    peopleLookupRef.current = map;
  }, [peopleProfiles]);

  const propsRef = useRef({
    enabled,
    facingMode,
    offsetX,
    zoom,
    lensDistortion,
    hudConvergencePx,
    eyeSign,
    compact,
    showRoomPins,
    showReticle,
    gazeInteract,
    floorTiltOffsetDeg,
    horizonRollOffsetDeg,
    stereoDepthScale,
    calibrating,
    roomPins,
  });
  useEffect(() => {
    propsRef.current = {
      enabled,
      facingMode,
      offsetX,
      zoom,
      lensDistortion,
      hudConvergencePx,
      eyeSign,
      compact,
      showRoomPins,
      showReticle,
      gazeInteract,
      floorTiltOffsetDeg,
      horizonRollOffsetDeg,
      stereoDepthScale,
      calibrating,
      roomPins,
    };
  }, [
    enabled,
    facingMode,
    offsetX,
    zoom,
    lensDistortion,
    hudConvergencePx,
    eyeSign,
    compact,
    showRoomPins,
    showReticle,
    gazeInteract,
    floorTiltOffsetDeg,
    horizonRollOffsetDeg,
    stereoDepthScale,
    calibrating,
    roomPins,
  ]);

  // Passive deviceorientation horizon roll & pitch helper for spatial parallax
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onOrient = (ev: DeviceOrientationEvent) => {
      if (typeof ev.gamma === "number" && Number.isFinite(ev.gamma)) {
        const target = clamp(ev.gamma, -28, 28) * 0.28;
        if (Math.abs(target - gyroRollRef.current) >= 0.35) {
          gyroRollRef.current += (target - gyroRollRef.current) * 0.16;
        }
      }
      if (typeof ev.beta === "number" && Number.isFinite(ev.beta)) {
        const pitchTarget = clamp(ev.beta - 75, -35, 35) * 0.38;
        if (Math.abs(pitchTarget - gyroPitchRef.current) >= 0.45) {
          gyroPitchRef.current += (pitchTarget - gyroPitchRef.current) * 0.15;
        }
      }
    };
    window.addEventListener("deviceorientation", onOrient, { passive: true });
    return () => window.removeEventListener("deviceorientation", onOrient);
  }, [enabled]);

  // Mounted 2x2 hidden video keeps frames actively decoded for 60 FPS motion tracker
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (!stream) {
      el.srcObject = null;
      return;
    }
    if (el.srcObject !== stream) el.srcObject = stream;
    void el.play().catch(() => {});
    return () => {
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [stream]);

  // Build fixed zero-filter DOM pool: 15 lightweight GPU-composited spatial nodes + calibration SVG
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const oldPool = container.querySelectorAll("[data-spatial-pool='1']");
    oldPool.forEach((el) => el.remove());

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("data-spatial-pool", "1");
    svg.setAttribute("class", "pointer-events-none absolute inset-0 w-full h-full");
    svg.setAttribute("aria-hidden", "true");
    container.appendChild(svg);

    // Live floor/horizon calibration guide (visible while OpticsPanel is open)
    const calGroup = document.createElementNS(SVG_NS, "g");
    calGroup.style.opacity = "0";
    const calHorizon = document.createElementNS(SVG_NS, "line");
    calHorizon.setAttribute("stroke", "rgba(255,255,255,0.72)");
    calHorizon.setAttribute("stroke-width", "1.2");
    calHorizon.setAttribute("stroke-dasharray", "5 4");
    calGroup.appendChild(calHorizon);
    const calGridLines: SVGLineElement[] = [];
    for (let i = 0; i < 6; i++) {
      const ln = document.createElementNS(SVG_NS, "line");
      ln.setAttribute("stroke", "rgba(52,211,153,0.72)");
      ln.setAttribute("stroke-width", i < 3 ? "1.1" : "0.85");
      ln.setAttribute("stroke-dasharray", i < 3 ? "none" : "3 3");
      calGroup.appendChild(ln);
      calGridLines.push(ln);
    }
    svg.appendChild(calGroup);
    calGroupRef.current = calGroup;
    calHorizonRef.current = calHorizon;
    calGridLinesRef.current = calGridLines;

    // Gaze dwell progress ring + AR stereo horizon ticks around center reticle
    const gazeR = compact ? 15 : 19;
    const gazeCirc = (2 * Math.PI * gazeR).toFixed(2);
    const gazeRing = document.createElementNS(SVG_NS, "circle");
    gazeRing.setAttribute("r", String(gazeR));
    gazeRing.setAttribute("fill", "none");
    gazeRing.setAttribute("stroke", "rgba(52,211,153,0.94)");
    gazeRing.setAttribute("stroke-width", compact ? "1.5" : "1.8");
    gazeRing.setAttribute("stroke-linecap", "round");
    gazeRing.setAttribute("stroke-dasharray", gazeCirc);
    gazeRing.setAttribute("stroke-dashoffset", gazeCirc);
    gazeRing.style.opacity = "0";
    svg.appendChild(gazeRing);
    gazeRingRef.current = gazeRing;

    const horizonTickL = document.createElementNS(SVG_NS, "line");
    horizonTickL.setAttribute("stroke", "rgba(255,255,255,0.68)");
    horizonTickL.setAttribute("stroke-width", "1.1");
    horizonTickL.setAttribute("stroke-linecap", "round");
    horizonTickL.style.opacity = "0";
    svg.appendChild(horizonTickL);
    horizonTickLRef.current = horizonTickL;

    const horizonTickR = document.createElementNS(SVG_NS, "line");
    horizonTickR.setAttribute("stroke", "rgba(255,255,255,0.68)");
    horizonTickR.setAttribute("stroke-width", "1.1");
    horizonTickR.setAttribute("stroke-linecap", "round");
    horizonTickR.style.opacity = "0";
    svg.appendChild(horizonTickR);
    horizonTickRRef.current = horizonTickR;

    const nodes: LabelNodeRefs[] = [];

    for (let i = 0; i < MAX_NODES; i++) {
      // Dual-stroke tether path (outer dark contrast halo + crisp bright core, zero SVG filter lag)
      const tetherHalo = document.createElementNS(SVG_NS, "path");
      tetherHalo.setAttribute("fill", "none");
      tetherHalo.setAttribute("stroke", "rgba(5,7,11,0.72)");
      tetherHalo.setAttribute("stroke-width", compact ? "2.2" : "2.6");
      tetherHalo.setAttribute("stroke-linecap", "round");
      tetherHalo.setAttribute("stroke-linejoin", "round");
      tetherHalo.style.opacity = "0";
      svg.appendChild(tetherHalo);

      const tetherLine = document.createElementNS(SVG_NS, "path");
      tetherLine.setAttribute("fill", "none");
      tetherLine.setAttribute("stroke", "rgba(255,255,255,0.86)");
      tetherLine.setAttribute("stroke-width", compact ? "0.9" : "1.1");
      tetherLine.setAttribute("stroke-linecap", "round");
      tetherLine.setAttribute("stroke-linejoin", "round");
      tetherLine.style.opacity = "0";
      svg.appendChild(tetherLine);

      // Dedicated segmentation & selection contour path (neon outline + soft fill)
      const segPath = document.createElementNS(SVG_NS, "path");
      segPath.setAttribute("fill", "none");
      segPath.setAttribute("stroke-linecap", "round");
      segPath.setAttribute("stroke-linejoin", "round");
      segPath.style.opacity = "0";
      svg.appendChild(segPath);

      // Architectural AR corner brackets for AI-found / selected objects & text regions
      const cornerPath = document.createElementNS(SVG_NS, "path");
      cornerPath.setAttribute("fill", "none");
      cornerPath.setAttribute("stroke-linecap", "square");
      cornerPath.setAttribute("stroke-linejoin", "miter");
      cornerPath.style.opacity = "0";
      svg.appendChild(cornerPath);

      // 3D spatial anchor (contact shadow + perspective disc ring + glowing node)
      const anchorRoot = document.createElement("div");
      anchorRoot.setAttribute("data-spatial-pool", "1");
      anchorRoot.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform opacity-0";
      anchorRoot.style.transform = "translate3d(-200px, -200px, 0)";
      anchorRoot.style.transformStyle = "preserve-3d";

      const anchorShadow = document.createElement("span");
      const shSize = compact ? 18 : 24;
      anchorShadow.style.cssText = `position:absolute;width:${shSize}px;height:${shSize}px;left:${
        -shSize * 0.5
      }px;top:${
        -shSize * 0.5
      }px;border-radius:9999px;background:radial-gradient(circle, rgba(0,0,0,0.48) 0%, rgba(0,0,0,0) 70%);pointer-events:none;transform-origin:center;`;

      const ringSize = compact ? 14 : 18;
      const surfaceRing = document.createElement("span");
      surfaceRing.style.cssText = `position:absolute;width:${ringSize}px;height:${ringSize}px;left:${
        -ringSize * 0.5
      }px;top:${
        -ringSize * 0.5
      }px;border-radius:9999px;border:1.25px solid rgba(255,255,255,0.78);box-shadow:0 0 6px rgba(0,0,0,0.45);pointer-events:none;transform-origin:center;`;

      const anchorPulse = document.createElement("span");
      anchorPulse.className = "seg-action-pulse";
      const pSize = compact ? 16 : 22;
      anchorPulse.style.cssText = `position:absolute;width:${pSize}px;height:${pSize}px;left:${
        -pSize * 0.5
      }px;top:${
        -pSize * 0.5
      }px;border:1.3px solid rgba(251,191,36,0.92);border-radius:9999px;display:none;`;

      const coreSize = compact ? 5 : 6.5;
      const anchorCore = document.createElement("span");
      anchorCore.style.cssText = `position:absolute;width:${coreSize}px;height:${coreSize}px;left:${
        -coreSize * 0.5
      }px;top:${
        -coreSize * 0.5
      }px;background:#ffffff;border:1.25px solid #05070b;border-radius:9999px;box-shadow:0 0 6px rgba(255,255,255,0.75);display:block;`;

      anchorRoot.appendChild(anchorShadow);
      anchorRoot.appendChild(surfaceRing);
      anchorRoot.appendChild(anchorPulse);
      anchorRoot.appendChild(anchorCore);
      container.appendChild(anchorRoot);

      // Sleek architectural obsidian spatial plaque with 3D perspective & depth accent
      const labelRoot = document.createElement("div");
      labelRoot.setAttribute("data-spatial-pool", "1");
      labelRoot.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform opacity-0 origin-left hud-spatial-plate spatial-label-pulsing flex items-stretch overflow-hidden";
      labelRoot.style.transform = "translate3d(-200px, -200px, 0)";
      labelRoot.style.padding = compact ? "3px 6px 3px 0" : "5px 9px 5px 0";

      const accentBar = document.createElement("span");
      accentBar.style.cssText =
        "width:3px;background:#38bdf8;flex-shrink:0;margin-right:7px;border-radius:1px;";

      const contentWrap = document.createElement("div");
      contentWrap.className = "flex flex-col leading-none min-w-0 max-w-[220px]";

      const headerRow = document.createElement("div");
      headerRow.className = "flex items-baseline justify-between gap-2.5 whitespace-nowrap";

      const title = document.createElement("span");
      title.className = compact
        ? "font-sans text-[9.5px] font-bold tracking-[0.015em] text-white"
        : "font-sans text-[12px] font-bold tracking-[0.012em] text-white";

      const distBadge = document.createElement("span");
      distBadge.className = compact
        ? "font-mono text-[7.5px] font-semibold text-white/75 tabular-nums"
        : "font-mono text-[9.5px] font-semibold text-sky-200/85 tabular-nums";

      const detail = document.createElement("span");
      detail.className = compact
        ? "font-mono text-[7.5px] font-medium text-white/75 mt-[2px] tracking-tight truncate"
        : "font-mono text-[9.5px] font-medium text-slate-200/80 mt-[2.5px] tracking-tight truncate";

      const ocrLine = document.createElement("span");
      ocrLine.className = compact
        ? "font-mono text-[8px] font-semibold text-amber-200 mt-[3px] leading-tight whitespace-normal line-clamp-2"
        : "font-mono text-[10.5px] font-semibold text-amber-200 mt-[3.5px] leading-snug whitespace-normal line-clamp-3";
      ocrLine.style.display = "none";

      headerRow.appendChild(title);
      headerRow.appendChild(distBadge);
      contentWrap.appendChild(headerRow);
      contentWrap.appendChild(detail);
      contentWrap.appendChild(ocrLine);
      labelRoot.appendChild(accentBar);
      labelRoot.appendChild(contentWrap);
      container.appendChild(labelRoot);

      const nodeRec: LabelNodeRefs = {
        anchorRoot,
        surfaceRing,
        anchorShadow,
        anchorCore,
        anchorPulse,
        labelRoot,
        contentWrap,
        accentBar,
        title,
        distBadge,
        detail,
        tetherHalo,
        tetherLine,
        boundId: -1,
        enteredAtMs: 0,
        kind: "object",
        hasFilter: false,
        xPrev: -200,
        yPrev: -200,
        dxPrev: 0,
        dyPrev: 0,
        lastFilterMs: 0,
        smoothX: -200,
        smoothY: -200,
        labelX: -200,
        labelY: -200,
        smoothDepth: 0.4,
        smoothScale: 1,
        smoothTiltX: 0,
        smoothTiltY: 0,
        smoothRoll: 0,
        smoothOpacity: 0,
        boxW: 60,
        boxH: 60,
        occluded: false,
        lastAnchorTransform: "translate3d(-200px, -200px, 0)",
        lastRingTransform: "",
        lastShadowTransform: "",
        lastLabelTransform: "translate3d(-200px, -200px, 0)",
        lastOpacity: "0",
        lastZIndex: "10",
        lastTetherState: "0",
        lastKindStyle: "",
        lastTitle: "",
        lastDist: "",
        lastDetail: "",
        segPath,
        cornerPath,
        lastSegState: "",
        ocrLine,
        lastOcrText: "",
      };

      if (!compact) {
        labelRoot.title = "Нажмите, чтобы выделить, сегментировать или переименовать объект";
        labelRoot.addEventListener("click", (ev) => {
          if (nodeRec.boundId < 0 || !onEditLabelRef.current) return;
          ev.stopPropagation();
          const tr = trackerRef.current?.getSlotSnapshot(
            nodesRef.current.indexOf(nodeRec)
          );
          onEditLabelRef.current({
            trackId: nodeRec.boundId,
            label: nodeRec.lastTitle,
            kind: nodeRec.kind,
            isSelected: tr?.isSelected,
            isSegmented: tr?.isSegmented,
            customNotes: tr?.customNotes,
          });
        });
      }

      nodes.push(nodeRec);
    }

    nodesRef.current = nodes;

    return () => {
      nodesRef.current = [];
      calGroupRef.current = null;
      gazeRingRef.current = null;
      horizonTickLRef.current = null;
      horizonTickRRef.current = null;
      const poolEls = container.querySelectorAll("[data-spatial-pool='1']");
      poolEls.forEach((el) => el.remove());
    };
  }, [compact]);

  // Isolated 60 FPS GPU render loop + O(1) slot listener
  useEffect(() => {
    let rafId = 0;
    const slotActiveFlag = new Uint8Array(MAX_NODES);
    const depthOrder = new Int8Array(MAX_NODES);
    const placedRects: PlacedRect[] = [];
    for (let i = 0; i < MAX_NODES; i++) {
      placedRects.push({ x1: 0, y1: 0, x2: 0, y2: 0 });
    }

    let cachedCw = 0;
    let cachedCh = 0;
    let cachedRenderW = 0;
    let cachedRenderH = 0;
    let cachedCropOffX = 0;
    let cachedCropOffY = 0;
    let smoothParallaxX = 0;
    let smoothParallaxY = 0;

    const computeProjection = (container: HTMLDivElement, video: HTMLVideoElement | null) => {
      const cw = container.clientWidth;
      const ch = container.clientHeight;
      let renderW = cw;
      let renderH = ch;
      let cropOffX = 0;
      let cropOffY = 0;
      if (
        video &&
        video.videoWidth > 0 &&
        video.videoHeight > 0 &&
        cw > 0 &&
        ch > 0
      ) {
        const vRatio = video.videoWidth / video.videoHeight;
        const cRatio = cw / ch;
        if (vRatio > cRatio) {
          renderH = ch;
          renderW = ch * vRatio;
          cropOffX = (cw - renderW) * 0.5;
        } else {
          renderW = cw;
          renderH = cw / vRatio;
          cropOffY = (ch - renderH) * 0.5;
        }
      }
      cachedCw = cw;
      cachedCh = ch;
      cachedRenderW = renderW;
      cachedRenderH = renderH;
      cachedCropOffX = cropOffX;
      cachedCropOffY = cropOffY;
    };

    const lastPinTransforms = new Array<string>(MAX_PINS).fill("");
    const lastPinOpacities = new Array<string>(MAX_PINS).fill("");
    const lastPinPtrs = new Array<string>(MAX_PINS).fill("");
    const pinPosX = new Float32Array(MAX_PINS);
    const pinPosY = new Float32Array(MAX_PINS);
    const pinVisible = new Uint8Array(MAX_PINS);
    let lastCalKey = "";
    let gazeTargetKey = "";
    let gazeStartMs = 0;
    let gazeFocusedNodeId = -1;
    const pinCooldownUntil = new Map<string, number>();
    let lastGazeRingKey = "";
    let lastHorizonKey = "";

    const clearSlotVisual = (node: LabelNodeRefs) => {
      node.smoothOpacity = 0;
      node.boundId = -1;
      node.hasFilter = false;
      node.segPath.style.opacity = "0";
      node.cornerPath.style.opacity = "0";
      node.lastSegState = "hidden";
      if (node.lastOpacity !== "0") {
        node.lastOpacity = "0";
        node.anchorRoot.style.opacity = "0";
        node.labelRoot.style.opacity = "0";
        node.labelRoot.style.pointerEvents = "none";
        node.tetherHalo.style.opacity = "0";
        node.tetherLine.style.opacity = "0";
        node.lastTetherState = "0";
      }
    };

    const fadeSlotNode = (node: LabelNodeRefs) => {
      if (node.smoothOpacity <= 0) return;
      node.smoothOpacity *= 0.48;
      if (node.smoothOpacity < 0.05) {
        clearSlotVisual(node);
      } else {
        const nextOpacity = node.smoothOpacity.toFixed(2);
        if (nextOpacity !== node.lastOpacity) {
          node.lastOpacity = nextOpacity;
          node.anchorRoot.style.opacity = nextOpacity;
          node.labelRoot.style.opacity = nextOpacity;
          if (node.lastTetherState !== "0") {
            node.tetherHalo.style.opacity = (node.smoothOpacity * 0.7).toFixed(2);
            node.tetherLine.style.opacity = (node.smoothOpacity * 0.88).toFixed(2);
          }
          if (node.lastSegState !== "hidden") {
            node.segPath.style.opacity = (node.smoothOpacity * 0.75).toFixed(2);
            node.cornerPath.style.opacity = (node.smoothOpacity * 0.85).toFixed(2);
          }
        }
      }
    };

    const renderScene = (nowMs: number, sampleCamera: boolean) => {
      const container = containerRef.current;
      const nodes = nodesRef.current;
      const tracker = trackerRef.current;
      const {
        enabled: isOn,
        facingMode: mode,
        offsetX: eyeShiftX,
        zoom: z,
        lensDistortion: distK,
        hudConvergencePx: convBase,
        eyeSign: stereoSign,
        compact: isCompact,
        showRoomPins: pinsOn,
        showReticle: reticleOn,
        gazeInteract: gazeOn,
        floorTiltOffsetDeg: floorOff,
        horizonRollOffsetDeg: rollOff,
        stereoDepthScale: depthMult,
        calibrating: isCal,
        roomPins: pins,
      } = propsRef.current;

      if (!container || nodes.length === 0 || !tracker || !isOn) {
        for (let i = 0; i < nodes.length; i++) {
          clearSlotVisual(nodes[i]);
        }
        if (calGroupRef.current) calGroupRef.current.style.opacity = "0";
        if (gazeRingRef.current) gazeRingRef.current.style.opacity = "0";
        if (horizonTickLRef.current) horizonTickLRef.current.style.opacity = "0";
        if (horizonTickRRef.current) horizonTickRRef.current.style.opacity = "0";
        return;
      }

      const cw = container.clientWidth;
      const ch = container.clientHeight;
      const video = videoRef.current;

      if (sampleCamera) {
        tracker.step(video, nowMs);
      }
      const { shakeLevel, camShiftX, camShiftY, cumShiftX, cumShiftY } =
        tracker.getMotionTelemetry();
      const gyroRoll = gyroRollRef.current + rollOff;
      const gyroPitch = gyroPitchRef.current;

      // Smooth motion-parallax offset for 3D foreground-vs-background depth illusion
      const targetParallaxX = clamp(-camShiftX * 2.2 - gyroRoll * 0.55, -24, 24);
      const targetParallaxY = clamp(-camShiftY * 2.0 - gyroPitch * 0.45, -18, 18);
      smoothParallaxX += (targetParallaxX - smoothParallaxX) * 0.22;
      smoothParallaxY += (targetParallaxY - smoothParallaxY) * 0.22;

      // Live Calibration Guide (visible while OpticsPanel is open)
      const calGroup = calGroupRef.current;
      const calHorizon = calHorizonRef.current;
      if (calGroup && calHorizon) {
        if (isCal) {
          const nextCalKey = `${cw}x${ch}:${floorOff.toFixed(1)}:${gyroRoll.toFixed(1)}`;
          if (nextCalKey !== lastCalKey) {
            lastCalKey = nextCalKey;
            const horizonY = ch * clamp(0.48 + floorOff * 0.0085, 0.2, 0.8);
            const tiltRad = gyroRoll * DEG2RAD;
            const dyH = Math.sin(tiltRad) * cw * 0.52;
            calHorizon.setAttribute("x1", "0");
            calHorizon.setAttribute("y1", (horizonY - dyH).toFixed(1));
            calHorizon.setAttribute("x2", cw.toFixed(1));
            calHorizon.setAttribute("y2", (horizonY + dyH).toFixed(1));
            const lines = calGridLinesRef.current;
            const cxMid = cw * 0.5;
            for (let i = 0; i < 3; i++) {
              const spread = (i - 1) * cw * 0.42;
              lines[i].setAttribute("x1", (cxMid + spread * 0.14).toFixed(1));
              lines[i].setAttribute("y1", horizonY.toFixed(1));
              lines[i].setAttribute("x2", (cxMid + spread).toFixed(1));
              lines[i].setAttribute("y2", ch.toFixed(1));
            }
            for (let i = 0; i < 3; i++) {
              const t = (i + 1) / 3.4;
              const gy = horizonY + (ch - horizonY) * Math.pow(t, 1.35);
              const hw = cw * (0.12 + t * 0.44);
              lines[3 + i].setAttribute("x1", (cxMid - hw).toFixed(1));
              lines[3 + i].setAttribute("y1", (gy - dyH * t * 0.4).toFixed(1));
              lines[3 + i].setAttribute("x2", (cxMid + hw).toFixed(1));
              lines[3 + i].setAttribute("y2", (gy + dyH * t * 0.4).toFixed(1));
            }
            calGroup.style.opacity = "0.9";
          }
        } else if (lastCalKey !== "") {
          lastCalKey = "";
          calGroup.style.opacity = "0";
        }
      }

      computeProjection(container, video);
      const renderW = cachedRenderW;
      const renderH = cachedRenderH;
      const cropOffX = cachedCropOffX;
      const cropOffY = cachedCropOffY;
      if (cw === 0 || ch === 0) return;

      const mirror = mode === "user";
      const leadDirX = mirror ? -1 : 1;
      const nodeCount = nodes.length;
      const baseLabelW = isCompact ? 96 : 136;
      const baseLabelH = isCompact ? 26 : 34;
      const minY = 34;
      const maxY = Math.max(minY + 12, ch - 52);

      const projectWarp = (
        rawX: number,
        rawY: number,
        parallaxShiftX: number,
        leadX = 0,
        leadY = 0
      ): [number, number] => {
        const nx = mirror ? 1 - rawX : rawX;
        const bx = cropOffX + nx * renderW;
        const by = cropOffY + rawY * renderH;
        const fx = cw * 0.5 + (bx - cw * 0.5) * z + eyeShiftX + parallaxShiftX + leadX;
        const fy = ch * 0.5 + (by - ch * 0.5) * z + leadY;
        return warpBarrelPx(fx, fy, cw, ch, distK);
      };

      // AR stereo horizon ticks around reticle
      const hTickL = horizonTickLRef.current;
      const hTickR = horizonTickRRef.current;
      if (hTickL && hTickR) {
        if (reticleOn && (isCompact || Math.abs(gyroRoll) > 1.2)) {
          const retX = cw * 0.5 + (stereoSign !== 0 ? stereoSign * convBase : 0);
          const retY = clamp(ch * 0.5 + gyroPitch, ch * 0.25, ch * 0.75);
          const rRad = gyroRoll * DEG2RAD;
          const cosR = Math.cos(rRad);
          const sinR = Math.sin(rRad);
          const innerR = isCompact ? 18 : 24;
          const outerR = isCompact ? 26 : 34;
          const hKey = `${retX.toFixed(0)},${retY.toFixed(0)},${gyroRoll.toFixed(1)}`;
          if (hKey !== lastHorizonKey) {
            lastHorizonKey = hKey;
            hTickL.setAttribute("x1", (retX - cosR * outerR).toFixed(1));
            hTickL.setAttribute("y1", (retY - sinR * outerR).toFixed(1));
            hTickL.setAttribute("x2", (retX - cosR * innerR).toFixed(1));
            hTickL.setAttribute("y2", (retY - sinR * innerR).toFixed(1));
            hTickR.setAttribute("x1", (retX + cosR * innerR).toFixed(1));
            hTickR.setAttribute("y1", (retY + sinR * innerR).toFixed(1));
            hTickR.setAttribute("x2", (retX + cosR * outerR).toFixed(1));
            hTickR.setAttribute("y2", (retY + sinR * outerR).toFixed(1));
            hTickL.style.opacity = "0.65";
            hTickR.style.opacity = "0.65";
          }
        } else if (lastHorizonKey !== "") {
          lastHorizonKey = "";
          hTickL.style.opacity = "0";
          hTickR.style.opacity = "0";
        }
      }

      // 1) Room Spatial Voice Pins locked to camera ego-motion + 3D perspective
      pinVisible.fill(0);
      for (let i = 0; i < MAX_PINS; i++) {
        const el = pinElsRef.current[i];
        if (!el) continue;
        if (!pinsOn || i >= pins.length) {
          if (lastPinOpacities[i] !== "0") {
            lastPinOpacities[i] = "0";
            el.style.opacity = "0";
          }
          if (lastPinPtrs[i] !== "none") {
            lastPinPtrs[i] = "none";
            el.style.pointerEvents = "none";
          }
          continue;
        }
        const pin = pins[i];
        const rawX = pin.x + (cumShiftX - pin.baseCumX);
        const rawY = pin.y + (cumShiftY - pin.baseCumY);
        const pShift =
          stereoSign !== 0
            ? stereoSign * (convBase + (pin.depth - 0.35) * 18 * depthMult)
            : convBase;
        const [px, py] = projectWarp(rawX, rawY, pShift);
        const inView = px > -40 && px < cw + 40 && py > -40 && py < ch + 40;
        if (!inView) {
          if (lastPinOpacities[i] !== "0") {
            lastPinOpacities[i] = "0";
            el.style.opacity = "0";
          }
          if (lastPinPtrs[i] !== "none") {
            lastPinPtrs[i] = "none";
            el.style.pointerEvents = "none";
          }
          continue;
        }
        pinVisible[i] = 1;
        pinPosX[i] = px;
        pinPosY[i] = py;
        const pScale = 0.78 + pin.depth * 0.48;
        const pZ = (pin.depth - 0.45) * 120;
        const cssRx = clamp(
          (pin.tiltX + (pin.plane === "floor" || pin.plane === "table" ? floorOff : 0)) * 0.45,
          -30,
          30
        );
        const cssRy = clamp((mirror ? -pin.tiltY : pin.tiltY) * 0.45, -30, 30);
        const pinT = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, ${pZ.toFixed(
          1
        )}px) translate(-50%, -50%) rotateX(${cssRx.toFixed(1)}deg) rotateY(${cssRy.toFixed(
          1
        )}deg) rotateZ(${gyroRoll.toFixed(1)}deg) scale(${pScale.toFixed(3)})`;
        if (pinT !== lastPinTransforms[i]) {
          lastPinTransforms[i] = pinT;
          el.style.transform = pinT;
        }
        const pinOp = (0.72 + pin.depth * 0.27).toFixed(2);
        if (lastPinOpacities[i] !== pinOp) {
          lastPinOpacities[i] = pinOp;
          el.style.opacity = pinOp;
        }
        const ptr = isCompact ? "none" : "auto";
        if (lastPinPtrs[i] !== ptr) {
          lastPinPtrs[i] = ptr;
          el.style.pointerEvents = ptr;
        }
      }

      // 2) Spatial 3D Object/Person/Action Nodes
      slotActiveFlag.fill(0);
      let validActive = 0;
      for (let s = 0; s < nodeCount; s++) {
        const tr = tracker.getSlotSnapshot(s);
        if (!tr) continue;

        const node = nodes[s];
        const isNewBinding = node.boundId !== tr.id;
        const dEst = isNewBinding ? tr.depth : node.smoothDepth;
        const stereoDepthShiftInit =
          stereoSign !== 0
            ? stereoSign * (convBase + (dEst - 0.35) * 18 * depthMult)
            : convBase;
        const objSpeedInit = Math.hypot(tr.vx, tr.vy);
        const leadSecInit =
          objSpeedInit > 0.08
            ? VELOCITY_LEAD_BASE_SEC +
              clamp((objSpeedInit - 0.08) / 0.65, 0, 1) * VELOCITY_LEAD_BOOST_SEC
            : 0;
        const leadPxX = clamp(tr.vx * leadSecInit * renderW * z * leadDirX, -20, 20);
        const leadPxY = clamp(tr.vy * leadSecInit * renderH * z, -20, 20);
        const rawCx =
          tr.kind === "action"
            ? tr.segCx
            : tr.kind === "person"
              ? tr.cx * 0.65 + tr.segCx * 0.35
              : tr.cx;
        const rawCy =
          tr.kind === "action"
            ? tr.segCy
            : tr.kind === "person"
              ? tr.cy * 0.65 + tr.segCy * 0.35
              : tr.cy;

        const [rawScreenX, rawScreenY] = projectWarp(
          rawCx,
          rawCy,
          stereoDepthShiftInit,
          leadPxX,
          leadPxY
        );
        if (rawScreenX < -10 || rawScreenX > cw + 10 || rawScreenY < -10 || rawScreenY > ch + 10) {
          continue;
        }

        slotActiveFlag[s] = 1;
        const stationaryObj =
          shakeLevel < 0.08 && Math.hypot(tr.vx, tr.vy) < 0.015 && tr.motionEnergy < 0.08;

        const isHorizPlane = tr.plane === "floor" || tr.plane === "table";
        const adjTiltX = clamp(
          tr.tiltX + (isHorizPlane ? floorOff : tr.plane === "ceiling" ? -floorOff : 0),
          -62,
          62
        );

        if (isNewBinding) {
          node.smoothDepth = tr.depth;
          node.smoothTiltX = adjTiltX;
          node.smoothTiltY = tr.tiltY;
          node.smoothRoll = tr.roll;
        } else {
          if (Math.abs(tr.depth - node.smoothDepth) > 0.025) {
            node.smoothDepth += (tr.depth - node.smoothDepth) * 0.16;
          }
          if (Math.abs(adjTiltX - node.smoothTiltX) > 1.6) {
            node.smoothTiltX += (adjTiltX - node.smoothTiltX) * 0.16;
          }
          if (Math.abs(tr.tiltY - node.smoothTiltY) > 1.6) {
            node.smoothTiltY += (tr.tiltY - node.smoothTiltY) * 0.16;
          }
          if (Math.abs(tr.roll - node.smoothRoll) > 1.6) {
            node.smoothRoll += (tr.roll - node.smoothRoll) * 0.16;
          }
        }

        const stereoDepthShift =
          stereoSign !== 0
            ? stereoSign * (convBase + (node.smoothDepth - 0.35) * 18 * depthMult)
            : convBase;

        const [warpAnchorX, warpAnchorY] = projectWarp(
          rawCx,
          rawCy,
          stereoDepthShift,
          leadPxX,
          leadPxY
        );
        const targetX = clamp(warpAnchorX, 10, cw - 14);
        const targetY = clamp(warpAnchorY, minY, maxY);

        node.kind = tr.kind;
        node.boxW = tr.w * renderW * z;
        node.boxH = tr.h * renderH * z;
        node.occluded = tr.occluded;

        // Depth-scaled spatial scale curve + subtle gaze spotlight
        const gazeBoost = gazeFocusedNodeId === tr.id ? 1.1 : tr.isAiAnnotation ? 1.06 : 1;
        const targetScale = clamp(
          (0.76 + Math.pow(node.smoothDepth, 1.0) * 0.48) * gazeBoost,
          0.72,
          1.34
        );

        if (isNewBinding || !node.hasFilter) {
          node.boundId = tr.id;
          node.enteredAtMs = nowMs;
          node.smoothOpacity = 0;
          node.hasFilter = true;
          node.xPrev = targetX;
          node.yPrev = targetY;
          node.dxPrev = 0;
          node.dyPrev = 0;
          node.lastFilterMs = nowMs;
          node.smoothX = targetX;
          node.smoothY = targetY;
          node.labelX = clamp(targetX + 18, 12, cw - baseLabelW * targetScale);
          node.labelY = clamp(targetY - (isCompact ? 16 : 22), minY, maxY);
          node.smoothScale = targetScale;
          node.contentWrap.classList.remove("spatial-label-inner-enter");
          // Restart entrance pop animation cleanly on newly bound tracks
          void node.contentWrap.offsetWidth;
          node.contentWrap.classList.add("spatial-label-inner-enter");
        } else {
          const dtSec = clamp((nowMs - node.lastFilterMs) / 1000, 0.004, 0.08);
          node.lastFilterMs = nowMs;
          const rawDist = Math.hypot(targetX - node.smoothX, targetY - node.smoothY);
          if (stationaryObj && rawDist < 2.2) {
            node.xPrev = node.smoothX;
            node.yPrev = node.smoothY;
            node.dxPrev = 0;
            node.dyPrev = 0;
          } else {
            const objDyn = clamp(
              Math.max(tr.motionEnergy * 0.6, (Math.hypot(tr.vx, tr.vy) - 0.05) / 0.4),
              0,
              1
            );
            const dyn = Math.max(shakeLevel * 0.85, objDyn);
            const prevDist = Math.hypot(targetX - node.xPrev, targetY - node.yPrev);
            if (prevDist > 90) {
              node.xPrev = targetX;
              node.yPrev = targetY;
              node.smoothX = targetX;
              node.smoothY = targetY;
            } else {
              const minCutoff = EURO_MIN_CUTOFF + dyn * 7.0;
              const beta = EURO_BETA + dyn * 0.22;
              const dAlpha = euroAlpha(EURO_D_CUTOFF, dtSec);
              const fDx = dAlpha * ((targetX - node.xPrev) / dtSec) + (1 - dAlpha) * node.dxPrev;
              const fDy = dAlpha * ((targetY - node.yPrev) / dtSec) + (1 - dAlpha) * node.dyPrev;
              node.dxPrev = fDx;
              node.dyPrev = fDy;
              const aX = euroAlpha(minCutoff + beta * Math.abs(fDx), dtSec);
              const aY = euroAlpha(minCutoff + beta * Math.abs(fDy), dtSec);
              node.xPrev = aX * targetX + (1 - aX) * node.xPrev;
              node.yPrev = aY * targetY + (1 - aY) * node.yPrev;
              node.smoothX = node.xPrev;
              node.smoothY = node.yPrev;
            }
          }
          if (Math.abs(targetScale - node.smoothScale) >= 0.015) {
            node.smoothScale += (targetScale - node.smoothScale) * 0.18;
          }
        }

        // Update cached DOM strings only when text actually changes
        if (tr.label !== node.lastTitle) {
          node.lastTitle = tr.label;
          node.title.textContent = tr.label;
        }
        const distText = estimateDisplayDistance(node.smoothDepth, tr.distance);
        if (distText !== node.lastDist) {
          node.lastDist = distText;
          node.distBadge.textContent = distText;
        }

        let subParts = "";
        const realDesc = (tr.customNotes || tr.detail || "").trim();
        if (tr.kind === "person") {
          const normName = tr.label.trim().toLowerCase().replace(/ё/g, "е");
          const profile = peopleLookupRef.current.get(normName);
          if (profile) {
            const memText = [profile.role, profile.notes].filter(Boolean).join(" · ").slice(0, 48);
            if (memText) subParts = memText;
          }
        }
        if (realDesc) {
          subParts = subParts ? `${subParts} · ${realDesc}` : realDesc;
        }
        if (tr.action) {
          subParts = subParts ? `${tr.action} · ${subParts}` : tr.action;
        }
        if (!subParts && tr.kind === "object" && !tr.isAiAnnotation) {
          const planeHint = PLANE_LABELS[tr.plane];
          if (planeHint) subParts = planeHint;
        }
        if (subParts !== node.lastDetail) {
          node.lastDetail = subParts;
          node.detail.textContent = subParts;
          node.detail.style.display = subParts ? "block" : "none";
        }
        const nextOcr = tr.ocrText ? tr.ocrText.trim() : "";
        if (nextOcr !== node.lastOcrText) {
          node.lastOcrText = nextOcr;
          node.ocrLine.textContent = nextOcr;
          node.ocrLine.style.display = nextOcr ? "block" : "none";
        }

        depthOrder[validActive++] = s;
      }

      // Sort near-to-far for collision placement & Z-layering
      for (let i = 1; i < validActive; i++) {
        const keyS = depthOrder[i];
        const keyDepth = nodes[keyS].smoothDepth;
        let j = i - 1;
        while (j >= 0 && nodes[depthOrder[j]].smoothDepth < keyDepth) {
          depthOrder[j + 1] = depthOrder[j];
          j--;
        }
        depthOrder[j + 1] = keyS;
      }

      let placedCount = 0;
      const liftY = isCompact ? 16 : 22;
      for (let k = 0; k < validActive; k++) {
        const s = depthOrder[k];
        const node = nodes[s];
        const tr = tracker.getSlotSnapshot(s);
        if (!tr) continue;

        const estLabelW = baseLabelW * node.smoothScale;
        const estLabelH = baseLabelH * node.smoothScale;
        const halfH = estLabelH * 0.5;
        const maxLabelX = Math.max(12, cw - estLabelW - 8);

        // Elevated architectural floating plaque (slightly above & right of anchor for natural AR tether)
        let chosenX = clamp(node.smoothX + 18, 8, maxLabelX);
        let chosenY = clamp(node.smoothY - liftY, minY, maxY);

        if (placedCount > 0 || node.occluded) {
          const offsetsX = [
            18,
            -(estLabelW + 16),
            18,
            -(estLabelW + 16),
            18,
            -(estLabelW + 16),
          ];
          const offsetsY = [
            -liftY,
            -liftY,
            liftY,
            liftY,
            -(estLabelH + liftY + 8),
            estLabelH + liftY + 8,
          ];
          let bestScore = Infinity;
          for (let c = 0; c < offsetsX.length; c++) {
            const tx = clamp(node.smoothX + offsetsX[c], 8, maxLabelX);
            const ty = clamp(node.smoothY + offsetsY[c], minY, maxY);
            const rx1 = tx - 4;
            const ry1 = ty - halfH - 2;
            const rx2 = tx + estLabelW;
            const ry2 = ty + halfH + 2;

            let hitsLabel = false;
            for (let p = 0; p < placedCount; p++) {
              if (rectsOverlap(rx1, ry1, rx2, ry2, placedRects[p])) {
                hitsLabel = true;
                break;
              }
            }
            const penalty =
              (hitsLabel ? 1000 : 0) +
              c * 12 +
              Math.hypot(tx - (node.smoothX + 18), ty - (node.smoothY - liftY)) * 0.18;
            if (penalty < bestScore) {
              bestScore = penalty;
              chosenX = tx;
              chosenY = ty;
              if (!hitsLabel) break;
            }
          }
        }

        if (placedCount < placedRects.length) {
          placedRects[placedCount].x1 = chosenX - 4;
          placedRects[placedCount].y1 = chosenY - halfH - 2;
          placedRects[placedCount].x2 = chosenX + estLabelW;
          placedRects[placedCount].y2 = chosenY + halfH + 2;
          placedCount++;
        }

        const dispToTarget = Math.hypot(chosenX - node.labelX, chosenY - node.labelY);
        if (dispToTarget > 110) {
          node.labelX = chosenX;
          node.labelY = chosenY;
        } else if (dispToTarget >= 1.8) {
          const layoutLerp = Math.hypot(tr.vx, tr.vy) > 0.12 || shakeLevel > 0.2 ? 0.52 : 0.28;
          node.labelX += (chosenX - node.labelX) * layoutLerp;
          node.labelY += (chosenY - node.labelY) * layoutLerp;
        }

        // Depth-weighted parallax & stereo pop-out for unmistakable 3D spatial depth illusion
        const depthFactor = node.smoothDepth - 0.42;
        const pOffX = smoothParallaxX * depthFactor * 0.85;
        const pOffY = smoothParallaxY * depthFactor * 0.85;
        const zOffsetPx = depthFactor * 180;
        const labelExtraZ = zOffsetPx + 38;
        const labelStereoPop = stereoSign !== 0 ? stereoSign * 3.5 * depthMult : 0;

        const depthFade = 0.62 + Math.pow(node.smoothDepth, 0.85) * 0.38;
        const occFactor = node.occluded ? 0.78 : 1.0;
        const gazeAlpha = gazeFocusedNodeId === tr.id || tr.isAiAnnotation ? 1.0 : 0.98;
        const enterT = clamp((nowMs - node.enteredAtMs) / 280, 0, 1);
        const enterEase = 1 - Math.pow(1 - enterT, 3);
        const targetOpacity = clamp(
          (tr.confidence - 0.12) * 1.5 * depthFade * occFactor * enterEase,
          0,
          gazeAlpha
        );
        node.smoothOpacity += (targetOpacity - node.smoothOpacity) * 0.28;

        const zStr = String(12 + Math.round(node.smoothDepth * 28));
        if (zStr !== node.lastZIndex) {
          node.lastZIndex = zStr;
          node.anchorRoot.style.zIndex = zStr;
          node.labelRoot.style.zIndex = String(16 + Math.round(node.smoothDepth * 28));
        }

        const canTapLabel = Boolean(!isCompact && onEditLabelRef.current);
        const accentHex = tr.isAiAnnotation
          ? tr.highlightColor === "amber"
            ? "#fbbf24"
            : tr.highlightColor === "rose"
              ? "#fb7185"
              : tr.highlightColor === "violet"
                ? "#c084fc"
                : tr.highlightColor === "emerald"
                  ? "#34d399"
                  : "#38bdf8"
          : node.kind === "person"
            ? "#34d399"
            : node.kind === "action"
              ? "#fbbf24"
              : node.occluded
                ? "#7dd3fc"
                : "#38bdf8";
        const pulseAnchor = Boolean(tr.isAiAnnotation || tr.isSelected);
        const kindKey = `${node.kind}:${node.occluded ? 1 : 0}:${canTapLabel ? 1 : 0}:${tr.isAiAnnotation ? 1 : 0}:${pulseAnchor ? 1 : 0}:${accentHex}`;
        if (kindKey !== node.lastKindStyle) {
          node.lastKindStyle = kindKey;
          node.labelRoot.className = `${
            canTapLabel ? "pointer-events-auto cursor-pointer" : "pointer-events-none"
          } absolute top-0 left-0 will-change-transform origin-left spatial-label-pulsing flex items-stretch overflow-hidden ${
            tr.isAiAnnotation
              ? "hud-spatial-plate-ai"
              : node.occluded
                ? "hud-spatial-plate-occ"
                : "hud-spatial-plate"
          }`;
          node.labelRoot.style.pointerEvents = canTapLabel ? "auto" : "none";
          node.labelRoot.style.borderColor = tr.isAiAnnotation ? `${accentHex}99` : "";
          node.accentBar.style.background = accentHex;
          node.anchorCore.style.background = tr.isAiAnnotation || node.kind !== "object" ? accentHex : "#ffffff";
          node.surfaceRing.style.borderColor = `${accentHex}d9`;
          node.tetherLine.setAttribute("stroke", `${accentHex}eb`);
          node.anchorPulse.style.borderColor = `${accentHex}eb`;
          node.anchorPulse.style.display = pulseAnchor ? "block" : "none";
        }

        const rawTiltX = node.smoothTiltX;
        const rawTiltY = mirror ? -node.smoothTiltY : node.smoothTiltY;
        const rawRoll = (mirror ? -node.smoothRoll : node.smoothRoll) + gyroRoll * 0.4;

        // Grounded 3D anchor transform (sits on surface plane with real perspective ellipse)
        const ax = node.smoothX + pOffX * 0.45;
        const ay = node.smoothY + pOffY * 0.45;
        const nextAnchorTransform = `translate3d(${Math.round(ax)}px, ${Math.round(
          ay
        )}px, ${Math.round(zOffsetPx)}px)`;
        if (nextAnchorTransform !== node.lastAnchorTransform) {
          node.lastAnchorTransform = nextAnchorTransform;
          node.anchorRoot.style.transform = nextAnchorTransform;
        }

        // Surface perspective ring tilt (creates realistic surface grounding on floor/table/wall)
        const discTiltX =
          tr.plane === "floor" || tr.plane === "table"
            ? clamp(62 + rawTiltX * 0.25, 48, 76)
            : tr.plane === "ceiling"
              ? -64
              : clamp(22 + Math.abs(rawTiltX) * 0.4, 15, 58);
        const discTiltY = clamp(rawTiltY * 0.45, -36, 36);
        const ringScale = 0.8 + node.smoothDepth * 0.55;
        const nextRingT = `rotateX(${discTiltX.toFixed(0)}deg) rotateY(${discTiltY.toFixed(
          0
        )}deg) scale(${ringScale.toFixed(2)})`;
        if (nextRingT !== node.lastRingTransform) {
          node.lastRingTransform = nextRingT;
          node.surfaceRing.style.transform = nextRingT;
        }

        const shadowScaleX = ringScale * 1.15;
        const shadowScaleY = ringScale * 0.55;
        const nextShadowT = `translate3d(0px, ${(isCompact ? 4 : 6).toFixed(
          0
        )}px, -4px) scale(${shadowScaleX.toFixed(2)}, ${shadowScaleY.toFixed(2)})`;
        if (nextShadowT !== node.lastShadowTransform) {
          node.lastShadowTransform = nextShadowT;
          node.anchorShadow.style.transform = nextShadowT;
        }

        // Elevated 3D Spatial Plaque (tilted gently into perspective + Z-depth + parallax)
        const pxFinal = node.labelX + pOffX + labelStereoPop;
        const pyFinal = node.labelY - baseLabelH * 0.5 + pOffY;
        const cssRx = clamp(rawTiltX * 0.28 + gyroPitch * 0.14, -22, 22);
        const cssRy = clamp(rawTiltY * 0.36 + (node.smoothX / cw - 0.5) * -14, -26, 26);
        const cssRz = clamp(rawRoll * 0.28, -14, 14);
        const nextLabelTransform = `translate3d(${Math.round(pxFinal)}px, ${Math.round(
          pyFinal
        )}px, ${Math.round(labelExtraZ)}px) rotateX(${Math.round(
          cssRx
        )}deg) rotateY(${Math.round(cssRy)}deg) rotateZ(${Math.round(
          cssRz
        )}deg) scale(${node.smoothScale.toFixed(2)})`;
        if (nextLabelTransform !== node.lastLabelTransform) {
          node.lastLabelTransform = nextLabelTransform;
          node.labelRoot.style.transform = nextLabelTransform;
        }

        const nextOpacity = node.smoothOpacity.toFixed(2);
        if (nextOpacity !== node.lastOpacity) {
          node.lastOpacity = nextOpacity;
          node.anchorRoot.style.opacity = nextOpacity;
          node.labelRoot.style.opacity = nextOpacity;
        }

        // Architectural 2-segment angled holographic stem connecting anchor dot to plaque edge
        const isRight = pxFinal >= ax;
        const endX = isRight ? pxFinal : pxFinal + estLabelW * 0.92;
        const endY = pyFinal + estLabelH * 0.45;
        const elbowX = ax + (endX - ax) * 0.34;
        const elbowY = endY;
        const dash = node.occluded ? "2.5 3" : "none";
        const pathD = `M${ax.toFixed(1)},${ay.toFixed(1)} L${elbowX.toFixed(1)},${elbowY.toFixed(
          1
        )} L${endX.toFixed(1)},${endY.toFixed(1)}`;
        const tState = `${pathD}|${dash}|${nextOpacity}`;
        if (tState !== node.lastTetherState) {
          node.lastTetherState = tState;
          node.tetherHalo.setAttribute("d", pathD);
          node.tetherLine.setAttribute("d", pathD);
          node.tetherHalo.setAttribute("stroke-dasharray", dash);
          node.tetherLine.setAttribute("stroke-dasharray", dash);
          node.tetherHalo.style.opacity = (node.smoothOpacity * 0.68).toFixed(2);
          node.tetherLine.style.opacity = (node.smoothOpacity * 0.88).toFixed(2);
        }

        // Live segmentation contour, AI spatial bounding frame, and corner brackets in stream
        if (
          tr.isSelected ||
          tr.isSegmented ||
          tr.isAiAnnotation ||
          (tr.polygon && tr.polygon.length >= 3)
        ) {
          const stereoDepthShift =
            stereoSign !== 0
              ? stereoSign * (convBase + (node.smoothDepth - 0.35) * 18 * depthMult)
              : convBase;
          const objSpeed = Math.hypot(tr.vx, tr.vy);
          const leadSec =
            objSpeed > 0.08
              ? VELOCITY_LEAD_BASE_SEC +
                clamp((objSpeed - 0.08) / 0.65, 0, 1) * VELOCITY_LEAD_BOOST_SEC
              : 0;
          const leadPxX = clamp(tr.vx * leadSec * renderW * z * leadDirX, -20, 20);
          const leadPxY = clamp(tr.vy * leadSec * renderH * z, -20, 20);
          const strokeCol =
            tr.highlightColor === "cyan"
              ? "#22d3ee"
              : tr.highlightColor === "amber"
                ? "#fbbf24"
                : tr.highlightColor === "rose"
                  ? "#fb7185"
                  : tr.highlightColor === "violet"
                    ? "#c084fc"
                    : "#34d399";
          const fillCol =
            tr.highlightColor === "cyan"
              ? "rgba(34,211,238,0.14)"
              : tr.highlightColor === "amber"
                ? "rgba(251,191,36,0.16)"
                : tr.highlightColor === "rose"
                  ? "rgba(251,113,133,0.15)"
                  : tr.highlightColor === "violet"
                    ? "rgba(192,132,252,0.15)"
                    : "rgba(52,211,153,0.15)";

          const [bLeft, bTop] = projectWarp(
            tr.cx - tr.w * 0.5,
            tr.cy - tr.h * 0.5,
            stereoDepthShift,
            leadPxX,
            leadPxY
          );
          const [bRight, bBottom] = projectWarp(
            tr.cx + tr.w * 0.5,
            tr.cy + tr.h * 0.5,
            stereoDepthShift,
            leadPxX,
            leadPxY
          );
          const rX = Math.min(bLeft, bRight);
          const rY = Math.min(bTop, bBottom);
          const rW = Math.max(16, Math.abs(bRight - bLeft));
          const rH = Math.max(16, Math.abs(bBottom - bTop));

          let segD = "";
          if (tr.polygon && tr.polygon.length >= 3 && tr.isSegmented) {
            const polyCoords = tr.polygon.map(([px, py]) => {
              const [sx, sy] = projectWarp(px, py, stereoDepthShift, leadPxX, leadPxY);
              return `${sx.toFixed(1)},${sy.toFixed(1)}`;
            });
            segD = `M${polyCoords.join(" L")} Z`;
          } else {
            const cr = Math.min(8, rW * 0.14, rH * 0.14);
            segD = `M${(rX + cr).toFixed(1)},${rY.toFixed(1)} h${(rW - 2 * cr).toFixed(1)} a${cr},${cr} 0 0 1 ${cr},${cr} v${(rH - 2 * cr).toFixed(1)} a${cr},${cr} 0 0 1 -${cr},${cr} h-${(rW - 2 * cr).toFixed(1)} a${cr},${cr} 0 0 1 -${cr},-${cr} v-${(rH - 2 * cr).toFixed(1)} a${cr},${cr} 0 0 1 ${cr},-${cr} Z`;
          }

          // Crisp architectural corner brackets [  ] around highlighted/AI target
          const brk = Math.max(8, Math.min(24, Math.min(rW, rH) * 0.24));
          const cornerD =
            `M${rX.toFixed(1)},${(rY + brk).toFixed(1)} L${rX.toFixed(1)},${rY.toFixed(1)} L${(rX + brk).toFixed(1)},${rY.toFixed(1)} ` +
            `M${(rX + rW - brk).toFixed(1)},${rY.toFixed(1)} L${(rX + rW).toFixed(1)},${rY.toFixed(1)} L${(rX + rW).toFixed(1)},${(rY + brk).toFixed(1)} ` +
            `M${(rX + rW).toFixed(1)},${(rY + rH - brk).toFixed(1)} L${(rX + rW).toFixed(1)},${(rY + rH).toFixed(1)} L${(rX + rW - brk).toFixed(1)},${(rY + rH).toFixed(1)} ` +
            `M${(rX + brk).toFixed(1)},${(rY + rH).toFixed(1)} L${rX.toFixed(1)},${(rY + rH).toFixed(1)} L${rX.toFixed(1)},${(rY + rH - brk).toFixed(1)}`;

          const segState = `${segD}|${cornerD}|${strokeCol}|${tr.isSegmented ? 1 : 0}|${tr.isAiAnnotation ? 1 : 0}`;
          if (segState !== node.lastSegState) {
            node.lastSegState = segState;
            node.segPath.setAttribute("d", segD);
            node.segPath.setAttribute("fill", fillCol);
            node.segPath.setAttribute("stroke", strokeCol);
            node.segPath.setAttribute("stroke-width", tr.isSegmented ? "2.0" : "1.1");
            node.segPath.setAttribute("stroke-opacity", tr.isSegmented ? "0.95" : "0.52");
            node.segPath.setAttribute("stroke-dasharray", tr.isSegmented ? "6,4" : "none");
            node.segPath.style.opacity = Math.max(0.75, node.smoothOpacity).toFixed(2);

            node.cornerPath.setAttribute("d", cornerD);
            node.cornerPath.setAttribute("stroke", strokeCol);
            node.cornerPath.setAttribute("stroke-width", tr.isAiAnnotation ? "2.6" : "2.0");
            node.cornerPath.style.opacity = Math.max(0.88, node.smoothOpacity).toFixed(2);
          }
        } else if (node.lastSegState !== "hidden") {
          node.lastSegState = "hidden";
          node.segPath.style.opacity = "0";
          node.cornerPath.style.opacity = "0";
        }
      }

      for (let i = 0; i < nodeCount; i++) {
        if (slotActiveFlag[i]) continue;
        fadeSlotNode(nodes[i]);
      }

      // 3) Hands-free Gaze-Focus Dwell: aim center reticle at a room pin or tracked object
      const gRing = gazeRingRef.current;
      if (gRing) {
        if (gazeOn && reticleOn) {
          const retX = cw * 0.5 + (stereoSign !== 0 ? stereoSign * convBase : 0);
          const retY = ch * 0.5;
          const dwellRadius = isCompact ? 38 : 48;
          let hitKey = "";
          let hitPinIdx = -1;
          let hitTrackId = -1;
          let bestDist = dwellRadius;

          if (pinsOn) {
            for (let i = 0; i < pins.length && i < MAX_PINS; i++) {
              if (!pinVisible[i]) continue;
              const d = Math.hypot(pinPosX[i] - retX, pinPosY[i] - retY);
              if (d < bestDist) {
                bestDist = d;
                hitPinIdx = i;
                hitKey = `pin:${pins[i].id}`;
              }
            }
          }

          if (hitPinIdx < 0) {
            for (let k = 0; k < validActive; k++) {
              const s = depthOrder[k];
              const node = nodes[s];
              const d = Math.hypot(node.smoothX - retX, node.smoothY - retY);
              if (d < bestDist) {
                bestDist = d;
                hitTrackId = node.boundId;
                hitKey = `obj:${node.boundId}`;
              }
            }
          }

          if (hitKey) {
            if (hitKey !== gazeTargetKey) {
              gazeTargetKey = hitKey;
              gazeStartMs = nowMs;
              gazeFocusedNodeId = -1;
            }
            const dwellDuration = hitPinIdx >= 0 ? 1000 : 520;
            const elapsed = nowMs - gazeStartMs;
            const prog = clamp(elapsed / dwellDuration, 0, 1);
            const gR = isCompact ? 15 : 19;
            const gCirc = 2 * Math.PI * gR;
            const offset = gCirc * (1 - prog);
            const ringKey = `${retX.toFixed(0)},${retY.toFixed(0)},${prog.toFixed(2)}`;
            if (ringKey !== lastGazeRingKey) {
              lastGazeRingKey = ringKey;
              gRing.setAttribute("cx", retX.toFixed(1));
              gRing.setAttribute("cy", retY.toFixed(1));
              gRing.setAttribute("stroke-dashoffset", offset.toFixed(2));
              gRing.style.opacity = "0.92";
            }

            if (prog >= 1) {
              if (hitPinIdx >= 0) {
                const pin = pins[hitPinIdx];
                const cdUntil = pinCooldownUntil.get(pin.id) ?? 0;
                if (nowMs >= cdUntil) {
                  pinCooldownUntil.set(pin.id, nowMs + 4500);
                  gazeStartMs = nowMs + 800;
                  if (stereoSign >= 0) {
                    onPlayPinRef.current?.(pin);
                  }
                }
              } else if (hitTrackId >= 0) {
                gazeFocusedNodeId = hitTrackId;
              }
            }
          } else {
            gazeTargetKey = "";
            gazeFocusedNodeId = -1;
            if (lastGazeRingKey !== "") {
              lastGazeRingKey = "";
              gRing.style.opacity = "0";
            }
          }
        } else {
          gazeTargetKey = "";
          gazeFocusedNodeId = -1;
          if (lastGazeRingKey !== "") {
            lastGazeRingKey = "";
            gRing.style.opacity = "0";
          }
        }
      }
    };

    const unsub = trackerRef.current?.addSlotListener(() => {
      renderScene(performance.now(), false);
    });
    const tick = (nowMs: number) => {
      renderScene(nowMs, true);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      unsub?.();
      window.cancelAnimationFrame(rafId);
    };
  }, [trackerRef]);

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-0 overflow-hidden z-[5] hud-spatial-stage"
      style={{ contain: "layout style" }}
      aria-hidden="true"
    >
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className="pointer-events-none absolute left-0 top-0 w-[2px] h-[2px] opacity-[0.001]"
        aria-hidden="true"
      />

      {/* Spatial Room Voice Pins locked to 3D room ego-motion */}
      {roomPins.slice(0, MAX_PINS).map((pin, idx) => (
        <div
          key={pin.id}
          ref={(el) => {
            pinElsRef.current[idx] = el;
          }}
          className="absolute top-0 left-0 will-change-transform flex items-center gap-1.5 opacity-0 hud-spatial-plate px-2 py-1 z-30"
          style={{ transform: "translate3d(-200px, -200px, 0)" }}
        >
          <span
            className="inline-block w-2 h-2 rotate-45 bg-emerald-400 shrink-0"
            aria-hidden="true"
          />
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onPlayPin?.(pin);
            }}
            className="flex flex-col items-start text-left leading-none whitespace-nowrap cursor-pointer"
            title={pin.audioUrl ? "Воспроизвести заметку" : pin.transcript}
          >
            <span
              className={`font-sans font-bold text-white ${
                compact ? "text-[8.5px]" : "text-[11px]"
              }`}
            >
              {pin.audioUrl ? `▸ ${pin.label}` : pin.label}
            </span>
            {pin.transcript && (
              <span
                className={`font-mono font-medium text-white/75 max-w-[140px] truncate ${
                  compact ? "text-[7px]" : "text-[9px]"
                }`}
              >
                {pin.transcript}
              </span>
            )}
          </button>
          {!compact && onRemovePin && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemovePin(pin.id);
              }}
              className="ml-0.5 text-[11px] font-bold text-white/60 hover:text-white cursor-pointer leading-none px-1"
              aria-label="Удалить заметку"
              title="Удалить заметку"
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
