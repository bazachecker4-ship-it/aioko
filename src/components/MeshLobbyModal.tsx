import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Camera,
  Clock,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Send,
  Sparkles,
  Users,
  Video,
  X,
} from "lucide-react";
import { getTabSessionId } from "../lib/sessionIdentity";
import type { MeshNodeTelemetry } from "../types";
import { RemoteStreamLabelsOverlay } from "./RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./RemoteVideoView";

export interface LobbyChatMessage {
  id: string;
  sender: "observer" | "agent";
  text: string;
  ts: number;
  attachedCameraName?: string;
}

interface LobbySlotEntry {
  nodeId: string;
  name: string;
  isLocal: boolean;
  stream: MediaStream | null;
  fallbackJpg?: string;
  scene: string;
  entities: MeshNodeTelemetry["entities"];
  streamSlot: number | null;
  joinedAtMs: number;
  p2pActive: boolean;
  p2pLatencyMs: number | null;
  facesCount: number;
}

interface LobbyQueueEntry {
  nodeId: string;
  name: string;
  isLocal: boolean;
  queuePosition: number;
  joinedAtMs: number;
}

interface MeshLobbyModalProps {
  isOpen: boolean;
  onClose: () => void;
  remoteStreams: Map<string, MediaStream>;
  localStream: MediaStream | null;
  localNodeId: string;
  localDeviceName: string;
  localScene?: string;
  localStreamStatus: "active" | "queued";
  localStreamSlot: number | null;
  localQueuePosition: number | null;
  localJoinedAtMs?: number;
  allRoomPeers: MeshNodeTelemetry[];
  maxActiveSlots?: number;
  showSpatialLabels?: boolean;
  onCaptureNodeFrame?: (nodeId: string) => string | null;
  onSendAgentPrompt?: (payload: {
    prompt: string;
    roomContext: string;
    history: Array<{ sender: "observer" | "agent"; text: string }>;
    frameBase64?: string;
  }) => Promise<string>;
}

function formatWaitDuration(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function stripDataUrlPrefix(raw?: string | null): string {
  if (!raw) return "";
  return raw.replace(/^data:image\/[a-zA-Z]+;base64,/, "").trim();
}

export function MeshLobbyModal({
  isOpen,
  onClose,
  remoteStreams,
  localStream,
  localNodeId,
  localDeviceName,
  localScene = "",
  localStreamStatus,
  localStreamSlot,
  localQueuePosition,
  localJoinedAtMs,
  allRoomPeers,
  maxActiveSlots = 8,
  showSpatialLabels = true,
  onCaptureNodeFrame,
  onSendAgentPrompt,
}: MeshLobbyModalProps) {
  const [fullscreenNodeId, setFullscreenNodeId] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<"grid" | "chat">("grid");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const localJoinFallbackRef = useRef<number>(Date.now());

  const [messages, setMessages] = useState<LobbyChatMessage[]>([
    {
      id: "welcome",
      sender: "agent",
      text: "Я наблюдатель ИИ в лобби «Око». Вижу активные видеопотоки и очередь. Нажмите на любую камеру, чтобы открыть её на весь экран, или задайте вопрос.",
      ts: Date.now(),
    },
  ]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [attachedNodeId, setAttachedNodeId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Tick elapsed wait clock only while lobby is open
  useEffect(() => {
    if (!isOpen) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isOpen]);

  // Reset fullscreen selection when modal closes
  useEffect(() => {
    if (!isOpen) {
      setFullscreenNodeId(null);
      setChatError(null);
    }
  }, [isOpen]);

  // Close fullscreen first, then modal on Escape
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (fullscreenNodeId) {
        setFullscreenNodeId(null);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, fullscreenNodeId, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isOpen]);

  const { activeSlots, queuedVisitors } = useMemo(() => {
    const active: LobbySlotEntry[] = [];
    const queued: LobbyQueueEntry[] = [];
    const effectiveLocalJoinedAt = localJoinedAtMs ?? localJoinFallbackRef.current;

    // Include local device in active slots or queue based on server status
    if (localStreamStatus === "queued") {
      queued.push({
        nodeId: localNodeId,
        name: localDeviceName || "Это устройство",
        isLocal: true,
        queuePosition: localQueuePosition ?? 1,
        joinedAtMs: effectiveLocalJoinedAt,
      });
    } else if (localStream || localStreamSlot !== null || allRoomPeers.length > 0) {
      active.push({
        nodeId: localNodeId,
        name: localDeviceName || "Это устройство",
        isLocal: true,
        stream: localStream,
        scene: localScene,
        entities: [],
        streamSlot: localStreamSlot,
        joinedAtMs: effectiveLocalJoinedAt,
        p2pActive: false,
        p2pLatencyMs: null,
        facesCount: 0,
      });
    }

    for (const peer of allRoomPeers) {
      if (peer.nodeId === localNodeId) continue;
      if (peer.streamStatus === "queued") {
        queued.push({
          nodeId: peer.nodeId,
          name: peer.name,
          isLocal: false,
          queuePosition: peer.queuePosition ?? queued.length + 1,
          joinedAtMs: peer.joinedAtMs ?? peer.updatedAtMs,
        });
      } else {
        active.push({
          nodeId: peer.nodeId,
          name: peer.name,
          isLocal: false,
          stream: remoteStreams.get(peer.nodeId) ?? null,
          fallbackJpg: peer.previewJpg,
          scene: peer.scene || "",
          entities: peer.entities || [],
          streamSlot: peer.streamSlot ?? null,
          joinedAtMs: peer.joinedAtMs ?? peer.updatedAtMs,
          p2pActive: peer.p2pStatus === "open",
          p2pLatencyMs: peer.p2pLatencyMs ?? null,
          facesCount: peer.facesCount || 0,
        });
      }
    }

    active.sort((a, b) => {
      if (a.streamSlot !== null && b.streamSlot !== null) return a.streamSlot - b.streamSlot;
      if (a.streamSlot !== null) return -1;
      if (b.streamSlot !== null) return 1;
      return a.joinedAtMs - b.joinedAtMs;
    });

    queued.sort((a, b) => a.queuePosition - b.queuePosition || a.joinedAtMs - b.joinedAtMs);

    return {
      activeSlots: active.slice(0, maxActiveSlots),
      queuedVisitors: queued,
    };
  }, [
    allRoomPeers,
    localDeviceName,
    localJoinedAtMs,
    localNodeId,
    localQueuePosition,
    localScene,
    localStream,
    localStreamSlot,
    localStreamStatus,
    maxActiveSlots,
    remoteStreams,
  ]);

  const fullscreenSlot = useMemo(
    () =>
      fullscreenNodeId
        ? activeSlots.find((s) => s.nodeId === fullscreenNodeId) ?? null
        : null,
    [activeSlots, fullscreenNodeId]
  );

  const attachedSlot = useMemo(
    () =>
      attachedNodeId
        ? activeSlots.find((s) => s.nodeId === attachedNodeId) ?? null
        : null,
    [activeSlots, attachedNodeId]
  );

  const buildRoomContext = (): string => {
    const lines: string[] = [
      `Активных видеопотоков: ${activeSlots.length}/${maxActiveSlots}.`,
      `В очереди ожидания: ${queuedVisitors.length}.`,
      localStreamStatus === "queued"
        ? `Текущий наблюдатель стоит в очереди на позиции #${localQueuePosition ?? "?"}.`
        : `Текущий наблюдатель подключён в эфир${localStreamSlot ? ` (слот #${localStreamSlot})` : ""}.`,
    ];

    if (activeSlots.length > 0) {
      lines.push("Камеры в эфире:");
      activeSlots.forEach((slot, idx) => {
        const slotNum = slot.streamSlot ?? idx + 1;
        const ents = slot.entities
          .slice(0, 6)
          .map((e) => e.matchedName || e.label)
          .filter(Boolean)
          .join(", ");
        const parts = [`Слот #${slotNum}: ${slot.name}${slot.isLocal ? " (вы)" : ""}`];
        if (slot.scene) parts.push(`сцена: ${slot.scene}`);
        if (ents) parts.push(`объекты: ${ents}`);
        if (slot.facesCount > 0) parts.push(`лиц: ${slot.facesCount}`);
        lines.push(`- ${parts.join(" | ")}`);
      });
    }

    if (queuedVisitors.length > 0) {
      lines.push(
        `Очередь FIFO: ${queuedVisitors
          .map((q) => `#${q.queuePosition} ${q.name}${q.isLocal ? " (вы)" : ""}`)
          .join(", ")}.`
      );
    }

    return lines.join("\n");
  };

  const askAboutCamera = (nodeId: string) => {
    setAttachedNodeId(nodeId);
    setFullscreenNodeId(null);
    setMobileTab("chat");
    window.setTimeout(() => inputRef.current?.focus(), 60);
  };

  const submitPrompt = async (rawText: string) => {
    const prompt = rawText.trim();
    if (!prompt || sending) return;

    const targetSlot = attachedSlot;
    let frameBase64 = "";
    if (targetSlot) {
      const captured = onCaptureNodeFrame?.(targetSlot.nodeId);
      frameBase64 = stripDataUrlPrefix(captured || targetSlot.fallbackJpg || "");
    }

    const userMsg: LobbyChatMessage = {
      id: `obs_${Date.now()}`,
      sender: "observer",
      text: prompt,
      ts: Date.now(),
      attachedCameraName: targetSlot?.name,
    };

    const historySnapshot = messages.slice(-6).map((m) => ({
      sender: m.sender,
      text: m.text,
    }));

    setMessages((prev) => [...prev, userMsg]);
    setDraft("");
    setChatError(null);
    setSending(true);

    try {
      const roomContext = buildRoomContext();
      let reply = "";
      if (onSendAgentPrompt) {
        reply = await onSendAgentPrompt({
          prompt,
          roomContext,
          history: historySnapshot,
          frameBase64: frameBase64 || undefined,
        });
      } else {
        const res = await fetch("/api/lobby/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-oko-session": getTabSessionId(),
          },
          body: JSON.stringify({
            prompt,
            roomContext,
            history: historySnapshot,
            frameBase64: frameBase64 || undefined,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          reply?: string;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || `Ошибка сервера (${res.status})`);
        }
        reply = data.reply?.trim() || "Не удалось получить ответ от ИИ-агента.";
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `ag_${Date.now()}`,
          sender: "agent",
          text: reply,
          ts: Date.now(),
        },
      ]);
      if (attachedNodeId) setAttachedNodeId(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ошибка связи с ИИ-агентом.";
      setChatError(msg);
    } finally {
      setSending(false);
    }
  };

  const handleFormSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    void submitPrompt(draft);
  };

  if (!isOpen) return null;

  const localIsFirstInQueue =
    localStreamStatus === "queued" && (localQueuePosition === 1 || queuedVisitors[0]?.isLocal);

  return (
    <div
      className="fixed inset-0 z-[70] bg-zinc-950/92 backdrop-blur-md flex flex-col text-white"
      role="dialog"
      aria-modal="true"
      aria-label="Лобби видеопотоков и очередь"
    >
      {/* Top Header */}
      <header className="shrink-0 flex items-center justify-between gap-3 px-4 py-3 border-b border-white/10">
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2">
            <Video className="w-4 h-4 text-emerald-400 shrink-0" />
            <h2 className="text-sm font-semibold tracking-tight truncate">
              Лобби потоков
            </h2>
          </div>
          <span className="font-mono text-[11px] text-emerald-300 tabular-nums shrink-0">
            {activeSlots.length}/{maxActiveSlots} в эфире
          </span>
          {queuedVisitors.length > 0 && (
            <span className="font-mono text-[11px] text-amber-300 tabular-nums shrink-0 hud-spatial-chip-pulse">
              очередь {queuedVisitors.length}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="inline-flex items-center justify-center w-9 h-9 border border-white/15 text-white/80 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
          aria-label="Закрыть лобби"
        >
          <X className="w-4 h-4" />
        </button>
      </header>

      {/* Queue Status Banner when local user is waiting */}
      {localStreamStatus === "queued" && (
        <div
          className={`shrink-0 px-4 py-2.5 border-b flex items-center justify-between gap-3 text-xs ${
            localIsFirstInQueue
              ? "bg-amber-500/15 border-amber-400/35 text-amber-100"
              : "bg-white/5 border-white/10 text-slate-200"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Clock className="w-4 h-4 text-amber-300 shrink-0 hud-spatial-chip-pulse" />
            <span className="truncate">
              Вы в очереди на позиции{" "}
              <strong className="font-mono text-amber-300">
                #{localQueuePosition ?? 1}
              </strong>
              {localIsFirstInQueue
                ? " — вы первый: при освобождении слота подключитесь автоматически."
                : " — пока можно смотреть все активные камеры и общаться с ИИ."}
            </span>
          </div>
          <span className="font-mono text-[11px] text-amber-200/90 tabular-nums shrink-0">
            {formatWaitDuration(nowMs - (localJoinedAtMs ?? localJoinFallbackRef.current))}
          </span>
        </div>
      )}

      {/* Mobile Tab Switcher */}
      <div className="lg:hidden shrink-0 grid grid-cols-2 border-b border-white/10 text-xs font-mono">
        <button
          type="button"
          onClick={() => setMobileTab("grid")}
          className={`py-2.5 flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
            mobileTab === "grid"
              ? "text-emerald-300 border-b-2 border-emerald-400 bg-white/5"
              : "text-white/60"
          }`}
        >
          <Video className="w-3.5 h-3.5" />
          <span>
            Эфир ({activeSlots.length}/{maxActiveSlots})
          </span>
        </button>
        <button
          type="button"
          onClick={() => setMobileTab("chat")}
          className={`py-2.5 flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
            mobileTab === "chat"
              ? "text-sky-300 border-b-2 border-sky-400 bg-white/5"
              : "text-white/60"
          }`}
        >
          <MessageSquare className="w-3.5 h-3.5" />
          <span>ИИ-агент</span>
        </button>
      </div>

      {/* Main Content Split */}
      <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden">
        {/* Left: Live 8-Stream Grid + Real FIFO Queue */}
        <section
          className={`flex-1 min-w-0 min-h-0 overflow-y-auto p-3 sm:p-4 flex flex-col gap-4 ${
            mobileTab === "chat" ? "hidden lg:flex" : "flex"
          }`}
        >
          {activeSlots.length === 0 ? (
            <div className="flex-1 min-h-[240px] border border-dashed border-white/15 flex flex-col items-center justify-center text-center p-6 gap-2">
              <Video className="w-7 h-7 text-white/30" />
              <p className="text-sm font-medium text-white/80">
                Нет активных видеопотоков
              </p>
              <p className="text-xs text-white/50 max-w-sm">
                Подключите камеру или дождитесь участников комнаты — здесь одновременно
                отображаются до {maxActiveSlots} потоков в реальном времени.
              </p>
            </div>
          ) : (
            <div
              className={`grid gap-2.5 sm:gap-3 ${
                activeSlots.length <= 1
                  ? "grid-cols-1"
                  : activeSlots.length <= 4
                    ? "grid-cols-1 sm:grid-cols-2"
                    : "grid-cols-1 sm:grid-cols-2 xl:grid-cols-4"
              }`}
            >
              {activeSlots.map((slot, idx) => {
                const slotNum = slot.streamSlot ?? idx + 1;
                return (
                  <div
                    key={slot.nodeId}
                    onClick={() => setFullscreenNodeId(slot.nodeId)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        setFullscreenNodeId(slot.nodeId);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    className="group relative aspect-video bg-black border border-white/15 hover:border-emerald-400/60 overflow-hidden text-left cursor-pointer transition-colors"
                    aria-label={`Открыть поток ${slot.name} на весь экран`}
                  >
                    <RemoteVideoView
                      stream={slot.stream}
                      fallbackJpg={slot.fallbackJpg}
                      alt={slot.name}
                    />
                    <RemoteStreamLabelsOverlay
                      entities={slot.entities}
                      isLiveStream={Boolean(slot.stream)}
                      p2pActive={slot.p2pActive}
                      p2pLatencyMs={slot.p2pLatencyMs}
                      compact={activeSlots.length > 4}
                      showLabels={showSpatialLabels}
                    />

                    {/* Top-right slot number & fullscreen affordance */}
                    <div className="absolute top-1.5 right-1.5 z-10 flex items-center gap-1">
                      <span className="px-1.5 py-0.5 bg-black/75 border border-white/15 font-mono text-[9px] text-white/90 tabular-nums">
                        #{slotNum}
                      </span>
                      <span className="p-1 bg-black/75 border border-white/15 text-white/75 group-hover:text-emerald-300 transition-colors">
                        <Maximize2 className="w-3 h-3" />
                      </span>
                    </div>

                    {/* Bottom overlay info */}
                    <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-2.5 pt-6 pb-2 flex items-end justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">
                          {slot.name}
                          {slot.isLocal && (
                            <span className="ml-1.5 font-mono text-[9.5px] text-emerald-300 font-normal">
                              (вы)
                            </span>
                          )}
                        </div>
                        {slot.scene && (
                          <div className="text-[10px] font-mono text-white/70 truncate">
                            {slot.scene}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          askAboutCamera(slot.nodeId);
                        }}
                        className="shrink-0 p-1.5 bg-black/70 border border-white/15 text-sky-300 hover:bg-sky-500/20 cursor-pointer"
                        title="Спросить ИИ об этой камере"
                        aria-label={`Спросить ИИ о камере ${slot.name}`}
                      >
                        <Sparkles className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Real FIFO Waiting Queue */}
          <div className="border-t border-white/10 pt-3">
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-wider text-white/70">
                <Users className="w-3.5 h-3.5 text-amber-300" />
                <span>Очередь ожидания (автоподключение по FIFO)</span>
              </div>
              <span className="font-mono text-[11px] text-white/50 tabular-nums">
                {queuedVisitors.length}
              </span>
            </div>

            {queuedVisitors.length === 0 ? (
              <p className="text-xs text-white/45 font-mono">
                Очередь пуста — свободных слотов: {Math.max(0, maxActiveSlots - activeSlots.length)}.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">
                {queuedVisitors.map((item) => (
                  <div
                    key={item.nodeId}
                    className={`px-3 py-2 border flex items-center justify-between gap-2 text-xs ${
                      item.isLocal
                        ? "border-amber-400/50 bg-amber-500/10"
                        : "border-white/10 bg-white/[0.03]"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`font-mono text-[11px] font-bold tabular-nums shrink-0 ${
                          item.queuePosition === 1 ? "text-amber-300" : "text-white/60"
                        }`}
                      >
                        #{item.queuePosition}
                      </span>
                      <span className="truncate font-medium">
                        {item.name}
                        {item.isLocal && (
                          <span className="ml-1 text-[10px] font-mono text-amber-300">
                            (вы)
                          </span>
                        )}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] text-white/55 tabular-nums shrink-0">
                      {formatWaitDuration(nowMs - item.joinedAtMs)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Right: Real Gemini Observer AI Chat */}
        <aside
          className={`w-full lg:w-[360px] xl:w-[400px] shrink-0 min-h-0 flex flex-col border-t lg:border-t-0 lg:border-l border-white/10 bg-zinc-950/80 ${
            mobileTab === "grid" ? "hidden lg:flex" : "flex flex-1"
          }`}
        >
          <div className="shrink-0 px-3.5 py-2.5 border-b border-white/10 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Sparkles className="w-3.5 h-3.5 text-sky-300" />
              <span>ИИ-агент наблюдателя</span>
            </div>
            <span className="font-mono text-[10px] text-white/45">
              live анализ
            </span>
          </div>

          {/* Quick analysis suggestions */}
          <div className="shrink-0 px-3 pt-2.5 pb-1.5 flex flex-wrap gap-1.5">
            {[
              "Опиши обстановку по всем камерам",
              "Кто сейчас виден в эфире?",
              "Какой статус очереди?",
            ].map((quickPrompt) => (
              <button
                key={quickPrompt}
                type="button"
                disabled={sending}
                onClick={() => void submitPrompt(quickPrompt)}
                className="px-2 py-1 border border-white/12 bg-white/[0.04] hover:bg-white/10 text-[10.5px] font-mono text-white/80 cursor-pointer disabled:opacity-50"
              >
                {quickPrompt}
              </button>
            ))}
          </div>

          {/* Messages */}
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2 flex flex-col gap-2.5">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col gap-1 max-w-[92%] ${
                  msg.sender === "observer" ? "self-end items-end" : "self-start items-start"
                }`}
              >
                {msg.attachedCameraName && (
                  <span className="inline-flex items-center gap-1 font-mono text-[9.5px] text-sky-300">
                    <Camera className="w-3 h-3" />
                    <span>Кадр: {msg.attachedCameraName}</span>
                  </span>
                )}
                <div
                  className={`px-3 py-2 text-xs leading-relaxed border whitespace-pre-wrap ${
                    msg.sender === "observer"
                      ? "bg-emerald-500/15 border-emerald-400/30 text-emerald-50"
                      : "bg-white/[0.05] border-white/12 text-slate-100"
                  }`}
                >
                  {msg.text}
                </div>
              </div>
            ))}
            {sending && (
              <div className="self-start flex items-center gap-2 px-3 py-2 border border-white/12 bg-white/[0.04] text-xs font-mono text-sky-300">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Анализирую потоки...</span>
              </div>
            )}
            {chatError && (
              <div className="px-3 py-2 border border-rose-400/40 bg-rose-500/15 text-[11px] font-mono text-rose-200">
                {chatError}
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* Attached camera chip */}
          {attachedSlot && (
            <div className="shrink-0 mx-3 mb-1.5 px-2.5 py-1.5 border border-sky-400/35 bg-sky-500/10 flex items-center justify-between gap-2 text-[11px] font-mono text-sky-200">
              <span className="truncate flex items-center gap-1.5">
                <Camera className="w-3.5 h-3.5 shrink-0" />
                <span>К вопросу прикреплён кадр: {attachedSlot.name}</span>
              </span>
              <button
                type="button"
                onClick={() => setAttachedNodeId(null)}
                className="text-sky-200 hover:text-white cursor-pointer"
                aria-label="Убрать прикреплённый кадр"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Input */}
          <form
            onSubmit={handleFormSubmit}
            className="shrink-0 p-3 border-t border-white/10 flex items-center gap-2"
          >
            <input
              ref={inputRef}
              type="text"
              value={draft}
              onChange={(ev) => setDraft(ev.target.value)}
              placeholder="Спросите о камерах или сцене..."
              className="flex-1 min-w-0 bg-white/[0.05] border border-white/15 focus:border-sky-400/60 px-3 py-2 text-xs text-white placeholder:text-white/40 outline-none"
            />
            <button
              type="submit"
              disabled={sending || !draft.trim()}
              className="inline-flex items-center justify-center w-9 h-9 bg-emerald-400 hover:bg-emerald-300 text-emerald-950 disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
              aria-label="Отправить сообщение ИИ-агенту"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </aside>
      </div>

      {/* Fullscreen View for Clicked Stream */}
      {fullscreenSlot && (
        <div
          className="fixed inset-0 z-[80] bg-black flex flex-col"
          role="dialog"
          aria-modal="true"
          aria-label={`Полноэкранный просмотр: ${fullscreenSlot.name}`}
        >
          <div className="shrink-0 flex items-center justify-between gap-3 px-4 py-2.5 bg-zinc-950/90 border-b border-white/10">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white truncate">
                {fullscreenSlot.name}
                {fullscreenSlot.streamSlot !== null && (
                  <span className="ml-2 font-mono text-[11px] text-emerald-300">
                    слот #{fullscreenSlot.streamSlot}
                  </span>
                )}
              </div>
              {fullscreenSlot.scene && (
                <div className="text-[11px] font-mono text-white/65 truncate">
                  {fullscreenSlot.scene}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => askAboutCamera(fullscreenSlot.nodeId)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-sky-400/40 bg-sky-500/15 hover:bg-sky-500/25 text-xs font-mono text-sky-200 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>Анализ ИИ</span>
              </button>
              <button
                type="button"
                onClick={() => setFullscreenNodeId(null)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-white/20 bg-white/10 hover:bg-white/15 text-xs font-mono text-white cursor-pointer"
                aria-label="Выйти из полноэкранного режима"
              >
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Свернуть</span>
              </button>
            </div>
          </div>
          <div className="relative flex-1 min-h-0 bg-black">
            <RemoteVideoView
              stream={fullscreenSlot.stream}
              fallbackJpg={fullscreenSlot.fallbackJpg}
              alt={fullscreenSlot.name}
              className="w-full h-full object-contain block"
            />
            <RemoteStreamLabelsOverlay
              entities={fullscreenSlot.entities}
              isLiveStream={Boolean(fullscreenSlot.stream)}
              p2pActive={fullscreenSlot.p2pActive}
              p2pLatencyMs={fullscreenSlot.p2pLatencyMs}
              showLabels={showSpatialLabels}
            />
          </div>
        </div>
      )}
    </div>
  );
}
