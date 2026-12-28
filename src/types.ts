export type MemoryCategory = "fact" | "note" | "location" | "task";

export interface PersonMemory {
  id: string;
  ownerId: string;
  name: string;
  role: string;
  appearance: string;
  notes: string;
  tags: string[];
  createdAtMs: number;
  updatedAtMs: number;
}

export interface FactMemory {
  id: string;
  ownerId: string;
  title: string;
  content: string;
  category: MemoryCategory;
  createdAtMs: number;
  updatedAtMs: number;
}

export type LiveConnectionState =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "error";

export type VoiceName = "Zephyr" | "Kore" | "Puck" | "Charon" | "Fenrir";

export type VisionResolution = 256 | 320 | 512;

export interface TranscriptEntry {
  id: string;
  speaker: "user" | "assistant";
  text: string;
  isFinal: boolean;
  ts: number;
}

export interface LiveMetrics {
  cameraFps: number;
  aiFps: number;
  frameWidth: number;
  frameHeight: number;
  frameKb: number;
  encodeMs: number;
  pingMs: number | null;
  responseMs: number | null;
}

export interface HudNotice {
  id: string;
  text: string;
  kind: "memory" | "person" | "system" | "error";
  createdAt: number;
}

export interface SpatialPin {
  id: string;
  label: string;
  transcript: string;
  /** Normalized 0..1 camera coordinates at capture time */
  x: number;
  y: number;
  depth: number;
  plane: "wall" | "floor" | "table" | "ceiling" | "front" | "angled";
  tiltX: number;
  tiltY: number;
  durationSec: number;
  createdAtMs: number;
  /** Optional in-session audio object URL for instant voice replay */
  audioUrl?: string;
}

export interface AssistantSettings {
  cardboardMode: boolean;
  eyeSeparationPx: number;
  hudConvergencePx: number;
  lensZoom: number;
  voiceName: VoiceName;
  facingMode: "environment" | "user";
  visionResolution: VisionResolution;
  showReticle: boolean;
  showSubtitles: boolean;
  showMetrics: boolean;
  autoGreeting: boolean;
  showSpatialLabels: boolean;
  showFaceMask: boolean;
  showSkeletons: boolean;
  showRoomPins: boolean;
  floorTiltOffsetDeg: number;
  horizonRollOffsetDeg: number;
  stereoDepthScale: number;
  faceMaskScale: number;
  lensDistortion: number;
  stereoCameraOffsetPx: number;
  gazeInteract: boolean;
}
