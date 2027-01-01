import {
  LabelWorkerPool,
  type TrackKind,
  type WorkerTrackState,
} from "./labelWorkerPool";

export type { TrackKind };

export type PlaneKind = "wall" | "floor" | "table" | "ceiling" | "front" | "angled";

export interface PoseJoint {
  /** Joint id: nose, le, re, ls, rs, lel, rel, lw, rw, lh, rh, lk, rk, la, ra */
  p: string;
  /** Normalized 0..1 coordinates in raw unmirrored camera frame */
  x: number;
  y: number;
}

export interface FaceLandmark {
  /** Landmark id: le, re, nose, ml, mr, chin */
  p: string;
  /** Normalized 0..1 coordinates in raw unmirrored camera frame */
  x: number;
  y: number;
}

export interface DetectedFaceInput {
  label?: string;
  matchedName?: string;
  matchConfidence?: number;
  expression?: string;
  depth?: number;
  yaw?: number;
  pitch?: number;
  roll?: number;
  lm?: FaceLandmark[];
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface FaceSnapshot {
  id: number;
  label: string;
  matchedName: string;
  matchConfidence: number;
  expression: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  depth: number;
  yaw: number;
  pitch: number;
  roll: number;
  confidence: number;
  lm: readonly FaceLandmark[];
}

export interface DetectedObjectInput {
  kind?: TrackKind;
  label: string;
  action?: string;
  detail?: string;
  distance?: string;
  depth?: number;
  plane?: PlaneKind;
  tiltX?: number;
  tiltY?: number;
  roll?: number;
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
  pose?: PoseJoint[];
  polygon?: [number, number][];
  isSelected?: boolean;
  isSegmented?: boolean;
  notes?: string;
}

export interface AiAnnotationInput {
  label: string;
  kind?: TrackKind;
  ocrText?: string;
  style?: "box" | "text" | "contour" | "marker";
  color?: string;
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
  confidence?: number;
  notes?: string;
}

export interface TrackedObjectSnapshot {
  id: number;
  kind: TrackKind;
  label: string;
  action: string;
  detail: string;
  distance: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  segCx: number;
  segCy: number;
  segW: number;
  segH: number;
  motionEnergy: number;
  vx: number;
  vy: number;
  depth: number;
  plane: PlaneKind;
  tiltX: number;
  tiltY: number;
  roll: number;
  occluded: boolean;
  confidence: number;
  pose: readonly PoseJoint[];
  isSelected?: boolean;
  isSegmented?: boolean;
  highlightColor?: string;
  polygon?: readonly [number, number][];
  customNotes?: string;
  ocrText?: string;
  annotationStyle?: "box" | "text" | "contour" | "marker";
  isAiAnnotation?: boolean;
}

export interface MotionTelemetry {
  shakeLevel: number;
  camSpeed: number;
  camShiftX: number;
  camShiftY: number;
  cumShiftX: number;
  cumShiftY: number;
  avgLuma: number;
}

export interface SceneChangeInfo {
  diff: number;
  movedRatio: number;
  hotRatio: number;
}

interface InternalTrack {
  active: boolean;
  id: number;
  kind: TrackKind;
  label: string;
  action: string;
  detail: string;
  distance: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  segCx: number;
  segCy: number;
  segW: number;
  segH: number;
  motionEnergy: number;
  vx: number;
  vy: number;
  depth: number;
  hasAiDepth: boolean;
  plane: PlaneKind;
  tiltX: number;
  tiltY: number;
  roll: number;
  occluded: boolean;
  patch: Float32Array;
  patchReady: boolean;
  confidence: number;
  lastAiUpdateMs: number;
  missedAiCount: number;
  blurCoastFrames: number;
  isLocalFallback?: boolean;
  /** Live skeleton joints stored in grid coords (0..GW, 0..GH), shifted in lockstep with track */
  poseGrid: PoseJoint[];
  isSelected?: boolean;
  isSegmented?: boolean;
  highlightColor?: string;
  polygonGrid?: [number, number][];
  customNotes?: string;
  ocrText?: string;
  annotationStyle?: "box" | "text" | "contour" | "marker";
  isAiAnnotation?: boolean;
  aiAnnotationUntilMs?: number;
}

interface InternalFace {
  active: boolean;
  id: number;
  label: string;
  matchedName: string;
  matchConfidence: number;
  expression: string;
  cx: number;
  cy: number;
  w: number;
  h: number;
  depth: number;
  yaw: number;
  pitch: number;
  roll: number;
  lmGrid: FaceLandmark[];
  confidence: number;
  lastUpdateMs: number;
  isNative: boolean;
}

const GW = 160;
const GH = 90;
const PATCH_W = 11;
const PATCH_H = 11;
const PATCH_LEN = PATCH_W * PATCH_H;
const MAX_TRACKS = 15;
const MAX_FACES = 4;

const FP_W = 40;
const FP_H = 22;
const FP_LEN = FP_W * FP_H;

const EGO_COLS = [28, 62, 98, 132];
const EGO_ROWS = [20, 45, 70];
const EGO_TILE_COUNT = EGO_COLS.length * EGO_ROWS.length;
const EGO_HALF_W = 6;
const EGO_HALF_H = 5;
const EGO_MAX_X = 24;
const EGO_MAX_Y = 16;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function medianInPlace(arr: Float32Array, count: number): number {
  for (let i = 1; i < count; i++) {
    const key = arr[i];
    let j = i - 1;
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j];
      j--;
    }
    arr[j + 1] = key;
  }
  const mid = count >> 1;
  return (count & 1) === 1 ? arr[mid] : (arr[mid - 1] + arr[mid]) * 0.5;
}

function samplePatch(
  luma: Uint8Array,
  cx: number,
  cy: number,
  halfSpanX: number,
  halfSpanY: number,
  out: Float32Array
): boolean {
  let mean = 0;
  let idx = 0;
  for (let py = 0; py < PATCH_H; py++) {
    const fy = (py / (PATCH_H - 1)) * 2 - 1;
    const gy = clamp(Math.round(cy + fy * halfSpanY), 0, GH - 1);
    const rowOff = gy * GW;
    for (let px = 0; px < PATCH_W; px++) {
      const fx = (px / (PATCH_W - 1)) * 2 - 1;
      const gx = clamp(Math.round(cx + fx * halfSpanX), 0, GW - 1);
      const val = luma[rowOff + gx];
      out[idx++] = val;
      mean += val;
    }
  }
  mean /= PATCH_LEN;

  let energy = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const d = out[i] - mean;
    out[i] = d;
    energy += d * d;
  }
  const std = Math.sqrt(energy);
  if (std < 16) return false;

  const inv = 1 / std;
  for (let i = 0; i < PATCH_LEN; i++) {
    out[i] *= inv;
  }
  return true;
}

function scorePatch(
  luma: Uint8Array,
  cx: number,
  cy: number,
  halfSpanX: number,
  halfSpanY: number,
  template: Float32Array,
  scratch: Float32Array
): number {
  const valid = samplePatch(luma, cx, cy, halfSpanX, halfSpanY, scratch);
  if (!valid) return -1;
  let dot = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    dot += template[i] * scratch[i];
  }
  return dot;
}

function tileSad(
  prev: Uint8Array,
  curr: Uint8Array,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): number {
  const tx0 = cx - EGO_HALF_W;
  const ty0 = cy - EGO_HALF_H;
  let sum = 0;
  for (let oy = 0; oy <= EGO_HALF_H * 2; oy += 2) {
    const py = ty0 + oy;
    const ny = py + dy;
    if (ny < 0 || ny >= GH) return 1e9;
    const pRow = py * GW;
    const nRow = ny * GW;
    for (let ox = 0; ox <= EGO_HALF_W * 2; ox += 2) {
      const px = tx0 + ox;
      const nx = px + dx;
      if (nx < 0 || nx >= GW) return 1e9;
      sum += Math.abs(prev[pRow + px] - curr[nRow + nx]);
    }
  }
  return sum;
}

function tileTexture(prev: Uint8Array, cx: number, cy: number): number {
  const tx0 = cx - EGO_HALF_W;
  const ty0 = cy - EGO_HALF_H;
  let mean = 0;
  let count = 0;
  for (let oy = 0; oy <= EGO_HALF_H * 2; oy += 2) {
    const pRow = (ty0 + oy) * GW;
    for (let ox = 0; ox <= EGO_HALF_W * 2; ox += 2) {
      mean += prev[pRow + tx0 + ox];
      count++;
    }
  }
  mean /= count;
  let dev = 0;
  for (let oy = 0; oy <= EGO_HALF_H * 2; oy += 2) {
    const pRow = (ty0 + oy) * GW;
    for (let ox = 0; ox <= EGO_HALF_W * 2; ox += 2) {
      dev += Math.abs(prev[pRow + tx0 + ox] - mean);
    }
  }
  return dev / count;
}

function boxIoU(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number
): number {
  const ax1 = ax - aw * 0.5;
  const ay1 = ay - ah * 0.5;
  const ax2 = ax + aw * 0.5;
  const ay2 = ay + ah * 0.5;
  const bx1 = bx - bw * 0.5;
  const by1 = by - bh * 0.5;
  const bx2 = bx + bw * 0.5;
  const by2 = by + bh * 0.5;

  const ix1 = Math.max(ax1, bx1);
  const iy1 = Math.max(ay1, by1);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = aw * ah + bw * bh - inter;
  return union > 0 ? inter / union : 0;
}

function boxMinOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bx: number,
  by: number,
  bw: number,
  bh: number
): number {
  const ix1 = Math.max(ax - aw * 0.5, bx - bw * 0.5);
  const iy1 = Math.max(ay - ah * 0.5, by - bh * 0.5);
  const ix2 = Math.min(ax + aw * 0.5, bx + bw * 0.5);
  const iy2 = Math.min(ay + ah * 0.5, by + bh * 0.5);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter <= 0) return 0;
  const minArea = Math.max(1e-6, Math.min(aw * ah, bw * bh));
  return inter / minArea;
}

function normalizeLabelKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PERSON_SYNONYMS_RE =
  /^(человек|мужчина|женщина|девушка|парень|ребенок|ребёнок|персона|силуэт|люди)$/;

function labelsMatchSameObject(aRaw: string, bRaw: string): boolean {
  const a = normalizeLabelKey(aRaw);
  const b = normalizeLabelKey(bRaw);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  const wa = a.split(" ");
  const wb = b.split(" ");
  for (let i = 0; i < wa.length; i++) {
    const x = wa[i];
    if (x.length < 4) continue;
    for (let j = 0; j < wb.length; j++) {
      const y = wb[j];
      if (y.length < 4) continue;
      if (x === y) return true;
      const stem = Math.min(x.length, y.length, 5);
      if (stem >= 4 && x.slice(0, stem) === y.slice(0, stem)) return true;
    }
  }
  return false;
}

function tracksAreDuplicate(
  aKind: TrackKind,
  aLabel: string,
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  bKind: TrackKind,
  bLabel: string,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  normDivW: number
): boolean {
  const iou = boxIoU(ax, ay, aw, ah, bx, by, bw, bh);
  const minOv = boxMinOverlap(ax, ay, aw, ah, bx, by, bw, bh);
  const distNorm = Math.hypot(ax - bx, ay - by) / normDivW;
  const sameName = labelsMatchSameObject(aLabel, bLabel);

  if (aKind === bKind) {
    if (iou >= 0.36) return true;
    if (minOv >= 0.65 && (sameName || distNorm < 0.14)) return true;
    if (sameName && distNorm < 0.22) return true;
    if (aKind === "object" && minOv >= 0.78 && distNorm < 0.11) return true;
    return false;
  }

  // Drop duplicate generic "человек" object label when overlapping an actual person track
  const aKey = normalizeLabelKey(aLabel);
  const bKey = normalizeLabelKey(bLabel);
  if (
    aKind === "person" &&
    bKind === "object" &&
    iou >= 0.3 &&
    PERSON_SYNONYMS_RE.test(bKey)
  ) {
    return true;
  }
  if (
    bKind === "person" &&
    aKind === "object" &&
    iou >= 0.3 &&
    PERSON_SYNONYMS_RE.test(aKey)
  ) {
    return true;
  }
  return iou >= 0.64 && sameName;
}

function estimateDepth(normW: number, normH: number): number {
  const span = Math.sqrt(clamp(normW * normH, 0.002, 0.85));
  return clamp((span - 0.1) / 0.52, 0, 1);
}

function shiftPose(pose: PoseJoint[], dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  for (let i = 0; i < pose.length; i++) {
    pose[i].x += dx;
    pose[i].y += dy;
  }
}

function normPlane(val: unknown): PlaneKind {
  if (
    val === "wall" ||
    val === "floor" ||
    val === "table" ||
    val === "ceiling" ||
    val === "front" ||
    val === "angled"
  ) {
    return val;
  }
  return "front";
}

function defaultPlaneTiltX(plane: PlaneKind): number {
  if (plane === "floor") return 50;
  if (plane === "table") return 44;
  if (plane === "ceiling") return -46;
  return 0;
}

/**
 * Estimates crisp head orientation (yaw, pitch, roll in degrees) directly from
 * live facial landmarks so the 3D wireframe face mask turns smoothly at 60fps.
 */
function estimatePoseFromLandmarks(
  lm: FaceLandmark[]
): { yaw?: number; pitch?: number; roll?: number } {
  let le: FaceLandmark | undefined;
  let re: FaceLandmark | undefined;
  let nose: FaceLandmark | undefined;
  let ml: FaceLandmark | undefined;
  let mr: FaceLandmark | undefined;
  let chin: FaceLandmark | undefined;

  for (let i = 0; i < lm.length; i++) {
    const pt = lm[i];
    if (pt.p === "le") le = pt;
    else if (pt.p === "re") re = pt;
    else if (pt.p === "nose") nose = pt;
    else if (pt.p === "ml") ml = pt;
    else if (pt.p === "mr") mr = pt;
    else if (pt.p === "chin") chin = pt;
  }

  const out: { yaw?: number; pitch?: number; roll?: number } = {};
  if (le && re) {
    const dx = re.x - le.x;
    const dy = re.y - le.y;
    const eyeSpan = Math.hypot(dx, dy);
    if (eyeSpan > 0.5) {
      // Handle left/right ordering safely (camera coordinates: re.x > le.x when facing viewer)
      const signDx = dx >= 0 ? dx : -dx;
      const signDy = dx >= 0 ? dy : -dy;
      out.roll = clamp((Math.atan2(signDy, signDx) * 180) / Math.PI, -45, 45);

      if (nose) {
        const midX = (le.x + re.x) * 0.5;
        const midY = (le.y + re.y) * 0.5;
        // Horizontal nose offset relative to inter-ocular center drives yaw
        const yawRatio = (nose.x - midX) / (eyeSpan * 0.55);
        out.yaw = clamp(yawRatio * 48, -60, 60);

        // Vertical nose-to-eye ratio relative to expected mid-face proportion drives pitch
        const lowerY = chin
          ? chin.y
          : ml && mr
            ? (ml.y + mr.y) * 0.5 + eyeSpan * 0.65
            : midY + eyeSpan * 1.15;
        const faceSpan = Math.max(eyeSpan * 0.7, lowerY - midY);
        const noseRel = (nose.y - midY) / faceSpan;
        out.pitch = clamp((0.46 - noseRel) * 95, -45, 45);
      }
    }
  }
  return out;
}

/**
 * Multi-threaded spatial tracker coordinator with:
 * - Up to 15 lazy, dedicated per-label Web Worker threads (zero cross-label blocking)
 * - Strict 1-object = 1-label deduplication across batch, match, and live tracking
 * - Real-time ego-motion camera shake/pan compensation
 * - Live face tracking (AI + optional native FaceDetector 0ms boost)
 * - Live articulated human pose skeleton tracking shifted in lockstep with worker delta
 */
export class FastObjectTracker {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private luma = new Uint8Array(GW * GH);
  private prevLuma = new Uint8Array(GW * GH);
  private hasPrevLuma = false;

  private scratch = new Float32Array(PATCH_LEN);
  private freshPatch = new Float32Array(PATCH_LEN);

  private tileCx = new Int16Array(EGO_TILE_COUNT);
  private tileCy = new Int16Array(EGO_TILE_COUNT);
  private tileValid = new Uint8Array(EGO_TILE_COUNT);
  private tileDx = new Float32Array(EGO_TILE_COUNT);
  private tileDy = new Float32Array(EGO_TILE_COUNT);
  private sortDx = new Float32Array(EGO_TILE_COUNT);
  private sortDy = new Float32Array(EGO_TILE_COUNT);

  private camShiftX = 0;
  private camShiftY = 0;
  private cumShiftX = 0;
  private cumShiftY = 0;
  private camSpeed = 0;
  private shakeLevel = 0;
  private hasExternalPins = false;
  private avgLuma = 128;
  private motionOut: MotionTelemetry = {
    shakeLevel: 0,
    camSpeed: 0,
    camShiftX: 0,
    camShiftY: 0,
    cumShiftX: 0,
    cumShiftY: 0,
    avgLuma: 128,
  };

  private scanActive = false;
  private pendingShiftX = 0;
  private pendingShiftY = 0;

  private currentFp = new Uint8Array(FP_LEN);
  private lastScannedFp = new Uint8Array(FP_LEN);
  private hasLastScannedFp = false;

  private pool: InternalTrack[] = [];
  private outputPool: TrackedObjectSnapshot[] = [];
  private slotOutputActive = new Uint8Array(MAX_TRACKS);
  private activeOutputCount = 0;

  private facePool: InternalFace[] = [];
  private faceOutputPool: FaceSnapshot[] = [];
  private activeFaceCount = 0;
  private nextFaceId = 1;

  private workerPool: LabelWorkerPool;
  private slotListeners = new Set<(slotIdx: number) => void>();

  private nextId = 1;
  private lastStepMs = 0;
  private lastFrameMs = 0;
  private lastFpSampleMs = 0;
  private lastVideoTime = -1;
  private hasLuma = false;
  private localFallbackMode = false;
  private lastLocalScanMs = 0;
  private workerFrameSkip = 0;
  private frameTick = 0;
  private ontologyHeights = new Map<string, number>();

  public applySpatialOntology(entries: ReadonlyArray<{ k: string; h: number }>): void {
    if (!entries || entries.length === 0) return;
    for (const entry of entries) {
      if (entry && typeof entry.k === "string" && typeof entry.h === "number" && entry.h > 0.02) {
        this.ontologyHeights.set(normalizeLabelKey(entry.k), entry.h);
      }
    }
  }

  private lookupOntologyHeight(label: string): number | null {
    if (this.ontologyHeights.size === 0 || !label) return null;
    const norm = normalizeLabelKey(label);
    const direct = this.ontologyHeights.get(norm);
    if (direct !== undefined) return direct;
    const words = norm.split(" ");
    for (let i = words.length - 1; i >= 0; i--) {
      const hit = this.ontologyHeights.get(words[i]);
      if (hit !== undefined) return hit;
    }
    return null;
  }

  constructor() {
    if (typeof document !== "undefined") {
      this.canvas = document.createElement("canvas");
      this.canvas.width = GW;
      this.canvas.height = GH;
      this.ctx = this.canvas.getContext("2d", {
        willReadFrequently: true,
        alpha: false,
      });
    }

    let tIdx = 0;
    for (let r = 0; r < EGO_ROWS.length; r++) {
      for (let c = 0; c < EGO_COLS.length; c++) {
        this.tileCx[tIdx] = EGO_COLS[c];
        this.tileCy[tIdx] = EGO_ROWS[r];
        tIdx++;
      }
    }

    for (let i = 0; i < MAX_TRACKS; i++) {
      this.pool.push({
        active: false,
        id: 0,
        kind: "object",
        label: "",
        action: "",
        detail: "",
        distance: "",
        cx: 0,
        cy: 0,
        w: 0,
        h: 0,
        segCx: 0,
        segCy: 0,
        segW: 0,
        segH: 0,
        motionEnergy: 0,
        vx: 0,
        vy: 0,
        depth: 0.4,
        hasAiDepth: false,
        plane: "front",
        tiltX: 0,
        tiltY: 0,
        roll: 0,
        occluded: false,
        patch: new Float32Array(PATCH_LEN),
        patchReady: false,
        confidence: 0,
        lastAiUpdateMs: 0,
        missedAiCount: 0,
        blurCoastFrames: 0,
        poseGrid: [],
      });
      this.outputPool.push({
        id: 0,
        kind: "object",
        label: "",
        action: "",
        detail: "",
        distance: "",
        cx: 0,
        cy: 0,
        w: 0,
        h: 0,
        segCx: 0,
        segCy: 0,
        segW: 0,
        segH: 0,
        motionEnergy: 0,
        vx: 0,
        vy: 0,
        depth: 0.4,
        plane: "front",
        tiltX: 0,
        tiltY: 0,
        roll: 0,
        occluded: false,
        confidence: 0,
        pose: [],
      });
    }

    for (let i = 0; i < MAX_FACES; i++) {
      this.facePool.push({
        active: false,
        id: 0,
        label: "Лицо",
        matchedName: "",
        matchConfidence: 0,
        expression: "",
        cx: 0,
        cy: 0,
        w: 0,
        h: 0,
        depth: 0.65,
        yaw: 0,
        pitch: 0,
        roll: 0,
        lmGrid: [],
        confidence: 0,
        lastUpdateMs: 0,
        isNative: false,
      });
      this.faceOutputPool.push({
        id: 0,
        label: "Лицо",
        matchedName: "",
        matchConfidence: 0,
        expression: "",
        cx: 0,
        cy: 0,
        w: 0,
        h: 0,
        depth: 0.65,
        yaw: 0,
        pitch: 0,
        roll: 0,
        confidence: 0,
        lm: [],
      });
    }

    this.workerPool = new LabelWorkerPool(MAX_TRACKS, (slotIdx, state) => {
      this.handleWorkerState(slotIdx, state);
    });
  }

  public addSlotListener(fn: (slotIdx: number) => void): () => void {
    this.slotListeners.add(fn);
    return () => {
      this.slotListeners.delete(fn);
    };
  }

  private writeSlotSnapshot(slotIdx: number): void {
    const tr = this.pool[slotIdx];
    if (!tr || !tr.active || tr.confidence <= 0.2) {
      this.slotOutputActive[slotIdx] = 0;
      return;
    }

    let isOccluded = false;
    for (let j = 0; j < MAX_TRACKS; j++) {
      if (j === slotIdx) continue;
      const other = this.pool[j];
      if (!other.active || other.confidence <= 0.28) continue;
      if (other.depth > tr.depth + 0.14) {
        const dxOcc = Math.abs(tr.cx - other.cx);
        const dyOcc = Math.abs(tr.cy - other.cy);
        if (dxOcc <= other.w * 0.52 && dyOcc <= other.h * 0.52) {
          isOccluded = true;
          break;
        }
      }
    }
    tr.occluded = isOccluded;

    const snap = this.outputPool[slotIdx];
    snap.id = tr.id;
    snap.kind = tr.kind;
    snap.label = tr.label;
    snap.action = tr.action;
    snap.detail = tr.detail;
    const rawDist = tr.distance.trim();
    if (!rawDist || rawDist === "—" || rawDist.startsWith("~")) {
      const normH = clamp(tr.h / GH, 0.04, 0.95);
      const normCy = clamp(tr.cy / GH, 0, 1);
      // Perspective ground-plane factor: lower objects on floor/table are closer
      const planeFactor =
        tr.plane === "floor" || tr.plane === "table"
          ? 1.18 - normCy * 0.42
          : tr.plane === "ceiling"
            ? 0.8 + normCy * 0.45
            : 1.0 + (0.5 - normCy) * 0.14;
      const ontologyH = this.lookupOntologyHeight(tr.label);
      const refHeightM =
        ontologyH !== null
          ? ontologyH
          : tr.kind === "person"
            ? 1.7
            : 0.48;
      const focalScale = ontologyH !== null ? 0.88 : 0.94;
      const boxMeters =
        ontologyH !== null
          ? (refHeightM / (normH * focalScale)) * (tr.kind === "person" ? 1 : Math.max(0.75, Math.min(1.2, planeFactor)))
          : tr.kind === "person"
            ? (1.28 / normH) * (0.9 + normCy * 0.18)
            : (0.48 / normH) * planeFactor;
      const depthMeters = tr.hasAiDepth
        ? clamp(0.35 + Math.pow(clamp(1 - tr.depth, 0.02, 0.98), 1.65) * 8.5, 0.3, 12.0)
        : boxMeters;
      const meters = clamp(
        tr.hasAiDepth ? boxMeters * 0.55 + depthMeters * 0.45 : boxMeters,
        0.3,
        15.0
      );
      const formatted = `~${meters < 1 ? meters.toFixed(2) : meters.toFixed(1)}м`;
      tr.distance = formatted;
      snap.distance = formatted;
    } else {
      snap.distance = rawDist;
    }
    snap.cx = tr.cx / GW;
    snap.cy = tr.cy / GH;
    snap.w = tr.w / GW;
    snap.h = tr.h / GH;
    snap.segCx = tr.segCx / GW;
    snap.segCy = tr.segCy / GH;
    snap.segW = tr.segW / GW;
    snap.segH = tr.segH / GH;
    snap.motionEnergy = tr.motionEnergy;
    snap.vx = tr.vx / GW;
    snap.vy = tr.vy / GH;
    snap.depth = tr.depth;
    snap.plane = tr.plane;
    snap.tiltX = tr.tiltX;
    snap.tiltY = tr.tiltY;
    snap.roll = tr.roll;
    snap.occluded = isOccluded;
    snap.confidence = tr.confidence;
    snap.pose =
      tr.poseGrid.length > 0
        ? tr.poseGrid.map((pt) => ({ p: pt.p, x: pt.x / GW, y: pt.y / GH }))
        : [];
    snap.isSelected = tr.isSelected || false;
    snap.isSegmented = tr.isSegmented || false;
    snap.highlightColor = tr.highlightColor || "emerald";
    snap.customNotes = tr.customNotes;
    snap.ocrText = tr.ocrText;
    snap.annotationStyle = tr.annotationStyle;
    snap.isAiAnnotation = Boolean(tr.isAiAnnotation);
    if (tr.isSegmented || tr.isSelected || tr.isAiAnnotation) {
      if (!tr.polygonGrid || tr.polygonGrid.length === 0) {
        tr.polygonGrid = this.computeContourPolygon(tr);
      }
      snap.polygon = tr.polygonGrid;
    } else {
      snap.polygon = tr.polygonGrid && tr.polygonGrid.length > 0 ? tr.polygonGrid : undefined;
    }
    this.slotOutputActive[slotIdx] = 1;
  }

  private computeContourPolygon(tr: InternalTrack): [number, number][] {
    const cx = tr.segCx / GW;
    const cy = tr.segCy / GH;
    const hw = (tr.segW / GW) * 0.5;
    const hh = (tr.segH / GH) * 0.5;

    const pts: [number, number][] = [];
    const numRays = 12;
    for (let r = 0; r < numRays; r++) {
      const angle = (r / numRays) * Math.PI * 2;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const scaleX = Math.abs(cosA) > 1e-4 ? Math.min(1, Math.abs(1 / cosA)) : 1;
      const scaleY = Math.abs(sinA) > 1e-4 ? Math.min(1, Math.abs(1 / sinA)) : 1;
      const rayLen = Math.min(scaleX, scaleY);

      let edgeT = 0.92;
      if (this.hasLuma) {
        let maxGrad = -1;
        let bestT = 0.92;
        const gcx = tr.segCx;
        const gcy = tr.segCy;
        const ghw = tr.segW * 0.5;
        const ghh = tr.segH * 0.5;
        for (let step = 4; step <= 10; step++) {
          const t = step / 10;
          const sx = Math.round(gcx + cosA * ghw * t);
          const sy = Math.round(gcy + sinA * ghh * t);
          const px = Math.round(gcx + cosA * ghw * (t - 0.15));
          const py = Math.round(gcy + sinA * ghh * (t - 0.15));
          if (
            sx >= 0 &&
            sx < GW &&
            sy >= 0 &&
            sy < GH &&
            px >= 0 &&
            px < GW &&
            py >= 0 &&
            py < GH
          ) {
            const grad = Math.abs(
              this.luma[sy * GW + sx] - this.luma[py * GW + px]
            );
            if (grad > maxGrad && grad > 0.08) {
              maxGrad = grad;
              bestT = t;
            }
          }
        }
        if (maxGrad > 0.08) {
          edgeT = bestT;
        }
      }

      const px = Math.max(0, Math.min(1, cx + cosA * hw * rayLen * edgeT));
      const py = Math.max(0, Math.min(1, cy + sinA * hh * rayLen * edgeT));
      pts.push([px, py]);
    }
    return pts;
  }

  private recountActiveOutput(): void {
    let count = 0;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (this.slotOutputActive[i]) count++;
    }
    this.activeOutputCount = count;
  }

  /** Merges duplicate active tracks so ONE physical object NEVER holds two labels. */
  private mergeDuplicatePair(keepIdx: number, dropIdx: number): void {
    const keep = this.pool[keepIdx];
    const drop = this.pool[dropIdx];
    if (!keep.action && drop.action) keep.action = drop.action;
    if (!keep.detail && drop.detail) keep.detail = drop.detail;
    if (!keep.distance && drop.distance) keep.distance = drop.distance;
    if (keep.poseGrid.length === 0 && drop.poseGrid.length > 0) {
      keep.poseGrid = drop.poseGrid;
    }
    keep.confidence = Math.max(keep.confidence, drop.confidence);
    drop.active = false;
    drop.confidence = 0;
    drop.poseGrid = [];
    this.slotOutputActive[dropIdx] = 0;
    this.workerPool.clearSlot(dropIdx);
  }

  private pickWinnerTrack(i: number, j: number): [number, number] {
    const a = this.pool[i];
    const b = this.pool[j];
    const rank = (k: TrackKind) => (k === "person" ? 3 : k === "action" ? 2 : 1);
    const scoreA =
      rank(a.kind) * 10 +
      a.confidence * 2 +
      (a.poseGrid.length > 0 ? 1.5 : 0) +
      (a.lastAiUpdateMs > b.lastAiUpdateMs ? 0.6 : 0);
    const scoreB =
      rank(b.kind) * 10 +
      b.confidence * 2 +
      (b.poseGrid.length > 0 ? 1.5 : 0) +
      (b.lastAiUpdateMs > a.lastAiUpdateMs ? 0.6 : 0);
    return scoreA >= scoreB ? [i, j] : [j, i];
  }

  private deduplicateActiveTracks(focusSlot = -1): boolean {
    let changed = false;
    const startI = focusSlot >= 0 ? focusSlot : 0;
    const endI = focusSlot >= 0 ? focusSlot + 1 : MAX_TRACKS;

    for (let i = startI; i < endI; i++) {
      const a = this.pool[i];
      if (!a.active) continue;
      for (let j = 0; j < MAX_TRACKS; j++) {
        if (j === i) continue;
        if (focusSlot < 0 && j < i) continue;
        const b = this.pool[j];
        if (!b.active) continue;
        if (
          tracksAreDuplicate(
            a.kind,
            a.label,
            a.cx,
            a.cy,
            a.w,
            a.h,
            b.kind,
            b.label,
            b.cx,
            b.cy,
            b.w,
            b.h,
            GW
          )
        ) {
          const [keepIdx, dropIdx] = this.pickWinnerTrack(i, j);
          this.mergeDuplicatePair(keepIdx, dropIdx);
          this.writeSlotSnapshot(keepIdx);
          this.slotListeners.forEach((fn) => fn(dropIdx));
          this.slotListeners.forEach((fn) => fn(keepIdx));
          changed = true;
          if (!a.active) break;
        }
      }
    }
    if (changed) this.recountActiveOutput();
    return changed;
  }

  private handleWorkerState(slotIdx: number, state: WorkerTrackState): void {
    const tr = this.pool[slotIdx];
    if (!tr || !tr.active || tr.id !== state.id) return;

    if (state.outOfFrame || state.confidence <= 0.12) {
      tr.active = false;
      tr.poseGrid = [];
      this.slotOutputActive[slotIdx] = 0;
      this.recountActiveOutput();
      this.workerPool.clearSlot(slotIdx);
      this.slotListeners.forEach((fn) => fn(slotIdx));
      return;
    }

    // Shift articulated skeleton joints in exact lockstep with live worker delta
    const dx = state.cx - tr.cx;
    const dy = state.cy - tr.cy;
    if (tr.poseGrid.length > 0 && (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)) {
      shiftPose(tr.poseGrid, dx, dy);
    }

    tr.cx = state.cx;
    tr.cy = state.cy;
    tr.vx = state.vx;
    tr.vy = state.vy;
    tr.segCx = state.segCx;
    tr.segCy = state.segCy;
    tr.segW = state.segW;
    tr.segH = state.segH;
    tr.motionEnergy = state.motionEnergy;
    tr.confidence = state.confidence;

    // O(1) independent snapshot update — zero stalling of the other 14 labels!
    this.writeSlotSnapshot(slotIdx);
    this.recountActiveOutput();
    if (!this.deduplicateActiveTracks(slotIdx)) {
      this.slotListeners.forEach((fn) => fn(slotIdx));
    }
  }

  public clear(): void {
    for (let i = 0; i < MAX_TRACKS; i++) {
      this.pool[i].active = false;
      this.pool[i].confidence = 0;
      this.pool[i].patchReady = false;
      this.pool[i].blurCoastFrames = 0;
      this.pool[i].poseGrid = [];
      this.slotOutputActive[i] = 0;
      this.workerPool.clearSlot(i);
    }
    for (let i = 0; i < MAX_FACES; i++) {
      this.facePool[i].active = false;
      this.facePool[i].confidence = 0;
      this.facePool[i].lmGrid = [];
    }
    this.activeOutputCount = 0;
    this.activeFaceCount = 0;
    this.hasLastScannedFp = false;
    this.lastVideoTime = -1;
    this.lastFrameMs = 0;
    this.hasLuma = false;
    this.hasPrevLuma = false;
    this.camShiftX = 0;
    this.camShiftY = 0;
    this.camSpeed = 0;
    this.shakeLevel = 0;
    this.scanActive = false;
    this.pendingShiftX = 0;
    this.pendingShiftY = 0;
  }

  public dispose(): void {
    this.clear();
    this.slotListeners.clear();
    this.workerPool.dispose();
    this.canvas = null;
    this.ctx = null;
  }

  public beginScan(): void {
    this.scanActive = true;
    this.pendingShiftX = 0;
    this.pendingShiftY = 0;
  }

  public abortScan(): void {
    this.scanActive = false;
    this.pendingShiftX = 0;
    this.pendingShiftY = 0;
  }

  public setHasExternalPins(flag: boolean): void {
    this.hasExternalPins = flag;
  }

  public setLocalFallbackMode(flag: boolean): void {
    if (this.localFallbackMode === flag) return;
    this.localFallbackMode = flag;
    if (!flag) {
      let cleared = false;
      for (let i = 0; i < MAX_TRACKS; i++) {
        if (this.pool[i].active && this.pool[i].isLocalFallback) {
          this.pool[i].active = false;
          this.pool[i].isLocalFallback = false;
          this.slotOutputActive[i] = 0;
          this.workerPool.clearSlot(i);
          cleared = true;
        }
      }
      if (cleared) {
        this.rebuildOutputPool();
        this.slotListeners.forEach((fn) => fn(-1));
      }
    }
  }

  public getCumulativeShift(): { x: number; y: number } {
    return { x: this.cumShiftX, y: this.cumShiftY };
  }

  public getMotionTelemetry(): Readonly<MotionTelemetry> {
    this.motionOut.shakeLevel = this.shakeLevel;
    this.motionOut.camSpeed = this.camSpeed;
    this.motionOut.camShiftX = this.camShiftX;
    this.motionOut.camShiftY = this.camShiftY;
    this.motionOut.cumShiftX = this.cumShiftX;
    this.motionOut.cumShiftY = this.cumShiftY;
    this.motionOut.avgLuma = this.avgLuma;
    return this.motionOut;
  }

  private estimateGlobalMotion(): void {
    if (!this.hasPrevLuma || !this.hasLuma) {
      this.camShiftX = 0;
      this.camShiftY = 0;
      this.camSpeed = 0;
      return;
    }

    const prev = this.prevLuma;
    const curr = this.luma;
    const samplesPerTile = 42;

    let validCount = 0;
    for (let i = 0; i < EGO_TILE_COUNT; i++) {
      const cx = this.tileCx[i];
      const cy = this.tileCy[i];
      if (tileTexture(prev, cx, cy) < 7.5) {
        this.tileValid[i] = 0;
        continue;
      }

      const zeroSad = tileSad(prev, curr, cx, cy, 0, 0);
      if (zeroSad < samplesPerTile * 2.1) {
        this.tileValid[i] = 1;
        this.tileDx[i] = 0;
        this.tileDy[i] = 0;
        this.sortDx[validCount] = 0;
        this.sortDy[validCount] = 0;
        validCount++;
        continue;
      }

      let bestSad = zeroSad;
      let bestDx = 0;
      let bestDy = 0;

      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const s = tileSad(prev, curr, cx, cy, dx, dy);
          if (s < bestSad) {
            bestSad = s;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }

      if (bestSad > samplesPerTile * 4.5) {
        for (let dy = -EGO_MAX_Y; dy <= EGO_MAX_Y; dy += 4) {
          for (let dx = -EGO_MAX_X; dx <= EGO_MAX_X; dx += 4) {
            if (dx === 0 && dy === 0) continue;
            const s = tileSad(prev, curr, cx, cy, dx, dy);
            if (s < bestSad) {
              bestSad = s;
              bestDx = dx;
              bestDy = dy;
            }
          }
        }
      }

      this.tileValid[i] = 1;
      this.tileDx[i] = bestDx;
      this.tileDy[i] = bestDy;
      this.sortDx[validCount] = bestDx;
      this.sortDy[validCount] = bestDy;
      validCount++;
    }

    if (validCount < 2) {
      this.camShiftX = 0;
      this.camShiftY = 0;
      this.camSpeed = 0;
      return;
    }

    const medDx = medianInPlace(this.sortDx, validCount);
    const medDy = medianInPlace(this.sortDy, validCount);

    let inlierCount = 0;
    let totalZeroSad = 0;
    let totalBestSad = 0;

    for (let i = 0; i < EGO_TILE_COUNT; i++) {
      if (!this.tileValid[i]) continue;
      if (Math.hypot(this.tileDx[i] - medDx, this.tileDy[i] - medDy) > 7) {
        continue;
      }

      const cx = this.tileCx[i];
      const cy = this.tileCy[i];
      const baseX = Math.round(clamp(medDx, -EGO_MAX_X, EGO_MAX_X));
      const baseY = Math.round(clamp(medDy, -EGO_MAX_Y, EGO_MAX_Y));

      let bestSad = tileSad(prev, curr, cx, cy, baseX, baseY);
      let bestDx = baseX;
      let bestDy = baseY;

      for (let dy = -3; dy <= 3; dy++) {
        const ty = clamp(baseY + dy, -EGO_MAX_Y, EGO_MAX_Y);
        for (let dx = -3; dx <= 3; dx++) {
          const tx = clamp(baseX + dx, -EGO_MAX_X, EGO_MAX_X);
          const s = tileSad(prev, curr, cx, cy, tx, ty);
          if (s < bestSad) {
            bestSad = s;
            bestDx = tx;
            bestDy = ty;
          }
        }
      }

      totalZeroSad += tileSad(prev, curr, cx, cy, 0, 0);
      totalBestSad += bestSad;
      this.sortDx[inlierCount] = bestDx;
      this.sortDy[inlierCount] = bestDy;
      inlierCount++;
    }

    const minInliers = Math.max(2, Math.ceil(validCount * 0.45));
    if (inlierCount < minInliers) {
      this.camShiftX = 0;
      this.camShiftY = 0;
      this.camSpeed = 0;
      return;
    }

    let finalDx = medianInPlace(this.sortDx, inlierCount);
    let finalDy = medianInPlace(this.sortDy, inlierCount);
    const shiftMag = Math.hypot(finalDx, finalDy);

    if (shiftMag < 0.65 || (shiftMag <= 1.25 && totalBestSad >= totalZeroSad * 0.92)) {
      finalDx = 0;
      finalDy = 0;
    } else if (totalBestSad >= totalZeroSad * 0.98 && shiftMag < 3) {
      finalDx = 0;
      finalDy = 0;
    }

    this.camShiftX = finalDx;
    this.camShiftY = finalDy;
    this.cumShiftX += finalDx / GW;
    this.cumShiftY += finalDy / GH;
    this.camSpeed = Math.hypot(finalDx, finalDy);
  }

  public ingestVideoFrame(video: HTMLVideoElement | null): boolean {
    if (!video || !this.ctx || video.readyState < 2) return false;
    if (video.videoWidth === 0 || video.videoHeight === 0) return false;

    if (this.hasLuma) {
      this.prevLuma.set(this.luma);
      this.hasPrevLuma = true;
    }

    this.ctx.drawImage(video, 0, 0, GW, GH);
    const img = this.ctx.getImageData(0, 0, GW, GH).data;
    const out = this.luma;
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = (img[p] * 77 + img[p + 1] * 150 + img[p + 2] * 29) >> 8;
    }

    let fIdx = 0;
    let lumaSum = 0;
    for (let y = 0; y < FP_H; y++) {
      const row = (y * 4 + 1) * GW;
      for (let x = 0; x < FP_W; x++) {
        const lv = out[row + x * 4 + 1];
        this.currentFp[fIdx++] = lv;
        lumaSum += lv;
      }
    }
    const instAvgLuma = lumaSum / FP_LEN;
    this.avgLuma = this.avgLuma * 0.85 + instAvgLuma * 0.15;

    this.hasLuma = true;
    return true;
  }

  public getSceneChangeSinceLastScan(): SceneChangeInfo {
    if (!this.hasLuma || !this.hasLastScannedFp) {
      return { diff: 1, movedRatio: 1, hotRatio: 1 };
    }
    let sum = 0;
    let moved = 0;
    let hot = 0;
    for (let i = 0; i < FP_LEN; i++) {
      const d = Math.abs(this.currentFp[i] - this.lastScannedFp[i]);
      sum += d;
      if (d > 18) moved++;
      if (d > 38) hot++;
    }
    return {
      diff: sum / (FP_LEN * 255),
      movedRatio: moved / FP_LEN,
      hotRatio: hot / FP_LEN,
    };
  }

  public markFrameScanned(): void {
    if (!this.hasLuma) return;
    this.lastScannedFp.set(this.currentFp);
    this.hasLastScannedFp = true;
  }

  /** Fast 0ms local face + optional landmark updates from hardware-accelerated browser FaceDetector API. */
  public applyNativeFaces(
    faces: Array<{
      x: number;
      y: number;
      w: number;
      h: number;
      lm?: FaceLandmark[];
    }>,
    nowMs: number
  ): void {
    const matched = new Uint8Array(MAX_FACES);
    for (let i = 0; i < faces.length && i < MAX_FACES; i++) {
      const f = faces[i];
      const ratio = f.w / Math.max(0.001, f.h);
      if (ratio < 0.35 || ratio > 2.2) continue;

      const cx = (f.x + f.w * 0.5) * GW;
      const cy = (f.y + f.h * 0.5) * GH;
      const bw = Math.max(0.03, f.w) * GW;
      const bh = Math.max(0.03, f.h) * GH;
      const depth = clamp(Math.sqrt(f.w * f.h) * 3.1, 0.2, 1);

      const lmGrid: FaceLandmark[] = Array.isArray(f.lm)
        ? f.lm.slice(0, 6).map((pt) => ({
            p: pt.p,
            x: clamp(pt.x, 0, 1) * GW,
            y: clamp(pt.y, 0, 1) * GH,
          }))
        : [];
      const lmPose = lmGrid.length >= 2 ? estimatePoseFromLandmarks(lmGrid) : {};

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let j = 0; j < MAX_FACES; j++) {
        const slot = this.facePool[j];
        if (!slot.active || matched[j]) continue;
        const d = Math.hypot(slot.cx - cx, slot.cy - cy);
        if (d < 28 && d < bestDist) {
          bestDist = d;
          bestIdx = j;
        }
      }

      if (bestIdx >= 0) {
        matched[bestIdx] = 1;
        const slot = this.facePool[bestIdx];
        const dx = cx - slot.cx;
        const dy = cy - slot.cy;
        slot.cx = cx;
        slot.cy = cy;
        slot.w = slot.w * 0.35 + bw * 0.65;
        slot.h = slot.h * 0.35 + bh * 0.65;
        slot.depth = slot.depth * 0.6 + depth * 0.4;
        if (lmGrid.length >= 2) {
          slot.lmGrid = lmGrid;
        } else if (slot.lmGrid.length > 0 && (Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05)) {
          shiftPose(slot.lmGrid, dx, dy);
        }
        if (lmPose.yaw !== undefined) {
          slot.yaw += clamp(lmPose.yaw - slot.yaw, -18, 18) * 0.55;
        }
        if (lmPose.pitch !== undefined) {
          slot.pitch += clamp(lmPose.pitch - slot.pitch, -16, 16) * 0.55;
        }
        if (lmPose.roll !== undefined) {
          slot.roll += clamp(lmPose.roll - slot.roll, -18, 18) * 0.58;
        }
        slot.confidence = 0.98;
        slot.lastUpdateMs = nowMs;
        slot.isNative = true;
      } else {
        for (let j = 0; j < MAX_FACES; j++) {
          if (!this.facePool[j].active) {
            const slot = this.facePool[j];
            slot.active = true;
            slot.id = this.nextFaceId++;
            slot.label = "Лицо";
            slot.matchedName = "";
            slot.matchConfidence = 0;
            slot.expression = "";
            slot.cx = cx;
            slot.cy = cy;
            slot.w = bw;
            slot.h = bh;
            slot.depth = depth;
            slot.yaw = lmPose.yaw ?? 0;
            slot.pitch = lmPose.pitch ?? 0;
            slot.roll = lmPose.roll ?? 0;
            slot.lmGrid = lmGrid;
            slot.confidence = 0.98;
            slot.lastUpdateMs = nowMs;
            slot.isNative = true;
            matched[j] = 1;
            break;
          }
        }
      }
    }

    for (let j = 0; j < MAX_FACES; j++) {
      const slot = this.facePool[j];
      if (!slot.active || matched[j]) continue;
      if (slot.isNative && nowMs - slot.lastUpdateMs > 320) {
        slot.confidence *= 0.68;
        if (slot.confidence < 0.2) {
          slot.active = false;
          slot.lmGrid = [];
        }
      }
    }
    this.rebuildFaceOutputPool();
  }

  private mergeAiFaces(
    faces: DetectedFaceInput[],
    shiftX: number,
    shiftY: number,
    nowMs: number
  ): void {
    const matched = new Uint8Array(MAX_FACES);
    for (let i = 0; i < faces.length && i < MAX_FACES; i++) {
      const f = faces[i];
      const xmin = clamp(f.xmin, 0, 1);
      const xmax = clamp(f.xmax, 0, 1);
      const ymin = clamp(f.ymin, 0, 1);
      const ymax = clamp(f.ymax, 0, 1);
      const nw = xmax - xmin;
      const nh = ymax - ymin;
      if (nw < 0.025 || nh < 0.025) continue;
      const ratio = nw / nh;
      if (ratio < 0.35 || ratio > 2.2) continue;

      const bw = Math.max(0.03, nw) * GW;
      const bh = Math.max(0.03, nh) * GH;
      const cx = (xmin + xmax) * 0.5 * GW + shiftX;
      const cy = (ymin + ymax) * 0.5 * GH + shiftY;
      if (cx < -10 || cx > GW + 10 || cy < -10 || cy > GH + 10) continue;

      const label = (f.label || "Лицо").trim().slice(0, 20) || "Лицо";
      const matchedName = (f.matchedName || "").trim().slice(0, 32);
      const matchConfidence =
        typeof f.matchConfidence === "number" && Number.isFinite(f.matchConfidence)
          ? clamp(f.matchConfidence, 0, 1)
          : 0;
      const expression = (f.expression || "").trim().slice(0, 28);
      const depth =
        typeof f.depth === "number" && Number.isFinite(f.depth)
          ? clamp(f.depth, 0, 1)
          : clamp(Math.sqrt(nw * nh) * 3.0, 0.25, 1);

      const incomingLmGrid: FaceLandmark[] = Array.isArray(f.lm)
        ? f.lm.slice(0, 6).map((pt) => ({
            p: pt.p,
            x: clamp(pt.x, 0, 1) * GW + shiftX,
            y: clamp(pt.y, 0, 1) * GH + shiftY,
          }))
        : [];
      const lmPose =
        incomingLmGrid.length >= 2 ? estimatePoseFromLandmarks(incomingLmGrid) : {};

      const aiYaw =
        typeof f.yaw === "number" && Number.isFinite(f.yaw)
          ? clamp(f.yaw, -60, 60)
          : lmPose.yaw ?? 0;
      const aiPitch =
        typeof f.pitch === "number" && Number.isFinite(f.pitch)
          ? clamp(f.pitch, -45, 45)
          : lmPose.pitch ?? 0;
      const aiRoll =
        typeof f.roll === "number" && Number.isFinite(f.roll)
          ? clamp(f.roll, -45, 45)
          : lmPose.roll ?? 0;

      // Blend AI Euler angles with landmark geometry for crisp, anatomically faithful 3D turn
      const targetYaw =
        lmPose.yaw !== undefined ? aiYaw * 0.58 + lmPose.yaw * 0.42 : aiYaw;
      const targetPitch =
        lmPose.pitch !== undefined ? aiPitch * 0.62 + lmPose.pitch * 0.38 : aiPitch;
      const targetRoll =
        lmPose.roll !== undefined ? aiRoll * 0.45 + lmPose.roll * 0.55 : aiRoll;

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let j = 0; j < MAX_FACES; j++) {
        const slot = this.facePool[j];
        if (!slot.active || matched[j]) continue;
        const d = Math.hypot(slot.cx - cx, slot.cy - cy);
        if (d < 34 && d < bestDist) {
          bestDist = d;
          bestIdx = j;
        }
      }

      if (bestIdx >= 0) {
        matched[bestIdx] = 1;
        const slot = this.facePool[bestIdx];
        slot.label = label;
        slot.expression = expression;
        if (matchedName && matchConfidence >= 0.45) {
          slot.matchedName = matchedName;
          slot.matchConfidence = matchConfidence;
        } else if (slot.matchedName && slot.matchConfidence > 0.3) {
          slot.matchConfidence *= 0.85;
          if (slot.matchConfidence < 0.3) {
            slot.matchedName = "";
            slot.matchConfidence = 0;
          }
        }
        const freshNative = slot.isNative && nowMs - slot.lastUpdateMs <= 280;
        if (!freshNative) {
          slot.cx = cx;
          slot.cy = cy;
          slot.w = bw;
          slot.h = bh;
          if (incomingLmGrid.length >= 2) {
            slot.lmGrid = incomingLmGrid;
          }
          slot.lastUpdateMs = nowMs;
        } else if (incomingLmGrid.length >= 2 && slot.lmGrid.length < 2) {
          slot.lmGrid = incomingLmGrid;
        }
        // Smooth Euler angles with anti-flip clamping
        slot.yaw += clamp(targetYaw - slot.yaw, -24, 24) * 0.6;
        slot.pitch += clamp(targetPitch - slot.pitch, -20, 20) * 0.6;
        slot.roll += clamp(targetRoll - slot.roll, -22, 22) * 0.62;
        slot.depth = slot.depth * 0.35 + depth * 0.65;
        slot.confidence = Math.max(slot.confidence, 0.92);
      } else {
        for (let j = 0; j < MAX_FACES; j++) {
          if (!this.facePool[j].active) {
            const slot = this.facePool[j];
            slot.active = true;
            slot.id = this.nextFaceId++;
            slot.label = label;
            slot.matchedName = matchedName && matchConfidence >= 0.45 ? matchedName : "";
            slot.matchConfidence = slot.matchedName ? matchConfidence : 0;
            slot.expression = expression;
            slot.cx = cx;
            slot.cy = cy;
            slot.w = bw;
            slot.h = bh;
            slot.depth = depth;
            slot.yaw = targetYaw;
            slot.pitch = targetPitch;
            slot.roll = targetRoll;
            slot.lmGrid = incomingLmGrid;
            slot.confidence = 0.92;
            slot.lastUpdateMs = nowMs;
            slot.isNative = false;
            matched[j] = 1;
            break;
          }
        }
      }
    }

    for (let j = 0; j < MAX_FACES; j++) {
      const slot = this.facePool[j];
      if (!slot.active || matched[j]) continue;
      if (slot.isNative && nowMs - slot.lastUpdateMs < 350) continue;
      slot.confidence *= 0.36;
      if (slot.confidence < 0.25 || nowMs - slot.lastUpdateMs > 2400) {
        slot.active = false;
        slot.lmGrid = [];
      }
    }
    this.rebuildFaceOutputPool();
  }

  public applyDetections(
    objects: DetectedObjectInput[],
    nowMs: number,
    faces: DetectedFaceInput[] = []
  ): void {
    const shiftX = this.scanActive ? this.pendingShiftX : 0;
    const shiftY = this.scanActive ? this.pendingShiftY : 0;
    this.scanActive = false;
    this.pendingShiftX = 0;
    this.pendingShiftY = 0;

    this.mergeAiFaces(faces, shiftX, shiftY, nowMs);

    // Semantic AI detections always replace local-CV fallback tracks cleanly
    // while preserving explicit live AI annotations (until cleared or replaced)
    if (objects.length > 0) {
      this.localFallbackMode = false;
      for (let i = 0; i < MAX_TRACKS; i++) {
        const slot = this.pool[i];
        if (slot.active && slot.isLocalFallback && !slot.isAiAnnotation) {
          slot.active = false;
          slot.isLocalFallback = false;
          this.slotOutputActive[i] = 0;
          this.workerPool.clearSlot(i);
        }
      }
    }

    const totalShiftNorm = Math.hypot(shiftX / GW, shiftY / GH);
    const largePanOccurred = totalShiftNorm > 0.42;

    const matchedIdx = new Uint8Array(MAX_TRACKS);
    const useWorkers = this.workerPool.isAvailable();

    // Stage 1: Deduplicate incoming batch so one physical object = one detection
    const uniqueObjects: DetectedObjectInput[] = [];
    for (let d = 0; d < objects.length; d++) {
      const det = objects[d];
      const kind: TrackKind =
        det.kind === "person" || det.kind === "action" || det.kind === "object"
          ? det.kind
          : "object";
      const label = (det.label || "").trim().slice(0, 32);
      if (!label) continue;
      const xmin = clamp(det.xmin, 0, 1);
      const xmax = clamp(det.xmax, 0, 1);
      const ymin = clamp(det.ymin, 0, 1);
      const ymax = clamp(det.ymax, 0, 1);
      const nw = Math.max(0.05, xmax - xmin);
      const nh = Math.max(0.05, ymax - ymin);
      const ncx = (xmin + xmax) * 0.5;
      const ncy = (ymin + ymax) * 0.5;

      let dupOf = -1;
      for (let u = 0; u < uniqueObjects.length; u++) {
        const kept = uniqueObjects[u];
        const kKind: TrackKind =
          kept.kind === "person" || kept.kind === "action" || kept.kind === "object"
            ? kept.kind
            : "object";
        const kxmin = clamp(kept.xmin, 0, 1);
        const kxmax = clamp(kept.xmax, 0, 1);
        const kymin = clamp(kept.ymin, 0, 1);
        const kymax = clamp(kept.ymax, 0, 1);
        if (
          tracksAreDuplicate(
            kKind,
            kept.label,
            (kxmin + kxmax) * 0.5,
            (kymin + kymax) * 0.5,
            Math.max(0.05, kxmax - kxmin),
            Math.max(0.05, kymax - kymin),
            kind,
            label,
            ncx,
            ncy,
            nw,
            nh,
            1
          )
        ) {
          dupOf = u;
          break;
        }
      }
      if (dupOf >= 0) {
        const kept = uniqueObjects[dupOf];
        if (!kept.action && det.action) kept.action = det.action;
        if (!kept.detail && det.detail) kept.detail = det.detail;
        if (!kept.distance && det.distance) kept.distance = det.distance;
        if ((!kept.pose || kept.pose.length === 0) && det.pose && det.pose.length > 0) {
          kept.pose = det.pose;
        }
        continue;
      }
      uniqueObjects.push(det);
      if (uniqueObjects.length >= MAX_TRACKS) break;
    }

    for (let d = 0; d < uniqueObjects.length; d++) {
      const det = uniqueObjects[d];
      const kind: TrackKind =
        det.kind === "person" || det.kind === "action" || det.kind === "object"
          ? det.kind
          : "object";
      const xmin = clamp(det.xmin, 0, 1);
      const xmax = clamp(det.xmax, 0, 1);
      const ymin = clamp(det.ymin, 0, 1);
      const ymax = clamp(det.ymax, 0, 1);
      const normW = Math.max(0.05, xmax - xmin);
      const normH = Math.max(0.05, ymax - ymin);
      const bw = normW * GW;
      const bh = normH * GH;

      const cx = (xmin + xmax) * 0.5 * GW + shiftX;
      const cy = (ymin + ymax) * 0.5 * GH + shiftY;
      if (cx < -10 || cx > GW + 10 || cy < -10 || cy > GH + 10) continue;

      const hasDetDepth =
        typeof det.depth === "number" && Number.isFinite(det.depth);
      const targetDepth = hasDetDepth
        ? clamp(det.depth as number, 0, 1)
        : estimateDepth(normW, normH);
      const plane = normPlane(det.plane);
      const targetTiltX =
        typeof det.tiltX === "number" && Number.isFinite(det.tiltX)
          ? clamp(det.tiltX, -60, 60)
          : defaultPlaneTiltX(plane);
      const targetTiltY =
        typeof det.tiltY === "number" && Number.isFinite(det.tiltY)
          ? clamp(det.tiltY, -60, 60)
          : 0;
      const targetRoll =
        typeof det.roll === "number" && Number.isFinite(det.roll)
          ? clamp(det.roll, -35, 35)
          : 0;
      const rawLabel = det.label.trim().slice(0, 32);
      if (!rawLabel) continue;
      let label = rawLabel;
      const action = (det.action || "").trim().slice(0, 36);
      let detail = (det.detail || "").trim().slice(0, 36);
      const distance = (det.distance || "").trim().slice(0, 12);

      // Project recognized face matchedName / expression directly onto overlapping person track
      if (kind === "person") {
        const genericPerson =
          /^(человек|мужчина|женщина|парень|девушка|персона|person|люди)$/i.test(
            rawLabel
          );
        let bestFace: InternalFace | null = null;
        let bestFaceDist = Infinity;
        for (let fIdx = 0; fIdx < MAX_FACES; fIdx++) {
          const face = this.facePool[fIdx];
          if (!face.active) continue;
          const withinX = Math.abs(face.cx - cx) <= Math.max(bw * 0.55, 16);
          const withinY = Math.abs(face.cy - cy) <= Math.max(bh * 0.55, 18);
          if (withinX && withinY) {
            const fd = Math.hypot(face.cx - cx, face.cy - cy);
            if (fd < bestFaceDist) {
              bestFaceDist = fd;
              bestFace = face;
            }
          }
        }
        if (bestFace) {
          if (bestFace.matchedName && (genericPerson || bestFace.matchConfidence >= 0.45)) {
            label = bestFace.matchedName;
          }
          if (!detail && bestFace.expression) {
            detail = bestFace.expression;
          }
        }
      }

      const normLabel = normalizeLabelKey(label);

      const incomingPoseGrid: PoseJoint[] =
        kind === "person" && Array.isArray(det.pose)
          ? det.pose.slice(0, 15).map((pt) => ({
              p: pt.p,
              x: clamp(pt.x, 0, 1) * GW + shiftX,
              y: clamp(pt.y, 0, 1) * GH + shiftY,
            }))
          : [];

      // Stage 2: Check ALL active slots (including already matched!) so duplicate hits enrich instead of spawning
      let bestIdx = -1;
      let bestScore = 0;
      let hitAlreadyMatched = false;

      for (let i = 0; i < MAX_TRACKS; i++) {
        const tr = this.pool[i];
        if (!tr.active) continue;
        const iou = boxIoU(tr.cx, tr.cy, tr.w, tr.h, cx, cy, bw, bh);
        const dist = Math.hypot(tr.cx - cx, tr.cy - cy) / GW;
        const sameLabel =
          normalizeLabelKey(tr.label) === normLabel ||
          labelsMatchSameObject(tr.label, label);
        const sameKind = tr.kind === kind;
        const isDup = tracksAreDuplicate(
          tr.kind,
          tr.label,
          tr.cx,
          tr.cy,
          tr.w,
          tr.h,
          kind,
          label,
          cx,
          cy,
          bw,
          bh,
          GW
        );
        if (
          isDup ||
          (sameLabel && dist < 0.36) ||
          (sameKind && iou > 0.22) ||
          iou > 0.32
        ) {
          const score =
            iou * 2.2 +
            (sameLabel ? 0.75 : 0) +
            (sameKind ? 0.2 : 0) -
            dist * 0.9;
          if (score > bestScore) {
            bestScore = score;
            bestIdx = i;
            hitAlreadyMatched = matchedIdx[i] === 1;
          }
        }
      }

      if (bestIdx >= 0 && hitAlreadyMatched) {
        const tr = this.pool[bestIdx];
        const prevGeneric = /^(объект|человек|персона|предмет|неизвестно)$/i.test(
          tr.label.trim()
        );
        const nextGeneric = /^(объект|человек|персона|предмет|неизвестно)$/i.test(
          label.trim()
        );
        if ((prevGeneric && !nextGeneric) || (!nextGeneric && label.length >= tr.label.length)) {
          tr.label = label;
        }
        if (!tr.action && action) tr.action = action;
        if (!tr.detail && detail) tr.detail = detail;
        if (!tr.distance && distance) tr.distance = distance;
        if (tr.poseGrid.length === 0 && incomingPoseGrid.length > 0) {
          tr.poseGrid = incomingPoseGrid;
        }
        continue;
      }

      const halfX = clamp(bw * 0.32, 4, 22);
      const halfY = clamp(bh * 0.32, 4, 16);

      if (bestIdx >= 0) {
        matchedIdx[bestIdx] = 1;
        const tr = this.pool[bestIdx];
        tr.kind = kind;
        tr.label = label;
        tr.action = action;
        tr.detail = detail;
        if (distance) tr.distance = distance;
        if (incomingPoseGrid.length > 0) {
          tr.poseGrid = incomingPoseGrid;
        }
        const errDist = Math.hypot(cx - tr.cx, cy - tr.cy);
        const trackSpeed = Math.hypot(tr.vx, tr.vy);

        // Lock stationary objects so AI bbox jitter never nudges a motionless object's label!
        let stationaryLock = false;
        if (
          this.hasLuma &&
          tr.patchReady &&
          trackSpeed < 3.5 &&
          this.shakeLevel < 0.18 &&
          errDist < Math.max(tr.w, tr.h) * 0.55
        ) {
          const stayNcc = scorePatch(
            this.luma,
            tr.cx,
            tr.cy,
            halfX,
            halfY,
            tr.patch,
            this.scratch
          );
          if (stayNcc >= 0.72) {
            stationaryLock = true;
          }
        }

        const isDynamic =
          this.shakeLevel > 0.22 || trackSpeed > 24 || totalShiftNorm > 0.08;
        let blend = 0;
        if (stationaryLock) {
          blend = errDist > 8 ? 0.22 : 0;
        } else if (isDynamic) {
          blend = errDist > 20 ? 0.68 : errDist > 8 ? 0.45 : 0.18;
        } else {
          blend =
            errDist > 22 ? 0.68 : errDist > 9 ? 0.42 : errDist > 3.5 ? 0.24 : 0.08;
        }

        if (blend > 0) {
          tr.cx = clamp(tr.cx + (cx - tr.cx) * blend, 0, GW - 1);
          tr.cy = clamp(tr.cy + (cy - tr.cy) * blend, 0, GH - 1);
        }
        if (!stationaryLock) {
          tr.w += (bw - tr.w) * 0.16;
          tr.h += (bh - tr.h) * 0.16;
        }
        const depthAlpha = stationaryLock ? 0.0 : hasDetDepth ? (tr.hasAiDepth ? 0.14 : 0.85) : 0.06;
        if (depthAlpha > 0 && (Math.abs(targetDepth - tr.depth) > 0.04 || !tr.hasAiDepth)) {
          tr.depth += (targetDepth - tr.depth) * depthAlpha;
        }
        if (hasDetDepth) tr.hasAiDepth = true;
        tr.plane = plane;
        if (!stationaryLock) {
          tr.tiltX += (targetTiltX - tr.tiltX) * 0.18;
          tr.tiltY += (targetTiltY - tr.tiltY) * 0.18;
          tr.roll += (targetRoll - tr.roll) * 0.18;
        }
        tr.confidence = Math.max(tr.confidence, 0.94);
        tr.lastAiUpdateMs = nowMs;
        tr.missedAiCount = 0;
        tr.blurCoastFrames = 0;

        let newPatch: Float32Array | null = null;
        if (
          this.hasLuma &&
          !stationaryLock &&
          (!tr.patchReady || (errDist > 10 && this.shakeLevel < 0.45))
        ) {
          if (samplePatch(this.luma, tr.cx, tr.cy, halfX, halfY, this.freshPatch)) {
            tr.patch.set(this.freshPatch);
            tr.patchReady = true;
            newPatch = tr.patch;
          }
        }

        if (useWorkers && (blend > 0 || newPatch !== null)) {
          this.workerPool.initSlot(bestIdx, {
            id: tr.id,
            kind: tr.kind,
            cx: tr.cx,
            cy: tr.cy,
            w: tr.w,
            h: tr.h,
            confidence: tr.confidence,
            patch: newPatch,
            keepVelocity: true,
            noPatchReset: newPatch === null,
          });
        }
      } else if (!largePanOccurred) {
        let slotIdx = -1;
        let lowestConf = Infinity;
        for (let i = 0; i < MAX_TRACKS; i++) {
          if (!this.pool[i].active) {
            slotIdx = i;
            break;
          }
          if (!matchedIdx[i] && this.pool[i].confidence < lowestConf) {
            lowestConf = this.pool[i].confidence;
            slotIdx = i;
          }
        }
        if (slotIdx >= 0) {
          const clampedCx = clamp(cx, 0, GW - 1);
          const clampedCy = clamp(cy, 0, GH - 1);
          const tr = this.pool[slotIdx];
          tr.active = true;
          tr.id = this.nextId++;
          tr.kind = kind;
          tr.label = label;
          tr.action = action;
          tr.detail = detail;
          tr.distance = distance;
          tr.cx = clampedCx;
          tr.cy = clampedCy;
          tr.w = bw;
          tr.h = bh;
          tr.segCx = clampedCx;
          tr.segCy = clampedCy;
          tr.segW = bw;
          tr.segH = bh;
          tr.motionEnergy = kind === "action" ? 0.55 : 0;
          tr.vx = 0;
          tr.vy = 0;
          tr.depth = targetDepth;
          tr.hasAiDepth = hasDetDepth;
          tr.plane = plane;
          tr.tiltX = targetTiltX;
          tr.tiltY = targetTiltY;
          tr.roll = targetRoll;
          tr.occluded = false;
          tr.confidence = 0.92;
          tr.lastAiUpdateMs = nowMs;
          tr.missedAiCount = 0;
          tr.blurCoastFrames = 0;
          tr.isLocalFallback = false;
          tr.poseGrid = incomingPoseGrid;
          tr.patchReady = this.hasLuma
            ? samplePatch(this.luma, clampedCx, clampedCy, halfX, halfY, tr.patch)
            : false;
          matchedIdx[slotIdx] = 1;

          if (useWorkers) {
            this.workerPool.initSlot(slotIdx, {
              id: tr.id,
              kind: tr.kind,
              cx: tr.cx,
              cy: tr.cy,
              w: tr.w,
              h: tr.h,
              confidence: tr.confidence,
              patch: tr.patchReady ? tr.patch : null,
            });
          }
        }
      }
    }

    // Remove vanished/out-of-frame objects immediately when missing from AI scan AND low live visual match
    const decay = this.shakeLevel > 0.25 ? 0.58 : 0.42;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active || matchedIdx[i]) continue;
      tr.missedAiCount += 1;
      tr.confidence *= decay;

      const outEdge =
        tr.cx < 1.5 || tr.cx > GW - 1.5 || tr.cy < 1.5 || tr.cy > GH - 1.5;
      let patchAlive = false;
      if (!outEdge && this.hasLuma && tr.patchReady && this.shakeLevel < 0.35) {
        const halfX = clamp(tr.w * 0.32, 4, 22);
        const halfY = clamp(tr.h * 0.32, 4, 16);
        const liveScore = scorePatch(
          this.luma,
          tr.cx,
          tr.cy,
          halfX,
          halfY,
          tr.patch,
          this.scratch
        );
        patchAlive = liveScore >= 0.56;
      }

      if (
        outEdge ||
        !patchAlive ||
        tr.missedAiCount >= 1 ||
        tr.confidence <= 0.28 ||
        nowMs - tr.lastAiUpdateMs > 3400
      ) {
        tr.active = false;
        tr.poseGrid = [];
        this.slotOutputActive[i] = 0;
        this.workerPool.clearSlot(i);
      }
    }

    // Stage 3: Final live pairwise dedup across all active tracks
    this.deduplicateActiveTracks(-1);
    this.rebuildOutputPool();
    this.slotListeners.forEach((fn) => fn(-1));
  }

  /**
   * Immediately updates a live track label (and optional kind / matching face name)
   * right after recognition, voice edit, or tap-to-rename without waiting for AI refresh.
   */
  /**
   * Immediately updates a live track label (and optional kind / notes / color / matching face name)
   * right after recognition, voice edit, or tap-to-rename without waiting for AI refresh.
   */
  public updateTrackLabel(
    trackId: number,
    newLabel: string,
    newKind?: TrackKind,
    notes?: string,
    color?: string
  ): boolean {
    const clean = newLabel.trim().slice(0, 32);
    if (!clean) return false;
    let updated = false;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active || tr.id !== trackId) continue;
      tr.label = clean;
      if (newKind) tr.kind = newKind;
      if (notes !== undefined) {
        const cleanNotes = notes.trim().slice(0, 64);
        tr.customNotes = cleanNotes || undefined;
        if (cleanNotes) tr.detail = cleanNotes;
      }
      if (color) tr.highlightColor = color;
      tr.isLocalFallback = false;
      tr.confidence = Math.max(tr.confidence, 0.96);
      tr.lastAiUpdateMs = performance.now();
      updated = true;

      if (tr.kind === "person") {
        for (let f = 0; f < MAX_FACES; f++) {
          const face = this.facePool[f];
          if (!face.active) continue;
          if (
            Math.abs(face.cx - tr.cx) <= Math.max(tr.w * 0.6, 18) &&
            Math.abs(face.cy - tr.cy) <= Math.max(tr.h * 0.6, 20)
          ) {
            face.matchedName = clean;
            face.matchConfidence = 0.98;
          }
        }
        this.rebuildFaceOutputPool();
      }
      break;
    }
    if (updated) {
      this.rebuildOutputPool();
      this.slotListeners.forEach((fn) => fn(-1));
    }
    return updated;
  }

  /**
   * Renames any active track matching a given raw/current text label or mini-description.
   */
  public renameLabelByText(
    origText: string,
    newText: string,
    newKind?: TrackKind,
    notes?: string,
    color?: string
  ): number | null {
    const normOrig = normalizeLabelKey(origText);
    if (!normOrig) return null;
    const origTokens = normOrig.split(/\s+/).filter((t) => t.length >= 3);

    let bestId: number | null = null;
    let bestScore = 0;

    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active) continue;
      const normTr = normalizeLabelKey(tr.label);
      const normDesc = normalizeLabelKey(tr.customNotes || tr.detail || "");
      let score = 0;
      if (normTr === normOrig) score = 100;
      else if (normTr.includes(normOrig) || normOrig.includes(normTr)) score = 70;
      else if (normDesc && (normDesc.includes(normOrig) || normOrig.includes(normDesc))) score = 45;
      else if (origTokens.length > 0) {
        const hits = origTokens.filter((t) => normTr.includes(t) || normDesc.includes(t)).length;
        if (hits > 0) score = hits * 20;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = tr.id;
      }
    }

    if (bestId !== null) {
      this.updateTrackLabel(bestId, newText, newKind, notes, color);
    }
    return bestId;
  }

  /**
   * Selects or segments an object in the stream matching a search string.
   */
  public selectOrSegmentByLabel(
    targetLabel: string,
    segment: boolean,
    color = "emerald"
  ): TrackedObjectSnapshot | null {
    const normTarget = normalizeLabelKey(targetLabel);
    let bestTrack: InternalTrack | null = null;
    let bestScore = -1;

    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active) continue;
      const normTr = normalizeLabelKey(tr.label);
      let score = 0;
      if (normTr === normTarget) score = 10;
      else if (normTr.includes(normTarget) || normTarget.includes(normTr)) score = 5;
      if (score > bestScore) {
        bestScore = score;
        bestTrack = tr;
      }
    }

    if (!bestTrack) return null;

    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (tr !== bestTrack) {
        tr.isSelected = false;
        tr.isSegmented = false;
      }
    }

    bestTrack.isSelected = true;
    bestTrack.isSegmented = segment;
    bestTrack.highlightColor = color;
    bestTrack.polygonGrid = this.computeContourPolygon(bestTrack);
    this.rebuildOutputPool();
    this.slotListeners.forEach((fn) => fn(-1));

    const snap = this.outputPool.find((o) => o.id === bestTrack?.id);
    return snap ?? null;
  }

  /**
   * Toggles selection and segmentation on a track by id.
   */
  public selectTrackById(
    trackId: number,
    segment = true,
    color = "cyan"
  ): TrackedObjectSnapshot | null {
    let target: InternalTrack | null = null;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (tr.active && tr.id === trackId) {
        target = tr;
        const nextState = !tr.isSelected;
        tr.isSelected = nextState;
        tr.isSegmented = segment && nextState;
        tr.highlightColor = color;
        if (nextState) {
          tr.polygonGrid = this.computeContourPolygon(tr);
        }
      } else {
        tr.isSelected = false;
        tr.isSegmented = false;
      }
    }
    this.rebuildOutputPool();
    this.slotListeners.forEach((fn) => fn(-1));
    return target && target.isSelected
      ? this.outputPool.find((o) => o.id === target?.id) ?? null
      : null;
  }

  /**
   * Clears any active object selection, segmentation, and AI-drawn annotations.
   */
  public clearSelection(): void {
    let changed = false;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (tr.isSelected || tr.isSegmented) {
        tr.isSelected = false;
        tr.isSegmented = false;
        changed = true;
      }
    }
    if (changed) {
      this.rebuildOutputPool();
      this.slotListeners.forEach((fn) => fn(-1));
    }
  }

  /**
   * Anchors AI-requested bounding boxes, contours, and floating OCR text directly
   * onto the real-time NCC worker tracker so overlays stay glued to moving objects.
   */
  public applyAiAnnotations(
    items: AiAnnotationInput[],
    replaceExisting = true
  ): number {
    if (!Array.isArray(items) || items.length === 0) return 0;
    const nowMs = performance.now();
    const useWorkers = this.workerPool.isAvailable();

    if (replaceExisting) {
      for (let i = 0; i < MAX_TRACKS; i++) {
        const slot = this.pool[i];
        if (slot.isAiAnnotation) {
          slot.active = false;
          slot.isAiAnnotation = false;
          slot.ocrText = undefined;
          slot.annotationStyle = undefined;
          slot.isSelected = false;
          slot.isSegmented = false;
          this.slotOutputActive[i] = 0;
          this.workerPool.clearSlot(i);
        }
      }
    }

    let placed = 0;
    for (const item of items.slice(0, 6)) {
      const xmin = clamp(Number(item.xmin) || 0, 0, 0.98);
      const ymin = clamp(Number(item.ymin) || 0, 0, 0.98);
      const xmax = clamp(Number(item.xmax) || xmin + 0.1, xmin + 0.04, 1);
      const ymax = clamp(Number(item.ymax) || ymin + 0.1, ymin + 0.04, 1);
      const bw = Math.max(8, (xmax - xmin) * GW);
      const bh = Math.max(8, (ymax - ymin) * GH);
      const cx = (xmin + xmax) * 0.5 * GW;
      const cy = (ymin + ymax) * 0.5 * GH;

      // Pick a free slot, or reclaim oldest non-AI track so user's explicit request always wins
      let slotIdx = -1;
      for (let i = 0; i < MAX_TRACKS; i++) {
        if (!this.pool[i].active) {
          slotIdx = i;
          break;
        }
      }
      if (slotIdx < 0) {
        let oldestAge = -1;
        for (let i = 0; i < MAX_TRACKS; i++) {
          const s = this.pool[i];
          if (s.isAiAnnotation) continue;
          const age = nowMs - s.lastAiUpdateMs;
          if (age > oldestAge) {
            oldestAge = age;
            slotIdx = i;
          }
        }
      }
      if (slotIdx < 0) break;

      const tr = this.pool[slotIdx];
      tr.active = true;
      tr.id = this.nextId++;
      tr.kind =
        item.kind === "person" || item.kind === "action" ? item.kind : "object";
      tr.label = (item.label || item.ocrText || item.notes || "Выделенная область")
        .trim()
        .slice(0, 32);
      tr.action = "";
      tr.detail = item.notes ? item.notes.trim().slice(0, 64) : "";
      tr.distance = "";
      tr.cx = cx;
      tr.cy = cy;
      tr.w = bw;
      tr.h = bh;
      tr.segCx = cx;
      tr.segCy = cy;
      tr.segW = bw;
      tr.segH = bh;
      tr.motionEnergy = 0;
      tr.vx = 0;
      tr.vy = 0;
      tr.depth = clamp(0.35 + (bw / GW) * 0.9, 0.35, 0.92);
      tr.hasAiDepth = true;
      tr.plane = "front";
      tr.tiltX = 0;
      tr.tiltY = 0;
      tr.roll = 0;
      tr.occluded = false;
      tr.confidence = clamp(
        typeof item.confidence === "number" ? item.confidence : 0.96,
        0.65,
        1
      );
      tr.lastAiUpdateMs = nowMs;
      tr.missedAiCount = 0;
      tr.blurCoastFrames = 0;
      tr.isLocalFallback = false;
      tr.poseGrid = [];
      tr.isSelected = true;
      tr.isSegmented = item.style === "contour";
      tr.highlightColor = item.color || (item.style === "text" ? "amber" : "cyan");
      tr.customNotes = item.notes;
      tr.ocrText = item.ocrText ? item.ocrText.trim().slice(0, 120) : undefined;
      tr.annotationStyle = item.style || (tr.ocrText ? "text" : "box");
      tr.isAiAnnotation = true;
      tr.aiAnnotationUntilMs = nowMs + 90_000;
      tr.polygonGrid =
        item.style === "contour" ? this.computeContourPolygon(tr) : undefined;

      if (this.hasLuma) {
        tr.patchReady = samplePatch(
          this.luma,
          cx,
          cy,
          clamp(bw * 0.32, 4, 22),
          clamp(bh * 0.32, 4, 16),
          tr.patch
        );
      } else {
        tr.patchReady = false;
      }

      if (useWorkers) {
        this.workerPool.initSlot(slotIdx, {
          id: tr.id,
          kind: tr.kind,
          cx: tr.cx,
          cy: tr.cy,
          w: tr.w,
          h: tr.h,
          confidence: tr.confidence,
          patch: tr.patchReady ? tr.patch : null,
        });
      }

      this.writeSlotSnapshot(slotIdx);
      placed++;
    }

    if (placed > 0) {
      this.recountActiveOutput();
      this.slotListeners.forEach((fn) => fn(-1));
    }
    return placed;
  }

  /**
   * Removes all active AI-drawn annotations (boxes, contours, OCR overlays).
   */
  public clearAiAnnotations(): number {
    let removed = 0;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (tr.isAiAnnotation) {
        tr.active = false;
        tr.isAiAnnotation = false;
        tr.isSelected = false;
        tr.isSegmented = false;
        tr.ocrText = undefined;
        tr.annotationStyle = undefined;
        this.slotOutputActive[i] = 0;
        this.workerPool.clearSlot(i);
        removed++;
      }
    }
    if (removed > 0) {
      this.recountActiveOutput();
      this.slotListeners.forEach((fn) => fn(-1));
    }
    return removed;
  }

  public getAiAnnotationCount(): number {
    let count = 0;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (this.pool[i].active && this.pool[i].isAiAnnotation) count++;
    }
    return count;
  }

  /**
   * Applies local user-saved aliases (label + mini-description + kind) across all live tracks in 0ms.
   */
  public applyLabelAliases(
    aliases: ReadonlyArray<{
      rawKey: string;
      customLabel: string;
      customKind?: TrackKind | string;
      notes?: string;
    }>
  ): void {
    if (aliases.length === 0) return;
    const map = new Map<
      string,
      { customLabel: string; customKind?: TrackKind; notes?: string }
    >();
    for (const a of aliases) {
      if (!a.rawKey || !a.customLabel) continue;
      const validKind: TrackKind | undefined =
        a.customKind === "person" || a.customKind === "action" || a.customKind === "object"
          ? a.customKind
          : undefined;
      map.set(a.rawKey, {
        customLabel: a.customLabel,
        customKind: validKind,
        notes: typeof a.notes === "string" ? a.notes.trim().slice(0, 64) : undefined,
      });
    }
    let changed = false;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active) continue;
      const k = normalizeLabelKey(tr.label);
      const hit = map.get(k);
      if (!hit) continue;
      if (hit.customLabel && hit.customLabel !== tr.label) {
        tr.label = hit.customLabel.slice(0, 32);
        changed = true;
      }
      if (hit.customKind && hit.customKind !== tr.kind) {
        tr.kind = hit.customKind;
        changed = true;
      }
      if (hit.notes && hit.notes !== tr.customNotes) {
        tr.customNotes = hit.notes;
        tr.detail = hit.notes;
        changed = true;
      }
    }
    for (let f = 0; f < MAX_FACES; f++) {
      const face = this.facePool[f];
      if (!face.active) continue;
      const k = normalizeLabelKey(face.matchedName || face.label);
      const hit = map.get(k);
      if (hit && hit.customLabel && hit.customLabel !== face.matchedName) {
        face.matchedName = hit.customLabel.slice(0, 32);
        face.matchConfidence = Math.max(face.matchConfidence, 0.92);
        changed = true;
      }
    }
    if (changed) {
      this.rebuildFaceOutputPool();
      this.rebuildOutputPool();
      this.slotListeners.forEach((fn) => fn(-1));
    }
  }

  /**
   * Compact real-time summary of visible spatial labels so the AI voice agent
   * knows exact originalLabel names when the user asks to rename or describe them.
   */
  public getSpatialSceneSummary(): string {
    const active: InternalTrack[] = [];
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active || tr.isLocalFallback || !tr.label || tr.confidence <= 0.22) continue;
      active.push(tr);
    }

    const activeFaces: InternalFace[] = [];
    for (let j = 0; j < MAX_FACES; j++) {
      const f = this.facePool[j];
      if (!f.active || f.confidence <= 0.28) continue;
      activeFaces.push(f);
    }

    if (active.length === 0 && activeFaces.length === 0) return "";

    // Nearest objects first by fused 3D depth
    active.sort((a, b) => b.depth - a.depth);

    const planeRu: Record<PlaneKind, string> = {
      floor: "на полу",
      table: "на столе",
      wall: "на стене",
      ceiling: "на потолке",
      angled: "под углом",
      front: "",
    };

    const describePos = (cxNorm: number, cyNorm: number): string => {
      const h = cxNorm < 0.36 ? "слева" : cxNorm > 0.64 ? "справа" : "по центру";
      const v = cyNorm < 0.32 ? "вверху" : cyNorm > 0.7 ? "внизу" : "";
      return v ? `${h}, ${v}` : h;
    };

    const objLines = active.slice(0, 10).map((tr) => {
      const pos = describePos(tr.cx / GW, tr.cy / GH);
      const plane = planeRu[tr.plane];
      const dist = tr.distance && tr.distance !== "—" ? tr.distance : "";
      const speed = Math.hypot(tr.vx, tr.vy);
      let move = "";
      if (speed > 0.45) {
        if (Math.abs(tr.vx) >= Math.abs(tr.vy)) {
          move = tr.vx > 0 ? "движется вправо" : "движется влево";
        } else {
          move = tr.vy > 0 ? "смещается ниже" : "поднимается";
        }
      }
      const extras = [
        pos,
        dist,
        plane,
        tr.action || "",
        tr.customNotes || tr.detail || "",
        move,
        tr.occluded ? "частично перекрыт" : "",
      ].filter(Boolean);
      return `${tr.label} [${extras.join(", ")}]`;
    });

    const parts: string[] = [];
    if (objLines.length > 0) {
      parts.push(`Ближе всего: ${active[0].label}${active[0].distance ? ` (${active[0].distance})` : ""}.`);
      parts.push(`Пространственная карта (от ближнего к дальнему): ${objLines.join("; ")}.`);
    }

    if (activeFaces.length > 0) {
      const faceLines = activeFaces.slice(0, 4).map((f) => {
        const who = f.matchedName ? `${f.matchedName}` : f.label;
        const pos = describePos(f.cx / GW, f.cy / GH);
        const turn =
          Math.abs(f.yaw) >= 22
            ? f.yaw > 0
              ? "смотрит вправо"
              : "смотрит влево"
            : "смотрит прямо";
        const expr = f.expression || "";
        return `${who} (${[pos, expr, turn].filter(Boolean).join(", ")})`;
      });
      parts.push(`Лица в кадре: ${faceLines.join("; ")}.`);
    }

    return parts.join(" ");
  }

  public getVisibleLabelsSummary(): string {
    return this.getSpatialSceneSummary();
  }

  public getOutputPool(): readonly TrackedObjectSnapshot[] {
    return this.outputPool;
  }

  public getSlotSnapshot(slotIdx: number): TrackedObjectSnapshot | null {
    if (slotIdx < 0 || slotIdx >= MAX_TRACKS || !this.slotOutputActive[slotIdx]) {
      return null;
    }
    return this.outputPool[slotIdx];
  }

  public getSlotCount(): number {
    return MAX_TRACKS;
  }

  public setPerformanceBudget(budget: { maxWorkers?: number; frameSkip?: number }): void {
    if (typeof budget.maxWorkers === "number" && Number.isFinite(budget.maxWorkers)) {
      this.workerPool.setMaxWorkers(budget.maxWorkers);
    }
    if (typeof budget.frameSkip === "number" && Number.isFinite(budget.frameSkip)) {
      this.workerFrameSkip = Math.max(0, Math.min(3, Math.round(budget.frameSkip)));
    }
  }

  public getActiveWorkerCount(): number {
    return this.workerPool.getActiveWorkerCount();
  }

  public getActiveCount(): number {
    return this.activeOutputCount;
  }

  public getFacePool(): readonly FaceSnapshot[] {
    return this.faceOutputPool;
  }

  public getActiveFaceCount(): number {
    return this.activeFaceCount;
  }

  private rebuildFaceOutputPool(): void {
    let idx = 0;
    for (let i = 0; i < MAX_FACES; i++) {
      const f = this.facePool[i];
      if (!f.active || f.confidence <= 0.2) continue;
      const out = this.faceOutputPool[idx++];
      out.id = f.id;
      out.label = f.label;
      out.matchedName = f.matchedName;
      out.matchConfidence = f.matchConfidence;
      out.expression = f.expression;
      out.cx = f.cx / GW;
      out.cy = f.cy / GH;
      out.w = f.w / GW;
      out.h = f.h / GH;
      out.depth = f.depth;
      out.yaw = f.yaw;
      out.pitch = f.pitch;
      out.roll = f.roll;
      out.confidence = f.confidence;
      out.lm =
        f.lmGrid.length > 0
          ? f.lmGrid.map((pt) => ({ p: pt.p, x: pt.x / GW, y: pt.y / GH }))
          : [];
    }
    this.activeFaceCount = idx;
  }

  private rebuildOutputPool(): void {
    for (let i = 0; i < MAX_TRACKS; i++) {
      this.writeSlotSnapshot(i);
    }
    this.recountActiveOutput();
  }

  public step(video: HTMLVideoElement | null, nowMs: number): number {
    if (this.lastStepMs > 0 && nowMs - this.lastStepMs < 8) {
      return this.activeOutputCount;
    }
    this.lastStepMs = nowMs;

    let anyActive = false;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (this.pool[i].active) {
        anyActive = true;
        break;
      }
    }
    let anyFace = false;
    for (let i = 0; i < MAX_FACES; i++) {
      if (this.facePool[i].active) {
        anyFace = true;
        break;
      }
    }

    const videoReady = Boolean(video && video.readyState >= 2 && video.videoWidth > 0);
    const videoTime = videoReady && video ? video.currentTime : -1;
    const stalledClock =
      videoReady &&
      video &&
      !video.paused &&
      (this.lastFrameMs === 0 || nowMs - this.lastFrameMs >= 36);
    const isNewVideoFrame =
      (videoTime >= 0 && videoTime !== this.lastVideoTime) || stalledClock;

    if (!anyActive && !anyFace) {
      this.activeOutputCount = 0;
      const sampleInterval =
        this.localFallbackMode || this.scanActive || this.hasExternalPins ? 28 : 260;
      if (
        ((this.localFallbackMode || this.scanActive || this.hasExternalPins) &&
          isNewVideoFrame) ||
        nowMs - this.lastFpSampleMs >= sampleInterval
      ) {
        if (this.ingestVideoFrame(video)) {
          this.estimateGlobalMotion();
          const instShake = clamp((this.camSpeed - 0.8) / 11, 0, 1);
          this.shakeLevel =
            instShake > this.shakeLevel
              ? this.shakeLevel * 0.45 + instShake * 0.55
              : this.shakeLevel * 0.88 + instShake * 0.12;
          if (this.scanActive) {
            this.pendingShiftX += this.camShiftX;
            this.pendingShiftY += this.camShiftY;
          }
          if (videoTime >= 0) this.lastVideoTime = videoTime;
          this.lastFpSampleMs = nowMs;
          if (this.localFallbackMode && nowMs - this.lastLocalScanMs >= 380) {
            this.lastLocalScanMs = nowMs;
            this.runLocalVisionFallback(nowMs);
          }
        }
      }
      return this.activeOutputCount;
    }

    const gotFrame = isNewVideoFrame ? this.ingestVideoFrame(video) : false;
    if (!gotFrame) {
      return this.activeOutputCount;
    }

    const frameDt =
      this.lastFrameMs > 0
        ? clamp((nowMs - this.lastFrameMs) / 1000, 0.012, 0.14)
        : 0.033;
    this.lastFrameMs = nowMs;
    if (videoTime >= 0) this.lastVideoTime = videoTime;
    this.lastFpSampleMs = nowMs;

    this.estimateGlobalMotion();
    const instShake = clamp((this.camSpeed - 0.8) / 11, 0, 1);
    this.shakeLevel =
      instShake > this.shakeLevel
        ? this.shakeLevel * 0.4 + instShake * 0.6
        : this.shakeLevel * 0.86 + instShake * 0.14;

    if (this.scanActive) {
      this.pendingShiftX += this.camShiftX;
      this.pendingShiftY += this.camShiftY;
    }

    // Keep detected faces AND their 3D landmarks glued instantaneously to camera ego-motion
    if (anyFace && (this.camShiftX !== 0 || this.camShiftY !== 0)) {
      for (let i = 0; i < MAX_FACES; i++) {
        const f = this.facePool[i];
        if (!f.active) continue;
        f.cx += this.camShiftX;
        f.cy += this.camShiftY;
        if (f.lmGrid.length > 0) {
          shiftPose(f.lmGrid, this.camShiftX, this.camShiftY);
        }
        if (f.cx < 1 || f.cx > GW - 1 || f.cy < 1 || f.cy > GH - 1) {
          f.active = false;
          f.lmGrid = [];
        }
      }
      this.rebuildFaceOutputPool();
    }

    // Subtle perspective yaw response for plane-aligned surfaces during camera panning
    if (anyActive && Math.abs(this.camShiftX) > 0.3) {
      const panYawDelta = this.camShiftX * 0.22;
      for (let i = 0; i < MAX_TRACKS; i++) {
        const tr = this.pool[i];
        if (!tr.active) continue;
        if (tr.plane === "wall" || tr.plane === "angled" || tr.plane === "table" || tr.plane === "floor") {
          tr.tiltY = clamp(tr.tiltY + panYawDelta, -55, 55);
        }
      }
    }

    if (anyActive && this.workerPool.isAvailable()) {
      const tickMod = this.workerFrameSkip > 0 ? this.frameTick++ % (this.workerFrameSkip + 1) : 0;
      const isSteady =
        this.camSpeed < 1.2 &&
        this.shakeLevel <= 0.14 &&
        Math.abs(this.camShiftX) < 0.8 &&
        Math.abs(this.camShiftY) < 0.8;
      if (tickMod !== 0 && isSteady) {
        return this.activeOutputCount;
      }
      const prev = this.hasPrevLuma ? this.prevLuma : null;
      for (let i = 0; i < MAX_TRACKS; i++) {
        if (!this.pool[i].active) continue;
        this.workerPool.dispatchFrame(
          i,
          this.luma,
          prev,
          this.camShiftX,
          this.camShiftY,
          this.camSpeed,
          this.shakeLevel,
          frameDt
        );
      }
      return this.activeOutputCount;
    }

    // Synchronous fallback
    const shaking = this.camSpeed >= 1.2 || this.shakeLevel > 0.14;
    for (let i = 0; i < MAX_TRACKS; i++) {
      const tr = this.pool[i];
      if (!tr.active) continue;
      if (this.camShiftX !== 0 || this.camShiftY !== 0) {
        tr.cx += this.camShiftX;
        tr.cy += this.camShiftY;
        shiftPose(tr.poseGrid, this.camShiftX, this.camShiftY);
        if (tr.cx < 1 || tr.cx > GW - 1 || tr.cy < 1 || tr.cy > GH - 1) {
          tr.active = false;
          tr.poseGrid = [];
          this.slotOutputActive[i] = 0;
          continue;
        }
      }
      if (tr.patchReady) {
        const halfX = clamp(tr.w * 0.32, 4, 22);
        const halfY = clamp(tr.h * 0.32, 4, 16);
        const stayScore = scorePatch(
          this.luma,
          tr.cx,
          tr.cy,
          halfX,
          halfY,
          tr.patch,
          this.scratch
        );
        if (stayScore < 0.96 || shaking) {
          let bestS = stayScore;
          let bx = tr.cx;
          let by = tr.cy;
          for (let dy = -8; dy <= 8; dy += 2) {
            for (let dx = -8; dx <= 8; dx += 2) {
              const cx = clamp(tr.cx + dx, 0, GW - 1);
              const cy = clamp(tr.cy + dy, 0, GH - 1);
              const s = scorePatch(this.luma, cx, cy, halfX, halfY, tr.patch, this.scratch);
              if (s > bestS) {
                bestS = s;
                bx = cx;
                by = cy;
              }
            }
          }
          if (bestS >= 0.45) {
            const ddx = (bx - tr.cx) * 0.82;
            const ddy = (by - tr.cy) * 0.82;
            tr.cx += ddx;
            tr.cy += ddy;
            shiftPose(tr.poseGrid, ddx, ddy);
            tr.segCx = tr.cx;
            tr.segCy = tr.cy;
            tr.confidence = clamp(tr.confidence * 0.88 + bestS * 0.16, 0, 1);
          }
        }
      }
    }

    if (this.localFallbackMode && nowMs - this.lastLocalScanMs >= 520) {
      this.lastLocalScanMs = nowMs;
      this.runLocalVisionFallback(nowMs);
    }

    this.rebuildOutputPool();
    return this.activeOutputCount;
  }

  /**
   * Pure on-device salient contrast & motion detector when AI Vision quota is rate-limited.
   * Feeds into the exact same 60 FPS Web Worker tracker so AR corners & labels stay responsive.
   */
  private runLocalVisionFallback(nowMs: number): void {
    if (!this.hasLuma) return;
    const cols = 10;
    const rows = 6;
    const cellW = Math.floor(GW / cols);
    const cellH = Math.floor(GH / rows);
    const candidates: Array<{ cx: number; cy: number; score: number; moving: boolean }> = [];

    for (let r = 0; r < rows; r++) {
      const y0 = r * cellH + 2;
      const y1 = Math.min(GH - 3, (r + 1) * cellH - 2);
      for (let c = 0; c < cols; c++) {
        const x0 = c * cellW + 2;
        const x1 = Math.min(GW - 3, (c + 1) * cellW - 2);
        let gradSum = 0;
        let diffSum = 0;
        let count = 0;
        for (let y = y0; y <= y1; y += 2) {
          const rowOff = y * GW;
          for (let x = x0; x <= x1; x += 2) {
            const p = rowOff + x;
            const gx = Math.abs(this.luma[p + 1] - this.luma[p - 1]);
            const gy = Math.abs(this.luma[p + GW] - this.luma[p - GW]);
            gradSum += gx + gy;
            if (this.hasPrevLuma && this.camSpeed < 1.5) {
              diffSum += Math.abs(this.luma[p] - this.prevLuma[p]);
            }
            count++;
          }
        }
        if (count === 0) continue;
        const avgGrad = gradSum / count;
        const avgDiff = diffSum / count;
        // Weight edge center mildly so salient foreground subjects win over outer borders
        const dxCenter = (c + 0.5) / cols - 0.5;
        const dyCenter = (r + 0.5) / rows - 0.5;
        const centerBoost = 1.18 - Math.hypot(dxCenter, dyCenter) * 0.45;
        const score = (avgGrad * 0.85 + avgDiff * 1.9) * centerBoost;
        if (avgGrad >= 18 || avgDiff >= 14) {
          candidates.push({
            cx: (c + 0.5) * cellW,
            cy: (r + 0.5) * cellH,
            score,
            moving: avgDiff >= 15,
          });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    const chosen: typeof candidates = [];
    for (let i = 0; i < candidates.length && chosen.length < 4; i++) {
      const cand = candidates[i];
      if (chosen.some((k) => Math.hypot(k.cx - cand.cx, k.cy - cand.cy) < 34)) {
        continue;
      }
      chosen.push(cand);
    }

    if (chosen.length === 0) return;

    // Never fabricate fake placeholder names like "Движение" or "Объект 1"
    // — only real recognized labels from vision/AI/aliases should be rendered.
    for (let s = 0; s < MAX_TRACKS; s++) {
      const tr = this.pool[s];
      if (tr.active && tr.isLocalFallback) {
        tr.active = false;
        tr.isLocalFallback = false;
        this.slotOutputActive[s] = 0;
        this.workerPool.clearSlot(s);
      }
    }

    this.rebuildOutputPool();
    this.slotListeners.forEach((fn) => fn(-1));
  }

  public getTrackCount(): number {
    let count = 0;
    for (let i = 0; i < MAX_TRACKS; i++) {
      if (this.pool[i].active) count++;
    }
    return count;
  }
}
