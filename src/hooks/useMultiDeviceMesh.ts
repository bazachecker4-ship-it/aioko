import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FastObjectTracker } from "../lib/fastObjectTracker";
import { getTabSessionId } from "../lib/sessionIdentity";
import type { CapturedFrame } from "./useCameraStream";
import type { PeopleRosterHint } from "./useSpatialVision";
import type {
  CameraDeviceOption,
  IncomingMeshMessage,
  MeshNodeRole,
  MeshNodeTelemetry,
  P2pPeerStatus,
  RemoteOpticsPatch,
  RemoteTrackedEntity,
  SpatialPingEvent,
} from "../types";

export interface DiscoveredMeshRoom {
  roomId: string;
  peerCount: number;
  cameraCount: number;
  hasVideo: boolean;
  peersPreview: Array<{ name: string; role: MeshNodeRole; hasVideo: boolean }>;
  updatedAtMs: number;
  source?: "network" | "local-tab";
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
  onNotice?: (text: string, kind?: "system" | "person" | "error") => void;
  onRemoteOpticsCommand?: (patch: RemoteOpticsPatch, fromName: string) => void;
  onIncomingMessage?: (msg: IncomingMeshMessage) => void;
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
  onNotice,
  onRemoteOpticsCommand,
  onIncomingMessage,
}: UseMultiDeviceMeshOptions) {
  const nodeIdRef = useRef<string>(getTabNodeId());
  const [connected, setConnected] = useState(false);
  const [meshPingMs, setMeshPingMs] = useState<number | null>(null);
  const [meshError, setMeshError] = useState<string | null>(null);
  const [remoteNodes, setRemoteNodes] = useState<MeshNodeTelemetry[]>([]);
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
  const forceWsReconnectRef = useRef<(() => void) | null>(null);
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
  const prevAlertKeysRef = useRef<Set<string>>(new Set());
  const prevPeersRef = useRef<Map<string, string>>(new Map());
  const hasInitialMeshSyncRef = useRef(false);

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
          if (!prevSet.has(cam.deviceId)) {
            onNoticeRef.current?.(`найдена камера: ${cam.label}`, "system");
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
        };
        if (Array.isArray(json.lanAddresses)) {
          setLanAddresses(json.lanAddresses);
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
    []
  );

  useEffect(() => {
    void discoverNetworkStreams(true);
    const onOnline = () => void discoverNetworkStreams(true);
    window.addEventListener("online", onOnline);
    const scanMs = enabled && remoteNodesRef.current.length === 0 ? 7500 : 14_000;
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
        role: msg.role === "sensor" ? "sensor" : "viewer",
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
      params.degradationPreference = "maintain-framerate";
      params.encodings[0].maxBitrate = 1_800_000;
      params.encodings[0].maxFramerate = 60;
      void sender.setParameters(params).catch(() => {
        try {
          const fallbackParams = sender.getParameters();
          if (!fallbackParams.encodings || fallbackParams.encodings.length === 0) {
            fallbackParams.encodings = [{}];
          }
          fallbackParams.encodings[0].maxBitrate = 1_500_000;
          fallbackParams.encodings[0].maxFramerate = 60;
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

          if (data.type === "p2p:spatial-ping") {
            const pingId = `ping_${Math.random().toString(36).slice(2, 9)}`;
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
    [buildLocalEntities, clearRtcMetaTimers, flushPendingMessages, getRtcMeta]
  );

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
    (pc: RTCPeerConnection) => {
      const vTrack =
        sharePreviewRef.current && primaryStreamRef.current
          ? primaryStreamRef.current.getVideoTracks()[0] ?? null
          : null;
      const transceivers = pc.getTransceivers();
      const videoTr = transceivers.find(
        (t) =>
          t.sender?.track?.kind === "video" || t.receiver?.track?.kind === "video"
      );

      if (vTrack && primaryStreamRef.current) {
        if (videoTr?.sender) {
          videoTr.direction = "sendrecv";
          void videoTr.sender.replaceTrack(vTrack).catch(() => {});
          applyVideoSenderLimits(videoTr.sender);
        } else {
          const sender = pc.addTrack(vTrack, primaryStreamRef.current);
          applyVideoSenderLimits(sender);
        }
      } else if (videoTr?.sender) {
        videoTr.direction = "sendrecv";
        void videoTr.sender.replaceTrack(null).catch(() => {});
      } else if (transceivers.length === 0) {
        pc.addTransceiver("video", { direction: "sendrecv" });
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

      attachLocalStreamToPeer(pc);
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
            batteryPct: batteryRef.current.pct,
            charging: batteryRef.current.charging,
            hasSecondaryCam: Boolean(secondaryDeviceIdRef.current),
          })
        );
      };

      const pushFastFrame = (force = false) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (!sharePreviewRef.current || document.hidden) return;
        // Skip JPEG uploads when nobody else is in the room to avoid competing with /live voice bandwidth
        if (!force && !hasRemotePeersRef.current) return;
        // Skip fast frame push if WebSocket outbound buffer is congested
        if (ws.bufferedAmount > 24_000) return;
        const now = Date.now();
        const hasUnconnectedPeer = remoteNodesRef.current.some((n) => {
          if (n.nodeId.endsWith("_cam2")) return false;
          const pc = rtcPeersRef.current.get(n.nodeId);
          return !pc || pc.connectionState !== "connected";
        });
        const minInterval = hasRemotePeersRef.current && hasUnconnectedPeer ? 250 : 2500;
        if (!force && now - lastPreviewAt < minInterval) {
          return;
        }
        const frame = capturePrimaryRef.current({ maxDim: 384, quality: 0.58 });
        if (!frame || frame.data.length > 120_000) return;
        const fSig = `${frame.data.length}:${frame.data.slice(48, 88)}`;
        if (!force && fSig === lastFrameSig && now - lastPreviewAt < 2500) return;
        lastFrameSig = fSig;
        lastPreviewAt = now;
        ws.send(
          JSON.stringify({
            type: "mesh:frame",
            previewJpg: `data:image/jpeg;base64,${frame.data}`,
          })
        );
      };

      const pushTelemetry = (force = false) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const { entities, facesCount } = buildLocalEntities();
        const now = Date.now();
        let previewJpg: string | undefined;
        if (sharePreviewRef.current && (lastPreviewAt === 0 || now - lastPreviewAt >= 3000)) {
          const frame = capturePrimaryRef.current({ maxDim: 384, quality: 0.58 });
          if (frame && frame.data.length <= 120_000) {
            previewJpg = `data:image/jpeg;base64,${frame.data}`;
            lastPreviewAt = now;
          }
        }
        const curName = deviceNameRef.current || "Узел";
        const curRole = roleRef.current;
        const curBearing = bearingDegRef.current;
        const curShare = sharePreviewRef.current;
        const curSec = Boolean(secondaryDeviceIdRef.current);
        const sig = `${sceneRef.current}|${facesCount}|${entities
          .map(
            (e) =>
              `${e.label}:${e.action || ""}:${Math.round((e.cx ?? 0) * 16)},${Math.round(
                (e.cy ?? 0) * 16
              )}`
          )
          .join(",")}|${curBearing}|${curName}|${curRole}|${curShare}|${curSec}`;
        if (!force && sig === lastSentSig && !previewJpg) return;
        lastSentSig = sig;

        ws.send(
          JSON.stringify({
            type: "mesh:update",
            name: curName,
            role: curRole,
            bearingDeg: curBearing,
            scene: sceneRef.current,
            entities,
            facesCount,
            batteryPct: batteryRef.current.pct,
            charging: batteryRef.current.charging,
            hasSecondaryCam: curSec,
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
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "mesh:ping", ts: performance.now() }));
          }
        }, 5000);
        pushTimer = window.setInterval(() => {
          pushTelemetry(false);
        }, 900);
        // Fast ~5 FPS (200ms) fallback JPEG relay + AI multi-camera snapshots
        frameTimer = window.setInterval(() => {
          pushFastFrame(false);
        }, 200);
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
          };
          if (msg.type === "mesh:pong" && typeof msg.ts === "number") {
            setMeshPingMs(Math.max(0, Math.round(performance.now() - msg.ts)));
            return;
          }
          if (msg.type === "mesh:error" && msg.message) {
            setMeshError(msg.message);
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
          if (msg.type === "mesh:spatial-ping") {
            const pingMsg = msg as {
              fromNodeId?: string;
              fromName?: string;
              x?: number;
              y?: number;
              label?: string;
            };
            const pingId = `ping_${Math.random().toString(36).slice(2, 9)}`;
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

          // WebRTC Signaling: Polite-Peer Offer / Answer / ICE / Stream Request
          if (msg.type === "mesh:rtc-request" && typeof msg.fromNodeId === "string") {
            const existingPc = rtcPeersRef.current.get(msg.fromNodeId);
            const needForce =
              !existingPc ||
              existingPc.connectionState === "failed" ||
              existingPc.connectionState === "closed";
            void initiateRtcOfferRef.current(msg.fromNodeId, {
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
              attachLocalStreamToPeerRef.current(pc);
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

            // Close stale WebRTC peers and initiate live WebRTC stream with new peers
            for (const existingPeerId of Array.from(rtcPeersRef.current.keys())) {
              if (!nextPeers.has(existingPeerId)) {
                closeRtcPeerRef.current(existingPeerId, false);
              }
            }
            for (const n of others) {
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
              if (others.length > 0) {
                onNoticeRef.current?.(
                  `в сети (${others.length}): ${others
                    .slice(0, 3)
                    .map((n) => n.name)
                    .join(", ")}`,
                  "system"
                );
              }
            } else {
              for (const n of others) {
                if (!prevPeersRef.current.has(n.nodeId)) {
                  onNoticeRef.current?.(`+ в сети: ${n.name}`, "system");
                }
              }
              for (const [oldId, oldName] of prevPeersRef.current.entries()) {
                if (!nextPeers.has(oldId)) {
                  onNoticeRef.current?.(`− вышел: ${oldName}`, "system");
                }
              }
            }
            prevPeersRef.current = nextPeers;

            // Surface subtle proactive awareness notices when an outside camera detects someone
            for (const node of others) {
              const personEnt = node.entities.find(
                (e) => e.kind === "person" || Boolean(e.matchedName)
              );
              if (personEnt) {
                const key = `${node.nodeId}:${personEnt.matchedName || personEnt.label}`;
                if (!prevAlertKeysRef.current.has(key)) {
                  prevAlertKeysRef.current.add(key);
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

    forceWsReconnectRef.current = () => {
      if (cancelled) return;
      const cur = wsRef.current;
      if (!cur || cur.readyState === WebSocket.CLOSED || cur.readyState === WebSocket.CLOSING) {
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

  // Keep outgoing WebRTC video track synced if local camera switches or preview toggle changes
  useEffect(() => {
    const vTrack = sharePreview && primaryStream ? primaryStream.getVideoTracks()[0] ?? null : null;
    for (const [peerId, pc] of rtcPeersRef.current.entries()) {
      const videoTr = pc
        .getTransceivers()
        .find((t) => t.sender?.track?.kind === "video" || t.receiver?.track?.kind === "video");
      if (videoTr?.sender) {
        const hadSenderTrack = Boolean(videoTr.sender.track);
        const dirWasRecv = videoTr.direction !== "sendrecv";
        videoTr.direction = "sendrecv";
        void videoTr.sender.replaceTrack(vTrack).catch(() => {});
        if (vTrack) {
          applyVideoSenderLimits(videoTr.sender);
          if ((!hadSenderTrack || dirWasRecv) && wsRef.current?.readyState === WebSocket.OPEN) {
            void initiateRtcOfferRef.current(peerId, false);
          }
        }
      } else if (vTrack && primaryStream && wsRef.current?.readyState === WebSocket.OPEN) {
        void initiateRtcOfferRef.current(peerId, false);
      }
    }
  }, [primaryStream, sharePreview, applyVideoSenderLimits]);

  // WebRTC & message delivery watchdog: auto-heals stalled connections, DataChannels, and asymmetric peer setups
  useEffect(() => {
    if (!enabled) return;
    const watchdog = window.setInterval(() => {
      if (document.hidden) return;
      const ws = wsRef.current;
      const now = Date.now();

      for (const node of remoteNodesRef.current) {
        if (node.nodeId.endsWith("_cam2")) continue;
        const peerId = node.nodeId;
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

  // Network online & tab visibility recovery: immediately rebuild WebSocket + WebRTC links
  useEffect(() => {
    if (!enabled) return;
    const recoverConnections = () => {
      if (document.hidden) return;
      forceWsReconnectRef.current?.();
      flushPendingMessages();

      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;

      for (const node of remoteNodesRef.current) {
        if (node.nodeId.endsWith("_cam2")) continue;
        const peerId = node.nodeId;
        const pc = rtcPeersRef.current.get(peerId);
        const dc = rtcDataChannelsRef.current.get(peerId);
        if (!pc || pc.connectionState !== "connected" || dc?.readyState !== "open") {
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

    window.addEventListener("online", recoverConnections);
    document.addEventListener("visibilitychange", recoverConnections);
    return () => {
      window.removeEventListener("online", recoverConnections);
      document.removeEventListener("visibilitychange", recoverConnections);
    };
  }, [enabled, flushPendingMessages, getRtcMeta]);

  // Push immediate delta updates when local identity/orientation/camera-share settings change
  useEffect(() => {
    pushNowRef.current?.(true);
  }, [deviceName, role, bearingDeg, sharePreview, secondaryDeviceId]);

  // High-frequency P2P WebRTC DataChannel synchronization (~15 Hz)
  // Streams bounding boxes, object labels, faces, and gyro compass bearing directly
  // between devices without touching the server!
  useEffect(() => {
    if (!enabled) return;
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
        if (dc.readyState === "open" && dc.bufferedAmount < 65536) {
          try {
            dc.send(payload);
          } catch {
            // ignore
          }
        }
      }
    }, 66); // ~15 Hz ultra-low latency updates

    return () => window.clearInterval(interval);
  }, [enabled, buildLocalEntities]);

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

  // Combine all remote nodes + local secondary hardware camera into unified external nodes
  const externalNodes = useMemo(() => {
    const combined: MeshNodeTelemetry[] = [...remoteNodes];
    if (secondaryNode) {
      combined.unshift(secondaryNode);
    }
    return combined;
  }, [remoteNodes, secondaryNode]);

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
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const existingPc = rtcPeersRef.current.get(targetNodeId);
    if (!existingPc || existingPc.connectionState === "failed" || existingPc.connectionState === "closed") {
      if (nodeIdRef.current < targetNodeId) {
        void initiateRtcOfferRef.current(targetNodeId, { forceRecreate: true });
        return;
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

  return {
    nodeId: nodeIdRef.current,
    connected,
    meshPingMs,
    meshError,
    externalNodes,
    remoteStreams,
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
    discoverNetworkStreams,
    refreshCameras,
    recenterCompass,
    sendRemoteOptics,
    sendMeshMessage,
    sendSpatialPing,
    requestPeerStream,
  };
}
