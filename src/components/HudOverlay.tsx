import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Loader2, ScanSearch, Search, Type, X } from "lucide-react";
import { AudioVisualizer } from "./AudioVisualizer";
import { OfflineIndicator } from "./OfflineIndicator";
import type {
  HudNotice,
  LiveConnectionState,
  LiveMetrics,
  MeshNodeTelemetry,
  PendingDevicePrompt,
  TranscriptEntry,
} from "../types";

interface HudOverlayProps {
  eyeOffsetPx: number;
  isStereo: boolean;
  darkSurface?: boolean;
  state: LiveConnectionState;
  isMuted: boolean;
  audioLevel: number;
  waveformSamplesRef: MutableRefObject<Float32Array>;
  transcripts: TranscriptEntry[];
  metrics: LiveMetrics;
  peopleCount: number;
  memoriesCount: number;
  notices: HudNotice[];
  showReticle: boolean;
  showSubtitles: boolean;
  showMetrics: boolean;
  showSpatialLabels?: boolean;
  sceneDescription?: string;
  trackedCount?: number;
  detectMs?: number | null;
  isStaticPaused?: boolean;
  isRateLimited?: boolean;
  cameraError: string | null;
  isSynced: boolean;
  greetingText: string;
  immersionMode?: boolean;
  meshNodesCount?: number;
  meshConnected?: boolean;
  meshNodes?: MeshNodeTelemetry[];
  bluetoothCount?: number;
  bluetoothReadingText?: string;
  bluetoothAlert?: boolean;
  onOpenMemory?: () => void;
  onOpenMesh?: () => void;
  onOpenBluetooth?: () => void;
  onSelectMeshNode?: (node: MeshNodeTelemetry) => void;
  aiAnnotationCount?: number;
  isAnnotating?: boolean;
  onQuickAnnotate?: (query: string, mode: "object" | "text" | "highlight") => void;
  onClearAnnotations?: () => void;
  isOnline?: boolean;
  outboxCount?: number;
  ecoActive?: boolean;
  hasMobileBottomDock?: boolean;
  pendingPrompts?: PendingDevicePrompt[];
  onAcceptDevicePrompt?: (promptId: string) => void;
  onDismissDevicePrompt?: (promptId: string) => void;
  onAcceptAllDevicePrompts?: () => void;
  onDismissAllDevicePrompts?: () => void;
  lobbyActiveCount?: number;
  lobbyQueueCount?: number;
  lobbyMaxSlots?: number;
  localStreamStatus?: "active" | "queued";
  localQueuePosition?: number | null;
  onOpenLobby?: () => void;
  assetsReadyCount?: number;
  assetsTotalCount?: number;
  assetsDownloading?: boolean;
  assetsPct?: number;
  onOpenAssets?: () => void;
}

const STATE_LABELS: Record<LiveConnectionState, string> = {
  idle: "пауза",
  connecting: "связь",
  listening: "слушаю",
  speaking: "говорю",
  error: "сбой",
};

export function HudOverlay({
  eyeOffsetPx,
  isStereo,
  darkSurface = false,
  state,
  isMuted,
  audioLevel,
  waveformSamplesRef,
  transcripts,
  metrics,
  peopleCount,
  memoriesCount,
  notices,
  showReticle,
  showSubtitles,
  showMetrics,
  showSpatialLabels = false,
  sceneDescription = "",
  trackedCount = 0,
  detectMs = null,
  isStaticPaused = false,
  isRateLimited = false,
  cameraError,
  isSynced,
  greetingText,
  immersionMode = false,
  meshNodesCount = 0,
  meshConnected = false,
  meshNodes = [],
  bluetoothCount = 0,
  bluetoothReadingText = "",
  bluetoothAlert = false,
  onOpenMemory,
  onOpenMesh,
  onOpenBluetooth,
  onSelectMeshNode,
  aiAnnotationCount = 0,
  isAnnotating = false,
  onQuickAnnotate,
  onClearAnnotations,
  isOnline = true,
  outboxCount = 0,
  ecoActive = false,
  hasMobileBottomDock = false,
  pendingPrompts = [],
  onAcceptDevicePrompt,
  onDismissDevicePrompt,
  onAcceptAllDevicePrompts,
  onDismissAllDevicePrompts,
  lobbyActiveCount = 0,
  lobbyQueueCount = 0,
  lobbyMaxSlots = 8,
  localStreamStatus = "active",
  localQueuePosition = null,
  onOpenLobby,
  assetsReadyCount = 0,
  assetsTotalCount = 0,
  assetsDownloading = false,
  assetsPct = 100,
  onOpenAssets,
}: HudOverlayProps) {
  const [annotateOpen, setAnnotateOpen] = useState(false);
  const [annotateQuery, setAnnotateQuery] = useState("");
  const annotateInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (annotateOpen) {
      annotateInputRef.current?.focus();
    }
  }, [annotateOpen]);

  const submitQuickAnnotate = (mode: "object" | "text" | "highlight", overrideQuery?: string) => {
    if (!onQuickAnnotate || isAnnotating) return;
    const raw = (overrideQuery ?? annotateQuery).trim();
    const q = raw || (mode === "text" ? "весь читаемый текст в кадре" : "");
    if (!q) {
      annotateInputRef.current?.focus();
      return;
    }
    onQuickAnnotate(q, mode);
    if (mode !== "text") {
      setAnnotateOpen(false);
    }
  };

  const isLive = state === "listening" || state === "speaking";
  const topScrimActive = !immersionMode && !darkSurface && !isStereo;
  const topDarkInk = darkSurface || topScrimActive;
  const inkMain = darkSurface ? "text-white" : "text-zinc-950";
  const inkSub = darkSurface ? "text-slate-300" : "text-zinc-900/85";
  const inkDim = darkSurface ? "text-slate-400/80" : "text-zinc-900/50";
  const topMain = topDarkInk ? "text-white" : "text-zinc-950";
  const topSub = topDarkInk ? "text-slate-200/90" : "text-zinc-900/85";
  const topDim = topDarkInk ? "text-white/40" : "text-zinc-900/50";
  const topEmerald = topDarkInk ? "text-emerald-300" : "text-emerald-950";
  const topSky = topDarkInk ? "text-sky-300" : "text-sky-950";
  const topRose = topDarkInk ? "text-rose-300" : "text-rose-900";
  const topAmber = topDarkInk ? "text-amber-300" : "text-amber-900";
  const inkEmerald = darkSurface ? "text-emerald-300" : "text-emerald-950";
  const inkRose = darkSurface ? "text-rose-300" : "text-rose-900";
  const haloCls = darkSurface ? "" : "hud-label-ink";
  const haloTextCls = topDarkInk ? "" : "hud-text";
  const haloSubTopCls = topDarkInk ? "" : "hud-label-ink-sub";
  const haloTopCls = topDarkInk ? "" : "hud-label-ink";
  const haloTextStrongCls = darkSurface ? "" : "hud-text-strong";
  const iconInkCls = darkSurface ? "" : "hud-icon-ink";
  const reticleStroke = darkSurface ? "#f8fafc" : "#09090b";
  const reticleDot = darkSurface
    ? state === "speaking"
      ? "#34d399"
      : "rgba(248,250,252,0.85)"
    : state === "speaking"
      ? "#050507"
      : "rgba(9,9,11,0.8)";

  const translateStyle = {
    transform: `translate3d(${eyeOffsetPx}px, 0, 0)`,
  };

  // Build compact real-time FPS & latency readout with zero background
  const metricParts: string[] = [];
  if (metrics.cameraFps > 0) {
    metricParts.push(`${metrics.cameraFps}fps`);
  }
  if (isLive || metrics.aiFps > 0) {
    metricParts.push(`ии ${metrics.aiFps.toFixed(1)}fps`);
  }
  if (metrics.frameWidth > 0 && metrics.frameHeight > 0) {
    metricParts.push(`${metrics.frameWidth}×${metrics.frameHeight}`);
  }
  if (metrics.frameKb > 0 && !isStereo) {
    metricParts.push(`${metrics.frameKb}кб`);
  }
  if (metrics.encodeMs > 0 && !isStereo) {
    metricParts.push(`кадр ${metrics.encodeMs}мс`);
  }
  if (metrics.pingMs !== null) {
    metricParts.push(`ping ${metrics.pingMs}мс`);
  }
  if (metrics.responseMs !== null) {
    metricParts.push(`отклик ${metrics.responseMs}мс`);
  }
  if (showSpatialLabels && trackedCount > 0) {
    metricParts.push(`метки ${trackedCount}`);
  }
  if (showSpatialLabels && aiAnnotationCount > 0) {
    metricParts.push(`ИИ-рамки ${aiAnnotationCount}`);
  }
  if (showSpatialLabels && detectMs !== null && !isStereo) {
    metricParts.push(`обзор ${detectMs}мс`);
  }
  if (showSpatialLabels && isStaticPaused) {
    metricParts.push("эконом");
  }
  if (showSpatialLabels && isRateLimited) {
    metricParts.push("лимит ИИ");
  }
  const p2pNodesCount = meshNodes.filter((n) => n.p2pStatus === "open").length;
  if (p2pNodesCount > 0) {
    metricParts.push(`P2P ⚡${p2pNodesCount}`);
  } else if (meshNodesCount > 0) {
    metricParts.push(`сеть ${meshNodesCount}`);
  }
  if (bluetoothCount > 0) {
    metricParts.push(
      bluetoothReadingText
        ? `BT ${bluetoothCount}: ${bluetoothReadingText}`
        : `BT ${bluetoothCount}`
    );
  }
  if (ecoActive) {
    metricParts.push("ЭКО");
  }

  return (
    <div
      className="pointer-events-none absolute inset-0 flex flex-col justify-between overflow-hidden"
      style={translateStyle}
    >
      {/* Top minimal unboxed micro-status + FPS/latency metrics (hidden during Full Immersion) */}
      {!immersionMode ? (
        <div
          className={`flex flex-col gap-0.5 hud-safe-top ${
            topScrimActive ? "hud-top-scrim pb-5" : ""
          } ${isStereo ? "px-4 pt-3" : "hud-safe-x pt-3"}`}
        >
        <div
          className={`flex items-center gap-2 font-mono tracking-wider ${haloTextCls} ${
            isStereo ? "text-[9px]" : "text-[11px]"
          }`}
        >
          <span className={`font-bold ${topMain}`}>ОКО</span>
          <span aria-hidden="true" className={topDim}>
            ·
          </span>
          <span
            className={`inline-flex items-center gap-1.5 font-semibold ${
              state === "error"
                ? topRose
                : state === "speaking"
                  ? topMain
                  : state === "listening"
                    ? topEmerald
                    : topSub
            }`}
          >
            {isLive && (
              <span
                className={`inline-block rounded-full ${
                  state === "speaking"
                    ? topDarkInk
                      ? "bg-white hud-live-pulse"
                      : "bg-zinc-950 hud-live-pulse"
                    : isMuted
                      ? "bg-zinc-500/70"
                      : "bg-emerald-400 hud-live-pulse"
                }`}
                style={{ width: 5, height: 5 }}
              />
            )}
            <span>
              {state === "listening" && isMuted ? "без звука" : STATE_LABELS[state]}
            </span>
          </span>
          {!isStereo && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              <span className={`${topSub} font-medium`}>
                {isSynced ? "облако" : "локально"}
              </span>
            </>
          )}
          {meshConnected && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              {onOpenMesh ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenMesh();
                  }}
                  className={`pointer-events-auto font-semibold hover:opacity-75 transition-opacity cursor-pointer ${
                    meshNodesCount > 0 ? topEmerald : topSub
                  }`}
                >
                  {meshNodesCount > 0 ? `в сети ${meshNodesCount}` : "сеть онлайн"}
                </button>
              ) : (
                <span
                  className={`font-semibold ${
                    meshNodesCount > 0 ? topEmerald : topSub
                  }`}
                >
                  {meshNodesCount > 0 ? `в сети ${meshNodesCount}` : "сеть онлайн"}
                </span>
              )}
            </>
          )}
          {(meshConnected || lobbyActiveCount > 0 || localStreamStatus === "queued") && onOpenLobby && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenLobby();
                }}
                className={`pointer-events-auto font-semibold hover:opacity-75 transition-opacity cursor-pointer tabular-nums whitespace-nowrap ${
                  localStreamStatus === "queued"
                    ? `${topAmber} hud-spatial-chip-pulse`
                    : lobbyQueueCount > 0
                      ? topSky
                      : topSub
                }`}
              >
                {localStreamStatus === "queued"
                  ? `в очереди #${localQueuePosition ?? "?"}`
                  : `лобби ${Math.min(lobbyActiveCount, lobbyMaxSlots)}/${lobbyMaxSlots}${
                      lobbyQueueCount > 0 ? ` (+${lobbyQueueCount})` : ""
                    }`}
              </button>
            </>
          )}
          {bluetoothCount > 0 && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              {onOpenBluetooth ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenBluetooth();
                  }}
                  className={`pointer-events-auto font-semibold hover:opacity-75 transition-opacity cursor-pointer ${
                    bluetoothAlert ? `${topAmber} hud-live-pulse` : topSky
                  }`}
                >
                  {bluetoothAlert ? "BT препятствие" : `BT ${bluetoothCount}`}
                </button>
              ) : (
                <span
                  className={`font-semibold ${
                    bluetoothAlert ? `${topAmber} hud-live-pulse` : topSky
                  }`}
                >
                  {bluetoothAlert ? "BT препятствие" : `BT ${bluetoothCount}`}
                </span>
              )}
            </>
          )}
          {(!isOnline || outboxCount > 0) && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              <OfflineIndicator isOnline={isOnline} outboxCount={outboxCount} compact />
            </>
          )}
          {!isStereo && assetsTotalCount > 0 && onOpenAssets && (
            <>
              <span aria-hidden="true" className={topDim}>
                ·
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenAssets();
                }}
                className={`pointer-events-auto font-semibold hover:opacity-75 transition-opacity cursor-pointer tabular-nums whitespace-nowrap ${
                  assetsDownloading
                    ? `${topSky} hud-spatial-chip-pulse`
                    : assetsReadyCount >= assetsTotalCount
                      ? topEmerald
                      : topAmber
                }`}
                title="Модули и загрузка файлов в кэш устройства"
              >
                {assetsDownloading
                  ? `загрузка ${assetsPct}%`
                  : `модули ${assetsReadyCount}/${assetsTotalCount}`}
              </button>
            </>
          )}
        </div>

        {/* Bare monospace real-time FPS & latency telemetry */}
        {showMetrics && metricParts.length > 0 && (
          <div
            className={`font-mono font-medium tabular-nums ${topSub} ${haloSubTopCls} leading-tight ${
              isStereo ? "text-[7.5px] max-w-[92%]" : "text-[9.5px]"
            }`}
          >
            {metricParts.join(" · ")}
          </div>
        )}

        {/* Crisp single-line bare mini-description of what is visible in frame */}
        {showSpatialLabels && sceneDescription && (
          <p
            key={sceneDescription}
            className={`font-sans font-semibold ${topMain} ${haloTopCls} hud-spatial-chip-pulse leading-tight line-clamp-1 pt-0.5 transition-opacity duration-300 ${
              isStereo ? "text-[8.5px] max-w-[90%]" : "text-[11px] max-w-md"
            }`}
          >
            {sceneDescription}
          </p>
        )}

        {/* Live auto-discovered peer devices strip (works in both Mono & Cardboard Stereo) */}
        {meshNodes.length > 0 && (
          <div
            className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 font-mono font-semibold ${topEmerald} ${haloTopCls} ${
              isStereo ? "text-[7.5px]" : "text-[10px]"
            }`}
          >
            <span className={topSub}>девайсы:</span>
            {meshNodes.slice(0, isStereo ? 4 : 6).map((node) => (
              <button
                key={node.nodeId}
                type="button"
                onClick={(e) => {
                  if (!onSelectMeshNode) return;
                  e.stopPropagation();
                  onSelectMeshNode(node);
                }}
                className={`inline-flex items-center gap-1 ${
                  onSelectMeshNode
                    ? "pointer-events-auto cursor-pointer hover:opacity-70 underline decoration-emerald-400/40"
                    : ""
                }`}
              >
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400"
                  aria-hidden="true"
                />
                <span>{node.name}</span>
              </button>
            ))}
          </div>
        )}
        </div>
      ) : (
        <div />
      )}

      {/* Subtle center spatial reticle (pure hairline SVG in dark ink with optical halo) */}
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        {showReticle && (
          <svg
            width={isStereo ? 22 : 28}
            height={isStereo ? 22 : 28}
            viewBox="0 0 28 28"
            fill="none"
            className={`${iconInkCls} transition-transform duration-150 ${
              state === "speaking"
                ? "hud-reticle-active"
                : state === "listening"
                  ? "opacity-70"
                  : "opacity-45"
            }`}
            style={{
              transform: `scale(${
                isLive ? 1 + Math.min(0.24, audioLevel * 0.28) : 1
              })`,
            }}
            aria-hidden="true"
          >
            <path
              d="M9 14H12.2M15.8 14H19M14 9V12.2M14 15.8V19"
              stroke={reticleStroke}
              strokeWidth="1.15"
              strokeLinecap="round"
            />
            <circle
              cx="14"
              cy="14"
              r="1.1"
              fill={reticleDot}
            />
          </svg>
        )}

        {cameraError && (
          <p
            className={`absolute top-1/2 translate-y-8 text-center font-mono font-semibold ${inkMain} ${haloTextStrongCls} px-4 ${
              isStereo ? "text-[9px] max-w-[80%]" : "text-[11px] max-w-xs"
            }`}
          >
            {cameraError}
          </p>
        )}
      </div>

      {/* Bottom unobtrusive bare text zone */}
      <div
        className={`flex flex-col gap-1.5 ${
          isStereo
            ? "hud-safe-bottom px-4 pb-3"
            : hasMobileBottomDock
              ? "hud-safe-x pb-24 md:hud-safe-bottom md:pb-3"
              : "hud-safe-bottom hud-safe-x pb-3"
        }`}
      >
        {/* Fading memory/person notices — bare floating micro-text */}
        {notices.length > 0 && (
          <div className="flex flex-col gap-0.5 items-start">
            {notices.slice(-2).map((notice) => (
              <div
                key={notice.id}
                className={`hud-toast font-mono font-semibold ${haloCls} ${
                  isStereo ? "text-[8.5px]" : "text-[10.5px]"
                } ${
                  notice.kind === "error"
                    ? inkRose
                    : notice.kind === "person"
                      ? inkEmerald
                      : inkMain
                }`}
              >
                <span>{notice.text}</span>
                {notice.count && notice.count > 1 && (
                  <span className="ml-1 opacity-75 tabular-nums">×{notice.count}</span>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Opt-in new device / local camera join alert (thumb-friendly, compact) */}
        {!immersionMode &&
          !isStereo &&
          pendingPrompts.length > 0 &&
          onAcceptDevicePrompt &&
          onDismissDevicePrompt &&
          (() => {
            const activePrompt = pendingPrompts[0];
            const extraCount = pendingPrompts.length - 1;
            const kindHint =
              activePrompt.kind === "local-camera"
                ? "USB / встроенная камера"
                : activePrompt.capabilities?.tier === "high"
                  ? "мощный узел роя"
                  : activePrompt.capabilities?.tier === "low"
                    ? "лёгкий узел роя"
                    : "новое устройство в сети";
            return (
              <div
                onClick={(e) => e.stopPropagation()}
                className="pointer-events-auto hud-spatial-plate border border-emerald-400/35 px-3 py-2 w-full max-w-md ml-auto flex items-center gap-2.5"
              >
                {activePrompt.previewJpg && (
                  <img
                    src={activePrompt.previewJpg}
                    alt={activePrompt.name}
                    className="w-11 h-8 object-cover border border-white/15 shrink-0"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-white truncate">
                    <span className="truncate">{activePrompt.name}</span>
                    {extraCount > 0 && (
                      <span className="font-mono text-[10px] text-emerald-300 shrink-0 tabular-nums">
                        +{extraCount}
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] font-mono text-white/65 truncate">
                    {activePrompt.scene || kindHint}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {extraCount > 0 && onAcceptAllDevicePrompts && (
                    <button
                      type="button"
                      onClick={onAcceptAllDevicePrompts}
                      className="min-h-[40px] px-2.5 border border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/20 text-[10.5px] font-mono font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Все ({pendingPrompts.length})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onAcceptDevicePrompt(activePrompt.id)}
                    className="min-h-[40px] px-3 bg-emerald-400 hover:bg-emerald-300 text-emerald-950 text-[11px] font-semibold whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Добавить
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      extraCount > 0 && onDismissAllDevicePrompts
                        ? onDismissAllDevicePrompts()
                        : onDismissDevicePrompt(activePrompt.id)
                    }
                    className="min-h-[40px] px-2.5 border border-white/20 text-white/80 hover:text-white text-[11px] whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Нет
                  </button>
                </div>
              </div>
            );
          })()}

        {/* Quiet bare greeting while idle (hidden in Full Immersion) */}
        {!immersionMode && state === "idle" && (
          <p
            className={`mx-auto text-center font-sans font-semibold ${inkMain} ${haloCls} leading-snug ${
              isStereo ? "text-[9px] max-w-[90%] mb-5" : "text-[12px] max-w-md mb-9"
            }`}
          >
            {greetingText}
          </p>
        )}

        {/* Live speech transcription + real-time waveform inside high-contrast obsidian plaque */}
        {showSubtitles && (transcripts.length > 0 || isLive || state === "connecting") && (
          <div
            className={`mx-auto w-full flex flex-col items-center gap-1 ${
              isStereo ? "max-w-[96%]" : "max-w-xl"
            }`}
          >
            {transcripts.length > 0 && (
              <div className="w-full hud-spatial-plate px-3 py-2 flex flex-col gap-1">
                {transcripts.slice(isStereo ? -2 : -3).map((entry) => (
                  <p
                    key={entry.id}
                    className={`leading-snug line-clamp-2 text-left ${
                      entry.speaker === "user"
                        ? isStereo
                          ? "text-[9px] font-medium text-emerald-300"
                          : "text-[11.5px] font-medium text-emerald-300"
                        : isStereo
                          ? "text-[9.5px] text-white font-semibold"
                          : "text-[12.5px] text-white font-semibold"
                    }`}
                  >
                    <span className="font-mono uppercase text-[0.82em] opacity-75 mr-1.5">
                      {entry.speaker === "user" ? "вы:" : "око:"}
                    </span>
                    <span>{entry.text}</span>
                    {!entry.isFinal && (
                      <span
                        className="inline-block ml-1 align-middle text-emerald-300 animate-pulse"
                        aria-hidden="true"
                      >
                        ▍
                      </span>
                    )}
                  </p>
                ))}
              </div>
            )}

            {isLive || state === "connecting" ? (
              <div className="hud-spatial-plate px-2.5 py-1 flex items-center gap-2">
                <AudioVisualizer
                  samplesRef={waveformSamplesRef}
                  state={state}
                  isMuted={isMuted}
                  compact={isStereo}
                />
                {showMetrics && metrics.pingMs !== null && (
                  <span
                    className={`font-mono tabular-nums text-white/75 whitespace-nowrap ${
                      isStereo ? "text-[7.5px]" : "text-[9.5px]"
                    }`}
                  >
                    {metrics.pingMs}мс
                  </span>
                )}
              </div>
            ) : null}
          </div>
        )}

        {/* Compact thumb-friendly AI live Find / Highlight / OCR controls */}
        {!immersionMode && !isStereo && !darkSurface && onQuickAnnotate && (
          <div className="flex flex-col items-end gap-1.5 pointer-events-none">
            {annotateOpen && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  submitQuickAnnotate("object");
                }}
                onClick={(e) => e.stopPropagation()}
                className="pointer-events-auto hud-quick-chip w-full max-w-md px-2 py-1.5 flex items-center gap-1.5"
              >
                <Search className="w-3.5 h-3.5 text-sky-300 shrink-0" />
                <input
                  ref={annotateInputRef}
                  type="text"
                  value={annotateQuery}
                  onChange={(e) => setAnnotateQuery(e.target.value)}
                  placeholder="Напр: зелёная машина или текст"
                  className="flex-1 min-w-0 bg-transparent text-[12px] text-white placeholder:text-slate-400 outline-none"
                />
                <button
                  type="button"
                  disabled={isAnnotating}
                  onClick={() => submitQuickAnnotate("text")}
                  className="px-2 py-1 rounded text-[10px] font-mono font-semibold text-sky-200 bg-sky-500/20 hover:bg-sky-500/35 border border-sky-400/30 transition-colors shrink-0 cursor-pointer disabled:opacity-50"
                  title="Выделить весь читаемый текст в кадре"
                >
                  Текст
                </button>
                <button
                  type="submit"
                  disabled={isAnnotating}
                  className="px-2.5 py-1 rounded text-[10px] font-mono font-semibold text-emerald-950 bg-emerald-400 hover:bg-emerald-300 transition-colors shrink-0 cursor-pointer disabled:opacity-50"
                >
                  {isAnnotating ? "…" : "Найти"}
                </button>
                <button
                  type="button"
                  onClick={() => setAnnotateOpen(false)}
                  className="p-1 text-slate-300 hover:text-white cursor-pointer"
                  aria-label="Закрыть поиск по кадру"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </form>
            )}

            <div className="flex items-center gap-1.5">
              {aiAnnotationCount > 0 && onClearAnnotations && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClearAnnotations();
                  }}
                  className="pointer-events-auto hud-quick-chip min-h-[40px] sm:min-h-0 px-2.5 py-1.5 flex items-center gap-1.5 text-[10.5px] font-mono font-semibold text-rose-200 cursor-pointer"
                >
                  <X className="w-3 h-3" />
                  <span>Сбросить ({aiAnnotationCount})</span>
                </button>
              )}
              <button
                type="button"
                disabled={isAnnotating}
                onClick={(e) => {
                  e.stopPropagation();
                  submitQuickAnnotate("text", "весь читаемый текст в кадре");
                }}
                className="pointer-events-auto hud-quick-chip min-h-[40px] sm:min-h-0 px-2.5 py-1.5 flex items-center gap-1.5 text-[10.5px] font-mono font-semibold text-sky-200 cursor-pointer disabled:opacity-60"
                title="Быстро выделить текст в кадре"
              >
                {isAnnotating ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Type className="w-3 h-3" />
                )}
                <span>OCR</span>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setAnnotateOpen((v) => !v);
                }}
                className={`pointer-events-auto hud-quick-chip min-h-[40px] sm:min-h-0 px-2.5 py-1.5 flex items-center gap-1.5 text-[10.5px] font-mono font-semibold cursor-pointer ${
                  annotateOpen ? "text-emerald-300 border-emerald-400/60" : "text-white"
                }`}
              >
                <ScanSearch className="w-3.5 h-3.5 text-emerald-300" />
                <span>Найти / рамка</span>
              </button>
            </div>
          </div>
        )}

        {/* Bottom bare corner line: idle waveform visualizer + memory count */}
        {!immersionMode && (
          <div className="flex items-end justify-between pt-0.5 gap-2">
            <div className="flex items-center gap-2">
              {(!showSubtitles || (!isLive && state !== "connecting")) && (
                <AudioVisualizer
                  samplesRef={waveformSamplesRef}
                  state={state}
                  isMuted={isMuted}
                  compact={isStereo}
                />
              )}
            </div>

            {onOpenMemory && !isStereo ? (
              <button
                type="button"
                onClick={onOpenMemory}
                className={`pointer-events-auto min-h-[36px] flex items-center gap-1.5 font-mono text-[10px] font-semibold tracking-wider ${inkMain} hover:opacity-75 transition-opacity ${haloCls} whitespace-nowrap shrink-0 cursor-pointer`}
              >
                <span className="tabular-nums">люди {peopleCount}</span>
                <span aria-hidden="true" className={inkDim}>
                  ·
                </span>
                <span className="tabular-nums">факты {memoriesCount}</span>
              </button>
            ) : (
              <div
                className={`font-mono font-semibold tracking-wider ${inkMain} ${haloCls} tabular-nums whitespace-nowrap ${
                  isStereo ? "text-[8px]" : "text-[10px]"
                }`}
              >
                люди {peopleCount} · факты {memoriesCount}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
