import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import {
  Activity,
  Bluetooth,
  Compass,
  Glasses,
  HardDrive,
  Layers,
  LayoutGrid,
  MapPin,
  Maximize,
  Minimize,
  Mic,
  MicOff,
  Radar,
  Radio,
  ScanEye,
  Search,
  SlidersHorizontal,
  Square,
  SwitchCamera,
  Users,
  Vibrate,
  Video,
  VideoOff,
  X,
  Zap,
} from "lucide-react";
import {
  signInWithGoogle,
  signOutAccount,
  subscribeAuthState,
  testFirestoreConnection,
} from "./lib/firebase";
import {
  buildMemorySnapshot,
  clampStr,
  createOrUpdateMemoryRemote,
  createOrUpdatePersonRemote,
  deleteMemoryRemote,
  deletePersonRemote,
  ensureUserProfile,
  loadLocalMemories,
  loadLocalPeople,
  makeSafeId,
  replacePersonRemote,
  sanitizeCategory,
  sanitizeTags,
  saveLocalMemories,
  saveLocalPeople,
  subscribeMemories,
  subscribePeople,
} from "./lib/memoryStore";
import {
  clearVolatileLocalCaches,
  estimateLocalCacheSizeKb,
  loadLocalLabelAliases,
  loadLocalMeshRoomsCache,
  loadLocalSpatialCache,
  loadMemoryTombstones,
  mergeMemoryTombstones,
  mergeRemoteLabelAliases,
  normalizeAliasKey,
  recordMemoryTombstone,
  removeLocalLabelAlias,
  saveLocalLabelAlias,
  saveLocalMeshRoomsCache,
  type LabelAliasEntry,
} from "./lib/localDataCache";
import { loadSettings, saveSettings } from "./lib/settingsStore";
import { triggerHaptic } from "./lib/haptics";
import { useDeviceAdaptation } from "./hooks/useDeviceAdaptation";
import { useOnlineStatus } from "./hooks/useOnlineStatus";
import { usePWAInstall } from "./hooks/usePWAInstall";
import { useCameraStream } from "./hooks/useCameraStream";
import { useCompassAndSensors } from "./hooks/useCompassAndSensors";
import { useEnvironmentDiscovery } from "./hooks/useEnvironmentDiscovery";
import {
  useLiveAssistant,
  type LiveToolCall,
  type SpatialAnnotationPayload,
} from "./hooks/useLiveAssistant";
import { getTabSessionId } from "./lib/sessionIdentity";
import { useLiveVideoChannel } from "./hooks/useLiveVideoChannel";
import { useSpatialVision, type SpatialTelemetryHint } from "./hooks/useSpatialVision";
import type { FastObjectTracker } from "./lib/fastObjectTracker";
import { useStreamFilterWorkers } from "./hooks/useStreamFilterWorkers";
import {
  describeRelativeDirection,
  useMultiDeviceMesh,
} from "./hooks/useMultiDeviceMesh";
import { useBluetoothDevices } from "./hooks/useBluetoothDevices";
import { HudOverlay } from "./components/HudOverlay";
import { EdgeRadarOverlay } from "./components/EdgeRadarOverlay";
import { StreamFilterOverlay } from "./components/StreamFilterOverlay";
import { VideoPane } from "./components/VideoPane";
import { SensorOnlyViewport } from "./components/SensorOnlyViewport";
import {
  SpatialLabelsLayer,
  type AnchoredRoomPin,
} from "./components/SpatialLabelsLayer";
import { DraggableRemoteVideoWindow } from "./components/DraggableRemoteVideoWindow";
import { RemoteStreamLabelsOverlay } from "./components/RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./components/RemoteVideoView";
import { MobileBottomSheet } from "./components/MobileBottomSheet";
import { PWAInstallButton } from "./components/PWAInstallButton";
import { AssetPreloaderOverlay } from "./components/AssetPreloaderOverlay";
import { useBackgroundPlugins } from "./hooks/useBackgroundPlugins";
import {
  pluginAssetManager,
  type SpatialOntologyEntry,
} from "./lib/pluginAssetManager";
import { systemDiagnostics } from "./lib/systemDiagnostics";

const EmVisionOverlay = lazy(() =>
  import("./components/EmVisionOverlay").then((m) => ({
    default: m.EmVisionOverlay,
  }))
);
const MemoryDrawer = lazy(() =>
  import("./components/MemoryDrawer").then((m) => ({
    default: m.MemoryDrawer,
  }))
);
const MeshHubDrawer = lazy(() =>
  import("./components/MeshHubDrawer").then((m) => ({
    default: m.MeshHubDrawer,
  }))
);
const MeshLobbyModal = lazy(() =>
  import("./components/MeshLobbyModal").then((m) => ({
    default: m.MeshLobbyModal,
  }))
);
const BluetoothDrawer = lazy(() =>
  import("./components/BluetoothDrawer").then((m) => ({
    default: m.BluetoothDrawer,
  }))
);
const OpticsPanel = lazy(() =>
  import("./components/OpticsPanel").then((m) => ({
    default: m.OpticsPanel,
  }))
);
const VoiceSearchModal = lazy(() =>
  import("./components/VoiceSearchModal").then((m) => ({
    default: m.VoiceSearchModal,
  }))
);
const AgentDiagnosticDrawer = lazy(() =>
  import("./components/AgentDiagnosticDrawer").then((m) => ({
    default: m.AgentDiagnosticDrawer,
  }))
);
import type {
  AssistantSettings,
  FactMemory,
  HudNotice,
  IncomingMeshMessage,
  MemoryCategory,
  MemorySyncBundle,
  MemoryTombstone,
  MeshNodeTelemetry,
  PersonMemory,
  RemoteOpticsPatch,
  RemoteTrackedEntity,
  SpatialPin,
  StreamFilterId,
} from "./types";

const ROOM_PINS_KEY = "oko_room_pins_v1";
const MAX_ROOM_PINS = 12;

function loadStoredRoomPins(): AnchoredRoomPin[] {
  try {
    const raw = localStorage.getItem(ROOM_PINS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .slice(0, MAX_ROOM_PINS)
      .filter((p): p is SpatialPin => Boolean(p && typeof p.id === "string" && typeof p.label === "string"))
      .map((p) => ({
        ...p,
        baseCumX: 0,
        baseCumY: 0,
        audioUrl: undefined,
      }));
  } catch {
    return [];
  }
}

function saveStoredRoomPins(pins: AnchoredRoomPin[]): void {
  try {
    const metadata = pins.slice(0, MAX_ROOM_PINS).map((p) => ({
      id: p.id,
      label: p.label,
      transcript: p.transcript,
      x: p.x,
      y: p.y,
      depth: p.depth,
      plane: p.plane,
      tiltX: p.tiltX,
      tiltY: p.tiltY,
      durationSec: p.durationSec,
      createdAtMs: p.createdAtMs,
    }));
    localStorage.setItem(ROOM_PINS_KEY, JSON.stringify(metadata));
  } catch {
    // ignore storage quota errors
  }
}

const DEVICE_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ["iphone", "айфон", "айфону", "айфона", "ios"],
  ["android", "андроид", "андроиду", "samsung", "pixel", "xiaomi"],
  ["пк", "pc", "комп", "компьютер", "mac", "мак", "ноут", "laptop", "desktop"],
  ["ipad", "айпад", "айпаду", "планшет", "tablet"],
];

function findMatchingMeshPeer(
  rawTarget: string,
  nodes: MeshNodeTelemetry[]
): MeshNodeTelemetry | null {
  const q = rawTarget.trim().toLowerCase();
  if (!q) return null;
  const direct = nodes.find(
    (n) => n.nodeId === rawTarget || n.name.toLowerCase().includes(q)
  );
  if (direct) return direct;

  for (const group of DEVICE_ALIAS_GROUPS) {
    if (group.some((alias) => q.includes(alias))) {
      const aliasHit = nodes.find((n) => {
        const nm = n.name.toLowerCase();
        return group.some((alias) => nm.includes(alias));
      });
      if (aliasHit) return aliasHit;
    }
  }

  if (
    nodes.length === 1 &&
    (q.includes("втор") || q.includes("друг") || q.includes("внеш") || q.includes("сосед"))
  ) {
    return nodes[0];
  }
  return null;
}

function playMessageChime(): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.exponentialRampToValueAtTime(780, now + 0.14);
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.29);
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // ignore autoplay restriction if audio context cannot start
  }
}

export default function App() {
  const [settings, setSettings] = useState<AssistantSettings>(() =>
    loadSettings()
  );
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authLoading, setAuthLoading] = useState(false);

  const [people, setPeople] = useState<PersonMemory[]>(() => loadLocalPeople());
  const [memories, setMemories] = useState<FactMemory[]>(() =>
    loadLocalMemories()
  );

  const [notices, setNotices] = useState<HudNotice[]>([]);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [opticsOpen, setOpticsOpen] = useState(false);
  const [meshHubOpen, setMeshHubOpen] = useState(false);
  const [lobbyOpen, setLobbyOpen] = useState(false);
  const [bluetoothOpen, setBluetoothOpen] = useState(false);
  const [voiceSearchOpen, setVoiceSearchOpen] = useState(false);
  const [filtersMenuOpen, setFiltersMenuOpen] = useState(false);
  const [desktopMenuOpen, setDesktopMenuOpen] = useState(false);
  const [diagnosticDrawerOpen, setDiagnosticDrawerOpen] = useState(false);
  const [assetsModalOpen, setAssetsModalOpen] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [locateFlashActive, setLocateFlashActive] = useState(false);
  const [liveKeepAwake, setLiveKeepAwake] = useState(false);
  const [labelAliases, setLabelAliases] = useState<LabelAliasEntry[]>(() =>
    loadLocalLabelAliases()
  );
  const [editingLabel, setEditingLabel] = useState<{
    trackId: number;
    rawLabel: string;
    draft: string;
    kind: "person" | "object" | "action" | "device" | "text" | "hazard";
    notes?: string;
    color?: string;
    saveToMemory: boolean;
    isSelected?: boolean;
    isSegmented?: boolean;
  } | null>(null);
  const [selectedEntityId, setSelectedEntityId] = useState<number | null>(null);
  const [aiAnnotationCount, setAiAnnotationCount] = useState(0);
  const [isAnnotating, setIsAnnotating] = useState(false);
  const [pipNodeId, setPipNodeId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isLandscape, setIsLandscape] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    return window.innerWidth >= window.innerHeight;
  });
  const [awaitingFsTap, setAwaitingFsTap] = useState(false);
  const autoFullscreenRef = useRef(false);
  const [stereoControlsVisible, setStereoControlsVisible] = useState(true);
  const [immersionChromeVisible, setImmersionChromeVisible] = useState(false);
  const immersionTimerRef = useRef<number | null>(null);
  const [roomPins, setRoomPins] = useState<AnchoredRoomPin[]>(() =>
    loadStoredRoomPins()
  );
  const [isRecordingPin, setIsRecordingPin] = useState(false);

  const isOnline = useOnlineStatus();
  const pwa = usePWAInstall();
  const backgroundPlugins = useBackgroundPlugins(true);
  const deviceAdaptation = useDeviceAdaptation({
    wakeLockEnabled: settings.wakeLockEnabled,
    keepAwake:
      settings.cardboardMode ||
      settings.immersionMode ||
      liveKeepAwake ||
      settings.meshRole === "beacon",
    ecoMode: settings.ecoMode,
  });

  const peopleRef = useRef<PersonMemory[]>(people);
  const memoriesRef = useRef<FactMemory[]>(memories);
  const userRef = useRef<User | null>(user);
  const lastTapRef = useRef<number>(0);
  const lastEdgeTapRef = useRef<{ ts: number; side: "left" | "right" }>({
    ts: 0,
    side: "left",
  });
  const touchGestureRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    longPressFired: boolean;
    ignored: boolean;
  } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const locateFlashTimerRef = useRef<number | null>(null);
  const pinRecorderRef = useRef<MediaRecorder | null>(null);
  const pinStreamRef = useRef<MediaStream | null>(null);
  const pinChunksRef = useRef<Blob[]>([]);
  const pinStopTimerRef = useRef<number | null>(null);
  const pinSpeechRef = useRef<{ stop?: () => void } | null>(null);
  const pinTranscriptRef = useRef<string>("");
  const pinAudioRef = useRef<HTMLAudioElement | null>(null);
  const roomPinsRef = useRef<AnchoredRoomPin[]>(roomPins);
  useEffect(() => {
    roomPinsRef.current = roomPins;
  }, [roomPins]);

  useEffect(() => {
    peopleRef.current = people;
  }, [people]);
  useEffect(() => {
    memoriesRef.current = memories;
  }, [memories]);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const noticeTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const timers = noticeTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  const pushNotice = useCallback(
    (
      text: string,
      kind: HudNotice["kind"] = "system",
      priority: HudNotice["priority"] = kind === "error" ? "high" : "normal"
    ) => {
      if (
        settingsRef.current.immersionMode &&
        kind === "system" &&
        priority !== "high"
      ) {
        return;
      }
      const now = Date.now();
      const ttlMs =
        kind === "error"
          ? 5200
          : kind === "person" || kind === "memory"
            ? 4200
            : priority === "high"
              ? 3600
              : 2800;

      const scheduleRemove = (id: string) => {
        const prevTimer = noticeTimersRef.current.get(id);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const t = window.setTimeout(() => {
          noticeTimersRef.current.delete(id);
          setNotices((curr) => curr.filter((item) => item.id !== id));
        }, ttlMs);
        noticeTimersRef.current.set(id, t);
      };

      setNotices((prev) => {
        const dupIdx = prev.findIndex(
          (n) => n.text === text && n.kind === kind && now - n.createdAt < 4500
        );
        if (dupIdx >= 0) {
          const existing = prev[dupIdx];
          const updated: HudNotice = {
            ...existing,
            createdAt: now,
            count: (existing.count ?? 1) + 1,
            priority,
          };
          scheduleRemove(existing.id);
          return [...prev.slice(0, dupIdx), updated, ...prev.slice(dupIdx + 1)];
        }
        const id = `${now}_${Math.random().toString(36).slice(2, 6)}`;
        scheduleRemove(id);
        return [...prev.slice(-2), { id, text, kind, createdAt: now, count: 1, priority }];
      });
    },
    []
  );

  const updateSettings = useCallback((patch: Partial<AssistantSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  // Boot Firestore connection check & auth listener lazily in background
  // so camera/HUD render immediately without waiting for 5MB Firebase SDK chunks
  useEffect(() => {
    let unsubAuth: (() => void) | null = null;
    const timer = window.setTimeout(() => {
      void testFirestoreConnection();
      unsubAuth = subscribeAuthState((firebaseUser) => {
        setUser(firebaseUser);
        setAuthReady(true);
        if (firebaseUser) {
          void ensureUserProfile(firebaseUser).catch((err) => {
            console.error("Profile init failed:", err);
          });
        }
      });
    }, 350);
    return () => {
      window.clearTimeout(timer);
      unsubAuth?.();
    };
  }, []);

  // Live Firestore sync when authenticated; falls back to localStorage when signed out
  useEffect(() => {
    if (!authReady) return;
    const uid = user?.uid;
    if (!uid) {
      setPeople(loadLocalPeople());
      setMemories(loadLocalMemories());
      return;
    }

    // Drop unauthenticated localStorage records before Firestore snapshot arrives
    // so writes never target non-existent local IDs with updateDoc.
    setPeople((prev) => {
      const filtered = prev.filter((p) => p.ownerId === uid);
      peopleRef.current = filtered;
      return filtered;
    });
    setMemories((prev) => {
      const filtered = prev.filter((m) => m.ownerId === uid);
      memoriesRef.current = filtered;
      return filtered;
    });

    const unsubPeople = subscribePeople(
      uid,
      (remotePeople) => {
        setPeople(remotePeople);
      },
      (err) => {
        pushNotice("Ошибка чтения людей из облака", "error");
        console.error(err);
      }
    );

    const unsubMemories = subscribeMemories(
      uid,
      (remoteMemories) => {
        setMemories(remoteMemories);
      },
      (err) => {
        pushNotice("Ошибка чтения фактов из облака", "error");
        console.error(err);
      }
    );

    return () => {
      unsubPeople();
      unsubMemories();
    };
  }, [authReady, user?.uid, pushNotice]);

  const adaptiveCameraConstraints = useMemo(
    () => ({
      maxWidth: deviceAdaptation.profile.idealCameraWidth,
      maxHeight: deviceAdaptation.profile.idealCameraHeight,
      idealFps: deviceAdaptation.profile.idealCameraFps,
    }),
    [
      deviceAdaptation.profile.idealCameraWidth,
      deviceAdaptation.profile.idealCameraHeight,
      deviceAdaptation.profile.idealCameraFps,
    ]
  );

  // Camera stream adapted per-device hardware & thermal/network budget
  const {
    stream: cameraStream,
    error: cameraError,
    cameraFps,
    captureFrame,
    drawFrame,
    restartCamera,
  } = useCameraStream(
    settings.facingMode,
    settings.visionResolution,
    settings.videoEnabled,
    adaptiveCameraConstraints
  );

  // Wake-Resume: transparently restart camera tracks after mobile backgrounding
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (!settingsRef.current.videoEnabled) return;
      const tracks = cameraStream?.getVideoTracks() ?? [];
      if (!cameraStream || tracks.length === 0 || tracks.every((t) => t.readyState !== "live")) {
        void restartCamera();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [cameraStream, restartCamera]);

  const externalNodesRef = useRef<MeshNodeTelemetry[]>([]);
  const viewerBearingRef = useRef(0);
  const meshShareToAiRef = useRef(settings.meshShareToAi);
  meshShareToAiRef.current = settings.meshShareToAi;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const sendRemoteOpticsRef = useRef<
    (targetNodeId: string, patch: RemoteOpticsPatch) => boolean
  >(() => false);
  const sendMeshMessageRef = useRef<
    (targetNodeId: string | "all", message: string, speakAloud?: boolean) => boolean
  >(() => false);
  const broadcastKnowledgeRef = useRef<(knowledge: any) => void>(() => {});
  const broadcastMemorySyncRef = useRef<(bundle: MemorySyncBundle) => void>(() => {});
  const sendDirectVideoFrameRef = useRef<(b64: string) => void>(() => {});
  const sendTextPromptRef = useRef<(text: string) => boolean>(() => false);
  const liveStateRef = useRef<string>("idle");
  const extImageCacheRef = useRef<
    Map<string, { url: string; img: HTMLImageElement; ready: boolean }>
  >(new Map());
  const extRevRef = useRef(0);
  const lastAiExtRevRef = useRef(0);
  const aiCompositeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const aiCompositeCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  const emitSwarmMemorySync = useCallback(
    (payload: {
      people?: PersonMemory[];
      memories?: FactMemory[];
      aliases?: LabelAliasEntry[];
      tombstones?: MemoryTombstone[];
    }) => {
      if (!settingsRef.current.swarmSyncMemory) return;
      broadcastMemorySyncRef.current({
        people: payload.people,
        memories: payload.memories,
        aliases: payload.aliases?.map((a) => ({
          rawKey: a.rawKey,
          rawLabel: a.rawLabel,
          customLabel: a.customLabel,
          kind: a.kind,
          notes: a.notes,
          color: a.color,
          segmented: a.segmented,
          updatedAtMs: a.updatedAtMs,
        })),
        tombstones: payload.tombstones ?? loadMemoryTombstones(),
        ts: Date.now(),
      });
    },
    []
  );

  // Persist memory helper (works seamlessly both signed-in via Firestore and locally)
  const upsertPerson = useCallback(
    async (input: {
      id?: string;
      name: string;
      role?: string;
      appearance?: string;
      notes?: string;
      tags?: string[];
      replace?: boolean;
    }): Promise<PersonMemory> => {
      const nameClean = clampStr(input.name, 100);
      const currentList = peopleRef.current;
      const existing = input.id
        ? currentList.find((p) => p.id === input.id) || null
        : currentList.find(
            (p) => p.name.toLowerCase() === nameClean.toLowerCase()
          ) || null;

      const activeUser = userRef.current;
      if (activeUser) {
        const remoteExisting =
          existing && existing.ownerId === activeUser.uid ? existing : null;
        let savedRemote: PersonMemory;
        if (remoteExisting && input.replace) {
          const updated: PersonMemory = {
            ...remoteExisting,
            name: nameClean || remoteExisting.name,
            role: clampStr(input.role ?? "", 120),
            appearance: clampStr(input.appearance ?? "", 400),
            notes: clampStr(input.notes ?? "", 1200),
            tags: sanitizeTags(input.tags ?? []),
            updatedAtMs: Date.now(),
          };
          await replacePersonRemote(activeUser.uid, updated);
          savedRemote = updated;
        } else {
          savedRemote = await createOrUpdatePersonRemote(activeUser.uid, remoteExisting, {
            name: nameClean,
            role: input.role,
            appearance: input.appearance,
            notes: input.notes,
            tags: input.tags,
          });
        }
        emitSwarmMemorySync({ people: [savedRemote] });
        return savedRemote;
      }

      // Local storage fallback (unauthenticated)
      const now = Date.now();
      let saved: PersonMemory;
      if (existing) {
        saved = input.replace
          ? {
              ...existing,
              name: nameClean || existing.name,
              role: clampStr(input.role ?? "", 120),
              appearance: clampStr(input.appearance ?? "", 400),
              notes: clampStr(input.notes ?? "", 1200),
              tags: sanitizeTags(input.tags ?? []),
              updatedAtMs: now,
            }
          : {
              ...existing,
              name: nameClean || existing.name,
              role: clampStr(
                input.role !== undefined && input.role !== ""
                  ? input.role
                  : existing.role,
                120
              ),
              appearance: clampStr(
                input.appearance !== undefined && input.appearance !== ""
                  ? input.appearance
                  : existing.appearance,
                400
              ),
              notes: input.notes
                ? existing.notes && !existing.notes.includes(input.notes.trim())
                  ? clampStr(`${existing.notes}; ${input.notes.trim()}`, 1200)
                  : clampStr(input.notes, 1200)
                : existing.notes,
              tags: sanitizeTags([
                ...(existing.tags || []),
                ...(input.tags || []),
              ]),
              updatedAtMs: now,
            };
        const next = currentList
          .map((p) => (p.id === existing.id ? saved : p))
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        setPeople(next);
        saveLocalPeople(next);
      } else {
        saved = {
          id: makeSafeId("per"),
          ownerId: "local",
          name: nameClean,
          role: clampStr(input.role || "", 120),
          appearance: clampStr(input.appearance || "", 400),
          notes: clampStr(input.notes || "", 1200),
          tags: sanitizeTags(input.tags || []),
          createdAtMs: now,
          updatedAtMs: now,
        };
        const next = [saved, ...currentList];
        setPeople(next);
        saveLocalPeople(next);
      }
      emitSwarmMemorySync({ people: [saved] });
      return saved;
    },
    [emitSwarmMemorySync]
  );

  const upsertMemory = useCallback(
    async (input: {
      id?: string;
      title: string;
      content: string;
      category?: MemoryCategory | string;
    }): Promise<FactMemory> => {
      const titleClean = clampStr(input.title, 140);
      const contentClean = clampStr(input.content, 1200);
      const currentList = memoriesRef.current;
      const existing = input.id
        ? currentList.find((m) => m.id === input.id) || null
        : currentList.find(
            (m) => m.title.toLowerCase() === titleClean.toLowerCase()
          ) || null;

      const activeUser = userRef.current;
      if (activeUser) {
        const remoteExisting =
          existing && existing.ownerId === activeUser.uid ? existing : null;
        const savedRemote = await createOrUpdateMemoryRemote(activeUser.uid, remoteExisting, {
          title: titleClean,
          content: contentClean,
          category: input.category,
        });
        emitSwarmMemorySync({ memories: [savedRemote] });
        return savedRemote;
      }

      const now = Date.now();
      const category = sanitizeCategory(input.category || existing?.category);
      let saved: FactMemory;
      if (existing) {
        saved = {
          ...existing,
          title: titleClean,
          content: contentClean,
          category,
          updatedAtMs: now,
        };
        const next = currentList
          .map((m) => (m.id === existing.id ? saved : m))
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        setMemories(next);
        saveLocalMemories(next);
      } else {
        saved = {
          id: makeSafeId("mem"),
          ownerId: "local",
          title: titleClean,
          content: contentClean,
          category,
          createdAtMs: now,
          updatedAtMs: now,
        };
        const next = [saved, ...currentList];
        setMemories(next);
        saveLocalMemories(next);
      }
      emitSwarmMemorySync({ memories: [saved] });
      return saved;
    },
    [emitSwarmMemorySync]
  );

  const removePerson = useCallback(
    async (id: string) => {
      const target = peopleRef.current.find((p) => p.id === id);
      const tombstones = recordMemoryTombstone(id, "person");
      const activeUser = userRef.current;
      if (activeUser && (!target || target.ownerId === activeUser.uid)) {
        await deletePersonRemote(activeUser.uid, id);
      } else {
        const next = peopleRef.current.filter((p) => p.id !== id);
        setPeople(next);
        saveLocalPeople(next);
      }
      emitSwarmMemorySync({
        tombstones: target
          ? recordMemoryTombstone(target.name.toLowerCase(), "person")
          : tombstones,
      });
      pushNotice("− запись удалена", "system");
    },
    [emitSwarmMemorySync, pushNotice]
  );

  const removeMemory = useCallback(
    async (id: string) => {
      const target = memoriesRef.current.find((m) => m.id === id);
      const tombstones = recordMemoryTombstone(id, "memory");
      const activeUser = userRef.current;
      if (activeUser && (!target || target.ownerId === activeUser.uid)) {
        await deleteMemoryRemote(activeUser.uid, id);
      } else {
        const next = memoriesRef.current.filter((m) => m.id !== id);
        setMemories(next);
        saveLocalMemories(next);
      }
      emitSwarmMemorySync({ tombstones });
      pushNotice("− факт удалён", "system");
    },
    [emitSwarmMemorySync, pushNotice]
  );

  const fusedContextRef = useRef("");
  const bluetoothContextRef = useRef("");
  const environmentContextRef = useRef("");
  const filterContextRef = useRef("");
  const localTelemetryRef = useRef<SpatialTelemetryHint | null>(null);
  const trackerBridgeRef = useRef<FastObjectTracker | null>(null);

  const bluetooth = useBluetoothDevices({ onNotice: pushNotice });
  const environment = useEnvironmentDiscovery({
    sampleCameraFrame: useCallback(
      () => captureFrame({ maxDim: 96, quality: 0.35 }),
      [captureFrame]
    ),
    cameraActive: Boolean(cameraStream),
    onNotice: pushNotice,
  });

  useEffect(() => {
    bluetoothContextRef.current = bluetooth.spatialContextSummary;
  }, [bluetooth.spatialContextSummary]);

  const prevBleAlertRef = useRef(false);
  useEffect(() => {
    if (bluetooth.hasObstacleAlert && !prevBleAlertRef.current) {
      triggerHaptic("alert", settingsRef.current.hapticsEnabled);
    }
    prevBleAlertRef.current = bluetooth.hasObstacleAlert;
  }, [bluetooth.hasObstacleAlert]);

  useEffect(() => {
    environmentContextRef.current = environment.contextSummary;
  }, [environment.contextSummary]);

  const getMemorySnapshot = useCallback(() => {
    const base = buildMemorySnapshot(peopleRef.current, memoriesRef.current);
    const parts = [base];
    const spatialMap = trackerBridgeRef.current?.getSpatialSceneSummary();
    if (spatialMap) parts.push(spatialMap);
    const lt = localTelemetryRef.current;
    if (lt) {
      const sBits: string[] = [];
      if (typeof lt.compassDeg === "number") {
        sBits.push(`азимут ${lt.compassDeg}° ${lt.compassCardinal ?? ""}`.trim());
      }
      if (typeof lt.pitchDeg === "number") {
        sBits.push(`наклон камеры ${lt.pitchDeg.toFixed(0)}°`);
      }
      if (typeof lt.magneticUt === "number") {
        sBits.push(
          `магнитное поле ${lt.magneticUt.toFixed(1)} мкТл${
            typeof lt.magneticDeltaUt === "number" ? ` (Δ${lt.magneticDeltaUt.toFixed(1)})` : ""
          }`
        );
      }
      if (typeof lt.emAnomalyPct === "number" && lt.emAnomalyPct > 0) {
        sBits.push(
          `ЭМ-активность ${lt.emAnomalyPct}%${
            typeof lt.emAmbientPct === "number" ? ` (фон ${lt.emAmbientPct}%)` : ""
          }`
        );
      }
      if (sBits.length > 0) {
        parts.push(`Датчики устройства: ${sBits.join(", ")}.`);
      }
    }
    if (fusedContextRef.current) parts.push(fusedContextRef.current);
    if (bluetoothContextRef.current) parts.push(bluetoothContextRef.current);
    if (environmentContextRef.current) parts.push(environmentContextRef.current);
    if (filterContextRef.current) parts.push(filterContextRef.current);
    return parts.join("\n\n");
  }, []);

  // Execute live function calls from Gemini Live model against memory store
  const handleToolCalls = useCallback(
    async (calls: LiveToolCall[]) => {
      const responses: Array<{
        id?: string;
        name?: string;
        response: Record<string, unknown>;
      }> = [];

      for (const call of calls) {
        const args = call.args ?? {};
        switch (call.name) {
          case "remember_person": {
            const name = typeof args.name === "string" ? args.name.trim() : "";
            if (!name) {
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: false, error: "Не указано имя" },
              });
              break;
            }
            const role = typeof args.role === "string" ? args.role : undefined;
            const appearance =
              typeof args.appearance === "string" ? args.appearance : undefined;
            const notes = typeof args.notes === "string" ? args.notes : undefined;
            const tags = Array.isArray(args.tags)
              ? args.tags.filter((t): t is string => typeof t === "string")
              : undefined;

            const saved = await upsertPerson({
              name,
              role,
              appearance,
              notes,
              tags,
            });
            pushNotice(
              `+ ${saved.name}${saved.role ? ` · ${saved.role}` : ""}`,
              "person"
            );
            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: true,
                person: {
                  name: saved.name,
                  role: saved.role,
                  appearance: saved.appearance,
                  notes: saved.notes,
                },
              },
            });
            break;
          }

          case "remember_fact": {
            const title = typeof args.title === "string" ? args.title.trim() : "";
            const content =
              typeof args.content === "string" ? args.content.trim() : "";
            const category = sanitizeCategory(args.category);
            if (!title || !content) {
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: false, error: "Нужны заголовок и текст" },
              });
              break;
            }
            const saved = await upsertMemory({ title, content, category });
            pushNotice(`+ ${saved.title}`, "memory");
            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: true,
                memory: {
                  title: saved.title,
                  content: saved.content,
                  category: saved.category,
                },
              },
            });
            break;
          }

          case "recall_memories": {
            const q =
              typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
            const matchedPeople = peopleRef.current
              .filter((p) => {
                if (!q) return true;
                return [p.name, p.role, p.appearance, p.notes, p.tags.join(" ")]
                  .join(" ")
                  .toLowerCase()
                  .includes(q);
              })
              .slice(0, 10)
              .map((p) => ({
                name: p.name,
                role: p.role,
                appearance: p.appearance,
                notes: p.notes,
              }));
            const matchedFacts = memoriesRef.current
              .filter((m) => {
                if (!q) return true;
                return [m.title, m.content, m.category]
                  .join(" ")
                  .toLowerCase()
                  .includes(q);
              })
              .slice(0, 12)
              .map((m) => ({
                title: m.title,
                content: m.content,
                category: m.category,
              }));

            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: true,
                people: matchedPeople,
                facts: matchedFacts,
              },
            });
            break;
          }

          case "forget_memory": {
            const targetType =
              typeof args.targetType === "string" ? args.targetType : "memory";
            const q =
              typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
            if (!q) {
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: false, error: "Пустой запрос для удаления" },
              });
              break;
            }
            if (targetType === "person") {
              const target = peopleRef.current.find((p) =>
                p.name.toLowerCase().includes(q)
              );
              if (target) {
                await removePerson(target.id);
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: { ok: true, removed: target.name },
                });
              } else {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: { ok: false, error: "Человек не найден" },
                });
              }
            } else {
              const target = memoriesRef.current.find(
                (m) =>
                  m.title.toLowerCase().includes(q) ||
                  m.content.toLowerCase().includes(q)
              );
              if (target) {
                await removeMemory(target.id);
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: { ok: true, removed: target.title },
                });
              } else {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: { ok: false, error: "Факт не найден" },
                });
              }
            }
            break;
          }

          case "inspect_external_cameras": {
            const query =
              typeof args.cameraName === "string"
                ? args.cameraName.trim().toLowerCase()
                : "";
            const allExternal = externalNodesRef.current;
            const matched = query
              ? allExternal.filter((n) => n.name.toLowerCase().includes(query))
              : allExternal;
            const targets = (matched.length > 0 ? matched : allExternal).slice(0, 4);

            if (targets.length === 0) {
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  message: "Сейчас в сети нет подключённых внешних камер.",
                },
              });
              break;
            }

            // Render zoomed-in labeled snapshot of the requested external camera(s) and push to Gemini Live
            const readyTargets = targets.filter((t) => {
              const entry = extImageCacheRef.current.get(t.nodeId);
              return Boolean(entry && entry.ready);
            });

            if (readyTargets.length > 0) {
              const cols = readyTargets.length === 1 ? 1 : 2;
              const rows = Math.ceil(readyTargets.length / cols);
              const tileW = readyTargets.length === 1 ? 448 : 240;
              const tileH = readyTargets.length === 1 ? 252 : 135;
              const headerH = 20;
              const canvas = document.createElement("canvas");
              canvas.width = cols * tileW;
              canvas.height = rows * (tileH + headerH);
              const ctx = canvas.getContext("2d", { alpha: false });
              if (ctx) {
                ctx.fillStyle = "#09090b";
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                readyTargets.forEach((node, idx) => {
                  const col = idx % cols;
                  const row = Math.floor(idx / cols);
                  const x = col * tileW;
                  const y = row * (tileH + headerH);
                  const dir = describeRelativeDirection(
                    node.bearingDeg - viewerBearingRef.current
                  );
                  ctx.fillStyle = "#09090b";
                  ctx.fillRect(x, y, tileW, headerH);
                  ctx.fillStyle = "#34d399";
                  ctx.font = "bold 11px monospace";
                  ctx.fillText(
                    `КАМЕРА: ${node.name} (${dir})`.slice(0, 34),
                    x + 6,
                    y + 14
                  );
                  const cached = extImageCacheRef.current.get(node.nodeId);
                  if (cached?.ready) {
                    ctx.drawImage(cached.img, x, y + headerH, tileW, tileH);
                  }
                });
                const url = canvas.toDataURL("image/jpeg", 0.56);
                const comma = url.indexOf(",");
                if (comma >= 0) {
                  sendDirectVideoFrameRef.current(url.slice(comma + 1));
                }
              }
            }

            const nowMs = Date.now();
            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: true,
                cameras: targets.map((n) => ({
                  name: n.name,
                  direction: describeRelativeDirection(
                    n.bearingDeg - viewerBearingRef.current
                  ),
                  bearingDeg: n.bearingDeg,
                  scene: n.scene,
                  entities: n.entities.slice(0, 8),
                  hasVideoFrame: Boolean(n.previewJpg),
                  ageMs: Math.max(0, nowMs - n.updatedAtMs),
                })),
              },
            });
            break;
          }

          case "adjust_cardboard_optics": {
            const rawTarget =
              typeof args.targetDevice === "string"
                ? args.targetDevice.trim()
                : "";
            const targetLower = rawTarget.toLowerCase();
            let resolvedTarget: string | null = null;
            let resolvedLabel = "это устройство";

            if (
              rawTarget &&
              !["this", "local", "это", "локально", "текущее", "себе"].includes(
                targetLower
              )
            ) {
              if (["all", "все", "всем", "*"].includes(targetLower)) {
                resolvedTarget = "all";
                resolvedLabel = "все устройства в сети";
              } else {
                const peers = externalNodesRef.current.filter(
                  (n) => !n.nodeId.endsWith("_cam2")
                );
                const match = findMatchingMeshPeer(rawTarget, peers);
                if (!match) {
                  const avail = peers.map((n) => n.name).join(", ");
                  responses.push({
                    id: call.id,
                    name: call.name,
                    response: {
                      ok: false,
                      error: avail
                        ? `Устройство «${rawTarget}» не найдено. Доступны: ${avail}`
                        : "Сейчас в сети нет других подключённых устройств.",
                    },
                  });
                  break;
                }
                resolvedTarget = match.nodeId;
                resolvedLabel = match.name;
              }
            }

            const cur = settingsRef.current;
            const isRemote = resolvedTarget !== null;
            const patch: RemoteOpticsPatch = {};

            if (args.reset === true) {
              patch.cardboardEyeGapPx = 36;
              patch.eyeSeparationPx = 0;
              patch.cardboardImmersion = 65;
              patch.hudConvergencePx = 12;
              patch.lensZoom = 1;
              patch.stereoDepthScale = 1.25;
              patch.lensDistortion = 0.16;
              patch.stereoCameraOffsetPx = 7;
            } else {
              if (typeof args.cardboardMode === "boolean") {
                patch.cardboardMode = args.cardboardMode;
              }
              if (typeof args.immersionMode === "boolean") {
                patch.immersionMode = args.immersionMode;
              }
              if (typeof args.eyeGapPx === "number" && Number.isFinite(args.eyeGapPx)) {
                patch.cardboardEyeGapPx = Math.max(
                  0,
                  Math.min(140, Math.round(args.eyeGapPx))
                );
              } else if (
                typeof args.eyeGapDelta === "number" &&
                Number.isFinite(args.eyeGapDelta)
              ) {
                const baseGap = isRemote ? 36 : cur.cardboardEyeGapPx;
                patch.cardboardEyeGapPx = Math.max(
                  0,
                  Math.min(140, Math.round(baseGap + args.eyeGapDelta))
                );
              }

              if (
                typeof args.eyeSeparationPx === "number" &&
                Number.isFinite(args.eyeSeparationPx)
              ) {
                patch.eyeSeparationPx = Math.max(
                  -48,
                  Math.min(48, Math.round(args.eyeSeparationPx))
                );
              } else if (
                typeof args.eyeSeparationDelta === "number" &&
                Number.isFinite(args.eyeSeparationDelta)
              ) {
                const baseSep = isRemote ? 0 : cur.eyeSeparationPx;
                patch.eyeSeparationPx = Math.max(
                  -48,
                  Math.min(48, Math.round(baseSep + args.eyeSeparationDelta))
                );
              }

              if (
                typeof args.cardboardImmersion === "number" &&
                Number.isFinite(args.cardboardImmersion)
              ) {
                patch.cardboardImmersion = Math.max(
                  0,
                  Math.min(100, Math.round(args.cardboardImmersion))
                );
              } else if (
                typeof args.cardboardImmersionDelta === "number" &&
                Number.isFinite(args.cardboardImmersionDelta)
              ) {
                const baseImm = isRemote ? 65 : cur.cardboardImmersion;
                patch.cardboardImmersion = Math.max(
                  0,
                  Math.min(100, Math.round(baseImm + args.cardboardImmersionDelta))
                );
              }

              if (
                typeof args.stereoDepthScale === "number" &&
                Number.isFinite(args.stereoDepthScale)
              ) {
                patch.stereoDepthScale = Math.max(
                  0.4,
                  Math.min(2.0, Number(args.stereoDepthScale.toFixed(2)))
                );
              }
              if (
                typeof args.lensZoom === "number" &&
                Number.isFinite(args.lensZoom)
              ) {
                patch.lensZoom = Math.max(
                  0.85,
                  Math.min(1.25, Number(args.lensZoom.toFixed(2)))
                );
              }
              if (
                typeof args.lensDistortion === "number" &&
                Number.isFinite(args.lensDistortion)
              ) {
                patch.lensDistortion = Math.max(
                  0,
                  Math.min(0.35, Number(args.lensDistortion.toFixed(2)))
                );
              }
            }

            if (Object.keys(patch).length === 0) {
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  error: "Не переданы параметры для изменения оптики",
                },
              });
              break;
            }

            if (resolvedTarget) {
              const sent = sendRemoteOpticsRef.current(resolvedTarget, patch);
              if (sent) {
                pushNotice(`оптика → ${resolvedLabel}`, "system");
              }
              responses.push({
                id: call.id,
                name: call.name,
                response: sent
                  ? { ok: true, target: resolvedLabel, applied: patch }
                  : {
                      ok: false,
                      error: "Сеть устройств не подключена, команда не отправлена.",
                    },
              });
            } else {
              updateSettings(patch);
              pushNotice("оптика cardboard обновлена", "system");
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: true, target: resolvedLabel, applied: patch },
              });
            }
            break;
          }

          case "send_device_message": {
            const rawTarget =
              typeof args.targetDevice === "string" ? args.targetDevice.trim() : "all";
            const msgText =
              typeof args.message === "string" ? args.message.trim().slice(0, 320) : "";
            const speakAloud = args.speakAloud !== false;
            if (!msgText) {
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: false, error: "Пустое сообщение" },
              });
              break;
            }

            const peers = externalNodesRef.current.filter(
              (n) => !n.nodeId.endsWith("_cam2")
            );
            if (peers.length === 0) {
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  error: "Сейчас в сети нет других подключённых устройств.",
                },
              });
              break;
            }

            const tLower = rawTarget.toLowerCase();
            let targetId: string | "all" = "all";
            let targetLabel = `все устройства (${peers.length})`;

            if (!["all", "все", "всем", "*"].includes(tLower)) {
              const match = findMatchingMeshPeer(rawTarget, peers);
              if (!match) {
                responses.push({
                  id: call.id,
                  name: call.name,
                  response: {
                    ok: false,
                    error: `Устройство «${rawTarget}» не найдено. Доступны: ${peers
                      .map((p) => p.name)
                      .join(", ")}`,
                  },
                });
                break;
              }
              targetId = match.nodeId;
              targetLabel = match.name;
            }

            const ok = sendMeshMessageRef.current(targetId, msgText, speakAloud);
            if (ok) {
              pushNotice(`→ ${targetLabel}: ${msgText}`, "system");
            }
            responses.push({
              id: call.id,
              name: call.name,
              response: ok
                ? { ok: true, deliveredTo: targetLabel, message: msgText }
                : {
                    ok: false,
                    error: "Не удалось отправить сообщение по сети устройств.",
                  },
            });
            break;
          }

          case "control_app_settings": {
            const cur = settingsRef.current;
            const patch: Partial<AssistantSettings> = {};
            const appliedLabels: string[] = [];
            let nextVoice: AssistantSettings["voiceName"] | null = null;

            const validVoices = new Set<AssistantSettings["voiceName"]>([
              "Zephyr",
              "Kore",
              "Puck",
              "Charon",
              "Fenrir",
              "Orus",
            ]);

            if (
              typeof args.voiceName === "string" &&
              validVoices.has(args.voiceName as AssistantSettings["voiceName"])
            ) {
              nextVoice = args.voiceName as AssistantSettings["voiceName"];
              appliedLabels.push(`голос ${nextVoice}`);
            } else if (args.voiceGender === "male") {
              nextVoice = "Charon";
              appliedLabels.push("мужской голос (Charon)");
            } else if (args.voiceGender === "female") {
              nextVoice = "Zephyr";
              appliedLabels.push("голос Лии (Zephyr)");
            }

            if (args.endSession) {
              live.stop();
              appliedLabels.push("сеанс завершён (до связи)");
            }

            if (args.facingMode === "toggle") {
              const nextFacing =
                cur.facingMode === "environment" ? "user" : "environment";
              patch.facingMode = nextFacing;
              appliedLabels.push(
                nextFacing === "user" ? "фронтальная камера" : "основная камера"
              );
            } else if (args.facingMode === "user" || args.facingMode === "environment") {
              patch.facingMode = args.facingMode;
              appliedLabels.push(
                args.facingMode === "user" ? "фронтальная камера" : "основная камера"
              );
            }

            if (
              args.visionResolution === 256 ||
              args.visionResolution === 320 ||
              args.visionResolution === 512
            ) {
              patch.visionResolution = args.visionResolution;
              appliedLabels.push(`видео ${args.visionResolution}px`);
            }

            const boolMap: Array<[string, keyof AssistantSettings, string]> = [
              ["showSubtitles", "showSubtitles", "субтитры"],
              ["showMetrics", "showMetrics", "FPS и пинг"],
              ["showReticle", "showReticle", "прицел"],
              ["showSpatialLabels", "showSpatialLabels", "метки объектов"],
              ["showRoomPins", "showRoomPins", "заметки в комнате"],
              ["showEdgeRadar", "showEdgeRadar", "радар камер"],
              ["gazeInteract", "gazeInteract", "управление взглядом"],
              ["autoGreeting", "autoGreeting", "приветствие"],
              ["cardboardMode", "cardboardMode", "Cardboard"],
              ["immersionMode", "immersionMode", "полное погружение"],
              ["meshEnabled", "meshEnabled", "сеть устройств"],
              ["videoEnabled", "videoEnabled", "видеопоток камеры"],
            ];

            for (const [argKey, settingKey, label] of boolMap) {
              const val = args[argKey];
              if (typeof val === "boolean") {
                (patch as Record<string, unknown>)[settingKey] = val;
                appliedLabels.push(`${label}: ${val ? "вкл" : "выкл"}`);
              }
            }

            if (typeof args.fullscreen === "boolean") {
              if (args.fullscreen) {
                if (!document.fullscreenElement) {
                  void document.documentElement.requestFullscreen?.().catch(() => {});
                }
                appliedLabels.push("полный экран: вкл");
              } else {
                if (document.fullscreenElement) {
                  void document.exitFullscreen?.().catch(() => {});
                }
                appliedLabels.push("полный экран: выкл");
              }
            }

            if (
              typeof args.filterSensitivity === "number" &&
              Number.isFinite(args.filterSensitivity)
            ) {
              patch.streamFilterSensitivity = Math.max(
                20,
                Math.min(100, Math.round(args.filterSensitivity))
              );
              appliedLabels.push(
                `чувствительность ${patch.streamFilterSensitivity}%`
              );
            }

            if (args.clearFilters === true) {
              patch.activeStreamFilters = [];
              appliedLabels.push("фильтры выкл");
            } else {
              const filterFlags: Array<[string, StreamFilterId, string]> = [
                ["filterHiddenObjects", "hidden-objects", "фильтр скрытых объектов"],
                ["filterHiddenCameras", "hidden-cameras", "фильтр скрытых камер"],
                ["filterEmField", "em-field", "ЭМ-фильтр с компасом"],
                ["filterEmVision", "em-vision", "ЭМ-зрение (мир полей)"],
              ];
              if (typeof args.emVisionHideVideo === "boolean") {
                patch.emVisionHideVideo = args.emVisionHideVideo;
                appliedLabels.push(
                  args.emVisionHideVideo
                    ? "скрытие видеопотока (чистое ЭМ-зрение)"
                    : "показ видеопотока под ЭМ-слоем"
                );
              }
              let nextFilters = [...cur.activeStreamFilters];
              let filtersTouched = false;
              for (const [argKey, fid, label] of filterFlags) {
                const v = args[argKey];
                if (typeof v === "boolean") {
                  filtersTouched = true;
                  if (v && !nextFilters.includes(fid)) {
                    nextFilters.push(fid);
                  } else if (!v) {
                    nextFilters = nextFilters.filter((f) => f !== fid);
                  }
                  appliedLabels.push(`${label}: ${v ? "вкл" : "выкл"}`);
                }
              }
              if (filtersTouched) {
                patch.activeStreamFilters = nextFilters;
              }
            }

            if (typeof args.openPanel === "string") {
              const p = args.openPanel;
              if (
                p === "none" ||
                p === "optics" ||
                p === "memory" ||
                p === "search" ||
                p === "mesh" ||
                p === "bluetooth"
              ) {
                setOpticsOpen(p === "optics");
                setMemoryOpen(p === "memory");
                setVoiceSearchOpen(p === "search");
                setMeshHubOpen(p === "mesh");
                setBluetoothOpen(p === "bluetooth");
                const panelTitles: Record<string, string> = {
                  none: "окна закрыты",
                  optics: "открыты настройки",
                  memory: "открыта память",
                  search: "открыт поиск",
                  mesh: "открыта сеть устройств",
                  bluetooth: "открыт Bluetooth",
                };
                appliedLabels.push(panelTitles[p]);
              }
            }

            if (Object.keys(patch).length > 0) {
              updateSettings(patch);
            }

            // Delay voice change slightly so the assistant can finish confirming before silent reconnect
            if (nextVoice && nextVoice !== cur.voiceName) {
              const targetVoice = nextVoice;
              window.setTimeout(() => {
                updateSettings({ voiceName: targetVoice });
              }, 1100);
            }

            if (appliedLabels.length === 0) {
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  error: "Не указаны параметры настроек для изменения.",
                },
              });
            } else {
              pushNotice(`настройки: ${appliedLabels.slice(0, 2).join(", ")}`, "system");
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: true,
                  applied: appliedLabels,
                },
              });
            }
            break;
          }

          case "rename_or_update_label": {
            const origRaw =
              typeof args.originalLabel === "string" ? args.originalLabel.trim() : "";
            const newRaw =
              typeof args.newLabel === "string" ? args.newLabel.trim() : "";
            const kind = typeof args.kind === "string" ? (args.kind as any) : undefined;
            const notes =
              typeof args.notes === "string" ? args.notes.trim() : undefined;
            const color =
              typeof args.color === "string" ? args.color.trim() : undefined;
            const savePerson =
              args.saveToPersonMemory === true || kind === "person";

            if (!origRaw || !newRaw) {
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: false, error: "Укажите originalLabel и newLabel" },
              });
              break;
            }

            const matchedTrackId = spatial.trackerRef.current?.renameLabelByText(
              origRaw,
              newRaw,
              kind,
              notes,
              color
            );

            const updatedAliases = saveLocalLabelAlias(
              origRaw,
              newRaw,
              kind,
              notes,
              color
            );
            setLabelAliases(updatedAliases);

            broadcastKnowledgeRef.current({
              aliases: [
                {
                  rawKey: normalizeAliasKey(origRaw),
                  rawLabel: origRaw,
                  customLabel: newRaw,
                  customKind: kind,
                  notes,
                  color,
                },
              ],
            });

            if (savePerson) {
              void upsertPerson({
                name: newRaw,
                role: notes || "распознан в кадре",
                appearance: `исходная метка: ${origRaw}`,
              });
            }

            pushNotice(
              notes
                ? `🏷️ «${origRaw}» → «${newRaw}» (${notes})`
                : `🏷️ Метка: «${origRaw}» → «${newRaw}»`,
              "system"
            );
            const visibleHint =
              matchedTrackId === null
                ? spatial.trackerRef.current?.getVisibleLabelsSummary() || ""
                : "";
            responses.push({
              id: call.id,
              name: call.name,
              response: {
                ok: true,
                originalLabel: origRaw,
                newLabel: newRaw,
                notes: notes || "",
                kind: kind || "object",
                matchedTrackId: matchedTrackId ?? null,
                savedToPersonMemory: savePerson,
                visibleLabels: visibleHint || undefined,
                message:
                  matchedTrackId !== null
                    ? `Метка обновлена на «${newRaw}»${notes ? ` (${notes})` : ""}`
                    : `Псевдоним сохранён: «${origRaw}» → «${newRaw}»${
                        visibleHint ? `. ${visibleHint}` : ""
                      }`,
              },
            });
            break;
          }

          case "highlight_or_segment_object": {
            const target =
              typeof args.target === "string" ? args.target.trim() : "";
            const action =
              args.action === "clear"
                ? "clear"
                : args.action === "segment"
                  ? "segment"
                  : "select";
            const color =
              typeof args.color === "string" ? args.color.trim() : "emerald";

            if (
              action === "clear" ||
              target.toLowerCase() === "all" ||
              target.toLowerCase() === "none"
            ) {
              spatial.trackerRef.current?.clearSelection();
              spatial.trackerRef.current?.clearAiAnnotations();
              setSelectedEntityId(null);
              pushNotice("Выделение и ИИ-рамки сняты с видеопотока", "system");
              responses.push({
                id: call.id,
                name: call.name,
                response: { ok: true, action: "clear", message: "Выделение снято" },
              });
              break;
            }

            const selected = spatial.trackerRef.current?.selectOrSegmentByLabel(
              target,
              action === "segment",
              color
            );
            if (selected) {
              setSelectedEntityId(selected.id);
              const modeLabel =
                action === "segment" ? "сегментирован контур" : "выделен объект";
              pushNotice(`🎯 ${modeLabel}: «${selected.label}»`, "system");
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: true,
                  action,
                  matchedLabel: selected.label,
                  trackId: selected.id,
                  bounds: {
                    cx: selected.cx,
                    cy: selected.cy,
                    w: selected.w,
                    h: selected.h,
                  },
                  segmented: action === "segment",
                  message: `Объект «${selected.label}» успешно ${
                    action === "segment" ? "сегментирован" : "выделен"
                  } в потоке.`,
                },
              });
            } else {
              responses.push({
                id: call.id,
                name: call.name,
                response: {
                  ok: false,
                  error: `Объект «${target}» не найден в поле зрения камеры.`,
                },
              });
            }
            break;
          }

          default:
            responses.push({
              id: call.id,
              name: call.name,
              response: { ok: false, error: "Неизвестная команда" },
            });
        }
      }

      return responses;
    },
    [pushNotice, removeMemory, removePerson, updateSettings, upsertMemory, upsertPerson]
  );

  const peopleRoster = useMemo(
    () =>
      people.slice(0, 15).map((p) => ({
        name: p.name,
        role: p.role,
        appearance: p.appearance,
      })),
    [people]
  );

  // High-clarity frame capture dedicated to spatial object/face/scene recognition
  const captureSpatialFrame = useCallback(() => {
    const dim = Math.max(448, settingsRef.current.visionResolution);
    return captureFrame({ maxDim: dim, quality: 0.68 });
  }, [captureFrame]);

  const offloadDetectRef = useRef<
    (
      base64Image: string
    ) => Promise<{ scene?: string; objects?: unknown[]; faces?: unknown[] } | null>
  >(async () => null);
  const offloadDetectBridge = useCallback(
    (base64Image: string) => offloadDetectRef.current(base64Image),
    []
  );
  const pendingCam2PipRef = useRef(false);

  const getSpatialTelemetry = useCallback(() => localTelemetryRef.current, []);

  // Completely isolated spatial vision & fast multi-worker object tracking side-channel
  const spatial = useSpatialVision({
    enabled: settings.showSpatialLabels,
    cameraActive: Boolean(cameraStream),
    captureFrame: captureSpatialFrame,
    peopleRoster,
    labelAliases,
    deviceProfile: deviceAdaptation.profile,
    getTelemetry: getSpatialTelemetry,
    offloadDetect: offloadDetectBridge,
  });
  trackerBridgeRef.current = spatial.trackerRef.current;

  // Bind spatial ontology height/plane database pack as soon as cached or streamed in background
  useEffect(() => {
    const applyPack = (payload: unknown) => {
      const entries = (payload as { entries?: SpatialOntologyEntry[] } | null)?.entries;
      if (Array.isArray(entries) && entries.length > 0) {
        spatial.trackerRef.current?.applySpatialOntology(entries);
      }
    };
    const unsubscribe = pluginAssetManager.onPackReady("pack-spatial-ontology", applyPack);
    const existing = pluginAssetManager.getSpatialOntology();
    if (existing.length > 0) {
      spatial.trackerRef.current?.applySpatialOntology(existing);
    }
    return unsubscribe;
  }, [spatial.trackerRef, cameraStream]);

  // Announce newly attached background plugins/packs unobtrusively
  const lastAnnouncedPluginRef = useRef<string | null>(null);
  useEffect(() => {
    const title = backgroundPlugins.snapshot.lastActivatedTitle;
    if (!title || lastAnnouncedPluginRef.current === title) return;
    lastAnnouncedPluginRef.current = title;
    pushNotice(`подключено: ${title}`, "system");
  }, [backgroundPlugins.snapshot.lastActivatedTitle, pushNotice]);

  const handleSpatialAnnotations = useCallback(
    (payload: SpatialAnnotationPayload) => {
      const tracker = spatial.trackerRef.current;
      if (!tracker) return;
      if (payload.action === "clear") {
        tracker.clearAiAnnotations();
        tracker.clearSelection();
        setAiAnnotationCount(0);
        pushNotice(payload.summary || "Рамки и выделения очищены с видеопотока", "system");
        return;
      }
      const items = payload.items ?? [];
      if (items.length === 0) {
        pushNotice(payload.summary || "В кадре ничего не найдено", "system");
        return;
      }
      const placed = tracker.applyAiAnnotations(items, true);
      setAiAnnotationCount(placed);
      pushNotice(
        payload.summary || `Выделено в потоке: ${placed}`,
        "system"
      );
    },
    [pushNotice, spatial.trackerRef]
  );

  const handleClearAnnotations = useCallback(() => {
    spatial.trackerRef.current?.clearAiAnnotations();
    spatial.trackerRef.current?.clearSelection();
    setAiAnnotationCount(0);
    pushNotice("ИИ-рамки, текст и выделения полностью убраны с видео", "system");
  }, [pushNotice, spatial.trackerRef]);

  const handleQuickAnnotate = useCallback(
    async (query: string, mode: "object" | "text" | "highlight") => {
      const tracker = spatial.trackerRef.current;
      if (!tracker) {
        pushNotice("Включите камеру для выделения объектов", "error");
        return;
      }
      const frame = captureSpatialFrame();
      if (!frame?.data) {
        pushNotice("Нет свежего кадра с камеры", "error");
        return;
      }
      setIsAnnotating(true);
      try {
        const res = await fetch("/api/vision/annotate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-oko-session": getTabSessionId(),
          },
          body: JSON.stringify({
            image: frame.data,
            query,
            mode,
          }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          summary?: string;
          items?: SpatialAnnotationPayload["items"];
          error?: string;
        };
        if (!res.ok || !data.ok) {
          pushNotice(data.error || "Не удалось отметить объект", "error");
          return;
        }
        const items = Array.isArray(data.items) ? data.items : [];
        if (items.length === 0) {
          pushNotice(data.summary || "В кадре ничего не найдено", "system");
          return;
        }
        const placed = tracker.applyAiAnnotations(items, true);
        setAiAnnotationCount(placed);
        pushNotice(
          data.summary || `Выделено в потоке: ${placed}`,
          "system"
        );
      } catch {
        pushNotice("Ошибка связи при анализе кадра", "error");
      } finally {
        setIsAnnotating(false);
      }
    },
    [captureSpatialFrame, pushNotice, spatial.trackerRef]
  );

  // Keep HUD badge synced when AI overlays auto-expire
  useEffect(() => {
    if (aiAnnotationCount <= 0) return;
    const id = window.setInterval(() => {
      const liveCount = spatial.trackerRef.current?.getAiAnnotationCount() ?? 0;
      setAiAnnotationCount((prev) => (prev === liveCount ? prev : liveCount));
    }, 2000);
    return () => window.clearInterval(id);
  }, [aiAnnotationCount, spatial.trackerRef]);

  const emVisionActive = settings.activeStreamFilters.includes("em-vision");
  const emVisionHideRawVideo = emVisionActive && settings.emVisionHideVideo;
  const isDarkViewportSurface = !settings.videoEnabled || emVisionHideRawVideo;

  // Device compass, magnetometer & IMU sensors for EM filter, EM Vision & 3D spatial planes
  const compass = useCompassAndSensors(
    settings.activeStreamFilters.includes("em-field") ||
      emVisionActive ||
      settings.showSpatialLabels
  );

  // Separate non-blocking independent Web Workers for video stream filters
  const workerFilters = useStreamFilterWorkers({
    activeFilters: settings.activeStreamFilters,
    sensitivity: settings.streamFilterSensitivity,
    magneticGain: settings.magneticFieldGain,
    stream: cameraStream,
    compass: compass.snapshot,
    bluetoothDevicesCount: bluetooth.connectedCount,
    networkRttMs: environment.snapshot.rttMs,
  });

  useEffect(() => {
    filterContextRef.current = workerFilters.contextSummary;
  }, [workerFilters.contextSummary]);

  useEffect(() => {
    const cs = compass.snapshot;
    localTelemetryRef.current = {
      pitchDeg: cs.pitchDeg,
      rollDeg: cs.rollDeg,
      compassDeg: cs.compassDeg,
      compassCardinal: cs.compassCardinal,
      magneticUt: cs.magneticUt,
      magneticDeltaUt: cs.magneticDeltaUt,
      emAnomalyPct: workerFilters.renderState.emAnomalyPct,
      emAmbientPct: workerFilters.renderState.emAmbientPct,
    };
  }, [
    compass.snapshot,
    workerFilters.renderState.emAmbientPct,
    workerFilters.renderState.emAnomalyPct,
  ]);

  // Surface a single notice when vision API reports rate-limit or auth issue
  const lastVisionErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (spatial.visionError && spatial.visionError !== lastVisionErrorRef.current) {
      lastVisionErrorRef.current = spatial.visionError;
      pushNotice(spatial.visionError, "error");
    } else if (!spatial.visionError) {
      lastVisionErrorRef.current = null;
    }
  }, [pushNotice, spatial.visionError]);

  const handleIncomingDeviceMessage = useCallback(
    (msg: IncomingMeshMessage) => {
      pushNotice(`${msg.fromName}: ${msg.message}`, "person");
      if (!msg.speakAloud) return;

      playMessageChime();

      if (
        (liveStateRef.current === "listening" || liveStateRef.current === "speaking") &&
        sendTextPromptRef.current(
          `Входящее сообщение от устройства «${msg.fromName}»: «${msg.message}». Коротко и естественно озвучь это сообщение пользователю вслух на русском.`
        )
      ) {
        return;
      }

      if (typeof window !== "undefined" && "speechSynthesis" in window) {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(
            `${msg.fromName}: ${msg.message}`
          );
          utter.lang = "ru-RU";
          utter.rate = 1.04;
          const voices = window.speechSynthesis.getVoices();
          const ruVoice = voices.find((v) => v.lang.toLowerCase().startsWith("ru"));
          if (ruVoice) utter.voice = ruVoice;
          window.speechSynthesis.speak(utter);
        } catch {
          // ignore speechSynthesis failure on locked devices
        }
      }
    },
    [pushNotice]
  );

  const handleRemoteMemorySync = useCallback(
    (bundle: MemorySyncBundle, fromName: string) => {
      if (!settingsRef.current.swarmSyncMemory) return;
      const mergedTombstones = mergeMemoryTombstones(bundle.tombstones ?? []);
      const deletedPersonMap = new Map<string, number>();
      const deletedMemoryMap = new Map<string, number>();
      for (const t of mergedTombstones) {
        if (t.kind === "person") deletedPersonMap.set(t.id, t.deletedAtMs);
        if (t.kind === "memory") deletedMemoryMap.set(t.id, t.deletedAtMs);
      }

      let syncedCount = 0;

      if (Array.isArray(bundle.aliases) && bundle.aliases.length > 0) {
        const nextAliases = mergeRemoteLabelAliases(bundle.aliases, mergedTombstones);
        setLabelAliases(nextAliases);
        for (const al of bundle.aliases) {
          if (al.rawLabel && al.customLabel) {
            spatial.trackerRef.current?.renameLabelByText(
              al.rawLabel,
              al.customLabel,
              al.kind as any,
              al.notes,
              al.color
            );
          }
        }
        syncedCount += bundle.aliases.length;
      }

      const activeUser = userRef.current;

      // LWW merge for people (respecting tombstones, without echoing back)
      if (Array.isArray(bundle.people) && bundle.people.length > 0) {
        if (activeUser) {
          for (const rp of bundle.people.slice(0, 40)) {
            if (!rp || typeof rp.name !== "string" || !rp.name.trim()) continue;
            const delTs = Math.max(
              deletedPersonMap.get(rp.id) || 0,
              deletedPersonMap.get(rp.name.toLowerCase()) || 0
            );
            if (delTs >= rp.updatedAtMs) continue;
            const existing =
              peopleRef.current.find(
                (p) => p.id === rp.id && p.ownerId === activeUser.uid
              ) ||
              peopleRef.current.find(
                (p) =>
                  p.ownerId === activeUser.uid &&
                  p.name.toLowerCase() === rp.name.trim().toLowerCase()
              ) ||
              null;
            if (!existing) {
              void createOrUpdatePersonRemote(activeUser.uid, null, {
                name: rp.name,
                role: rp.role,
                appearance: rp.appearance,
                notes: rp.notes,
                tags: rp.tags,
              }).catch(() => {});
              syncedCount++;
            } else if (rp.updatedAtMs > existing.updatedAtMs) {
              void replacePersonRemote(activeUser.uid, {
                ...existing,
                name: rp.name,
                role: rp.role,
                appearance: rp.appearance,
                notes: rp.notes,
                tags: rp.tags,
                updatedAtMs: rp.updatedAtMs,
              }).catch(() => {});
              syncedCount++;
            }
          }
        } else {
          const map = new Map<string, PersonMemory>();
          for (const p of peopleRef.current) map.set(p.id, p);
          let changed = false;
          for (const rp of bundle.people.slice(0, 50)) {
            if (!rp || !rp.id || !rp.name?.trim()) continue;
            const delTs = Math.max(
              deletedPersonMap.get(rp.id) || 0,
              deletedPersonMap.get(rp.name.toLowerCase()) || 0
            );
            if (delTs >= rp.updatedAtMs) continue;
            const prev =
              map.get(rp.id) ||
              Array.from(map.values()).find(
                (x) => x.name.toLowerCase() === rp.name.trim().toLowerCase()
              );
            if (!prev || rp.updatedAtMs > prev.updatedAtMs) {
              const targetId = prev?.id || rp.id;
              map.set(targetId, {
                ...rp,
                id: targetId,
                ownerId: "local",
              });
              changed = true;
              syncedCount++;
            }
          }
          for (const p of Array.from(map.values())) {
            const delTs = Math.max(
              deletedPersonMap.get(p.id) || 0,
              deletedPersonMap.get(p.name.toLowerCase()) || 0
            );
            if (delTs > p.updatedAtMs) {
              map.delete(p.id);
              changed = true;
            }
          }
          if (changed) {
            const next = Array.from(map.values())
              .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
              .slice(0, 100);
            setPeople(next);
            saveLocalPeople(next);
          }
        }
      }

      // LWW merge for memories
      if (Array.isArray(bundle.memories) && bundle.memories.length > 0) {
        if (activeUser) {
          for (const rm of bundle.memories.slice(0, 50)) {
            if (!rm || !rm.title?.trim() || !rm.content?.trim()) continue;
            const delTs = deletedMemoryMap.get(rm.id) || 0;
            if (delTs >= rm.updatedAtMs) continue;
            const existing =
              memoriesRef.current.find(
                (m) => m.id === rm.id && m.ownerId === activeUser.uid
              ) ||
              memoriesRef.current.find(
                (m) =>
                  m.ownerId === activeUser.uid &&
                  m.title.toLowerCase() === rm.title.trim().toLowerCase()
              ) ||
              null;
            if (!existing || rm.updatedAtMs > existing.updatedAtMs) {
              void createOrUpdateMemoryRemote(activeUser.uid, existing, {
                title: rm.title,
                content: rm.content,
                category: rm.category,
              }).catch(() => {});
              syncedCount++;
            }
          }
        } else {
          const map = new Map<string, FactMemory>();
          for (const m of memoriesRef.current) map.set(m.id, m);
          let changed = false;
          for (const rm of bundle.memories.slice(0, 60)) {
            if (!rm || !rm.id || !rm.title?.trim() || !rm.content?.trim()) continue;
            const delTs = deletedMemoryMap.get(rm.id) || 0;
            if (delTs >= rm.updatedAtMs) continue;
            const prev =
              map.get(rm.id) ||
              Array.from(map.values()).find(
                (x) => x.title.toLowerCase() === rm.title.trim().toLowerCase()
              );
            if (!prev || rm.updatedAtMs > prev.updatedAtMs) {
              const targetId = prev?.id || rm.id;
              map.set(targetId, {
                ...rm,
                id: targetId,
                ownerId: "local",
              });
              changed = true;
              syncedCount++;
            }
          }
          for (const m of Array.from(map.values())) {
            const delTs = deletedMemoryMap.get(m.id) || 0;
            if (delTs > m.updatedAtMs) {
              map.delete(m.id);
              changed = true;
            }
          }
          if (changed) {
            const next = Array.from(map.values())
              .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
              .slice(0, 150);
            setMemories(next);
            saveLocalMemories(next);
          }
        }
      }

      // Apply deletes from tombstones when signed in
      if (activeUser) {
        for (const p of peopleRef.current) {
          const delTs = Math.max(
            deletedPersonMap.get(p.id) || 0,
            deletedPersonMap.get(p.name.toLowerCase()) || 0
          );
          if (delTs > p.updatedAtMs) {
            void deletePersonRemote(activeUser.uid, p.id).catch(() => {});
          }
        }
        for (const m of memoriesRef.current) {
          const delTs = deletedMemoryMap.get(m.id) || 0;
          if (delTs > m.updatedAtMs) {
            void deleteMemoryRemote(activeUser.uid, m.id).catch(() => {});
          }
        }
      }

      if (syncedCount > 0) {
        pushNotice(`Рой (${fromName}): память синхронизирована`, "system");
      }
    },
    [pushNotice, spatial.trackerRef]
  );

  // Real-time multi-device & secondary-camera spatial fusion hub
  const mesh = useMultiDeviceMesh({
    enabled: settings.meshEnabled,
    roomCode: settings.meshRoomCode,
    deviceName: settings.meshDeviceName,
    role: settings.meshRole,
    bearingDeg: settings.meshBearingDeg,
    sharePreview: settings.meshSharePreview,
    secondaryDeviceId: settings.secondaryDeviceId,
    primaryStream: cameraStream,
    sceneDescription: spatial.sceneDescription,
    trackerRef: spatial.trackerRef,
    capturePrimaryFrame: captureFrame,
    peopleRoster,
    ecoActive: deviceAdaptation.ecoActive,
    networkConstrained: deviceAdaptation.networkConstrained,
    deviceProfile: deviceAdaptation.profile,
    networkSignature: deviceAdaptation.networkSignature,
    bleSummary: bluetooth.hudReadingText,
    hasBleConnected: bluetooth.connectedCount > 0,
    swarmAutoOffload: settings.swarmAutoOffload,
    swarmSyncMemory: settings.swarmSyncMemory,
    onNotice: pushNotice,
    onRemoteOpticsCommand: (patch, fromName) => {
      updateSettings(patch);
      pushNotice(`оптика от ${fromName}`, "system");
    },
    onIncomingMessage: handleIncomingDeviceMessage,
    onRemoteMemorySync: handleRemoteMemorySync,
    onLocatePing: (fromName) => {
      setLocateFlashActive(true);
      playMessageChime();
      triggerHaptic("alert", settingsRef.current.hapticsEnabled);
      pushNotice(`🔦 Сигнал поиска от ${fromName}`, "system", "high");
      if (locateFlashTimerRef.current !== null) {
        window.clearTimeout(locateFlashTimerRef.current);
      }
      locateFlashTimerRef.current = window.setTimeout(() => {
        setLocateFlashActive(false);
        locateFlashTimerRef.current = null;
      }, 1800);
    },
    onAcceptLocalCamera: (deviceId, label) => {
      pendingCam2PipRef.current = true;
      updateSettings({ secondaryDeviceId: deviceId });
      pushNotice(`+ Камера: ${label}`, "system", "high");
    },
    onNewDevicePrompt: () => {
      triggerHaptic("tap", settingsRef.current.hapticsEnabled);
    },
    onRemoteKnowledge: (knowledge) => {
      if (Array.isArray(knowledge.aliases)) {
        for (const al of knowledge.aliases) {
          saveLocalLabelAlias(
            al.rawLabel,
            al.customLabel,
            al.customKind as any,
            al.notes,
            al.color
          );
          spatial.trackerRef.current?.renameLabelByText(
            al.rawLabel,
            al.customLabel,
            al.customKind as any,
            al.notes,
            al.color
          );
        }
        setLabelAliases(loadLocalLabelAliases());
        pushNotice("Синхронизированы метки из комнаты", "system");
      }
      if (knowledge.person) {
        void upsertPerson({
          name: knowledge.person.name,
          role: knowledge.person.role,
          appearance: knowledge.person.appearance,
        });
      }
    },
  });

  sendRemoteOpticsRef.current = mesh.sendRemoteOptics;
  sendMeshMessageRef.current = mesh.sendMeshMessage;
  broadcastKnowledgeRef.current = mesh.broadcastKnowledge;
  broadcastMemorySyncRef.current = mesh.broadcastMemorySync;
  offloadDetectRef.current = mesh.offloadVisionDetect;

  useEffect(() => {
    if (!pendingCam2PipRef.current) return;
    const cam2Id = `${mesh.nodeId}_cam2`;
    if (mesh.externalNodes.some((n) => n.nodeId === cam2Id)) {
      pendingCam2PipRef.current = false;
      setPipNodeId(cam2Id);
    }
  }, [mesh.externalNodes, mesh.nodeId]);

  useEffect(() => {
    fusedContextRef.current = mesh.fusedContextSummary;
  }, [mesh.fusedContextSummary]);

  useEffect(() => {
    if (mesh.discoveredRooms.length > 0) {
      saveLocalMeshRoomsCache(mesh.discoveredRooms);
    }
  }, [mesh.discoveredRooms]);

  useEffect(() => {
    if (meshHubOpen) {
      void mesh.discoverNetworkStreams(true);
    }
  }, [meshHubOpen, mesh.discoverNetworkStreams]);

  const prevLocalStreamStatusRef = useRef<"active" | "queued">("active");
  useEffect(() => {
    const prev = prevLocalStreamStatusRef.current;
    const next = mesh.localStreamStatus;
    prevLocalStreamStatusRef.current = next;
    if (prev !== "queued" && next === "queued") {
      setLobbyOpen(true);
      pushNotice(
        `Все ${mesh.lobbyState.maxActiveSlots} слотов заняты — вы в очереди #${
          mesh.localQueuePosition ?? 1
        }`,
        "system"
      );
    } else if (prev === "queued" && next === "active") {
      triggerHaptic("tap", settings.hapticsEnabled);
      pushNotice(
        mesh.localStreamSlot
          ? `Слот #${mesh.localStreamSlot} освободился — вы в эфире`
          : "Слот освободился — вы подключены в эфир",
        "system"
      );
    }
  }, [
    mesh.localStreamStatus,
    mesh.localQueuePosition,
    mesh.localStreamSlot,
    mesh.lobbyState.maxActiveSlots,
    settings.hapticsEnabled,
    pushNotice,
  ]);

  useEffect(() => {
    externalNodesRef.current = mesh.externalNodes;
    viewerBearingRef.current = mesh.effectiveViewerBearingDeg;

    const activeIds = new Set(mesh.externalNodes.map((n) => n.nodeId));
    for (const [cachedId, cachedEntry] of extImageCacheRef.current.entries()) {
      if (!activeIds.has(cachedId)) {
        cachedEntry.img.onload = null;
        cachedEntry.img.src = "";
        extImageCacheRef.current.delete(cachedId);
      }
    }

    for (const node of mesh.externalNodes) {
      if (!node.previewJpg) continue;
      const existing = extImageCacheRef.current.get(node.nodeId);
      if (existing && existing.url === node.previewJpg) continue;

      if (existing) {
        existing.img.onload = null;
        existing.img.src = "";
      }

      const img = new Image();
      const entry = { url: node.previewJpg, img, ready: false };
      img.onload = () => {
        entry.ready = true;
        extRevRef.current += 1;
      };
      img.src = node.previewJpg;
      extImageCacheRef.current.set(node.nodeId, entry);
    }
  }, [mesh.externalNodes, mesh.effectiveViewerBearingDeg]);

  // Continuous memory & image/canvas cache cleanup every 20s
  useEffect(() => {
    const timerId = window.setInterval(() => {
      const activeIds = new Set(externalNodesRef.current.map((n) => n.nodeId));
      for (const [cachedId, cachedEntry] of extImageCacheRef.current.entries()) {
        if (!activeIds.has(cachedId)) {
          cachedEntry.img.onload = null;
          cachedEntry.img.src = "";
          extImageCacheRef.current.delete(cachedId);
        }
      }
      if (activeIds.size === 0 && aiCompositeCanvasRef.current) {
        aiCompositeCanvasRef.current.width = 0;
        aiCompositeCanvasRef.current.height = 0;
        aiCompositeCanvasRef.current = null;
        aiCompositeCtxRef.current = null;
      }
    }, 20_000);
    return () => {
      window.clearInterval(timerId);
    };
  }, []);

  useEffect(() => {
    if (pipNodeId && !mesh.externalNodes.some((n) => n.nodeId === pipNodeId)) {
      setPipNodeId(null);
    }
  }, [pipNodeId, mesh.externalNodes]);

  // Keep cumulative ego-motion updating while room pins exist (even with 0 AI objects)
  useEffect(() => {
    spatial.trackerRef.current?.setHasExternalPins(
      settings.showRoomPins && roomPins.length > 0
    );
  }, [settings.showRoomPins, roomPins.length, spatial.trackerRef]);

  // Revoke pin audio object URLs on unmount
  useEffect(() => {
    return () => {
      if (pinStopTimerRef.current !== null) {
        window.clearTimeout(pinStopTimerRef.current);
      }
      pinRecorderRef.current?.stop();
      pinStreamRef.current?.getTracks().forEach((t) => t.stop());
      pinAudioRef.current?.pause();
      roomPinsRef.current.forEach((p) => {
        if (p.audioUrl) URL.revokeObjectURL(p.audioUrl);
      });
    };
  }, []);

  const stopPinRecording = useCallback(() => {
    if (pinStopTimerRef.current !== null) {
      window.clearTimeout(pinStopTimerRef.current);
      pinStopTimerRef.current = null;
    }
    try {
      pinSpeechRef.current?.stop?.();
    } catch {
      // ignore speech stop error
    }
    if (pinRecorderRef.current && pinRecorderRef.current.state !== "inactive") {
      try {
        pinRecorderRef.current.stop();
      } catch {
        // ignore recorder stop error
      }
    }
    setIsRecordingPin(false);
  }, []);

  const handleTogglePinRecord = useCallback(async () => {
    if (isRecordingPin) {
      stopPinRecording();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      pushNotice("запись голоса недоступна", "error");
      return;
    }
    try {
      const baseCum = spatial.trackerRef.current?.getCumulativeShift() ?? { x: 0, y: 0 };
      const startedAt = Date.now();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      pinStreamRef.current = stream;
      pinChunksRef.current = [];
      pinTranscriptRef.current = "";

      const win = window as unknown as {
        SpeechRecognition?: new () => {
          lang: string;
          continuous: boolean;
          interimResults: boolean;
          onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
          start: () => void;
          stop: () => void;
        };
        webkitSpeechRecognition?: new () => {
          lang: string;
          continuous: boolean;
          interimResults: boolean;
          onresult: ((ev: { results: ArrayLike<{ 0: { transcript: string } }> }) => void) | null;
          start: () => void;
          stop: () => void;
        };
      };
      const SpeechCtor = win.SpeechRecognition || win.webkitSpeechRecognition;
      if (SpeechCtor) {
        try {
          const recog = new SpeechCtor();
          recog.lang = "ru-RU";
          recog.continuous = true;
          recog.interimResults = true;
          recog.onresult = (ev) => {
            const parts: string[] = [];
            for (let i = 0; i < ev.results.length; i++) {
              const seg = ev.results[i]?.[0]?.transcript;
              if (seg) parts.push(seg.trim());
            }
            pinTranscriptRef.current = parts.join(" ").trim().slice(0, 120);
          };
          recog.start();
          pinSpeechRef.current = recog;
        } catch {
          pinSpeechRef.current = null;
        }
      }

      const recorder = new MediaRecorder(stream);
      pinRecorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) pinChunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        pinStreamRef.current = null;
        pinRecorderRef.current = null;
        const durationSec = Math.max(0.5, (Date.now() - startedAt) / 1000);
        const blob = new Blob(pinChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        const audioUrl = blob.size > 0 ? URL.createObjectURL(blob) : undefined;
        const transcript = pinTranscriptRef.current.trim();
        const label = transcript
          ? transcript.split(/\s+/).slice(0, 3).join(" ").slice(0, 24)
          : `Точка ${new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
        const pin: AnchoredRoomPin = {
          id: makeSafeId("pin"),
          label,
          transcript,
          x: 0.5,
          y: 0.5,
          depth: 0.65,
          plane: "front",
          tiltX: 0,
          tiltY: 0,
          durationSec: Math.round(durationSec * 10) / 10,
          createdAtMs: Date.now(),
          audioUrl,
          baseCumX: baseCum.x,
          baseCumY: baseCum.y,
        };
        setRoomPins((prev) => {
          const evicted = prev.slice(MAX_ROOM_PINS - 1);
          evicted.forEach((p) => {
            if (p.audioUrl) URL.revokeObjectURL(p.audioUrl);
          });
          const next = [pin, ...prev.slice(0, MAX_ROOM_PINS - 1)];
          saveStoredRoomPins(next);
          return next;
        });
        if (!settings.showRoomPins) {
          updateSettings({ showRoomPins: true });
        }
        if (transcript) {
          void upsertMemory({
            title: pin.label,
            content: transcript,
            category: "location",
          });
        }
        pushNotice(`+ точка: ${pin.label}`, "memory");
      };

      recorder.start();
      setIsRecordingPin(true);
      pushNotice("запись точки (до 8с)", "system");
      pinStopTimerRef.current = window.setTimeout(() => {
        stopPinRecording();
      }, 8000);
    } catch {
      pushNotice("нет доступа к микрофону", "error");
      setIsRecordingPin(false);
    }
  }, [
    isRecordingPin,
    pushNotice,
    settings.showRoomPins,
    spatial.trackerRef,
    stopPinRecording,
    updateSettings,
    upsertMemory,
  ]);

  const handlePlayPin = useCallback(
    (pin: AnchoredRoomPin) => {
      if (pin.audioUrl) {
        try {
          pinAudioRef.current?.pause();
          const audio = new Audio(pin.audioUrl);
          pinAudioRef.current = audio;
          void audio.play().catch(() => {
            pushNotice(pin.transcript || pin.label, "memory");
          });
        } catch {
          pushNotice(pin.transcript || pin.label, "memory");
        }
      } else {
        pushNotice(pin.transcript || pin.label, "memory");
      }
    },
    [pushNotice]
  );

  const handleRemovePin = useCallback((pinId: string) => {
    setRoomPins((prev) => {
      const target = prev.find((p) => p.id === pinId);
      if (target?.audioUrl) URL.revokeObjectURL(target.audioUrl);
      const next = prev.filter((p) => p.id !== pinId);
      saveStoredRoomPins(next);
      return next;
    });
  }, []);

  // Capture unified primary + external cameras strip frame for Gemini Live real-time vision
  const captureAiFrame = useCallback(() => {
    const extNodes = meshShareToAiRef.current ? externalNodesRef.current : [];
    const readyExt = extNodes
      .filter((n) => {
        const c = extImageCacheRef.current.get(n.nodeId);
        return Boolean(c && c.ready);
      })
      .slice(0, 3);

    const targetDim = settingsRef.current.visionResolution;
    const singleQuality =
      targetDim >= 512 ? 0.66 : targetDim >= 320 ? 0.56 : 0.48;

    if (readyExt.length === 0) {
      return captureFrame({ maxDim: targetDim, quality: singleQuality });
    }

    const t0 = performance.now();
    if (!aiCompositeCanvasRef.current) {
      aiCompositeCanvasRef.current = document.createElement("canvas");
      aiCompositeCtxRef.current = aiCompositeCanvasRef.current.getContext("2d", {
        alpha: false,
        desynchronized: true,
      });
    }
    const canvas = aiCompositeCanvasRef.current;
    const ctx = aiCompositeCtxRef.current;
    if (!ctx) return captureFrame({ maxDim: targetDim, quality: singleQuality });

    const mainW = 480;
    const mainH = 270;
    const stripHeaderH = 18;
    const stripTileH = 108;
    const totalH = mainH + stripHeaderH + stripTileH;

    if (canvas.width !== mainW || canvas.height !== totalH) {
      canvas.width = mainW;
      canvas.height = totalH;
    }

    ctx.fillStyle = "#09090b";
    ctx.fillRect(0, 0, mainW, totalH);

    // Top: live primary camera feed
    const drewPrimary = drawFrame(ctx, 0, 0, mainW, mainH);
    if (!drewPrimary) {
      ctx.fillStyle = "#18181b";
      ctx.fillRect(0, 0, mainW, mainH);
      ctx.fillStyle = "#a1a1aa";
      ctx.font = "bold 13px monospace";
      ctx.fillText("ОСНОВНАЯ КАМЕРА НЕДОСТУПНА", 16, mainH / 2);
    }

    // Bottom strip: sharp live external cameras with directional labels
    const cols = readyExt.length;
    const tileW = Math.floor(mainW / cols);
    readyExt.forEach((node, idx) => {
      const x = idx * tileW;
      const w = idx === cols - 1 ? mainW - x : tileW;
      const dir = describeRelativeDirection(
        node.bearingDeg - viewerBearingRef.current
      );
      ctx.fillStyle = "#050507";
      ctx.fillRect(x, mainH, w, stripHeaderH);
      ctx.fillStyle = "#34d399";
      ctx.font = "bold 10px monospace";
      ctx.fillText(
        `ВНЕШ: ${node.name} (${dir})`.slice(0, cols === 1 ? 42 : cols === 2 ? 24 : 15),
        x + 6,
        mainH + 13
      );
      const cached = extImageCacheRef.current.get(node.nodeId);
      if (cached?.ready) {
        ctx.drawImage(cached.img, x, mainH + stripHeaderH, w, stripTileH);
      }
      if (idx > 0) {
        ctx.fillStyle = "#27272a";
        ctx.fillRect(x, mainH, 1, stripHeaderH + stripTileH);
      }
    });

    lastAiExtRevRef.current = extRevRef.current;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.6);
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return captureFrame({ maxDim: targetDim, quality: singleQuality });
    const data = dataUrl.slice(comma + 1);
    const encodeMs = Math.max(0.1, Number((performance.now() - t0).toFixed(1)));
    const kb = Number(((data.length * 0.75) / 1024).toFixed(1));
    return {
      data,
      width: mainW,
      height: totalH,
      kb,
      encodeMs,
    };
  }, [captureFrame, drawFrame]);

  const live = useLiveAssistant({
    voiceName: settings.voiceName,
    autoGreeting: settings.autoGreeting,
    cameraFps,
    getMemorySnapshot,
    onToolCalls: handleToolCalls,
    onSpatialAnnotations: handleSpatialAnnotations,
    audioInputDeviceId: settings.bluetoothAudioInputId,
    audioOutputDeviceId: settings.bluetoothAudioOutputId,
    onSaveResetContext: (summary) => {
      if (!summary.trim()) return;
      void upsertMemory({
        title: "Контекст перед сбросом",
        content: summary.trim(),
        category: "note",
      }).catch((err) => {
        console.warn("Could not save reset context:", err);
      });
    },
    onErrorNotice: (msg) => pushNotice(msg, "error"),
  });

  const userStoppedLiveRef = useRef(false);
  const userInteractedRef = useRef(false);

  useEffect(() => {
    const onInteract = () => {
      userInteractedRef.current = true;
      if (live.state === "idle" && !userStoppedLiveRef.current) {
        void live.start();
      }
      window.removeEventListener("pointerdown", onInteract);
      window.removeEventListener("keydown", onInteract);
    };
    window.addEventListener("pointerdown", onInteract);
    window.addEventListener("keydown", onInteract);

    const timer = window.setTimeout(() => {
      if (live.state === "idle" && !userStoppedLiveRef.current) {
        void live.start().catch(() => {});
      }
    }, 1000);

    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", onInteract);
      window.removeEventListener("keydown", onInteract);
    };
  }, [live.state, live]);

  useEffect(() => {
    if (
      live.state === "error" ||
      (live.state === "idle" && userInteractedRef.current && !userStoppedLiveRef.current)
    ) {
      const restartTimer = window.setTimeout(() => {
        if (live.state === "idle" && !userStoppedLiveRef.current) {
          void live.start().catch(() => {});
        }
      }, 2500);
      return () => window.clearTimeout(restartTimer);
    }
  }, [live.state, live]);

  // Dedicated isolated video channel (separate HTTP pipe + idle scheduling, never touches /live speech WS)
  const liveVideo = useLiveVideoChannel({
    enabled: live.state === "listening" || live.state === "speaking",
    captureFrame: captureAiFrame,
    shouldSendFrame: () => {
      if (meshShareToAiRef.current && extRevRef.current !== lastAiExtRevRef.current) {
        return true;
      }
      if (!settings.showSpatialLabels || !spatial.trackerRef.current) return true;
      const change = spatial.trackerRef.current.getSceneChangeSinceLastScan();
      return (
        change.diff >= 0.022 ||
        change.movedRatio >= 0.04 ||
        change.hotRatio >= 0.015
      );
    },
    isSpeechBusy: live.isSpeechBusy,
    getPingMs: live.getPingMs,
  });

  const liveMetrics = useMemo(
    () => ({
      ...live.metrics,
      aiFps: liveVideo.videoMetrics.aiFps,
      frameWidth: liveVideo.videoMetrics.frameWidth,
      frameHeight: liveVideo.videoMetrics.frameHeight,
      frameKb: liveVideo.videoMetrics.frameKb,
      encodeMs: liveVideo.videoMetrics.encodeMs,
    }),
    [live.metrics, liveVideo.videoMetrics]
  );

  useEffect(() => {
    sendDirectVideoFrameRef.current = liveVideo.sendExternalFrame;
  }, [liveVideo.sendExternalFrame]);
  useEffect(() => {
    sendTextPromptRef.current = live.sendTextPrompt;
  }, [live.sendTextPrompt]);
  useEffect(() => {
    liveStateRef.current = live.state;
  }, [live.state]);

  const userFirstName = user?.displayName?.split(" ")[0];
  const greetingVariants = [
    userFirstName
      ? `Привет, ${userFirstName}! Я Лиа, я рядом. Вижу дорогу.`
      : "Привет! Я Лиа, я рядом. Вижу дорогу.",
    userFirstName
      ? `Здравствуй, ${userFirstName}. Я Лиа, всё вижу чётко. Можем идти.`
      : "Здравствуй. Я Лиа, всё вижу чётко. Можем идти.",
    userFirstName
      ? `Привет-привет, ${userFirstName}! Это Лиа, твои глаза на связи.`
      : "Привет-привет! Это Лиа, твои глаза на связи.",
    userFirstName
      ? `Привет, ${userFirstName}! Я на месте, держу обзор. Вперёд?`
      : "Привет! Я на месте, держу обзор. Вперёд?",
    userFirstName
      ? `Привет, ${userFirstName}. Я в твоём ухе, дорога чистая.`
      : "Привет. Я в твоём ухе, дорога чистая.",
  ];
  const [greetingText] = useState(
    () => greetingVariants[Math.floor(Math.random() * greetingVariants.length)]
  );

  // Push updated memory, visible spatial labels, external-camera, Bluetooth, environment & filter context into active live session
  useEffect(() => {
    if (live.state === "listening" || live.state === "speaking") {
      const parts = [buildMemorySnapshot(people, memories)];
      const visibleLabels = spatial.trackerRef.current?.getVisibleLabelsSummary();
      if (visibleLabels) parts.push(visibleLabels);
      if (mesh.fusedContextSummary) parts.push(mesh.fusedContextSummary);
      if (bluetooth.spatialContextSummary) parts.push(bluetooth.spatialContextSummary);
      if (environment.contextSummary) parts.push(environment.contextSummary);
      if (workerFilters.contextSummary) parts.push(workerFilters.contextSummary);
      live.sendContextUpdate(parts.join("\n\n"));
    }
  }, [
    people,
    memories,
    spatial.trackedCount,
    spatial.sceneDescription,
    spatial.trackerRef,
    labelAliases,
    mesh.fusedContextSummary,
    bluetooth.spatialContextSummary,
    environment.contextSummary,
    workerFilters.contextSummary,
    live.state,
    live.sendContextUpdate,
  ]);

  // Feed live pipeline timings and performance metrics into systemDiagnostics collector
  useEffect(() => {
    let workersTotalMs = 12.0;
    if (workerFilters.telemetry?.workerComputeMs) {
      const vals = Object.values(workerFilters.telemetry.workerComputeMs);
      if (vals.length > 0) {
        workersTotalMs = vals.reduce((a, b) => a + b, 0);
      }
    }
    systemDiagnostics.updateTimings({
      captureMs: liveMetrics.encodeMs > 0 ? liveMetrics.encodeMs : 8.2,
      trackerMs: (spatial.detectMs ?? 0) > 0 ? (spatial.detectMs ?? 11.4) : 11.4,
      workersMs: Number(workersTotalMs.toFixed(1)),
      networkPingMs: mesh.meshPingMs,
      geminiLiveRttMs: liveMetrics.pingMs,
      uiFps: liveMetrics.cameraFps > 0 ? Math.round(liveMetrics.cameraFps) : 60,
      activeTracks: spatial.trackedCount,
    });
  }, [
    liveMetrics.encodeMs,
    liveMetrics.cameraFps,
    liveMetrics.pingMs,
    spatial.detectMs,
    spatial.trackedCount,
    mesh.meshPingMs,
    workerFilters.telemetry.workerComputeMs,
  ]);

  useEffect(() => {
    setLiveKeepAwake(
      live.state === "listening" || live.state === "speaking" || live.state === "connecting"
    );
  }, [live.state]);

  const requestMobileFullscreen = useCallback(async (): Promise<boolean> => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
    };
    if (doc.fullscreenElement || doc.webkitFullscreenElement) {
      setAwaitingFsTap(false);
      return true;
    }
    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
      mozRequestFullScreen?: () => Promise<void> | void;
    };
    try {
      if (typeof el.requestFullscreen === "function") {
        try {
          await el.requestFullscreen({ navigationUI: "hide" });
        } catch {
          await el.requestFullscreen();
        }
        setAwaitingFsTap(false);
        return true;
      }
      if (typeof el.webkitRequestFullscreen === "function") {
        await el.webkitRequestFullscreen();
        setAwaitingFsTap(false);
        return true;
      }
      if (typeof el.mozRequestFullScreen === "function") {
        await el.mozRequestFullScreen();
        setAwaitingFsTap(false);
        return true;
      }
    } catch {
      // Mobile browsers may block requestFullscreen outside a direct tap gesture
    }
    return false;
  }, []);

  const exitMobileFullscreen = useCallback(async () => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    try {
      if (doc.fullscreenElement && typeof doc.exitFullscreen === "function") {
        await doc.exitFullscreen();
      } else if (
        doc.webkitFullscreenElement &&
        typeof doc.webkitExitFullscreen === "function"
      ) {
        await doc.webkitExitFullscreen();
      }
    } catch {
      // ignore exit fullscreen errors
    }
  }, []);

  // Track fullscreen changes (standard + Safari webkit)
  useEffect(() => {
    const onFsChange = () => {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
      };
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
      setIsFullscreen(active);
      if (active) {
        setAwaitingFsTap(false);
      } else {
        autoFullscreenRef.current = false;
      }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange);
    };
  }, []);

  // Track mobile orientation & auto-enter fullscreen when rotated to landscape in Cardboard mode
  useEffect(() => {
    const detectLandscape = (): boolean => {
      const orientType = screen.orientation?.type;
      if (orientType && orientType.startsWith("landscape")) return true;
      if (orientType && orientType.startsWith("portrait")) return false;
      return window.innerWidth > window.innerHeight;
    };

    const syncOrientation = () => {
      const next = detectLandscape();
      setIsLandscape(next);
    };

    syncOrientation();
    window.addEventListener("orientationchange", syncOrientation);
    window.addEventListener("resize", syncOrientation);
    screen.orientation?.addEventListener?.("change", syncOrientation);
    return () => {
      window.removeEventListener("orientationchange", syncOrientation);
      window.removeEventListener("resize", syncOrientation);
      screen.orientation?.removeEventListener?.("change", syncOrientation);
    };
  }, []);

  const prevLandscapeRef = useRef<boolean>(isLandscape);
  useEffect(() => {
    const wasLandscape = prevLandscapeRef.current;
    prevLandscapeRef.current = isLandscape;
    const isTouchMobile =
      window.matchMedia?.("(pointer: coarse)")?.matches ||
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

    if (!settings.cardboardMode) {
      setAwaitingFsTap(false);
      return;
    }

    if (isLandscape && isTouchMobile) {
      // Collapse browser chrome in mobile viewports even before/without native Fullscreen API
      window.scrollTo(0, 1);
      if (!wasLandscape && !isFullscreen) {
        void requestMobileFullscreen().then((ok) => {
          if (ok) {
            autoFullscreenRef.current = true;
          } else {
            // Browser blocked auto-fullscreen on rotate; trigger seamlessly on the very first touch
            setAwaitingFsTap(true);
          }
        });
      }
    } else if (!isLandscape && isTouchMobile) {
      setAwaitingFsTap(false);
      if (wasLandscape && autoFullscreenRef.current && !settings.immersionMode) {
        autoFullscreenRef.current = false;
        void exitMobileFullscreen();
      }
    }
  }, [
    isLandscape,
    isFullscreen,
    settings.cardboardMode,
    settings.immersionMode,
    requestMobileFullscreen,
    exitMobileFullscreen,
  ]);

  const effectiveImmersion =
    settings.immersionMode || (settings.cardboardMode && isLandscape);

  const revealImmersionChromeTemporarily = useCallback(() => {
    setImmersionChromeVisible(true);
    if (immersionTimerRef.current !== null) {
      window.clearTimeout(immersionTimerRef.current);
    }
    immersionTimerRef.current = window.setTimeout(() => {
      setImmersionChromeVisible(false);
      immersionTimerRef.current = null;
    }, 3400);
  }, []);

  useEffect(() => {
    if (!effectiveImmersion) {
      setImmersionChromeVisible(false);
      if (immersionTimerRef.current !== null) {
        window.clearTimeout(immersionTimerRef.current);
        immersionTimerRef.current = null;
      }
      return;
    }
    revealImmersionChromeTemporarily();
    return () => {
      if (immersionTimerRef.current !== null) {
        window.clearTimeout(immersionTimerRef.current);
        immersionTimerRef.current = null;
      }
    };
  }, [effectiveImmersion, revealImmersionChromeTemporarily]);

  const toggleFullImmersion = useCallback(async () => {
    const nextImmersion = !settings.immersionMode;
    updateSettings({ immersionMode: nextImmersion });
    if (nextImmersion) {
      const ok = await requestMobileFullscreen();
      if (!ok) setAwaitingFsTap(true);
      if (settings.cardboardMode) {
        const orient = screen.orientation as unknown as {
          lock?: (mode: string) => Promise<void>;
        };
        await orient?.lock?.("landscape").catch(() => {});
      }
    } else {
      setAwaitingFsTap(false);
      await exitMobileFullscreen();
    }
  }, [
    settings.cardboardMode,
    settings.immersionMode,
    updateSettings,
    requestMobileFullscreen,
    exitMobileFullscreen,
  ]);

  const handleToggleCardboard = useCallback(async () => {
    const nextCardboard = !settings.cardboardMode;
    updateSettings({ cardboardMode: nextCardboard });
    const orient = screen.orientation as unknown as {
      lock?: (mode: string) => Promise<void>;
      unlock?: () => void;
    };
    if (nextCardboard) {
      const ok = await requestMobileFullscreen();
      if (ok) autoFullscreenRef.current = true;
      try {
        await orient?.lock?.("landscape");
      } catch {
        // ignore if device requires native fullscreen or browser disallows orientation lock
      }
    } else {
      setAwaitingFsTap(false);
      try {
        orient?.unlock?.();
      } catch {
        // ignore
      }
      if (autoFullscreenRef.current && !settings.immersionMode) {
        autoFullscreenRef.current = false;
        await exitMobileFullscreen();
      }
    }
  }, [
    settings.cardboardMode,
    settings.immersionMode,
    updateSettings,
    requestMobileFullscreen,
    exitMobileFullscreen,
  ]);

  // Keyboard shortcuts: F toggles Full Immersion + Fullscreen; Escape exits Full Immersion
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT")
      ) {
        return;
      }
      if (e.key === "Escape" && settings.immersionMode) {
        updateSettings({ immersionMode: false });
      } else if ((e.key === "f" || e.key === "F" || e.key === "а" || e.key === "А") && !e.metaKey && !e.ctrlKey) {
        void toggleFullImmersion();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [settings.immersionMode, toggleFullImmersion, updateSettings]);



  const handleSelectMeshNode = useCallback(
    (node: MeshNodeTelemetry) => {
      triggerHaptic("tap", settingsRef.current.hapticsEnabled);
      if (
        pipNodeId !== node.nodeId &&
        !node.nodeId.endsWith("_cam2") &&
        !mesh.remoteStreams.has(node.nodeId)
      ) {
        mesh.requestPeerStream(node.nodeId);
      }
      setPipNodeId((prev) => (prev === node.nodeId ? null : node.nodeId));
    },
    [mesh, pipNodeId]
  );

  const handleToggleLive = useCallback(() => {
    triggerHaptic("live", settingsRef.current.hapticsEnabled);
    if (live.state === "idle" || live.state === "error") {
      userStoppedLiveRef.current = false;
      void live.start();
    } else {
      userStoppedLiveRef.current = true;
      live.stop();
    }
  }, [live]);

  const handleSignIn = useCallback(async () => {
    setAuthLoading(true);
    try {
      await signInWithGoogle();
      pushNotice("облако подключено", "system");
    } catch (err) {
      console.error("Sign in error:", err);
      pushNotice("не удалось войти в google", "error");
    } finally {
      setAuthLoading(false);
    }
  }, [pushNotice]);

  const handleSignOut = useCallback(async () => {
    try {
      await signOutAccount();
      pushNotice("выход из облака", "system");
    } catch (err) {
      console.error("Sign out error:", err);
    }
  }, [pushNotice]);

  // Double-tap screen in Cardboard/Immersion mode toggles live voice; single tap enters pending fullscreen & reveals controls
  const handleViewportClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (
        memoryOpen ||
        opticsOpen ||
        meshHubOpen ||
        bluetoothOpen ||
        voiceSearchOpen ||
        mobileMoreOpen
      ) {
        return;
      }
      if (awaitingFsTap || (settings.cardboardMode && isLandscape && !isFullscreen)) {
        void requestMobileFullscreen().then((ok) => {
          if (ok) autoFullscreenRef.current = true;
        });
      }
      const now = Date.now();
      if (effectiveImmersion) {
        if (settings.cardboardMode && now - lastTapRef.current < 320) {
          handleToggleLive();
          lastTapRef.current = 0;
          return;
        }
        lastTapRef.current = now;
        revealImmersionChromeTemporarily();
        return;
      }
      if (settings.cardboardMode) {
        if (now - lastTapRef.current < 320) {
          handleToggleLive();
          lastTapRef.current = 0;
          return;
        }
        lastTapRef.current = now;
        setStereoControlsVisible((v) => !v);
        return;
      }
      // Double-tap left/right viewport edges on mobile/touch toggles Full Immersion
      const w = window.innerWidth || 1;
      const edgePx = w * 0.16;
      const side: "left" | "right" | null =
        e.clientX <= edgePx ? "left" : e.clientX >= w - edgePx ? "right" : null;
      if (side) {
        const prev = lastEdgeTapRef.current;
        if (prev.side === side && now - prev.ts < 320) {
          lastEdgeTapRef.current = { ts: 0, side };
          triggerHaptic("tap", settingsRef.current.hapticsEnabled);
          void toggleFullImmersion();
        } else {
          lastEdgeTapRef.current = { ts: now, side };
        }
      }
    },
    [
      awaitingFsTap,
      bluetoothOpen,
      effectiveImmersion,
      handleToggleLive,
      isFullscreen,
      isLandscape,
      memoryOpen,
      meshHubOpen,
      mobileMoreOpen,
      opticsOpen,
      requestMobileFullscreen,
      revealImmersionChromeTemporarily,
      settings.cardboardMode,
      toggleFullImmersion,
      voiceSearchOpen,
    ]
  );

  const cycleSwipeCamera = useCallback(
    (dir: 1 | -1) => {
      const ext = mesh.externalNodes;
      triggerHaptic("tap", settingsRef.current.hapticsEnabled);
      if (ext.length === 0) {
        const nextFacing =
          settingsRef.current.facingMode === "environment" ? "user" : "environment";
        updateSettings({ facingMode: nextFacing });
        pushNotice(
          nextFacing === "user" ? "Камера: фронтальная" : "Камера: основная",
          "system"
        );
        return;
      }

      // Cycle: env -> user -> ext[0..n-1] -> env
      if (!pipNodeId) {
        if (dir > 0) {
          if (settingsRef.current.facingMode === "environment") {
            updateSettings({ facingMode: "user" });
            pushNotice("Камера: фронтальная", "system");
          } else {
            const target = ext[0];
            if (!target.nodeId.endsWith("_cam2") && !mesh.remoteStreams.has(target.nodeId)) {
              mesh.requestPeerStream(target.nodeId);
            }
            setPipNodeId(target.nodeId);
            pushNotice(`Окно роя: ${target.name}`, "system");
          }
        } else {
          if (settingsRef.current.facingMode === "user") {
            updateSettings({ facingMode: "environment" });
            pushNotice("Камера: основная", "system");
          } else {
            const target = ext[ext.length - 1];
            if (!target.nodeId.endsWith("_cam2") && !mesh.remoteStreams.has(target.nodeId)) {
              mesh.requestPeerStream(target.nodeId);
            }
            setPipNodeId(target.nodeId);
            pushNotice(`Окно роя: ${target.name}`, "system");
          }
        }
        return;
      }

      const idx = ext.findIndex((n) => n.nodeId === pipNodeId);
      const nextIdx = idx + dir;
      if (nextIdx >= 0 && nextIdx < ext.length) {
        const target = ext[nextIdx];
        if (!target.nodeId.endsWith("_cam2") && !mesh.remoteStreams.has(target.nodeId)) {
          mesh.requestPeerStream(target.nodeId);
        }
        setPipNodeId(target.nodeId);
        pushNotice(`Окно роя: ${target.name}`, "system");
      } else {
        setPipNodeId(null);
        updateSettings({ facingMode: dir > 0 ? "environment" : "user" });
        pushNotice(
          dir > 0 ? "Камера: основная" : "Камера: фронтальная",
          "system"
        );
      }
    },
    [mesh, pipNodeId, pushNotice, updateSettings]
  );

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const handleViewportTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      clearLongPressTimer();
      if (e.touches.length !== 1) return;
      const targetEl = e.target as HTMLElement | null;
      const isControl = Boolean(
        targetEl?.closest(
          "button, a, input, textarea, select, form, [role='dialog'], [role='toolbar'], nav"
        )
      );
      const t = e.touches[0];
      touchGestureRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        startTime: Date.now(),
        moved: false,
        longPressFired: false,
        ignored:
          isControl ||
          memoryOpen ||
          opticsOpen ||
          meshHubOpen ||
          bluetoothOpen ||
          voiceSearchOpen ||
          mobileMoreOpen,
      };
      if (touchGestureRef.current.ignored || settings.cardboardMode) return;

      const xNorm = Math.max(0.05, Math.min(0.95, t.clientX / Math.max(1, window.innerWidth)));
      const yNorm = Math.max(0.05, Math.min(0.95, t.clientY / Math.max(1, window.innerHeight)));
      longPressTimerRef.current = window.setTimeout(() => {
        const g = touchGestureRef.current;
        if (!g || g.ignored || g.moved) return;
        g.longPressFired = true;
        triggerHaptic("ping", settingsRef.current.hapticsEnabled);
        if (mesh.externalNodes.length > 0) {
          mesh.sendSpatialPing("all", xNorm, yNorm, "Точка");
          pushNotice("📍 Пинг точки отправлен в рой", "system");
        } else {
          pushNotice("📍 Точка отмечена в кадре", "system");
        }
      }, 540);
    },
    [
      bluetoothOpen,
      clearLongPressTimer,
      memoryOpen,
      mesh,
      meshHubOpen,
      mobileMoreOpen,
      opticsOpen,
      pushNotice,
      settings.cardboardMode,
      voiceSearchOpen,
    ]
  );

  const handleViewportTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const g = touchGestureRef.current;
      if (!g || g.ignored || e.touches.length !== 1) return;
      const t = e.touches[0];
      g.lastX = t.clientX;
      g.lastY = t.clientY;
      if (
        !g.moved &&
        (Math.abs(t.clientX - g.startX) > 14 || Math.abs(t.clientY - g.startY) > 14)
      ) {
        g.moved = true;
        clearLongPressTimer();
      }
    },
    [clearLongPressTimer]
  );

  const handleViewportTouchEnd = useCallback(() => {
    clearLongPressTimer();
    const g = touchGestureRef.current;
    touchGestureRef.current = null;
    if (!g || g.ignored || g.longPressFired) return;
    if (settings.cardboardMode) return;
    const dx = g.lastX - g.startX;
    const dy = g.lastY - g.startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const dt = Date.now() - g.startTime;
    if (dt > 800) return;

    // Horizontal swipe switches cameras / external PiP nodes
    if (absX > 64 && absX > absY * 1.55) {
      cycleSwipeCamera(dx < 0 ? 1 : -1);
      return;
    }

    // Bottom-edge swipe up opens the one-handed More tools sheet
    if (
      !effectiveImmersion &&
      g.startY > window.innerHeight * 0.76 &&
      dy < -54 &&
      absY > absX * 1.4
    ) {
      triggerHaptic("tap", settingsRef.current.hapticsEnabled);
      setMobileMoreOpen(true);
    }
  }, [clearLongPressTimer, cycleSwipeCamera, effectiveImmersion, settings.cardboardMode]);

  const handleViewportTouchCancel = useCallback(() => {
    clearLongPressTimer();
    touchGestureRef.current = null;
  }, [clearLongPressTimer]);

  const isLive =
    live.state === "listening" ||
    live.state === "speaking" ||
    live.state === "connecting";

  const halfConvergence = settings.hudConvergencePx / 2;
  const leftCamOffsetX = -settings.eyeSeparationPx + settings.stereoCameraOffsetPx;
  const rightCamOffsetX = settings.eyeSeparationPx - settings.stereoCameraOffsetPx;
  const immersionRatio = Math.max(
    0,
    Math.min(1, settings.cardboardImmersion / 100)
  );
  const effectiveCardboardDistortion = Number(
    (settings.lensDistortion * (0.25 + immersionRatio * 1.15)).toFixed(3)
  );
  const effectiveCardboardDepth = Number(
    (settings.stereoDepthScale * (0.4 + immersionRatio * 0.92)).toFixed(2)
  );
  const eyeCornerRadiusPx = Math.round(immersionRatio * 22);
  const vignetteClearPct = Math.round(68 - immersionRatio * 26);
  const vignetteMidAlpha = (0.12 + immersionRatio * 0.44).toFixed(2);
  const vignetteEdgeAlpha = (0.18 + immersionRatio * 0.78).toFixed(2);
  const binocularVignetteBg = `radial-gradient(ellipse at center, transparent ${vignetteClearPct}%, rgba(0,0,0,${vignetteMidAlpha}) 84%, rgba(0,0,0,${vignetteEdgeAlpha}) 100%)`;

  return (
    <div
      className="fixed inset-0 h-dvh w-screen overflow-hidden bg-black text-white select-none"
      onClick={handleViewportClick}
      onTouchStart={handleViewportTouchStart}
      onTouchMove={handleViewportTouchMove}
      onTouchEnd={handleViewportTouchEnd}
      onTouchCancel={handleViewportTouchCancel}
    >
      {/* VIDEO LAYER: Mono or Cardboard Dual-Eye Stereo SBS */}
      {settings.cardboardMode ? (
        <div
          className="absolute inset-0 grid w-full h-full bg-black"
          style={{
            gridTemplateColumns: "1fr 1fr",
            columnGap: `${settings.cardboardEyeGapPx}px`,
          }}
        >
          {/* Left Eye */}
          <div
            className="relative h-full w-full overflow-hidden"
            style={{ borderRadius: `${eyeCornerRadiusPx}px` }}
          >
            {settings.videoEnabled ? (
              <div className={emVisionHideRawVideo ? "absolute inset-0 opacity-0 pointer-events-none" : "absolute inset-0"}>
                <VideoPane
                  stream={cameraStream}
                  facingMode={settings.facingMode}
                  offsetX={leftCamOffsetX}
                  zoom={settings.lensZoom}
                  distortion={effectiveCardboardDistortion}
                  eyeSign={1}
                  stereoDepth={effectiveCardboardDepth}
                  trackerRef={spatial.trackerRef}
                />
              </div>
            ) : (
              <SensorOnlyViewport
                compass={compass.snapshot}
                bluetoothDevices={bluetooth.devices}
                externalNodes={mesh.externalNodes}
                customStreams={mesh.customStreams}
                audioLevel={live.audioLevel}
                waveformSamplesRef={live.waveformSamplesRef}
                liveState={live.state}
                onEnableVideo={() => updateSettings({ videoEnabled: true })}
              />
            )}
            <StreamFilterOverlay
              activeFilters={settings.activeStreamFilters}
              renderState={workerFilters.renderState}
              layerCanvasesRef={workerFilters.layerCanvasesRef}
              subscribeLayerDraw={workerFilters.subscribeLayerDraw}
              compass={compass.snapshot}
              facingMode={settings.facingMode}
              offsetX={leftCamOffsetX}
              zoom={settings.lensZoom}
              compact
            />
            {emVisionActive && (
              <Suspense fallback={null}>
                <EmVisionOverlay
                  active={emVisionActive}
                  hideVideo={settings.emVisionHideVideo}
                  anomalySearchMode={settings.anomalySearchMode}
                  magneticGain={settings.magneticFieldGain}
                  hasVideoStream={Boolean(settings.videoEnabled && cameraStream)}
                  trackerRef={spatial.trackerRef}
                  renderState={workerFilters.renderState}
                  layerCanvasesRef={workerFilters.layerCanvasesRef}
                  compass={compass.snapshot}
                  bluetoothDevices={bluetooth.devices}
                  externalNodes={mesh.externalNodes}
                  viewerBearingDeg={mesh.effectiveViewerBearingDeg}
                  facingMode={settings.facingMode}
                  offsetX={leftCamOffsetX}
                  zoom={settings.lensZoom}
                  compact
                />
              </Suspense>
            )}
            <SpatialLabelsLayer
              trackerRef={spatial.trackerRef}
              stream={cameraStream}
              enabled={settings.showSpatialLabels}
              facingMode={settings.facingMode}
              offsetX={leftCamOffsetX}
              zoom={settings.lensZoom}
              lensDistortion={effectiveCardboardDistortion}
              hudConvergencePx={halfConvergence}
              eyeSign={1}
              compact
              showFaceMask={settings.showFaceMask}
              showSkeletons={settings.showSkeletons}
              showRoomPins={settings.showRoomPins}
              showReticle={settings.showReticle}
              gazeInteract={settings.gazeInteract}
              floorTiltOffsetDeg={settings.floorTiltOffsetDeg}
              horizonRollOffsetDeg={settings.horizonRollOffsetDeg}
              stereoDepthScale={effectiveCardboardDepth}
              faceMaskScale={settings.faceMaskScale}
              calibrating={opticsOpen}
              roomPins={roomPins}
              peopleProfiles={people}
              onPlayPin={handlePlayPin}
              onRemovePin={handleRemovePin}
            />
            <HudOverlay
              eyeOffsetPx={halfConvergence}
              isStereo
              darkSurface={isDarkViewportSurface}
              state={live.state}
              isMuted={live.isMuted}
              audioLevel={live.audioLevel}
              waveformSamplesRef={live.waveformSamplesRef}
              transcripts={live.transcripts}
              metrics={liveMetrics}
              peopleCount={people.length}
              memoriesCount={memories.length}
              notices={notices}
              showReticle={settings.showReticle}
              showSubtitles={settings.showSubtitles}
              showMetrics={settings.showMetrics}
              showSpatialLabels={settings.showSpatialLabels}
              sceneDescription={spatial.sceneDescription}
              trackedCount={spatial.trackedCount}
              detectMs={spatial.detectMs}
              isStaticPaused={spatial.isStaticPaused}
              isRateLimited={spatial.isRateLimited}
              cameraError={cameraError}
              isSynced={Boolean(user)}
              greetingText={greetingText}
              immersionMode={effectiveImmersion}
              meshNodesCount={mesh.externalNodes.length}
              meshConnected={mesh.connected}
              meshNodes={mesh.externalNodes}
              bluetoothCount={bluetooth.connectedCount}
              bluetoothReadingText={bluetooth.hudReadingText}
              bluetoothAlert={bluetooth.hasObstacleAlert}
              onOpenMesh={() => setMeshHubOpen(true)}
              onOpenLobby={() => setLobbyOpen(true)}
              onOpenBluetooth={() => setBluetoothOpen(true)}
              onSelectMeshNode={handleSelectMeshNode}
              lobbyActiveCount={mesh.lobbyState.activeCount}
              lobbyQueueCount={mesh.lobbyState.queueCount}
              lobbyMaxSlots={mesh.lobbyState.maxActiveSlots}
              localStreamStatus={mesh.localStreamStatus}
              localQueuePosition={mesh.localQueuePosition}
            />
            <EdgeRadarOverlay
              nodes={mesh.externalNodes}
              viewerBearingDeg={mesh.effectiveViewerBearingDeg}
              eyeOffsetPx={halfConvergence}
              isStereo
              darkSurface={isDarkViewportSurface}
              enabled={settings.showEdgeRadar}
              onSelectNode={handleSelectMeshNode}
            />
            {(() => {
              const stereoPip = pipNodeId
                ? mesh.externalNodes.find((n) => n.nodeId === pipNodeId) || null
                : null;
              if (!stereoPip) return null;
              const stereoStream = stereoPip.nodeId.endsWith("_cam2")
                ? mesh.secondaryStream
                : mesh.remoteStreams.get(stereoPip.nodeId) ?? null;
              const pipEntities = stereoPip.entities;
              return (
                <div
                  className="pointer-events-auto absolute bottom-10 right-3 w-32 aspect-video bg-black/90 border border-white/30 overflow-hidden z-20"
                  style={{ transform: `translate3d(${halfConvergence}px, 0, 0)` }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <RemoteVideoView
                    stream={stereoStream}
                    fallbackJpg={stereoPip.previewJpg}
                    alt={stereoPip.name}
                    className="w-full h-full object-cover block"
                  />
                  <RemoteStreamLabelsOverlay
                    entities={pipEntities}
                    isLiveStream={Boolean(stereoStream)}
                    p2pActive={stereoPip.p2pStatus === "open"}
                    p2pLatencyMs={stereoPip.p2pLatencyMs}
                    spatialPings={mesh.spatialPings}
                    compact
                    showLabels={settings.showSpatialLabels}
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPipNodeId(null);
                    }}
                    className="absolute top-0.5 right-0.5 z-10 w-4 h-4 flex items-center justify-center bg-black/75 text-white/80 hover:text-white border border-white/20 text-[9px] leading-none"
                    title="Закрыть поток"
                  >
                    ×
                  </button>
                  <div className="pointer-events-none absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/80 to-transparent px-1 py-0.5 text-[7px] font-mono text-white/85 truncate">
                    {stereoPip.name}
                  </div>
                </div>
              );
            })()}
            {/* Optical binocular aperture vignette */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background: binocularVignetteBg,
                borderRadius: `${eyeCornerRadiusPx}px`,
                boxShadow:
                  immersionRatio > 0.05
                    ? `inset 0 0 ${Math.round(14 + immersionRatio * 34)}px rgba(0,0,0,${(0.25 + immersionRatio * 0.65).toFixed(2)})`
                    : undefined,
              }}
              aria-hidden="true"
            />
          </div>

          {/* Right Eye */}
          <div
            className="relative h-full w-full overflow-hidden"
            style={{ borderRadius: `${eyeCornerRadiusPx}px` }}
          >
            {settings.videoEnabled ? (
              <div className={emVisionHideRawVideo ? "absolute inset-0 opacity-0 pointer-events-none" : "absolute inset-0"}>
                <VideoPane
                  stream={cameraStream}
                  facingMode={settings.facingMode}
                  offsetX={rightCamOffsetX}
                  zoom={settings.lensZoom}
                  distortion={effectiveCardboardDistortion}
                  eyeSign={-1}
                  stereoDepth={effectiveCardboardDepth}
                  trackerRef={spatial.trackerRef}
                />
              </div>
            ) : (
              <SensorOnlyViewport
                compass={compass.snapshot}
                bluetoothDevices={bluetooth.devices}
                externalNodes={mesh.externalNodes}
                customStreams={mesh.customStreams}
                audioLevel={live.audioLevel}
                waveformSamplesRef={live.waveformSamplesRef}
                liveState={live.state}
                onEnableVideo={() => updateSettings({ videoEnabled: true })}
              />
            )}
            <StreamFilterOverlay
              activeFilters={settings.activeStreamFilters}
              renderState={workerFilters.renderState}
              layerCanvasesRef={workerFilters.layerCanvasesRef}
              subscribeLayerDraw={workerFilters.subscribeLayerDraw}
              compass={compass.snapshot}
              facingMode={settings.facingMode}
              offsetX={rightCamOffsetX}
              zoom={settings.lensZoom}
              compact
            />
            {emVisionActive && (
              <Suspense fallback={null}>
                <EmVisionOverlay
                  active={emVisionActive}
                  hideVideo={settings.emVisionHideVideo}
                  anomalySearchMode={settings.anomalySearchMode}
                  magneticGain={settings.magneticFieldGain}
                  hasVideoStream={Boolean(settings.videoEnabled && cameraStream)}
                  trackerRef={spatial.trackerRef}
                  renderState={workerFilters.renderState}
                  layerCanvasesRef={workerFilters.layerCanvasesRef}
                  compass={compass.snapshot}
                  bluetoothDevices={bluetooth.devices}
                  externalNodes={mesh.externalNodes}
                  viewerBearingDeg={mesh.effectiveViewerBearingDeg}
                  facingMode={settings.facingMode}
                  offsetX={rightCamOffsetX}
                  zoom={settings.lensZoom}
                  compact
                />
              </Suspense>
            )}
            <SpatialLabelsLayer
              trackerRef={spatial.trackerRef}
              stream={cameraStream}
              enabled={settings.showSpatialLabels}
              facingMode={settings.facingMode}
              offsetX={rightCamOffsetX}
              zoom={settings.lensZoom}
              lensDistortion={effectiveCardboardDistortion}
              hudConvergencePx={halfConvergence}
              eyeSign={-1}
              compact
              showFaceMask={settings.showFaceMask}
              showSkeletons={settings.showSkeletons}
              showRoomPins={settings.showRoomPins}
              showReticle={settings.showReticle}
              gazeInteract={settings.gazeInteract}
              floorTiltOffsetDeg={settings.floorTiltOffsetDeg}
              horizonRollOffsetDeg={settings.horizonRollOffsetDeg}
              stereoDepthScale={effectiveCardboardDepth}
              faceMaskScale={settings.faceMaskScale}
              calibrating={opticsOpen}
              roomPins={roomPins}
              peopleProfiles={people}
              onPlayPin={handlePlayPin}
              onRemovePin={handleRemovePin}
            />
            <HudOverlay
              eyeOffsetPx={-halfConvergence}
              isStereo
              darkSurface={isDarkViewportSurface}
              state={live.state}
              isMuted={live.isMuted}
              audioLevel={live.audioLevel}
              waveformSamplesRef={live.waveformSamplesRef}
              transcripts={live.transcripts}
              metrics={liveMetrics}
              peopleCount={people.length}
              memoriesCount={memories.length}
              notices={notices}
              showReticle={settings.showReticle}
              showSubtitles={settings.showSubtitles}
              showMetrics={settings.showMetrics}
              showSpatialLabels={settings.showSpatialLabels}
              sceneDescription={spatial.sceneDescription}
              trackedCount={spatial.trackedCount}
              detectMs={spatial.detectMs}
              isStaticPaused={spatial.isStaticPaused}
              isRateLimited={spatial.isRateLimited}
              cameraError={cameraError}
              isSynced={Boolean(user)}
              greetingText={greetingText}
              immersionMode={effectiveImmersion}
              meshNodesCount={mesh.externalNodes.length}
              meshConnected={mesh.connected}
              meshNodes={mesh.externalNodes}
              bluetoothCount={bluetooth.connectedCount}
              bluetoothReadingText={bluetooth.hudReadingText}
              bluetoothAlert={bluetooth.hasObstacleAlert}
              onOpenMesh={() => setMeshHubOpen(true)}
              onOpenLobby={() => setLobbyOpen(true)}
              onOpenBluetooth={() => setBluetoothOpen(true)}
              onSelectMeshNode={handleSelectMeshNode}
              lobbyActiveCount={mesh.lobbyState.activeCount}
              lobbyQueueCount={mesh.lobbyState.queueCount}
              lobbyMaxSlots={mesh.lobbyState.maxActiveSlots}
              localStreamStatus={mesh.localStreamStatus}
              localQueuePosition={mesh.localQueuePosition}
            />
            <EdgeRadarOverlay
              nodes={mesh.externalNodes}
              viewerBearingDeg={mesh.effectiveViewerBearingDeg}
              eyeOffsetPx={-halfConvergence}
              isStereo
              darkSurface={isDarkViewportSurface}
              enabled={settings.showEdgeRadar}
              onSelectNode={handleSelectMeshNode}
            />
            {(() => {
              const stereoPip = pipNodeId
                ? mesh.externalNodes.find((n) => n.nodeId === pipNodeId) || null
                : null;
              if (!stereoPip) return null;
              const stereoStream = stereoPip.nodeId.endsWith("_cam2")
                ? mesh.secondaryStream
                : mesh.remoteStreams.get(stereoPip.nodeId) ?? null;
              const pipEntities = stereoPip.entities;
              return (
                <div
                  className="pointer-events-auto absolute bottom-10 right-3 w-32 aspect-video bg-black/90 border border-white/30 overflow-hidden z-20"
                  style={{ transform: `translate3d(${-halfConvergence}px, 0, 0)` }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <RemoteVideoView
                    stream={stereoStream}
                    fallbackJpg={stereoPip.previewJpg}
                    alt={stereoPip.name}
                    className="w-full h-full object-cover block"
                  />
                  <RemoteStreamLabelsOverlay
                    entities={pipEntities}
                    isLiveStream={Boolean(stereoStream)}
                    p2pActive={stereoPip.p2pStatus === "open"}
                    p2pLatencyMs={stereoPip.p2pLatencyMs}
                    spatialPings={mesh.spatialPings}
                    compact
                    showLabels={settings.showSpatialLabels}
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setPipNodeId(null);
                    }}
                    className="absolute top-0.5 right-0.5 z-10 w-4 h-4 flex items-center justify-center bg-black/75 text-white/80 hover:text-white border border-white/20 text-[9px] leading-none"
                    title="Закрыть поток"
                  >
                    ×
                  </button>
                  <div className="pointer-events-none absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/80 to-transparent px-1 py-0.5 text-[7px] font-mono text-white/85 truncate">
                    {stereoPip.name}
                  </div>
                </div>
              );
            })()}
            {/* Optical binocular aperture vignette */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background: binocularVignetteBg,
                borderRadius: `${eyeCornerRadiusPx}px`,
                boxShadow:
                  immersionRatio > 0.05
                    ? `inset 0 0 ${Math.round(14 + immersionRatio * 34)}px rgba(0,0,0,${(0.25 + immersionRatio * 0.65).toFixed(2)})`
                    : undefined,
              }}
              aria-hidden="true"
            />
          </div>

          {/* Thin optical center divider for Cardboard lenses */}
          <div
            className="pointer-events-none absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-[1px] bg-white/15"
            aria-hidden="true"
          />
        </div>
      ) : (
        <div className="absolute inset-0 w-full h-full overflow-hidden">
          {settings.videoEnabled ? (
            <div className={emVisionHideRawVideo ? "absolute inset-0 opacity-0 pointer-events-none" : "absolute inset-0"}>
              <VideoPane
                stream={cameraStream}
                facingMode={settings.facingMode}
                zoom={settings.lensZoom}
              />
            </div>
          ) : (
            <SensorOnlyViewport
              compass={compass.snapshot}
              bluetoothDevices={bluetooth.devices}
              externalNodes={mesh.externalNodes}
              customStreams={mesh.customStreams}
              audioLevel={live.audioLevel}
              waveformSamplesRef={live.waveformSamplesRef}
              liveState={live.state}
              onEnableVideo={() => updateSettings({ videoEnabled: true })}
            />
          )}
          <StreamFilterOverlay
            activeFilters={settings.activeStreamFilters}
            renderState={workerFilters.renderState}
            layerCanvasesRef={workerFilters.layerCanvasesRef}
            subscribeLayerDraw={workerFilters.subscribeLayerDraw}
            compass={compass.snapshot}
            facingMode={settings.facingMode}
            zoom={settings.lensZoom}
            onRequestOrientationPermission={() =>
              void compass.requestOrientationPermission()
            }
          />
          {emVisionActive && (
            <Suspense fallback={null}>
              <EmVisionOverlay
                active={emVisionActive}
                hideVideo={settings.emVisionHideVideo}
                anomalySearchMode={settings.anomalySearchMode}
                magneticGain={settings.magneticFieldGain}
                hasVideoStream={Boolean(settings.videoEnabled && cameraStream)}
                trackerRef={spatial.trackerRef}
                renderState={workerFilters.renderState}
                layerCanvasesRef={workerFilters.layerCanvasesRef}
                compass={compass.snapshot}
                bluetoothDevices={bluetooth.devices}
                externalNodes={mesh.externalNodes}
                viewerBearingDeg={mesh.effectiveViewerBearingDeg}
                facingMode={settings.facingMode}
                zoom={settings.lensZoom}
                hapticsEnabled={settings.hapticsEnabled}
                onCaptureFrame={() =>
                  settings.videoEnabled
                    ? captureFrame({ maxDim: 512, quality: 0.65 })?.data ?? null
                    : null
                }
                onToggleHideVideo={() =>
                  updateSettings({ emVisionHideVideo: !settings.emVisionHideVideo })
                }
                onToggleAnomalySearch={() =>
                  updateSettings({ anomalySearchMode: !settings.anomalySearchMode })
                }
                onChangeGain={(gain) => updateSettings({ magneticFieldGain: gain })}
                onRecalibrate={() => {
                  compass.recalibrateBaseline();
                  pushNotice("Базовый магнитный фон откалиброван", "system");
                }}
                onRequestOrientationPermission={() =>
                  void compass.requestOrientationPermission()
                }
              />
            </Suspense>
          )}
          <SpatialLabelsLayer
            trackerRef={spatial.trackerRef}
            stream={cameraStream}
            enabled={settings.showSpatialLabels}
            facingMode={settings.facingMode}
            zoom={settings.lensZoom}
            lensDistortion={0}
            showFaceMask={settings.showFaceMask}
            showSkeletons={settings.showSkeletons}
            showRoomPins={settings.showRoomPins}
            showReticle={settings.showReticle}
            gazeInteract={settings.gazeInteract}
            floorTiltOffsetDeg={settings.floorTiltOffsetDeg}
            horizonRollOffsetDeg={settings.horizonRollOffsetDeg}
            stereoDepthScale={settings.stereoDepthScale}
            faceMaskScale={settings.faceMaskScale}
            calibrating={opticsOpen}
            roomPins={roomPins}
            peopleProfiles={people}
            onPlayPin={handlePlayPin}
            onRemovePin={handleRemovePin}
            onEditLabel={(info) =>
              setEditingLabel({
                trackId: info.trackId,
                rawLabel: info.label,
                draft: info.label,
                kind: info.kind,
                isSelected: info.isSelected,
                isSegmented: info.isSegmented,
                notes: info.customNotes,
                saveToMemory: info.kind === "person",
              })
            }
          />
          <HudOverlay
            eyeOffsetPx={0}
            isStereo={false}
            darkSurface={isDarkViewportSurface}
            state={live.state}
            isMuted={live.isMuted}
            audioLevel={live.audioLevel}
            waveformSamplesRef={live.waveformSamplesRef}
            transcripts={live.transcripts}
            metrics={liveMetrics}
            peopleCount={people.length}
            memoriesCount={memories.length}
            notices={notices}
            showReticle={settings.showReticle}
            showSubtitles={settings.showSubtitles}
            showMetrics={settings.showMetrics}
            showSpatialLabels={settings.showSpatialLabels}
            sceneDescription={spatial.sceneDescription}
            trackedCount={spatial.trackedCount}
            detectMs={spatial.detectMs}
            isStaticPaused={spatial.isStaticPaused}
            isRateLimited={spatial.isRateLimited}
            cameraError={cameraError}
            isSynced={Boolean(user)}
            greetingText={greetingText}
            immersionMode={effectiveImmersion}
            meshNodesCount={mesh.externalNodes.length}
            meshConnected={mesh.connected}
            meshNodes={mesh.externalNodes}
            bluetoothCount={bluetooth.connectedCount}
            bluetoothReadingText={bluetooth.hudReadingText}
            bluetoothAlert={bluetooth.hasObstacleAlert}
            onOpenMemory={() => setMemoryOpen(true)}
            onOpenMesh={() => setMeshHubOpen(true)}
            onOpenLobby={() => setLobbyOpen(true)}
            onOpenBluetooth={() => setBluetoothOpen(true)}
            onSelectMeshNode={handleSelectMeshNode}
            lobbyActiveCount={mesh.lobbyState.activeCount}
            lobbyQueueCount={mesh.lobbyState.queueCount}
            lobbyMaxSlots={mesh.lobbyState.maxActiveSlots}
            localStreamStatus={mesh.localStreamStatus}
            localQueuePosition={mesh.localQueuePosition}
            aiAnnotationCount={aiAnnotationCount}
            isAnnotating={isAnnotating}
            onQuickAnnotate={handleQuickAnnotate}
            onClearAnnotations={handleClearAnnotations}
            isOnline={isOnline}
            outboxCount={mesh.outboxCount}
            ecoActive={deviceAdaptation.ecoActive}
            hasMobileBottomDock={!settings.cardboardMode && !effectiveImmersion}
            pendingPrompts={mesh.pendingPrompts}
            onAcceptDevicePrompt={(id) => {
              triggerHaptic("tap", settings.hapticsEnabled);
              mesh.acceptDevicePrompt(id);
            }}
            onDismissDevicePrompt={mesh.dismissDevicePrompt}
            onAcceptAllDevicePrompts={() => {
              triggerHaptic("tap", settings.hapticsEnabled);
              mesh.acceptAllPendingPrompts();
            }}
            onDismissAllDevicePrompts={mesh.dismissAllPendingPrompts}
            assetsReadyCount={backgroundPlugins.snapshot.readyCount}
            assetsTotalCount={backgroundPlugins.snapshot.totalCount}
            assetsDownloading={backgroundPlugins.snapshot.isDownloading}
            assetsPct={backgroundPlugins.snapshot.overallPct}
            onOpenAssets={() => setAssetsModalOpen(true)}
          />
          <EdgeRadarOverlay
            nodes={mesh.externalNodes}
            viewerBearingDeg={mesh.effectiveViewerBearingDeg}
            isStereo={false}
            darkSurface={isDarkViewportSurface}
            enabled={settings.showEdgeRadar}
            onSelectNode={handleSelectMeshNode}
          />

          {/* Freely movable & resizable live video monitor for selected connected camera */}
          {(() => {
            const pipNode = pipNodeId
              ? mesh.externalNodes.find((n) => n.nodeId === pipNodeId) || null
              : null;
            if (!pipNode) return null;
            const nodeStream = pipNode.nodeId.endsWith("_cam2")
              ? mesh.secondaryStream
              : mesh.remoteStreams.get(pipNode.nodeId) ?? null;
            const dirLabel = describeRelativeDirection(
              pipNode.bearingDeg - mesh.effectiveViewerBearingDeg
            );
            return (
              <DraggableRemoteVideoWindow
                key={pipNode.nodeId}
                node={pipNode}
                stream={nodeStream}
                showLabels={settings.showSpatialLabels}
                directionLabel={dirLabel}
                spatialPings={mesh.spatialPings}
                onClose={() => setPipNodeId(null)}
                onRequestStream={mesh.requestPeerStream}
                onSendMessage={(targetId, msg) =>
                  mesh.sendMeshMessage(targetId, msg, true)
                }
                onSendSpatialPing={(targetId, x, y, label) =>
                  mesh.sendSpatialPing(targetId, x, y, label)
                }
              />
            );
          })()}
        </div>
      )}

      {/* FLOATING GLASS CONTROL DOCK — desktop & Cardboard top dock; hidden on mobile mono view where bottom Thumb-Dock leads */}
      {(effectiveImmersion
        ? immersionChromeVisible
        : !settings.cardboardMode || stereoControlsVisible) && (
        <div
          className={`fixed top-0 z-30 hud-safe-top pt-2 transition-opacity duration-200 pointer-events-none ${
            settings.cardboardMode
              ? "flex left-1/2 -translate-x-1/2 opacity-90"
              : "hidden md:flex right-0 hud-safe-x"
          }`}
        >
          <div
            role="toolbar"
            aria-label="Панель управления"
            className="pointer-events-auto hud-topbar-dock flex items-center gap-0.5 sm:gap-1 rounded-2xl p-1 max-w-[calc(100vw-20px)] overflow-x-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleToggleLive}
              className={`hud-ctrl-btn ${isLive ? "hud-ctrl-btn-live" : ""}`}
              aria-pressed={isLive}
              aria-label={isLive ? "Остановить эфир" : "Начать эфир"}
              title={isLive ? "Остановить эфир" : "Начать эфир"}
            >
              {isLive ? (
                <Square className="w-3.5 h-3.5" />
              ) : (
                <Radio className="w-4 h-4" />
              )}
            </button>

            {isLive && (
              <button
                type="button"
                onClick={live.toggleMute}
                className={`hud-ctrl-btn ${
                  live.isMuted ? "hud-ctrl-btn-danger" : ""
                }`}
                aria-pressed={live.isMuted}
                aria-label={
                  live.isMuted ? "Включить микрофон" : "Выключить микрофон"
                }
                title={
                  live.isMuted ? "Включить микрофон" : "Выключить микрофон"
                }
              >
                {live.isMuted ? (
                  <MicOff className="w-4 h-4" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>
            )}

            <span className="hud-topbar-divider" aria-hidden="true" />

            <button
              type="button"
              onClick={() =>
                updateSettings({
                  videoEnabled: !settings.videoEnabled,
                })
              }
              className={`hud-ctrl-btn ${
                settings.videoEnabled
                  ? "hud-ctrl-btn-active"
                  : "hud-ctrl-btn-dim text-amber-300 border-amber-400/40"
              }`}
              aria-pressed={settings.videoEnabled}
              aria-label={
                settings.videoEnabled
                  ? "Выключить видео (режим датчиков)"
                  : "Включить видео с камеры"
              }
              title={
                settings.videoEnabled
                  ? "Видеопоток с камеры активен. Нажмите для режима только датчиков"
                  : "Режим только датчиков. Нажмите, чтобы включить камеру"
              }
            >
              {settings.videoEnabled ? (
                <Video className="w-4 h-4" />
              ) : (
                <VideoOff className="w-4 h-4 text-amber-300" />
              )}
            </button>

            <button
              type="button"
              onClick={() =>
                updateSettings({
                  facingMode:
                    settings.facingMode === "environment"
                      ? "user"
                      : "environment",
                })
              }
              className="hud-ctrl-btn"
              aria-label="Переключить камеру"
              title="Переключить камеру"
            >
              <SwitchCamera className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() =>
                updateSettings({
                  showSpatialLabels: !settings.showSpatialLabels,
                })
              }
              className={`hud-ctrl-btn ${
                settings.showSpatialLabels
                  ? "hud-ctrl-btn-active"
                  : "hud-ctrl-btn-dim"
              }`}
              aria-pressed={settings.showSpatialLabels}
              aria-label="Метки объектов"
              title="Метки объектов и описание кадра"
            >
              <ScanEye className="w-4 h-4" />
            </button>

            <span className="hud-topbar-divider" aria-hidden="true" />

            <button
              type="button"
              onClick={() => setMeshHubOpen(true)}
              className={`hud-ctrl-btn ${
                mesh.externalNodes.length > 0
                  ? "hud-ctrl-btn-active"
                  : settings.meshEnabled
                    ? ""
                    : "hud-ctrl-btn-dim"
              }`}
              aria-label="Сеть девайсов и камер"
              title={`Сеть девайсов и камер (${mesh.externalNodes.length})`}
            >
              <Radar className="w-4 h-4" />
              {mesh.externalNodes.length > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-emerald-300 shadow-[0_0_6px_rgba(110,231,183,0.95)]"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setDesktopMenuOpen((v) => !v);
                setFiltersMenuOpen(false);
              }}
              className={`hud-ctrl-btn ${
                desktopMenuOpen ||
                settings.activeStreamFilters.length > 0 ||
                settings.cardboardMode ||
                bluetooth.hasObstacleAlert
                  ? "hud-ctrl-btn-active"
                  : ""
              }`}
              aria-expanded={desktopMenuOpen}
              aria-label="Меню инструментов"
              title="Инструменты, память, фильтры и настройки"
            >
              <LayoutGrid className="w-4 h-4" />
              {(bluetooth.hasObstacleAlert ||
                settings.activeStreamFilters.length > 0 ||
                isRecordingPin) && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full ${
                    bluetooth.hasObstacleAlert || isRecordingPin
                      ? "bg-amber-300 shadow-[0_0_6px_rgba(252,211,77,0.95)]"
                      : "bg-cyan-300 shadow-[0_0_6px_rgba(103,232,249,0.95)]"
                  }`}
                />
              )}
            </button>
          </div>

          {/* Single calm collapsible menu for secondary HUD tools */}
          {desktopMenuOpen && !settings.cardboardMode && (
            <div
              className="pointer-events-auto mt-2 ml-auto w-64 bg-neutral-950/94 backdrop-blur-md border border-white/15 p-2.5 flex flex-col gap-1.5 text-xs shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-1 pb-1 border-b border-white/10">
                <span className="text-[11px] font-semibold text-white/85">Инструменты</span>
                <button
                  type="button"
                  onClick={() => setDesktopMenuOpen(false)}
                  className="text-white/50 hover:text-white cursor-pointer"
                  aria-label="Закрыть меню"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    void handleTogglePinRecord();
                  }}
                  className={`flex items-center gap-2 px-2.5 py-2 border text-left text-[11px] cursor-pointer transition-colors ${
                    isRecordingPin
                      ? "border-amber-400/60 bg-amber-500/15 text-amber-100"
                      : "border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30"
                  }`}
                >
                  <MapPin className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                  <span className="truncate">{isRecordingPin ? "Стоп пин" : "Точка"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setFiltersMenuOpen(true);
                  }}
                  className={`flex items-center gap-2 px-2.5 py-2 border text-left text-[11px] cursor-pointer transition-colors ${
                    settings.activeStreamFilters.length > 0
                      ? "border-cyan-400/60 bg-cyan-500/15 text-cyan-100"
                      : "border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30"
                  }`}
                >
                  <Layers className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                  <span className="truncate">
                    Фильтры{settings.activeStreamFilters.length > 0 ? ` (${settings.activeStreamFilters.length})` : ""}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setMemoryOpen(true);
                  }}
                  className="flex items-center gap-2 px-2.5 py-2 border border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30 text-left text-[11px] cursor-pointer transition-colors"
                >
                  <Users className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                  <span className="truncate">Память</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setVoiceSearchOpen(true);
                  }}
                  className="flex items-center gap-2 px-2.5 py-2 border border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30 text-left text-[11px] cursor-pointer transition-colors"
                >
                  <Search className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                  <span className="truncate">Поиск</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setBluetoothOpen(true);
                  }}
                  className={`flex items-center gap-2 px-2.5 py-2 border text-left text-[11px] cursor-pointer transition-colors ${
                    bluetooth.hasObstacleAlert
                      ? "border-amber-400/60 bg-amber-500/15 text-amber-100"
                      : bluetooth.connectedCount > 0
                        ? "border-emerald-400/45 bg-emerald-500/12 text-emerald-100"
                        : "border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30"
                  }`}
                >
                  <Bluetooth className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                  <span className="truncate">
                    Bluetooth{bluetooth.connectedCount > 0 ? ` (${bluetooth.connectedCount})` : ""}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setOpticsOpen(true);
                  }}
                  className="flex items-center gap-2 px-2.5 py-2 border border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30 text-left text-[11px] cursor-pointer transition-colors"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 text-white/75 shrink-0" />
                  <span className="truncate">Оптика</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    void handleToggleCardboard();
                  }}
                  className={`flex items-center gap-2 px-2.5 py-2 border text-left text-[11px] cursor-pointer transition-colors ${
                    settings.cardboardMode
                      ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-100"
                      : "border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30"
                  }`}
                >
                  <Glasses className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Cardboard</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    void toggleFullImmersion();
                  }}
                  className={`flex items-center gap-2 px-2.5 py-2 border text-left text-[11px] cursor-pointer transition-colors ${
                    settings.immersionMode || isFullscreen
                      ? "border-cyan-400/50 bg-cyan-500/15 text-cyan-100"
                      : "border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30"
                  }`}
                >
                  {settings.immersionMode || isFullscreen ? (
                    <Minimize className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <Maximize className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span className="truncate">Полный экран</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setAssetsModalOpen(true);
                  }}
                  className="flex items-center gap-2 px-2.5 py-2 border border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30 text-left text-[11px] cursor-pointer transition-colors"
                >
                  <HardDrive className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                  <span className="truncate">Плагины</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDesktopMenuOpen(false);
                    setDiagnosticDrawerOpen(true);
                  }}
                  className="flex items-center gap-2 px-2.5 py-2 border border-white/10 bg-white/[0.03] text-white/85 hover:border-white/30 text-left text-[11px] cursor-pointer transition-colors"
                >
                  <Activity className="w-3.5 h-3.5 text-cyan-300 shrink-0" />
                  <span className="truncate">Пульт</span>
                </button>
              </div>
            </div>
          )}

          {/* Quick independent Web Worker filter popover anchored cleanly below toolbar */}
          {filtersMenuOpen && !settings.cardboardMode && (
            <div
              className="pointer-events-auto mt-2 ml-auto w-72 bg-neutral-950/94 border border-white/15 p-3 flex flex-col gap-2 text-xs shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-white/10 pb-1.5">
                <span className="font-semibold text-white/90 flex items-center gap-1.5">
                  <Compass className="w-3.5 h-3.5 text-cyan-300" />
                  Воркер-фильтры потока
                </span>
                <button
                  type="button"
                  onClick={() => setFiltersMenuOpen(false)}
                  className="text-white/55 hover:text-white cursor-pointer"
                  aria-label="Закрыть панель фильтров"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {(
                [
                  { id: "hidden-objects" as StreamFilterId, label: "Скрытые объекты и тени" },
                  { id: "hidden-cameras" as StreamFilterId, label: "Скрытые камеры и ИК-диоды" },
                  { id: "em-field" as StreamFilterId, label: "ЭМ-излучение и компас" },
                  { id: "em-vision" as StreamFilterId, label: "ЭМ-зрение (мир полей)" },
                ] as const
              ).map((f) => {
                const active = settings.activeStreamFilters.includes(f.id);
                return (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => {
                      const next = active
                        ? settings.activeStreamFilters.filter((x) => x !== f.id)
                        : [...settings.activeStreamFilters, f.id];
                      updateSettings({ activeStreamFilters: next });
                    }}
                    className={`px-2.5 py-1.5 text-left border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      active
                        ? "border-cyan-400/70 bg-cyan-500/15 text-white"
                        : "border-white/12 text-white/75 hover:border-white/35"
                    }`}
                  >
                    <span className="truncate">{f.label}</span>
                    <span
                      className={`text-[10px] font-mono ${
                        active ? "text-cyan-300" : "text-white/45"
                      }`}
                    >
                      {active ? "ВКЛ" : "ВЫКЛ"}
                    </span>
                  </button>
                );
              })}
              {emVisionActive && (
                <div className="flex flex-col gap-1.5 pt-1 border-t border-white/10">
                  <button
                    type="button"
                    onClick={() =>
                      updateSettings({ emVisionHideVideo: !settings.emVisionHideVideo })
                    }
                    className={`px-2.5 py-1.5 text-left border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      settings.emVisionHideVideo
                        ? "border-cyan-400/70 bg-cyan-500/20 text-cyan-100"
                        : "border-white/12 text-white/75 hover:border-white/35"
                    }`}
                  >
                    <span className="truncate">Без видеопотока (чистое ЭМ)</span>
                    <span className="text-[10px] font-mono">
                      {settings.emVisionHideVideo ? "ДА" : "НЕТ"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      updateSettings({ anomalySearchMode: !settings.anomalySearchMode })
                    }
                    className={`px-2.5 py-1.5 text-left border flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      settings.anomalySearchMode
                        ? "border-amber-400/60 bg-amber-500/15 text-amber-100"
                        : "border-white/12 text-white/75 hover:border-white/35"
                    }`}
                  >
                    <span className="truncate">Поиск аномалий и всплесков</span>
                    <span className="text-[10px] font-mono">
                      {settings.anomalySearchMode ? "ВКЛ" : "ВЫКЛ"}
                    </span>
                  </button>
                </div>
              )}
              <label className="flex flex-col gap-1 pt-1">
                <span className="flex justify-between text-[10.5px] text-white/65">
                  <span>Чувствительность</span>
                  <span className="font-mono tabular-nums text-white/90">
                    {settings.streamFilterSensitivity}%
                  </span>
                </span>
                <input
                  type="range"
                  min={20}
                  max={100}
                  step={5}
                  value={settings.streamFilterSensitivity}
                  onChange={(e) =>
                    updateSettings({ streamFilterSensitivity: Number(e.target.value) })
                  }
                  className="accent-white w-full"
                />
              </label>
              {settings.activeStreamFilters.length > 0 && (
                <button
                  type="button"
                  onClick={() => updateSettings({ activeStreamFilters: [] })}
                  className="py-1 text-[10.5px] font-mono border border-white/15 text-white/70 hover:text-white cursor-pointer"
                >
                  Выключить все фильтры
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Subtle bare start trigger on desktop idle — mobile already has primary Эфир button in Bottom Thumb-Dock */}
      {live.state === "idle" &&
        !settings.cardboardMode &&
        !settings.immersionMode &&
        !memoryOpen &&
        !opticsOpen &&
        !meshHubOpen &&
        !lobbyOpen &&
        !bluetoothOpen && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-12 z-20 hidden md:flex justify-center"
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleToggleLive();
            }}
            className="pointer-events-auto min-h-[44px] px-4 flex items-center gap-2 font-mono text-[11px] font-bold tracking-widest text-zinc-950 hover:opacity-75 transition-opacity hud-label-ink cursor-pointer"
          >
            <Radio className="w-3.5 h-3.5 hud-icon-ink" />
            <span>включить эфир</span>
          </button>
        </div>
      )}

      {/* MOBILE ONE-HANDED BOTTOM THUMB-DOCK (<=15% viewport height, 44-48px thumb targets) */}
      {!settings.cardboardMode && !effectiveImmersion && (
        <nav
          aria-label="Нижняя панель управления"
          className="md:hidden fixed bottom-0 inset-x-0 z-30 hud-safe-bottom hud-safe-x pb-2 pointer-events-none flex justify-center"
        >
          <div
            className="pointer-events-auto hud-topbar-dock w-full max-w-md rounded-2xl p-1.5 flex items-center justify-between gap-1.5 max-h-[82px]"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleToggleLive}
              className={`min-h-[48px] flex-1 max-w-[122px] rounded-xl px-3 flex items-center justify-center gap-1.5 text-xs font-semibold transition active:scale-95 cursor-pointer ${
                isLive
                  ? "bg-emerald-500/25 border border-emerald-400/60 text-emerald-100 shadow-[0_0_16px_-3px_rgba(16,185,129,0.65)]"
                  : "bg-white/12 border border-white/25 text-white hover:bg-white/18"
              }`}
              aria-pressed={isLive}
              aria-label={isLive ? "Остановить эфир" : "Начать эфир"}
            >
              {isLive ? (
                <Square className="w-4 h-4 fill-current text-emerald-300" />
              ) : (
                <Radio className="w-4 h-4 text-white" />
              )}
              <span>{isLive ? "Стоп" : "Эфир"}</span>
            </button>

            {isLive && (
              <button
                type="button"
                onClick={live.toggleMute}
                className={`min-h-[44px] min-w-[44px] rounded-xl border flex items-center justify-center transition active:scale-95 cursor-pointer ${
                  live.isMuted
                    ? "border-rose-400/60 bg-rose-500/25 text-rose-100"
                    : "border-white/15 bg-white/8 text-white"
                }`}
                aria-pressed={live.isMuted}
                aria-label={live.isMuted ? "Включить микрофон" : "Выключить микрофон"}
              >
                {live.isMuted ? (
                  <MicOff className="w-4 h-4" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                triggerHaptic("tap", settings.hapticsEnabled);
                setVoiceSearchOpen(true);
              }}
              className="min-h-[44px] min-w-[54px] rounded-xl border border-white/12 bg-white/[0.04] hover:bg-white/12 flex flex-col items-center justify-center gap-0.5 px-2 text-white/90 transition active:scale-95 cursor-pointer"
              aria-label="Поиск"
            >
              <Search className="w-4 h-4" />
              <span className="text-[9.5px] font-medium leading-none text-white/75">Поиск</span>
            </button>

            <button
              type="button"
              onClick={() => {
                triggerHaptic("tap", settings.hapticsEnabled);
                setMeshHubOpen(true);
              }}
              className={`relative min-h-[44px] min-w-[54px] rounded-xl border flex flex-col items-center justify-center gap-0.5 px-2 transition active:scale-95 cursor-pointer ${
                mesh.externalNodes.length > 0
                  ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-100"
                  : "border-white/12 bg-white/[0.04] text-white/90 hover:bg-white/12"
              }`}
              aria-label="Рой устройств"
            >
              <Radar className="w-4 h-4" />
              <span className="text-[9.5px] font-medium leading-none text-white/80">
                Рой{mesh.externalNodes.length > 0 ? ` · ${mesh.externalNodes.length}` : ""}
              </span>
              {mesh.outboxCount > 0 && (
                <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-amber-300" />
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                triggerHaptic("tap", settings.hapticsEnabled);
                setMobileMoreOpen(true);
              }}
              className="min-h-[44px] min-w-[54px] rounded-xl border border-white/12 bg-white/[0.04] hover:bg-white/12 flex flex-col items-center justify-center gap-0.5 px-2 text-white/90 transition active:scale-95 cursor-pointer"
              aria-label="Ещё инструменты"
            >
              <LayoutGrid className="w-4 h-4" />
              <span className="text-[9.5px] font-medium leading-none text-white/75">Ещё</span>
            </button>
          </div>
        </nav>
      )}

      {/* MOBILE "ЕЩЁ" 4x2 ONE-HANDED DRAWER SHEET */}
      <MobileBottomSheet
        open={mobileMoreOpen}
        onClose={() => setMobileMoreOpen(false)}
        variant="modal"
        ariaLabel="Быстрые инструменты"
      >
        <div className="px-4 pb-4 pt-1 flex flex-col gap-3 max-h-[78dvh] overflow-y-auto text-xs">
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <span className="text-sm font-semibold tracking-tight">Инструменты Око</span>
            <button
              type="button"
              onClick={() => setMobileMoreOpen(false)}
              className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-white/60 hover:text-white"
              aria-label="Закрыть панель инструментов"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              onClick={() => {
                updateSettings({
                  facingMode: settings.facingMode === "environment" ? "user" : "environment",
                });
                triggerHaptic("tap", settings.hapticsEnabled);
                setMobileMoreOpen(false);
              }}
              className="min-h-[58px] rounded-xl border border-white/15 bg-white/[0.04] p-2 flex flex-col items-center justify-center gap-1 text-white/90 active:scale-95"
            >
              <SwitchCamera className="w-4 h-4 text-sky-300" />
              <span className="text-[10.5px]">Камера</span>
            </button>

            <button
              type="button"
              onClick={() => {
                updateSettings({ videoEnabled: !settings.videoEnabled });
                triggerHaptic("tap", settings.hapticsEnabled);
                setMobileMoreOpen(false);
              }}
              className={`min-h-[58px] rounded-xl border p-2 flex flex-col items-center justify-center gap-1 active:scale-95 ${
                settings.videoEnabled
                  ? "border-emerald-400/40 bg-emerald-500/12 text-emerald-100"
                  : "border-amber-400/45 bg-amber-500/15 text-amber-200"
              }`}
            >
              {settings.videoEnabled ? (
                <Video className="w-4 h-4" />
              ) : (
                <VideoOff className="w-4 h-4" />
              )}
              <span className="text-[10.5px]">
                {settings.videoEnabled ? "Видео" : "Датчики"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                updateSettings({ showSpatialLabels: !settings.showSpatialLabels });
                triggerHaptic("tap", settings.hapticsEnabled);
                setMobileMoreOpen(false);
              }}
              className={`min-h-[58px] rounded-xl border p-2 flex flex-col items-center justify-center gap-1 active:scale-95 ${
                settings.showSpatialLabels
                  ? "border-cyan-400/45 bg-cyan-500/12 text-cyan-100"
                  : "border-white/15 bg-white/[0.04] text-white/75"
              }`}
            >
              <ScanEye className="w-4 h-4" />
              <span className="text-[10.5px]">Метки</span>
            </button>

            <button
              type="button"
              onClick={() => {
                triggerHaptic("success", settings.hapticsEnabled);
                void handleTogglePinRecord();
                setMobileMoreOpen(false);
              }}
              className={`min-h-[58px] rounded-xl border p-2 flex flex-col items-center justify-center gap-1 active:scale-95 ${
                isRecordingPin
                  ? "border-amber-400 bg-amber-500/20 text-amber-100"
                  : "border-white/15 bg-white/[0.04] text-white/90"
              }`}
            >
              <MapPin className="w-4 h-4 text-amber-300" />
              <span className="text-[10.5px]">{isRecordingPin ? "Стоп пин" : "Точка"}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                setBluetoothOpen(true);
              }}
              className={`min-h-[58px] rounded-xl border p-2 flex flex-col items-center justify-center gap-1 active:scale-95 ${
                bluetooth.connectedCount > 0
                  ? "border-emerald-400/45 bg-emerald-500/12 text-emerald-100"
                  : "border-white/15 bg-white/[0.04] text-white/90"
              }`}
            >
              <Bluetooth className="w-4 h-4 text-sky-300" />
              <span className="text-[10.5px]">Bluetooth</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                setMemoryOpen(true);
              }}
              className="min-h-[58px] rounded-xl border border-white/15 bg-white/[0.04] p-2 flex flex-col items-center justify-center gap-1 text-white/90 active:scale-95"
            >
              <Users className="w-4 h-4 text-emerald-300" />
              <span className="text-[10.5px]">Память</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                void handleToggleCardboard();
              }}
              className={`min-h-[58px] rounded-xl border p-2 flex flex-col items-center justify-center gap-1 active:scale-95 ${
                settings.cardboardMode
                  ? "border-emerald-400/45 bg-emerald-500/12 text-emerald-100"
                  : "border-white/15 bg-white/[0.04] text-white/90"
              }`}
            >
              <Glasses className="w-4 h-4" />
              <span className="text-[10.5px]">Cardboard</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                setOpticsOpen(true);
              }}
              className="min-h-[58px] rounded-xl border border-white/15 bg-white/[0.04] p-2 flex flex-col items-center justify-center gap-1 text-white/90 active:scale-95"
            >
              <SlidersHorizontal className="w-4 h-4" />
              <span className="text-[10.5px]">Оптика</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileMoreOpen(false);
                setDiagnosticDrawerOpen(true);
              }}
              className="min-h-[58px] rounded-xl border border-white/15 bg-white/[0.04] p-2 flex flex-col items-center justify-center gap-1 text-white/90 active:scale-95"
            >
              <Activity className="w-4 h-4 text-cyan-300" />
              <span className="text-[10.5px]">Пульт</span>
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2 pt-1">
            {(
              [
                { id: "hidden-objects" as StreamFilterId, label: "Тени" },
                { id: "hidden-cameras" as StreamFilterId, label: "Камеры ИК" },
                { id: "em-field" as StreamFilterId, label: "ЭМ-поле" },
                { id: "em-vision" as StreamFilterId, label: "ЭМ-зрение" },
              ] as const
            ).map((f) => {
              const active = settings.activeStreamFilters.includes(f.id);
              return (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    const next = active
                      ? settings.activeStreamFilters.filter((x) => x !== f.id)
                      : [...settings.activeStreamFilters, f.id];
                    updateSettings({ activeStreamFilters: next });
                    triggerHaptic("tap", settings.hapticsEnabled);
                  }}
                  className={`min-h-[38px] rounded-xl border px-2 text-[11px] font-medium ${
                    active
                      ? "border-cyan-400/70 bg-cyan-500/15 text-cyan-100"
                      : "border-white/12 bg-white/[0.03] text-white/70"
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
          {emVisionActive && (
            <button
              type="button"
              onClick={() => {
                updateSettings({ emVisionHideVideo: !settings.emVisionHideVideo });
                triggerHaptic("tap", settings.hapticsEnabled);
              }}
              className={`min-h-[38px] w-full rounded-xl border px-3 text-[11px] font-medium flex items-center justify-between ${
                settings.emVisionHideVideo
                  ? "border-cyan-400/70 bg-cyan-500/20 text-cyan-100"
                  : "border-white/12 bg-white/[0.03] text-white/75"
              }`}
            >
              <span>Мир глазами ЭМ (без видео)</span>
              <span className="font-mono text-[10px]">
                {settings.emVisionHideVideo ? "ВКЛ" : "ВЫКЛ"}
              </span>
            </button>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() =>
                updateSettings({ hapticsEnabled: !settings.hapticsEnabled })
              }
              className={`min-h-[42px] rounded-xl border px-3 flex items-center justify-between text-[11px] ${
                settings.hapticsEnabled
                  ? "border-emerald-400/45 bg-emerald-500/10 text-emerald-100"
                  : "border-white/12 text-white/65"
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Vibrate className="w-3.5 h-3.5" /> Вибрация
              </span>
              <span className="font-mono">{settings.hapticsEnabled ? "ВКЛ" : "ВЫКЛ"}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const nextEco =
                  settings.ecoMode === "auto"
                    ? "force"
                    : settings.ecoMode === "force"
                      ? "off"
                      : "auto";
                updateSettings({ ecoMode: nextEco });
              }}
              className={`min-h-[42px] rounded-xl border px-3 flex items-center justify-between text-[11px] ${
                deviceAdaptation.ecoActive
                  ? "border-amber-400/50 bg-amber-500/12 text-amber-100"
                  : "border-white/12 text-white/75"
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5" /> Эко
              </span>
              <span className="font-mono uppercase">{settings.ecoMode}</span>
            </button>
          </div>

          <PWAInstallButton pwa={pwa} compact onAction={() => setMobileMoreOpen(false)} />

          <button
            type="button"
            onClick={() => {
              setMobileMoreOpen(false);
              setAssetsModalOpen(true);
            }}
            className="min-h-[40px] rounded-xl border border-white/15 bg-white/[0.04] px-3 flex items-center justify-between text-xs text-white/85"
          >
            <span className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-cyan-300" />
              <span>Модули и кэш файлов</span>
            </span>
            <span className="font-mono text-[10.5px] text-cyan-200 tabular-nums">
              {backgroundPlugins.snapshot.readyCount}/{backgroundPlugins.snapshot.totalCount} ({backgroundPlugins.snapshot.overallPct}%)
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              setMobileMoreOpen(false);
              void toggleFullImmersion();
            }}
            className="min-h-[44px] rounded-xl border border-white/15 bg-white/[0.04] px-3 flex items-center justify-center gap-2 text-xs text-white/85"
          >
            {settings.immersionMode || isFullscreen ? (
              <>
                <Minimize className="w-4 h-4" />
                <span>Выйти из полного экрана</span>
              </>
            ) : (
              <>
                <Maximize className="w-4 h-4" />
                <span>Полное погружение / экран</span>
              </>
            )}
          </button>
        </div>
      </MobileBottomSheet>

      {/* Brief locate-device beacon strobe flash */}
      {locateFlashActive && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-[90] border-8 border-amber-300 bg-white/30 animate-pulse"
        />
      )}

      {live.state === "idle" &&
        settings.cardboardMode &&
        !effectiveImmersion &&
        !memoryOpen &&
        !opticsOpen &&
        !meshHubOpen &&
        !lobbyOpen &&
        !bluetoothOpen && (
        <div className="pointer-events-none fixed inset-x-0 bottom-10 z-20 flex justify-center">
          <span className="font-mono text-[9px] font-semibold tracking-wider text-zinc-950 hud-label-ink">
            {isLandscape ? "двойной тап — эфир" : "поверните телефон горизонтально"}
          </span>
        </div>
      )}

      {awaitingFsTap && settings.cardboardMode && isLandscape && !isFullscreen && (
        <div className="pointer-events-none fixed inset-x-0 bottom-3 z-20 flex justify-center">
          <span className="font-mono text-[9px] font-semibold tracking-wider text-zinc-950 hud-label-ink">
            коснитесь экрана для полного экрана
          </span>
        </div>
      )}

      {/* Slide-over Memory Drawer (strictly hidden during AR view) */}
      {memoryOpen && (
        <Suspense fallback={null}>
          <MemoryDrawer
            isOpen={memoryOpen}
            user={user}
            authLoading={authLoading}
            people={people}
            memories={memories}
            onClose={() => setMemoryOpen(false)}
            onSignIn={() => void handleSignIn()}
            onSignOut={() => void handleSignOut()}
            onSavePerson={async (input) => {
              const saved = await upsertPerson({ ...input, replace: Boolean(input.id) });
              pushNotice(`+ ${saved.name}`, "person");
            }}
            onDeletePerson={removePerson}
            onSaveMemory={async (input) => {
              const saved = await upsertMemory(input);
              pushNotice(`+ ${saved.title}`, "memory");
            }}
            onDeleteMemory={removeMemory}
          />
        </Suspense>
      )}

      {/* Optics & Voice Calibration Panel */}
      {opticsOpen && (
        <Suspense fallback={null}>
          <OpticsPanel
            isOpen={opticsOpen}
            settings={settings}
            pwa={pwa}
            deviceAdaptation={deviceAdaptation}
            labelAliases={labelAliases}
            localCacheStats={{
              peopleCount: people.length,
              memoriesCount: memories.length,
              pinsCount: roomPins.length,
              aliasesCount: labelAliases.length,
              roomsCount:
                mesh.discoveredRooms.length > 0
                  ? mesh.discoveredRooms.length
                  : loadLocalMeshRoomsCache().length,
              hasSceneCache: Boolean(loadLocalSpatialCache()),
              sizeKb: estimateLocalCacheSizeKb(),
            }}
            onRemoveAlias={(rawKey) => {
              setLabelAliases(removeLocalLabelAlias(rawKey));
              const tombstones = recordMemoryTombstone(rawKey, "alias");
              emitSwarmMemorySync({ tombstones });
              spatial.forceRescan();
              pushNotice("переименование удалено", "system");
            }}
            onClearVolatileCaches={() => {
              clearVolatileLocalCaches();
              setLabelAliases([]);
              pushNotice("локальный кэш меток очищен", "system");
            }}
            onChange={updateSettings}
            onClose={() => setOpticsOpen(false)}
          />
        </Suspense>
      )}

      {/* Multi-Device & Multi-Camera Mesh Hub */}
      {meshHubOpen && (
        <Suspense fallback={null}>
          <MeshHubDrawer
            isOpen={meshHubOpen}
            settings={settings}
            connected={mesh.connected}
            meshPingMs={mesh.meshPingMs}
            meshError={mesh.meshError}
            localNodeId={mesh.nodeId}
            leaderNodeId={mesh.leaderNodeId}
            isLocalLeader={mesh.isLocalLeader}
            outboxCount={mesh.outboxCount}
            externalNodes={mesh.externalNodes}
            allRoomPeers={mesh.allRoomPeers}
            peerAcceptance={mesh.peerAcceptance}
            pendingPrompts={mesh.pendingPrompts}
            deviceProfile={deviceAdaptation.profile}
            bestComputePeer={mesh.bestComputePeer}
            remoteStreams={mesh.remoteStreams}
            secondaryStream={mesh.secondaryStream}
            availableCameras={mesh.availableCameras}
            secondaryError={mesh.secondaryError}
            effectiveViewerBearingDeg={mesh.effectiveViewerBearingDeg}
            fusedContextSummary={mesh.fusedContextSummary}
            pipNodeId={pipNodeId}
            onAcceptPrompt={(id) => {
              triggerHaptic("tap", settings.hapticsEnabled);
              mesh.acceptDevicePrompt(id);
            }}
            onDismissPrompt={mesh.dismissDevicePrompt}
            onRemovePeer={mesh.removeAcceptedPeer}
            drops={mesh.drops}
            tasks={mesh.tasks}
            activityLog={mesh.activityLog}
            sceneDescription={spatial.sceneDescription}
            capturePrimaryFrame={() => captureFrame({ maxDim: 480, quality: 0.62 })?.data ?? null}
            discoveredRooms={
              mesh.discoveredRooms.length > 0
                ? mesh.discoveredRooms
                : loadLocalMeshRoomsCache()
            }
            lanAddresses={mesh.lanAddresses}
            isDiscoveringStreams={mesh.isDiscoveringStreams}
            environmentSnapshot={environment.snapshot}
            onDiscoverStreams={() => void mesh.discoverNetworkStreams(false)}
            onRequestGeolocation={environment.requestGeolocation}
            onSelectPipNode={setPipNodeId}
            onChange={updateSettings}
            onRefreshCameras={() => void mesh.refreshCameras()}
            onRecenterCompass={mesh.recenterCompass}
            onSendRemoteOptics={mesh.sendRemoteOptics}
            onSendMessage={mesh.sendMeshMessage}
            onSendSpatialPing={mesh.sendSpatialPing}
            onSendSwarmDrop={mesh.sendSwarmDrop}
            onDispatchSwarmTask={mesh.dispatchSwarmTask}
            onLocateNode={mesh.sendLocatePing}
            onSaveDropToMemory={(text) => {
              void upsertMemory({
                title: "Дроп из роя",
                content: text,
                category: "note",
              });
              pushNotice("Дроп сохранён в память", "memory");
            }}
            onSyncMemoryNow={() => {
              emitSwarmMemorySync({
                people: peopleRef.current,
                memories: memoriesRef.current,
                aliases: labelAliases,
              });
              pushNotice("Память отправлена в рой", "system");
            }}
            onRequestStream={mesh.requestPeerStream}
            onOpenLobby={() => {
              setMeshHubOpen(false);
              setLobbyOpen(true);
            }}
            onClose={() => setMeshHubOpen(false)}
          />
        </Suspense>
      )}

      {/* Live 8-Stream Lobby, FIFO Queue & Observer AI Chat */}
      {lobbyOpen && (
        <Suspense fallback={null}>
          <MeshLobbyModal
            isOpen={lobbyOpen}
            onClose={() => setLobbyOpen(false)}
            remoteStreams={mesh.remoteStreams}
            localStream={cameraStream}
            localNodeId={mesh.nodeId}
            localDeviceName={settings.meshDeviceName}
            localScene={spatial.sceneDescription}
            localStreamStatus={mesh.localStreamStatus}
            localStreamSlot={mesh.localStreamSlot}
            localQueuePosition={mesh.localQueuePosition}
            allRoomPeers={mesh.allRoomPeers}
            maxActiveSlots={mesh.lobbyState.maxActiveSlots}
            showSpatialLabels={settings.showSpatialLabels}
            onCaptureNodeFrame={(targetNodeId) => {
              if (targetNodeId === mesh.nodeId) {
                return captureFrame({ maxDim: 640, quality: 0.72 })?.data ?? null;
              }
              const peer = mesh.allRoomPeers.find((p) => p.nodeId === targetNodeId);
              return peer?.previewJpg ?? null;
            }}
          />
        </Suspense>
      )}

      {/* Tap-to-rename modal for immediate post-recognition updates of names & objects */}
      <MobileBottomSheet
        open={Boolean(editingLabel)}
        onClose={() => setEditingLabel(null)}
        variant="modal"
        maxWidthClass="sm:max-w-sm"
        ariaLabel="Параметры объекта"
      >
        {editingLabel && (
          <form
            className="w-full p-4 flex flex-col gap-3 text-xs text-white max-h-[82dvh] overflow-y-auto"
            onSubmit={(e) => {
              e.preventDefault();
              const nextName = editingLabel.draft.trim();
              if (!nextName) return;
              const nextKind = editingLabel.saveToMemory ? "person" : editingLabel.kind;
              const trackKind: "person" | "action" | "object" =
                nextKind === "person" || nextKind === "action" ? nextKind : "object";
              spatial.trackerRef.current?.updateTrackLabel(
                editingLabel.trackId,
                nextName,
                trackKind,
                editingLabel.notes,
                editingLabel.color
              );
              const updatedAliases = saveLocalLabelAlias(
                editingLabel.rawLabel,
                nextName,
                nextKind,
                editingLabel.notes,
                editingLabel.color
              );
              setLabelAliases(updatedAliases);
              if (editingLabel.saveToMemory) {
                void upsertPerson({
                  name: nextName,
                  role: "распознан в кадре",
                });
              }
              broadcastKnowledgeRef.current?.({
                aliases: [
                  {
                    rawKey: normalizeAliasKey(editingLabel.rawLabel),
                    rawLabel: editingLabel.rawLabel,
                    customLabel: nextName,
                    customKind: nextKind,
                    notes: editingLabel.notes,
                    color: editingLabel.color,
                    segmented: editingLabel.isSegmented,
                  },
                ],
                person: editingLabel.saveToMemory
                  ? { name: nextName, role: "распознан в кадре" }
                  : undefined,
              });
              const latestAlias = updatedAliases.find(
                (a) => a.rawKey === normalizeAliasKey(editingLabel.rawLabel)
              );
              if (latestAlias) emitSwarmMemorySync({ aliases: [latestAlias] });
              pushNotice(`метка: ${editingLabel.rawLabel} → ${nextName}`, "system");
              setEditingLabel(null);
            }}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <span className="font-semibold text-sm">Параметры объекта</span>
              <button
                type="button"
                onClick={() => setEditingLabel(null)}
                className="min-w-[40px] min-h-[40px] -mr-2 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
                aria-label="Закрыть редактирование"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-[11px] font-mono text-white/50 truncate">
              Детекция: {editingLabel.rawLabel}
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[10px] uppercase font-mono text-white/60">
                Имя или название
              </label>
              <input
                type="text"
                autoFocus
                maxLength={40}
                value={editingLabel.draft}
                onChange={(e) =>
                  setEditingLabel((prev) =>
                    prev ? { ...prev, draft: e.target.value } : null
                  )
                }
                placeholder="Имя человека или предмета"
                className="w-full min-h-[40px] bg-white/5 border border-white/20 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/70"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <label className="text-[10px] uppercase font-mono text-white/60">
                  Тип объекта
                </label>
                <select
                  value={editingLabel.kind}
                  onChange={(e) =>
                    setEditingLabel((prev) =>
                      prev
                        ? {
                            ...prev,
                            kind: e.target.value as
                              | "person"
                              | "object"
                              | "action"
                              | "device"
                              | "text"
                              | "hazard",
                          }
                        : null
                    )
                  }
                  className="min-h-[40px] bg-neutral-900 border border-white/20 px-2 py-1.5 text-xs text-white outline-none"
                >
                  <option value="object">Предмет (Object)</option>
                  <option value="person">Человек (Person)</option>
                  <option value="device">Устройство (Device)</option>
                  <option value="hazard">Опасность (Hazard)</option>
                  <option value="text">Текст (Text)</option>
                  <option value="action">Действие (Action)</option>
                </select>
              </div>

              <div className="flex flex-col gap-1">
                <label className="text-[10px] uppercase font-mono text-white/60">
                  Акцентный цвет
                </label>
                <select
                  value={editingLabel.color || "cyan"}
                  onChange={(e) =>
                    setEditingLabel((prev) =>
                      prev ? { ...prev, color: e.target.value } : null
                    )
                  }
                  className="min-h-[40px] bg-neutral-900 border border-white/20 px-2 py-1.5 text-xs text-white outline-none"
                >
                  <option value="cyan">Лазерный циан</option>
                  <option value="amber">Янтарь / Золото</option>
                  <option value="emerald">Изумруд</option>
                  <option value="ruby">Рубин / Опасность</option>
                  <option value="purple">Фиолетовый</option>
                  <option value="white">Холодный белый</option>
                </select>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[10px] uppercase font-mono text-white/60">
                Заметка или описание
              </label>
              <input
                type="text"
                maxLength={80}
                value={editingLabel.notes || ""}
                onChange={(e) =>
                  setEditingLabel((prev) =>
                    prev ? { ...prev, notes: e.target.value } : null
                  )
                }
                placeholder="Факты, свойства, примечание"
                className="w-full min-h-[40px] bg-white/5 border border-white/20 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/70"
              />
            </div>

            <div className="flex items-center gap-2 pt-1 border-t border-white/10">
              <button
                type="button"
                onClick={() => {
                  const targetTrack = spatial.trackerRef.current?.selectTrackById(
                    editingLabel.trackId,
                    false,
                    editingLabel.color || "cyan"
                  );
                  setEditingLabel((prev) =>
                    prev
                      ? {
                          ...prev,
                          isSelected: targetTrack?.isSelected,
                          isSegmented: targetTrack?.isSegmented,
                        }
                      : null
                  );
                }}
                className={`flex-1 min-h-[40px] py-1.5 border text-[11px] font-mono transition-colors cursor-pointer ${
                  editingLabel.isSelected
                    ? "border-cyan-400 bg-cyan-500/20 text-cyan-200"
                    : "border-white/20 hover:border-white/40 text-white/80"
                }`}
              >
                {editingLabel.isSelected ? "Выделен ✓" : "Выделить"}
              </button>

              <button
                type="button"
                onClick={() => {
                  const targetTrack = spatial.trackerRef.current?.selectTrackById(
                    editingLabel.trackId,
                    true,
                    editingLabel.color || "cyan"
                  );
                  setEditingLabel((prev) =>
                    prev
                      ? {
                          ...prev,
                          isSelected: targetTrack?.isSelected,
                          isSegmented: targetTrack?.isSegmented,
                        }
                      : null
                  );
                }}
                className={`flex-1 min-h-[40px] py-1.5 border text-[11px] font-mono transition-colors cursor-pointer ${
                  editingLabel.isSegmented
                    ? "border-emerald-400 bg-emerald-500/20 text-emerald-200"
                    : "border-white/20 hover:border-white/40 text-white/80"
                }`}
              >
                {editingLabel.isSegmented ? "Контур ✓" : "Контур"}
              </button>
            </div>

            {editingLabel.kind === "person" && (
              <label className="flex items-center justify-between text-[11px] text-white/80 cursor-pointer pt-1">
                <span>Сохранить в базу людей</span>
                <input
                  type="checkbox"
                  checked={editingLabel.saveToMemory}
                  onChange={(e) =>
                    setEditingLabel((prev) =>
                      prev ? { ...prev, saveToMemory: e.target.checked } : null
                    )
                  }
                  className="accent-white w-4 h-4"
                />
              </label>
            )}

            <div className="flex items-center gap-2 pt-2 border-t border-white/10">
              <button
                type="submit"
                disabled={!editingLabel.draft.trim()}
                className="flex-1 min-h-[44px] py-2 bg-white text-black font-semibold text-xs hover:bg-white/90 disabled:opacity-40 cursor-pointer"
              >
                Применить
              </button>
              <button
                type="button"
                onClick={() => setEditingLabel(null)}
                className="min-h-[44px] px-3 py-2 border border-white/20 text-white/75 hover:text-white text-xs cursor-pointer"
              >
                Отмена
              </button>
            </div>
          </form>
        )}
      </MobileBottomSheet>

      {/* Voice & Text Search Modal across memories, people, and device streams */}
      {voiceSearchOpen && (
        <Suspense fallback={null}>
          <VoiceSearchModal
            isOpen={voiceSearchOpen}
            onClose={() => setVoiceSearchOpen(false)}
            people={people}
            memories={memories}
            meshNodes={mesh.externalNodes}
            sceneDescription={spatial.sceneDescription}
            crossSearchHits={mesh.crossSearchHits}
            crossSearchPending={mesh.crossSearchPending}
            onRunCrossSearch={mesh.runCrossCameraSearch}
            captureSearchFrame={() =>
              captureFrame({ maxDim: 768, quality: 0.72 })?.data ?? null
            }
            onSelectNode={(node) => {
              if (
                pipNodeId !== node.nodeId &&
                !node.nodeId.endsWith("_cam2") &&
                !mesh.remoteStreams.has(node.nodeId)
              ) {
                mesh.requestPeerStream(node.nodeId);
              }
              setPipNodeId((prev) => (prev === node.nodeId ? null : node.nodeId));
            }}
            onNotice={pushNotice}
          />
        </Suspense>
      )}

      {/* Bluetooth Devices & Spatial Sensors Drawer */}
      {bluetoothOpen && (
        <Suspense fallback={null}>
          <BluetoothDrawer
            isOpen={bluetoothOpen}
            isBleSupported={bluetooth.isBleSupported}
            isBlePolicyBlocked={bluetooth.isBlePolicyBlocked}
            isBleAvailable={bluetooth.isBleAvailable}
            devices={bluetooth.devices}
            isScanning={bluetooth.isScanning}
            lastError={bluetooth.lastError}
            audioInputs={bluetooth.audioInputs}
            audioOutputs={bluetooth.audioOutputs}
            audioLabelsHidden={bluetooth.audioLabelsHidden}
            selectedAudioInputId={settings.bluetoothAudioInputId || ""}
            selectedAudioOutputId={settings.bluetoothAudioOutputId || ""}
            spatialContextSummary={bluetooth.spatialContextSummary}
            onConnectBle={() => void bluetooth.connectBluetoothDevice()}
            onReconnectBle={(id) => void bluetooth.reconnectDevice(id)}
            onDisconnectBle={bluetooth.disconnectDevice}
            onSendUart={bluetooth.sendUartCommand}
            onSelectAudioInput={(id) => updateSettings({ bluetoothAudioInputId: id })}
            onSelectAudioOutput={(id) => updateSettings({ bluetoothAudioOutputId: id })}
            onRefreshAudio={() => void bluetooth.refreshAudioDevices()}
            onRequestAudioLabels={() => void bluetooth.requestMicAndRefreshAudio()}
            onClose={() => setBluetoothOpen(false)}
          />
        </Suspense>
      )}

      {/* System Diagnostics & 40 Improvements Drawer */}
      {diagnosticDrawerOpen && (
        <Suspense fallback={null}>
          <AgentDiagnosticDrawer
            isOpen={diagnosticDrawerOpen}
            onClose={() => setDiagnosticDrawerOpen(false)}
            onTriggerTrackerRescan={() => spatial.forceRescan()}
          />
        </Suspense>
      )}

      {/* Background Large-File Preloader & Incremental Plugin Manager */}
      <AssetPreloaderOverlay
        snapshot={backgroundPlugins.snapshot}
        isOpen={assetsModalOpen}
        onOpen={() => setAssetsModalOpen(true)}
        onClose={() => setAssetsModalOpen(false)}
        onPause={backgroundPlugins.pause}
        onResume={backgroundPlugins.resume}
        onRetry={() => void backgroundPlugins.retryMissing()}
        onClearCache={() => void backgroundPlugins.clearCachedPacks()}
        onToggleItem={backgroundPlugins.setItemEnabled}
      />
    </div>
  );
}
