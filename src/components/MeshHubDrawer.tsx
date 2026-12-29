import { useState } from "react";
import {
  BatteryCharging,
  Camera,
  Check,
  Compass,
  Copy,
  Eye,
  EyeOff,
  Radio,
  RefreshCw,
  Send,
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
  MeshNodeTelemetry,
  RemoteOpticsPatch,
} from "../types";
import { RemoteStreamLabelsOverlay } from "./RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./RemoteVideoView";

interface MeshHubDrawerProps {
  isOpen: boolean;
  settings: AssistantSettings;
  connected: boolean;
  meshPingMs: number | null;
  meshError: string | null;
  externalNodes: MeshNodeTelemetry[];
  remoteStreams: Map<string, MediaStream>;
  secondaryStream: MediaStream | null;
  availableCameras: CameraDeviceOption[];
  secondaryError: string | null;
  effectiveViewerBearingDeg: number;
  fusedContextSummary: string;
  pipNodeId: string | null;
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
  onRequestStream: (targetNodeId: string) => void;
  onRefreshCameras: () => void;
  onRecenterCompass: () => void;
  onClose: () => void;
}

const DIRECTION_PRESETS = [
  { label: "Спереди 0°", deg: 0 },
  { label: "Справа +90°", deg: 90 },
  { label: "Сзади 180°", deg: 180 },
  { label: "Слева −90°", deg: -90 },
];

export function MeshHubDrawer({
  isOpen,
  settings,
  connected,
  meshPingMs,
  meshError,
  externalNodes,
  remoteStreams,
  secondaryStream,
  availableCameras,
  secondaryError,
  effectiveViewerBearingDeg,
  fusedContextSummary,
  pipNodeId,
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
  onRequestStream,
  onRefreshCameras,
  onRecenterCompass,
  onClose,
}: MeshHubDrawerProps) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [remoteTargetId, setRemoteTargetId] = useState<string>("all");
  const [remoteEyeGap, setRemoteEyeGap] = useState(36);
  const [remoteIpd, setRemoteIpd] = useState(0);
  const [remoteImmersion, setRemoteImmersion] = useState(65);
  const [msgTargetId, setMsgTargetId] = useState<string>("all");
  const [msgDraft, setMsgDraft] = useState("");
  const [msgSentFlash, setMsgSentFlash] = useState(false);

  if (!isOpen) return null;

  const remotePeers = externalNodes.filter((n) => !n.nodeId.endsWith("_cam2"));

  const roomCode = settings.meshRoomCode || "OKO-1";

  const handleCopyInvite = async () => {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("room", roomCode);
      await navigator.clipboard.writeText(url.toString());
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // clipboard blocked fallback ignored
    }
  };

  const handleNewRandomRoom = () => {
    const code = `OKO-${Math.random().toString(36).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4)}`;
    onChange({ meshRoomCode: code, meshEnabled: true });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-neutral-950/94 text-white border border-white/12 p-5 flex flex-col gap-4 hud-safe-bottom max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Сеть устройств и камер"
      >
        <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold tracking-tight">
              Сеть девайсов и камер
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
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[40px] min-h-[40px] -mr-2 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
            aria-label="Закрыть сеть камер"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Enable mesh & shared room link */}
        <div className="flex flex-col gap-2.5 text-xs">
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/85 font-medium">
              Объединять данные с других устройств
            </span>
            <input
              type="checkbox"
              checked={settings.meshEnabled}
              onChange={(e) => onChange({ meshEnabled: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>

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
                className="w-full bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs font-mono tracking-wider text-white outline-none focus:border-white/50"
              />
            </div>

            <button
              type="button"
              onClick={handleNewRandomRoom}
              className="mt-5 px-2.5 py-1.5 text-[11px] font-mono border border-white/15 text-white/75 hover:text-white hover:border-white/40 cursor-pointer"
              title="Создать новый код"
            >
              Новый
            </button>

            <button
              type="button"
              onClick={() => void handleCopyInvite()}
              className="mt-5 px-2.5 py-1.5 text-[11px] font-mono border border-white/15 text-white/85 hover:text-white hover:border-white/40 flex items-center gap-1 cursor-pointer"
              title="Скопировать ссылку для другого телефона/ПК"
            >
              {copiedLink ? (
                <>
                  <Check className="w-3 h-3 text-emerald-400" />
                  <span>Ок</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" />
                  <span>Ссылка</span>
                </>
              )}
            </button>
          </div>

          <p className="text-[11px] text-white/55 leading-snug">
            Все устройства, открывшие сервис, автоматически попадают в общую сеть ({roomCode}) и сразу видны друг другу. При желании измените код комнаты или скопируйте ссылку.
          </p>
        </div>

        {/* Local node identity & orientation */}
        <div className="flex flex-col gap-2.5 pt-2.5 border-t border-white/10 text-xs">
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
                className="bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/50"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-white/60">Роль в комнате</span>
              <select
                value={settings.meshRole}
                onChange={(e) =>
                  onChange({
                    meshRole: e.target.value === "sensor" ? "sensor" : "viewer",
                  })
                }
                className="bg-neutral-900 border border-white/15 px-2 py-1.5 text-xs text-white outline-none focus:border-white/50"
              >
                <option value="viewer">Зритель AR/VR</option>
                <option value="sensor">Внешняя камера</option>
              </select>
            </label>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between text-[11px] text-white/70">
              <span className="flex items-center gap-1">
                <Compass className="w-3 h-3" />
                Направление в комнате: {settings.meshBearingDeg > 0 ? "+" : ""}
                {settings.meshBearingDeg}°
              </span>
              <button
                type="button"
                onClick={onRecenterCompass}
                className="text-white/65 hover:text-white underline cursor-pointer"
              >
                Сбросить 0° взгляда
              </button>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {DIRECTION_PRESETS.map((p) => (
                <button
                  key={p.deg}
                  type="button"
                  onClick={() => onChange({ meshBearingDeg: p.deg })}
                  className={`py-1.5 text-[10px] font-mono border transition-colors cursor-pointer ${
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
              Передавать живой видеопоток в сеть (WebRTC + 5 fps)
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
              Показывать видео внешних камер ИИ-ассистенту
            </span>
            <input
              type="checkbox"
              checked={settings.meshShareToAi}
              onChange={(e) => onChange({ meshShareToAi: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
        </div>

        {/* Local auxiliary physical camera selector */}
        <div className="flex flex-col gap-2 pt-2.5 border-t border-white/10 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-white/80 font-medium flex items-center gap-1.5">
              <Camera className="w-3.5 h-3.5" />
              Доп. камера на этом устройстве
            </span>
            <button
              type="button"
              onClick={onRefreshCameras}
              className="text-white/60 hover:text-white p-1 cursor-pointer"
              title="Обновить список камер"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          <select
            value={settings.secondaryDeviceId}
            onChange={(e) => onChange({ secondaryDeviceId: e.target.value })}
            className="bg-neutral-900 border border-white/15 px-2.5 py-2 text-xs text-white outline-none focus:border-white/50"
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

        {meshError && (
          <p className="text-[11px] text-rose-300 leading-snug">{meshError}</p>
        )}

        {/* Automatic network stream & environment discovery */}
        <div className="flex flex-col gap-2.5 pt-2.5 border-t border-white/10 text-xs">
          <div className="flex items-center justify-between text-[11px] text-white/75">
            <span className="font-medium">Автопоиск потоков сети и окружения</span>
            {onDiscoverStreams && (
              <button
                type="button"
                onClick={onDiscoverStreams}
                disabled={isDiscoveringStreams}
                className="inline-flex items-center gap-1 text-[10px] font-mono text-white/75 hover:text-white border border-white/15 px-2 py-0.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3 h-3 ${isDiscoveringStreams ? "animate-spin" : ""}`}
                />
                <span>Автопоиск</span>
              </button>
            )}
          </div>

          {discoveredRooms.length === 0 ? (
            <p className="text-[11px] text-white/50">
              Активных комнат в локальной сети пока не найдено.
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
                        {room.hasVideo && (
                          <span className="text-emerald-400">· видео</span>
                        )}
                      </div>
                      {room.peersPreview.length > 0 && (
                        <p className="text-[10px] text-white/60 truncate">
                          {room.peersPreview.map((p) => p.name).join(", ")}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={isCurrent}
                      onClick={() =>
                        onChange({ meshRoomCode: room.roomId, meshEnabled: true })
                      }
                      className={`px-2 py-1 text-[10px] font-mono border shrink-0 cursor-pointer ${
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
                  {environmentSnapshot.downlinkMbps !== null
                    ? ` · ${environmentSnapshot.downlinkMbps}Мбит/с`
                    : ""}
                </span>
                <span>
                  Свет: {environmentSnapshot.lightingLevel}
                  {environmentSnapshot.lux !== null
                    ? ` (${environmentSnapshot.lux} лк)`
                    : environmentSnapshot.lumaPct !== null
                      ? ` (${environmentSnapshot.lumaPct}%)`
                      : ""}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-white/65">
                <span>
                  Движение: {environmentSnapshot.motionState}
                  {environmentSnapshot.batteryPct !== null
                    ? ` · Заряд ${environmentSnapshot.batteryPct}%${
                        environmentSnapshot.charging ? "⚡" : ""
                      }`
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
                ) : (
                  <span className="text-white/45">
                    гео:{" "}
                    {environmentSnapshot.geoStatus === "denied"
                      ? "запрещено"
                      : environmentSnapshot.geoStatus === "unsupported"
                        ? "нет"
                        : "поиск"}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Active external nodes / cameras list */}
        <div className="flex flex-col gap-2 pt-2.5 border-t border-white/10 text-xs">
          <div className="flex items-center justify-between text-[11px] text-white/70">
            <span className="flex items-center gap-1.5">
              <Radio className="w-3.5 h-3.5" />
              Активные внешние камеры ({externalNodes.length})
            </span>
          </div>

          {externalNodes.length === 0 ? (
            <p className="text-[11px] text-white/50 py-2">
              Пока нет подключённых внешних камер. Скопируйте ссылку комнаты на другой девайс или выберите доп. USB-камеру выше.
            </p>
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
                    className="border border-white/12 bg-white/[0.03] p-2.5 flex gap-2.5 items-start"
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
                          <span className="font-semibold text-white truncate">
                            {node.name}
                          </span>
                          {node.p2pStatus === "open" && (
                            <span
                              className="inline-flex items-center gap-0.5 text-[8.5px] font-mono text-emerald-400 bg-emerald-950/80 border border-emerald-500/40 px-1 py-0.2 rounded shrink-0"
                              title="Прямой WebRTC P2P DataChannel активен"
                            >
                              <Zap className="w-2.5 h-2.5 fill-current" />
                              P2P{typeof node.p2pLatencyMs === "number" ? ` ${node.p2pLatencyMs}мс` : ""}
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
                      {node.scene && (
                        <p className="text-[11px] text-white/75 line-clamp-2 leading-snug">
                          {node.scene}
                        </p>
                      )}
                      {node.entities.length > 0 && (
                        <p className="text-[10px] font-mono text-emerald-300/90 truncate">
                          {node.entities
                            .slice(0, 4)
                            .map((e) => e.matchedName || e.label)
                            .join(" · ")}
                        </p>
                      )}
                      <div className="flex items-center gap-3 mt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (!isPip && !nodeStream && !node.nodeId.endsWith("_cam2")) {
                              onRequestStream(node.nodeId);
                            }
                            onSelectPipNode(isPip ? null : node.nodeId);
                          }}
                          className="inline-flex items-center gap-1 text-[10px] font-mono text-white/80 hover:text-white underline cursor-pointer"
                        >
                          {isPip ? (
                            <>
                              <EyeOff className="w-3 h-3" />
                              <span>Скрыть окно</span>
                            </>
                          ) : (
                            <>
                              <Eye className="w-3 h-3" />
                              <span>Открыть окно потока</span>
                            </>
                          )}
                        </button>
                        {!nodeStream && !node.nodeId.endsWith("_cam2") && (
                          <button
                            type="button"
                            onClick={() => onRequestStream(node.nodeId)}
                            className="inline-flex items-center gap-1 text-[10px] font-mono text-emerald-400 hover:text-emerald-300 underline cursor-pointer"
                            title="Запросить живой WebRTC видеопоток"
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>Запросить WebRTC</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Send spoken message to another device */}
          {remotePeers.length > 0 && (
            <div className="mt-2 pt-3 border-t border-white/10 flex flex-col gap-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-white/85 font-medium">
                  Сказать на другом устройстве
                </span>
                <select
                  value={msgTargetId}
                  onChange={(e) => setMsgTargetId(e.target.value)}
                  className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none focus:border-white/50 max-w-[160px]"
                >
                  <option value="all">Все устройства ({remotePeers.length})</option>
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
                  placeholder="Текст (или голосом: «передай айфону...»)"
                  className="flex-1 bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/50"
                />
                <button
                  type="button"
                  disabled={!msgDraft.trim()}
                  onClick={() => {
                    if (msgDraft.trim() && onSendMessage(msgTargetId, msgDraft.trim(), true)) {
                      setMsgDraft("");
                      setMsgSentFlash(true);
                      window.setTimeout(() => setMsgSentFlash(false), 1800);
                    }
                  }}
                  className="px-2.5 py-1.5 border border-white/20 text-white/90 hover:border-white/50 disabled:opacity-40 flex items-center gap-1 text-[11px] font-mono cursor-pointer"
                >
                  <Send className="w-3 h-3" />
                  <span>{msgSentFlash ? "Ок" : "Сказать"}</span>
                </button>
              </div>
            </div>
          )}

          {/* Remote Cardboard calibration for devices inside headset */}
          {remotePeers.length > 0 && (
            <div className="mt-2 pt-3 border-t border-white/10 flex flex-col gap-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-white/85 font-medium">
                  Удалённая настройка Cardboard
                </span>
                <select
                  value={remoteTargetId}
                  onChange={(e) => setRemoteTargetId(e.target.value)}
                  className="bg-neutral-900 border border-white/15 px-2 py-1 text-[11px] text-white outline-none focus:border-white/50 max-w-[160px]"
                >
                  <option value="all">Все устройства ({remotePeers.length})</option>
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
                  className="py-1.5 text-[11px] font-mono border border-white/20 text-white/85 hover:border-white/50 cursor-pointer"
                >
                  Cardboard ВКЛ
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onSendRemoteOptics(remoteTargetId, { cardboardMode: false })
                  }
                  className="py-1.5 text-[11px] font-mono border border-white/15 text-white/65 hover:text-white cursor-pointer"
                >
                  Cardboard ВЫКЛ
                </button>
              </div>

              <label className="flex flex-col gap-1">
                <span className="flex justify-between text-[11px] text-white/70">
                  <span>Расстояние между глаз</span>
                  <span className="font-mono tabular-nums text-white/90">
                    {remoteEyeGap}px
                  </span>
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
                  <span className="font-mono tabular-nums text-white/90">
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
                  <span className="font-mono tabular-nums text-white/90">
                    {remoteImmersion}%
                  </span>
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

              <button
                type="button"
                onClick={() => {
                  setRemoteEyeGap(36);
                  setRemoteIpd(0);
                  setRemoteImmersion(65);
                  onSendRemoteOptics(remoteTargetId, {
                    cardboardEyeGapPx: 36,
                    eyeSeparationPx: 0,
                    cardboardImmersion: 65,
                    stereoDepthScale: 1.25,
                    lensZoom: 1,
                    lensDistortion: 0.16,
                  });
                }}
                className="py-1 text-[10px] font-mono border border-white/15 text-white/65 hover:text-white cursor-pointer"
              >
                Сбросить удалённую оптику
              </button>
            </div>
          )}

          {fusedContextSummary && (
            <div className="mt-1 border border-white/10 bg-black/50 p-2 text-[10px] font-mono text-white/60 whitespace-pre-wrap leading-relaxed">
              {fusedContextSummary}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
