import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { scoreMeshComputePeer } from "../lib/deviceProfile";
import type { FastObjectTracker } from "../lib/fastObjectTracker";
import { getTabSessionId } from "../lib/sessionIdentity";
import {
  enqueueOutbox,
  getOutboxCount,
  markOutboxAttempts,
  peekOutbox,
  removeOutboxItems,
} from "../lib/offlineOutbox";
import type { CapturedFrame } from "./useCameraStream";
import type { PeopleRosterHint } from "./useSpatialVision";
import type {
  CameraDeviceOption,
  DeviceCapabilityProfile,
  IncomingMeshMessage,
  MemorySyncBundle,
  MeshCapabilities,
  MeshLobbyState,
  MeshNodeRole,
  MeshNodeTelemetry,
  P2pPeerStatus,
  PeerAcceptanceState,
  PendingDevicePrompt,
  RemoteOpticsPatch,
  RemoteTrackedEntity,
  SpatialPingEvent,
  SwarmActivityEntry,
  SwarmCrossSearchHit,
  SwarmDrop,
  SwarmDropKind,
  SwarmTask,
  SwarmTaskKind,
} from "../types";

export interface DiscoveredMeshRoom {
  roomId: string;
  peerCount: number;
  cameraCount: number;
  hasVideo: boolean;
  leaderName?: string;
  bestPowerScore?: number;
  peersPreview: Array<{ name: string; role: MeshNodeRole; hasVideo: boolean; tier?: string }>;
  updatedAtMs: number;
  source?: "network" | "local-tab";
}

export interface CustomStreamSource {
  id: string;
  name: string;
  url: string;
  kind?: string;
}

export interface RemoteKnowledgePayload {
  aliases?: Array<{
    rawKey?: string;
    rawLabel: string;
    customLabel: string;
    customKind?: string;
    notes?: string;
    color?: string;
    segmented?: boolean;
  }>;
  person?: {
    name: string;
    role?: string;
    appearance?: string;
  };
}

interface UseMultiDeviceMeshOptions {
  enabled: boolean;
  roomCode: string;
  deviceName: string;
  role: MeshNodeRole;
  bearingDeg: number;
  sharePreview: boolean;
  secondaryDeviceId: string;
  primaryStream: MediaStream | null;
  sceneDescription: string;
  trackerRef: MutableRefObject<FastObjectTracker | null>;
  capturePrimaryFrame: (opts?: {
    maxDim?: number;
    quality?: number;
  }) => CapturedFrame | null;
  peopleRoster: PeopleRosterHint[];
  ecoActive?: boolean;
  networkConstrained?: boolean;
  deviceProfile?: DeviceCapabilityProfile;
  networkSignature?: string;
  bleSummary?: string;
  hasBleConnected?: boolean;
  swarmAutoOffload?: boolean;
  swarmSyncMemory?: boolean;
  onNotice?: (text: string, kind?: "system" | "person" | "error") => void;
  onRemoteOpticsCommand?: (patch: RemoteOpticsPatch, fromName: string) => void;
  onIncomingMessage?: (msg: IncomingMeshMessage) => void;
  onRemoteKnowledge?: (knowledge: RemoteKnowledgePayload) => void;
  onRemoteMemorySync?: (bundle: MemorySyncBundle, fromName: string) => void;
  onLocatePing?: (fromName: string) => void;
  onAcceptLocalCamera?: (deviceId: string, label: string) => void;
  onNewDevicePrompt?: (prompt: PendingDevicePrompt) => void;
}

function normalizeDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

export function describeRelativeDirection(deltaDeg: number): string {
  const d = normalizeDeg(deltaDeg);
  const abs = Math.abs(d);
  if (abs <= 32) return "спереди";
  if (abs >= 140) return "сзади";
  return d > 0 ? "справа" : "слева";
}

function getTabNodeId(): string {
  try {
    const existing = sessionStorage.getItem("oko_mesh_node_id");
    if (existing && /^[a-zA-Z0-9_-]{6,48}$/.test(existing)) return existing;
    const created = `n_${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem("oko_mesh_node_id", created);
    return created;
  } catch {
    return `n_${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function useMultiDeviceMesh({
  enabled,
  roomCode,
  deviceName,
  role,
  bearingDeg,
  sharePreview,
  secondaryDeviceId,
  primaryStream,
  sceneDescription,
  trackerRef,
  capturePrimaryFrame,
  peopleRoster,
  ecoActive = false,
  networkConstrained = false,
  deviceProfile,
  networkSignature,
  bleSummary = "",
  hasBleConnected = false,
  swarmAutoOffload = true,
  swarmSyncMemory = true,
  onNotice,
  onRemoteOpticsCommand,
  onIncomingMessage,
  onRemoteKnowledge,
  onRemoteMemorySync,
  onLocatePing,
  onAcceptLocalCamera,
  onNewDevicePrompt,
}: UseMultiDeviceMeshOptions) {
  const nodeIdRef = useRef<string>(getTabNodeId());
  const [connected, setConnected] = useState(false);
  const [meshPingMs, setMeshPingMs] = useState<number | null>(null);
  const [meshError, setMeshError] = useState<string | null>(null);
  const [remoteNodes, setRemoteNodes] = useState<MeshNodeTelemetry[]>([]);
  const [peerAcceptance, setPeerAcceptance] = useState<Record<string, PeerAcceptanceState>>({});
  const peerAcceptanceRef = useRef<Record<string, PeerAcceptanceState>>({});
  peerAcceptanceRef.current = peerAcceptance;
  const outboundWatchersRef = useRef<Set<string>>(new Set());
  const [pendingPrompts, setPendingPrompts] = useState<PendingDevicePrompt[]>([]);
  const [remoteStreams, setRemoteStreams] = useState<Map<string, MediaStream>>(
    () => new Map()
  );
  const [availableCameras, setAvailableCameras] = useState<CameraDeviceOption[]>([]);
  const [secondaryNode, setSecondaryNode] = useState<MeshNodeTelemetry | null>(null);
  const [secondaryStream, setSecondaryStream] = useState<MediaStream | null>(null);
  const [secondaryError, setSecondaryError] = useState<string | null>(null);
  const [yawOffsetDeg, setYawOffsetDeg] = useState(0);
  const [p2pStats, setP2pStats] = useState<Map<string, P2pPeerStatus>>(() => new Map());
  const [spatialPings, setSpatialPings] = useState<SpatialPingEvent[]>([]);
  const [discoveredRooms, setDiscoveredRooms] = useState<DiscoveredMeshRoom[]>([]);
  const [lanAddresses, setLanAddresses] = useState<string[]>([]);
  const [isDiscoveringStreams, setIsDiscoveringStreams] = useState(false);
  const [customStreams] = useState<CustomStreamSource[]>([]);
  const [leaderNodeId, setLeaderNodeId] = useState<string | null>(null);
  const [drops, setDrops] = useState<SwarmDrop[]>([]);
  const [tasks, setTasks] = useState<SwarmTask[]>([]);
  const [activityLog, setActivityLog] = useState<SwarmActivityEntry[]>([]);
  const [crossSearchHits, setCrossSearchHits] = useState<SwarmCrossSearchHit[]>([]);
  const [crossSearchPending, setCrossSearchPending] = useState(false);
  const [outboxCount, setOutboxCount] = useState<number>(() => getOutboxCount());
  const [lobbyState, setLobbyState] = useState<MeshLobbyState>({
    maxActiveSlots: 8,
    activeCount: 0,
    queueCount: 0,
    activeNodeIds: [],
  });
  const [localStreamStatus, setLocalStreamStatus] = useState<"active" | "queued">("active");
  const [localStreamSlot, setLocalStreamSlot] = useState<number | null>(null);
  const [localQueuePosition, setLocalQueuePosition] = useState<number | null>(null);

  const knownCamIdsRef = useRef<Set<string> | null>(null);
  const localTabsMapRef = useRef<
    Map<
      string,
      {
        nodeId: string;
        roomId: string;
        deviceName: string;
        role: MeshNodeRole;
        hasVideo: boolean;
        updatedAtMs: number;
      }
    >
  >(new Map());

  const batteryRef = useRef<{ pct: number | null; charging: boolean | null }>({
    pct: null,
    charging: null,
  });
  const compassAlphaBaseRef = useRef<number | null>(null);
  const latestCompassAlphaRef = useRef<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const rtcPeersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const rtcDataChannelsRef = useRef<Map<string, RTCDataChannel>>(new Map());
  const rtcPendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const rtcMetaRef = useRef<
    Map<
      string,
      {
        makingOffer: boolean;
        ignoreOffer: boolean;
        reconnectAttempts: number;
        reconnectTimer: number | null;
        disconnectTimer: number | null;
        lastRestartAt: number;
        lastActivityAt: number;
      }
    >
  >(new Map());
  const remoteNodesRef = useRef<MeshNodeTelemetry[]>([]);
  remoteNodesRef.current = remoteNodes;
  const pendingMessagesRef = useRef<
    Map<
      string,
      {
        id: string;
        targetNodeId: string | "all";
        message: string;
        speakAloud: boolean;
        attempts: number;
        createdAt: number;
        lastAttemptAt: number;
      }
    >
  >(new Map());
  const forceWsReconnectRef = useRef<((forceRestart?: boolean) => void) | null>(null);
  const seenMessageIdsRef = useRef<Set<string>>(new Set());
  const pushNowRef = useRef<((force?: boolean) => void) | null>(null);
  const hasRemotePeersRef = useRef(false);
  const trackerRefStable = trackerRef;
  const primaryStreamRef = useRef<MediaStream | null>(primaryStream);
  primaryStreamRef.current = primaryStream;
  const sceneRef = useRef(sceneDescription);
  sceneRef.current = sceneDescription;
  const deviceNameRef = useRef(deviceName);
  deviceNameRef.current = deviceName;
  const roleRef = useRef(role);
  roleRef.current = role;
  const bearingDegRef = useRef(bearingDeg);
  bearingDegRef.current = bearingDeg;
  const sharePreviewRef = useRef(sharePreview);
  sharePreviewRef.current = sharePreview;
  const secondaryDeviceIdRef = useRef(secondaryDeviceId);
  secondaryDeviceIdRef.current = secondaryDeviceId;
  const capturePrimaryRef = useRef(capturePrimaryFrame);
  capturePrimaryRef.current = capturePrimaryFrame;
  const rosterRef = useRef(peopleRoster);
  rosterRef.current = peopleRoster;
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const onRemoteOpticsRef = useRef(onRemoteOpticsCommand);
  onRemoteOpticsRef.current = onRemoteOpticsCommand;
  const onIncomingMessageRef = useRef(onIncomingMessage);
  onIncomingMessageRef.current = onIncomingMessage;
  const onRemoteKnowledgeRef = useRef(onRemoteKnowledge);
  onRemoteKnowledgeRef.current = onRemoteKnowledge;
  const onRemoteMemorySyncRef = useRef(onRemoteMemorySync);
  onRemoteMemorySyncRef.current = onRemoteMemorySync;
  const onLocatePingRef = useRef(onLocatePing);
  onLocatePingRef.current = onLocatePing;
  const onAcceptLocalCameraRef = useRef(onAcceptLocalCamera);
  onAcceptLocalCameraRef.current = onAcceptLocalCamera;
  const onNewDevicePromptRef = useRef(onNewDevicePrompt);
  onNewDevicePromptRef.current = onNewDevicePrompt;
  const ecoActiveRef = useRef(ecoActive);
  ecoActiveRef.current = ecoActive;
  const networkConstrainedRef = useRef(networkConstrained);
  networkConstrainedRef.current = networkConstrained;
  const deviceProfileRef = useRef<DeviceCapabilityProfile | undefined>(deviceProfile);
  deviceProfileRef.current = deviceProfile;
  const bleSummaryRef = useRef(bleSummary);
  bleSummaryRef.current = bleSummary;
  const hasBleConnectedRef = useRef(hasBleConnected);
  hasBleConnectedRef.current = hasBleConnected;
  const swarmAutoOffloadRef = useRef(swarmAutoOffload);
  swarmAutoOffloadRef.current = swarmAutoOffload;
  const swarmSyncMemoryRef = useRef(swarmSyncMemory);
  swarmSyncMemoryRef.current = swarmSyncMemory;
  const seqCounterRef = useRef(1);
  const activeSearchIdRef = useRef<string | null>(null);
  const personAlertCooldownRef = useRef<Map<string, number>>(new Map());
  const prevPeersRef = useRef<Map<string, string>>(new Map());
  const hasInitialMeshSyncRef = useRef(false);
  const activeTasksCountRef = useRef(0);
  const lastLanSignatureRef = useRef<string | null>(null);
  const subscribedVideoOrderRef = useRef<string[]>([]);
  const offloadedVisionWaitersRef = useRef<
    Map<string, (resultText: string | undefined, status: "done" | "error") => void>
  >(new Map());

  const pushActivity = useCallback(
    (kind: SwarmActivityEntry["kind"], title: string, detail?: string) => {
      const entry: SwarmActivityEntry = {
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind,
        title: title.slice(0, 80),
        detail: detail ? detail.slice(0, 120) : undefined,
        ts: Date.now(),
      };
      setActivityLog((prev) => [entry, ...prev].slice(0, 40));
    },
    []
  );

  const markEventSeen = useCallback((id: string): boolean => {
    if (!id) return false;
    if (seenMessageIdsRef.current.has(id)) return true;
    seenMessageIdsRef.current.add(id);
    if (seenMessageIdsRef.current.size > 300) {
      const arr = Array.from(seenMessageIdsRef.current);
      seenMessageIdsRef.current = new Set(arr.slice(-150));
    }
    return false;
  }, []);

  const sendDataChannelSafe = useCallback(
    (targetNodeId: string | "all", payload: string): boolean => {
      let sent = false;
      if (targetNodeId === "all") {
        for (const [, dc] of rtcDataChannelsRef.current.entries()) {
          if (dc.readyState === "open" && dc.bufferedAmount < 65_536) {
            try {
              dc.send(payload);
              sent = true;
            } catch {
              // ignore
            }
          }
        }
      } else {
        const dc = rtcDataChannelsRef.current.get(targetNodeId);
        if (dc && dc.readyState === "open" && dc.bufferedAmount < 65_536) {
          try {
            dc.send(payload);
            sent = true;
          } catch {
            // ignore
          }
        }
      }
      return sent;
    },
    []
  );

  const getLocalCapabilities = useCallback((): MeshCapabilities => {
    const prof = deviceProfileRef.current;
    return {
      camera: Boolean(primaryStreamRef.current),
      mic: true,
      ble: Boolean(hasBleConnectedRef.current),
      ai: !ecoActiveRef.current && (typeof navigator === "undefined" || navigator.onLine),
      tier: prof?.tier,
      cores: prof?.cpuCores,
      memoryGb: prof?.memoryGb ?? undefined,
      powerScore: prof?.powerScore,
      activeTasks: activeTasksCountRef.current,
    };
  }, []);

  const getCompassDeg = useCallback((): number | null => {
    const raw = latestCompassAlphaRef.current;
    if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
    return ((Math.round(raw) % 360) + 360) % 360;
  }, []);

  // Enumerate all connected video input devices (USB webcams, dual phone cams, etc.)
  const refreshCameras = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const vids = list
        .filter((d) => d.kind === "videoinput" && d.deviceId)
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label.trim() || `Камера ${idx + 1}`,
        }));
      const prevSet = knownCamIdsRef.current;
      if (prevSet !== null) {
        for (const cam of vids) {
          if (!prevSet.has(cam.deviceId) && cam.deviceId !== secondaryDeviceIdRef.current) {
            const prompt: PendingDevicePrompt = {
              id: `cam:${cam.deviceId}`,
              kind: "local-camera",
              cameraDeviceId: cam.deviceId,
              name: cam.label,
              role: "sensor",
              createdAtMs: Date.now(),
            };
            setPendingPrompts((prev) => {
              if (prev.some((p) => p.id === prompt.id)) return prev;
              return [prompt, ...prev].slice(0, 8);
            });
            onNewDevicePromptRef.current?.(prompt);
          }
        }
      }
      knownCamIdsRef.current = new Set(vids.map((v) => v.deviceId));
      setAvailableCameras(vids);
    } catch {
      // ignore enumeration errors before permission
    }
  }, []);

  useEffect(() => {
    void refreshCameras();
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = () => void refreshCameras();
    md.addEventListener("devicechange", onChange);
    return () => md.removeEventListener("devicechange", onChange);
  }, [refreshCameras]);

  // Automatic network stream discovery (GET /api/mesh/discover + BroadcastChannel across tabs)
  const discoverNetworkStreams = useCallback(
    async (silent = true) => {
      if (!silent) setIsDiscoveringStreams(true);
      try {
        const res = await fetch("/api/mesh/discover", { cache: "no-store" });
        if (!res.ok) return;
        const json = (await res.json()) as {
          rooms?: DiscoveredMeshRoom[];
          lanAddresses?: string[];
          lanSignature?: string;
        };
        if (Array.isArray(json.lanAddresses)) {
          setLanAddresses(json.lanAddresses);
        }
        const nextLanSig =
          typeof json.lanSignature === "string"
            ? json.lanSignature
            : Array.isArray(json.lanAddresses)
              ? json.lanAddresses.join(",")
              : "";
        if (
          lastLanSignatureRef.current !== null &&
          nextLanSig &&
          nextLanSig !== lastLanSignatureRef.current
        ) {
          lastLanSignatureRef.current = nextLanSig;
          pushActivity("p2p", "Обнаружена смена подсети / LAN", nextLanSig);
          forceWsReconnectRef.current?.(false);
          pushNowRef.current?.(true);
        } else if (lastLanSignatureRef.current === null && nextLanSig) {
          lastLanSignatureRef.current = nextLanSig;
        }

        const serverRooms: DiscoveredMeshRoom[] = Array.isArray(json.rooms)
          ? json.rooms.map((r) => ({ ...r, source: "network" }))
          : [];

        const now = Date.now();
        const merged = new Map<string, DiscoveredMeshRoom>();
        for (const room of serverRooms) {
          merged.set(room.roomId, room);
        }
        for (const [id, tab] of localTabsMapRef.current.entries()) {
          if (now - tab.updatedAtMs > 18_000) {
            localTabsMapRef.current.delete(id);
            continue;
          }
          const existing = merged.get(tab.roomId);
          if (!existing) {
            merged.set(tab.roomId, {
              roomId: tab.roomId,
              peerCount: 1,
              cameraCount: tab.hasVideo ? 1 : 0,
              hasVideo: tab.hasVideo,
              peersPreview: [
                { name: tab.deviceName, role: tab.role, hasVideo: tab.hasVideo },
              ],
              updatedAtMs: tab.updatedAtMs,
              source: "local-tab",
            });
          }
        }
        setDiscoveredRooms(Array.from(merged.values()));
      } catch {
        // ignore transient network errors during background scan
      } finally {
        if (!silent) setIsDiscoveringStreams(false);
      }
    },
    [pushActivity]
  );

  useEffect(() => {
    void discoverNetworkStreams(true);
    const onOnline = () => void discoverNetworkStreams(true);
    window.addEventListener("online", onOnline);
    const scanMs = enabled && remoteNodesRef.current.length === 0 ? 6000 : 12_000;
    const timer = window.setInterval(() => {
      if (!document.hidden) {
        void discoverNetworkStreams(true);
      }
    }, scanMs);
    return () => {
      window.removeEventListener("online", onOnline);
      window.clearInterval(timer);
    };
  }, [discoverNetworkStreams, enabled]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    let bc: BroadcastChannel | null = null;
    try {
      bc = new BroadcastChannel("oko_mesh_discovery_v1");
    } catch {
      return;
    }

    const announce = () => {
      try {
        bc?.postMessage({
          type: "mesh-presence",
          nodeId: nodeIdRef.current,
          roomId: roomCode || "OKO-1",
          deviceName: deviceNameRef.current,
          role: roleRef.current,
          hasVideo: Boolean(primaryStreamRef.current && sharePreviewRef.current),
          updatedAtMs: Date.now(),
        });
      } catch {
        // ignore
      }
    };

    bc.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as {
        type?: string;
        nodeId?: string;
        roomId?: string;
        deviceName?: string;
        role?: MeshNodeRole;
        hasVideo?: boolean;
        updatedAtMs?: number;
      } | null;
      if (!msg || msg.type !== "mesh-presence" || !msg.nodeId || msg.nodeId === nodeIdRef.current) {
        return;
      }
      localTabsMapRef.current.set(msg.nodeId, {
        nodeId: msg.nodeId,
        roomId: (msg.roomId || "OKO-1").toUpperCase(),
        deviceName: msg.deviceName || "Соседняя вкладка",
        role:
          msg.role === "sensor" || msg.role === "compute" || msg.role === "beacon"
            ? msg.role
            : "viewer",
        hasVideo: Boolean(msg.hasVideo),
        updatedAtMs: Date.now(),
      });
      void discoverNetworkStreams(true);
    };

    announce();
    const timer = window.setInterval(announce, 5000);
    return () => {
      window.clearInterval(timer);
      bc?.close();
    };
  }, [roomCode, discoverNetworkStreams]);

  // Read device battery telemetry when supported (Chromium/Android)
  useEffect(() => {
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{
        level: number;
        charging: boolean;
        addEventListener?: (t: string, cb: () => void) => void;
        removeEventListener?: (t: string, cb: () => void) => void;
      }>;
    };
    if (typeof nav.getBattery !== "function") return;
    let alive = true;
    let batObj: Awaited<ReturnType<NonNullable<typeof nav.getBattery>>> | null = null;
    const syncBat = () => {
      if (!batObj || !alive) return;
      batteryRef.current = {
        pct: Math.round(batObj.level * 100),
        charging: batObj.charging,
      };
    };
    nav
      .getBattery()
      .then((bat) => {
        if (!alive) return;
        batObj = bat;
        syncBat();
        bat.addEventListener?.("levelchange", syncBat);
        bat.addEventListener?.("chargingchange", syncBat);
      })
      .catch(() => {
        // ignore unsupported
      });
    return () => {
      alive = false;
      batObj?.removeEventListener?.("levelchange", syncBat);
      batObj?.removeEventListener?.("chargingchange", syncBat);
    };
  }, []);

  // Track subtle device heading yaw for dynamic radar orientation
  useEffect(() => {
    const onOrient = (ev: DeviceOrientationEvent) => {
      if (typeof ev.alpha !== "number" || !Number.isFinite(ev.alpha)) return;
      latestCompassAlphaRef.current = ev.alpha;
      if (compassAlphaBaseRef.current === null) {
        compassAlphaBaseRef.current = ev.alpha;
      }
      const delta = normalizeDeg(compassAlphaBaseRef.current - ev.alpha);
      setYawOffsetDeg((prev) => (Math.abs(prev - delta) >= 2 ? delta : prev));
    };
    window.addEventListener("deviceorientation", onOrient);
    return () => window.removeEventListener("deviceorientation", onOrient);
  }, []);

  const recenterCompass = useCallback(() => {
    if (latestCompassAlphaRef.current !== null) {
      compassAlphaBaseRef.current = latestCompassAlphaRef.current;
    }
    setYawOffsetDeg(0);
  }, []);

  // Collect current primary camera tracked snapshot with 2D coordinates for remote video overlays
  const buildLocalEntities = useCallback((): {
    entities: RemoteTrackedEntity[];
    facesCount: number;
  } => {
    const tracker = trackerRefStable.current;
    if (!tracker) return { entities: [], facesCount: 0 };
    const entities: RemoteTrackedEntity[] = [];
    const faceCount = tracker.getActiveFaceCount();
    const faces = tracker.getFacePool();
    for (let i = 0; i < faceCount && entities.length < 10; i++) {
      const f = faces[i];
      entities.push({
        kind: "person",
        label: f.matchedName || f.label || "Лицо",
        matchedName: f.matchedName || undefined,
        action: f.expression || undefined,
        cx: Number(f.cx.toFixed(3)),
        cy: Number(f.cy.toFixed(3)),
        w: Number(f.w.toFixed(3)),
        h: Number(f.h.toFixed(3)),
      });
    }
    for (let s = 0; s < 15 && entities.length < 12; s++) {
      const tr = tracker.getSlotSnapshot(s);
      if (!tr) continue;
      entities.push({
        kind: tr.kind,
        label: tr.label,
        distance: tr.distance || undefined,
        action: tr.action || undefined,
        cx: Number(tr.cx.toFixed(3)),
        cy: Number(tr.cy.toFixed(3)),
        w: Number(tr.w.toFixed(3)),
        h: Number(tr.h.toFixed(3)),
      });
    }
    return { entities, facesCount: faceCount };
  }, [trackerRefStable]);

  // Optional real secondary physical camera on THIS device (USB webcam, dual-cam)
  useEffect(() => {
    if (!secondaryDeviceId) {
      setSecondaryStream(null);
      setSecondaryNode(null);
      setSecondaryError(null);
      return;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;
    let fastFrameTimerId: number | null = null;
    let videoEl: HTMLVideoElement | null = null;
    let canvasEl: HTMLCanvasElement | null = null;
    let fastCanvasEl: HTMLCanvasElement | null = null;
    let prevSig = "";
    let rateLimitedUntil = 0;

    const startSecondary = async () => {
      try {
        setSecondaryError(null);
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              deviceId: { exact: secondaryDeviceId },
              width: { ideal: 640 },
              height: { ideal: 360 },
              frameRate: { min: 30, ideal: 60 },
            },
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              deviceId: { exact: secondaryDeviceId },
              width: { ideal: 480 },
              height: { ideal: 270 },
              frameRate: { ideal: 30 },
            },
            audio: false,
          });
        }
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        setSecondaryStream(stream);

        videoEl = document.createElement("video");
        videoEl.muted = true;
        videoEl.playsInline = true;
        videoEl.autoplay = true;
        videoEl.srcObject = stream;
        await videoEl.play().catch(() => {});

        canvasEl = document.createElement("canvas");
        canvasEl.width = 288;
        canvasEl.height = 162;

        fastCanvasEl = document.createElement("canvas");
        fastCanvasEl.width = 224;
        fastCanvasEl.height = 126;

        const camLabel =
          availableCameras.find((c) => c.deviceId === secondaryDeviceId)?.label ||
          "Доп. камера";

        // Periodic light thumbnail refresh for AI Gemini Live multi-cam snapshot
        fastFrameTimerId = window.setInterval(() => {
          if (cancelled || document.hidden || !videoEl || !fastCanvasEl || videoEl.readyState < 2) {
            return;
          }
          const fctx = fastCanvasEl.getContext("2d", { alpha: false });
          if (!fctx) return;
          fctx.drawImage(videoEl, 0, 0, fastCanvasEl.width, fastCanvasEl.height);
          const fastUrl = fastCanvasEl.toDataURL("image/jpeg", 0.38);
          if (fastUrl.length > 52_000) return;

          setSecondaryNode((prev) => ({
            nodeId: `${nodeIdRef.current}_cam2`,
            roomId: roomCode || "OKO-1",
            name: camLabel.slice(0, 28),
            role: "sensor",
            bearingDeg: normalizeDeg(bearingDegRef.current + 180),
            scene: prev?.scene || "активна",
            entities: prev?.entities || [],
            facesCount: prev?.facesCount || 0,
            batteryPct: batteryRef.current.pct,
            charging: batteryRef.current.charging,
            online: true,
            hasSecondaryCam: true,
            previewJpg: fastUrl,
            updatedAtMs: Date.now(),
          }));
        }, 500);

        const pollSecondary = async () => {
          if (cancelled || !videoEl || !canvasEl || videoEl.readyState < 2) {
            if (!cancelled) timerId = window.setTimeout(() => void pollSecondary(), 1500);
            return;
          }
          const ctx = canvasEl.getContext("2d", { alpha: false });
          if (!ctx) return;
          ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
          const dataUrl = canvasEl.toDataURL("image/jpeg", 0.45);
          const comma = dataUrl.indexOf(",");
          const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : "";
          const sig = `${base64.slice(0, 64)}:${base64.length}`;

          const nowMs = Date.now();
          let nextScene = "";
          let nextEntities: RemoteTrackedEntity[] = [];
          let nextFaces = 0;

          if (base64 && sig !== prevSig && nowMs > rateLimitedUntil) {
            prevSig = sig;
            try {
              const res = await fetch("/api/vision/detect", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Oko-Session": getTabSessionId(),
                },
                body: JSON.stringify({
                  image: base64,
                  people: rosterRef.current.slice(0, 15),
                }),
              });
              if (res.status === 429) {
                rateLimitedUntil = Date.now() + 180_000;
              } else if (res.ok) {
                const json = (await res.json()) as {
                  scene?: string;
                  objects?: Array<{
                    kind?: string;
                    label?: string;
                    distance?: string;
                    action?: string;
                    xmin?: number;
                    xmax?: number;
                    ymin?: number;
                    ymax?: number;
                  }>;
                  faces?: Array<{
                    matchedName?: string;
                    label?: string;
                    xmin?: number;
                    xmax?: number;
                    ymin?: number;
                    ymax?: number;
                  }>;
                };
                nextScene = typeof json.scene === "string" ? json.scene.trim() : "";
                const faces = Array.isArray(json.faces) ? json.faces : [];
                nextFaces = faces.length;
                for (const f of faces) {
                  const hasBox =
                    typeof f.xmin === "number" &&
                    typeof f.xmax === "number" &&
                    typeof f.ymin === "number" &&
                    typeof f.ymax === "number";
                  nextEntities.push({
                    kind: "person",
                    label: f.matchedName || f.label || "Лицо",
                    matchedName: f.matchedName || undefined,
                    cx: hasBox ? Number((((f.xmin ?? 0) + (f.xmax ?? 0)) * 0.5).toFixed(3)) : undefined,
                    cy: hasBox ? Number((((f.ymin ?? 0) + (f.ymax ?? 0)) * 0.5).toFixed(3)) : undefined,
                    w: hasBox ? Number(Math.max(0.05, (f.xmax ?? 0) - (f.xmin ?? 0)).toFixed(3)) : undefined,
                    h: hasBox ? Number(Math.max(0.05, (f.ymax ?? 0) - (f.ymin ?? 0)).toFixed(3)) : undefined,
                  });
                }
                for (const o of (Array.isArray(json.objects) ? json.objects : []).slice(0, 8)) {
                  if (!o.label) continue;
                  const hasBox =
                    typeof o.xmin === "number" &&
                    typeof o.xmax === "number" &&
                    typeof o.ymin === "number" &&
                    typeof o.ymax === "number";
                  nextEntities.push({
                    kind:
                      o.kind === "person" || o.kind === "action" ? o.kind : "object",
                    label: o.label,
                    distance: o.distance,
                    action: o.action,
                    cx: hasBox ? Number((((o.xmin ?? 0) + (o.xmax ?? 0)) * 0.5).toFixed(3)) : undefined,
                    cy: hasBox ? Number((((o.ymin ?? 0) + (o.ymax ?? 0)) * 0.5).toFixed(3)) : undefined,
                    w: hasBox ? Number(Math.max(0.05, (o.xmax ?? 0) - (o.xmin ?? 0)).toFixed(3)) : undefined,
                    h: hasBox ? Number(Math.max(0.05, (o.ymax ?? 0) - (o.ymin ?? 0)).toFixed(3)) : undefined,
                  });
                }
              }
            } catch {
              // ignore transient secondary vision error
            }
          }

          if (!cancelled) {
            setSecondaryNode((prev) => ({
              nodeId: `${nodeIdRef.current}_cam2`,
              roomId: roomCode || "OKO-1",
              name: camLabel.slice(0, 28),
              role: "sensor",
              bearingDeg: normalizeDeg(bearingDegRef.current + 180),
              scene: nextScene || prev?.scene || "активна",
              entities: nextEntities.length > 0 ? nextEntities : prev?.entities || [],
              facesCount: nextFaces || prev?.facesCount || 0,
              batteryPct: batteryRef.current.pct,
              charging: batteryRef.current.charging,
              online: true,
              hasSecondaryCam: true,
              previewJpg: prev?.previewJpg || (dataUrl.length <= 52_000 ? dataUrl : undefined),
              updatedAtMs: Date.now(),
            }));
            timerId = window.setTimeout(() => void pollSecondary(), 6000);
          }
        };

        timerId = window.setTimeout(() => void pollSecondary(), 800);
      } catch {
        if (!cancelled) {
          setSecondaryStream(null);
          setSecondaryNode(null);
          setSecondaryError(
            "Устройство не позволяет открыть 2 камеры сразу — подключите второй телефон по коду комнаты"
          );
        }
      }
    };

    void startSecondary();

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (fastFrameTimerId !== null) window.clearInterval(fastFrameTimerId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (videoEl) videoEl.srcObject = null;
      setSecondaryStream(null);
      setSecondaryNode(null);
    };
  }, [secondaryDeviceId, roomCode, availableCameras]);

  const RTC_ICE_SERVERS: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun3.l.google.com:19302" },
    { urls: "stun:stun4.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ];

  const getRtcMeta = useCallback((peerId: string) => {
    let meta = rtcMetaRef.current.get(peerId);
    if (!meta) {
      meta = {
        makingOffer: false,
        ignoreOffer: false,
        reconnectAttempts: 0,
        reconnectTimer: null,
        disconnectTimer: null,
        lastRestartAt: 0,
        lastActivityAt: Date.now(),
      };
      rtcMetaRef.current.set(peerId, meta);
    }
    return meta;
  }, []);

  const clearRtcMetaTimers = useCallback((peerId: string) => {
    const meta = rtcMetaRef.current.get(peerId);
    if (!meta) return;
    if (meta.reconnectTimer !== null) {
      window.clearTimeout(meta.reconnectTimer);
      meta.reconnectTimer = null;
    }
    if (meta.disconnectTimer !== null) {
      window.clearTimeout(meta.disconnectTimer);
      meta.disconnectTimer = null;
    }
  }, []);

  // Helper to close & clean up a single WebRTC peer connection & data channel
  const closeRtcPeer = useCallback(
    (peerId: string, keepBackoff = false) => {
      clearRtcMetaTimers(peerId);
      if (!keepBackoff) {
        rtcMetaRef.current.delete(peerId);
      } else {
        const meta = rtcMetaRef.current.get(peerId);
        if (meta) {
          meta.makingOffer = false;
          meta.ignoreOffer = false;
        }
      }
      const dc = rtcDataChannelsRef.current.get(peerId);
      if (dc) {
        dc.onopen = null;
        dc.onclose = null;
        dc.onerror = null;
        dc.onmessage = null;
        try {
          dc.close();
        } catch {
          // ignore close errors
        }
        rtcDataChannelsRef.current.delete(peerId);
      }
      const pc = rtcPeersRef.current.get(peerId);
      if (pc) {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.ondatachannel = null;
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;
        try {
          pc.close();
        } catch {
          // ignore close errors
        }
        rtcPeersRef.current.delete(peerId);
      }
      rtcPendingIceRef.current.delete(peerId);
      setP2pStats((prev) => {
        if (!prev.has(peerId)) return prev;
        const next = new Map(prev);
        next.delete(peerId);
        return next;
      });
      setRemoteNodes((prev) =>
        prev.map((n) =>
          n.nodeId === peerId
            ? { ...n, p2pStatus: keepBackoff ? "connecting" : "closed", p2pLatencyMs: null }
            : n
        )
      );
      setRemoteStreams((prev) => {
        if (!prev.has(peerId)) return prev;
        const next = new Map(prev);
        next.delete(peerId);
        return next;
      });
    },
    [clearRtcMetaTimers]
  );

  const closeAllRtcPeers = useCallback(() => {
    for (const peerId of Array.from(rtcMetaRef.current.keys())) {
      clearRtcMetaTimers(peerId);
    }
    rtcMetaRef.current.clear();
    for (const [, dc] of rtcDataChannelsRef.current.entries()) {
      dc.onopen = null;
      dc.onclose = null;
      dc.onerror = null;
      dc.onmessage = null;
      try {
        dc.close();
      } catch {
        // ignore
      }
    }
    rtcDataChannelsRef.current.clear();
    for (const [, pc] of rtcPeersRef.current.entries()) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.ondatachannel = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
    rtcPeersRef.current.clear();
    rtcPendingIceRef.current.clear();
    setP2pStats(new Map());
    setRemoteStreams(new Map());
  }, [clearRtcMetaTimers]);

  const applyVideoSenderLimits = useCallback((sender: RTCRtpSender) => {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const throttled = ecoActiveRef.current || networkConstrainedRef.current;
      const watcherCount = Math.max(1, outboundWatchersRef.current.size);
      const targetBitrate = throttled
        ? 420_000
        : watcherCount <= 1
          ? 1_800_000
          : Math.max(550_000, Math.round(2_000_000 / watcherCount));
      const targetFps = throttled ? 20 : watcherCount <= 1 ? 60 : 30;
      params.degradationPreference = "maintain-framerate";
      params.encodings[0].maxBitrate = targetBitrate;
      params.encodings[0].maxFramerate = targetFps;
      params.encodings[0].scaleResolutionDownBy = throttled ? 2 : 1;
      void sender.setParameters(params).catch(() => {
        try {
          const fallbackParams = sender.getParameters();
          if (!fallbackParams.encodings || fallbackParams.encodings.length === 0) {
            fallbackParams.encodings = [{}];
          }
          fallbackParams.encodings[0].maxBitrate = Math.min(targetBitrate, 1_400_000);
          fallbackParams.encodings[0].maxFramerate = Math.min(targetFps, 30);
          void sender.setParameters(fallbackParams).catch(() => {});
        } catch {
          // ignore
        }
      });
    } catch {
      // ignore unsupported setParameters
    }
  }, []);

  const flushPendingMessages = useCallback((specificPeerId?: string) => {
    const now = Date.now();
    const ws = wsRef.current;
    for (const [msgId, item] of Array.from(pendingMessagesRef.current.entries())) {
      if (now - item.createdAt > 25_000 || item.attempts >= 5) {
        pendingMessagesRef.current.delete(msgId);
        continue;
      }
      if (specificPeerId && item.targetNodeId !== "all" && item.targetNodeId !== specificPeerId) {
        continue;
      }
      const p2pPayload = JSON.stringify({
        type: "p2p:message",
        id: item.id,
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        message: item.message,
        speakAloud: item.speakAloud,
        ts: item.createdAt,
      });

      let deliveredAny = false;
      if (item.targetNodeId === "all") {
        for (const [, dc] of rtcDataChannelsRef.current.entries()) {
          if (dc.readyState === "open") {
            try {
              dc.send(p2pPayload);
              deliveredAny = true;
            } catch {
              // ignore
            }
          }
        }
      } else {
        const dc = rtcDataChannelsRef.current.get(item.targetNodeId);
        if (dc && dc.readyState === "open") {
          try {
            dc.send(p2pPayload);
            deliveredAny = true;
          } catch {
            // ignore
          }
        }
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:message",
              id: item.id,
              targetNodeId: item.targetNodeId,
              message: item.message,
              speakAloud: item.speakAloud,
            })
          );
          deliveredAny = true;
        } catch {
          // ignore
        }
      }

      if (deliveredAny) {
        item.attempts += 1;
        item.lastAttemptAt = now;
        if (item.targetNodeId === "all" && ws?.readyState === WebSocket.OPEN) {
          // Broadcast over open WS already dispatched; remove unless P2P retry needed
          if (rtcDataChannelsRef.current.size === 0) {
            pendingMessagesRef.current.delete(msgId);
          }
        }
      }
    }
  }, []);

  const scheduleRtcReconnectRef = useRef<(peerId: string, immediate?: boolean) => void>(
    () => {}
  );

  const setupDataChannel = useCallback(
    (peerId: string, dc: RTCDataChannel) => {
      const existing = rtcDataChannelsRef.current.get(peerId);
      if (existing && existing !== dc) {
        existing.onopen = null;
        existing.onclose = null;
        existing.onerror = null;
        existing.onmessage = null;
        try {
          existing.close();
        } catch {
          // ignore
        }
      }
      rtcDataChannelsRef.current.set(peerId, dc);

      const updateStatus = (
        status: "connecting" | "open" | "closed",
        latencyMs: number | null = null
      ) => {
        setP2pStats((prev) => {
          const next = new Map(prev);
          const curr = next.get(peerId) || {
            status,
            latencyMs: null,
            labelsCount: 0,
            lastActivityMs: Date.now(),
          };
          next.set(peerId, {
            ...curr,
            status,
            latencyMs: latencyMs !== null ? latencyMs : curr.latencyMs,
            lastActivityMs: Date.now(),
          });
          return next;
        });
        setRemoteNodes((prev) =>
          prev.map((n) =>
            n.nodeId === peerId
              ? {
                  ...n,
                  p2pStatus: status,
                  p2pLatencyMs: latencyMs !== null ? latencyMs : n.p2pLatencyMs,
                }
              : n
          )
        );
      };

      updateStatus(dc.readyState === "open" ? "open" : "connecting");

      const handleOpen = () => {
        const meta = getRtcMeta(peerId);
        meta.reconnectAttempts = 0;
        meta.lastActivityAt = Date.now();
        clearRtcMetaTimers(peerId);
        updateStatus("open");
        try {
          dc.send(JSON.stringify({ type: "p2p:ping", t: performance.now() }));
        } catch {
          // ignore send failure
        }
        const local = buildLocalEntities();
        try {
          dc.send(
            JSON.stringify({
              type: "p2p:labels",
              fromNodeId: nodeIdRef.current,
              fromName: deviceNameRef.current,
              bearingDeg: bearingDegRef.current,
              scene: sceneRef.current,
              entities: local.entities,
              facesCount: local.facesCount,
              batteryPct: batteryRef.current.pct,
              charging: batteryRef.current.charging,
              ts: Date.now(),
            })
          );
        } catch {
          // ignore initial sync failure
        }
        flushPendingMessages(peerId);
      };

      if (dc.readyState === "open") {
        handleOpen();
      }
      dc.onopen = handleOpen;

      dc.onclose = () => {
        updateStatus("closed");
        if (rtcDataChannelsRef.current.get(peerId) === dc) {
          rtcDataChannelsRef.current.delete(peerId);
        }
        if (
          remoteNodesRef.current.some((n) => n.nodeId === peerId) &&
          wsRef.current?.readyState === WebSocket.OPEN
        ) {
          scheduleRtcReconnectRef.current(peerId, false);
        }
      };

      dc.onerror = () => {
        updateStatus("closed");
        if (rtcDataChannelsRef.current.get(peerId) === dc) {
          rtcDataChannelsRef.current.delete(peerId);
        }
      };

      dc.onmessage = (ev) => {
        try {
          if (typeof ev.data !== "string") return;
          const data = JSON.parse(ev.data);
          if (!data || typeof data !== "object") return;

          const meta = getRtcMeta(peerId);
          meta.lastActivityAt = Date.now();

          if (data.type === "p2p:message-ack" && typeof data.id === "string") {
            pendingMessagesRef.current.delete(data.id);
            return;
          }

          if (data.type === "p2p:ping" && typeof data.t === "number") {
            try {
              dc.send(JSON.stringify({ type: "p2p:pong", t: data.t }));
            } catch {
              // ignore
            }
            return;
          }

          if (data.type === "p2p:pong" && typeof data.t === "number") {
            const rtt = Math.max(1, Math.round(performance.now() - data.t));
            updateStatus("open", rtt);
            return;
          }

          if (data.type === "p2p:labels") {
            const ts = typeof data.ts === "number" ? data.ts : Date.now();
            const ents: RemoteTrackedEntity[] = Array.isArray(data.entities)
              ? data.entities
              : [];
            setRemoteNodes((prev) => {
              let found = false;
              const next = prev.map((n) => {
                if (n.nodeId !== peerId) return n;
                found = true;
                return {
                  ...n,
                  scene: typeof data.scene === "string" ? data.scene : n.scene,
                  entities: ents,
                  facesCount:
                    typeof data.facesCount === "number"
                      ? data.facesCount
                      : n.facesCount,
                  bearingDeg:
                    typeof data.bearingDeg === "number"
                      ? data.bearingDeg
                      : n.bearingDeg,
                  batteryPct:
                    typeof data.batteryPct === "number"
                      ? data.batteryPct
                      : n.batteryPct,
                  charging:
                    typeof data.charging === "boolean"
                      ? data.charging
                      : n.charging,
                  p2pStatus: "open" as const,
                  updatedAtMs: ts,
                };
              });
              return found ? next : prev;
            });

            setP2pStats((prev) => {
              const next = new Map(prev);
              const curr = next.get(peerId);
              if (curr) {
                next.set(peerId, {
                  ...curr,
                  labelsCount: curr.labelsCount + ents.length,
                  lastActivityMs: Date.now(),
                });
              }
              return next;
            });
            return;
          }

          if (data.type === "p2p:message" && typeof data.message === "string") {
            const msgId =
              typeof data.id === "string"
                ? data.id
                : `p2p_${Math.random().toString(36).slice(2, 9)}`;
            if (seenMessageIdsRef.current.has(msgId)) return;
            seenMessageIdsRef.current.add(msgId);
            if (seenMessageIdsRef.current.size > 200) {
              const arr = Array.from(seenMessageIdsRef.current);
              seenMessageIdsRef.current = new Set(arr.slice(-100));
            }
            onIncomingMessageRef.current?.({
              id: msgId,
              fromNodeId: peerId,
              fromName:
                typeof data.fromName === "string" && data.fromName.trim()
                  ? data.fromName.trim()
                  : "Устройство (P2P)",
              message: data.message,
              speakAloud: data.speakAloud !== false,
              ts: typeof data.ts === "number" ? data.ts : Date.now(),
            });
            try {
              dc.send(JSON.stringify({ type: "p2p:message-ack", id: msgId }));
            } catch {
              // ignore
            }
            return;
          }

          if (data.type === "p2p:optics" && data.patch) {
            onRemoteOpticsRef.current?.(
              data.patch,
              typeof data.fromName === "string" ? data.fromName : "Устройство (P2P)"
            );
            return;
          }

          if (data.type === "p2p:knowledge" && data.knowledge && typeof data.knowledge === "object") {
            onRemoteKnowledgeRef.current?.(data.knowledge as RemoteKnowledgePayload);
            return;
          }

          if (data.type === "p2p:drop") {
            const dropId = typeof data.id === "string" ? data.id : `drop_${Date.now()}`;
            if (markEventSeen(dropId)) return;
            const drop: SwarmDrop = {
              id: dropId,
              seq: typeof data.seq === "number" ? data.seq : undefined,
              fromNodeId: peerId,
              fromName:
                typeof data.fromName === "string" ? data.fromName : "Узел роя (P2P)",
              targetNodeId:
                typeof data.targetNodeId === "string" ? data.targetNodeId : "all",
              kind:
                data.kind === "ocr" || data.kind === "frame" || data.kind === "link"
                  ? data.kind
                  : "text",
              text: typeof data.text === "string" ? data.text : undefined,
              url: typeof data.url === "string" ? data.url : undefined,
              imageJpg: typeof data.imageJpg === "string" ? data.imageJpg : undefined,
              ts: typeof data.ts === "number" ? data.ts : Date.now(),
            };
            setDrops((prev) => [drop, ...prev.filter((d) => d.id !== drop.id)].slice(0, 40));
            pushActivity("drop", `Дроп от ${drop.fromName}`, drop.text || drop.url || "Снимок");
            onNoticeRef.current?.(
              `📥 ${drop.fromName}: ${drop.text ? drop.text.slice(0, 42) : drop.kind === "frame" ? "снимок кадра" : drop.url || "элемент"}`,
              "system"
            );
            return;
          }

          if (data.type === "p2p:memory-sync" && data.bundle && typeof data.bundle === "object") {
            const bundle = data.bundle as MemorySyncBundle;
            if (bundle.msgId && markEventSeen(bundle.msgId)) return;
            if (swarmSyncMemoryRef.current) {
              const senderName = typeof data.fromName === "string" ? data.fromName : "Рой (P2P)";
              onRemoteMemorySyncRef.current?.(bundle, senderName);
              pushActivity("memory", `Память от ${senderName}`);
            }
            return;
          }

          if (data.type === "p2p:locate") {
            const locId = typeof data.id === "string" ? data.id : `loc_${Date.now()}`;
            if (markEventSeen(locId)) return;
            const fromName = typeof data.fromName === "string" ? data.fromName : "Рой";
            onLocatePingRef.current?.(fromName);
            pushActivity("locate", `Сигнал поиска от ${fromName}`);
            return;
          }

          if (data.type === "p2p:task" && typeof data.id === "string") {
            const taskId = data.id;
            if (markEventSeen(`task_${taskId}`)) return;
            void handleIncomingTaskRef.current?.({
              id: taskId,
              fromNodeId: peerId,
              fromName: typeof data.fromName === "string" ? data.fromName : "Узел роя",
              targetNodeId:
                typeof data.targetNodeId === "string" ? data.targetNodeId : "all",
              kind:
                data.kind === "watch" ||
                data.kind === "hd-snap" ||
                data.kind === "ai-detect" ||
                data.kind === "locate" ||
                data.kind === "cross-search"
                  ? data.kind
                  : "ai-detect",
              query: typeof data.query === "string" ? data.query : undefined,
              imageJpg: typeof data.imageJpg === "string" ? data.imageJpg : undefined,
              status: "queued",
              createdAtMs: typeof data.ts === "number" ? data.ts : Date.now(),
              updatedAtMs: Date.now(),
            });
            return;
          }

          if (data.type === "p2p:task-result" && typeof data.taskId === "string") {
            const resKey = `tres_${data.taskId}_${data.status || "done"}`;
            if (markEventSeen(resKey)) return;
            handleTaskResultRef.current?.({
              taskId: data.taskId,
              fromName: typeof data.fromName === "string" ? data.fromName : "Узел роя",
              status: data.status === "error" ? "error" : "done",
              resultText: typeof data.resultText === "string" ? data.resultText : undefined,
              resultImageJpg:
                typeof data.resultImageJpg === "string" ? data.resultImageJpg : undefined,
            });
            return;
          }

          if (data.type === "p2p:cross-search" && typeof data.searchId === "string") {
            if (markEventSeen(`cs_${data.searchId}`)) return;
            respondCrossSearchRef.current?.(
              data.searchId,
              peerId,
              typeof data.query === "string" ? data.query : ""
            );
            return;
          }

          if (data.type === "p2p:cross-search-result" && typeof data.searchId === "string") {
            if (data.searchId === activeSearchIdRef.current) {
              const hit: SwarmCrossSearchHit = {
                nodeId: peerId,
                nodeName:
                  typeof data.nodeName === "string" ? data.nodeName : "Камера (P2P)",
                matchText: typeof data.matchText === "string" ? data.matchText : "",
                imageJpg: typeof data.imageJpg === "string" ? data.imageJpg : undefined,
                entities: Array.isArray(data.entities) ? data.entities : [],
                ts: Date.now(),
              };
              if (hit.matchText || hit.imageJpg) {
                setCrossSearchHits((prev) => [
                  hit,
                  ...prev.filter((x) => x.nodeId !== hit.nodeId),
                ]);
              }
            }
            return;
          }

          if (data.type === "p2p:spatial-ping") {
            const pingId =
              typeof data.id === "string"
                ? data.id
                : `ping_${Math.random().toString(36).slice(2, 9)}`;
            if (markEventSeen(pingId)) return;
            const newPing: SpatialPingEvent = {
              id: pingId,
              peerId,
              peerName:
                typeof data.fromName === "string" ? data.fromName : "Соавтор",
              x:
                typeof data.x === "number" ? Math.max(0, Math.min(1, data.x)) : 0.5,
              y:
                typeof data.y === "number" ? Math.max(0, Math.min(1, data.y)) : 0.5,
              label: typeof data.label === "string" ? data.label : undefined,
              createdAt: Date.now(),
            };
            setSpatialPings((prev) => [...prev.slice(-12), newPing]);
            pushActivity("ping", `Пинг от ${newPing.peerName}`, newPing.label);
            onNoticeRef.current?.(
              `📍 ${newPing.peerName}: точка [${Math.round(
                newPing.x * 100
              )}%, ${Math.round(newPing.y * 100)}%]`,
              "system"
            );
            return;
          }
        } catch {
          // ignore malformed frame
        }
      };
    },
    [
      buildLocalEntities,
      clearRtcMetaTimers,
      flushPendingMessages,
      getRtcMeta,
      markEventSeen,
      pushActivity,
    ]
  );

  const handleTaskResultRef = useRef<
    ((res: {
      taskId: string;
      fromName: string;
      status: "done" | "error";
      resultText?: string;
      resultImageJpg?: string;
    }) => void) | null
  >(null);

  handleTaskResultRef.current = ({ taskId, fromName, status, resultText, resultImageJpg }) => {
    const waiter = offloadedVisionWaitersRef.current.get(taskId);
    if (waiter) {
      offloadedVisionWaitersRef.current.delete(taskId);
      waiter(resultText, status);
      return;
    }
    setTasks((prev) =>
      prev.map((t) =>
        t.id === taskId
          ? {
              ...t,
              status,
              resultText: resultText ?? t.resultText,
              resultImageJpg: resultImageJpg ?? t.resultImageJpg,
              updatedAtMs: Date.now(),
            }
          : t
      )
    );
    pushActivity(
      "task",
      status === "done" ? `Задача выполнена (${fromName})` : `Ошибка задачи (${fromName})`,
      resultText
    );
    if (resultText) {
      onNoticeRef.current?.(`✅ ${fromName}: ${resultText.slice(0, 60)}`, "system");
    }
  };

  const respondCrossSearchRef = useRef<
    ((searchId: string, requesterNodeId: string, query: string) => void) | null
  >(null);

  respondCrossSearchRef.current = (searchId, requesterNodeId, query) => {
    const q = query.trim().toLowerCase();
    if (!q) return;
    const { entities } = buildLocalEntities();
    const matchedEntities = entities.filter((e) => {
      const hay = `${e.label} ${e.matchedName || ""} ${e.action || ""}`.toLowerCase();
      return q.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
    });
    const sceneMatch = sceneRef.current.toLowerCase().includes(q);
    if (matchedEntities.length === 0 && !sceneMatch) return;

    const matchText =
      matchedEntities.length > 0
        ? matchedEntities
            .slice(0, 4)
            .map((e) => `${e.matchedName || e.label}${e.distance ? ` (${e.distance})` : ""}`)
            .join(", ")
        : sceneRef.current.slice(0, 140);
    const snap = capturePrimaryRef.current({ maxDim: 288, quality: 0.45 });
    const imageJpg =
      snap && snap.data.length <= 48_000 ? `data:image/jpeg;base64,${snap.data}` : undefined;

    const p2pPayload = JSON.stringify({
      type: "p2p:cross-search-result",
      searchId,
      nodeId: nodeIdRef.current,
      nodeName: deviceNameRef.current,
      matchText,
      imageJpg,
      entities: matchedEntities.slice(0, 4),
      ts: Date.now(),
    });
    sendDataChannelSafe(requesterNodeId, p2pPayload);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: "mesh:cross-search-result",
            searchId,
            targetNodeId: requesterNodeId,
            matchText,
            imageJpg,
            entities: matchedEntities.slice(0, 4),
          })
        );
      } catch {
        // ignore
      }
    }
  };

  const handleIncomingTaskRef = useRef<((task: SwarmTask) => Promise<void>) | null>(null);
  handleIncomingTaskRef.current = async (task) => {
    const isOffloadFrame = task.kind === "ai-detect" && task.query === "__VISION_OFFLOAD__";
    if (!isOffloadFrame) {
      setTasks((prev) => [task, ...prev.filter((x) => x.id !== task.id)].slice(0, 30));
      pushActivity("task", `Задача: ${task.kind} от ${task.fromName}`, task.query);
    }

    activeTasksCountRef.current += 1;

    const sendResult = (
      status: "done" | "error",
      resultText?: string,
      resultImageJpg?: string
    ) => {
      activeTasksCountRef.current = Math.max(0, activeTasksCountRef.current - 1);
      const p2pRes = JSON.stringify({
        type: "p2p:task-result",
        taskId: task.id,
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        status,
        resultText,
        resultImageJpg,
        ts: Date.now(),
      });
      sendDataChannelSafe(task.fromNodeId, p2pRes);
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:task-result",
              taskId: task.id,
              targetNodeId: task.fromNodeId,
              status,
              resultText,
              resultImageJpg,
            })
          );
        } catch {
          // ignore
        }
      }
      if (!isOffloadFrame) {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === task.id
              ? { ...t, status, resultText, resultImageJpg, updatedAtMs: Date.now() }
              : t
          )
        );
      }
    };

    if (task.kind === "locate") {
      onLocatePingRef.current?.(task.fromName);
      sendResult("done", "Сигнал воспроизведён");
      return;
    }

    if (task.kind === "hd-snap" || task.kind === "watch") {
      const snap = capturePrimaryRef.current({ maxDim: 480, quality: 0.62 });
      const { entities } = buildLocalEntities();
      const summary =
        entities.length > 0
          ? entities
              .slice(0, 5)
              .map((e) => e.matchedName || e.label)
              .join(", ")
          : sceneRef.current || "Кадр снят";
      const jpg =
        snap && snap.data.length <= 62_000 ? `data:image/jpeg;base64,${snap.data}` : undefined;
      sendResult("done", summary, jpg);
      return;
    }

    if (task.kind === "ai-detect") {
      if (!swarmAutoOffloadRef.current || !navigator.onLine) {
        sendResult("error", "Узел не принимает ИИ-разгрузку");
        return;
      }
      try {
        let base64 = "";
        if (task.imageJpg && task.imageJpg.includes(",")) {
          base64 = task.imageJpg.split(",")[1] || "";
        } else {
          const snap = capturePrimaryRef.current({ maxDim: 384, quality: 0.56 });
          base64 = snap?.data || "";
        }
        if (!base64) {
          sendResult("error", "Нет кадра для анализа");
          return;
        }
        const res = await fetch("/api/vision/detect", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Oko-Session": getTabSessionId(),
          },
          body: JSON.stringify({
            image: base64,
            people: rosterRef.current.slice(0, 15),
          }),
        });
        if (!res.ok) {
          sendResult("error", `ИИ ответ HTTP ${res.status}`);
          return;
        }
        const json = (await res.json()) as {
          scene?: string;
          objects?: Array<{ label?: string; kind?: string; xmin?: number; ymin?: number; xmax?: number; ymax?: number; detail?: string; distance?: string }>;
          faces?: Array<{ matchedName?: string; label?: string; xmin?: number; ymin?: number; xmax?: number; ymax?: number; expression?: string; matchConfidence?: number }>;
        };
        if (isOffloadFrame) {
          const compact = {
            scene: typeof json.scene === "string" ? json.scene.slice(0, 180) : "",
            objects: Array.isArray(json.objects) ? json.objects.slice(0, 10) : [],
            faces: Array.isArray(json.faces) ? json.faces.slice(0, 4) : [],
          };
          sendResult("done", JSON.stringify(compact).slice(0, 3900));
          return;
        }
        const labels = [
          ...(Array.isArray(json.faces)
            ? json.faces.map((f) => f.matchedName || f.label || "Лицо")
            : []),
          ...(Array.isArray(json.objects)
            ? json.objects.slice(0, 6).map((o) => o.label || "")
            : []),
        ].filter(Boolean);
        const summary = [json.scene, labels.join(", ")].filter(Boolean).join(" · ") || "Проанализировано";
        sendResult("done", summary);
      } catch {
        sendResult("error", "Сбой анализа кадра");
      }
      return;
    }

    activeTasksCountRef.current = Math.max(0, activeTasksCountRef.current - 1);
  };

  const setupDataChannelRef = useRef(setupDataChannel);
  setupDataChannelRef.current = setupDataChannel;

  const initiateRtcOfferRef = useRef<
    (
      peerId: string,
      opts?: boolean | { forceRecreate?: boolean; iceRestart?: boolean }
    ) => Promise<void>
  >(async () => {});

  const scheduleRtcReconnect = useCallback(
    (peerId: string, immediate = false) => {
      if (typeof RTCPeerConnection === "undefined") return;
      if (!peerId || peerId.endsWith("_cam2")) return;
      if (!remoteNodesRef.current.some((n) => n.nodeId === peerId)) return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;

      const meta = getRtcMeta(peerId);
      if (meta.reconnectTimer !== null) return;

      const delay = immediate
        ? 300
        : Math.min(12_000, Math.round(1100 * Math.pow(1.6, meta.reconnectAttempts)));
      meta.reconnectAttempts = Math.min(meta.reconnectAttempts + 1, 8);

      meta.reconnectTimer = window.setTimeout(() => {
        meta.reconnectTimer = null;
        if (!remoteNodesRef.current.some((n) => n.nodeId === peerId)) return;
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;

        const existingPc = rtcPeersRef.current.get(peerId);
        const existingDc = rtcDataChannelsRef.current.get(peerId);
        if (
          existingPc &&
          existingPc.connectionState === "connected" &&
          existingDc?.readyState === "open"
        ) {
          return;
        }

        if (nodeIdRef.current < peerId) {
          void initiateRtcOfferRef.current(peerId, { forceRecreate: true });
        } else {
          // Ask the polite peer to recreate, and fall back to initiating ourselves if peer doesn't respond
          try {
            ws.send(
              JSON.stringify({
                type: "mesh:rtc-request",
                targetNodeId: peerId,
              })
            );
          } catch {
            // ignore
          }
        }
      }, delay);
    },
    [getRtcMeta]
  );
  scheduleRtcReconnectRef.current = scheduleRtcReconnect;

  const createRtcPeer = useCallback(
    (peerId: string): RTCPeerConnection => {
      const existing = rtcPeersRef.current.get(peerId);
      if (
        existing &&
        existing.connectionState !== "closed" &&
        existing.connectionState !== "failed"
      ) {
        return existing;
      }
      if (existing) closeRtcPeer(peerId, true);

      const pc = new RTCPeerConnection({
        iceServers: RTC_ICE_SERVERS,
        iceCandidatePoolSize: 4,
        bundlePolicy: "max-bundle",
        rtcpMuxPolicy: "require",
      });
      rtcPeersRef.current.set(peerId, pc);
      const meta = getRtcMeta(peerId);
      meta.lastActivityAt = Date.now();

      pc.onicecandidate = (ev) => {
        if (ev.candidate && wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: "mesh:rtc-ice",
              targetNodeId: peerId,
              payload: ev.candidate.toJSON(),
            })
          );
        }
      };

      pc.ontrack = (ev) => {
        const incoming = ev.streams?.[0] ?? new MediaStream([ev.track]);
        meta.lastActivityAt = Date.now();
        const isAccepted = peerAcceptanceRef.current[peerId] === "accepted";
        ev.track.enabled = isAccepted;
        if (!isAccepted) {
          return;
        }
        setRemoteStreams((prev) => {
          const next = new Map(prev);
          next.set(peerId, incoming);
          return next;
        });
      };

      pc.ondatachannel = (ev) => {
        setupDataChannelRef.current?.(peerId, ev.channel);
      };

      pc.oniceconnectionstatechange = () => {
        const state = pc.iceConnectionState;
        if (state === "connected" || state === "completed") {
          meta.reconnectAttempts = 0;
          meta.lastActivityAt = Date.now();
          clearRtcMetaTimers(peerId);
          return;
        }
        if (state === "disconnected") {
          setRemoteNodes((prev) =>
            prev.map((n) =>
              n.nodeId === peerId ? { ...n, p2pStatus: "connecting" } : n
            )
          );
          if (meta.disconnectTimer === null) {
            meta.disconnectTimer = window.setTimeout(() => {
              meta.disconnectTimer = null;
              if (
                rtcPeersRef.current.get(peerId) === pc &&
                (pc.iceConnectionState === "disconnected" ||
                  pc.connectionState === "disconnected")
              ) {
                if (Date.now() - meta.lastRestartAt > 4000) {
                  meta.lastRestartAt = Date.now();
                  try {
                    pc.restartIce();
                  } catch {
                    // ignore
                  }
                  void initiateRtcOfferRef.current(peerId, { iceRestart: true });
                }
              }
            }, 3000);
          }
          return;
        }
        if (state === "failed") {
          if (Date.now() - meta.lastRestartAt > 6000) {
            meta.lastRestartAt = Date.now();
            try {
              pc.restartIce();
              void initiateRtcOfferRef.current(peerId, { iceRestart: true });
              return;
            } catch {
              // fall through to recreate
            }
          }
          closeRtcPeer(peerId, true);
          scheduleRtcReconnect(peerId, false);
        }
      };

      pc.onconnectionstatechange = () => {
        const cState = pc.connectionState;
        if (cState === "connected") {
          meta.reconnectAttempts = 0;
          meta.lastActivityAt = Date.now();
          clearRtcMetaTimers(peerId);
          return;
        }
        if (cState === "disconnected") {
          setRemoteNodes((prev) =>
            prev.map((n) =>
              n.nodeId === peerId ? { ...n, p2pStatus: "connecting" } : n
            )
          );
          if (meta.disconnectTimer === null) {
            meta.disconnectTimer = window.setTimeout(() => {
              meta.disconnectTimer = null;
              if (
                rtcPeersRef.current.get(peerId) === pc &&
                pc.connectionState === "disconnected"
              ) {
                closeRtcPeer(peerId, true);
                scheduleRtcReconnect(peerId, true);
              }
            }, 4500);
          }
          return;
        }
        if (cState === "failed" || cState === "closed") {
          const wasInRoom = remoteNodesRef.current.some((n) => n.nodeId === peerId);
          closeRtcPeer(peerId, wasInRoom);
          if (wasInRoom && cState === "failed") {
            scheduleRtcReconnect(peerId, false);
          }
        }
      };

      return pc;
    },
    [clearRtcMetaTimers, closeRtcPeer, getRtcMeta, scheduleRtcReconnect]
  );

  const attachLocalStreamToPeer = useCallback(
    (pc: RTCPeerConnection, peerId?: string) => {
      const hasOutboundDemand = peerId ? outboundWatchersRef.current.has(peerId) : true;
      const wantRecv = peerId ? peerAcceptanceRef.current[peerId] === "accepted" : true;
      const vTrack =
        sharePreviewRef.current && primaryStreamRef.current && hasOutboundDemand
          ? primaryStreamRef.current.getVideoTracks()[0] ?? null
          : null;
      const wantSend = Boolean(vTrack);
      const desiredDirection: RTCRtpTransceiverDirection =
        wantSend && wantRecv
          ? "sendrecv"
          : wantSend
            ? "sendonly"
            : wantRecv
              ? "recvonly"
              : "inactive";

      const transceivers = pc.getTransceivers();
      const videoTr = transceivers.find(
        (t) =>
          t.sender?.track?.kind === "video" || t.receiver?.track?.kind === "video"
      );

      if (vTrack && primaryStreamRef.current) {
        if (videoTr?.sender) {
          videoTr.direction = desiredDirection;
          void videoTr.sender.replaceTrack(vTrack).catch(() => {});
          applyVideoSenderLimits(videoTr.sender);
        } else {
          const sender = pc.addTrack(vTrack, primaryStreamRef.current);
          applyVideoSenderLimits(sender);
          const createdTr = pc
            .getTransceivers()
            .find((t) => t.sender === sender);
          if (createdTr) createdTr.direction = desiredDirection;
        }
      } else if (videoTr?.sender) {
        videoTr.direction = desiredDirection;
        void videoTr.sender.replaceTrack(null).catch(() => {});
      } else if (transceivers.length === 0 && wantRecv) {
        pc.addTransceiver("video", { direction: "recvonly" });
      }
    },
    [applyVideoSenderLimits]
  );

  const initiateRtcOffer = useCallback(
    async (
      peerId: string,
      opts: boolean | { forceRecreate?: boolean; iceRestart?: boolean } = false
    ) => {
      if (typeof RTCPeerConnection === "undefined") return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
      const forceRecreate = typeof opts === "boolean" ? opts : Boolean(opts.forceRecreate);
      const iceRestart = typeof opts === "object" && Boolean(opts.iceRestart);

      if (forceRecreate) closeRtcPeer(peerId, true);
      const pc = createRtcPeer(peerId);
      const meta = getRtcMeta(peerId);
      if (meta.makingOffer) return;

      // Ensure WebRTC DataChannel exists before offer so SCTP is negotiated in SDP
      const existingDc = rtcDataChannelsRef.current.get(peerId);
      if (!existingDc || existingDc.readyState === "closed") {
        try {
          const dc = pc.createDataChannel("oko-mesh-dc", {
            ordered: false,
            maxRetransmits: 2,
          });
          setupDataChannelRef.current?.(peerId, dc);
        } catch (err) {
          console.warn("DataChannel creation notice:", err);
        }
      }

      attachLocalStreamToPeer(pc, peerId);
      meta.makingOffer = true;
      try {
        const offer = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
        if (pc.signalingState !== "stable") return;
        await pc.setLocalDescription(offer);
        if (wsRef.current?.readyState === WebSocket.OPEN && pc.localDescription) {
          wsRef.current.send(
            JSON.stringify({
              type: "mesh:rtc-offer",
              targetNodeId: peerId,
              payload: pc.localDescription.toJSON(),
            })
          );
        }
      } catch {
        // ignore transient offer failure; watchdog will retry if needed
      } finally {
        meta.makingOffer = false;
      }
    },
    [attachLocalStreamToPeer, closeRtcPeer, createRtcPeer, getRtcMeta]
  );

  initiateRtcOfferRef.current = initiateRtcOffer;
  const createRtcPeerRef = useRef(createRtcPeer);
  createRtcPeerRef.current = createRtcPeer;
  const attachLocalStreamToPeerRef = useRef(attachLocalStreamToPeer);
  attachLocalStreamToPeerRef.current = attachLocalStreamToPeer;
  const closeRtcPeerRef = useRef(closeRtcPeer);
  closeRtcPeerRef.current = closeRtcPeer;
  const closeAllRtcPeersRef = useRef(closeAllRtcPeers);
  closeAllRtcPeersRef.current = closeAllRtcPeers;
  const getRtcMetaRef = useRef(getRtcMeta);
  getRtcMetaRef.current = getRtcMeta;
  const flushPendingMessagesRef = useRef(flushPendingMessages);
  flushPendingMessagesRef.current = flushPendingMessages;

  // Real-time WebSocket mesh connection (/mesh) — auto-joins on entry
  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      setMeshPingMs(null);
      setMeshError(null);
      setRemoteNodes([]);
      setPendingPrompts((prev) => prev.filter((p) => p.kind === "local-camera"));
      setPeerAcceptance({});
      peerAcceptanceRef.current = {};
      outboundWatchersRef.current.clear();
      closeAllRtcPeersRef.current();
      prevPeersRef.current = new Map();
      hasInitialMeshSyncRef.current = false;
      pushNowRef.current = null;
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let pushTimer: number | null = null;
    let frameTimer: number | null = null;
    let pingTimer: number | null = null;
    let lastPreviewAt = 0;
    let lastSentSig = "";
    let lastFrameSig = "";

    const connectMesh = () => {
      if (cancelled) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${protocol}//${window.location.host}/mesh`);
      wsRef.current = ws;

      const sendJoin = () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            type: "mesh:join",
            roomId: roomCode || "OKO-1",
            nodeId: nodeIdRef.current,
            name: deviceNameRef.current || "Узел",
            role: roleRef.current,
            bearingDeg: bearingDegRef.current,
            compassDeg: getCompassDeg(),
            batteryPct: batteryRef.current.pct,
            charging: batteryRef.current.charging,
            hasSecondaryCam: Boolean(secondaryDeviceIdRef.current),
            thermalThrottled: ecoActiveRef.current,
            capabilities: getLocalCapabilities(),
            bleSummary: bleSummaryRef.current || undefined,
          })
        );
        for (const [peerId, choice] of Object.entries(peerAcceptanceRef.current)) {
          if (choice === "accepted") {
            ws.send(
              JSON.stringify({
                type: "mesh:stream-sub",
                targetNodeId: peerId,
                subscribed: true,
              })
            );
          }
        }
      };

      const pushFastFrame = (force = false) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!sharePreviewRef.current || document.hidden) return;
        // Only send high-rate JPEG fallback frames when at least one subscriber doesn't have an active P2P WebRTC stream yet
        if (!force && outboundWatchersRef.current.size === 0) return;
        const hasWatcherNeedingFallback = Array.from(
          outboundWatchersRef.current
        ).some((watcherId) => {
          const pc = rtcPeersRef.current.get(watcherId);
          return !pc || pc.connectionState !== "connected";
        });
        if (!force && !hasWatcherNeedingFallback) return;
        if (ws.bufferedAmount > 24_000) return;
        const now = Date.now();
        const throttled = ecoActiveRef.current || networkConstrainedRef.current;
        const minInterval = throttled ? 1600 : hasWatcherNeedingFallback ? 260 : 3500;
        if (!force && now - lastPreviewAt < minInterval) {
          return;
        }
        const frame = capturePrimaryRef.current({
          maxDim: throttled ? 240 : 320,
          quality: throttled ? 0.42 : 0.5,
        });
        if (!frame) return;
        const fullUrl = `data:image/jpeg;base64,${frame.data}`;
        if (fullUrl.length > 62_000) return;
        const fSig = `${frame.data.length}:${frame.data.slice(48, 88)}`;
        if (!force && fSig === lastFrameSig && now - lastPreviewAt < 2500) return;
        lastFrameSig = fSig;
        lastPreviewAt = now;
        ws.send(
          JSON.stringify({
            type: "mesh:frame",
            previewJpg: fullUrl,
          })
        );
      };

      const pushTelemetry = (force = false) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const { entities, facesCount } = buildLocalEntities();
        const now = Date.now();
        const throttled = ecoActiveRef.current || networkConstrainedRef.current;
        const hasWatchers = outboundWatchersRef.current.size > 0;
        const previewCadenceMs = hasWatchers ? 3500 : 8500;
        let previewJpg: string | undefined;
        if (
          sharePreviewRef.current &&
          (lastPreviewAt === 0 || now - lastPreviewAt >= previewCadenceMs)
        ) {
          const frame = capturePrimaryRef.current({
            maxDim: hasWatchers ? (throttled ? 240 : 300) : 192,
            quality: hasWatchers ? (throttled ? 0.4 : 0.46) : 0.34,
          });
          if (frame) {
            const candidate = `data:image/jpeg;base64,${frame.data}`;
            if (candidate.length <= 62_000) {
              previewJpg = candidate;
              lastPreviewAt = now;
            }
          }
        }
        const curName = deviceNameRef.current || "Узел";
        const curRole = roleRef.current;
        const curBearing = bearingDegRef.current;
        const curCompass = getCompassDeg();
        const curShare = sharePreviewRef.current;
        const curSec = Boolean(secondaryDeviceIdRef.current);
        const curBle = bleSummaryRef.current || "";
        const sig = `${sceneRef.current}|${facesCount}|${entities
          .map(
            (e) =>
              `${e.label}:${e.action || ""}:${Math.round((e.cx ?? 0) * 16)},${Math.round(
                (e.cy ?? 0) * 16
              )}`
          )
          .join(",")}|${curBearing}|${curCompass ?? ""}|${curName}|${curRole}|${curShare}|${curSec}|${throttled}|${curBle}`;
        if (!force && sig === lastSentSig && !previewJpg) return;
        lastSentSig = sig;

        ws.send(
          JSON.stringify({
            type: "mesh:update",
            name: curName,
            role: curRole,
            bearingDeg: curBearing,
            compassDeg: curCompass,
            scene: sceneRef.current,
            entities,
            facesCount,
            batteryPct: batteryRef.current.pct,
            charging: batteryRef.current.charging,
            hasSecondaryCam: curSec,
            thermalThrottled: throttled,
            capabilities: getLocalCapabilities(),
            bleSummary: curBle || undefined,
            previewJpg: curShare ? previewJpg : "",
          })
        );
      };

      pushNowRef.current = pushTelemetry;

      ws.onopen = () => {
        reconnectAttempt = 0;
        hasInitialMeshSyncRef.current = false;
        setConnected(true);
        setMeshError(null);
        sendJoin();
        pushTelemetry(true);
        ws.send(JSON.stringify({ type: "mesh:ping", ts: performance.now() }));
        flushPendingMessagesRef.current?.();
        drainOfflineOutboxRef.current?.();
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "mesh:ping", ts: performance.now() }));
          }
        }, 5000);
        pushTimer = window.setInterval(() => {
          pushTelemetry(false);
        }, 900);
        // Fast ~4-5 FPS fallback JPEG relay + AI multi-camera snapshots
        frameTimer = window.setInterval(() => {
          pushFastFrame(false);
        }, 220);
      };

      ws.onmessage = async (ev) => {
        try {
          const msg = JSON.parse(ev.data as string) as {
            type?: string;
            id?: string;
            ts?: number;
            message?: string;
            nodeId?: string;
            fromNodeId?: string;
            fromName?: string;
            command?: string;
            patch?: RemoteOpticsPatch;
            previewJpg?: string;
            updatedAtMs?: number;
            speakAloud?: boolean;
            payload?: unknown;
            nodes?: MeshNodeTelemetry[];
            lobby?: MeshLobbyState;
            streamSlot?: number | null;
          };
          if (msg.type === "mesh:pong" && typeof msg.ts === "number") {
            setMeshPingMs(Math.max(0, Math.round(performance.now() - msg.ts)));
            return;
          }
          if (msg.type === "mesh:error" && msg.message) {
            setMeshError(msg.message);
            return;
          }
          if (msg.type === "mesh:queue-promoted") {
            const promotedSlot = typeof msg.streamSlot === "number" ? msg.streamSlot : null;
            setLocalStreamStatus("active");
            setLocalQueuePosition(null);
            setLocalStreamSlot(promotedSlot);
            pushActivity(
              "leader",
              promotedSlot
                ? `Освободился слот #${promotedSlot} — ваш поток в эфире`
                : "Освободился слот — ваш поток в эфире"
            );
            onNoticeRef.current?.(
              promotedSlot
                ? `Слот #${promotedSlot} освободился — вы в эфире`
                : "Слот освободился — вы в эфире",
              "system"
            );
            pushFastFrame(true);
            return;
          }
          if (
            msg.type === "mesh:command" &&
            msg.command === "optics:set" &&
            msg.patch &&
            typeof msg.patch === "object"
          ) {
            onRemoteOpticsRef.current?.(
              msg.patch,
              typeof msg.fromName === "string" && msg.fromName.trim()
                ? msg.fromName.trim()
                : "Сеть"
            );
            return;
          }
          if (msg.type === "mesh:knowledge") {
            const kMsg = msg as { knowledge?: RemoteKnowledgePayload };
            if (kMsg.knowledge && typeof kMsg.knowledge === "object") {
              onRemoteKnowledgeRef.current?.(kMsg.knowledge);
            }
            return;
          }
          if (msg.type === "mesh:drop") {
            const dMsg = msg as Record<string, unknown>;
            const dropId = typeof dMsg.id === "string" ? dMsg.id : `drop_${Date.now()}`;
            if (markEventSeen(dropId)) return;
            const drop: SwarmDrop = {
              id: dropId,
              seq: typeof dMsg.seq === "number" ? dMsg.seq : undefined,
              fromNodeId: typeof dMsg.fromNodeId === "string" ? dMsg.fromNodeId : "remote",
              fromName: typeof dMsg.fromName === "string" ? dMsg.fromName : "Узел роя",
              targetNodeId: typeof dMsg.targetNodeId === "string" ? dMsg.targetNodeId : "all",
              kind:
                dMsg.kind === "ocr" || dMsg.kind === "frame" || dMsg.kind === "link"
                  ? dMsg.kind
                  : "text",
              text: typeof dMsg.text === "string" ? dMsg.text : undefined,
              url: typeof dMsg.url === "string" ? dMsg.url : undefined,
              imageJpg: typeof dMsg.imageJpg === "string" ? dMsg.imageJpg : undefined,
              ts: typeof dMsg.ts === "number" ? dMsg.ts : Date.now(),
            };
            setDrops((prev) => [drop, ...prev.filter((d) => d.id !== drop.id)].slice(0, 40));
            pushActivity("drop", `Дроп от ${drop.fromName}`, drop.text || drop.url || "Снимок");
            onNoticeRef.current?.(
              `📥 ${drop.fromName}: ${drop.text ? drop.text.slice(0, 42) : drop.kind === "frame" ? "снимок кадра" : drop.url || "элемент"}`,
              "system"
            );
            return;
          }
          if (msg.type === "mesh:memory-sync") {
            const mMsg = msg as { bundle?: MemorySyncBundle; fromName?: string };
            if (mMsg.bundle && typeof mMsg.bundle === "object") {
              if (mMsg.bundle.msgId && markEventSeen(mMsg.bundle.msgId)) return;
              if (swarmSyncMemoryRef.current) {
                const senderName = typeof mMsg.fromName === "string" ? mMsg.fromName : "Рой";
                onRemoteMemorySyncRef.current?.(mMsg.bundle, senderName);
                pushActivity("memory", `Память от ${senderName}`);
              }
            }
            return;
          }
          if (msg.type === "mesh:locate") {
            const locId = typeof msg.id === "string" ? msg.id : `loc_${Date.now()}`;
            if (markEventSeen(locId)) return;
            const fromName = typeof msg.fromName === "string" ? msg.fromName : "Рой";
            onLocatePingRef.current?.(fromName);
            pushActivity("locate", `Сигнал поиска от ${fromName}`);
            return;
          }
          if (msg.type === "mesh:task") {
            const tMsg = msg as Record<string, unknown>;
            const taskId = typeof tMsg.id === "string" ? tMsg.id : `task_${Date.now()}`;
            if (markEventSeen(`task_${taskId}`)) return;
            void handleIncomingTaskRef.current?.({
              id: taskId,
              fromNodeId: typeof tMsg.fromNodeId === "string" ? tMsg.fromNodeId : "remote",
              fromName: typeof tMsg.fromName === "string" ? tMsg.fromName : "Узел роя",
              targetNodeId: typeof tMsg.targetNodeId === "string" ? tMsg.targetNodeId : "all",
              kind:
                tMsg.kind === "watch" ||
                tMsg.kind === "hd-snap" ||
                tMsg.kind === "ai-detect" ||
                tMsg.kind === "locate" ||
                tMsg.kind === "cross-search"
                  ? tMsg.kind
                  : "ai-detect",
              query: typeof tMsg.query === "string" ? tMsg.query : undefined,
              imageJpg: typeof tMsg.imageJpg === "string" ? tMsg.imageJpg : undefined,
              status: "queued",
              createdAtMs: typeof tMsg.ts === "number" ? tMsg.ts : Date.now(),
              updatedAtMs: Date.now(),
            });
            return;
          }
          if (msg.type === "mesh:task-result") {
            const rMsg = msg as Record<string, unknown>;
            const taskId = typeof rMsg.taskId === "string" ? rMsg.taskId : "";
            if (!taskId) return;
            const resKey = `tres_${taskId}_${String(rMsg.status || "done")}`;
            if (markEventSeen(resKey)) return;
            handleTaskResultRef.current?.({
              taskId,
              fromName: typeof rMsg.fromName === "string" ? rMsg.fromName : "Узел роя",
              status: rMsg.status === "error" ? "error" : "done",
              resultText: typeof rMsg.resultText === "string" ? rMsg.resultText : undefined,
              resultImageJpg:
                typeof rMsg.resultImageJpg === "string" ? rMsg.resultImageJpg : undefined,
            });
            return;
          }
          if (msg.type === "mesh:cross-search") {
            const csMsg = msg as { searchId?: string; fromNodeId?: string; query?: string };
            if (csMsg.searchId && csMsg.fromNodeId && csMsg.query) {
              if (markEventSeen(`cs_${csMsg.searchId}`)) return;
              respondCrossSearchRef.current?.(csMsg.searchId, csMsg.fromNodeId, csMsg.query);
            }
            return;
          }
          if (msg.type === "mesh:cross-search-result") {
            const csrMsg = msg as {
              searchId?: string;
              nodeId?: string;
              nodeName?: string;
              matchText?: string;
              imageJpg?: string;
              entities?: RemoteTrackedEntity[];
            };
            if (csrMsg.searchId && csrMsg.searchId === activeSearchIdRef.current && csrMsg.nodeId) {
              const hit: SwarmCrossSearchHit = {
                nodeId: csrMsg.nodeId,
                nodeName: csrMsg.nodeName || "Камера роя",
                matchText: csrMsg.matchText || "",
                imageJpg: csrMsg.imageJpg,
                entities: Array.isArray(csrMsg.entities) ? csrMsg.entities : [],
                ts: Date.now(),
              };
              if (hit.matchText || hit.imageJpg) {
                setCrossSearchHits((prev) => [
                  hit,
                  ...prev.filter((x) => x.nodeId !== hit.nodeId),
                ]);
              }
            }
            return;
          }
          if (msg.type === "mesh:spatial-ping") {
            const pingMsg = msg as {
              id?: string;
              fromNodeId?: string;
              fromName?: string;
              x?: number;
              y?: number;
              label?: string;
            };
            const pingId =
              typeof pingMsg.id === "string"
                ? pingMsg.id
                : `ping_${Math.random().toString(36).slice(2, 9)}`;
            if (markEventSeen(pingId)) return;
            const newPing: SpatialPingEvent = {
              id: pingId,
              peerId:
                typeof pingMsg.fromNodeId === "string" ? pingMsg.fromNodeId : "remote",
              peerName:
                typeof pingMsg.fromName === "string" ? pingMsg.fromName : "Соавтор",
              x:
                typeof pingMsg.x === "number"
                  ? Math.max(0, Math.min(1, pingMsg.x))
                  : 0.5,
              y:
                typeof pingMsg.y === "number"
                  ? Math.max(0, Math.min(1, pingMsg.y))
                  : 0.5,
              label:
                typeof pingMsg.label === "string" ? pingMsg.label : undefined,
              createdAt: Date.now(),
            };
            setSpatialPings((prev) => [...prev.slice(-12), newPing]);
            pushActivity("ping", `Пинг от ${newPing.peerName}`, newPing.label);
            onNoticeRef.current?.(
              `📍 ${newPing.peerName}: точка [${Math.round(
                newPing.x * 100
              )}%, ${Math.round(newPing.y * 100)}%]`,
              "system"
            );
            return;
          }
          if (msg.type === "mesh:message" && typeof msg.message === "string") {
            const msgId = typeof msg.id === "string" ? msg.id : `${Date.now()}`;
            if (seenMessageIdsRef.current.has(msgId)) return;
            seenMessageIdsRef.current.add(msgId);
            if (seenMessageIdsRef.current.size > 200) {
              const arr = Array.from(seenMessageIdsRef.current);
              seenMessageIdsRef.current = new Set(arr.slice(-100));
            }
            onIncomingMessageRef.current?.({
              id: msgId,
              fromNodeId: typeof msg.fromNodeId === "string" ? msg.fromNodeId : "",
              fromName:
                typeof msg.fromName === "string" && msg.fromName.trim()
                  ? msg.fromName.trim()
                  : "Устройство",
              message: msg.message,
              speakAloud: msg.speakAloud !== false,
              ts: typeof msg.ts === "number" ? msg.ts : Date.now(),
            });
            return;
          }

          if (msg.type === "mesh:stream-sub" && typeof msg.fromNodeId === "string") {
            const subMsg = msg as {
              fromNodeId: string;
              fromName?: string;
              subscribed?: boolean;
            };
            const watcherId = subMsg.fromNodeId;
            const subscribed = subMsg.subscribed !== false;
            if (subscribed) {
              outboundWatchersRef.current.add(watcherId);
              pushFastFrame(true);
            } else {
              outboundWatchersRef.current.delete(watcherId);
            }
            const existingPc = rtcPeersRef.current.get(watcherId);
            if (existingPc) {
              attachLocalStreamToPeerRef.current(existingPc, watcherId);
              if (
                subscribed &&
                sharePreviewRef.current &&
                primaryStreamRef.current &&
                ws.readyState === WebSocket.OPEN
              ) {
                void initiateRtcOfferRef.current(watcherId, false);
              }
            } else if (
              subscribed &&
              sharePreviewRef.current &&
              primaryStreamRef.current &&
              ws.readyState === WebSocket.OPEN
            ) {
              if (nodeIdRef.current < watcherId) {
                void initiateRtcOfferRef.current(watcherId, false);
              } else {
                ws.send(
                  JSON.stringify({
                    type: "mesh:rtc-request",
                    targetNodeId: watcherId,
                  })
                );
              }
            }
            if (!subscribed && peerAcceptanceRef.current[watcherId] !== "accepted") {
              closeRtcPeerRef.current(watcherId, false);
            }
            return;
          }

          // WebRTC Signaling: Polite-Peer Offer / Answer / ICE / Stream Request
          if (msg.type === "mesh:rtc-request" && typeof msg.fromNodeId === "string") {
            const requesterId = msg.fromNodeId;
            outboundWatchersRef.current.add(requesterId);
            const existingPc = rtcPeersRef.current.get(requesterId);
            const needForce =
              !existingPc ||
              existingPc.connectionState === "failed" ||
              existingPc.connectionState === "closed";
            void initiateRtcOfferRef.current(requesterId, {
              forceRecreate: needForce,
              iceRestart: !needForce,
            });
            return;
          }
          if (
            msg.type === "mesh:rtc-offer" &&
            typeof msg.fromNodeId === "string" &&
            msg.payload &&
            typeof RTCPeerConnection !== "undefined"
          ) {
            const peerId = msg.fromNodeId;
            const pc = createRtcPeerRef.current(peerId);
            const meta = getRtcMetaRef.current(peerId);
            const polite = nodeIdRef.current < peerId;
            const offerCollision = meta.makingOffer || pc.signalingState !== "stable";
            meta.ignoreOffer = !polite && offerCollision;
            if (meta.ignoreOffer) {
              return;
            }
            try {
              if (offerCollision) {
                await pc.setLocalDescription({ type: "rollback" }).catch(() => {});
              }
              await pc.setRemoteDescription(
                new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit)
              );
              const queued = rtcPendingIceRef.current.get(peerId) || [];
              rtcPendingIceRef.current.delete(peerId);
              for (const cand of queued) {
                await pc.addIceCandidate(cand).catch(() => {});
              }
              attachLocalStreamToPeerRef.current(pc, peerId);
              const answer = await pc.createAnswer();
              await pc.setLocalDescription(answer);
              if (ws.readyState === WebSocket.OPEN && pc.localDescription) {
                ws.send(
                  JSON.stringify({
                    type: "mesh:rtc-answer",
                    targetNodeId: peerId,
                    payload: pc.localDescription.toJSON(),
                  })
                );
              }
            } catch {
              closeRtcPeerRef.current(peerId, true);
              scheduleRtcReconnectRef.current(peerId, false);
            }
            return;
          }
          if (
            msg.type === "mesh:rtc-answer" &&
            typeof msg.fromNodeId === "string" &&
            msg.payload
          ) {
            const peerId = msg.fromNodeId;
            const pc = rtcPeersRef.current.get(peerId);
            if (!pc || pc.signalingState === "stable") return;
            try {
              await pc.setRemoteDescription(
                new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit)
              );
              const queued = rtcPendingIceRef.current.get(peerId) || [];
              rtcPendingIceRef.current.delete(peerId);
              for (const cand of queued) {
                await pc.addIceCandidate(cand).catch(() => {});
              }
            } catch {
              // ignore stale answer
            }
            return;
          }
          if (
            msg.type === "mesh:rtc-ice" &&
            typeof msg.fromNodeId === "string" &&
            msg.payload
          ) {
            const peerId = msg.fromNodeId;
            const pc = rtcPeersRef.current.get(peerId);
            const meta = getRtcMetaRef.current(peerId);
            const cand = msg.payload as RTCIceCandidateInit;
            if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) {
              const list = rtcPendingIceRef.current.get(peerId) || [];
              if (list.length < 48) {
                list.push(cand);
                rtcPendingIceRef.current.set(peerId, list);
              }
            } else {
              try {
                await pc.addIceCandidate(cand);
              } catch (err) {
                if (!meta.ignoreOffer) {
                  // ignore benign candidate race
                  void err;
                }
              }
            }
            return;
          }

          if (
            msg.type === "mesh:frame" &&
            typeof msg.nodeId === "string" &&
            typeof msg.previewJpg === "string"
          ) {
            const targetId = msg.nodeId;
            const nextImg = msg.previewJpg;
            const ts = typeof msg.updatedAtMs === "number" ? msg.updatedAtMs : Date.now();
            setRemoteNodes((prev) => {
              let changed = false;
              const next = prev.map((n) => {
                if (n.nodeId !== targetId) return n;
                changed = true;
                return { ...n, previewJpg: nextImg, updatedAtMs: ts };
              });
              return changed ? next : prev;
            });
            return;
          }
          if (msg.type === "mesh:state" && Array.isArray(msg.nodes)) {
            const nextLeaderId =
              typeof (msg as { leaderNodeId?: string | null }).leaderNodeId === "string"
                ? (msg as { leaderNodeId?: string | null }).leaderNodeId || null
                : msg.nodes.find((n) => n.isLeader)?.nodeId ?? null;
            setLeaderNodeId((prev) => {
              if (prev !== nextLeaderId && nextLeaderId) {
                const leaderObj = msg.nodes!.find((n) => n.nodeId === nextLeaderId);
                pushActivity(
                  "leader",
                  nextLeaderId === nodeIdRef.current
                    ? "Это устройство избрано лидером роя"
                    : `Лидер роя: ${leaderObj?.name || "Узел"}`
                );
              }
              return nextLeaderId;
            });
            if (msg.lobby && typeof msg.lobby.maxActiveSlots === "number") {
              setLobbyState(msg.lobby);
            }
            const selfNode = msg.nodes.find((n) => n.nodeId === nodeIdRef.current);
            if (selfNode) {
              const nextStatus = selfNode.streamStatus === "queued" ? "queued" : "active";
              setLocalStreamStatus(nextStatus);
              setLocalStreamSlot(
                typeof selfNode.streamSlot === "number" ? selfNode.streamSlot : null
              );
              setLocalQueuePosition(
                typeof selfNode.queuePosition === "number" ? selfNode.queuePosition : null
              );
            }
            const others = msg.nodes.filter(
              (n) => n.nodeId !== nodeIdRef.current && n.nodeId !== `${nodeIdRef.current}_cam2`
            );
            const hadPeers = hasRemotePeersRef.current;
            hasRemotePeersRef.current = others.length > 0;
            // Merge with live P2P state so 15Hz DataChannel labels, P2P badge, & 5fps frames aren't clobbered
            setRemoteNodes((prev) => {
              const prevById = new Map(prev.map((p) => [p.nodeId, p]));
              return others.map((serverNode) => {
                const prevNode = prevById.get(serverNode.nodeId);
                const dc = rtcDataChannelsRef.current.get(serverNode.nodeId);
                const liveP2pStatus: "open" | "connecting" | "closed" | undefined =
                  dc?.readyState === "open"
                    ? "open"
                    : prevNode?.p2pStatus === "connecting"
                      ? "connecting"
                      : prevNode?.p2pStatus;
                const keepFresherLocal =
                  prevNode &&
                  liveP2pStatus === "open" &&
                  prevNode.updatedAtMs > serverNode.updatedAtMs;
                return {
                  ...serverNode,
                  streamStatus: serverNode.streamStatus,
                  streamSlot: serverNode.streamSlot,
                  queuePosition: serverNode.queuePosition,
                  joinedAtMs: serverNode.joinedAtMs,
                  scene: keepFresherLocal ? prevNode.scene : serverNode.scene,
                  entities: keepFresherLocal ? prevNode.entities : serverNode.entities,
                  facesCount: keepFresherLocal
                    ? prevNode.facesCount
                    : serverNode.facesCount,
                  bearingDeg: keepFresherLocal
                    ? prevNode.bearingDeg
                    : serverNode.bearingDeg,
                  previewJpg:
                    prevNode?.previewJpg && prevNode.updatedAtMs > serverNode.updatedAtMs
                      ? prevNode.previewJpg
                      : serverNode.previewJpg,
                  updatedAtMs: Math.max(
                    serverNode.updatedAtMs,
                    prevNode?.updatedAtMs || 0
                  ),
                  p2pStatus: liveP2pStatus,
                  p2pLatencyMs: prevNode?.p2pLatencyMs ?? null,
                };
              });
            });
            if (!hadPeers && others.length > 0) {
              pushFastFrame(true);
            }

            const nextPeers = new Map<string, string>();
            for (const n of others) {
              nextPeers.set(n.nodeId, n.name);
            }

            // Drop watchers & pending prompts for peers that left the room
            for (const watcherId of Array.from(outboundWatchersRef.current)) {
              if (!nextPeers.has(watcherId)) {
                outboundWatchersRef.current.delete(watcherId);
              }
            }
            setPendingPrompts((prev) =>
              prev.filter((p) => p.kind !== "mesh-peer" || !p.nodeId || nextPeers.has(p.nodeId))
            );

            // Track newly discovered peers as opt-in ("pending") unless previously accepted/dismissed
            const newPrompts: PendingDevicePrompt[] = [];
            const choiceUpdates: Record<string, PeerAcceptanceState> = {};
            for (const n of others) {
              const existingChoice = peerAcceptanceRef.current[n.nodeId];
              if (!existingChoice) {
                choiceUpdates[n.nodeId] = "pending";
                const prompt: PendingDevicePrompt = {
                  id: n.nodeId,
                  kind: "mesh-peer",
                  nodeId: n.nodeId,
                  name: n.name,
                  role: n.role,
                  bearingDeg: n.bearingDeg,
                  scene: n.scene,
                  previewJpg: n.previewJpg,
                  capabilities: n.capabilities,
                  createdAtMs: Date.now(),
                };
                newPrompts.push(prompt);
              }
            }
            if (Object.keys(choiceUpdates).length > 0) {
              const merged = { ...peerAcceptanceRef.current, ...choiceUpdates };
              peerAcceptanceRef.current = merged;
              setPeerAcceptance(merged);
            }
            if (newPrompts.length > 0) {
              setPendingPrompts((prev) => {
                const existingIds = new Set(prev.map((x) => x.id));
                const fresh = newPrompts.filter((p) => !existingIds.has(p.id));
                return fresh.length > 0 ? [...fresh, ...prev].slice(0, 12) : prev;
              });
              onNewDevicePromptRef.current?.(newPrompts[0]);
            }

            // Close stale WebRTC peers and ONLY initiate live WebRTC stream for accepted or actively watching peers
            for (const existingPeerId of Array.from(rtcPeersRef.current.keys())) {
              const isStillInRoom = nextPeers.has(existingPeerId);
              const needed =
                peerAcceptanceRef.current[existingPeerId] === "accepted" ||
                outboundWatchersRef.current.has(existingPeerId);
              if (!isStillInRoom || !needed) {
                closeRtcPeerRef.current(existingPeerId, false);
              }
            }
            for (const n of others) {
              const needed =
                peerAcceptanceRef.current[n.nodeId] === "accepted" ||
                outboundWatchersRef.current.has(n.nodeId);
              if (!needed) continue;
              if (!rtcPeersRef.current.has(n.nodeId)) {
                if (nodeIdRef.current < n.nodeId) {
                  void initiateRtcOfferRef.current(n.nodeId, false);
                } else if (ws.readyState === WebSocket.OPEN) {
                  try {
                    ws.send(
                      JSON.stringify({
                        type: "mesh:rtc-request",
                        targetNodeId: n.nodeId,
                      })
                    );
                  } catch {
                    // ignore
                  }
                }
              }
            }

            if (!hasInitialMeshSyncRef.current) {
              hasInitialMeshSyncRef.current = true;
            } else {
              for (const [oldId, oldName] of prevPeersRef.current.entries()) {
                if (!nextPeers.has(oldId) && peerAcceptanceRef.current[oldId] === "accepted") {
                  onNoticeRef.current?.(`− вышел: ${oldName}`, "system");
                }
              }
            }
            prevPeersRef.current = nextPeers;

            // Surface subtle proactive awareness notices with 30s cooldown ONLY for accepted cameras
            const nowAlertMs = Date.now();
            for (const node of others) {
              if (peerAcceptanceRef.current[node.nodeId] !== "accepted") continue;
              const personEnt = node.entities.find(
                (e) => e.kind === "person" || Boolean(e.matchedName)
              );
              if (personEnt) {
                const key = `${node.nodeId}:${personEnt.matchedName || personEnt.label}`;
                const lastShown = personAlertCooldownRef.current.get(key) ?? 0;
                if (nowAlertMs - lastShown > 30_000) {
                  personAlertCooldownRef.current.set(key, nowAlertMs);
                  const dir = describeRelativeDirection(
                    node.bearingDeg - bearingDegRef.current
                  );
                  onNoticeRef.current?.(
                    `${node.name} (${dir}): ${personEnt.matchedName || personEnt.label}`,
                    "person"
                  );
                }
              }
            }
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        setConnected(false);
        pushNowRef.current = null;
        hasRemotePeersRef.current = false;
        closeAllRtcPeersRef.current();
        if (pushTimer !== null) {
          window.clearInterval(pushTimer);
          pushTimer = null;
        }
        if (frameTimer !== null) {
          window.clearInterval(frameTimer);
          frameTimer = null;
        }
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!cancelled) {
          reconnectAttempt += 1;
          const delay = Math.min(8000, 1000 * Math.pow(1.6, reconnectAttempt - 1));
          reconnectTimer = window.setTimeout(connectMesh, delay);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    forceWsReconnectRef.current = (forceRestart = false) => {
      if (cancelled) return;
      const cur = wsRef.current;
      if (forceRestart && cur && (cur.readyState === WebSocket.OPEN || cur.readyState === WebSocket.CONNECTING)) {
        try {
          cur.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      const nextCur = wsRef.current;
      if (!nextCur || nextCur.readyState === WebSocket.CLOSED || nextCur.readyState === WebSocket.CLOSING) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        reconnectAttempt = 0;
        connectMesh();
      }
    };

    connectMesh();

    return () => {
      cancelled = true;
      forceWsReconnectRef.current = null;
      pushNowRef.current = null;
      hasRemotePeersRef.current = false;
      closeAllRtcPeersRef.current();
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pushTimer !== null) window.clearInterval(pushTimer);
      if (frameTimer !== null) window.clearInterval(frameTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setConnected(false);
    };
  }, [enabled, roomCode, buildLocalEntities]);

  // Keep outgoing WebRTC video track synced only for peers that actually subscribed to our stream
  useEffect(() => {
    const baseTrack =
      sharePreview && primaryStream ? primaryStream.getVideoTracks()[0] ?? null : null;
    for (const [peerId, pc] of rtcPeersRef.current.entries()) {
      const hasWatcher = outboundWatchersRef.current.has(peerId);
      const wantSend = Boolean(baseTrack && hasWatcher);
      const wantRecv = peerAcceptanceRef.current[peerId] === "accepted";
      const targetTrack = wantSend ? baseTrack : null;
      const desiredDir: RTCRtpTransceiverDirection =
        wantSend && wantRecv
          ? "sendrecv"
          : wantSend
            ? "sendonly"
            : wantRecv
              ? "recvonly"
              : "inactive";

      const videoTr = pc
        .getTransceivers()
        .find((t) => t.sender?.track?.kind === "video" || t.receiver?.track?.kind === "video");
      if (videoTr?.sender) {
        const hadSenderTrack = Boolean(videoTr.sender.track);
        const dirChanged = videoTr.direction !== desiredDir;
        videoTr.direction = desiredDir;
        void videoTr.sender.replaceTrack(targetTrack).catch(() => {});
        if (targetTrack) {
          applyVideoSenderLimits(videoTr.sender);
          if ((!hadSenderTrack || dirChanged) && wsRef.current?.readyState === WebSocket.OPEN) {
            void initiateRtcOfferRef.current(peerId, false);
          }
        }
      } else if (targetTrack && primaryStream && wsRef.current?.readyState === WebSocket.OPEN) {
        void initiateRtcOfferRef.current(peerId, false);
      }
    }
  }, [primaryStream, sharePreview, ecoActive, networkConstrained, applyVideoSenderLimits]);

  // WebRTC & message delivery watchdog: auto-heals ONLY subscribed / active peer connections
  useEffect(() => {
    if (!enabled) return;
    const watchdog = window.setInterval(() => {
      if (document.hidden) return;
      const ws = wsRef.current;
      const now = Date.now();

      for (const node of remoteNodesRef.current) {
        if (node.nodeId.endsWith("_cam2")) continue;
        const peerId = node.nodeId;
        const isNeeded =
          peerAcceptanceRef.current[peerId] === "accepted" ||
          outboundWatchersRef.current.has(peerId);
        if (!isNeeded) continue;
        const pc = rtcPeersRef.current.get(peerId);
        const dc = rtcDataChannelsRef.current.get(peerId);
        const meta = getRtcMeta(peerId);

        if (!ws || ws.readyState !== WebSocket.OPEN) continue;

        if (!pc || pc.connectionState === "failed" || pc.connectionState === "closed") {
          scheduleRtcReconnectRef.current(peerId, true);
          if (nodeIdRef.current > peerId && now - meta.lastActivityAt > 6000) {
            meta.lastActivityAt = now;
            void initiateRtcOfferRef.current(peerId, { forceRecreate: false });
          }
          continue;
        }

        if (
          pc.connectionState === "connected" &&
          (!dc || dc.readyState === "closed" || now - meta.lastActivityAt > 12_000)
        ) {
          if (now - meta.lastRestartAt > 7000) {
            meta.lastRestartAt = now;
            void initiateRtcOfferRef.current(peerId, { iceRestart: true });
          }
        }
      }

      // Retry unacknowledged P2P/queued messages
      let hasStalePending = false;
      for (const item of pendingMessagesRef.current.values()) {
        if (now - item.lastAttemptAt > 1800) {
          hasStalePending = true;
          break;
        }
      }
      if (hasStalePending) {
        flushPendingMessages();
      }
    }, 3500);

    return () => window.clearInterval(watchdog);
  }, [enabled, flushPendingMessages, getRtcMeta]);

  // Network switch & online recovery: burst discovery (0ms, 1500ms, 4000ms), clean WS reconnect & WebRTC iceRestart
  const prevNetworkSigRef = useRef<string | undefined>(networkSignature);
  useEffect(() => {
    if (!enabled) {
      prevNetworkSigRef.current = networkSignature;
      return;
    }

    const rebuildAllConnections = (forceWsRestart: boolean) => {
      if (document.hidden) return;
      forceWsReconnectRef.current?.(forceWsRestart);
      flushPendingMessages();

      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;

      for (const node of remoteNodesRef.current) {
        if (node.nodeId.endsWith("_cam2")) continue;
        const peerId = node.nodeId;
        const isNeeded =
          peerAcceptanceRef.current[peerId] === "accepted" ||
          outboundWatchersRef.current.has(peerId);
        if (!isNeeded) continue;
        const pc = rtcPeersRef.current.get(peerId);
        const dc = rtcDataChannelsRef.current.get(peerId);
        if (!pc || forceWsRestart || pc.connectionState !== "connected" || dc?.readyState !== "open") {
          const meta = getRtcMeta(peerId);
          meta.reconnectAttempts = 0;
          if (pc && (pc.connectionState === "connected" || pc.connectionState === "disconnected")) {
            void initiateRtcOfferRef.current(peerId, { iceRestart: true });
          } else {
            scheduleRtcReconnectRef.current(peerId, true);
          }
        }
      }
    };

    const burstTimers: number[] = [];
    const runNetworkSwitchBurst = (sigChanged: boolean) => {
      void discoverNetworkStreams(true);
      void refreshCameras();
      rebuildAllConnections(sigChanged);
      burstTimers.forEach((t) => window.clearTimeout(t));
      burstTimers.length = 0;
      burstTimers.push(
        window.setTimeout(() => {
          if (!document.hidden) {
            void discoverNetworkStreams(true);
            void refreshCameras();
          }
        }, 1500),
        window.setTimeout(() => {
          if (!document.hidden) {
            void discoverNetworkStreams(true);
          }
        }, 4000)
      );
    };

    if (networkSignature && networkSignature !== prevNetworkSigRef.current) {
      prevNetworkSigRef.current = networkSignature;
      pushActivity("p2p", "Смена сети: перепоиск устройств и пересборка потоков");
      runNetworkSwitchBurst(true);
    }

    const onOnlineOrResume = () => runNetworkSwitchBurst(false);
    window.addEventListener("online", onOnlineOrResume);
    document.addEventListener("visibilitychange", onOnlineOrResume);
    return () => {
      burstTimers.forEach((t) => window.clearTimeout(t));
      window.removeEventListener("online", onOnlineOrResume);
      document.removeEventListener("visibilitychange", onOnlineOrResume);
    };
  }, [enabled, networkSignature, discoverNetworkStreams, refreshCameras, flushPendingMessages, getRtcMeta, pushActivity]);

  // Push immediate delta updates when local identity/orientation/camera-share settings change
  useEffect(() => {
    pushNowRef.current?.(true);
  }, [deviceName, role, bearingDeg, sharePreview, secondaryDeviceId]);

  // High-frequency P2P WebRTC DataChannel synchronization (~15 Hz, throttled in Eco/SaveData)
  useEffect(() => {
    if (!enabled) return;
    const intervalMs = ecoActive || networkConstrained ? 180 : 66;
    const interval = window.setInterval(() => {
      if (document.hidden) return;
      const channels = Array.from(rtcDataChannelsRef.current.entries());
      if (channels.length === 0) return;

      const local = buildLocalEntities();
      const payload = JSON.stringify({
        type: "p2p:labels",
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        bearingDeg: bearingDegRef.current,
        scene: sceneRef.current,
        entities: local.entities,
        facesCount: local.facesCount,
        batteryPct: batteryRef.current.pct,
        charging: batteryRef.current.charging,
        ts: Date.now(),
      });

      for (const [, dc] of channels) {
        if (dc.readyState === "open" && dc.bufferedAmount < 48_000) {
          try {
            dc.send(payload);
          } catch {
            // ignore
          }
        }
      }
    }, intervalMs);

    return () => window.clearInterval(interval);
  }, [enabled, buildLocalEntities, ecoActive, networkConstrained]);

  // Periodic P2P ping to calculate direct peer-to-peer latency over DataChannel
  useEffect(() => {
    if (!enabled) return;
    const pingTimer = window.setInterval(() => {
      const now = performance.now();
      for (const [, dc] of rtcDataChannelsRef.current.entries()) {
        if (dc.readyState === "open") {
          try {
            dc.send(JSON.stringify({ type: "p2p:ping", t: now }));
          } catch {
            // ignore
          }
        }
      }
    }, 2800);
    return () => window.clearInterval(pingTimer);
  }, [enabled]);

  // Clean up expired spatial pings (after 4.5s)
  useEffect(() => {
    const timer = window.setInterval(() => {
      const cutoff = Date.now() - 4500;
      setSpatialPings((prev) => {
        const filtered = prev.filter((p) => p.createdAt > cutoff);
        return filtered.length === prev.length ? prev : filtered;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Combine accepted remote nodes + local secondary hardware camera into unified active nodes
  const externalNodes = useMemo(() => {
    const combined: MeshNodeTelemetry[] = remoteNodes.filter(
      (n) => peerAcceptance[n.nodeId] === "accepted"
    );
    if (secondaryNode) {
      combined.unshift(secondaryNode);
    }
    return combined;
  }, [remoteNodes, peerAcceptance, secondaryNode]);

  // Build concise Russian multi-camera situational awareness block for Gemini Live
  const fusedContextSummary = useMemo(() => {
    if (externalNodes.length === 0) return "";
    const viewerEffectiveYaw = normalizeDeg(bearingDeg + yawOffsetDeg);
    const lines: string[] = [
      `Внешние камеры и устройства (${externalNodes.length}, комната ${roomCode || "OKO-1"}):`,
    ];
    for (const n of externalNodes.slice(0, 8)) {
      const rel = normalizeDeg(n.bearingDeg - viewerEffectiveYaw);
      const dir = describeRelativeDirection(rel);
      const items = n.entities
        .slice(0, 4)
        .map((e) => {
          const base = e.matchedName ? `${e.matchedName} (${e.label})` : e.label;
          return [base, e.action, e.distance].filter(Boolean).join(" ");
        })
        .join(", ");
      const details = [n.scene, items].filter(Boolean).join(" | ") || "нет изменений";
      lines.push(`- ${n.name} [${dir}, ${rel > 0 ? `+${rel}` : rel}°]: ${details}`);
    }
    return lines.join("\n").slice(0, 2200);
  }, [externalNodes, bearingDeg, yawOffsetDeg, roomCode]);

  const effectiveViewerBearingDeg = useMemo(
    () => normalizeDeg(bearingDeg + yawOffsetDeg),
    [bearingDeg, yawOffsetDeg]
  );

  const sendRemoteOptics = useCallback(
    (targetNodeId: string | "all", patch: RemoteOpticsPatch): boolean => {
      const p2pPayload = JSON.stringify({
        type: "p2p:optics",
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        patch,
      });

      if (targetNodeId === "all") {
        for (const [, dc] of rtcDataChannelsRef.current.entries()) {
          if (dc.readyState === "open") {
            try {
              dc.send(p2pPayload);
            } catch {
              // ignore
            }
          }
        }
      } else {
        const dc = rtcDataChannelsRef.current.get(targetNodeId);
        if (dc && dc.readyState === "open") {
          try {
            dc.send(p2pPayload);
          } catch {
            // ignore
          }
        }
      }

      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return true;
      ws.send(
        JSON.stringify({
          type: "mesh:command",
          targetNodeId,
          command: "optics:set",
          patch,
        })
      );
      return true;
    },
    []
  );

  const sendMeshMessage = useCallback(
    (targetNodeId: string | "all", message: string, speakAloud = true): boolean => {
      const clean = message.trim().slice(0, 320);
      if (!clean) return false;
      const now = Date.now();
      const msgId = `msg_${now}_${Math.random().toString(36).slice(2, 7)}`;
      seenMessageIdsRef.current.add(msgId);

      const p2pPayload = JSON.stringify({
        type: "p2p:message",
        id: msgId,
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        message: clean,
        speakAloud,
        ts: now,
      });

      let p2pSent = false;
      if (targetNodeId === "all") {
        for (const [, dc] of rtcDataChannelsRef.current.entries()) {
          if (dc.readyState === "open") {
            try {
              dc.send(p2pPayload);
              p2pSent = true;
            } catch {
              // ignore
            }
          }
        }
      } else {
        const dc = rtcDataChannelsRef.current.get(targetNodeId);
        if (dc && dc.readyState === "open") {
          try {
            dc.send(p2pPayload);
            p2pSent = true;
          } catch {
            // ignore
          }
        }
      }

      const ws = wsRef.current;
      let wsSent = false;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:message",
              id: msgId,
              targetNodeId,
              message: clean,
              speakAloud,
            })
          );
          wsSent = true;
        } catch {
          // ignore
        }
      }

      // Queue for retry if targeting a specific peer awaiting P2P ack or if currently reconnecting
      if ((targetNodeId !== "all" || !wsSent) && !(!p2pSent && wsSent && rtcPeersRef.current.size === 0)) {
        pendingMessagesRef.current.set(msgId, {
          id: msgId,
          targetNodeId,
          message: clean,
          speakAloud,
          attempts: p2pSent || wsSent ? 1 : 0,
          createdAt: now,
          lastAttemptAt: now,
        });
      }
      return true;
    },
    []
  );

  const sendSpatialPing = useCallback(
    (targetNodeId: string | "all", x: number, y: number, label?: string): boolean => {
      const pingId = `ping_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const cleanX = Math.max(0, Math.min(1, x));
      const cleanY = Math.max(0, Math.min(1, y));
      const pingLabel = label || "Точка интереса";

      const localPing: SpatialPingEvent = {
        id: pingId,
        peerId: nodeIdRef.current,
        peerName: deviceNameRef.current,
        x: cleanX,
        y: cleanY,
        label: pingLabel,
        createdAt: Date.now(),
      };
      setSpatialPings((prev) => [...prev.slice(-12), localPing]);

      const p2pPayload = JSON.stringify({
        type: "p2p:spatial-ping",
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        x: cleanX,
        y: cleanY,
        label: pingLabel,
        ts: Date.now(),
      });

      if (targetNodeId === "all") {
        for (const [, dc] of rtcDataChannelsRef.current.entries()) {
          if (dc.readyState === "open") {
            try {
              dc.send(p2pPayload);
            } catch {
              // ignore
            }
          }
        }
      } else {
        const dc = rtcDataChannelsRef.current.get(targetNodeId);
        if (dc && dc.readyState === "open") {
          try {
            dc.send(p2pPayload);
          } catch {
            // ignore
          }
        }
      }

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "mesh:command",
            command: "spatial-ping",
            targetNodeId,
            args: { x: cleanX, y: cleanY, label: pingLabel },
          })
        );
      }
      return true;
    },
    []
  );

  const requestPeerStream = useCallback((targetNodeId: string) => {
    if (!targetNodeId || targetNodeId.endsWith("_cam2")) return;
    if (peerAcceptanceRef.current[targetNodeId] !== "accepted") {
      const nextMap = { ...peerAcceptanceRef.current, [targetNodeId]: "accepted" as const };
      peerAcceptanceRef.current = nextMap;
      setPeerAcceptance(nextMap);
    }

    // Enforce device video-decoder budget (keep accepted telemetry, pause excess remote video subscriptions)
    const maxStreams = deviceProfileRef.current?.maxRemoteVideoStreams ?? 4;
    const prevOrder = subscribedVideoOrderRef.current.filter((id) => id !== targetNodeId);
    prevOrder.push(targetNodeId);
    while (prevOrder.length > maxStreams) {
      const oldestId = prevOrder.shift();
      if (!oldestId || oldestId === targetNodeId) continue;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(
            JSON.stringify({
              type: "mesh:stream-sub",
              targetNodeId: oldestId,
              subscribed: false,
            })
          );
        } catch {
          // ignore
        }
      }
      setRemoteStreams((prev) => {
        if (!prev.has(oldestId)) return prev;
        const next = new Map(prev);
        next.delete(oldestId);
        return next;
      });
    }
    subscribedVideoOrderRef.current = prevOrder;

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(
        JSON.stringify({
          type: "mesh:stream-sub",
          targetNodeId,
          subscribed: true,
        })
      );
    } catch {
      // ignore
    }
    const existingPc = rtcPeersRef.current.get(targetNodeId);
    if (!existingPc || existingPc.connectionState === "failed" || existingPc.connectionState === "closed") {
      if (nodeIdRef.current < targetNodeId) {
        void initiateRtcOfferRef.current(targetNodeId, { forceRecreate: true });
        return;
      }
    } else {
      for (const receiver of existingPc.getReceivers()) {
        if (receiver.track && receiver.track.kind === "video") {
          receiver.track.enabled = true;
        }
      }
      const stream = existingPc
        .getReceivers()
        .map((r) => r.track)
        .filter((t): t is MediaStreamTrack => Boolean(t && t.kind === "video"));
      if (stream.length > 0) {
        setRemoteStreams((prev) => {
          const next = new Map(prev);
          next.set(targetNodeId, new MediaStream(stream));
          return next;
        });
      }
    }
    try {
      ws.send(
        JSON.stringify({
          type: "mesh:rtc-request",
          targetNodeId,
        })
      );
    } catch {
      // ignore
    }
    if (existingPc && existingPc.connectionState === "connected") {
      void initiateRtcOfferRef.current(targetNodeId, { iceRestart: false });
    }
  }, []);

  const acceptDevicePrompt = useCallback(
    (promptId: string): string | null => {
      const found = pendingPrompts.find((p) => p.id === promptId);
      setPendingPrompts((prev) => prev.filter((p) => p.id !== promptId));

      if (found?.kind === "local-camera" && found.cameraDeviceId) {
        onAcceptLocalCameraRef.current?.(found.cameraDeviceId, found.name);
        pushActivity("p2p", `Подключена камера: ${found.name}`);
        return null;
      }

      const targetNodeId = found?.nodeId || promptId;
      const nextMap: Record<string, PeerAcceptanceState> = {
        ...peerAcceptanceRef.current,
        [targetNodeId]: "accepted",
      };
      peerAcceptanceRef.current = nextMap;
      setPeerAcceptance(nextMap);

      const peerName =
        found?.name ||
        remoteNodesRef.current.find((n) => n.nodeId === targetNodeId)?.name ||
        "Девайс";
      pushActivity("p2p", `Добавлен девайс: ${peerName}`);
      requestPeerStream(targetNodeId);
      return targetNodeId;
    },
    [pendingPrompts, pushActivity, requestPeerStream]
  );

  const dismissDevicePrompt = useCallback(
    (promptId: string) => {
      const found = pendingPrompts.find((p) => p.id === promptId);
      setPendingPrompts((prev) => prev.filter((p) => p.id !== promptId));
      if (found?.kind === "local-camera") return;

      const targetNodeId = found?.nodeId || promptId;
      const nextMap: Record<string, PeerAcceptanceState> = {
        ...peerAcceptanceRef.current,
        [targetNodeId]: "dismissed",
      };
      peerAcceptanceRef.current = nextMap;
      setPeerAcceptance(nextMap);

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:stream-sub",
              targetNodeId,
              subscribed: false,
            })
          );
        } catch {
          // ignore
        }
      }
      setRemoteStreams((prev) => {
        if (!prev.has(targetNodeId)) return prev;
        const next = new Map(prev);
        next.delete(targetNodeId);
        return next;
      });
      if (!outboundWatchersRef.current.has(targetNodeId)) {
        closeRtcPeerRef.current(targetNodeId, false);
      } else {
        const pc = rtcPeersRef.current.get(targetNodeId);
        if (pc) attachLocalStreamToPeerRef.current(pc, targetNodeId);
      }
    },
    [pendingPrompts]
  );

  const removeAcceptedPeer = useCallback((targetNodeId: string) => {
    const nextMap: Record<string, PeerAcceptanceState> = {
      ...peerAcceptanceRef.current,
      [targetNodeId]: "dismissed",
    };
    peerAcceptanceRef.current = nextMap;
    setPeerAcceptance(nextMap);
    const peerName =
      remoteNodesRef.current.find((n) => n.nodeId === targetNodeId)?.name || "Узел";
    pushActivity("p2p", `Отключён поток: ${peerName}`);

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: "mesh:stream-sub",
            targetNodeId,
            subscribed: false,
          })
        );
      } catch {
        // ignore
      }
    }
    setRemoteStreams((prev) => {
      if (!prev.has(targetNodeId)) return prev;
      const next = new Map(prev);
      next.delete(targetNodeId);
      return next;
    });
    if (!outboundWatchersRef.current.has(targetNodeId)) {
      closeRtcPeerRef.current(targetNodeId, false);
    } else {
      const pc = rtcPeersRef.current.get(targetNodeId);
      if (pc) attachLocalStreamToPeerRef.current(pc, targetNodeId);
    }
  }, [pushActivity]);

  const acceptAllPendingPrompts = useCallback((): string | null => {
    let firstNodeId: string | null = null;
    for (const p of pendingPrompts) {
      const res = acceptDevicePrompt(p.id);
      if (!firstNodeId && res) firstNodeId = res;
    }
    return firstNodeId;
  }, [acceptDevicePrompt, pendingPrompts]);

  const dismissAllPendingPrompts = useCallback(() => {
    for (const p of pendingPrompts) {
      dismissDevicePrompt(p.id);
    }
  }, [dismissDevicePrompt, pendingPrompts]);

  const broadcastKnowledge = useCallback((knowledge: RemoteKnowledgePayload) => {
    if (!knowledge || typeof knowledge !== "object") return;
    const p2pPayload = JSON.stringify({
      type: "p2p:knowledge",
      fromNodeId: nodeIdRef.current,
      fromName: deviceNameRef.current,
      knowledge,
      ts: Date.now(),
    });
    sendDataChannelSafe("all", p2pPayload);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(
          JSON.stringify({
            type: "mesh:knowledge",
            knowledge,
          })
        );
      } catch {
        // ignore
      }
    }
  }, [sendDataChannelSafe]);

  const sendSwarmDrop = useCallback(
    (opts: {
      kind: SwarmDropKind;
      targetNodeId?: string | "all";
      text?: string;
      url?: string;
      imageJpg?: string;
    }): SwarmDrop | null => {
      const targetNodeId = opts.targetNodeId || "all";
      const text = opts.text?.trim().slice(0, 600);
      const url = opts.url?.trim().slice(0, 400);
      const imageJpg = opts.imageJpg;
      if (!text && !url && !imageJpg) return null;

      const seq = seqCounterRef.current++;
      const drop: SwarmDrop = {
        id: `drop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        seq,
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        targetNodeId,
        kind: opts.kind,
        text,
        url,
        imageJpg,
        ts: Date.now(),
      };
      markEventSeen(drop.id);
      setDrops((prev) => [drop, ...prev].slice(0, 40));
      pushActivity("drop", `Отправлен дроп (${drop.kind})`, text || url || "Снимок кадра");

      const p2pSent = sendDataChannelSafe(
        targetNodeId,
        JSON.stringify({
          type: "p2p:drop",
          ...drop,
        })
      );
      const ws = wsRef.current;
      let wsSent = false;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:drop",
              id: drop.id,
              seq: drop.seq,
              targetNodeId,
              kind: drop.kind,
              text: drop.text,
              url: drop.url,
              imageJpg: drop.imageJpg,
            })
          );
          wsSent = true;
        } catch {
          // ignore
        }
      }
      if (!p2pSent && !wsSent) {
        const nextQueue = enqueueOutbox("mesh-drop", {
          id: drop.id,
          seq: drop.seq,
          targetNodeId,
          kind: drop.kind,
          text: drop.text,
          url: drop.url,
          imageJpg: drop.imageJpg,
        }, drop.id);
        setOutboxCount(nextQueue.length);
      }
      return drop;
    },
    [markEventSeen, pushActivity, sendDataChannelSafe]
  );

  // Automatically select highest-headroom compute peer in the room for heavy tasks
  const bestComputePeer = useMemo(() => {
    let best: MeshNodeTelemetry | null = null;
    let bestScore = -1;
    for (const node of remoteNodes) {
      const sc = scoreMeshComputePeer(node);
      if (sc > bestScore) {
        bestScore = sc;
        best = node;
      }
    }
    return bestScore >= 40 ? best : null;
  }, [remoteNodes]);
  const bestComputePeerRef = useRef<MeshNodeTelemetry | null>(bestComputePeer);
  bestComputePeerRef.current = bestComputePeer;

  const dispatchSwarmTask = useCallback(
    (opts: {
      kind: SwarmTaskKind;
      targetNodeId?: string | "all";
      query?: string;
      imageJpg?: string;
    }): SwarmTask => {
      // When "all" is selected for heavy compute/AI tasks, auto-route to the highest-scoring node instead of overloading weaker peers
      let targetNodeId = opts.targetNodeId || "all";
      if (targetNodeId === "all" && opts.kind === "ai-detect" && bestComputePeerRef.current) {
        targetNodeId = bestComputePeerRef.current.nodeId;
      }
      const now = Date.now();
      const task: SwarmTask = {
        id: `task_${now}_${Math.random().toString(36).slice(2, 6)}`,
        fromNodeId: nodeIdRef.current,
        fromName: deviceNameRef.current,
        targetNodeId,
        kind: opts.kind,
        query: opts.query?.trim().slice(0, 240),
        imageJpg: opts.imageJpg,
        status: "queued",
        createdAtMs: now,
        updatedAtMs: now,
      };
      markEventSeen(`task_${task.id}`);
      setTasks((prev) => [task, ...prev].slice(0, 30));
      pushActivity("task", `Запущена задача: ${task.kind}`, task.query);

      const p2pSent = sendDataChannelSafe(
        targetNodeId,
        JSON.stringify({
          type: "p2p:task",
          ...task,
          ts: now,
        })
      );
      const ws = wsRef.current;
      let wsSent = false;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:task",
              id: task.id,
              targetNodeId,
              kind: task.kind,
              query: task.query,
              imageJpg: task.imageJpg,
            })
          );
          wsSent = true;
        } catch {
          // ignore
        }
      }
      if (!p2pSent && !wsSent) {
        const nextQueue = enqueueOutbox(
          "mesh-task",
          {
            id: task.id,
            targetNodeId,
            kind: task.kind,
            query: task.query,
            imageJpg: task.imageJpg,
          },
          task.id
        );
        setOutboxCount(nextQueue.length);
      }
      return task;
    },
    [markEventSeen, pushActivity, sendDataChannelSafe]
  );

  // Offload raw vision detection frame from a low-power/throttled device to a stronger swarm compute node
  const offloadVisionDetect = useCallback(
    async (
      base64Image: string
    ): Promise<{ scene?: string; objects?: unknown[]; faces?: unknown[] } | null> => {
      if (!swarmAutoOffloadRef.current || !enabled) return null;
      const target = bestComputePeerRef.current;
      const localPower = deviceProfileRef.current?.powerScore ?? 60;
      const targetPower = target?.capabilities?.powerScore ?? (target?.computeScore || 0);
      if (!target || targetPower <= localPower + 8) return null;

      const ws = wsRef.current;
      const dc = rtcDataChannelsRef.current.get(target.nodeId);
      const canSend =
        (dc && dc.readyState === "open") || (ws && ws.readyState === WebSocket.OPEN);
      if (!canSend) return null;

      const imageJpg = `data:image/jpeg;base64,${base64Image}`;
      if (imageJpg.length > 82_000) return null;

      const taskId = `off_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      markEventSeen(`task_${taskId}`);

      return new Promise((resolve) => {
        const timeout = window.setTimeout(() => {
          offloadedVisionWaitersRef.current.delete(taskId);
          resolve(null);
        }, 4200);

        offloadedVisionWaitersRef.current.set(taskId, (resultText, status) => {
          window.clearTimeout(timeout);
          if (status !== "done" || !resultText) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(resultText) as {
              scene?: string;
              objects?: unknown[];
              faces?: unknown[];
            };
            resolve(parsed);
          } catch {
            resolve(null);
          }
        });

        const payloadP2p = JSON.stringify({
          type: "p2p:task",
          id: taskId,
          fromNodeId: nodeIdRef.current,
          fromName: deviceNameRef.current,
          targetNodeId: target.nodeId,
          kind: "ai-detect",
          query: "__VISION_OFFLOAD__",
          imageJpg,
          ts: Date.now(),
        });
        const sentP2p = sendDataChannelSafe(target.nodeId, payloadP2p);
        if (!sentP2p && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(
              JSON.stringify({
                type: "mesh:task",
                id: taskId,
                targetNodeId: target.nodeId,
                kind: "ai-detect",
                query: "__VISION_OFFLOAD__",
                imageJpg,
              })
            );
          } catch {
            offloadedVisionWaitersRef.current.delete(taskId);
            window.clearTimeout(timeout);
            resolve(null);
          }
        }
      });
    },
    [enabled, markEventSeen, sendDataChannelSafe]
  );

  const sendLocatePing = useCallback(
    (targetNodeId: string | "all") => {
      const id = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      markEventSeen(id);
      pushActivity("locate", "Отправлен сигнал поиска устройства");
      sendDataChannelSafe(
        targetNodeId,
        JSON.stringify({
          type: "p2p:locate",
          id,
          fromNodeId: nodeIdRef.current,
          fromName: deviceNameRef.current,
          ts: Date.now(),
        })
      );
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:command",
              id,
              command: "locate",
              targetNodeId,
            })
          );
        } catch {
          // ignore
        }
      }
    },
    [markEventSeen, pushActivity, sendDataChannelSafe]
  );

  const broadcastMemorySync = useCallback(
    (bundle: MemorySyncBundle) => {
      if (!swarmSyncMemoryRef.current) return;
      const msgId = bundle.msgId || `ms_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const fullBundle: MemorySyncBundle = { ...bundle, msgId, ts: Date.now() };
      markEventSeen(msgId);
      const p2pSent = sendDataChannelSafe(
        "all",
        JSON.stringify({
          type: "p2p:memory-sync",
          fromNodeId: nodeIdRef.current,
          fromName: deviceNameRef.current,
          bundle: fullBundle,
          ts: fullBundle.ts,
        })
      );
      const ws = wsRef.current;
      let wsSent = false;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:memory-sync",
              bundle: fullBundle,
            })
          );
          wsSent = true;
        } catch {
          // ignore
        }
      }
      if (!p2pSent && !wsSent) {
        const nextQueue = enqueueOutbox("memory-sync", { bundle: fullBundle }, msgId);
        setOutboxCount(nextQueue.length);
      }
    },
    [markEventSeen, sendDataChannelSafe]
  );

  const runCrossCameraSearch = useCallback(
    (query: string) => {
      const clean = query.trim().slice(0, 160);
      if (!clean) return;
      const searchId = `cs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      activeSearchIdRef.current = searchId;
      markEventSeen(`cs_${searchId}`);
      setCrossSearchPending(true);

      // Immediate local hit check
      const q = clean.toLowerCase();
      const { entities } = buildLocalEntities();
      const localMatches = entities.filter((e) => {
        const hay = `${e.label} ${e.matchedName || ""} ${e.action || ""}`.toLowerCase();
        return q.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
      });
      const initialHits: SwarmCrossSearchHit[] = [];
      if (localMatches.length > 0 || sceneRef.current.toLowerCase().includes(q)) {
        const snap = capturePrimaryRef.current({ maxDim: 288, quality: 0.45 });
        initialHits.push({
          nodeId: nodeIdRef.current,
          nodeName: `${deviceNameRef.current} (это устройство)`,
          matchText:
            localMatches.length > 0
              ? localMatches.map((e) => e.matchedName || e.label).join(", ")
              : sceneRef.current.slice(0, 140),
          imageJpg:
            snap && snap.data.length <= 48_000 ? `data:image/jpeg;base64,${snap.data}` : undefined,
          entities: localMatches.slice(0, 4),
          ts: Date.now(),
        });
      }
      // Also match already cached remote node telemetry immediately
      for (const remote of remoteNodesRef.current) {
        const rMatches = remote.entities.filter((e) => {
          const hay = `${e.label} ${e.matchedName || ""} ${e.action || ""}`.toLowerCase();
          return q.split(/\s+/).some((w) => w.length >= 2 && hay.includes(w));
        });
        if (rMatches.length > 0 || remote.scene.toLowerCase().includes(q)) {
          initialHits.push({
            nodeId: remote.nodeId,
            nodeName: remote.name,
            matchText:
              rMatches.length > 0
                ? rMatches.map((e) => e.matchedName || e.label).join(", ")
                : remote.scene.slice(0, 140),
            imageJpg: remote.previewJpg,
            entities: rMatches.slice(0, 4),
            ts: remote.updatedAtMs,
          });
        }
      }
      setCrossSearchHits(initialHits);

      sendDataChannelSafe(
        "all",
        JSON.stringify({
          type: "p2p:cross-search",
          searchId,
          fromNodeId: nodeIdRef.current,
          query: clean,
        })
      );
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "mesh:cross-search",
              searchId,
              query: clean,
            })
          );
        } catch {
          // ignore
        }
      }
      window.setTimeout(() => {
        if (activeSearchIdRef.current === searchId) {
          setCrossSearchPending(false);
        }
      }, 2800);
    },
    [buildLocalEntities, markEventSeen, sendDataChannelSafe]
  );

  const drainOfflineOutboxRef = useRef<(() => void) | null>(null);
  drainOfflineOutboxRef.current = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const queued = peekOutbox();
    if (queued.length === 0) {
      setOutboxCount(0);
      return;
    }
    const sentIds: string[] = [];
    const failedIds: string[] = [];
    for (const item of queued) {
      try {
        if (item.kind === "mesh-drop") {
          ws.send(JSON.stringify({ type: "mesh:drop", ...item.payload }));
          sentIds.push(item.id);
        } else if (item.kind === "mesh-task") {
          ws.send(JSON.stringify({ type: "mesh:task", ...item.payload }));
          sentIds.push(item.id);
        } else if (item.kind === "memory-sync") {
          ws.send(JSON.stringify({ type: "mesh:memory-sync", ...item.payload }));
          sentIds.push(item.id);
        } else if (item.kind === "spatial-ping") {
          ws.send(JSON.stringify({ type: "mesh:command", command: "spatial-ping", ...item.payload }));
          sentIds.push(item.id);
        } else if (item.kind === "mesh-message") {
          ws.send(JSON.stringify({ type: "mesh:message", ...item.payload }));
          sentIds.push(item.id);
        } else {
          sentIds.push(item.id);
        }
      } catch {
        failedIds.push(item.id);
      }
    }
    if (sentIds.length > 0) {
      const remaining = removeOutboxItems(sentIds);
      setOutboxCount(remaining.length);
      pushActivity("p2p", `Отправлено из офлайн-очереди: ${sentIds.length}`);
    }
    if (failedIds.length > 0) {
      markOutboxAttempts(failedIds);
    }
  };

  useEffect(() => {
    const onOnline = () => {
      drainOfflineOutboxRef.current?.();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, []);

  const isLocalLeader =
    leaderNodeId === nodeIdRef.current || (!leaderNodeId && externalNodes.length === 0);

  return {
    nodeId: nodeIdRef.current,
    connected,
    meshPingMs,
    meshError,
    externalNodes,
    allRoomPeers: remoteNodes,
    peerAcceptance,
    pendingPrompts,
    remoteStreams,
    customStreams,
    availableCameras,
    secondaryStream,
    secondaryError,
    effectiveViewerBearingDeg,
    fusedContextSummary,
    p2pStats,
    spatialPings,
    discoveredRooms,
    lanAddresses,
    isDiscoveringStreams,
    leaderNodeId,
    isLocalLeader,
    bestComputePeer,
    drops,
    tasks,
    activityLog,
    crossSearchHits,
    crossSearchPending,
    outboxCount,
    lobbyState,
    localStreamStatus,
    localStreamSlot,
    localQueuePosition,
    discoverNetworkStreams,
    refreshCameras,
    recenterCompass,
    sendRemoteOptics,
    sendMeshMessage,
    sendSpatialPing,
    requestPeerStream,
    acceptDevicePrompt,
    dismissDevicePrompt,
    acceptAllPendingPrompts,
    dismissAllPendingPrompts,
    removeAcceptedPeer,
    broadcastKnowledge,
    sendSwarmDrop,
    dispatchSwarmTask,
    offloadVisionDetect,
    sendLocatePing,
    broadcastMemorySync,
    runCrossCameraSearch,
    clearCrossSearchHits: useCallback(() => setCrossSearchHits([]), []),
  };
}
