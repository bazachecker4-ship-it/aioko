import { useState } from "react";
import {
  Activity,
  BatteryCharging,
  BookmarkPlus,
  Camera,
  Check,
  ClipboardCopy,
  Compass,
  Copy,
  Cpu,
  Crown,
  Eye,
  EyeOff,
  Flashlight,
  Image as ImageIcon,
  LayoutGrid,
  Link2,
  List,
  Maximize2,
  Minimize2,
  QrCode,
  Radio,
  RefreshCw,
  Send,
  Share2,
  Sparkles,
  Wifi,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import {
  describeRelativeDirection,
  type DiscoveredMeshRoom,
} from "../hooks/useMultiDeviceMesh";
import type { EnvironmentSnapshot } from "../hooks/useEnvironmentDiscovery";
import type {
  AssistantSettings,
  CameraDeviceOption,
  DeviceCapabilityProfile,
  MeshNodeRole,
  MeshNodeTelemetry,
  PeerAcceptanceState,
  PendingDevicePrompt,
  RemoteOpticsPatch,
  SwarmActivityEntry,
  SwarmDrop,
  SwarmDropKind,
  SwarmTask,
  SwarmTaskKind,
} from "../types";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { QrCodeSvg } from "./QrCodeSvg";
import { RemoteStreamLabelsOverlay } from "./RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./RemoteVideoView";

interface MeshHubDrawerProps {
  isOpen: boolean;
  settings: AssistantSettings;
  connected: boolean;
  meshPingMs: number | null;
  meshError: string | null;
  localNodeId?: string;
  leaderNodeId?: string | null;
  isLocalLeader?: boolean;
  outboxCount?: number;
  externalNodes: MeshNodeTelemetry[];
  allRoomPeers?: MeshNodeTelemetry[];
  peerAcceptance?: Record<string, PeerAcceptanceState>;
  pendingPrompts?: PendingDevicePrompt[];
  deviceProfile?: DeviceCapabilityProfile;
  bestComputePeer?: MeshNodeTelemetry | null;
  remoteStreams: Map<string, MediaStream>;
  secondaryStream: MediaStream | null;
  availableCameras: CameraDeviceOption[];
  secondaryError: string | null;
  effectiveViewerBearingDeg: number;
  fusedContextSummary: string;
  pipNodeId: string | null;
  drops?: SwarmDrop[];
  tasks?: SwarmTask[];
  activityLog?: SwarmActivityEntry[];
  sceneDescription?: string;
  capturePrimaryFrame?: () => string | null;
  discoveredRooms?: DiscoveredMeshRoom[];
  lanAddresses?: string[];
  isDiscoveringStreams?: boolean;
  environmentSnapshot?: EnvironmentSnapshot;
  onDiscoverStreams?: () => void;
  onRequestGeolocation?: () => void;
  onSelectPipNode: (nodeId: string | null) => void;
  onChange: (patch: Partial<AssistantSettings>) => void;
  onSendRemoteOptics: (targetNodeId: string | "all", patch: RemoteOpticsPatch) => void;
  onSendMessage: (
    targetNodeId: string | "all",
    message: string,
    speakAloud?: boolean
  ) => boolean;
  onSendSpatialPing?: (
    targetNodeId: string | "all",
    x: number,
    y: number,
    label?: string
  ) => boolean;
  onSendSwarmDrop?: (opts: {
    kind: SwarmDropKind;
    targetNodeId?: string | "all";
    text?: string;
    url?: string;
    imageJpg?: string;
  }) => SwarmDrop | null;
  onDispatchSwarmTask?: (opts: {
    kind: SwarmTaskKind;
    targetNodeId?: string | "all";
    query?: string;
    imageJpg?: string;
  }) => SwarmTask;
  onLocateNode?: (targetNodeId: string | "all") => void;
  onSaveDropToMemory?: (text: string) => void;
  onSyncMemoryNow?: () => void;
  onRequestStream: (targetNodeId: string) => void;
  onAcceptPrompt?: (promptId: string) => void;
  onDismissPrompt?: (promptId: string) => void;
  onRemovePeer?: (nodeId: string) => void;
  onRefreshCameras: () => void;
  onRecenterCompass: () => void;
  onOpenLobby?: () => void;
  onClose: () => void;
}

const DIRECTION_PRESETS = [
  { label: "Спереди 0°", deg: 0 },
  { label: "Справа +90°", deg: 90 },
  { label: "Сзади 180°", deg: 180 },
  { label: "Слева −90°", deg: -90 },
];

const ROLE_LABELS: Record<MeshNodeRole, string> = {
  viewer: "Зритель AR/VR",
  sensor: "Внешняя камера",
  compute: "Вычислитель ИИ",
  beacon: "Маяк / Датчик",
};

const TASK_LABELS: Record<SwarmTaskKind, string> = {
  "ai-detect": "ИИ-анализ кадра",
  "hd-snap": "HD-снимок",
  watch: "Наблюдение",
  locate: "Поиск (сигнал)",
  "cross-search": "Кросс-поиск",
};

export function MeshHubDrawer({
  isOpen,
  settings,
  connected,
  meshPingMs,
  meshError,
  localNodeId,
  leaderNodeId,
  isLocalLeader = false,
  outboxCount = 0,
  externalNodes,
  allRoomPeers = [],
  peerAcceptance = {},
  pendingPrompts = [],
  deviceProfile,
  bestComputePeer = null,
  remoteStreams,
  secondaryStream,
  availableCameras,
  secondaryError,
  effectiveViewerBearingDeg,
  fusedContextSummary,
  pipNodeId,
  drops = [],
  tasks = [],
  activityLog = [],
  sceneDescription = "",
  capturePrimaryFrame,
  discoveredRooms = [],
  lanAddresses = [],
  isDiscoveringStreams = false,
  environmentSnapshot,
  onDiscoverStreams,
  onRequestGeolocation,
  onSelectPipNode,
  onChange,
  onSendRemoteOptics,
  onSendMessage,
  onSendSpatialPing,
  onSendSwarmDrop,
  onDispatchSwarmTask,
  onLocateNode,
  onSaveDropToMemory,
  onSyncMemoryNow,
  onRequestStream,
  onAcceptPrompt,
  onDismissPrompt,
  onRemovePeer,
  onRefreshCameras,
  onRecenterCompass,
  onOpenLobby,
  onClose,
}: MeshHubDrawerProps) {
  const [activeTab, setActiveTab] = useState<"nodes" | "drops" | "tasks" | "invite">("nodes");
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedDropId, setCopiedDropId] = useState<string | null>(null);
  const [remoteTargetId, setRemoteTargetId] = useState<string>("all");
  const [remoteEyeGap, setRemoteEyeGap] = useState(36);
  const [remoteIpd, setRemoteIpd] = useState(0);
  const [remoteImmersion, setRemoteImmersion] = useState(65);
  const [msgTargetId, setMsgTargetId] = useState<string>("all");
  const [msgDraft, setMsgDraft] = useState("");
  const [msgSentFlash, setMsgSentFlash] = useState(false);
  const [dropDraft, setDropDraft] = useState("");
  const [dropTargetId, setDropTargetId] = useState<string>("all");
  const [taskTargetId, setTaskTargetId] = useState<string>("all");
  const [taskQueryDraft, setTaskQueryDraft] = useState("");
  const [streamViewMode, setStreamViewMode] = useState<"grid" | "list">("grid");
  const [spotlightNodeId, setSpotlightNodeId] = useState<string | null>(null);
  const [pingRipple, setPingRipple] = useState<{
    nodeId: string;
    x: number;
    y: number;
    ts: number;
  } | null>(null);

  const remotePeers = externalNodes.filter((n) => !n.nodeId.endsWith("_cam2"));
  const liveStreamCount = externalNodes.filter((n) =>
    n.nodeId.endsWith("_cam2") ? Boolean(secondaryStream) : remoteStreams.has(n.nodeId)
  ).length;
  const activeSpotlightNode = spotlightNodeId
    ? externalNodes.find((n) => n.nodeId === spotlightNodeId) ?? null
    : null;

  const handleTilePing = (nodeId: string, e: React.MouseEvent<HTMLDivElement>) => {
    if (!onSendSpatialPing || nodeId.endsWith("_cam2")) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    if (onSendSpatialPing(nodeId, x, y, "Метка")) {
      const ts = Date.now();
      setPingRipple({ nodeId, x, y, ts });
      window.setTimeout(() => {
        setPingRipple((prev) => (prev && prev.ts === ts ? null : prev));
      }, 900);
    }
  };
  const roomCode = settings.meshRoomCode || "OKO-1";

  const buildInviteUrl = () => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("room", roomCode);
      return url.toString();
    } catch {
      return `?room=${roomCode}`;
    }
  };
  const inviteUrl = isOpen ? buildInviteUrl() : "";

  const handleCopyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // clipboard blocked fallback ignored
    }
  };

  const handleShareInvite = async () => {
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: `Око · Комната ${roomCode}`,
          text: `Присоединяйся к пространственному рою Око (комната ${roomCode})`,
          url: inviteUrl,
        });
        return;
      } catch {
        // user canceled share; ignore
      }
    }
    void handleCopyInvite();
  };

  const handleNewRandomRoom = () => {
    const code = `OKO-${Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4)}`;
    onChange({ meshRoomCode: code, meshEnabled: true });
  };

  const handleSendTextOrLinkDrop = () => {
    const clean = dropDraft.trim();
    if (!clean || !onSendSwarmDrop) return;
    const isUrl = /^https?:\/\/\S+$/i.test(clean);
    onSendSwarmDrop({
      kind: isUrl ? "link" : "text",
      targetNodeId: dropTargetId,
      text: isUrl ? undefined : clean,
      url: isUrl ? clean : undefined,
    });
    setDropDraft("");
  };

  const handleSendFrameDrop = () => {
    if (!onSendSwarmDrop || !capturePrimaryFrame) return;
    const b64 = capturePrimaryFrame();
    if (!b64) return;
    onSendSwarmDrop({
      kind: "frame",
      targetNodeId: dropTargetId,
      text: sceneDescription ? sceneDescription.slice(0, 140) : "Снимок с камеры",
      imageJpg: `data:image/jpeg;base64,${b64}`,
    });
  };

  const handleCopyDrop = async (drop: SwarmDrop) => {
    const val = drop.text || drop.url || "";
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopiedDropId(drop.id);
      window.setTimeout(() => setCopiedDropId(null), 1600);
    } catch {
      // ignore
    }
  };

  const unacceptedPeers = allRoomPeers.filter(
    (p) => peerAcceptance[p.nodeId] !== "accepted"
  );
  const autoComputeNode =
    bestComputePeer ||
    (leaderNodeId && leaderNodeId !== localNodeId
      ? externalNodes.find((n) => n.nodeId === leaderNodeId) || null
      : null);
  const resolvedTaskTarget =
    taskTargetId === "all" && autoComputeNode
      ? autoComputeNode.nodeId
      : taskTargetId;

  return (
    <MobileBottomSheet
      open={isOpen}
      onClose={onClose}
      variant="modal"
      maxWidthClass="sm:max-w-lg"
      ariaLabel="Сеть устройств и рой"
    >
      <div className="flex flex-col max-h-[84dvh] overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-5 pb-2.5 pt-1 border-b border-white/10 shrink-0">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <h2 className="text-sm font-semibold tracking-tight">
              Рой устройств ({roomCode})
            </h2>
            {settings.meshEnabled && (
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-mono ${
                  connected ? "text-emerald-400" : "text-amber-300"
                }`}
              >
                {connected ? (
                  <Wifi className="w-3 h-3" />
                ) : (
                  <WifiOff className="w-3 h-3" />
                )}
                {connected
                  ? meshPingMs !== null
                    ? `${meshPingMs}мс`
                    : "онлайн"
                  : "поиск"}
              </span>
            )}
            {isLocalLeader && settings.meshEnabled && (
              <span className="inline-flex items-center gap-1 text-[9.5px] font-mono text-amber-300 bg-amber-500/15 border border-amber-400/35 px-1.5 py-0.5 rounded">
                <Crown className="w-2.5 h-2.5" /> Лидер
              </span>
            )}
            {outboxCount > 0 && (
              <span className="text-[9.5px] font-mono text-amber-200 bg-amber-500/15 border border-amber-400/30 px-1.5 py-0.5 rounded">
                Очередь {outboxCount}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] -mr-2 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
            aria-label="Закрыть сеть камер"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 4 Clean Sub-Tabs */}
        <div className="grid grid-cols-4 gap-1 px-4 py-2 border-b border-white/10 bg-white/[0.02] shrink-0 text-[11px] font-medium">
          <button
            type="button"
            onClick={() => setActiveTab("nodes")}
            className={`min-h-[38px] rounded-xl px-1.5 flex items-center justify-center gap-1 transition cursor-pointer ${
              activeTab === "nodes"
                ? "bg-white/15 text-white border border-white/25"
                : "text-white/60 hover:text-white border border-transparent"
            }`}
          >
            <Radio className="w-3.5 h-3.5 shrink-0" />
            <span>Узлы ({externalNodes.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("drops")}
            className={`min-h-[38px] rounded-xl px-1.5 flex items-center justify-center gap-1 transition cursor-pointer ${
              activeTab === "drops"
                ? "bg-white/15 text-white border border-white/25"
                : "text-white/60 hover:text-white border border-transparent"
            }`}
          >
            <ClipboardCopy className="w-3.5 h-3.5 shrink-0" />
            <span>Обмен ({drops.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("tasks")}
            className={`min-h-[38px] rounded-xl px-1.5 flex items-center justify-center gap-1 transition cursor-pointer ${
              activeTab === "tasks"
                ? "bg-white/15 text-white border border-white/25"
                : "text-white/60 hover:text-white border border-transparent"
            }`}
          >
            <Cpu className="w-3.5 h-3.5 shrink-0" />
            <span>Задачи ({tasks.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("invite")}
            className={`min-h-[38px] rounded-xl px-1.5 flex items-center justify-center gap-1 transition cursor-pointer ${
              activeTab === "invite"
                ? "bg-white/15 text-white border border-white/25"
                : "text-white/60 hover:text-white border border-transparent"
            }`}
          >
            <QrCode className="w-3.5 h-3.5 shrink-0" />
            <span>QR и вход</span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 flex flex-col gap-4 text-xs">
          {meshError && (
            <p className="text-[11px] text-rose-300 leading-snug">{meshError}</p>
          )}

          {/* TAB 1: NODES & STREAM CONTROL */}
          {activeTab === "nodes" && (
            <>
              <div className="flex flex-col gap-2.5">
                {onOpenLobby && (
                  <button
                    type="button"
                    onClick={onOpenLobby}
                    className="w-full min-h-[42px] mb-1 px-4 border border-cyan-400/60 bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 font-mono text-xs flex items-center justify-center gap-2 cursor-pointer shadow-lg transition-colors"
                  >
                    <Radio className="w-4 h-4 text-cyan-300 animate-pulse" />
                    <span>Открыть Лобби и Очередь (до 8 потоков)</span>
                  </button>
                )}

                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span className="text-white/85 font-medium">
                    Объединять данные в реальном времени
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.meshEnabled}
                    onChange={(e) => onChange({ meshEnabled: e.target.checked })}
                    className="accent-white w-4 h-4"
                  />
                </label>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-white/60">Имя этого девайса</span>
                    <input
                      type="text"
                      value={settings.meshDeviceName}
                      maxLength={32}
                      onChange={(e) =>
                        onChange({ meshDeviceName: e.target.value.slice(0, 32) })
                      }
                      placeholder="Телефон"
                      className="min-h-[38px] bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/50"
                    />
                  </label>

                  <label className="flex flex-col gap-1">
                    <span className="text-[11px] text-white/60">Роль в рое</span>
                    <select
                      value={settings.meshRole}
                      onChange={(e) => {
                        const v = e.target.value;
                        const role: MeshNodeRole =
                          v === "sensor" || v === "compute" || v === "beacon"
                            ? v
                            : "viewer";
                        onChange({ meshRole: role });
                      }}
                      className="min-h-[38px] bg-neutral-900 border border-white/15 px-2 py-1.5 text-xs text-white outline-none focus:border-white/50"
                    >
                      <option value="viewer">Зритель AR/VR</option>
                      <option value="sensor">Внешняя камера</option>
                      <option value="compute">Вычислитель ИИ</option>
                      <option value="beacon">Маяк / Датчик</option>
                    </select>
                  </label>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between text-[11px] text-white/70">
                    <span className="flex items-center gap-1">
                      <Compass className="w-3 h-3" />
                      Направление: {settings.meshBearingDeg > 0 ? "+" : ""}
                      {settings.meshBearingDeg}°
                    </span>
                    <button
                      type="button"
                      onClick={onRecenterCompass}
                      className="text-white/65 hover:text-white underline cursor-pointer"
                    >
                      Сбросить 0°
                    </button>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {DIRECTION_PRESETS.map((p) => (
                      <button
                        key={p.deg}
                        type="button"
                        onClick={() => onChange({ meshBearingDeg: p.deg })}
                        className={`min-h-[36px] py-1.5 text-[10px] font-mono border transition-colors cursor-pointer ${
                          settings.meshBearingDeg === p.deg
                            ? "border-white text-white bg-white/10"
                            : "border-white/15 text-white/60 hover:text-white"
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <input
                    type="range"
                    min={-180}
                    max={180}
                    step={5}
                    value={settings.meshBearingDeg}
                    onChange={(e) =>
                      onChange({ meshBearingDeg: Number(e.target.value) })
                    }
                    className="accent-white w-full"
                  />
                </div>

                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span className="text-white/75">
                    Видеопоток в рой (WebRTC + P2P кадры)
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.meshSharePreview}
                    onChange={(e) => onChange({ meshSharePreview: e.target.checked })}
                    className="accent-white w-4 h-4"
                  />
                </label>

                <label className="flex items-center justify-between py-1 cursor-pointer">
                  <span className="text-white/85 font-medium">
                    Передавать внешние камеры ИИ-ассистенту
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.meshShareToAi}
                    onChange={(e) => onChange({ meshShareToAi: e.target.checked })}
                    className="accent-white w-4 h-4"
                  />
                </label>
              </div>

              {/* Auxiliary local camera */}
              <div className="flex flex-col gap-2 pt-2.5 border-t border-white/10">
                <div className="flex items-center justify-between">
                  <span className="text-white/80 font-medium flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5" />
                    Доп. USB-камера устройства
                  </span>
                  <button
                    type="button"
                    onClick={onRefreshCameras}
                    className="text-white/60 hover:text-white p-1.5 cursor-pointer"
                    title="Обновить список камер"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>
                <select
                  value={settings.secondaryDeviceId}
                  onChange={(e) => onChange({ secondaryDeviceId: e.target.value })}
                  className="min-h-[38px] bg-neutral-900 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/50"
                >
                  <option value="">Выключена (только основная)</option>
                  {availableCameras.map((cam) => (
                    <option key={cam.deviceId} value={cam.deviceId}>
                      {cam.label}
                    </option>
                  ))}
                </select>
                {secondaryError && (
                  <p className="text-[11px] text-amber-300/90 leading-snug">
                    {secondaryError}
                  </p>
                )}
              </div>

              {/* Local device capability profile & network switch auto-discovery */}
              {deviceProfile && (
                <div className="border border-white/12 bg-white/[0.025] p-2.5 flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-white/85 flex items-center gap-1.5">
                      <Cpu className="w-3.5 h-3.5 text-cyan-300" />
                      <span>
                        Профиль:{" "}
                        {deviceProfile.tier === "high"
                          ? "Мощный"
                          : deviceProfile.tier === "low"
                            ? "Эконом"
                            : "Сбалансированный"}{" "}
                        ({deviceProfile.powerScore}pt)
                      </span>
                    </span>
                    {onDiscoverStreams && (
                      <button
                        type="button"
                        onClick={onDiscoverStreams}
                        disabled={isDiscoveringStreams}
                        className="min-h-[32px] px-2.5 border border-white/20 text-[10.5px] font-mono text-white/85 hover:border-white/50 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        <RefreshCw
                          className={`w-3 h-3 ${isDiscoveringStreams ? "animate-spin" : ""}`}
                        />
                        <span>Сканировать сеть</span>
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] font-mono text-white/60 tabular-nums">
                    <span>{deviceProfile.cpuCores} яд.</span>
                    {deviceProfile.memoryGb !== null && (
                      <span>{deviceProfile.memoryGb} ГБ ОЗУ</span>
                    )}
                    <span>
                      {deviceProfile.idealCameraWidth}×{deviceProfile.idealCameraHeight}@
                      {deviceProfile.idealCameraFps}
                    </span>
                    <span>
                      сеть: {deviceProfile.networkType || "online"}
                      {deviceProfile.rttMs !== null ? ` (${deviceProfile.rttMs}мс)` : ""}
                    </span>
                    <span>
                      вычислитель:{" "}
                      {bestComputePeer
                        ? `${bestComputePeer.name} (разгрузка)`
                        : "локально"}
                    </span>
                  </div>
                </div>
              )}

              {/* Pending opt-in device alerts */}
              {pendingPrompts.length > 0 && onAcceptPrompt && onDismissPrompt && (
                <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
                  <span className="text-[11px] font-medium text-emerald-300">
                    Новые найденные устройства ({pendingPrompts.length})
                  </span>
                  {pendingPrompts.map((pr) => (
                    <div
                      key={pr.id}
                      className="border border-emerald-400/35 bg-emerald-950/20 p-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-white truncate">
                          {pr.name}
                        </div>
                        <div className="text-[10px] font-mono text-white/60 truncate">
                          {pr.kind === "local-camera"
                            ? "Локальная / USB-камера"
                            : ROLE_LABELS[pr.role || "viewer"]}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => onAcceptPrompt(pr.id)}
                          className="min-h-[36px] px-3 bg-emerald-400 text-emerald-950 font-semibold text-[11px] cursor-pointer whitespace-nowrap"
                        >
                          Добавить
                        </button>
                        <button
                          type="button"
                          onClick={() => onDismissPrompt(pr.id)}
                          className="min-h-[36px] px-2.5 border border-white/20 text-white/75 hover:text-white text-[11px] cursor-pointer whitespace-nowrap"
                        >
                          Нет
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Active swarm peers */}
              <div className="flex flex-col gap-2 pt-2.5 border-t border-white/10">
                <div className="flex items-center justify-between text-[11px] text-white/70">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Radio className="w-3.5 h-3.5" />
                    Потоки ({externalNodes.length})
                    {externalNodes.length > 0 && (
                      <span className="text-[10px] font-mono text-emerald-300/90 tabular-nums">
                        · {liveStreamCount} live
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    {externalNodes.length > 0 && (
                      <div className="inline-flex border border-white/15 bg-black/40">
                        <button
                          type="button"
                          onClick={() => {
                            setStreamViewMode("grid");
                          }}
                          className={`p-1 cursor-pointer transition-colors ${
                            streamViewMode === "grid"
                              ? "bg-white/15 text-white"
                              : "text-white/50 hover:text-white/85"
                          }`}
                          title="Сетка потоков"
                          aria-label="Сетка потоков"
                        >
                          <LayoutGrid className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setStreamViewMode("list");
                            setSpotlightNodeId(null);
                          }}
                          className={`p-1 cursor-pointer transition-colors ${
                            streamViewMode === "list"
                              ? "bg-white/15 text-white"
                              : "text-white/50 hover:text-white/85"
                          }`}
                          title="Список потоков"
                          aria-label="Список потоков"
                        >
                          <List className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    )}
                    {onLocateNode && remotePeers.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onLocateNode("all")}
                        className="inline-flex items-center gap-1 text-[10.5px] font-mono text-amber-300 hover:text-amber-200 underline cursor-pointer"
                      >
                        <Flashlight className="w-3 h-3" />
                        <span>Найти всех</span>
                      </button>
                    )}
                  </div>
                </div>

                {externalNodes.length === 0 ? (
                  <p className="text-[11px] text-white/50 py-2">
                    Подключённых видеопотоков в комнате {roomCode} пока нет. Добавьте найденное устройство ниже или откройте «QR и вход» на втором устройстве.
                  </p>
                ) : streamViewMode === "grid" ? (
                  <div className="flex flex-col gap-2">
                    {/* Optional Spotlight Feed */}
                    {activeSpotlightNode && (() => {
                      const sNode = activeSpotlightNode;
                      const sStream = sNode.nodeId.endsWith("_cam2")
                        ? secondaryStream
                        : remoteStreams.get(sNode.nodeId) ?? null;
                      const sIsPip = pipNodeId === sNode.nodeId;
                      const sDir = describeRelativeDirection(
                        sNode.bearingDeg - effectiveViewerBearingDeg
                      );
                      return (
                        <div className="border border-emerald-400/40 bg-black overflow-hidden flex flex-col">
                          <div
                            className="relative aspect-video w-full bg-black overflow-hidden cursor-crosshair"
                            onClick={(e) => handleTilePing(sNode.nodeId, e)}
                            title={
                              onSendSpatialPing && !sNode.nodeId.endsWith("_cam2")
                                ? "Нажмите для лазерной метки соавтору"
                                : undefined
                            }
                          >
                            <RemoteVideoView
                              stream={sStream}
                              fallbackJpg={sNode.previewJpg}
                              alt={sNode.name}
                              className="w-full h-full object-cover block"
                            />
                            <RemoteStreamLabelsOverlay
                              entities={sNode.entities}
                              isLiveStream={Boolean(sStream)}
                              p2pActive={sNode.p2pStatus === "open"}
                              p2pLatencyMs={sNode.p2pLatencyMs}
                              showLabels={settings.showSpatialLabels}
                            />
                            {pingRipple && pingRipple.nodeId === sNode.nodeId && (
                              <span
                                className="pointer-events-none absolute w-7 h-7 -ml-3.5 -mt-3.5 rounded-full border-2 border-amber-300 bg-amber-300/25 animate-ping"
                                style={{
                                  left: `${pingRipple.x * 100}%`,
                                  top: `${pingRipple.y * 100}%`,
                                }}
                              />
                            )}
                            <div className="pointer-events-none absolute inset-x-0 top-0 px-2 py-1.5 bg-gradient-to-b from-black/80 to-transparent flex items-center justify-between gap-2 text-[10px] font-mono">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                    sStream ? "bg-emerald-400" : "bg-amber-300"
                                  }`}
                                />
                                <span className="text-white font-semibold truncate">
                                  {sNode.name}
                                </span>
                                <span className="text-white/60 shrink-0">{sDir}</span>
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSpotlightNodeId(null);
                                }}
                                className="pointer-events-auto p-1 text-white/75 hover:text-white cursor-pointer bg-black/50"
                                title="Свернуть фокус"
                                aria-label="Свернуть фокус"
                              >
                                <Minimize2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                          <div className="px-2.5 py-1.5 bg-zinc-950/90 border-t border-white/10 flex items-center justify-between gap-2 text-[10.5px] font-mono">
                            <span className="text-white/60 truncate">
                              {sNode.scene || ROLE_LABELS[sNode.role]}
                            </span>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={() => {
                                  if (
                                    !sIsPip &&
                                    !sStream &&
                                    !sNode.nodeId.endsWith("_cam2")
                                  ) {
                                    onRequestStream(sNode.nodeId);
                                  }
                                  onSelectPipNode(sIsPip ? null : sNode.nodeId);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 border border-white/15 text-white/85 hover:text-white cursor-pointer"
                              >
                                {sIsPip ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                                <span>{sIsPip ? "Скрыть" : "PiP"}</span>
                              </button>
                              {!sStream && !sNode.nodeId.endsWith("_cam2") && (
                                <button
                                  type="button"
                                  onClick={() => onRequestStream(sNode.nodeId)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 border border-emerald-400/45 bg-emerald-500/12 text-emerald-200 cursor-pointer"
                                >
                                  <RefreshCw className="w-3 h-3" />
                                  <span>Live</span>
                                </button>
                              )}
                              {onLocateNode && !sNode.nodeId.endsWith("_cam2") && (
                                <button
                                  type="button"
                                  onClick={() => onLocateNode(sNode.nodeId)}
                                  className="p-1 border border-amber-400/35 text-amber-300 hover:bg-amber-500/15 cursor-pointer"
                                  title="Найти устройство"
                                  aria-label="Найти устройство"
                                >
                                  <Flashlight className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })()}

                    {/* Responsive Multi-Feed Grid */}
                    <div
                      className={`grid gap-2 ${
                        externalNodes.length === 1 ? "grid-cols-1" : "grid-cols-2"
                      }`}
                    >
                      {externalNodes.map((node) => {
                        const rel = node.bearingDeg - effectiveViewerBearingDeg;
                        const dir = describeRelativeDirection(rel);
                        const isPip = pipNodeId === node.nodeId;
                        const isSpotlight = spotlightNodeId === node.nodeId;
                        const nodeStream = node.nodeId.endsWith("_cam2")
                          ? secondaryStream
                          : remoteStreams.get(node.nodeId) ?? null;
                        return (
                          <div
                            key={node.nodeId}
                            className={`border flex flex-col overflow-hidden transition-colors ${
                              isSpotlight
                                ? "border-emerald-400/65 bg-emerald-950/15"
                                : node.isLeader
                                  ? "border-amber-400/35 bg-amber-950/10"
                                  : "border-white/12 bg-white/[0.02]"
                            }`}
                          >
                            <div
                              className="relative aspect-video w-full bg-black overflow-hidden cursor-crosshair"
                              onClick={(e) => handleTilePing(node.nodeId, e)}
                              title={
                                onSendSpatialPing && !node.nodeId.endsWith("_cam2")
                                  ? "Нажмите на кадр для метки соавтору"
                                  : node.name
                              }
                            >
                              <RemoteVideoView
                                stream={nodeStream}
                                fallbackJpg={node.previewJpg}
                                alt={node.name}
                                className="w-full h-full object-cover block"
                              />
                              <RemoteStreamLabelsOverlay
                                entities={node.entities}
                                isLiveStream={Boolean(nodeStream)}
                                p2pActive={node.p2pStatus === "open"}
                                p2pLatencyMs={node.p2pLatencyMs}
                                compact
                                showLabels={settings.showSpatialLabels}
                              />
                              {pingRipple && pingRipple.nodeId === node.nodeId && (
                                <span
                                  className="pointer-events-none absolute w-6 h-6 -ml-3 -mt-3 rounded-full border-2 border-amber-300 bg-amber-300/25 animate-ping"
                                  style={{
                                    left: `${pingRipple.x * 100}%`,
                                    top: `${pingRipple.y * 100}%`,
                                  }}
                                />
                              )}
                              <div className="pointer-events-none absolute inset-x-0 top-0 px-1.5 py-1 bg-gradient-to-b from-black/80 to-transparent flex items-center justify-between gap-1 text-[9.5px] font-mono">
                                <span className="flex items-center gap-1 min-w-0">
                                  <span
                                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                      nodeStream ? "bg-emerald-400" : "bg-amber-300/80"
                                    }`}
                                  />
                                  {node.isLeader && (
                                    <Crown className="w-2.5 h-2.5 text-amber-300 shrink-0" />
                                  )}
                                  <span className="text-white font-semibold truncate">
                                    {node.name}
                                  </span>
                                </span>
                                <span className="text-white/65 shrink-0 tabular-nums">
                                  {node.batteryPct !== null ? `${node.batteryPct}%` : dir}
                                </span>
                              </div>
                            </div>
                            <div className="px-1.5 py-1 bg-zinc-950/85 border-t border-white/10 flex items-center justify-between gap-1">
                              <span className="text-[9px] font-mono text-white/50 truncate">
                                {node.p2pStatus === "open"
                                  ? `P2P${
                                      typeof node.p2pLatencyMs === "number"
                                        ? ` ${node.p2pLatencyMs}мс`
                                        : ""
                                    }`
                                  : dir}
                              </span>
                              <div className="flex items-center gap-0.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSpotlightNodeId(isSpotlight ? null : node.nodeId)
                                  }
                                  className={`p-1 cursor-pointer transition-colors ${
                                    isSpotlight
                                      ? "text-emerald-300"
                                      : "text-white/60 hover:text-white"
                                  }`}
                                  title={isSpotlight ? "Убрать фокус" : "Увеличить поток"}
                                  aria-label={isSpotlight ? "Убрать фокус" : "Увеличить поток"}
                                >
                                  {isSpotlight ? (
                                    <Minimize2 className="w-3 h-3" />
                                  ) : (
                                    <Maximize2 className="w-3 h-3" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (
                                      !isPip &&
                                      !nodeStream &&
                                      !node.nodeId.endsWith("_cam2")
                                    ) {
                                      onRequestStream(node.nodeId);
                                    }
                                    onSelectPipNode(isPip ? null : node.nodeId);
                                  }}
                                  className={`p-1 cursor-pointer transition-colors ${
                                    isPip
                                      ? "text-cyan-300"
                                      : "text-white/60 hover:text-white"
                                  }`}
                                  title={isPip ? "Скрыть окно PiP" : "Вынести в окно PiP"}
                                  aria-label={isPip ? "Скрыть окно PiP" : "Вынести в окно PiP"}
                                >
                                  {isPip ? (
                                    <EyeOff className="w-3 h-3" />
                                  ) : (
                                    <Eye className="w-3 h-3" />
                                  )}
                                </button>
                                {!nodeStream && !node.nodeId.endsWith("_cam2") && (
                                  <button
                                    type="button"
                                    onClick={() => onRequestStream(node.nodeId)}
                                    className="p-1 text-emerald-400 hover:text-emerald-300 cursor-pointer"
                                    title="Запросить живой WebRTC поток"
                                    aria-label="Запросить живой поток"
                                  >
                                    <RefreshCw className="w-3 h-3" />
                                  </button>
                                )}
                                {onLocateNode && !node.nodeId.endsWith("_cam2") && (
                                  <button
                                    type="button"
                                    onClick={() => onLocateNode(node.nodeId)}
                                    className="p-1 text-amber-300/85 hover:text-amber-200 cursor-pointer"
                                    title="Найти устройство"
                                    aria-label="Найти устройство"
                                  >
                                    <Flashlight className="w-3 h-3" />
                                  </button>
                                )}
                                {onRemovePeer && !node.nodeId.endsWith("_cam2") && (
                                  <button
                                    type="button"
                                    onClick={() => onRemovePeer(node.nodeId)}
                                    className="p-1 text-white/45 hover:text-rose-300 cursor-pointer"
                                    title="Отключить устройство"
                                    aria-label="Отключить устройство"
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {externalNodes.map((node) => {
                      const rel = node.bearingDeg - effectiveViewerBearingDeg;
                      const dir = describeRelativeDirection(rel);
                      const isPip = pipNodeId === node.nodeId;
                      const nodeStream = node.nodeId.endsWith("_cam2")
                        ? secondaryStream
                        : remoteStreams.get(node.nodeId) ?? null;
                      return (
                        <div
                          key={node.nodeId}
                          className={`border p-2.5 flex gap-2.5 items-start ${
                            node.isLeader
                              ? "border-amber-400/35 bg-amber-950/12"
                              : "border-white/12 bg-white/[0.03]"
                          }`}
                        >
                          <div className="relative w-24 h-16 bg-black border border-white/10 shrink-0 overflow-hidden">
                            <RemoteVideoView
                              stream={nodeStream}
                              fallbackJpg={node.previewJpg}
                              alt={node.name}
                              className="w-full h-full object-cover block"
                            />
                            <RemoteStreamLabelsOverlay
                              entities={node.entities}
                              isLiveStream={Boolean(nodeStream)}
                              p2pActive={node.p2pStatus === "open"}
                              p2pLatencyMs={node.p2pLatencyMs}
                              compact
                              showLabels={settings.showSpatialLabels}
                            />
                          </div>
                          <div className="flex-1 min-w-0 flex flex-col gap-1">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                {node.isLeader && (
                                  <Crown
                                    className="w-3.5 h-3.5 text-amber-300 shrink-0"
                                    aria-label="Лидер роя"
                                  />
                                )}
                                <span className="font-semibold text-white truncate">
                                  {node.name}
                                </span>
                                {node.p2pStatus === "open" && (
                                  <span className="inline-flex items-center gap-0.5 text-[8.5px] font-mono text-emerald-400 bg-emerald-950/80 border border-emerald-500/40 px-1 rounded shrink-0">
                                    <Zap className="w-2.5 h-2.5 fill-current" />
                                    P2P
                                    {typeof node.p2pLatencyMs === "number"
                                      ? ` ${node.p2pLatencyMs}мс`
                                      : ""}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0 text-[10px] font-mono text-white/65">
                                <span>{dir}</span>
                                {node.batteryPct !== null && (
                                  <span className="inline-flex items-center gap-0.5">
                                    {node.charging && (
                                      <BatteryCharging className="w-3 h-3 text-emerald-400" />
                                    )}
                                    {node.batteryPct}%
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-[9.5px] font-mono text-white/55">
                              <span>{ROLE_LABELS[node.role]}</span>
                              {typeof node.computeScore === "number" && (
                                <span>· {node.computeScore}pt</span>
                              )}
                              {node.thermalThrottled && (
                                <span className="text-amber-300">· Эко</span>
                              )}
                              {node.bleSummary && (
                                <span className="text-sky-300 truncate max-w-[140px]">
                                  · {node.bleSummary}
                                </span>
                              )}
                            </div>

                            {node.scene && (
                              <p className="text-[11px] text-white/75 line-clamp-2 leading-snug">
                                {node.scene}
                              </p>
                            )}

                            <div className="flex flex-wrap items-center gap-3 mt-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  if (
                                    !isPip &&
                                    !nodeStream &&
                                    !node.nodeId.endsWith("_cam2")
                                  ) {
                                    onRequestStream(node.nodeId);
                                  }
                                  onSelectPipNode(isPip ? null : node.nodeId);
                                }}
                                className="inline-flex items-center gap-1 text-[10.5px] font-mono text-white/85 hover:text-white underline cursor-pointer"
                              >
                                {isPip ? (
                                  <>
                                    <EyeOff className="w-3 h-3" />
                                    <span>Скрыть окно</span>
                                  </>
                                ) : (
                                  <>
                                    <Eye className="w-3 h-3" />
                                    <span>Окно потока</span>
                                  </>
                                )}
                              </button>

                              {!nodeStream && !node.nodeId.endsWith("_cam2") && (
                                <button
                                  type="button"
                                  onClick={() => onRequestStream(node.nodeId)}
                                  className="inline-flex items-center gap-1 text-[10.5px] font-mono text-emerald-400 hover:text-emerald-300 underline cursor-pointer"
                                >
                                  <RefreshCw className="w-3 h-3" />
                                  <span>WebRTC</span>
                                </button>
                              )}

                              {onLocateNode && !node.nodeId.endsWith("_cam2") && (
                                <button
                                  type="button"
                                  onClick={() => onLocateNode(node.nodeId)}
                                  className="inline-flex items-center gap-1 text-[10.5px] font-mono text-amber-300 hover:text-amber-200 underline cursor-pointer"
                                >
                                  <Flashlight className="w-3 h-3" />
                                  <span>Найти</span>
                                </button>
                              )}

                              {onRemovePeer && !node.nodeId.endsWith("_cam2") && (
                                <button
                                  type="button"
                                  onClick={() => onRemovePeer(node.nodeId)}
                                  className="inline-flex items-center gap-1 text-[10.5px] font-mono text-white/55 hover:text-rose-300 underline cursor-pointer"
                                >
                                  <span>Откл.</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Other room peers available for opt-in connection */}
                {unacceptedPeers.length > 0 && onAcceptPrompt && (
                  <div className="flex flex-col gap-1.5 pt-2.5 border-t border-white/10">
                    <span className="text-[11px] text-white/65 font-medium">
                      Найденные устройства в сети (без потока · {unacceptedPeers.length})
                    </span>
                    <div className="flex flex-col gap-1.5">
                      {unacceptedPeers.map((peer) => (
                        <div
                          key={peer.nodeId}
                          className="border border-white/10 bg-white/[0.02] px-2.5 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-[11.5px] font-medium text-white truncate">
                              {peer.name}
                            </div>
                            <div className="text-[10px] font-mono text-white/50 truncate">
                              {ROLE_LABELS[peer.role]}
                              {typeof peer.computeScore === "number"
                                ? ` · ${peer.computeScore}pt`
                                : ""}
                              {peer.capabilities?.tier ? ` · ${peer.capabilities.tier}` : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => onAcceptPrompt(`peer_${peer.nodeId}`)}
                            className="min-h-[34px] px-3 border border-emerald-400/45 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 text-[10.5px] font-mono cursor-pointer whitespace-nowrap shrink-0"
                          >
                            Добавить
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Send spoken message */}
                {remotePeers.length > 0 && (
                  <div className="mt-2 pt-3 border-t border-white/10 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white/85 font-medium">
                        Сказать на другом устройстве
                      </span>
                      <select
                        value={msgTargetId}
                        onChange={(e) => setMsgTargetId(e.target.value)}
                        className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none max-w-[155px]"
                      >
                        <option value="all">Все ({remotePeers.length})</option>
                        {remotePeers.map((p) => (
                          <option key={p.nodeId} value={p.nodeId}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={msgDraft}
                        maxLength={240}
                        onChange={(e) => setMsgDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && msgDraft.trim()) {
                            e.preventDefault();
                            if (onSendMessage(msgTargetId, msgDraft.trim(), true)) {
                              setMsgDraft("");
                              setMsgSentFlash(true);
                              window.setTimeout(() => setMsgSentFlash(false), 1800);
                            }
                          }
                        }}
                        placeholder="Текст или команда..."
                        className="flex-1 min-h-[40px] bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/50"
                      />
                      <button
                        type="button"
                        disabled={!msgDraft.trim()}
                        onClick={() => {
                          if (
                            msgDraft.trim() &&
                            onSendMessage(msgTargetId, msgDraft.trim(), true)
                          ) {
                            setMsgDraft("");
                            setMsgSentFlash(true);
                            window.setTimeout(() => setMsgSentFlash(false), 1800);
                          }
                        }}
                        className="min-h-[40px] px-3 border border-white/20 text-white/90 hover:border-white/50 disabled:opacity-40 flex items-center gap-1 text-[11px] font-mono cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>{msgSentFlash ? "Ок" : "Сказать"}</span>
                      </button>
                    </div>
                  </div>
                )}

                {/* Remote Cardboard controls */}
                {remotePeers.length > 0 && (
                  <div className="mt-2 pt-3 border-t border-white/10 flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-white/85 font-medium">
                        Удалённая настройка Cardboard
                      </span>
                      <select
                        value={remoteTargetId}
                        onChange={(e) => setRemoteTargetId(e.target.value)}
                        className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none max-w-[155px]"
                      >
                        <option value="all">Все ({remotePeers.length})</option>
                        {remotePeers.map((p) => (
                          <option key={p.nodeId} value={p.nodeId}>
                            {p.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          onSendRemoteOptics(remoteTargetId, { cardboardMode: true })
                        }
                        className="min-h-[38px] text-[11px] font-mono border border-white/20 text-white/85 hover:border-white/50 cursor-pointer"
                      >
                        Cardboard ВКЛ
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onSendRemoteOptics(remoteTargetId, { cardboardMode: false })
                        }
                        className="min-h-[38px] text-[11px] font-mono border border-white/15 text-white/65 hover:text-white cursor-pointer"
                      >
                        Cardboard ВЫКЛ
                      </button>
                    </div>

                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-[11px] text-white/70">
                        <span>Расстояние между глаз</span>
                        <span className="font-mono tabular-nums">{remoteEyeGap}px</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={140}
                        step={2}
                        value={remoteEyeGap}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setRemoteEyeGap(v);
                          onSendRemoteOptics(remoteTargetId, { cardboardEyeGapPx: v });
                        }}
                        className="accent-white w-full"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-[11px] text-white/70">
                        <span>Смещение центров (IPD)</span>
                        <span className="font-mono tabular-nums">
                          {remoteIpd > 0 ? "+" : ""}
                          {remoteIpd}px
                        </span>
                      </span>
                      <input
                        type="range"
                        min={-48}
                        max={48}
                        step={1}
                        value={remoteIpd}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setRemoteIpd(v);
                          onSendRemoteOptics(remoteTargetId, { eyeSeparationPx: v });
                        }}
                        className="accent-white w-full"
                      />
                    </label>

                    <label className="flex flex-col gap-1">
                      <span className="flex justify-between text-[11px] text-white/70">
                        <span>Эффект погружения</span>
                        <span className="font-mono tabular-nums">{remoteImmersion}%</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={remoteImmersion}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setRemoteImmersion(v);
                          onSendRemoteOptics(remoteTargetId, { cardboardImmersion: v });
                        }}
                        className="accent-white w-full"
                      />
                    </label>
                  </div>
                )}

                {fusedContextSummary && (
                  <div className="mt-1 border border-white/10 bg-black/50 p-2 text-[10px] font-mono text-white/60 whitespace-pre-wrap leading-relaxed">
                    {fusedContextSummary}
                  </div>
                )}
              </div>
            </>
          )}

          {/* TAB 2: SWARM CLIPBOARD & DROPS */}
          {activeTab === "drops" && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-white/85 font-medium">
                  Буфер и быстрый обмен (P2P + офлайн-очередь)
                </span>
                <select
                  value={dropTargetId}
                  onChange={(e) => setDropTargetId(e.target.value)}
                  className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none max-w-[140px]"
                >
                  <option value="all">Все в рое</option>
                  {remotePeers.map((p) => (
                    <option key={p.nodeId} value={p.nodeId}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={dropDraft}
                  maxLength={500}
                  onChange={(e) => setDropDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && dropDraft.trim()) {
                      e.preventDefault();
                      handleSendTextOrLinkDrop();
                    }
                  }}
                  placeholder="Текст, заметка или https:// ссылка..."
                  className="flex-1 min-h-[42px] bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/60"
                />
                <button
                  type="button"
                  disabled={!dropDraft.trim() || !onSendSwarmDrop}
                  onClick={handleSendTextOrLinkDrop}
                  className="min-h-[42px] px-3 border border-cyan-400/50 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-500/25 disabled:opacity-40 flex items-center gap-1 text-[11px] font-mono cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Дроп</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={!capturePrimaryFrame || !onSendSwarmDrop}
                  onClick={handleSendFrameDrop}
                  className="min-h-[42px] border border-white/15 bg-white/[0.04] hover:bg-white/10 disabled:opacity-40 px-2.5 flex items-center justify-center gap-1.5 text-[11px] cursor-pointer"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-emerald-300" />
                  <span>Отправить кадр</span>
                </button>
                <button
                  type="button"
                  disabled={!sceneDescription || !onSendSwarmDrop}
                  onClick={() =>
                    onSendSwarmDrop?.({
                      kind: "ocr",
                      targetNodeId: dropTargetId,
                      text: sceneDescription,
                    })
                  }
                  className="min-h-[42px] border border-white/15 bg-white/[0.04] hover:bg-white/10 disabled:opacity-40 px-2.5 flex items-center justify-center gap-1.5 text-[11px] cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-amber-300" />
                  <span>Сцену с камеры</span>
                </button>
              </div>

              <div className="flex flex-col gap-2 pt-2 border-t border-white/10">
                {drops.length === 0 ? (
                  <p className="text-[11px] text-white/50 py-6 text-center">
                    Дропов пока нет. Отправьте текст, ссылку или кадр на другие устройства роя.
                  </p>
                ) : (
                  drops.map((d) => (
                    <div
                      key={d.id}
                      className="border border-white/12 bg-white/[0.03] p-2.5 flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-white/60">
                        <span>
                          {d.fromName} · {d.kind.toUpperCase()}
                        </span>
                        <span>
                          {new Date(d.ts).toLocaleTimeString("ru-RU", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </div>
                      {d.imageJpg && (
                        <img
                          src={d.imageJpg}
                          alt="Кадр из роя"
                          className="w-full max-h-40 object-cover border border-white/10"
                        />
                      )}
                      {d.text && (
                        <p className="text-xs text-white/90 break-words leading-snug">
                          {d.text}
                        </p>
                      )}
                      {d.url && (
                        <a
                          href={d.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-xs text-sky-300 hover:underline break-all"
                        >
                          <Link2 className="w-3.5 h-3.5 shrink-0" />
                          <span>{d.url}</span>
                        </a>
                      )}
                      {(d.text || d.url) && (
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => void handleCopyDrop(d)}
                            className="min-h-[34px] px-2.5 border border-white/15 text-[10.5px] font-mono text-white/85 hover:text-white flex items-center gap-1 cursor-pointer"
                          >
                            {copiedDropId === d.id ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span>Скопировано</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Копировать</span>
                              </>
                            )}
                          </button>
                          {onSaveDropToMemory && (d.text || d.url) && (
                            <button
                              type="button"
                              onClick={() => onSaveDropToMemory(d.text || d.url || "")}
                              className="min-h-[34px] px-2.5 border border-emerald-400/35 bg-emerald-500/10 text-[10.5px] font-mono text-emerald-200 hover:bg-emerald-500/20 flex items-center gap-1 cursor-pointer"
                            >
                              <BookmarkPlus className="w-3 h-3" />
                              <span>В память</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* TAB 3: DISTRIBUTED SWARM TASKS, MEMORY SYNC & LIVE LOG */}
          {activeTab === "tasks" && (
            <div className="flex flex-col gap-3">
              <div className="border border-white/12 bg-white/[0.02] p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-white/90">
                    Синхронизация и разгрузка в рое
                  </span>
                  {onSyncMemoryNow && (
                    <button
                      type="button"
                      onClick={onSyncMemoryNow}
                      className="min-h-[34px] px-2.5 border border-emerald-400/40 bg-emerald-500/12 text-[10.5px] font-mono text-emerald-200 hover:bg-emerald-500/25 cursor-pointer"
                    >
                      Синхр. память
                    </button>
                  )}
                </div>
                <label className="flex items-center justify-between py-0.5 cursor-pointer text-[11.5px]">
                  <span className="text-white/75">
                    Двусторонняя LWW-синхронизация людей и заметок
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.swarmSyncMemory}
                    onChange={(e) => onChange({ swarmSyncMemory: e.target.checked })}
                    className="accent-white w-4 h-4"
                  />
                </label>
                <label className="flex items-center justify-between py-0.5 cursor-pointer text-[11.5px]">
                  <span className="text-white/75">
                    Принимать ИИ-разгрузку от других узлов
                  </span>
                  <input
                    type="checkbox"
                    checked={settings.swarmAutoOffload}
                    onChange={(e) => onChange({ swarmAutoOffload: e.target.checked })}
                    className="accent-white w-4 h-4"
                  />
                </label>
              </div>

              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-white/85">Запуск задачи на узле</span>
                  <select
                    value={taskTargetId}
                    onChange={(e) => setTaskTargetId(e.target.value)}
                    className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none max-w-[155px]"
                  >
                    <option value="all">
                      {autoComputeNode
                        ? `Авто (${autoComputeNode.name})`
                        : `Всем (${remotePeers.length})`}
                    </option>
                    {remotePeers.map((p) => (
                      <option key={p.nodeId} value={p.nodeId}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>

                <input
                  type="text"
                  value={taskQueryDraft}
                  maxLength={120}
                  onChange={(e) => setTaskQueryDraft(e.target.value)}
                  placeholder="Комментарий или что искать (опц.)"
                  className="min-h-[38px] bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-cyan-400/60"
                />

                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    disabled={!onDispatchSwarmTask || remotePeers.length === 0}
                    onClick={() => {
                      const frame = capturePrimaryFrame?.();
                      onDispatchSwarmTask?.({
                        kind: "ai-detect",
                        targetNodeId: resolvedTaskTarget,
                        query: taskQueryDraft.trim() || "ИИ-анализ кадра",
                        imageJpg: frame ? `data:image/jpeg;base64,${frame}` : undefined,
                      });
                      setTaskQueryDraft("");
                    }}
                    className="min-h-[42px] border border-cyan-400/45 bg-cyan-500/12 hover:bg-cyan-500/22 disabled:opacity-40 px-2 text-[10.5px] font-mono text-cyan-100 cursor-pointer"
                  >
                    ИИ-разбор
                  </button>
                  <button
                    type="button"
                    disabled={!onDispatchSwarmTask || remotePeers.length === 0}
                    onClick={() => {
                      onDispatchSwarmTask?.({
                        kind: "hd-snap",
                        targetNodeId: resolvedTaskTarget,
                        query: taskQueryDraft.trim() || "Снимок камеры",
                      });
                      setTaskQueryDraft("");
                    }}
                    className="min-h-[42px] border border-white/20 bg-white/[0.04] hover:bg-white/10 disabled:opacity-40 px-2 text-[10.5px] font-mono text-white/90 cursor-pointer"
                  >
                    HD-снимок
                  </button>
                  <button
                    type="button"
                    disabled={!onLocateNode || remotePeers.length === 0}
                    onClick={() => onLocateNode?.(taskTargetId)}
                    className="min-h-[42px] border border-amber-400/40 bg-amber-500/12 hover:bg-amber-500/22 disabled:opacity-40 px-2 text-[10.5px] font-mono text-amber-100 cursor-pointer"
                  >
                    Сигнал-маяк
                  </button>
                </div>
              </div>

              {tasks.length > 0 && (
                <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
                  <span className="text-[10.5px] font-mono uppercase tracking-wider text-white/55">
                    Результаты задач
                  </span>
                  {tasks.slice(0, 10).map((t) => (
                    <div
                      key={t.id}
                      className="border border-white/12 bg-white/[0.03] p-2.5 flex flex-col gap-1.5"
                    >
                      <div className="flex items-center justify-between text-[10.5px] font-mono">
                        <span className="text-white font-semibold">
                          {TASK_LABELS[t.kind]} · {t.fromName}
                        </span>
                        <span
                          className={
                            t.status === "done"
                              ? "text-emerald-300"
                              : t.status === "error"
                                ? "text-rose-300"
                                : "text-amber-300"
                          }
                        >
                          {t.status}
                        </span>
                      </div>
                      {t.resultText && (
                        <p className="text-[11px] text-white/85 leading-snug">
                          {t.resultText}
                        </p>
                      )}
                      {t.resultImageJpg && (
                        <img
                          src={t.resultImageJpg}
                          alt="Результат задачи роя"
                          className="w-full max-h-36 object-cover border border-white/10"
                        />
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* Live real activity log */}
              <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
                <span className="text-[10.5px] font-mono uppercase tracking-wider text-white/55 flex items-center gap-1.5">
                  <Activity className="w-3 h-3 text-cyan-300" />
                  Лента событий роя ({activityLog.length})
                </span>
                {activityLog.length === 0 ? (
                  <p className="text-[11px] text-white/45 py-2">
                    Событий роя в текущей сессии пока нет.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1 max-h-40 overflow-y-auto">
                    {activityLog.slice(0, 15).map((item) => (
                      <div
                        key={item.id}
                        className="flex items-start justify-between gap-2 text-[10.5px] font-mono border border-white/8 bg-black/40 px-2 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="text-white/85 truncate">{item.title}</div>
                          {item.detail && (
                            <div className="text-white/50 truncate text-[10px]">
                              {item.detail}
                            </div>
                          )}
                        </div>
                        <span className="text-white/40 shrink-0">
                          {new Date(item.ts).toLocaleTimeString("ru-RU", {
                            hour: "2-digit",
                            minute: "2-digit",
                            second: "2-digit",
                          })}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: QR INVITE, ROOM SWITCHER & TELEMETRY */}
          {activeTab === "invite" && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <div className="flex-1 flex flex-col gap-1">
                  <span className="text-[11px] text-white/60">Код комнаты</span>
                  <input
                    type="text"
                    value={roomCode}
                    maxLength={20}
                    onChange={(e) =>
                      onChange({
                        meshRoomCode: e.target.value
                          .toUpperCase()
                          .replace(/[^A-Z0-9_-]/g, "")
                          .slice(0, 20),
                      })
                    }
                    placeholder="OKO-1"
                    className="w-full min-h-[40px] bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs font-mono tracking-wider text-white outline-none focus:border-white/50"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleNewRandomRoom}
                  className="mt-5 min-h-[40px] px-3 text-[11px] font-mono border border-white/15 text-white/75 hover:text-white hover:border-white/40 cursor-pointer"
                >
                  Новый
                </button>
              </div>

              <div className="flex flex-col items-center gap-3 rounded-2xl border border-white/12 bg-white/[0.03] p-4">
                <QrCodeSvg value={inviteUrl} sizePx={156} />
                <p className="text-[11px] text-white/65 text-center leading-snug">
                  Наведите камеру второго телефона на QR-код, чтобы мгновенно войти в комнату{" "}
                  <span className="font-mono text-white">{roomCode}</span>.
                </p>
                <div className="flex w-full gap-2">
                  <button
                    type="button"
                    onClick={() => void handleShareInvite()}
                    className="flex-1 min-h-[42px] border border-emerald-400/45 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-100 flex items-center justify-center gap-1.5 text-xs font-medium cursor-pointer"
                  >
                    <Share2 className="w-3.5 h-3.5" />
                    <span>Поделиться</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyInvite()}
                    className="flex-1 min-h-[42px] border border-white/20 bg-white/[0.05] hover:bg-white/10 text-white flex items-center justify-center gap-1.5 text-xs font-mono cursor-pointer"
                  >
                    {copiedLink ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Скопировано</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Ссылка</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Discovered LAN rooms */}
              <div className="flex flex-col gap-2 pt-2 border-t border-white/10">
                <div className="flex items-center justify-between text-[11px] text-white/75">
                  <span className="font-medium">Комнаты в локальной сети</span>
                  {onDiscoverStreams && (
                    <button
                      type="button"
                      onClick={onDiscoverStreams}
                      disabled={isDiscoveringStreams}
                      className="inline-flex items-center gap-1 text-[10.5px] font-mono text-white/75 hover:text-white border border-white/15 px-2 py-1 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${isDiscoveringStreams ? "animate-spin" : ""}`}
                      />
                      <span>Обновить</span>
                    </button>
                  )}
                </div>

                {discoveredRooms.length === 0 ? (
                  <p className="text-[11px] text-white/50">
                    Других активных комнат в сети пока не обнаружено.
                  </p>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {discoveredRooms.map((room) => {
                      const isCurrent =
                        settings.meshEnabled && room.roomId === roomCode;
                      return (
                        <div
                          key={room.roomId}
                          className="border border-white/12 bg-white/[0.03] px-2.5 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0 flex flex-col gap-0.5">
                            <div className="flex items-center gap-1.5 text-[11px] font-mono">
                              <span className="text-white font-semibold">
                                {room.roomId}
                              </span>
                              <span className="text-white/55">
                                · камер: {room.cameraCount}/{room.peerCount}
                              </span>
                              {room.leaderName && (
                                <span className="text-amber-300/90 truncate">
                                  · {room.leaderName}
                                </span>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={isCurrent}
                            onClick={() =>
                              onChange({ meshRoomCode: room.roomId, meshEnabled: true })
                            }
                            className={`min-h-[34px] px-2.5 text-[10.5px] font-mono border shrink-0 cursor-pointer ${
                              isCurrent
                                ? "border-emerald-400/50 text-emerald-300 bg-emerald-950/40"
                                : "border-white/20 text-white/85 hover:border-white/50"
                            }`}
                          >
                            {isCurrent ? "Активна" : "Войти"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {lanAddresses.length > 0 && (
                  <p className="text-[10px] font-mono text-white/50 truncate">
                    LAN IP: {lanAddresses.join(" · ")}
                  </p>
                )}

                {environmentSnapshot && (
                  <div className="border border-white/10 bg-white/[0.02] p-2.5 flex flex-col gap-1 text-[10.5px] font-mono text-white/75">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        Сеть:{" "}
                        {environmentSnapshot.online
                          ? environmentSnapshot.networkType
                          : "офлайн"}
                        {environmentSnapshot.rttMs !== null
                          ? ` · ${environmentSnapshot.rttMs}мс`
                          : ""}
                      </span>
                      <span>
                        Свет: {environmentSnapshot.lightingLevel}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-white/65">
                      <span>
                        Движение: {environmentSnapshot.motionState}
                        {environmentSnapshot.batteryPct !== null
                          ? ` · Заряд ${environmentSnapshot.batteryPct}%`
                          : ""}
                      </span>
                      {environmentSnapshot.coords ? (
                        <span className="text-emerald-300/90 tabular-nums">
                          {environmentSnapshot.coords.lat}, {environmentSnapshot.coords.lon}
                        </span>
                      ) : environmentSnapshot.geoStatus === "prompt" &&
                        onRequestGeolocation ? (
                        <button
                          type="button"
                          onClick={onRequestGeolocation}
                          className="text-white/85 hover:text-white underline cursor-pointer"
                        >
                          Вкл. гео
                        </button>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </MobileBottomSheet>
  );
}
