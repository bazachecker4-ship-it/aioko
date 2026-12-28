import type { MutableRefObject } from "react";
import { AudioVisualizer } from "./AudioVisualizer";
import type {
  HudNotice,
  LiveConnectionState,
  LiveMetrics,
  MeshNodeTelemetry,
  TranscriptEntry,
} from "../types";

interface HudOverlayProps {
  eyeOffsetPx: number;
  isStereo: boolean;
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
}: HudOverlayProps) {
  const isLive = state === "listening" || state === "speaking";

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

  return (
    <div
      className="pointer-events-none absolute inset-0 flex flex-col justify-between overflow-hidden"
      style={translateStyle}
    >
      {/* Top minimal unboxed micro-status + FPS/latency metrics (hidden during Full Immersion) */}
      {!immersionMode ? (
        <div
          className={`flex flex-col gap-0.5 hud-safe-top ${
            isStereo ? "px-4 pt-3" : "hud-safe-x pt-3"
          }`}
        >
        <div
          className={`flex items-center gap-2 font-mono tracking-wider hud-text ${
            isStereo ? "text-[9px]" : "text-[11px]"
          }`}
        >
          <span className="font-bold text-zinc-950">ОКО</span>
          <span aria-hidden="true" className="text-zinc-900/55">
            ·
          </span>
          <span
            className={`inline-flex items-center gap-1.5 font-semibold ${
              state === "error"
                ? "text-rose-900"
                : state === "speaking"
                  ? "text-zinc-950"
                  : state === "listening"
                    ? "text-emerald-950"
                    : "text-zinc-900/85"
            }`}
          >
            {isLive && (
              <span
                className={`inline-block rounded-full ${
                  state === "speaking"
                    ? "bg-zinc-950 hud-live-pulse"
                    : isMuted
                      ? "bg-zinc-700/70"
                      : "bg-emerald-700 hud-live-pulse"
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
              <span aria-hidden="true" className="text-zinc-900/50">
                ·
              </span>
              <span className="text-zinc-900/80 font-medium">
                {isSynced ? "облако" : "локально"}
              </span>
            </>
          )}
          {meshConnected && (
            <>
              <span aria-hidden="true" className="text-zinc-900/50">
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
                    meshNodesCount > 0 ? "text-emerald-950" : "text-zinc-900/80"
                  }`}
                >
                  {meshNodesCount > 0 ? `в сети ${meshNodesCount}` : "сеть онлайн"}
                </button>
              ) : (
                <span
                  className={`font-semibold ${
                    meshNodesCount > 0 ? "text-emerald-950" : "text-zinc-900/80"
                  }`}
                >
                  {meshNodesCount > 0 ? `в сети ${meshNodesCount}` : "сеть онлайн"}
                </span>
              )}
            </>
          )}
          {bluetoothCount > 0 && (
            <>
              <span aria-hidden="true" className="text-zinc-900/50">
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
                    bluetoothAlert ? "text-amber-900 hud-live-pulse" : "text-sky-950"
                  }`}
                >
                  {bluetoothAlert ? "BT препятствие" : `BT ${bluetoothCount}`}
                </button>
              ) : (
                <span
                  className={`font-semibold ${
                    bluetoothAlert ? "text-amber-900 hud-live-pulse" : "text-sky-950"
                  }`}
                >
                  {bluetoothAlert ? "BT препятствие" : `BT ${bluetoothCount}`}
                </span>
              )}
            </>
          )}
        </div>

        {/* Bare monospace real-time FPS & latency telemetry */}
        {showMetrics && metricParts.length > 0 && (
          <div
            className={`font-mono font-medium tabular-nums text-zinc-900/85 hud-label-ink-sub leading-tight ${
              isStereo ? "text-[7.5px] max-w-[92%]" : "text-[9.5px]"
            }`}
          >
            {metricParts.join(" · ")}
          </div>
        )}

        {/* Crisp single-line bare mini-description of what is visible in frame */}
        {showSpatialLabels && sceneDescription && (
          <p
            className={`font-sans font-semibold text-zinc-950 hud-label-ink leading-tight line-clamp-1 pt-0.5 ${
              isStereo ? "text-[8.5px] max-w-[90%]" : "text-[11px] max-w-md"
            }`}
          >
            {sceneDescription}
          </p>
        )}

        {/* Live auto-discovered peer devices strip (works in both Mono & Cardboard Stereo) */}
        {meshNodes.length > 0 && (
          <div
            className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 font-mono font-semibold text-emerald-950 hud-label-ink ${
              isStereo ? "text-[7.5px]" : "text-[10px]"
            }`}
          >
            <span className="text-zinc-900/75">девайсы:</span>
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
                    ? "pointer-events-auto cursor-pointer hover:opacity-70 underline decoration-emerald-900/40"
                    : ""
                }`}
              >
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-700"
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
            className={`hud-icon-ink transition-transform duration-150 ${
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
              stroke="#09090b"
              strokeWidth="1.15"
              strokeLinecap="round"
            />
            <circle
              cx="14"
              cy="14"
              r="1.1"
              fill={state === "speaking" ? "#050507" : "rgba(9,9,11,0.8)"}
            />
          </svg>
        )}

        {cameraError && (
          <p
            className={`absolute top-1/2 translate-y-8 text-center font-mono font-semibold text-zinc-950 hud-text-strong px-4 ${
              isStereo ? "text-[9px] max-w-[80%]" : "text-[11px] max-w-xs"
            }`}
          >
            {cameraError}
          </p>
        )}
      </div>

      {/* Bottom unobtrusive bare text zone in black ink */}
      <div
        className={`flex flex-col gap-1.5 hud-safe-bottom ${
          isStereo ? "px-4 pb-3" : "hud-safe-x pb-3"
        }`}
      >
        {/* Fading memory/person notices — bare floating micro-text */}
        {notices.length > 0 && (
          <div className="flex flex-col gap-0.5 items-start">
            {notices.slice(-2).map((notice) => (
              <div
                key={notice.id}
                className={`hud-toast font-mono font-semibold hud-label-ink ${
                  isStereo ? "text-[8.5px]" : "text-[10.5px]"
                } ${
                  notice.kind === "error"
                    ? "text-rose-950"
                    : notice.kind === "person"
                      ? "text-emerald-950"
                      : "text-zinc-950"
                }`}
              >
                {notice.text}
              </div>
            ))}
          </div>
        )}

        {/* Quiet bare greeting while idle (hidden in Full Immersion) */}
        {!immersionMode && state === "idle" && (
          <p
            className={`mx-auto text-center font-sans font-semibold text-zinc-950 hud-label-ink leading-snug ${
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
                className="pointer-events-auto min-h-[36px] flex items-center gap-1.5 font-mono text-[10px] font-semibold tracking-wider text-zinc-950 hover:opacity-75 transition-opacity hud-label-ink whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span className="tabular-nums">люди {peopleCount}</span>
                <span aria-hidden="true" className="text-zinc-900/50">
                  ·
                </span>
                <span className="tabular-nums">факты {memoriesCount}</span>
              </button>
            ) : (
              <div
                className={`font-mono font-semibold tracking-wider text-zinc-950 hud-label-ink tabular-nums whitespace-nowrap ${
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
