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
  count?: number;
  priority?: "low" | "normal" | "high";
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

export type MeshNodeRole = "viewer" | "sensor" | "compute" | "beacon";

export type EcoModeSetting = "auto" | "off" | "force";

export type DevicePerformanceTier = "low" | "balanced" | "high";

export interface DeviceCapabilityProfile {
  tier: DevicePerformanceTier;
  cpuCores: number;
  memoryGb: number | null;
  hasHardwareGpu: boolean;
  powerScore: number;
  networkType: string | null;
  downlinkMbps: number | null;
  rttMs: number | null;
  networkSignature: string;
  maxWorkers: number;
  workerFrameSkip: number;
  idealCameraWidth: number;
  idealCameraHeight: number;
  idealCameraFps: number;
  visionIntervalScale: number;
  maxRemoteVideoStreams: number;
}

export interface MeshCapabilities {
  camera: boolean;
  mic: boolean;
  ble: boolean;
  ai: boolean;
  tier?: DevicePerformanceTier;
  cores?: number;
  memoryGb?: number;
  powerScore?: number;
  activeTasks?: number;
}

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
  compassDeg?: number | null;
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
  computeScore?: number;
  isLeader?: boolean;
  thermalThrottled?: boolean;
  capabilities?: MeshCapabilities;
  bleSummary?: string;
  streamWatchersCount?: number;
  activeTasksCount?: number;
  streamStatus?: "active" | "queued";
  streamSlot?: number | null;
  queuePosition?: number | null;
  joinedAtMs?: number;
  sensorField?: MeshSensorFieldSnapshot;
}

export interface MeshLobbyState {
  maxActiveSlots: number;
  activeCount: number;
  queueCount: number;
  activeNodeIds: string[];
}

export interface MeshSensorFieldSnapshot {
  magneticUt: number | null;
  magneticDeltaUt: number | null;
  magneticMicroUt: number | null;
  magneticVector?: { x: number; y: number; z: number } | null;
  vectorTiltDeg?: number | null;
  headingJitterDeg: number;
  accelVibration: number;
  gyroRateDegS?: number;
  emAnomalyPct: number;
  networkRttMs: number | null;
  rttJitterMs: number | null;
  lux?: number | null;
  updatedAtMs: number;
}

export type PeerAcceptanceState = "pending" | "accepted" | "dismissed";

export interface PendingDevicePrompt {
  id: string;
  kind: "mesh-peer" | "local-camera";
  nodeId?: string;
  cameraDeviceId?: string;
  name: string;
  role?: MeshNodeRole;
  bearingDeg?: number;
  scene?: string;
  previewJpg?: string;
  capabilities?: MeshCapabilities;
  createdAtMs: number;
}

export type SwarmDropKind = "text" | "ocr" | "frame" | "link";

export interface SwarmDrop {
  id: string;
  seq?: number;
  fromNodeId: string;
  fromName: string;
  targetNodeId: string;
  kind: SwarmDropKind;
  text?: string;
  url?: string;
  imageJpg?: string;
  ts: number;
}

export type SwarmTaskKind = "watch" | "hd-snap" | "ai-detect" | "locate" | "cross-search";
export type SwarmTaskStatus = "queued" | "running" | "done" | "error";

export interface SwarmTask {
  id: string;
  fromNodeId: string;
  fromName: string;
  targetNodeId: string;
  kind: SwarmTaskKind;
  query?: string;
  imageJpg?: string;
  status: SwarmTaskStatus;
  resultText?: string;
  resultImageJpg?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SwarmCrossSearchHit {
  nodeId: string;
  nodeName: string;
  matchText: string;
  imageJpg?: string;
  entities?: RemoteTrackedEntity[];
  ts: number;
}

export interface MemoryTombstone {
  id: string;
  kind: "person" | "memory" | "alias";
  deletedAtMs: number;
}

export interface MemorySyncBundle {
  msgId?: string;
  people?: PersonMemory[];
  memories?: FactMemory[];
  aliases?: Array<{
    rawKey: string;
    rawLabel: string;
    customLabel: string;
    kind?: "person" | "object" | "action" | "device" | "text" | "hazard";
    notes?: string;
    color?: string;
    segmented?: boolean;
    updatedAtMs: number;
  }>;
  tombstones?: MemoryTombstone[];
  ts: number;
}

export interface SwarmActivityEntry {
  id: string;
  kind: "drop" | "task" | "memory" | "leader" | "locate" | "ping" | "message" | "p2p";
  title: string;
  detail?: string;
  ts: number;
}

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
}

export type StreamFilterId =
  | "hidden-objects"
  | "hidden-cameras"
  | "em-field"
  | "em-vision";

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
  videoEnabled: boolean;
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
  hapticsEnabled: boolean;
  wakeLockEnabled: boolean;
  ecoMode: EcoModeSetting;
  swarmAutoOffload: boolean;
  swarmSyncMemory: boolean;
  anomalySearchMode: boolean;
  magneticFieldGain: number;
  emVisionHideVideo: boolean;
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
