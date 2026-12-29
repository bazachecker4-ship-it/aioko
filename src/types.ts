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

export type VoiceName = "Zephyr" | "Kore" | "Puck" | "Charon" | "Fenrir" | "Orus";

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

export type MeshNodeRole = "viewer" | "sensor";

export interface RemoteTrackedEntity {
  label: string;
  kind: "person" | "action" | "object";
  distance?: string;
  action?: string;
  matchedName?: string;
  cx?: number;
  cy?: number;
  w?: number;
  h?: number;
}

export interface MeshNodeTelemetry {
  nodeId: string;
  roomId: string;
  name: string;
  role: MeshNodeRole;
  /** Angle in degrees (-180..180) relative to primary room forward vector */
  bearingDeg: number;
  scene: string;
  entities: RemoteTrackedEntity[];
  facesCount: number;
  batteryPct: number | null;
  charging: boolean | null;
  online: boolean;
  hasSecondaryCam: boolean;
  previewJpg?: string;
  updatedAtMs: number;
  p2pStatus?: "connecting" | "open" | "closed";
  p2pLatencyMs?: number | null;
}

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
}

export type StreamFilterId = "hidden-objects" | "hidden-cameras" | "em-field";

export interface StreamFilterTelemetry {
  activeFilters: StreamFilterId[];
  hiddenObjectsCount: number;
  hiddenCamerasCount: number;
  emAnomalyPct: number;
  emSourcesSummary: string;
  compassDeg: number | null;
  compassCardinal: string;
  magneticUt: number | null;
  magneticDeltaUt: number | null;
  hasMagnetometer: boolean;
  hasCompass: boolean;
  needsOrientationPermission: boolean;
  workerComputeMs: Record<StreamFilterId, number>;
}

export interface AssistantSettings {
  cardboardMode: boolean;
  immersionMode: boolean;
  cardboardEyeGapPx: number;
  cardboardImmersion: number;
  eyeSeparationPx: number;
  hudConvergencePx: number;
  lensZoom: number;
  voiceName: VoiceName;
  facingMode: "environment" | "user";
  visionResolution: VisionResolution;
  showReticle: boolean;
  showSubtitles: boolean;
  showMetrics: boolean;
  showEdgeRadar: boolean;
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
  meshEnabled: boolean;
  meshRoomCode: string;
  meshDeviceName: string;
  meshRole: MeshNodeRole;
  meshBearingDeg: number;
  meshSharePreview: boolean;
  meshShareToAi: boolean;
  secondaryDeviceId: string;
  bluetoothAudioInputId?: string;
  bluetoothAudioOutputId?: string;
  activeStreamFilters: StreamFilterId[];
  streamFilterSensitivity: number;
}

export type RemoteOpticsPatch = Partial<
  Pick<
    AssistantSettings,
    | "cardboardMode"
    | "immersionMode"
    | "cardboardEyeGapPx"
    | "cardboardImmersion"
    | "eyeSeparationPx"
    | "hudConvergencePx"
    | "lensZoom"
    | "stereoDepthScale"
    | "lensDistortion"
    | "stereoCameraOffsetPx"
  >
>;

export interface IncomingMeshMessage {
  id: string;
  fromNodeId: string;
  fromName: string;
  message: string;
  speakAloud: boolean;
  ts: number;
}

export interface P2pPeerStatus {
  status: "connecting" | "open" | "closed";
  latencyMs: number | null;
  labelsCount: number;
  lastActivityMs: number;
}

export interface SpatialPingEvent {
  id: string;
  peerId: string;
  peerName: string;
  x: number;
  y: number;
  label?: string;
  createdAt: number;
}

export interface BluetoothTelemetryData {
  batteryPct: number | null;
  manufacturer: string | null;
  model: string | null;
  heartRateBpm: number | null;
  temperatureC: number | null;
  humidityPct: number | null;
  pressureHpa: number | null;
  distanceM: number | null;
  headingDeg: number | null;
  pitchDeg: number | null;
  rollDeg: number | null;
  obstacleAlert: boolean;
  lastUartText: string | null;
  updatedAtMs: number;
}

export interface ConnectedBluetoothDevice {
  id: string;
  name: string;
  status: "connecting" | "connected" | "reconnecting" | "disconnected";
  services: string[];
  hasUartWrite: boolean;
  hasUartNotify: boolean;
  telemetry: BluetoothTelemetryData;
  error?: string | null;
}

export interface AudioDeviceOption {
  deviceId: string;
  label: string;
  kind: "audioinput" | "audiooutput";
}
