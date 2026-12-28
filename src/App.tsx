import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  Glasses,
  MapPin,
  Maximize,
  Minimize,
  Mic,
  MicOff,
  Radio,
  ScanEye,
  SlidersHorizontal,
  Square,
  SwitchCamera,
  Users,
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
import { loadSettings, saveSettings } from "./lib/settingsStore";
import { useCameraStream } from "./hooks/useCameraStream";
import { useLiveAssistant, type LiveToolCall } from "./hooks/useLiveAssistant";
import { useSpatialVision } from "./hooks/useSpatialVision";
import { HudOverlay } from "./components/HudOverlay";
import { VideoPane } from "./components/VideoPane";
import {
  SpatialLabelsLayer,
  type AnchoredRoomPin,
} from "./components/SpatialLabelsLayer";
import { MemoryDrawer } from "./components/MemoryDrawer";
import { OpticsPanel } from "./components/OpticsPanel";
import type {
  AssistantSettings,
  FactMemory,
  HudNotice,
  MemoryCategory,
  PersonMemory,
  SpatialPin,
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
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [stereoControlsVisible, setStereoControlsVisible] = useState(true);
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
  } = useCameraStream(settings.facingMode, settings.visionResolution);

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

  const getMemorySnapshot = useCallback(
    () => buildMemorySnapshot(peopleRef.current, memoriesRef.current),
    []
  );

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
    [pushNotice, removeMemory, removePerson, upsertMemory, upsertPerson]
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

  // Completely isolated spatial vision & fast multi-worker object tracking side-channel
  const spatial = useSpatialVision({
    enabled: settings.showSpatialLabels,
    cameraActive: Boolean(cameraStream),
    captureFrame,
    peopleRoster,
  });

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

  const live = useLiveAssistant({
    voiceName: settings.voiceName,
    autoGreeting: settings.autoGreeting,
    cameraFps,
    getMemorySnapshot,
    captureFrame,
    shouldSendFrame: () => {
      if (!settings.showSpatialLabels || !spatial.trackerRef.current) return true;
      const change = spatial.trackerRef.current.getSceneChangeSinceLastScan();
      return (
        change.diff >= 0.022 ||
        change.movedRatio >= 0.04 ||
        change.hotRatio >= 0.015
      );
    },
    onToolCalls: handleToolCalls,
    onErrorNotice: (msg) => pushNotice(msg, "error"),
  });

  const userFirstName = user?.displayName?.split(" ")[0];
  const greetingText = userFirstName
    ? `Привет, ${userFirstName}. Я Око — вижу камеру и готов отвечать без задержек.`
    : "Привет. Я Око — вижу камеру и готов отвечать без задержек.";

  // Push updated memory context into active live session when memories change manually
  useEffect(() => {
    if (live.state === "listening" || live.state === "speaking") {
      live.sendContextUpdate(buildMemorySnapshot(people, memories));
    }
  }, [people, memories, live.state, live.sendContextUpdate]);

  // Keep phone screen awake while live or in Cardboard mode
  useEffect(() => {
    const shouldLock =
      settings.cardboardMode ||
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
  }, [settings.cardboardMode, live.state]);

  // Track fullscreen changes
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // ignore if browser/iframe blocks fullscreen
    }
  }, []);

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

  // Double-tap screen in Cardboard mode starts/stops live voice hands-free; single tap toggles minimal controls
  const handleViewportClick = useCallback(() => {
    if (memoryOpen || opticsOpen) return;
    const now = Date.now();
    if (settings.cardboardMode) {
      if (now - lastTapRef.current < 320) {
        handleToggleLive();
        lastTapRef.current = 0;
        return;
      }
      lastTapRef.current = now;
      setStereoControlsVisible((v) => !v);
    }
  }, [handleToggleLive, memoryOpen, opticsOpen, settings.cardboardMode]);

  const isLive =
    live.state === "listening" ||
    live.state === "speaking" ||
    live.state === "connecting";

  const halfConvergence = settings.hudConvergencePx / 2;
  const leftCamOffsetX = -settings.eyeSeparationPx + settings.stereoCameraOffsetPx;
  const rightCamOffsetX = settings.eyeSeparationPx - settings.stereoCameraOffsetPx;

  return (
    <div
      className="fixed inset-0 h-dvh w-screen overflow-hidden bg-black text-white select-none"
      onClick={handleViewportClick}
    >
      {/* VIDEO LAYER: Mono or Cardboard Dual-Eye Stereo SBS */}
      {settings.cardboardMode ? (
        <div className="absolute inset-0 grid grid-cols-2 w-full h-full">
          {/* Left Eye */}
          <div className="relative h-full w-full overflow-hidden">
            <VideoPane
              stream={cameraStream}
              facingMode={settings.facingMode}
              offsetX={leftCamOffsetX}
              zoom={settings.lensZoom}
              distortion={settings.lensDistortion}
              eyeSign={1}
              stereoDepth={settings.stereoDepthScale}
              trackerRef={spatial.trackerRef}
            />
            <SpatialLabelsLayer
              trackerRef={spatial.trackerRef}
              stream={cameraStream}
              enabled={settings.showSpatialLabels}
              facingMode={settings.facingMode}
              offsetX={leftCamOffsetX}
              zoom={settings.lensZoom}
              lensDistortion={settings.lensDistortion}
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
              stereoDepthScale={settings.stereoDepthScale}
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
              metrics={live.metrics}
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
            />
            {/* Optical binocular aperture vignette */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(ellipse at center, transparent 54%, rgba(0,0,0,0.45) 82%, rgba(0,0,0,0.88) 100%)",
              }}
              aria-hidden="true"
            />
          </div>

          {/* Right Eye */}
          <div className="relative h-full w-full overflow-hidden">
            <VideoPane
              stream={cameraStream}
              facingMode={settings.facingMode}
              offsetX={rightCamOffsetX}
              zoom={settings.lensZoom}
              distortion={settings.lensDistortion}
              eyeSign={-1}
              stereoDepth={settings.stereoDepthScale}
              trackerRef={spatial.trackerRef}
            />
            <SpatialLabelsLayer
              trackerRef={spatial.trackerRef}
              stream={cameraStream}
              enabled={settings.showSpatialLabels}
              facingMode={settings.facingMode}
              offsetX={rightCamOffsetX}
              zoom={settings.lensZoom}
              lensDistortion={settings.lensDistortion}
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
              stereoDepthScale={settings.stereoDepthScale}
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
              metrics={live.metrics}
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
            />
            {/* Optical binocular aperture vignette */}
            <div
              className="pointer-events-none absolute inset-0"
              style={{
                background:
                  "radial-gradient(ellipse at center, transparent 54%, rgba(0,0,0,0.45) 82%, rgba(0,0,0,0.88) 100%)",
              }}
              aria-hidden="true"
            />
          </div>

          {/* Thin optical center divider for Cardboard lenses */}
          <div
            className="pointer-events-none absolute top-0 bottom-0 left-1/2 -translate-x-1/2 w-[1px] bg-white/20"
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
          />
          <HudOverlay
            eyeOffsetPx={0}
            isStereo={false}
            state={live.state}
            isMuted={live.isMuted}
            audioLevel={live.audioLevel}
            waveformSamplesRef={live.waveformSamplesRef}
            transcripts={live.transcripts}
            metrics={live.metrics}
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
            onOpenMemory={() => setMemoryOpen(true)}
          />
        </div>
      )}

      {/* BARE FLOATING ICON CONTROLS — zero background, zero pills, crisp optical drop-shadow */}
      {(!settings.cardboardMode || stereoControlsVisible) && (
        <div
          className={`fixed top-0 z-30 flex items-center hud-safe-top pt-1 ${
            settings.cardboardMode
              ? "left-1/2 -translate-x-1/2 gap-0.5 opacity-80"
              : "right-0 hud-safe-x gap-0.5"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={handleToggleLive}
            className={`min-w-[40px] min-h-[40px] flex items-center justify-center transition-colors hud-icon-ink cursor-pointer ${
              isLive
                ? "text-emerald-950 hover:opacity-75"
                : "text-zinc-950 hover:opacity-75"
            }`}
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
              className={`min-w-[40px] min-h-[40px] flex items-center justify-center transition-colors hud-icon-ink cursor-pointer ${
                live.isMuted
                  ? "text-rose-900"
                  : "text-zinc-950 hover:opacity-75"
              }`}
              aria-label={live.isMuted ? "Включить микрофон" : "Выключить микрофон"}
              title={live.isMuted ? "Включить микрофон" : "Выключить микрофон"}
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
            onClick={() =>
              updateSettings({
                facingMode:
                  settings.facingMode === "environment" ? "user" : "environment",
              })
            }
            className="min-w-[40px] min-h-[40px] flex items-center justify-center text-zinc-950 hover:opacity-75 transition-opacity hud-icon-ink cursor-pointer"
            aria-label="Переключить камеру"
            title="Переключить камеру"
          >
            <SwitchCamera className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() =>
              updateSettings({ showSpatialLabels: !settings.showSpatialLabels })
            }
            className={`min-w-[40px] min-h-[40px] flex items-center justify-center transition-opacity hud-icon-ink cursor-pointer ${
              settings.showSpatialLabels
                ? "text-zinc-950"
                : "text-zinc-900/50 hover:opacity-80"
            }`}
            aria-label="Метки объектов"
            title="Метки объектов и описание кадра"
          >
            <ScanEye className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => void handleTogglePinRecord()}
            className={`min-w-[40px] min-h-[40px] flex items-center justify-center transition-opacity hud-icon-ink cursor-pointer ${
              isRecordingPin
                ? "text-emerald-950 hud-live-pulse"
                : "text-zinc-950 hover:opacity-75"
            }`}
            aria-label={isRecordingPin ? "Остановить запись точки" : "Голосовая заметка к точке"}
            title={isRecordingPin ? "Остановить запись точки" : "Голосовая заметка к точке"}
          >
            <MapPin className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() =>
              updateSettings({ cardboardMode: !settings.cardboardMode })
            }
            className={`min-w-[40px] min-h-[40px] flex items-center justify-center transition-opacity hud-icon-ink cursor-pointer ${
              settings.cardboardMode
                ? "text-zinc-950"
                : "text-zinc-900/65 hover:opacity-90"
            }`}
            aria-label="Режим Cardboard"
            title="Режим Cardboard"
          >
            <Glasses className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            className="min-w-[40px] min-h-[40px] flex items-center justify-center text-zinc-950 hover:opacity-75 transition-opacity hud-icon-ink cursor-pointer"
            aria-label="Полный экран"
            title="Полный экран"
          >
            {isFullscreen ? (
              <Minimize className="w-4 h-4" />
            ) : (
              <Maximize className="w-4 h-4" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setOpticsOpen(true)}
            className="min-w-[40px] min-h-[40px] flex items-center justify-center text-zinc-950 hover:opacity-75 transition-opacity hud-icon-ink cursor-pointer"
            aria-label="Оптика и голос"
            title="Оптика и голос"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setMemoryOpen(true)}
            className="min-w-[40px] min-h-[40px] flex items-center justify-center text-zinc-950 hover:opacity-75 transition-opacity hud-icon-ink cursor-pointer"
            aria-label="Память людей и фактов"
            title="Память"
          >
            <Users className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Subtle bare start trigger on idle — zero background box, crisp black ink */}
      {live.state === "idle" && !settings.cardboardMode && !memoryOpen && !opticsOpen && (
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

      {live.state === "idle" && settings.cardboardMode && !memoryOpen && !opticsOpen && (
        <div className="pointer-events-none fixed inset-x-0 bottom-10 z-20 flex justify-center">
          <span className="font-mono text-[9px] font-semibold tracking-wider text-zinc-950 hud-label-ink">
            двойной тап — эфир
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
        onChange={updateSettings}
        onClose={() => setOpticsOpen(false)}
      />
    </div>
  );
}
