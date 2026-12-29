import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  Bluetooth,
  Compass,
  Glasses,
  Layers,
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
  X,
} from "lucide-react";
import {
  auth,
  googleProvider,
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
  removeLocalLabelAlias,
  saveLocalLabelAlias,
  saveLocalMeshRoomsCache,
  type LabelAliasEntry,
} from "./lib/localDataCache";
import { loadSettings, saveSettings } from "./lib/settingsStore";
import { useCameraStream } from "./hooks/useCameraStream";
import { useCompassAndSensors } from "./hooks/useCompassAndSensors";
import { useEnvironmentDiscovery } from "./hooks/useEnvironmentDiscovery";
import { useLiveAssistant, type LiveToolCall } from "./hooks/useLiveAssistant";
import { useLiveVideoChannel } from "./hooks/useLiveVideoChannel";
import { useSpatialVision } from "./hooks/useSpatialVision";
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
import {
  SpatialLabelsLayer,
  type AnchoredRoomPin,
} from "./components/SpatialLabelsLayer";
import { MemoryDrawer } from "./components/MemoryDrawer";
import { MeshHubDrawer } from "./components/MeshHubDrawer";
import { BluetoothDrawer } from "./components/BluetoothDrawer";
import { OpticsPanel } from "./components/OpticsPanel";
import { VoiceSearchModal } from "./components/VoiceSearchModal";
import { DeductivePredictionOverlay } from "./components/DeductivePredictionOverlay";
import { DraggableRemoteVideoWindow } from "./components/DraggableRemoteVideoWindow";
import { RemoteStreamLabelsOverlay } from "./components/RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./components/RemoteVideoView";
import type {
  AssistantSettings,
  FactMemory,
  HudNotice,
  IncomingMeshMessage,
  MemoryCategory,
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
  const [bluetoothOpen, setBluetoothOpen] = useState(false);
  const [voiceSearchOpen, setVoiceSearchOpen] = useState(false);
  const [filtersMenuOpen, setFiltersMenuOpen] = useState(false);
  const [labelAliases, setLabelAliases] = useState<LabelAliasEntry[]>(() =>
    loadLocalLabelAliases()
  );
  const [editingLabel, setEditingLabel] = useState<{
    trackId: number;
    rawLabel: string;
    draft: string;
    kind: "person" | "object" | "action";
    saveToMemory: boolean;
  } | null>(null);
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

  const peopleRef = useRef<PersonMemory[]>(people);
  const memoriesRef = useRef<FactMemory[]>(memories);
  const userRef = useRef<User | null>(user);
  const lastTapRef = useRef<number>(0);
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

  const pushNotice = useCallback(
    (text: string, kind: HudNotice["kind"] = "system") => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setNotices((prev) => [...prev.slice(-3), { id, text, kind, createdAt: Date.now() }]);
      window.setTimeout(() => {
        setNotices((prev) => prev.filter((item) => item.id !== id));
      }, 3900);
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

  // Boot Firestore connection check & auth listener
  useEffect(() => {
    void testFirestoreConnection();
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (firebaseUser) {
        void ensureUserProfile(firebaseUser).catch((err) => {
          console.error("Profile init failed:", err);
        });
      }
    });
    return unsub;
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

  // Camera stream with low-res fast capture preset
  const {
    stream: cameraStream,
    error: cameraError,
    cameraFps,
    captureFrame,
    drawFrame,
  } = useCameraStream(settings.facingMode, settings.visionResolution);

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
        if (existing && input.replace) {
          const updated: PersonMemory = {
            ...existing,
            name: nameClean || existing.name,
            role: clampStr(input.role ?? "", 120),
            appearance: clampStr(input.appearance ?? "", 400),
            notes: clampStr(input.notes ?? "", 1200),
            tags: sanitizeTags(input.tags ?? []),
            updatedAtMs: Date.now(),
          };
          await replacePersonRemote(activeUser.uid, updated);
          return updated;
        }
        return await createOrUpdatePersonRemote(activeUser.uid, existing, {
          name: nameClean,
          role: input.role,
          appearance: input.appearance,
          notes: input.notes,
          tags: input.tags,
        });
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
      return saved;
    },
    []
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
        return await createOrUpdateMemoryRemote(activeUser.uid, existing, {
          title: titleClean,
          content: contentClean,
          category: input.category,
        });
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
      return saved;
    },
    []
  );

  const removePerson = useCallback(
    async (id: string) => {
      const activeUser = userRef.current;
      if (activeUser) {
        await deletePersonRemote(activeUser.uid, id);
      } else {
        const next = peopleRef.current.filter((p) => p.id !== id);
        setPeople(next);
        saveLocalPeople(next);
      }
      pushNotice("− запись удалена", "system");
    },
    [pushNotice]
  );

  const removeMemory = useCallback(
    async (id: string) => {
      const activeUser = userRef.current;
      if (activeUser) {
        await deleteMemoryRemote(activeUser.uid, id);
      } else {
        const next = memoriesRef.current.filter((m) => m.id !== id);
        setMemories(next);
        saveLocalMemories(next);
      }
      pushNotice("− факт удалён", "system");
    },
    [pushNotice]
  );

  const fusedContextRef = useRef("");
  const bluetoothContextRef = useRef("");
  const environmentContextRef = useRef("");
  const filterContextRef = useRef("");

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

  useEffect(() => {
    environmentContextRef.current = environment.contextSummary;
  }, [environment.contextSummary]);

  const getMemorySnapshot = useCallback(() => {
    const base = buildMemorySnapshot(peopleRef.current, memoriesRef.current);
    const parts = [base];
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
              appliedLabels.push("женский голос (Zephyr)");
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
              ];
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

  // Completely isolated spatial vision & fast multi-worker object tracking side-channel
  const spatial = useSpatialVision({
    enabled: settings.showSpatialLabels,
    cameraActive: Boolean(cameraStream),
    captureFrame: captureSpatialFrame,
    peopleRoster,
    labelAliases,
  });

  // Device compass, magnetometer & IMU sensors for EM filter fusion
  const compass = useCompassAndSensors(
    settings.activeStreamFilters.includes("em-field")
  );

  // Separate non-blocking independent Web Workers for video stream filters
  const workerFilters = useStreamFilterWorkers({
    activeFilters: settings.activeStreamFilters,
    sensitivity: settings.streamFilterSensitivity,
    stream: cameraStream,
    compass: compass.snapshot,
    bluetoothDevicesCount: bluetooth.connectedCount,
    networkRttMs: environment.snapshot.rttMs,
  });

  useEffect(() => {
    filterContextRef.current = workerFilters.contextSummary;
  }, [workerFilters.contextSummary]);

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
    onNotice: pushNotice,
    onRemoteOpticsCommand: (patch, fromName) => {
      updateSettings(patch);
      pushNotice(`оптика от ${fromName}`, "system");
    },
    onIncomingMessage: handleIncomingDeviceMessage,
  });

  sendRemoteOpticsRef.current = mesh.sendRemoteOptics;
  sendMeshMessageRef.current = mesh.sendMeshMessage;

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
    audioInputDeviceId: settings.bluetoothAudioInputId,
    audioOutputDeviceId: settings.bluetoothAudioOutputId,
    onSaveResetContext: (summary) => {
      if (!summary.trim()) return;
      void upsertMemory({
        title: "Контекст перед сбросом",
        content: summary.trim(),
        category: "note",
      });
    },
    onErrorNotice: (msg) => pushNotice(msg, "error"),
  });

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
  const greetingText = userFirstName
    ? `Привет, ${userFirstName}. Я Око — вижу камеру и готов отвечать без задержек.`
    : "Привет. Я Око — вижу камеру и готов отвечать без задержек.";

  // Push updated memory, external-camera, Bluetooth, environment & filter context into active live session
  useEffect(() => {
    if (live.state === "listening" || live.state === "speaking") {
      const parts = [buildMemorySnapshot(people, memories)];
      if (mesh.fusedContextSummary) parts.push(mesh.fusedContextSummary);
      if (bluetooth.spatialContextSummary) parts.push(bluetooth.spatialContextSummary);
      if (environment.contextSummary) parts.push(environment.contextSummary);
      if (workerFilters.contextSummary) parts.push(workerFilters.contextSummary);
      live.sendContextUpdate(parts.join("\n\n"));
    }
  }, [
    people,
    memories,
    mesh.fusedContextSummary,
    bluetooth.spatialContextSummary,
    environment.contextSummary,
    workerFilters.contextSummary,
    live.state,
    live.sendContextUpdate,
  ]);

  // Keep phone screen awake while live, Cardboard, or Full Immersion mode is active
  useEffect(() => {
    const shouldLock =
      settings.cardboardMode ||
      settings.immersionMode ||
      live.state === "listening" ||
      live.state === "speaking";
    if (!shouldLock || !("wakeLock" in navigator)) return;

    let wakeLock: WakeLockSentinel | null = null;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinel> };
    };
    nav.wakeLock
      ?.request("screen")
      .then((sentinel) => {
        wakeLock = sentinel;
      })
      .catch(() => {
        // ignore unsupported or rejected wake lock
      });

    return () => {
      void wakeLock?.release().catch(() => {});
    };
  }, [settings.cardboardMode, settings.immersionMode, live.state]);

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

  const [stereoFallbackEntities, setStereoFallbackEntities] = useState<
    RemoteTrackedEntity[]
  >([]);

  useEffect(() => {
    setStereoFallbackEntities([]);
  }, [pipNodeId]);

  const handleSelectMeshNode = useCallback(
    (node: MeshNodeTelemetry) => {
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
    if (live.state === "idle" || live.state === "error") {
      void live.start();
    } else {
      live.stop();
    }
  }, [live]);

  const handleSignIn = useCallback(async () => {
    setAuthLoading(true);
    try {
      await signInWithPopup(auth, googleProvider);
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
      await signOut(auth);
      pushNotice("выход из облака", "system");
    } catch (err) {
      console.error("Sign out error:", err);
    }
  }, [pushNotice]);

  // Double-tap screen in Cardboard/Immersion mode toggles live voice; single tap enters pending fullscreen & reveals controls
  const handleViewportClick = useCallback(() => {
    if (memoryOpen || opticsOpen || meshHubOpen || bluetoothOpen) return;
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
    }
  }, [
    awaitingFsTap,
    bluetoothOpen,
    effectiveImmersion,
    handleToggleLive,
    isFullscreen,
    isLandscape,
    memoryOpen,
    opticsOpen,
    meshHubOpen,
    requestMobileFullscreen,
    revealImmersionChromeTemporarily,
    settings.cardboardMode,
  ]);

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
              onPlayPin={handlePlayPin}
              onRemovePin={handleRemovePin}
            />
            <HudOverlay
              eyeOffsetPx={halfConvergence}
              isStereo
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
              onOpenBluetooth={() => setBluetoothOpen(true)}
              onSelectMeshNode={handleSelectMeshNode}
            />
            <EdgeRadarOverlay
              nodes={mesh.externalNodes}
              viewerBearingDeg={mesh.effectiveViewerBearingDeg}
              eyeOffsetPx={halfConvergence}
              isStereo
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
              const pipEntities =
                stereoPip.entities.length > 0
                  ? stereoPip.entities
                  : stereoFallbackEntities;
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
                    fallbackDetect={
                      settings.showSpatialLabels && stereoPip.entities.length === 0
                    }
                    onFallbackEntities={setStereoFallbackEntities}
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
              onPlayPin={handlePlayPin}
              onRemovePin={handleRemovePin}
            />
            <HudOverlay
              eyeOffsetPx={-halfConvergence}
              isStereo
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
              onOpenBluetooth={() => setBluetoothOpen(true)}
              onSelectMeshNode={handleSelectMeshNode}
            />
            <EdgeRadarOverlay
              nodes={mesh.externalNodes}
              viewerBearingDeg={mesh.effectiveViewerBearingDeg}
              eyeOffsetPx={-halfConvergence}
              isStereo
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
              const pipEntities =
                stereoPip.entities.length > 0
                  ? stereoPip.entities
                  : stereoFallbackEntities;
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
          <VideoPane
            stream={cameraStream}
            facingMode={settings.facingMode}
            zoom={settings.lensZoom}
          />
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
            onPlayPin={handlePlayPin}
            onRemovePin={handleRemovePin}
            onEditLabel={(info) =>
              setEditingLabel({
                trackId: info.trackId,
                rawLabel: info.label,
                draft: info.label,
                kind: info.kind,
                saveToMemory: info.kind === "person",
              })
            }
          />
          <HudOverlay
            eyeOffsetPx={0}
            isStereo={false}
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
            onOpenBluetooth={() => setBluetoothOpen(true)}
            onSelectMeshNode={handleSelectMeshNode}
          />
          <EdgeRadarOverlay
            nodes={mesh.externalNodes}
            viewerBearingDeg={mesh.effectiveViewerBearingDeg}
            isStereo={false}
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

      {/* FLOATING GLASS CONTROL DOCK — auto-hides in Full Immersion Mode */}
      {(effectiveImmersion
        ? immersionChromeVisible
        : !settings.cardboardMode || stereoControlsVisible) && (
        <div
          className={`fixed top-0 z-30 hud-safe-top pt-2 transition-opacity duration-200 pointer-events-none ${
            settings.cardboardMode
              ? "left-1/2 -translate-x-1/2 opacity-90"
              : "right-0 hud-safe-x"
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

            <button
              type="button"
              onClick={() => void handleTogglePinRecord()}
              className={`hud-ctrl-btn ${
                isRecordingPin ? "hud-ctrl-btn-alert" : ""
              }`}
              aria-pressed={isRecordingPin}
              aria-label={
                isRecordingPin
                  ? "Остановить запись точки"
                  : "Голосовая заметка к точке"
              }
              title={
                isRecordingPin
                  ? "Остановить запись точки"
                  : "Голосовая заметка к точке"
              }
            >
              <MapPin className="w-4 h-4" />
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
              onClick={() => setBluetoothOpen(true)}
              className={`hud-ctrl-btn ${
                bluetooth.hasObstacleAlert
                  ? "hud-ctrl-btn-alert"
                  : bluetooth.connectedCount > 0
                    ? "hud-ctrl-btn-active"
                    : "hud-ctrl-btn-dim"
              }`}
              aria-label="Bluetooth-устройства и сенсоры"
              title={`Bluetooth-устройства и сенсоры (${bluetooth.connectedCount})`}
            >
              <Bluetooth className="w-4 h-4" />
              {(bluetooth.hasObstacleAlert || bluetooth.connectedCount > 0) && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full ${
                    bluetooth.hasObstacleAlert
                      ? "bg-amber-300 shadow-[0_0_6px_rgba(252,211,77,0.95)]"
                      : "bg-emerald-300 shadow-[0_0_6px_rgba(110,231,183,0.95)]"
                  }`}
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleToggleCardboard()}
              className={`hud-ctrl-btn ${
                settings.cardboardMode
                  ? "hud-ctrl-btn-active"
                  : "hud-ctrl-btn-dim"
              }`}
              aria-pressed={settings.cardboardMode}
              aria-label="Режим Cardboard"
              title="Режим Cardboard"
            >
              <Glasses className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => void toggleFullImmersion()}
              className={`hud-ctrl-btn ${
                settings.immersionMode || isFullscreen
                  ? "hud-ctrl-btn-active"
                  : ""
              }`}
              aria-pressed={settings.immersionMode || isFullscreen}
              aria-label={
                settings.immersionMode
                  ? "Выйти из полного погружения"
                  : "Полное погружение и полный экран"
              }
              title={
                settings.immersionMode
                  ? "Выйти из полного погружения (F / Esc)"
                  : "Полное погружение и полный экран (F)"
              }
            >
              {settings.immersionMode || isFullscreen ? (
                <Minimize className="w-4 h-4" />
              ) : (
                <Maximize className="w-4 h-4" />
              )}
            </button>

            <span className="hud-topbar-divider" aria-hidden="true" />

            <button
              type="button"
              onClick={() => setFiltersMenuOpen((v) => !v)}
              className={`hud-ctrl-btn ${
                settings.activeStreamFilters.length > 0
                  ? "hud-ctrl-btn-active"
                  : filtersMenuOpen
                    ? ""
                    : "hud-ctrl-btn-dim"
              }`}
              aria-pressed={filtersMenuOpen || settings.activeStreamFilters.length > 0}
              aria-label="Фильтры видеопотока (скрытые объекты, камеры, ЭМ)"
              title={`Фильтры видеопотока (${settings.activeStreamFilters.length})`}
            >
              <Layers className="w-4 h-4" />
              {settings.activeStreamFilters.length > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-cyan-300 shadow-[0_0_6px_rgba(103,232,249,0.95)]"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => setOpticsOpen(true)}
              className="hud-ctrl-btn"
              aria-label="Оптика и голос"
              title="Оптика и голос"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setVoiceSearchOpen(true)}
              className="hud-ctrl-btn"
              aria-label="Голосовой поиск по памяти и камерам"
              title="Голосовой поиск"
            >
              <Search className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => setMemoryOpen(true)}
              className="hud-ctrl-btn"
              aria-label="Память людей и фактов"
              title="Память"
            >
              <Users className="w-4 h-4" />
            </button>
          </div>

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

      {/* Subtle bare start trigger on idle — zero background box, crisp black ink */}
      {live.state === "idle" &&
        !settings.cardboardMode &&
        !settings.immersionMode &&
        !memoryOpen &&
        !opticsOpen &&
        !meshHubOpen &&
        !bluetoothOpen && (
        <div
          className="pointer-events-none fixed inset-x-0 bottom-12 z-20 flex justify-center"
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

      {live.state === "idle" &&
        settings.cardboardMode &&
        !effectiveImmersion &&
        !memoryOpen &&
        !opticsOpen &&
        !meshHubOpen &&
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

      {/* Optics & Voice Calibration Panel */}
      <OpticsPanel
        isOpen={opticsOpen}
        settings={settings}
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

      {/* Multi-Device & Multi-Camera Mesh Hub */}
      <MeshHubDrawer
        isOpen={meshHubOpen}
        settings={settings}
        connected={mesh.connected}
        meshPingMs={mesh.meshPingMs}
        meshError={mesh.meshError}
        externalNodes={mesh.externalNodes}
        remoteStreams={mesh.remoteStreams}
        secondaryStream={mesh.secondaryStream}
        availableCameras={mesh.availableCameras}
        secondaryError={mesh.secondaryError}
        effectiveViewerBearingDeg={mesh.effectiveViewerBearingDeg}
        fusedContextSummary={mesh.fusedContextSummary}
        pipNodeId={pipNodeId}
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
        onRequestStream={mesh.requestPeerStream}
        onClose={() => setMeshHubOpen(false)}
      />

      {/* Tap-to-rename modal for immediate post-recognition updates of names & objects */}
      {editingLabel && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-[2px] p-4"
          onClick={() => setEditingLabel(null)}
        >
          <form
            className="w-full max-w-xs bg-neutral-950/95 border border-white/18 p-4 flex flex-col gap-3 text-xs text-white"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              const nextName = editingLabel.draft.trim();
              if (!nextName) return;
              const nextKind = editingLabel.saveToMemory ? "person" : editingLabel.kind;
              spatial.trackerRef.current?.updateTrackLabel(
                editingLabel.trackId,
                nextName,
                nextKind
              );
              const updatedAliases = saveLocalLabelAlias(
                editingLabel.rawLabel,
                nextName,
                nextKind
              );
              setLabelAliases(updatedAliases);
              if (editingLabel.saveToMemory) {
                void upsertPerson({
                  name: nextName,
                  role: "распознан в кадре",
                });
              }
              pushNotice(`метка: ${editingLabel.rawLabel} → ${nextName}`, "system");
              setEditingLabel(null);
            }}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <span className="font-semibold">Обновить метку</span>
              <button
                type="button"
                onClick={() => setEditingLabel(null)}
                className="text-white/60 hover:text-white cursor-pointer"
                aria-label="Закрыть редактирование"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-[11px] font-mono text-white/55 truncate">
              Было: {editingLabel.rawLabel}
            </div>
            <input
              type="text"
              autoFocus
              maxLength={36}
              value={editingLabel.draft}
              onChange={(e) =>
                setEditingLabel((prev) =>
                  prev ? { ...prev, draft: e.target.value } : null
                )
              }
              placeholder="Имя человека или название объекта"
              className="w-full bg-white/5 border border-white/20 px-2.5 py-2 text-xs text-white outline-none focus:border-cyan-400/70"
            />
            <label className="flex items-center justify-between text-[11px] text-white/80 cursor-pointer">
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
            <div className="flex items-center gap-2 pt-1">
              <button
                type="submit"
                disabled={!editingLabel.draft.trim()}
                className="flex-1 py-2 bg-white text-black font-semibold text-xs hover:bg-white/90 disabled:opacity-40 cursor-pointer"
              >
                Обновить
              </button>
              <button
                type="button"
                onClick={() => setEditingLabel(null)}
                className="px-3 py-2 border border-white/20 text-white/75 hover:text-white text-xs cursor-pointer"
              >
                Отмена
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Voice & Text Search Modal across memories, people, and device streams */}
      <VoiceSearchModal
        isOpen={voiceSearchOpen}
        onClose={() => setVoiceSearchOpen(false)}
        people={people}
        memories={memories}
        meshNodes={mesh.externalNodes}
        sceneDescription={spatial.sceneDescription}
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

      {/* Bluetooth Devices & Spatial Sensors Drawer */}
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

      {/* Experimental deductive prediction layer */}
      <DeductivePredictionOverlay
        sceneDescription={spatial.sceneDescription}
        entities={[]}
        enabled={settings.showSpatialLabels}
      />
    </div>
  );
}
