import { useEffect, useRef, type MutableRefObject } from "react";
import type {
  FaceLandmark,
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
  onPlayPin?: (pin: AnchoredRoomPin) => void;
  onRemovePin?: (pinId: string) => void;
}

const MAX_NODES = 15;
const MAX_FACES = 4;
const MAX_PINS = 12;
const TWO_PI = Math.PI * 2;
const DEG2RAD = Math.PI / 180;
const SVG_NS = "http://www.w3.org/2000/svg";

// Zero-lag tuned One Euro Filter + short forward velocity extrapolation
const EURO_MIN_CUTOFF = 2.6;
const EURO_BETA = 0.14;
const EURO_D_CUTOFF = 1.2;
const VELOCITY_LEAD_SEC = 0.032;

const PLANE_LABELS: Record<PlaneKind, string> = {
  wall: "стена",
  floor: "пол",
  table: "стол",
  ceiling: "потолок",
  angled: "угол",
  front: "",
};

// Canonical 3D anatomical face mesh (33 vertices: +z out toward viewer, -y up, +y down)
// Inter-ocular span: |0.38 - (-0.38)| = 0.76 units; face height chin-forehead ≈ 2.12 units.
const FACE_VERTS_3D: ReadonlyArray<readonly [number, number, number]> = [
  [0.0, -1.04, 0.14], // 0: forehead center
  [-0.56, -0.90, -0.05], // 1: forehead left
  [0.56, -0.90, -0.05], // 2: forehead right
  [-0.86, -0.44, -0.34], // 3: temple left
  [0.86, -0.44, -0.34], // 4: temple right
  [-0.88, 0.10, -0.22], // 5: cheekbone left
  [0.88, 0.10, -0.22], // 6: cheekbone right
  [-0.66, 0.64, -0.22], // 7: jaw left
  [0.66, 0.64, -0.22], // 8: jaw right
  [0.0, 1.04, 0.14], // 9: chin
  [0.0, -0.42, 0.34], // 10: glabella
  [-0.64, -0.46, 0.14], // 11: brow left outer
  [-0.38, -0.54, 0.28], // 12: brow left peak
  [-0.18, -0.46, 0.32], // 13: brow left inner
  [0.18, -0.46, 0.32], // 14: brow right inner
  [0.38, -0.54, 0.28], // 15: brow right peak
  [0.64, -0.46, 0.14], // 16: brow right outer
  [-0.56, -0.22, 0.15], // 17: left eye outer
  [-0.38, -0.30, 0.26], // 18: left eye top
  [-0.19, -0.21, 0.28], // 19: left eye inner
  [-0.38, -0.14, 0.25], // 20: left eye bottom
  [0.56, -0.22, 0.15], // 21: right eye outer
  [0.38, -0.30, 0.26], // 22: right eye top
  [0.19, -0.21, 0.28], // 23: right eye inner
  [0.38, -0.14, 0.25], // 24: right eye bottom
  [0.0, -0.10, 0.44], // 25: nose bridge mid
  [0.0, 0.18, 0.60], // 26: nose tip
  [-0.20, 0.22, 0.36], // 27: nose left wing
  [0.20, 0.22, 0.36], // 28: nose right wing
  [-0.36, 0.50, 0.22], // 29: lip left corner
  [0.0, 0.43, 0.37], // 30: lip top center
  [0.36, 0.50, 0.22], // 31: lip right corner
  [0.0, 0.62, 0.34], // 32: lip bottom center
  [-0.38, -0.22, 0.27], // 33: left iris center
  [0.38, -0.22, 0.27], // 34: right iris center
];
const FACE_VERT_COUNT = FACE_VERTS_3D.length;

// Smooth closed/open contour index chains for organic anatomical rendering
const JAW_CHAIN = [0, 2, 4, 6, 8, 9, 7, 5, 3, 1];
const BROW_L_CHAIN = [11, 12, 13];
const BROW_R_CHAIN = [14, 15, 16];
const EYE_L_CHAIN = [17, 18, 19, 20];
const EYE_R_CHAIN = [21, 22, 23, 24];
const NOSE_BRIDGE_CHAIN = [10, 25, 26];
const NOSE_WING_CHAIN = [27, 26, 28];
const LIP_UPPER_CHAIN = [29, 30, 31];
const LIP_LOWER_CHAIN = [29, 32, 31];
const MERIDIAN_CHAIN = [0, 10, 25, 26, 30, 32, 9];
const CHEEK_ARC_CHAIN = [5, 27, 26, 28, 6];
const FOREHEAD_ARC_CHAIN = [3, 11, 10, 16, 4];

// Articulated skeleton connections
const SKELETON_BONES: ReadonlyArray<readonly [string, string]> = [
  ["le", "re"],
  ["le", "nose"],
  ["re", "nose"],
  ["ls", "rs"],
  ["ls", "lh"],
  ["rs", "rh"],
  ["lh", "rh"],
  ["ls", "lel"],
  ["lel", "lw"],
  ["rs", "rel"],
  ["rel", "rw"],
  ["lh", "lk"],
  ["lk", "la"],
  ["rh", "rk"],
  ["rk", "ra"],
];

const JOINT_IDS = [
  "nose",
  "le",
  "re",
  "ls",
  "rs",
  "lel",
  "rel",
  "lw",
  "rw",
  "lh",
  "rh",
  "lk",
  "rk",
  "la",
  "ra",
];

const PLANE_QUAD_LOCAL: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [1, -1],
  [1, 1],
  [-1, 1],
];

const CORNER_POS = [
  "top:0;left:0;border-top:1.5px solid;border-left:1.5px solid;border-top-left-radius:3px;",
  "top:0;right:0;border-top:1.5px solid;border-right:1.5px solid;border-top-right-radius:3px;",
  "bottom:0;left:0;border-bottom:1.5px solid;border-left:1.5px solid;border-bottom-left-radius:3px;",
  "bottom:0;right:0;border-bottom:1.5px solid;border-right:1.5px solid;border-bottom-right-radius:3px;",
];

interface SkeletonRefs {
  group: SVGGElement;
  bones: SVGLineElement[];
  neckLine: SVGLineElement;
  spineLine: SVGLineElement;
  headOval: SVGEllipseElement;
  joints: Record<string, SVGCircleElement>;
  visible: boolean;
  lastStrokeW: string;
  lastSig: string;
  lastOpacity: string;
}

interface FaceNodeRefs {
  group: SVGGElement;
  jawPath: SVGPathElement;
  meridianPath: SVGPathElement;
  cheekArcPath: SVGPathElement;
  foreheadArcPath: SVGPathElement;
  browLPath: SVGPathElement;
  browRPath: SVGPathElement;
  eyeLPath: SVGPathElement;
  eyeRPath: SVGPathElement;
  noseBridgePath: SVGPathElement;
  noseWingPath: SVGPathElement;
  lipUpperPath: SVGPathElement;
  lipLowerPath: SVGPathElement;
  irisL: SVGCircleElement;
  irisR: SVGCircleElement;
  noseTip: SVGCircleElement;
  normalRay: SVGLineElement;
  label: HTMLDivElement;
  accentBar: HTMLSpanElement;
  title: HTMLSpanElement;
  expr: HTMLSpanElement;
  smoothYaw: number;
  smoothPitch: number;
  smoothRoll: number;
  smoothCx: number;
  smoothCy: number;
  smoothW: number;
  smoothH: number;
  smoothDepth: number;
  boundId: number;
  projX: Float32Array;
  projY: Float32Array;
  projZ: Float32Array;
  lastStateKey: string;
  lastLabelTransform: string;
  lastOpacity: string;
  lastMatched: string;
}

interface LabelNodeRefs {
  segBox: HTMLDivElement;
  segCorners: HTMLSpanElement[];
  anchorDot: HTMLDivElement;
  anchorCore: HTMLSpanElement;
  anchorPulse: HTMLSpanElement;
  labelRoot: HTMLDivElement;
  accentBar: HTMLSpanElement;
  title: HTMLSpanElement;
  detail: HTMLSpanElement;
  leaderLine: SVGLineElement;
  planeShadow: SVGEllipseElement;
  planePoly: SVGPolygonElement;
  planeNormal: SVGLineElement;
  velocityTick: SVGLineElement;
  skeleton: SkeletonRefs;
  boundId: number;
  kind: TrackKind;
  hasFilter: boolean;
  xPrev: number;
  yPrev: number;
  dxPrev: number;
  dyPrev: number;
  lastFilterMs: number;
  smoothX: number;
  smoothY: number;
  smoothSegX: number;
  smoothSegY: number;
  smoothSegW: number;
  smoothSegH: number;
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
  motionEnergy: number;
  labelOffX: number;
  labelOffY: number;
  lastAnchorTransform: string;
  lastSegTransform: string;
  lastSegW: string;
  lastSegH: string;
  lastLabelTransform: string;
  lastOpacity: string;
  lastZIndex: string;
  lastLineState: string;
  lastPlaneState: string;
  lastShadowState: string;
  lastVelState: string;
  lastKindStyle: string;
}

interface PlacedRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface NativeFaceDetector {
  detect: (source: HTMLVideoElement) => Promise<
    Array<{
      boundingBox: { x: number; y: number; width: number; height: number };
      landmarks?: Array<{
        type: string;
        locations: Array<{ x: number; y: number }>;
      }>;
    }>
  >;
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

function rotate3D(
  x: number,
  y: number,
  z: number,
  sinY: number,
  cosY: number,
  sinP: number,
  cosP: number,
  sinR: number,
  cosR: number
): [number, number, number] {
  const x1 = x * cosY + z * sinY;
  const z1 = -x * sinY + z * cosY;
  const y2 = y * cosP - z1 * sinP;
  const z2 = y * sinP + z1 * cosP;
  const x3 = x1 * cosR - y2 * sinR;
  const y3 = x1 * sinR + y2 * cosR;
  return [x3, y3, z2];
}

/** Builds a smooth organic quadratic Bezier SVG path through projected vertices. */
function buildSmoothPath(
  indices: readonly number[],
  px: Float32Array,
  py: Float32Array,
  closed: boolean
): string {
  const n = indices.length;
  if (n < 2) return "";
  if (n === 2) {
    return `M${px[indices[0]].toFixed(1)},${py[indices[0]].toFixed(1)}L${px[
      indices[1]
    ].toFixed(1)},${py[indices[1]].toFixed(1)}`;
  }

  if (closed) {
    const last = indices[n - 1];
    const first = indices[0];
    let d = `M${((px[last] + px[first]) * 0.5).toFixed(1)},${(
      (py[last] + py[first]) *
      0.5
    ).toFixed(1)}`;
    for (let i = 0; i < n; i++) {
      const curr = indices[i];
      const next = indices[(i + 1) % n];
      const mx = (px[curr] + px[next]) * 0.5;
      const my = (py[curr] + py[next]) * 0.5;
      d += `Q${px[curr].toFixed(1)},${py[curr].toFixed(1)},${mx.toFixed(1)},${my.toFixed(
        1
      )}`;
    }
    return d + "Z";
  }

  let d = `M${px[indices[0]].toFixed(1)},${py[indices[0]].toFixed(1)}`;
  for (let i = 1; i < n - 1; i++) {
    const curr = indices[i];
    const next = indices[i + 1];
    const mx = (px[curr] + px[next]) * 0.5;
    const my = (py[curr] + py[next]) * 0.5;
    d += `Q${px[curr].toFixed(1)},${py[curr].toFixed(1)},${mx.toFixed(1)},${my.toFixed(
      1
    )}`;
  }
  const tail = indices[n - 1];
  return d + `L${px[tail].toFixed(1)},${py[tail].toFixed(1)}`;
}

/** Smoothly pulls a vertex (and optional neighbors) toward a real detected 2D landmark. */
function pullVertexToward(
  px: Float32Array,
  py: Float32Array,
  idx: number,
  targetX: number,
  targetY: number,
  weight: number,
  maxDelta: number
): void {
  const dx = clamp(targetX - px[idx], -maxDelta, maxDelta) * weight;
  const dy = clamp(targetY - py[idx], -maxDelta, maxDelta) * weight;
  px[idx] += dx;
  py[idx] += dy;
}

function makePath(
  stroke: string,
  strokeWidth: string,
  fill = "none",
  dash = ""
): SVGPathElement {
  const p = document.createElementNS(SVG_NS, "path");
  p.setAttribute("fill", fill);
  p.setAttribute("stroke", stroke);
  p.setAttribute("stroke-width", strokeWidth);
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  if (dash) p.setAttribute("stroke-dasharray", dash);
  return p;
}

/**
 * Spatial AR Layer with:
 * - Anatomically fitted, landmark-anchored, un-foreshortened smooth-curved 3D Face Masks
 * - Automatic saved-people recognition display directly on each 3D face mask
 * - Surface/plane-aligned 3D labels (wall/floor/table/ceiling/angled) with manual floor/horizon calibration
 * - Interactive Room Spatial Voice Pins locked to camera ego-motion
 * - Live horizon & floor calibration grid during OpticsPanel adjustments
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
  showFaceMask = true,
  showSkeletons = true,
  showRoomPins = true,
  showReticle = true,
  gazeInteract = true,
  floorTiltOffsetDeg = 0,
  horizonRollOffsetDeg = 0,
  stereoDepthScale = 1,
  faceMaskScale = 1,
  calibrating = false,
  roomPins = [],
  onPlayPin,
  onRemovePin,
}: SpatialLabelsLayerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const nodesRef = useRef<LabelNodeRefs[]>([]);
  const faceNodesRef = useRef<FaceNodeRefs[]>([]);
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

  const propsRef = useRef({
    enabled,
    facingMode,
    offsetX,
    zoom,
    lensDistortion,
    hudConvergencePx,
    eyeSign,
    compact,
    showFaceMask,
    showSkeletons,
    showRoomPins,
    showReticle,
    gazeInteract,
    floorTiltOffsetDeg,
    horizonRollOffsetDeg,
    stereoDepthScale,
    faceMaskScale,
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
      showFaceMask,
      showSkeletons,
      showRoomPins,
      showReticle,
      gazeInteract,
      floorTiltOffsetDeg,
      horizonRollOffsetDeg,
      stereoDepthScale,
      faceMaskScale,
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
    showFaceMask,
    showSkeletons,
    showRoomPins,
    showReticle,
    gazeInteract,
    floorTiltOffsetDeg,
    horizonRollOffsetDeg,
    stereoDepthScale,
    faceMaskScale,
    calibrating,
    roomPins,
  ]);

  // Passive deviceorientation horizon roll & pitch helper with stationary IMU noise deadband
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onOrient = (ev: DeviceOrientationEvent) => {
      if (typeof ev.gamma === "number" && Number.isFinite(ev.gamma)) {
        const target = clamp(ev.gamma, -28, 28) * 0.25;
        if (Math.abs(target - gyroRollRef.current) >= 0.45) {
          gyroRollRef.current += (target - gyroRollRef.current) * 0.14;
        }
      }
      if (typeof ev.beta === "number" && Number.isFinite(ev.beta)) {
        const pitchTarget = clamp(ev.beta - 75, -35, 35) * 0.35;
        if (Math.abs(pitchTarget - gyroPitchRef.current) >= 0.6) {
          gyroPitchRef.current += (pitchTarget - gyroPitchRef.current) * 0.12;
        }
      }
    };
    window.addEventListener("deviceorientation", onOrient, { passive: true });
    return () => window.removeEventListener("deviceorientation", onOrient);
  }, [enabled]);

  // Mounted 1x1 hidden video keeps frames actively decoded across browsers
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

  // Optional 0ms hardware-accelerated native browser FaceDetector (with landmarks)
  useEffect(() => {
    if (!enabled || !showFaceMask || !stream || eyeSign === -1) return;
    const win = window as unknown as {
      FaceDetector?: new (opts: { fastMode?: boolean; maxDetectedFaces?: number }) => NativeFaceDetector;
    };
    if (typeof win.FaceDetector !== "function") return;

    let detector: NativeFaceDetector | null = null;
    try {
      detector = new win.FaceDetector({ fastMode: true, maxDetectedFaces: MAX_FACES });
    } catch {
      return;
    }

    let cancelled = false;
    let busy = false;
    const intervalId = window.setInterval(() => {
      if (cancelled || busy || !detector) return;
      const v = videoRef.current;
      const tr = trackerRef.current;
      if (!v || !tr || v.readyState < 2 || v.videoWidth === 0 || v.paused) return;
      busy = true;
      void detector
        .detect(v)
        .then((results) => {
          if (cancelled || !tr) return;
          const vw = v.videoWidth;
          const vh = v.videoHeight;
          const mapped = results.map((r) => {
            const lm: FaceLandmark[] = [];
            if (Array.isArray(r.landmarks)) {
              let eyeIdx = 0;
              for (let k = 0; k < r.landmarks.length; k++) {
                const lmk = r.landmarks[k];
                const loc = lmk.locations?.[0];
                if (!loc) continue;
                if (lmk.type === "eye") {
                  lm.push({
                    p: eyeIdx === 0 ? "le" : "re",
                    x: loc.x / vw,
                    y: loc.y / vh,
                  });
                  eyeIdx++;
                } else if (lmk.type === "nose") {
                  lm.push({ p: "nose", x: loc.x / vw, y: loc.y / vh });
                } else if (lmk.type === "mouth") {
                  lm.push({ p: "ml", x: loc.x / vw - 0.02, y: loc.y / vh });
                  lm.push({ p: "mr", x: loc.x / vw + 0.02, y: loc.y / vh });
                }
              }
            }
            return {
              x: r.boundingBox.x / vw,
              y: r.boundingBox.y / vh,
              w: r.boundingBox.width / vw,
              h: r.boundingBox.height / vh,
              lm: lm.length >= 2 ? lm : undefined,
            };
          });
          tr.applyNativeFaces(mapped, performance.now());
        })
        .catch(() => {})
        .finally(() => {
          busy = false;
        });
    }, 80);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [enabled, showFaceMask, stream, eyeSign, trackerRef]);

  // Build fixed DOM pool: 15 independent label/skeleton slots (1:1 with worker slots) + 4 face masks + calibration floor grid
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
    calGroup.style.filter = "drop-shadow(0 0 1.6px rgba(255,255,255,0.95))";
    const calHorizon = document.createElementNS(SVG_NS, "line");
    calHorizon.setAttribute("stroke", "rgba(9,9,11,0.75)");
    calHorizon.setAttribute("stroke-width", "1.2");
    calHorizon.setAttribute("stroke-dasharray", "5 4");
    calGroup.appendChild(calHorizon);
    const calGridLines: SVGLineElement[] = [];
    for (let i = 0; i < 6; i++) {
      const ln = document.createElementNS(SVG_NS, "line");
      ln.setAttribute("stroke", "rgba(4,120,87,0.68)");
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
    gazeRing.setAttribute("stroke", "rgba(4,120,87,0.92)");
    gazeRing.setAttribute("stroke-width", compact ? "1.4" : "1.7");
    gazeRing.setAttribute("stroke-linecap", "round");
    gazeRing.setAttribute("stroke-dasharray", gazeCirc);
    gazeRing.setAttribute("stroke-dashoffset", gazeCirc);
    gazeRing.style.opacity = "0";
    gazeRing.style.filter = "drop-shadow(0 0 1.5px rgba(255,255,255,0.95))";
    svg.appendChild(gazeRing);
    gazeRingRef.current = gazeRing;

    const horizonTickL = document.createElementNS(SVG_NS, "line");
    horizonTickL.setAttribute("stroke", "rgba(9,9,11,0.52)");
    horizonTickL.setAttribute("stroke-width", "1.0");
    horizonTickL.setAttribute("stroke-linecap", "round");
    horizonTickL.style.opacity = "0";
    horizonTickL.style.filter = "drop-shadow(0 0 1.5px rgba(255,255,255,0.92))";
    svg.appendChild(horizonTickL);
    horizonTickLRef.current = horizonTickL;

    const horizonTickR = document.createElementNS(SVG_NS, "line");
    horizonTickR.setAttribute("stroke", "rgba(9,9,11,0.52)");
    horizonTickR.setAttribute("stroke-width", "1.0");
    horizonTickR.setAttribute("stroke-linecap", "round");
    horizonTickR.style.opacity = "0";
    horizonTickR.style.filter = "drop-shadow(0 0 1.5px rgba(255,255,255,0.92))";
    svg.appendChild(horizonTickR);
    horizonTickRRef.current = horizonTickR;

    const nodes: LabelNodeRefs[] = [];
    const cornerSize = compact ? 7 : 10;

    for (let i = 0; i < MAX_NODES; i++) {
      const planeShadow = document.createElementNS(SVG_NS, "ellipse");
      planeShadow.setAttribute("fill", "rgba(0,0,0,0.28)");
      planeShadow.style.opacity = "0";
      planeShadow.style.filter = "drop-shadow(0 0 3px rgba(0,0,0,0.24))";
      svg.appendChild(planeShadow);

      const planePoly = document.createElementNS(SVG_NS, "polygon");
      planePoly.setAttribute("fill", "rgba(255,255,255,0.06)");
      planePoly.setAttribute("stroke", "rgba(9,9,11,0.58)");
      planePoly.setAttribute("stroke-width", compact ? "0.9" : "1.1");
      planePoly.style.opacity = "0";
      planePoly.style.filter = "drop-shadow(0 0 1.4px rgba(255,255,255,0.95))";
      svg.appendChild(planePoly);

      const planeNormal = document.createElementNS(SVG_NS, "line");
      planeNormal.setAttribute("stroke", "rgba(9,9,11,0.75)");
      planeNormal.setAttribute("stroke-width", compact ? "1" : "1.25");
      planeNormal.setAttribute("stroke-linecap", "round");
      planeNormal.style.opacity = "0";
      planeNormal.style.filter = "drop-shadow(0 0 1.4px rgba(255,255,255,0.95))";
      svg.appendChild(planeNormal);

      const velocityTick = document.createElementNS(SVG_NS, "line");
      velocityTick.setAttribute("stroke", "rgba(180,83,9,0.88)");
      velocityTick.setAttribute("stroke-width", compact ? "1.15" : "1.5");
      velocityTick.setAttribute("stroke-linecap", "round");
      velocityTick.style.opacity = "0";
      velocityTick.style.filter = "drop-shadow(0 0 1.5px rgba(255,255,255,0.92))";
      svg.appendChild(velocityTick);

      const leaderLine = document.createElementNS(SVG_NS, "line");
      leaderLine.setAttribute("stroke", "rgba(9,9,11,0.68)");
      leaderLine.setAttribute("stroke-width", "1.15");
      leaderLine.setAttribute("stroke-linecap", "round");
      leaderLine.style.opacity = "0";
      leaderLine.style.filter = "drop-shadow(0 0 1.5px rgba(255,255,255,0.95))";
      svg.appendChild(leaderLine);

      const skelGroup = document.createElementNS(SVG_NS, "g");
      skelGroup.style.opacity = "0";
      skelGroup.style.filter = "drop-shadow(0 0 2px rgba(255,255,255,0.95))";

      const headOval = document.createElementNS(SVG_NS, "ellipse");
      headOval.setAttribute("fill", "none");
      headOval.setAttribute("stroke", "rgba(9,9,11,0.6)");
      headOval.setAttribute("stroke-width", compact ? "0.95" : "1.2");
      headOval.setAttribute("stroke-dasharray", "2.5 2");
      headOval.style.display = "none";
      skelGroup.appendChild(headOval);

      const spineLine = document.createElementNS(SVG_NS, "line");
      spineLine.setAttribute("stroke", "rgba(4,120,87,0.85)");
      spineLine.setAttribute("stroke-width", compact ? "1.1" : "1.5");
      spineLine.setAttribute("stroke-dasharray", "3 2");
      spineLine.setAttribute("stroke-linecap", "round");
      spineLine.style.display = "none";
      skelGroup.appendChild(spineLine);

      const bones: SVGLineElement[] = [];
      for (let b = 0; b < SKELETON_BONES.length; b++) {
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("stroke", "rgba(9,9,11,0.88)");
        line.setAttribute("stroke-width", compact ? "1.3" : "1.8");
        line.setAttribute("stroke-linecap", "round");
        line.style.display = "none";
        skelGroup.appendChild(line);
        bones.push(line);
      }

      const neckLine = document.createElementNS(SVG_NS, "line");
      neckLine.setAttribute("stroke", "rgba(9,9,11,0.82)");
      neckLine.setAttribute("stroke-width", compact ? "1.2" : "1.6");
      neckLine.setAttribute("stroke-linecap", "round");
      neckLine.style.display = "none";
      skelGroup.appendChild(neckLine);

      const joints: Record<string, SVGCircleElement> = {};
      for (let j = 0; j < JOINT_IDS.length; j++) {
        const jId = JOINT_IDS[j];
        const circle = document.createElementNS(SVG_NS, "circle");
        circle.setAttribute("r", jId === "nose" ? (compact ? "2.4" : "3.2") : compact ? "1.8" : "2.4");
        circle.setAttribute("fill", jId === "lw" || jId === "rw" ? "#f59e0b" : "#10b981");
        circle.setAttribute("stroke", "#050507");
        circle.setAttribute("stroke-width", compact ? "0.9" : "1.1");
        circle.style.display = "none";
        skelGroup.appendChild(circle);
        joints[jId] = circle;
      }
      svg.appendChild(skelGroup);

      const segBox = document.createElement("div");
      segBox.setAttribute("data-spatial-pool", "1");
      segBox.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform opacity-0 hud-seg-glow";
      segBox.style.transform = "translate3d(-200px, -200px, 0)";
      const segCorners: HTMLSpanElement[] = [];
      for (let c = 0; c < 4; c++) {
        const corner = document.createElement("span");
        corner.style.cssText = `position:absolute;width:${cornerSize}px;height:${cornerSize}px;border-color:rgba(9,9,11,0.85);${CORNER_POS[c]}`;
        segBox.appendChild(corner);
        segCorners.push(corner);
      }
      container.appendChild(segBox);

      const anchorDot = document.createElement("div");
      anchorDot.setAttribute("data-spatial-pool", "1");
      anchorDot.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform opacity-0 hud-seg-glow";
      anchorDot.style.transform = "translate3d(-200px, -200px, 0)";

      const anchorPulse = document.createElement("span");
      anchorPulse.className = "seg-action-pulse";
      anchorPulse.style.cssText = `position:absolute;width:${compact ? 14 : 18}px;height:${
        compact ? 14 : 18
      }px;left:${compact ? -7 : -9}px;top:${
        compact ? -7 : -9
      }px;border:1.4px solid rgba(217,119,6,0.95);border-radius:9999px;display:none;`;

      const anchorCore = document.createElement("span");
      anchorCore.style.cssText = `position:absolute;width:${compact ? 5 : 6}px;height:${
        compact ? 5 : 6
      }px;left:${compact ? -2.5 : -3}px;top:${
        compact ? -2.5 : -3
      }px;border:1.5px solid #050507;background:rgba(255,255,255,0.96);border-radius:9999px;display:block;`;

      anchorDot.appendChild(anchorPulse);
      anchorDot.appendChild(anchorCore);
      container.appendChild(anchorDot);

      const labelRoot = document.createElement("div");
      labelRoot.setAttribute("data-spatial-pool", "1");
      labelRoot.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform flex items-stretch gap-1.5 opacity-0 origin-left hud-plane-label";
      labelRoot.style.transform = "translate3d(-200px, -200px, 0)";

      const accentBar = document.createElement("span");
      accentBar.style.cssText =
        "width:2px;border-radius:9999px;background:#050507;flex-shrink:0;box-shadow:0 0 3px rgba(255,255,255,0.98);margin:1px 0;";

      const textWrap = document.createElement("span");
      textWrap.className = "flex flex-col leading-none whitespace-nowrap";

      const title = document.createElement("span");
      title.className = compact
        ? "font-sans text-[9.5px] font-bold tracking-[0.015em] hud-label-ink"
        : "font-sans text-[12px] font-bold tracking-[0.015em] hud-label-ink";

      const detail = document.createElement("span");
      detail.className = compact
        ? "font-mono text-[8px] font-semibold mt-[1.5px] tracking-tight hud-label-ink-sub"
        : "font-mono text-[9.5px] font-semibold mt-[2px] tracking-tight hud-label-ink-sub";

      textWrap.appendChild(title);
      textWrap.appendChild(detail);
      labelRoot.appendChild(accentBar);
      labelRoot.appendChild(textWrap);
      container.appendChild(labelRoot);

      nodes.push({
        segBox,
        segCorners,
        anchorDot,
        anchorCore,
        anchorPulse,
        labelRoot,
        accentBar,
        title,
        detail,
        leaderLine,
        planeShadow,
        planePoly,
        planeNormal,
        velocityTick,
        skeleton: {
          group: skelGroup,
          bones,
          neckLine,
          spineLine,
          headOval,
          joints,
          visible: false,
          lastStrokeW: "",
          lastSig: "",
          lastOpacity: "0",
        },
        boundId: -1,
        kind: "object",
        hasFilter: false,
        xPrev: -200,
        yPrev: -200,
        dxPrev: 0,
        dyPrev: 0,
        lastFilterMs: 0,
        smoothX: -200,
        smoothY: -200,
        smoothSegX: -200,
        smoothSegY: -200,
        smoothSegW: 60,
        smoothSegH: 60,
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
        motionEnergy: 0,
        labelOffX: 12,
        labelOffY: 0,
        lastAnchorTransform: "translate3d(-200px, -200px, 0)",
        lastSegTransform: "translate3d(-200px, -200px, 0)",
        lastSegW: "",
        lastSegH: "",
        lastLabelTransform: "translate3d(-200px, -200px, 0)",
        lastOpacity: "0",
        lastZIndex: "10",
        lastLineState: "0",
        lastPlaneState: "0",
        lastShadowState: "0",
        lastVelState: "0",
        lastKindStyle: "",
      });
    }

    // Build reusable pool of 4 smooth curved anatomical 3D Face Masks
    const faceNodes: FaceNodeRefs[] = [];
    const mainW = compact ? "1.1" : "1.45";
    const fineW = compact ? "0.6" : "0.8";
    const featW = compact ? "0.95" : "1.25";
    for (let i = 0; i < MAX_FACES; i++) {
      const group = document.createElementNS(SVG_NS, "g");
      group.style.opacity = "0";
      group.style.filter = "drop-shadow(0 0 1.8px rgba(255,255,255,0.96))";

      const jawPath = makePath("rgba(5,5,7,0.90)", mainW, "rgba(255,255,255,0.05)");
      const meridianPath = makePath("rgba(17,24,39,0.44)", fineW, "none", "2.5 2.5");
      const cheekArcPath = makePath("rgba(17,24,39,0.42)", fineW);
      const foreheadArcPath = makePath("rgba(17,24,39,0.38)", fineW);
      const browLPath = makePath("rgba(5,5,7,0.88)", featW);
      const browRPath = makePath("rgba(5,5,7,0.88)", featW);
      const eyeLPath = makePath("rgba(5,5,7,0.92)", featW, "rgba(255,255,255,0.14)");
      const eyeRPath = makePath("rgba(5,5,7,0.92)", featW, "rgba(255,255,255,0.14)");
      const noseBridgePath = makePath("rgba(5,5,7,0.88)", featW);
      const noseWingPath = makePath("rgba(5,5,7,0.86)", compact ? "0.85" : "1.1");
      const lipUpperPath = makePath("rgba(5,5,7,0.86)", compact ? "0.85" : "1.1");
      const lipLowerPath = makePath("rgba(5,5,7,0.80)", compact ? "0.8" : "1.05");

      const normalRay = document.createElementNS(SVG_NS, "line");
      normalRay.setAttribute("stroke", "rgba(4,120,87,0.88)");
      normalRay.setAttribute("stroke-width", compact ? "1.0" : "1.3");
      normalRay.setAttribute("stroke-linecap", "round");

      const irisL = document.createElementNS(SVG_NS, "circle");
      irisL.setAttribute("r", compact ? "1.5" : "2.1");
      irisL.setAttribute("fill", "#050507");
      irisL.setAttribute("stroke", "rgba(255,255,255,0.95)");
      irisL.setAttribute("stroke-width", "0.7");

      const irisR = document.createElementNS(SVG_NS, "circle");
      irisR.setAttribute("r", compact ? "1.5" : "2.1");
      irisR.setAttribute("fill", "#050507");
      irisR.setAttribute("stroke", "rgba(255,255,255,0.95)");
      irisR.setAttribute("stroke-width", "0.7");

      const noseTip = document.createElementNS(SVG_NS, "circle");
      noseTip.setAttribute("r", compact ? "1.5" : "2.1");
      noseTip.setAttribute("fill", "#10b981");
      noseTip.setAttribute("stroke", "#050507");
      noseTip.setAttribute("stroke-width", "0.8");

      group.appendChild(jawPath);
      group.appendChild(foreheadArcPath);
      group.appendChild(cheekArcPath);
      group.appendChild(meridianPath);
      group.appendChild(browLPath);
      group.appendChild(browRPath);
      group.appendChild(eyeLPath);
      group.appendChild(eyeRPath);
      group.appendChild(noseBridgePath);
      group.appendChild(noseWingPath);
      group.appendChild(lipUpperPath);
      group.appendChild(lipLowerPath);
      group.appendChild(normalRay);
      group.appendChild(irisL);
      group.appendChild(irisR);
      group.appendChild(noseTip);
      svg.appendChild(group);

      const label = document.createElement("div");
      label.setAttribute("data-spatial-pool", "1");
      label.className =
        "pointer-events-none absolute top-0 left-0 will-change-transform flex items-stretch gap-1.5 opacity-0 origin-top hud-plane-label";
      label.style.transform = "translate3d(-200px, -200px, 0)";

      const accentBar = document.createElement("span");
      accentBar.style.cssText =
        "width:2px;border-radius:9999px;background:#050507;flex-shrink:0;box-shadow:0 0 3px rgba(255,255,255,0.98);margin:1px 0;display:none;";

      const textWrap = document.createElement("span");
      textWrap.className = "flex flex-col items-center leading-none whitespace-nowrap";

      const title = document.createElement("span");
      title.className = compact
        ? "font-sans text-[8.5px] font-bold tracking-wide hud-label-ink"
        : "font-sans text-[11px] font-bold tracking-wide hud-label-ink";
      const expr = document.createElement("span");
      expr.className = compact
        ? "font-mono text-[7.5px] font-semibold mt-[1px] hud-label-ink-sub"
        : "font-mono text-[9px] font-semibold mt-[1px] hud-label-ink-sub";

      textWrap.appendChild(title);
      textWrap.appendChild(expr);
      label.appendChild(accentBar);
      label.appendChild(textWrap);
      container.appendChild(label);

      faceNodes.push({
        group,
        jawPath,
        meridianPath,
        cheekArcPath,
        foreheadArcPath,
        browLPath,
        browRPath,
        eyeLPath,
        eyeRPath,
        noseBridgePath,
        noseWingPath,
        lipUpperPath,
        lipLowerPath,
        irisL,
        irisR,
        noseTip,
        normalRay,
        label,
        accentBar,
        title,
        expr,
        smoothYaw: 0,
        smoothPitch: 0,
        smoothRoll: 0,
        smoothCx: -200,
        smoothCy: -200,
        smoothW: 60,
        smoothH: 76,
        smoothDepth: 0.65,
        boundId: -1,
        projX: new Float32Array(FACE_VERT_COUNT),
        projY: new Float32Array(FACE_VERT_COUNT),
        projZ: new Float32Array(FACE_VERT_COUNT),
        lastStateKey: "",
        lastLabelTransform: "translate3d(-200px, -200px, 0)",
        lastOpacity: "0",
        lastMatched: "",
      });
    }

    nodesRef.current = nodes;
    faceNodesRef.current = faceNodes;

    return () => {
      nodesRef.current = [];
      faceNodesRef.current = [];
      calGroupRef.current = null;
      gazeRingRef.current = null;
      horizonTickLRef.current = null;
      horizonTickRRef.current = null;
      const poolEls = container.querySelectorAll("[data-spatial-pool='1']");
      poolEls.forEach((el) => el.remove());
    };
  }, [compact]);

  // Isolated zero-lag render loop + independent O(1) per-slot worker DOM updates
  useEffect(() => {
    let rafId = 0;
    const slotActiveFlag = new Uint8Array(MAX_NODES);
    const depthOrder = new Int8Array(MAX_NODES);
    const placedRects: PlacedRect[] = [];
    for (let i = 0; i < MAX_NODES + MAX_FACES; i++) {
      placedRects.push({ x1: 0, y1: 0, x2: 0, y2: 0 });
    }
    const jointScreen: Record<string, { x: number; y: number }> = {};

    // Cached viewport projection metrics updated on every frame for O(1) single-slot worker updates
    let cachedCw = 0;
    let cachedCh = 0;
    let cachedRenderW = 0;
    let cachedRenderH = 0;
    let cachedCropOffX = 0;
    let cachedCropOffY = 0;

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

    // Cached pin, calibration, luminance, and gaze dwell state
    const lastPinTransforms = new Array<string>(MAX_PINS).fill("");
    const lastPinOpacities = new Array<string>(MAX_PINS).fill("");
    const lastPinPtrs = new Array<string>(MAX_PINS).fill("");
    const pinPosX = new Float32Array(MAX_PINS);
    const pinPosY = new Float32Array(MAX_PINS);
    const pinVisible = new Uint8Array(MAX_PINS);
    let lastCalKey = "";
    let lastLumaBucket = -1;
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
      if (node.lastOpacity !== "0") {
        node.lastOpacity = "0";
        node.anchorDot.style.opacity = "0";
        node.segBox.style.opacity = "0";
        node.labelRoot.style.opacity = "0";
        node.leaderLine.style.opacity = "0";
        node.planeShadow.style.opacity = "0";
        node.planePoly.style.opacity = "0";
        node.planeNormal.style.opacity = "0";
        node.velocityTick.style.opacity = "0";
        node.skeleton.group.style.opacity = "0";
        node.skeleton.visible = false;
        node.skeleton.lastOpacity = "0";
        node.skeleton.lastSig = "";
        node.lastLineState = "0";
        node.lastPlaneState = "0";
        node.lastShadowState = "0";
        node.lastVelState = "0";
      }
    };

    const fadeSlotNode = (node: LabelNodeRefs) => {
      if (node.smoothOpacity <= 0) return;
      // Swift 60ms vanish when an object disappears so zero ghost labels remain
      node.smoothOpacity *= 0.52;
      if (node.smoothOpacity < 0.05) {
        clearSlotVisual(node);
      } else {
        const nextOpacity = node.smoothOpacity.toFixed(2);
        if (nextOpacity !== node.lastOpacity) {
          node.lastOpacity = nextOpacity;
          node.anchorDot.style.opacity = nextOpacity;
          node.segBox.style.opacity =
            node.kind === "person" || node.kind === "action"
              ? (node.smoothOpacity * 0.7).toFixed(2)
              : "0";
          node.labelRoot.style.opacity = nextOpacity;
          if (node.skeleton.visible) node.skeleton.group.style.opacity = nextOpacity;
          if (node.lastLineState !== "0") {
            node.leaderLine.style.opacity = (node.smoothOpacity * 0.6).toFixed(2);
          }
          if (node.lastShadowState !== "0") {
            node.planeShadow.style.opacity = (node.smoothOpacity * 0.3).toFixed(2);
          }
          if (node.lastPlaneState !== "0") {
            node.planePoly.style.opacity = (node.smoothOpacity * 0.6).toFixed(2);
            node.planeNormal.style.opacity = (node.smoothOpacity * 0.65).toFixed(2);
          }
        }
      }
    };

    /** Ultra-fast independent per-label update driven directly by worker slotIdx (zero cross-label blocking). */
    const updateSingleSlot = (slotIdx: number, nowMs: number) => {
      const container = containerRef.current;
      const nodes = nodesRef.current;
      const tracker = trackerRef.current;
      if (!container || !tracker || slotIdx < 0 || slotIdx >= nodes.length) return;
      const {
        enabled: isOn,
        facingMode: mode,
        offsetX: eyeShiftX,
        zoom: z,
        lensDistortion: distK,
        hudConvergencePx: convBase,
        eyeSign: stereoSign,
        compact: isCompact,
        floorTiltOffsetDeg: floorOff,
        horizonRollOffsetDeg: rollOff,
        stereoDepthScale: depthMult,
      } = propsRef.current;
      if (!isOn) return;

      const node = nodes[slotIdx];
      const tr = tracker.getSlotSnapshot(slotIdx);
      if (!tr) {
        clearSlotVisual(node);
        return;
      }

      if (cachedCw === 0 || cachedCh === 0) {
        computeProjection(container, videoRef.current);
      }
      const cw = cachedCw;
      const ch = cachedCh;
      const renderW = cachedRenderW;
      const renderH = cachedRenderH;
      const cropOffX = cachedCropOffX;
      const cropOffY = cachedCropOffY;
      if (cw === 0 || ch === 0) return;

      const mirror = mode === "user";
      const leadDirX = mirror ? -1 : 1;
      const minY = 34;
      const maxY = Math.max(minY + 10, ch - 52);
      const baseLabelW = isCompact ? 88 : 126;
      const baseLabelH = isCompact ? 22 : 29;
      const { shakeLevel } = tracker.getMotionTelemetry();
      const gyroRoll = gyroRollRef.current + rollOff;

      const stereoDepthShift =
        stereoSign !== 0
          ? stereoSign * (convBase + (tr.depth - 0.35) * 16 * depthMult)
          : convBase;
      const leadPxX = clamp(
        tr.vx * VELOCITY_LEAD_SEC * renderW * z * leadDirX,
        -24,
        24
      );
      const leadPxY = clamp(tr.vy * VELOCITY_LEAD_SEC * renderH * z, -24, 24);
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
      const nx = mirror ? 1 - rawCx : rawCx;
      const bx = cropOffX + nx * renderW;
      const by = cropOffY + rawCy * renderH;
      const flatX = cw * 0.5 + (bx - cw * 0.5) * z + eyeShiftX + stereoDepthShift + leadPxX;
      const flatY = ch * 0.5 + (by - ch * 0.5) * z + leadPxY;
      const [rawScreenX, rawScreenY] = warpBarrelPx(flatX, flatY, cw, ch, distK);

      // Never glue off-screen labels onto viewport edges
      if (rawScreenX < -8 || rawScreenX > cw + 8 || rawScreenY < -8 || rawScreenY > ch + 8) {
        clearSlotVisual(node);
        return;
      }

      const targetX = clamp(rawScreenX, 8, cw - 14);
      const targetY = clamp(rawScreenY, minY, maxY);

      const isNewBinding = node.boundId !== tr.id;
      const stationary =
        shakeLevel < 0.08 &&
        Math.hypot(tr.vx, tr.vy) < 0.015 &&
        tr.motionEnergy < 0.08;

      if (isNewBinding || !node.hasFilter) {
        node.boundId = tr.id;
        node.hasFilter = true;
        node.smoothX = targetX;
        node.smoothY = targetY;
        node.xPrev = targetX;
        node.yPrev = targetY;
        node.dxPrev = 0;
        node.dyPrev = 0;
        node.lastFilterMs = nowMs;
        node.labelOffX = 12;
        node.labelOffY = 0;
        node.labelX = clamp(targetX + 12, 12, cw - baseLabelW * node.smoothScale);
        node.labelY = targetY;
        node.smoothDepth = tr.depth;
        node.smoothScale = 0.6 + Math.pow(tr.depth, 1.05) * 1.02;
        const isHorizPlane = tr.plane === "floor" || tr.plane === "table";
        node.smoothTiltX = clamp(
          tr.tiltX + (isHorizPlane ? floorOff : tr.plane === "ceiling" ? -floorOff : 0),
          -65,
          65
        );
        node.smoothTiltY = tr.tiltY;
        node.smoothRoll = tr.roll;
      } else {
        const dxShift = targetX - node.smoothX;
        const dyShift = targetY - node.smoothY;
        const moveDist = Math.hypot(dxShift, dyShift);
        // Zero motion for motionless objects under 2.2px sensor/compression shimmer
        if (stationary && moveDist < 2.2) {
          return;
        }
        const objDyn = clamp(
          Math.max(tr.motionEnergy * 0.7, (Math.hypot(tr.vx, tr.vy) - 0.04) / 0.55),
          0,
          1
        );
        if (moveDist > 10 || Math.max(shakeLevel, objDyn) > 0.35) {
          node.smoothX = targetX;
          node.smoothY = targetY;
          node.xPrev = targetX;
          node.yPrev = targetY;
        } else {
          node.smoothX += dxShift * 0.84;
          node.smoothY += dyShift * 0.84;
        }
        const maxLabelX = Math.max(12, cw - baseLabelW * node.smoothScale - 8);
        node.labelX = clamp(node.smoothX + node.labelOffX, 8, maxLabelX);
        node.labelY = clamp(node.smoothY + node.labelOffY, minY, maxY);
        node.lastFilterMs = nowMs;
      }

      const nextAnchorTransform = `translate3d(${node.smoothX.toFixed(1)}px, ${node.smoothY.toFixed(1)}px, 0)`;
      if (nextAnchorTransform !== node.lastAnchorTransform) {
        node.lastAnchorTransform = nextAnchorTransform;
        node.anchorDot.style.transform = nextAnchorTransform;
      }

      const rawTiltX = node.smoothTiltX;
      const rawTiltY = mirror ? -node.smoothTiltY : node.smoothTiltY;
      const rawRoll = (mirror ? -node.smoothRoll : node.smoothRoll) + gyroRoll * 0.45;
      const cssRx = clamp(rawTiltX * 0.62, -38, 38);
      const cssRy = clamp(rawTiltY * 0.58, -36, 36);
      const cssRz = clamp(rawRoll * 0.65, -24, 24);
      const nextLabelTransform = `perspective(680px) translate3d(${node.labelX.toFixed(
        1
      )}px, ${(node.labelY - baseLabelH * 0.5).toFixed(1)}px, 0) rotateX(${cssRx.toFixed(
        1
      )}deg) rotateY(${cssRy.toFixed(1)}deg) rotateZ(${cssRz.toFixed(
        1
      )}deg) scale(${node.smoothScale.toFixed(3)})`;
      if (nextLabelTransform !== node.lastLabelTransform) {
        node.lastLabelTransform = nextLabelTransform;
        node.labelRoot.style.transform = nextLabelTransform;
      }

      if (tr.kind === "person" || tr.kind === "action") {
        const snx = mirror ? 1 - tr.segCx : tr.segCx;
        const sbx = cropOffX + snx * renderW;
        const sby = cropOffY + tr.segCy * renderH;
        const flatSegX = cw * 0.5 + (sbx - cw * 0.5) * z + eyeShiftX + stereoDepthShift + leadPxX;
        const flatSegY = ch * 0.5 + (sby - ch * 0.5) * z + leadPxY;
        const [targetSegX, targetSegY] = warpBarrelPx(flatSegX, flatSegY, cw, ch, distK);
        const sx = targetSegX - node.smoothSegW * 0.5;
        const sy = targetSegY - node.smoothSegH * 0.5;
        const nextSegTransform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)`;
        if (nextSegTransform !== node.lastSegTransform) {
          node.lastSegTransform = nextSegTransform;
          node.segBox.style.transform = nextSegTransform;
        }
      }
    };

    const renderScene = (nowMs: number, sampleCamera: boolean) => {
      const container = containerRef.current;
      const nodes = nodesRef.current;
      const faceNodes = faceNodesRef.current;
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
        showFaceMask: faceOn,
        showSkeletons: skelOn,
        showRoomPins: pinsOn,
        showReticle: reticleOn,
        gazeInteract: gazeOn,
        floorTiltOffsetDeg: floorOff,
        horizonRollOffsetDeg: rollOff,
        stereoDepthScale: depthMult,
        faceMaskScale: maskScale,
        calibrating: isCal,
        roomPins: pins,
      } = propsRef.current;

      if (!container || nodes.length === 0 || !tracker || !isOn) {
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          n.smoothOpacity = 0;
          n.boundId = -1;
          n.hasFilter = false;
          if (n.lastOpacity !== "0") {
            n.lastOpacity = "0";
            n.anchorDot.style.opacity = "0";
            n.segBox.style.opacity = "0";
            n.labelRoot.style.opacity = "0";
            n.leaderLine.style.opacity = "0";
            n.planeShadow.style.opacity = "0";
            n.planePoly.style.opacity = "0";
            n.planeNormal.style.opacity = "0";
            n.velocityTick.style.opacity = "0";
            n.skeleton.group.style.opacity = "0";
            n.lastLineState = "0";
            n.lastPlaneState = "0";
            n.lastShadowState = "0";
            n.lastVelState = "0";
          }
        }
        for (let i = 0; i < faceNodes.length; i++) {
          const fn = faceNodes[i];
          fn.boundId = -1;
          if (fn.lastOpacity !== "0") {
            fn.lastOpacity = "0";
            fn.group.style.opacity = "0";
            fn.label.style.opacity = "0";
          }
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

      const activeCount = sampleCamera
        ? tracker.step(video, nowMs)
        : tracker.getActiveCount();
      void activeCount;
      const faceCount = faceOn ? tracker.getActiveFaceCount() : 0;
      const faces = tracker.getFacePool();
      const { shakeLevel, cumShiftX, cumShiftY, avgLuma } = tracker.getMotionTelemetry();
      const gyroRoll = gyroRollRef.current + rollOff;

      // Adaptive optical halo contrast: boosts white halo in dim rooms, crisp subtle halo in daylight
      const lumaBucket = Math.round(avgLuma / 16);
      if (lumaBucket !== lastLumaBucket) {
        lastLumaBucket = lumaBucket;
        const darkness = clamp((150 - avgLuma) / 110, 0, 1);
        container.style.setProperty("--hud-halo-alpha", (0.86 + darkness * 0.14).toFixed(2));
        container.style.setProperty("--hud-halo-far", (0.64 + darkness * 0.34).toFixed(2));
      }

      // Live Calibration Guide (horizon line + tilted perspective floor grid) with cached DOM key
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

      const mirror = mode === "user";
      const leadDirX = mirror ? -1 : 1;
      const nodeCount = nodes.length;
      const baseLabelW = isCompact ? 88 : 126;
      const baseLabelH = isCompact ? 22 : 29;
      const minY = 34;
      const maxY = Math.max(minY + 10, ch - 52);

      const projectX = (rawX: number, parallaxShift: number): number => {
        const nx = mirror ? 1 - rawX : rawX;
        const bx = cropOffX + nx * renderW;
        return cw * 0.5 + (bx - cw * 0.5) * z + eyeShiftX + parallaxShift;
      };
      const projectY = (rawY: number): number => {
        const by = cropOffY + rawY * renderH;
        return ch * 0.5 + (by - ch * 0.5) * z;
      };
      const projectWarp = (
        rawX: number,
        rawY: number,
        parallaxShift: number,
        leadX = 0,
        leadY = 0
      ): [number, number] => {
        const fx = projectX(rawX, parallaxShift) + leadX;
        const fy = projectY(rawY) + leadY;
        return warpBarrelPx(fx, fy, cw, ch, distK);
      };

      // AR stereo horizon ticks around reticle (shows live head roll & vertical pitch)
      const hTickL = horizonTickLRef.current;
      const hTickR = horizonTickRRef.current;
      if (hTickL && hTickR) {
        if (reticleOn && (isCompact || Math.abs(gyroRoll) > 1.2)) {
          const retX = cw * 0.5 + (stereoSign !== 0 ? stereoSign * convBase : 0);
          const retY = clamp(ch * 0.5 + gyroPitchRef.current, ch * 0.25, ch * 0.75);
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

      // Update Room Spatial Voice Pins with cached style writes & lens barrel alignment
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
            ? stereoSign * (convBase + (pin.depth - 0.35) * 16 * depthMult)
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
        const pScale = 0.72 + pin.depth * 0.68;
        const cssRx = clamp((pin.tiltX + (pin.plane === "floor" || pin.plane === "table" ? floorOff : 0)) * 0.5, -34, 34);
        const cssRy = clamp((mirror ? -pin.tiltY : pin.tiltY) * 0.5, -32, 32);
        const pinT = `perspective(680px) translate3d(${px.toFixed(1)}px, ${py.toFixed(
          1
        )}px, 0) translate(-50%, -50%) rotateX(${cssRx.toFixed(1)}deg) rotateY(${cssRy.toFixed(
          1
        )}deg) rotateZ(${gyroRoll.toFixed(1)}deg) scale(${pScale.toFixed(3)})`;
        if (pinT !== lastPinTransforms[i]) {
          lastPinTransforms[i] = pinT;
          el.style.transform = pinT;
        }
        const pinOp = (0.68 + pin.depth * 0.31).toFixed(2);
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

      // 1) TRUE landmark-anchored, un-foreshortened smooth-curved 3D Face Masks
      let basePlacedCount = 0;
      for (let i = 0; i < faceNodes.length; i++) {
        const fn = faceNodes[i];
        if (!faceOn || i >= faceCount) {
          fn.boundId = -1;
          if (fn.lastOpacity !== "0") {
            fn.lastOpacity = "0";
            fn.group.style.opacity = "0";
            fn.label.style.opacity = "0";
          }
          continue;
        }

        const f = faces[i];
        const isNew = fn.boundId !== f.id;
        fn.boundId = f.id;

        const targetYaw = mirror ? -f.yaw : f.yaw;
        const targetPitch = f.pitch;
        const targetRoll = (mirror ? -f.roll : f.roll) + gyroRoll * 0.2;

        if (isNew) {
          fn.smoothCx = f.cx;
          fn.smoothCy = f.cy;
          fn.smoothW = f.w;
          fn.smoothH = f.h;
          fn.smoothDepth = f.depth;
          fn.smoothYaw = targetYaw;
          fn.smoothPitch = targetPitch;
          fn.smoothRoll = targetRoll;
        } else {
          fn.smoothCx = f.cx;
          fn.smoothCy = f.cy;
          fn.smoothW += (f.w - fn.smoothW) * 0.38;
          fn.smoothH += (f.h - fn.smoothH) * 0.38;
          fn.smoothDepth += (f.depth - fn.smoothDepth) * 0.25;
          fn.smoothYaw += (targetYaw - fn.smoothYaw) * 0.42;
          fn.smoothPitch += (targetPitch - fn.smoothPitch) * 0.42;
          fn.smoothRoll += (targetRoll - fn.smoothRoll) * 0.45;
        }

        const fShift =
          stereoSign !== 0
            ? stereoSign * (convBase + (fn.smoothDepth - 0.35) * 18 * depthMult)
            : convBase;
        const [fx, fy] = projectWarp(fn.smoothCx, fn.smoothCy, fShift);
        const fw = Math.max(isCompact ? 34 : 48, fn.smoothW * renderW * z);
        const fh = Math.max(isCompact ? 42 : 58, fn.smoothH * renderH * z);

        // Extract screen-projected real landmarks when present
        let lmLe: { x: number; y: number } | undefined;
        let lmRe: { x: number; y: number } | undefined;
        let lmNose: { x: number; y: number } | undefined;
        let lmMl: { x: number; y: number } | undefined;
        let lmMr: { x: number; y: number } | undefined;
        let lmChin: { x: number; y: number } | undefined;
        let lmKey = "";
        for (let k = 0; k < f.lm.length; k++) {
          const pt = f.lm[k];
          const [lx, ly] = projectWarp(pt.x, pt.y, fShift);
          lmKey += `${pt.p}${lx.toFixed(0)},${ly.toFixed(0)}`;
          if (pt.p === "le") lmLe = { x: lx, y: ly };
          else if (pt.p === "re") lmRe = { x: lx, y: ly };
          else if (pt.p === "nose") lmNose = { x: lx, y: ly };
          else if (pt.p === "ml") lmMl = { x: lx, y: ly };
          else if (pt.p === "mr") lmMr = { x: lx, y: ly };
          else if (pt.p === "chin") lmChin = { x: lx, y: ly };
        }
        // Normalize left/right ordering on screen (mirror may swap le/re horizontally)
        if (lmLe && lmRe && lmLe.x > lmRe.x) {
          const tmp = lmLe;
          lmLe = lmRe;
          lmRe = tmp;
        }
        if (lmMl && lmMr && lmMl.x > lmMr.x) {
          const tmp = lmMl;
          lmMl = lmMr;
          lmMr = tmp;
        }

        const yRad = fn.smoothYaw * DEG2RAD;
        const pRad = fn.smoothPitch * DEG2RAD;
        const rRad = fn.smoothRoll * DEG2RAD;
        const cosYAbs = Math.max(0.55, Math.abs(Math.cos(yRad)));
        const cosPAbs = Math.max(0.62, Math.abs(Math.cos(pRad)));

        // Un-foreshortened true skull radii (prevents double-squish when turning head in profile!)
        let rx = Math.max(fh * 0.37, (fw * 0.48) / cosYAbs) * maskScale;
        const ry = Math.max(fw * 0.42, (fh * 0.47) / cosPAbs) * maskScale;

        // If real eyes are present, refine mask scale directly from true inter-ocular span
        let realEyeMidX: number | undefined;
        let realEyeMidY: number | undefined;
        if (lmLe && lmRe) {
          const eyeDist = Math.hypot(lmRe.x - lmLe.x, lmRe.y - lmLe.y);
          if (eyeDist > 6) {
            const lmRx = (eyeDist / (0.76 * cosYAbs)) * maskScale;
            rx = clamp(lmRx * 0.65 + rx * 0.35, fh * 0.28, fh * 0.68);
            realEyeMidX = (lmLe.x + lmRe.x) * 0.5;
            realEyeMidY = (lmLe.y + lmRe.y) * 0.5;
          }
        }

        // Reserve face mask footprint in collision list
        const fRect = placedRects[basePlacedCount++];
        fRect.x1 = fx - rx;
        fRect.y1 = fy - ry;
        fRect.x2 = fx + rx;
        fRect.y2 = fy + ry + 20;

        const stateKey = `${fx.toFixed(1)},${fy.toFixed(1)},${rx.toFixed(
          0
        )},${ry.toFixed(0)},${fn.smoothYaw.toFixed(1)},${fn.smoothPitch.toFixed(
          1
        )},${fn.smoothRoll.toFixed(1)},${fShift.toFixed(1)},${lmKey}`;

        if (stateKey !== fn.lastStateKey) {
          fn.lastStateKey = stateKey;
          const sinY = Math.sin(yRad);
          const cosY = Math.cos(yRad);
          const sinP = Math.sin(pRad);
          const cosP = Math.cos(pRad);
          const sinR = Math.sin(rRad);
          const cosR = Math.cos(rRad);
          const perspF = 3.2;

          for (let v = 0; v < FACE_VERT_COUNT; v++) {
            const [vx, vy, vz] = FACE_VERTS_3D[v];
            const [px3, py3, pz3] = rotate3D(
              vx,
              vy,
              vz,
              sinY,
              cosY,
              sinP,
              cosP,
              sinR,
              cosR
            );
            const pScale = perspF / (perspF - pz3 * 0.85);
            const vStereo =
              stereoSign !== 0 ? stereoSign * pz3 * 4.8 * depthMult : 0;
            fn.projX[v] = fx + px3 * rx * pScale + vStereo;
            fn.projY[v] = fy + py3 * ry * pScale;
            fn.projZ[v] = pz3;
          }

          // Anchor ENTIRE 3D mask directly onto actual inter-ocular midpoint!
          if (realEyeMidX !== undefined && realEyeMidY !== undefined) {
            const canMidX = (fn.projX[33] + fn.projX[34]) * 0.5;
            const canMidY = (fn.projY[33] + fn.projY[34]) * 0.5;
            const shiftX = clamp(realEyeMidX - canMidX, -rx * 0.45, rx * 0.45);
            const shiftY = clamp(realEyeMidY - canMidY, -ry * 0.45, ry * 0.45);
            for (let v = 0; v < FACE_VERT_COUNT; v++) {
              fn.projX[v] += shiftX;
              fn.projY[v] += shiftY;
            }
          }

          // Gently deform nose, lips, and chin onto exact detected landmarks!
          const maxPull = ry * 0.36;
          if (lmNose) {
            pullVertexToward(fn.projX, fn.projY, 26, lmNose.x, lmNose.y, 0.72, maxPull);
            pullVertexToward(
              fn.projX,
              fn.projY,
              25,
              (lmNose.x + fn.projX[10]) * 0.5,
              (lmNose.y + fn.projY[10]) * 0.5,
              0.42,
              maxPull
            );
          }
          if (lmMl) pullVertexToward(fn.projX, fn.projY, 29, lmMl.x, lmMl.y, 0.65, maxPull);
          if (lmMr) pullVertexToward(fn.projX, fn.projY, 31, lmMr.x, lmMr.y, 0.65, maxPull);
          if (lmMl && lmMr) {
            const mx = (lmMl.x + lmMr.x) * 0.5;
            const my = (lmMl.y + lmMr.y) * 0.5;
            pullVertexToward(fn.projX, fn.projY, 30, mx, my - ry * 0.05, 0.55, maxPull);
            pullVertexToward(fn.projX, fn.projY, 32, mx, my + ry * 0.09, 0.55, maxPull);
          }
          if (lmChin) {
            pullVertexToward(fn.projX, fn.projY, 9, lmChin.x, lmChin.y, 0.72, maxPull);
          }

          // Write smooth organic Bezier contour paths
          fn.jawPath.setAttribute("d", buildSmoothPath(JAW_CHAIN, fn.projX, fn.projY, true));
          fn.browLPath.setAttribute("d", buildSmoothPath(BROW_L_CHAIN, fn.projX, fn.projY, false));
          fn.browRPath.setAttribute("d", buildSmoothPath(BROW_R_CHAIN, fn.projX, fn.projY, false));
          fn.eyeLPath.setAttribute("d", buildSmoothPath(EYE_L_CHAIN, fn.projX, fn.projY, true));
          fn.eyeRPath.setAttribute("d", buildSmoothPath(EYE_R_CHAIN, fn.projX, fn.projY, true));
          fn.noseBridgePath.setAttribute("d", buildSmoothPath(NOSE_BRIDGE_CHAIN, fn.projX, fn.projY, false));
          fn.noseWingPath.setAttribute("d", buildSmoothPath(NOSE_WING_CHAIN, fn.projX, fn.projY, false));
          fn.lipUpperPath.setAttribute("d", buildSmoothPath(LIP_UPPER_CHAIN, fn.projX, fn.projY, false));
          fn.lipLowerPath.setAttribute("d", buildSmoothPath(LIP_LOWER_CHAIN, fn.projX, fn.projY, false));
          fn.meridianPath.setAttribute("d", buildSmoothPath(MERIDIAN_CHAIN, fn.projX, fn.projY, false));
          fn.cheekArcPath.setAttribute("d", buildSmoothPath(CHEEK_ARC_CHAIN, fn.projX, fn.projY, false));
          fn.foreheadArcPath.setAttribute("d", buildSmoothPath(FOREHEAD_ARC_CHAIN, fn.projX, fn.projY, false));

          // Iris & nose tip
          fn.irisL.setAttribute("cx", fn.projX[33].toFixed(1));
          fn.irisL.setAttribute("cy", fn.projY[33].toFixed(1));
          fn.irisR.setAttribute("cx", fn.projX[34].toFixed(1));
          fn.irisR.setAttribute("cy", fn.projY[34].toFixed(1));
          fn.noseTip.setAttribute("cx", fn.projX[26].toFixed(1));
          fn.noseTip.setAttribute("cy", fn.projY[26].toFixed(1));

          // Gaze / head-facing normal ray out from nose tip
          const [nx, ny, nz] = rotate3D(0, 0, 1.05, sinY, cosY, sinP, cosP, sinR, cosR);
          const nScale = perspF / (perspF - nz * 0.85);
          const nStereo = stereoSign !== 0 ? stereoSign * nz * 4.8 * depthMult : 0;
          fn.normalRay.setAttribute("x1", fn.projX[26].toFixed(1));
          fn.normalRay.setAttribute("y1", fn.projY[26].toFixed(1));
          fn.normalRay.setAttribute(
            "x2",
            (fn.projX[26] + nx * rx * 0.42 * nScale + nStereo).toFixed(1)
          );
          fn.normalRay.setAttribute(
            "y2",
            (fn.projY[26] + ny * ry * 0.42 * nScale).toFixed(1)
          );
        }

        // Highlight saved recognized person cleanly on the 3D mask (zero background box!)
        const isMatched = Boolean(f.matchedName);
        if ((isMatched ? "1" : "0") !== fn.lastMatched) {
          fn.lastMatched = isMatched ? "1" : "0";
          fn.jawPath.setAttribute(
            "stroke",
            isMatched ? "rgba(4,120,87,0.95)" : "rgba(5,5,7,0.90)"
          );
          fn.accentBar.style.display = isMatched ? "block" : "none";
          fn.accentBar.style.background = "#047857";
        }

        const fScale = 0.68 + Math.pow(fn.smoothDepth, 1.05) * 0.88;
        const labelRx = clamp(fn.smoothPitch * 0.4, -22, 22);
        const labelRy = clamp(fn.smoothYaw * 0.42, -26, 26);
        const labelRz = clamp(fn.smoothRoll * 0.52, -22, 22);
        const chinScreenY = fn.projY[9] > fy ? fn.projY[9] : fy + ry;
        const lblTransform = `perspective(680px) translate3d(${fn.projX[9].toFixed(
          1
        )}px, ${(chinScreenY + 6).toFixed(1)}px, 0) translateX(-50%) rotateX(${labelRx.toFixed(
          1
        )}deg) rotateY(${labelRy.toFixed(1)}deg) rotateZ(${labelRz.toFixed(
          1
        )}deg) scale(${fScale.toFixed(3)})`;
        if (lblTransform !== fn.lastLabelTransform) {
          fn.lastLabelTransform = lblTransform;
          fn.label.style.transform = lblTransform;
        }

        const displayTitle = isMatched ? f.matchedName : f.label;
        if (fn.title.textContent !== displayTitle) fn.title.textContent = displayTitle;
        const subText = isMatched
          ? f.expression || `${Math.round(f.matchConfidence * 100)}%`
          : f.expression ||
            (Math.abs(fn.smoothYaw) > 12 || Math.abs(fn.smoothPitch) > 10
              ? `${fn.smoothYaw >= 0 ? "+" : ""}${Math.round(fn.smoothYaw)}°/${Math.round(
                  fn.smoothPitch
                )}°`
              : "");
        if (fn.expr.textContent !== subText) {
          fn.expr.textContent = subText;
          fn.expr.style.display = subText ? "block" : "none";
        }

        const op = Math.min(0.96, f.confidence).toFixed(2);
        if (op !== fn.lastOpacity) {
          fn.lastOpacity = op;
          fn.group.style.opacity = op;
          fn.label.style.opacity = op;
        }
      }

      // 2) 15 independent worker-bound object/person/action slots (strict 1:1 with worker threads!)
      slotActiveFlag.fill(0);
      let validActive = 0;
      for (let s = 0; s < nodeCount; s++) {
        const tr = tracker.getSlotSnapshot(s);
        if (!tr) continue;

        const isNewBinding = nodes[s].boundId !== tr.id;
        const stereoDepthShiftInit =
          stereoSign !== 0
            ? stereoSign * (convBase + ((isNewBinding ? tr.depth : nodes[s].smoothDepth) - 0.35) * 16 * depthMult)
            : convBase;
        const leadPxX = clamp(
          tr.vx * VELOCITY_LEAD_SEC * renderW * z * leadDirX,
          -24,
          24
        );
        const leadPxY = clamp(tr.vy * VELOCITY_LEAD_SEC * renderH * z, -24, 24);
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
        // Skip & clear immediately if object center left the visible screen (never stick to edges!)
        if (rawScreenX < -8 || rawScreenX > cw + 8 || rawScreenY < -8 || rawScreenY > ch + 8) {
          continue;
        }

        slotActiveFlag[s] = 1;
        const node = nodes[s];
        const stationaryObj =
          shakeLevel < 0.08 &&
          Math.hypot(tr.vx, tr.vy) < 0.015 &&
          tr.motionEnergy < 0.08;

        const isHorizPlane = tr.plane === "floor" || tr.plane === "table";
        const adjTiltX = clamp(
          tr.tiltX + (isHorizPlane ? floorOff : tr.plane === "ceiling" ? -floorOff : 0),
          -65,
          65
        );

        if (isNewBinding) {
          node.smoothDepth = tr.depth;
          node.smoothTiltX = adjTiltX;
          node.smoothTiltY = tr.tiltY;
          node.smoothRoll = tr.roll;
        } else {
          if (Math.abs(tr.depth - node.smoothDepth) > 0.02) {
            node.smoothDepth += (tr.depth - node.smoothDepth) * 0.2;
          }
          if (Math.abs(adjTiltX - node.smoothTiltX) > 1.2) {
            node.smoothTiltX += (adjTiltX - node.smoothTiltX) * 0.28;
          }
          if (Math.abs(tr.tiltY - node.smoothTiltY) > 1.2) {
            node.smoothTiltY += (tr.tiltY - node.smoothTiltY) * 0.26;
          }
          if (Math.abs(tr.roll - node.smoothRoll) > 1.2) {
            node.smoothRoll += (tr.roll - node.smoothRoll) * 0.28;
          }
        }

        const stereoDepthShift =
          stereoSign !== 0
            ? stereoSign * (convBase + (node.smoothDepth - 0.35) * 16 * depthMult)
            : convBase;

        const [warpAnchorX, warpAnchorY] = projectWarp(
          rawCx,
          rawCy,
          stereoDepthShift,
          leadPxX,
          leadPxY
        );
        const targetX = clamp(warpAnchorX, 8, cw - 14);
        const targetY = clamp(warpAnchorY, minY, maxY);

        const [targetSegX, targetSegY] = projectWarp(
          tr.segCx,
          tr.segCy,
          stereoDepthShift,
          leadPxX,
          leadPxY
        );
        const targetSegW = clamp(tr.segW * renderW * z, isCompact ? 24 : 34, cw * 0.85);
        const targetSegH = clamp(tr.segH * renderH * z, isCompact ? 24 : 34, ch * 0.85);

        node.kind = tr.kind;
        node.boxW = tr.w * renderW * z;
        node.boxH = tr.h * renderH * z;
        node.occluded = tr.occluded;
        node.motionEnergy = tr.motionEnergy;

        const gazeBoost = gazeFocusedNodeId === tr.id ? 1.1 : 1;
        const targetScale = (0.6 + Math.pow(node.smoothDepth, 1.05) * 1.02) * gazeBoost;

        if (isNewBinding || !node.hasFilter) {
          node.boundId = tr.id;
          node.hasFilter = true;
          node.xPrev = targetX;
          node.yPrev = targetY;
          node.dxPrev = 0;
          node.dyPrev = 0;
          node.lastFilterMs = nowMs;
          node.smoothX = targetX;
          node.smoothY = targetY;
          node.smoothSegX = targetSegX;
          node.smoothSegY = targetSegY;
          node.smoothSegW = targetSegW;
          node.smoothSegH = targetSegH;
          node.labelOffX = 12;
          node.labelOffY = 0;
          node.labelX = clamp(targetX + 12, 12, cw - baseLabelW * targetScale);
          node.labelY = targetY;
          node.smoothScale = targetScale;
        } else {
          const dtSec = clamp((nowMs - node.lastFilterMs) / 1000, 0.004, 0.08);
          node.lastFilterMs = nowMs;
          const rawDist = Math.hypot(targetX - node.smoothX, targetY - node.smoothY);
          // Rock-solid stationary hysteresis lock: motionless objects stay 0.00px still!
          if (stationaryObj && rawDist < 2.2) {
            node.xPrev = node.smoothX;
            node.yPrev = node.smoothY;
            node.dxPrev = 0;
            node.dyPrev = 0;
          } else {
            const objNormSpeed = Math.hypot(tr.vx, tr.vy);
            const objDyn = clamp(
              Math.max(tr.motionEnergy * 0.7, (objNormSpeed - 0.04) / 0.55),
              0,
              1
            );
            const dyn = Math.max(shakeLevel, objDyn);
            const prevDist = Math.hypot(targetX - node.xPrev, targetY - node.yPrev);
            if (prevDist > 16 || dyn > 0.45) {
              node.xPrev = targetX;
              node.yPrev = targetY;
              node.smoothX = targetX;
              node.smoothY = targetY;
            } else {
              const minCutoff = EURO_MIN_CUTOFF + dyn * 5.0;
              const beta = EURO_BETA + dyn * 0.14;
              const rawGate = 0.25 - dyn * 0.18;
              const outDeadband = 0.15 - dyn * 0.1;
              const measX = prevDist < rawGate ? node.xPrev : targetX;
              const measY = prevDist < rawGate ? node.yPrev : targetY;
              const dAlpha = euroAlpha(EURO_D_CUTOFF, dtSec);
              const fDx = dAlpha * ((measX - node.xPrev) / dtSec) + (1 - dAlpha) * node.dxPrev;
              const fDy = dAlpha * ((measY - node.yPrev) / dtSec) + (1 - dAlpha) * node.dyPrev;
              node.dxPrev = fDx;
              node.dyPrev = fDy;
              const aX = euroAlpha(minCutoff + beta * Math.abs(fDx), dtSec);
              const aY = euroAlpha(minCutoff + beta * Math.abs(fDy), dtSec);
              const filteredX = aX * measX + (1 - aX) * node.xPrev;
              const filteredY = aY * measY + (1 - aY) * node.yPrev;
              node.xPrev = filteredX;
              node.yPrev = filteredY;
              if (Math.hypot(filteredX - node.smoothX, filteredY - node.smoothY) >= outDeadband) {
                node.smoothX = filteredX;
                node.smoothY = filteredY;
              }
            }
          }
          if (!stationaryObj || Math.hypot(targetSegX - node.smoothSegX, targetSegY - node.smoothSegY) >= 2.2) {
            node.smoothSegX = targetSegX;
            node.smoothSegY = targetSegY;
          }
          if (Math.abs(targetSegW - node.smoothSegW) >= 2) {
            node.smoothSegW += (targetSegW - node.smoothSegW) * 0.35;
          }
          if (Math.abs(targetSegH - node.smoothSegH) >= 2) {
            node.smoothSegH += (targetSegH - node.smoothSegH) * 0.35;
          }
          if (Math.abs(targetScale - node.smoothScale) >= 0.012) {
            node.smoothScale += (targetScale - node.smoothScale) * 0.24;
          }
        }

        let subParts = "";
        if (tr.action) subParts = tr.action;
        if (tr.distance) subParts = subParts ? `${subParts} · ${tr.distance}` : tr.distance;
        const planeHint = PLANE_LABELS[tr.plane];
        if (planeHint && tr.kind === "object") {
          subParts = subParts ? `${subParts} · ${planeHint}` : planeHint;
        }
        if (!tr.action && tr.detail) {
          subParts = subParts ? `${subParts} · ${tr.detail}` : tr.detail;
        }

        if (node.title.textContent !== tr.label) node.title.textContent = tr.label;
        if (node.detail.textContent !== subParts) {
          node.detail.textContent = subParts;
          node.detail.style.display = subParts ? "block" : "none";
        }

        // Articulated human pose skeleton with signature cache (zero redundant DOM updates when still!)
        const skel = node.skeleton;
        if (skelOn && tr.kind === "person" && tr.pose.length >= 2) {
          const boneStrokeW = (
            (isCompact ? 1.05 : 1.35) + node.smoothDepth * (isCompact ? 0.7 : 1.15)
          ).toFixed(2);
          let skelSig = `${boneStrokeW}:`;
          for (let j = 0; j < tr.pose.length; j++) {
            const pt = tr.pose[j];
            const [jx, jy] = projectWarp(pt.x, pt.y, stereoDepthShift, leadPxX, leadPxY);
            jointScreen[pt.p] = { x: jx, y: jy };
            skelSig += `${pt.p}${jx.toFixed(0)},${jy.toFixed(0)}`;
          }

          if (skelSig !== skel.lastSig) {
            skel.lastSig = skelSig;
            const updateStrokeW = boneStrokeW !== skel.lastStrokeW;
            if (updateStrokeW) skel.lastStrokeW = boneStrokeW;

            for (let j = 0; j < JOINT_IDS.length; j++) {
              const jId = JOINT_IDS[j];
              const coords = jointScreen[jId];
              const circle = skel.joints[jId];
              if (coords && circle) {
                circle.setAttribute("cx", coords.x.toFixed(1));
                circle.setAttribute("cy", coords.y.toFixed(1));
                if (updateStrokeW) {
                  const jr =
                    jId === "nose"
                      ? (isCompact ? 2.0 : 2.6) + node.smoothDepth * 1.3
                      : (isCompact ? 1.5 : 1.9) + node.smoothDepth * 1.1;
                  circle.setAttribute("r", jr.toFixed(1));
                }
                circle.style.display = "block";
              } else if (circle) {
                circle.style.display = "none";
              }
            }
            for (let b = 0; b < SKELETON_BONES.length; b++) {
              const [pA, pB] = SKELETON_BONES[b];
              const a = jointScreen[pA];
              const c = jointScreen[pB];
              const line = skel.bones[b];
              if (a && c) {
                line.setAttribute("x1", a.x.toFixed(1));
                line.setAttribute("y1", a.y.toFixed(1));
                line.setAttribute("x2", c.x.toFixed(1));
                line.setAttribute("y2", c.y.toFixed(1));
                if (updateStrokeW) line.setAttribute("stroke-width", boneStrokeW);
                line.style.display = "block";
              } else {
                line.style.display = "none";
              }
            }

            const nose = jointScreen.nose;
            const le = jointScreen.le;
            const re = jointScreen.re;
            const ls = jointScreen.ls;
            const rs = jointScreen.rs;
            const lh = jointScreen.lh;
            const rh = jointScreen.rh;

            if (nose && ls && rs) {
              skel.neckLine.setAttribute("x1", nose.x.toFixed(1));
              skel.neckLine.setAttribute("y1", nose.y.toFixed(1));
              skel.neckLine.setAttribute("x2", ((ls.x + rs.x) * 0.5).toFixed(1));
              skel.neckLine.setAttribute("y2", ((ls.y + rs.y) * 0.5).toFixed(1));
              skel.neckLine.style.display = "block";
            } else {
              skel.neckLine.style.display = "none";
            }

            if (ls && rs && lh && rh) {
              skel.spineLine.setAttribute("x1", ((ls.x + rs.x) * 0.5).toFixed(1));
              skel.spineLine.setAttribute("y1", ((ls.y + rs.y) * 0.5).toFixed(1));
              skel.spineLine.setAttribute("x2", ((lh.x + rh.x) * 0.5).toFixed(1));
              skel.spineLine.setAttribute("y2", ((lh.y + rh.y) * 0.5).toFixed(1));
              skel.spineLine.style.display = "block";
            } else {
              skel.spineLine.style.display = "none";
            }

            if (le && re && nose) {
              const hCx = (le.x + re.x + nose.x) / 3;
              const hCy = (le.y + re.y) * 0.5 + (nose.y - (le.y + re.y) * 0.5) * 0.28;
              const eyeDist = Math.hypot(re.x - le.x, re.y - le.y);
              const rxHead = Math.max(8, eyeDist * 1.15);
              const ryHead = Math.max(10, eyeDist * 1.48);
              const headAngle = (Math.atan2(re.y - le.y, re.x - le.x) * 180) / Math.PI;
              let coveredByMask = false;
              if (faceOn) {
                for (let fi = 0; fi < faceCount; fi++) {
                  const fpx = projectX(faces[fi].cx, stereoDepthShift);
                  const fpy = projectY(faces[fi].cy);
                  if (Math.hypot(fpx - hCx, fpy - hCy) < rxHead * 2.2) {
                    coveredByMask = true;
                    break;
                  }
                }
              }
              if (!coveredByMask) {
                skel.headOval.setAttribute("cx", hCx.toFixed(1));
                skel.headOval.setAttribute("cy", hCy.toFixed(1));
                skel.headOval.setAttribute("rx", rxHead.toFixed(1));
                skel.headOval.setAttribute("ry", ryHead.toFixed(1));
                skel.headOval.setAttribute(
                  "transform",
                  `rotate(${headAngle.toFixed(1)} ${hCx.toFixed(1)} ${hCy.toFixed(1)})`
                );
                skel.headOval.style.display = "block";
              } else {
                skel.headOval.style.display = "none";
              }
            } else {
              skel.headOval.style.display = "none";
            }
          }
          for (let j = 0; j < JOINT_IDS.length; j++) {
            delete jointScreen[JOINT_IDS[j]];
          }

          const skelOp = Math.min(0.95, tr.confidence).toFixed(2);
          if (skelOp !== skel.lastOpacity) {
            skel.lastOpacity = skelOp;
            skel.group.style.opacity = skelOp;
          }
          skel.visible = true;
        } else if (skel.visible) {
          skel.lastOpacity = "0";
          skel.group.style.opacity = "0";
          skel.visible = false;
        }

        depthOrder[validActive++] = s;
      }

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

      let placedCount = basePlacedCount;
      for (let k = 0; k < validActive; k++) {
        const s = depthOrder[k];
        const node = nodes[s];
        const tr = tracker.getSlotSnapshot(s);
        if (!tr) continue;

        const estLabelW = baseLabelW * node.smoothScale;
        const estLabelH = baseLabelH * node.smoothScale;
        const halfH = estLabelH * 0.5;
        const maxLabelX = Math.max(12, cw - estLabelW - 8);

        let chosenX = clamp(node.smoothX + 12, 8, maxLabelX);
        let chosenY = clamp(node.smoothY, minY, maxY);
        let deflected = false;

        if (placedCount > 0 || node.occluded) {
          const offsetsX = [12, 12, 12, -(estLabelW + 10), 12, -(estLabelW + 10), 12];
          const offsetsY = [
            0,
            -(estLabelH + 10),
            estLabelH + 10,
            0,
            -(estLabelH * 2 + 12),
            -(estLabelH + 8),
            estLabelH * 2 + 12,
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

            let insideForeground = false;
            if (k > 0) {
              for (let fk = 0; fk < k; fk++) {
                const fn = nodes[depthOrder[fk]];
                if (fn.smoothDepth > node.smoothDepth + 0.16) {
                  const fx1 = fn.smoothX - fn.boxW * 0.42;
                  const fy1 = fn.smoothY - fn.boxH * 0.42;
                  const fx2 = fn.smoothX + fn.boxW * 0.42;
                  const fy2 = fn.smoothY + fn.boxH * 0.42;
                  if (
                    tx + estLabelW * 0.5 > fx1 &&
                    tx + estLabelW * 0.5 < fx2 &&
                    ty > fy1 &&
                    ty < fy2
                  ) {
                    insideForeground = true;
                    break;
                  }
                }
              }
            }

            const penalty =
              (hitsLabel ? 1000 : 0) +
              (insideForeground ? 140 : 0) +
              c * 8 +
              Math.hypot(tx - (node.smoothX + 12), ty - node.smoothY) * 0.2;

            if (penalty < bestScore) {
              bestScore = penalty;
              chosenX = tx;
              chosenY = ty;
              deflected = c > 0 || insideForeground;
              if (!hitsLabel && !insideForeground) break;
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

        if (!deflected) {
          if (Math.hypot(chosenX - node.labelX, chosenY - node.labelY) >= 1.5) {
            node.labelX = chosenX;
            node.labelY = chosenY;
          }
        } else {
          const d = Math.hypot(chosenX - node.labelX, chosenY - node.labelY);
          if (d > 120) {
            node.labelX = chosenX;
            node.labelY = chosenY;
          } else if (d >= 1.5) {
            node.labelX += (chosenX - node.labelX) * 0.45;
            node.labelY += (chosenY - node.labelY) * 0.45;
          }
        }
        node.labelOffX = node.labelX - node.smoothX;
        node.labelOffY = node.labelY - node.smoothY;

        // Atmospheric depth cue: far objects soften naturally while near objects remain crisp
        const depthFade = 0.52 + Math.pow(node.smoothDepth, 0.9) * 0.48;
        const occFactor = node.occluded ? 0.84 : 1.0;
        const gazeAlpha = gazeFocusedNodeId === tr.id ? 1.0 : 0.99;
        const targetOpacity = clamp(
          (tr.confidence - 0.14) * 1.45 * depthFade * occFactor,
          0,
          gazeAlpha
        );
        node.smoothOpacity += (targetOpacity - node.smoothOpacity) * 0.38;

        const zStr = String(10 + Math.round(node.smoothDepth * 29));
        if (zStr !== node.lastZIndex) {
          node.lastZIndex = zStr;
          node.anchorDot.style.zIndex = zStr;
          node.segBox.style.zIndex = String(
            Math.max(8, 10 + Math.round(node.smoothDepth * 29) - 1)
          );
          node.labelRoot.style.zIndex = String(14 + Math.round(node.smoothDepth * 29));
        }

        const kindKey = `${node.kind}:${node.occluded ? 1 : 0}`;
        if (kindKey !== node.lastKindStyle) {
          node.lastKindStyle = kindKey;
          if (node.kind === "person") {
            node.accentBar.style.background = "#047857";
            node.anchorCore.style.background = "#10b981";
            node.anchorPulse.style.display = "none";
            for (let c = 0; c < 4; c++) {
              node.segCorners[c].style.borderColor = "rgba(4,120,87,0.92)";
            }
          } else if (node.kind === "action") {
            node.accentBar.style.background = "#b45309";
            node.anchorCore.style.background = "#f59e0b";
            node.anchorPulse.style.display = "block";
            for (let c = 0; c < 4; c++) {
              node.segCorners[c].style.borderColor = "rgba(180,83,9,0.92)";
            }
          } else {
            node.accentBar.style.background = "#050507";
            node.anchorCore.style.background = "rgba(255,255,255,0.96)";
            node.anchorPulse.style.display = "none";
          }
          node.title.className = isCompact
            ? `font-sans text-[9.5px] font-bold tracking-[0.015em] ${
                node.occluded ? "hud-label-ink-occ" : "hud-label-ink"
              }`
            : `font-sans text-[12px] font-bold tracking-[0.015em] ${
                node.occluded ? "hud-label-ink-occ" : "hud-label-ink"
              }`;
        }

        const rawTiltX = node.smoothTiltX;
        const rawTiltY = mirror ? -node.smoothTiltY : node.smoothTiltY;
        const rawRoll = (mirror ? -node.smoothRoll : node.smoothRoll) + gyroRoll * 0.45;
        const showPlane =
          tr.plane !== "front" || Math.abs(rawTiltX) > 9 || Math.abs(rawTiltY) > 9;
        const nextOpacity = node.smoothOpacity.toFixed(2);

        // Grounding contact shadow projected onto horizontal/supporting planes
        const showShadow =
          tr.plane === "floor" || tr.plane === "table" || node.kind === "person";
        if (showShadow) {
          const shCx = node.smoothX;
          const shCy = clamp(
            node.smoothY +
              (node.kind === "person" ? node.smoothSegH * 0.44 : node.boxH * 0.34),
            12,
            ch - 8
          );
          const shRx = clamp(node.boxW * 0.36, isCompact ? 10 : 14, isCompact ? 38 : 54);
          const shRy = clamp(shRx * (0.28 + (1 - Math.abs(rawTiltX) / 90) * 0.14), 3, 18);
          const shOp = (node.smoothOpacity * (0.22 + node.smoothDepth * 0.32)).toFixed(2);
          const shKey = `${shCx.toFixed(0)},${shCy.toFixed(0)},${shRx.toFixed(0)},${shRy.toFixed(0)},${shOp}`;
          if (shKey !== node.lastShadowState) {
            node.lastShadowState = shKey;
            node.planeShadow.setAttribute("cx", shCx.toFixed(1));
            node.planeShadow.setAttribute("cy", shCy.toFixed(1));
            node.planeShadow.setAttribute("rx", shRx.toFixed(1));
            node.planeShadow.setAttribute("ry", shRy.toFixed(1));
            node.planeShadow.setAttribute(
              "transform",
              `rotate(${gyroRoll.toFixed(1)} ${shCx.toFixed(1)} ${shCy.toFixed(1)})`
            );
            node.planeShadow.style.opacity = shOp;
          }
        } else if (node.lastShadowState !== "0") {
          node.lastShadowState = "0";
          node.planeShadow.style.opacity = "0";
        }

        if (showPlane) {
          const tX = rawTiltX * DEG2RAD;
          const tY = rawTiltY * DEG2RAD;
          const tR = rawRoll * DEG2RAD;
          const sinX = Math.sin(tX);
          const cosX = Math.cos(tX);
          const sinY = Math.sin(tY);
          const cosY = Math.cos(tY);
          const sinR = Math.sin(tR);
          const cosR = Math.cos(tR);
          const qRadius = (isCompact ? 11 : 16) * (0.72 + node.smoothDepth * 0.52);

          let ptsStr = "";
          for (let q = 0; q < 4; q++) {
            const [lx, ly] = PLANE_QUAD_LOCAL[q];
            const [rx3, ry3, rz3] = rotate3D(lx, ly, 0, sinY, cosY, sinX, cosX, sinR, cosR);
            const pS = 3.0 / (3.0 - rz3 * 0.72);
            ptsStr +=
              (q === 0 ? "" : " ") +
              `${(node.smoothX + rx3 * qRadius * pS).toFixed(1)},${(
                node.smoothY +
                ry3 * qRadius * pS
              ).toFixed(1)}`;
          }
          const [nx3, ny3, nz3] = rotate3D(0, 0, 1.45, sinY, cosY, sinX, cosX, sinR, cosR);
          const nS = 3.0 / (3.0 - nz3 * 0.72);
          const nx2 = (node.smoothX + nx3 * qRadius * nS).toFixed(1);
          const ny2 = (node.smoothY + ny3 * qRadius * nS).toFixed(1);
          const pKey = `${ptsStr}|${nx2},${ny2}|${nextOpacity}`;
          if (pKey !== node.lastPlaneState) {
            node.lastPlaneState = pKey;
            node.planePoly.setAttribute("points", ptsStr);
            node.planePoly.style.opacity = (node.smoothOpacity * 0.78).toFixed(2);
            node.planeNormal.setAttribute("x1", node.smoothX.toFixed(1));
            node.planeNormal.setAttribute("y1", node.smoothY.toFixed(1));
            node.planeNormal.setAttribute("x2", nx2);
            node.planeNormal.setAttribute("y2", ny2);
            node.planeNormal.style.opacity = (node.smoothOpacity * 0.85).toFixed(2);
          }
        } else if (node.lastPlaneState !== "0") {
          node.lastPlaneState = "0";
          node.planePoly.style.opacity = "0";
          node.planeNormal.style.opacity = "0";
        }

        const vPxX = tr.vx * renderW * z * leadDirX * 0.095;
        const vPxY = tr.vy * renderH * z * 0.095;
        const vLen = Math.hypot(vPxX, vPxY);
        if (vLen > 8) {
          const cap = Math.min(34, vLen) / vLen;
          const vx2 = (node.smoothX + vPxX * cap).toFixed(1);
          const vy2 = (node.smoothY + vPxY * cap).toFixed(1);
          const vKey = `${node.smoothX.toFixed(1)},${node.smoothY.toFixed(1)},${vx2},${vy2},${nextOpacity}`;
          if (vKey !== node.lastVelState) {
            node.lastVelState = vKey;
            node.velocityTick.setAttribute("x1", node.smoothX.toFixed(1));
            node.velocityTick.setAttribute("y1", node.smoothY.toFixed(1));
            node.velocityTick.setAttribute("x2", vx2);
            node.velocityTick.setAttribute("y2", vy2);
            node.velocityTick.style.opacity = (node.smoothOpacity * 0.85).toFixed(2);
          }
        } else if (node.lastVelState !== "0") {
          node.lastVelState = "0";
          node.velocityTick.style.opacity = "0";
        }

        const nextAnchorTransform = `translate3d(${node.smoothX.toFixed(1)}px, ${node.smoothY.toFixed(
          1
        )}px, 0)`;
        if (nextAnchorTransform !== node.lastAnchorTransform) {
          node.lastAnchorTransform = nextAnchorTransform;
          node.anchorDot.style.transform = nextAnchorTransform;
        }

        const showSeg = node.kind === "person" || node.kind === "action";
        if (showSeg) {
          const sx = node.smoothSegX - node.smoothSegW * 0.5;
          const sy = node.smoothSegY - node.smoothSegH * 0.5;
          const nextSegTransform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)`;
          if (nextSegTransform !== node.lastSegTransform) {
            node.lastSegTransform = nextSegTransform;
            node.segBox.style.transform = nextSegTransform;
          }
          const nextSegW = `${node.smoothSegW.toFixed(0)}px`;
          const nextSegH = `${node.smoothSegH.toFixed(0)}px`;
          if (nextSegW !== node.lastSegW) {
            node.lastSegW = nextSegW;
            node.segBox.style.width = nextSegW;
          }
          if (nextSegH !== node.lastSegH) {
            node.lastSegH = nextSegH;
            node.segBox.style.height = nextSegH;
          }
        }

        const cssRx = clamp(rawTiltX * 0.62, -38, 38);
        const cssRy = clamp(rawTiltY * 0.58, -36, 36);
        const cssRz = clamp(rawRoll * 0.65, -24, 24);
        const nextLabelTransform = `perspective(680px) translate3d(${node.labelX.toFixed(
          1
        )}px, ${(node.labelY - baseLabelH * 0.5).toFixed(1)}px, 0) rotateX(${cssRx.toFixed(
          1
        )}deg) rotateY(${cssRy.toFixed(1)}deg) rotateZ(${cssRz.toFixed(
          1
        )}deg) scale(${node.smoothScale.toFixed(3)})`;
        if (nextLabelTransform !== node.lastLabelTransform) {
          node.lastLabelTransform = nextLabelTransform;
          node.labelRoot.style.transform = nextLabelTransform;
        }

        if (nextOpacity !== node.lastOpacity) {
          node.lastOpacity = nextOpacity;
          node.anchorDot.style.opacity = node.occluded
            ? (node.smoothOpacity * 0.72).toFixed(2)
            : nextOpacity;
          node.segBox.style.opacity = showSeg
            ? (node.smoothOpacity * (node.kind === "person" ? 0.85 : 0.78)).toFixed(2)
            : "0";
          node.labelRoot.style.opacity = nextOpacity;
        } else if (!showSeg && node.segBox.style.opacity !== "0") {
          node.segBox.style.opacity = "0";
        }

        const disp = Math.hypot(node.labelX - node.smoothX, node.labelY - node.smoothY);
        if (disp > 18 || node.occluded) {
          const lx1 = node.smoothX.toFixed(1);
          const ly1 = node.smoothY.toFixed(1);
          const lx2 = (
            node.labelX > node.smoothX
              ? node.labelX - 2
              : node.labelX + estLabelW * 0.9
          ).toFixed(1);
          const ly2 = node.labelY.toFixed(1);
          const dash = node.occluded ? "2.5 3" : "none";
          const lState = `${lx1},${ly1},${lx2},${ly2},${dash},${nextOpacity}`;
          if (lState !== node.lastLineState) {
            node.lastLineState = lState;
            node.leaderLine.setAttribute("x1", lx1);
            node.leaderLine.setAttribute("y1", ly1);
            node.leaderLine.setAttribute("x2", lx2);
            node.leaderLine.setAttribute("y2", ly2);
            node.leaderLine.setAttribute("stroke-dasharray", dash);
            node.leaderLine.style.opacity = (node.smoothOpacity * 0.7).toFixed(2);
          }
        } else if (node.lastLineState !== "0") {
          node.lastLineState = "0";
          node.leaderLine.style.opacity = "0";
        }
      }

      for (let i = 0; i < nodeCount; i++) {
        if (slotActiveFlag[i]) continue;
        fadeSlotNode(nodes[i]);
      }

      // 3) Hands-free Gaze-Focus Dwell: aim center reticle at a room pin or object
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
            const dwellDuration = hitPinIdx >= 0 ? 1000 : 550;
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
              gRing.style.opacity = "0.9";
            }

            if (prog >= 1) {
              if (hitPinIdx >= 0) {
                const pin = pins[hitPinIdx];
                const cdUntil = pinCooldownUntil.get(pin.id) ?? 0;
                if (nowMs >= cdUntil) {
                  pinCooldownUntil.set(pin.id, nowMs + 4500);
                  gazeStartMs = nowMs + 800;
                  // Only trigger callback from left/mono eye so stereo mode doesn't double-fire!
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

    const unsub = trackerRef.current?.addSlotListener((slotIdx) => {
      if (slotIdx >= 0) {
        updateSingleSlot(slotIdx, performance.now());
      } else {
        renderScene(performance.now(), false);
      }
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
      className="pointer-events-none absolute inset-0 overflow-hidden z-[5]"
      style={{ contain: "layout style" }}
      aria-hidden="true"
    >
      <video
        ref={videoRef}
        muted
        playsInline
        autoPlay
        className="pointer-events-none absolute w-[1px] h-[1px] opacity-0 -left-10 -top-10"
        aria-hidden="true"
      />

      {/* Bare black-ink Spatial Room Voice Pins (move 1:1 with room ego-motion) */}
      {roomPins.slice(0, MAX_PINS).map((pin, idx) => (
        <div
          key={pin.id}
          ref={(el) => {
            pinElsRef.current[idx] = el;
          }}
          className="absolute top-0 left-0 will-change-transform flex items-center gap-1 opacity-0 hud-plane-label z-30"
          style={{ transform: "translate3d(-200px, -200px, 0)" }}
        >
          <span
            className="inline-block w-2 h-2 rotate-45 border-[1.5px] border-zinc-950 bg-emerald-500 hud-seg-glow shrink-0"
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
              className={`font-sans font-bold hud-label-ink ${
                compact ? "text-[8.5px]" : "text-[11px]"
              }`}
            >
              {pin.audioUrl ? `▸ ${pin.label}` : pin.label}
            </span>
            {pin.transcript && (
              <span
                className={`font-mono font-semibold hud-label-ink-sub max-w-[140px] truncate ${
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
              className="ml-0.5 text-[11px] font-bold text-zinc-950/70 hover:text-zinc-950 hud-label-ink cursor-pointer leading-none px-1"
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
