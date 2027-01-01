import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Layers,
  Maximize2,
  MessageSquare,
  Minimize2,
  Move,
  RefreshCw,
  Send,
  X,
  Zap,
} from "lucide-react";
import { useCompassAndSensors } from "../hooks/useCompassAndSensors";
import { useStreamFilterWorkers } from "../hooks/useStreamFilterWorkers";
import type { MeshNodeTelemetry, SpatialPingEvent, StreamFilterId } from "../types";
import { RemoteStreamLabelsOverlay } from "./RemoteStreamLabelsOverlay";
import { RemoteVideoView } from "./RemoteVideoView";
import { StreamFilterOverlay } from "./StreamFilterOverlay";

interface DraggableRemoteVideoWindowProps {
  node: MeshNodeTelemetry;
  stream: MediaStream | null;
  showLabels: boolean;
  directionLabel?: string;
  spatialPings?: SpatialPingEvent[];
  onClose: () => void;
  onRequestStream?: (nodeId: string) => void;
  onSendMessage?: (targetNodeId: string, message: string) => boolean;
  onSendSpatialPing?: (targetNodeId: string, x: number, y: number, label?: string) => void;
}

const MIN_W = 176;
const MIN_H = 128;

export function DraggableRemoteVideoWindow({
  node,
  stream,
  showLabels,
  directionLabel,
  spatialPings = [],
  onClose,
  onRequestStream,
  onSendMessage,
  onSendSpatialPing,
}: DraggableRemoteVideoWindowProps) {
  const [pos, setPos] = useState<{ x: number; y: number }>(() => {
    if (typeof window === "undefined") return { x: 16, y: 72 };
    const initW = Math.min(280, Math.max(200, Math.round(window.innerWidth * 0.36)));
    return {
      x: Math.max(12, window.innerWidth - initW - 14),
      y: Math.max(64, window.innerHeight - Math.round((initW * 9) / 16) - 96),
    };
  });
  const [size, setSize] = useState<{ w: number; h: number }>(() => {
    if (typeof window === "undefined") return { w: 240, h: 156 };
    const initW = Math.min(280, Math.max(200, Math.round(window.innerWidth * 0.36)));
    return { w: initW, h: Math.round((initW * 9) / 16) + 28 };
  });
  const [isMaximized, setIsMaximized] = useState(false);
  const savedBoundsRef = useRef<{ x: number; y: number; w: number; h: number } | null>(
    null
  );
  const [msgOpen, setMsgOpen] = useState(false);
  const [msgText, setMsgText] = useState("");
  const [filterBarOpen, setFilterBarOpen] = useState(false);
  const [localFilters, setLocalFilters] = useState<StreamFilterId[]>([]);

  const remoteCompass = useCompassAndSensors(localFilters.includes("em-field"));
  const remoteWorkerFilters = useStreamFilterWorkers({
    activeFilters: localFilters,
    sensitivity: 68,
    stream,
    fallbackImgUrl: node.previewJpg,
    compass: remoteCompass.snapshot,
  });

  const toggleRemoteFilter = (id: StreamFilterId) => {
    setLocalFilters((prev) =>
      prev.includes(id) ? prev.filter((f) => f !== id) : [...prev, id]
    );
  };

  const dragModeRef = useRef<
    | {
        kind: "move" | "resize";
        startX: number;
        startY: number;
        origX: number;
        origY: number;
        origW: number;
        origH: number;
      }
    | null
  >(null);

  // Clamp bounds on viewport resize / mobile orientation flip
  useEffect(() => {
    const onResize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (isMaximized) {
        const mw = Math.max(MIN_W, vw - 24);
        const mh = Math.max(MIN_H, vh - 96);
        setPos({ x: 12, y: 56 });
        setSize({ w: mw, h: mh });
        return;
      }
      setSize((prev) => ({
        w: Math.min(prev.w, Math.max(MIN_W, vw - 16)),
        h: Math.min(prev.h, Math.max(MIN_H, vh - 32)),
      }));
      setPos((prev) => ({
        x: Math.max(8, Math.min(prev.x, Math.max(8, vw - 120))),
        y: Math.max(8, Math.min(prev.y, Math.max(8, vh - 96))),
      }));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isMaximized]);

  const handleToggleMaximize = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!isMaximized) {
      savedBoundsRef.current = { x: pos.x, y: pos.y, w: size.w, h: size.h };
      setPos({ x: 12, y: 56 });
      setSize({ w: Math.max(MIN_W, vw - 24), h: Math.max(MIN_H, vh - 110) });
      setIsMaximized(true);
    } else {
      const prev = savedBoundsRef.current;
      if (prev) {
        setPos({ x: prev.x, y: prev.y });
        setSize({ w: prev.w, h: prev.h });
      }
      setIsMaximized(false);
    }
  };

  const handleDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button,input")) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragModeRef.current = {
      kind: "move",
      startX: e.clientX,
      startY: e.clientY,
      origX: pos.x,
      origY: pos.y,
      origW: size.w,
      origH: size.h,
    };
  };

  const handleResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (isMaximized) setIsMaximized(false);
    dragModeRef.current = {
      kind: "resize",
      startX: e.clientX,
      startY: e.clientY,
      origX: pos.x,
      origY: pos.y,
      origW: size.w,
      origH: size.h,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const mode = dragModeRef.current;
    if (!mode) return;
    e.stopPropagation();
    const dx = e.clientX - mode.startX;
    const dy = e.clientY - mode.startY;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    if (mode.kind === "move") {
      if (isMaximized && Math.hypot(dx, dy) > 8) {
        setIsMaximized(false);
      }
      const nextX = Math.max(4, Math.min(vw - mode.origW - 4, mode.origX + dx));
      const nextY = Math.max(4, Math.min(vh - mode.origH - 4, mode.origY + dy));
      setPos({ x: nextX, y: nextY });
    } else {
      const maxW = Math.max(MIN_W, vw - mode.origX - 6);
      const maxH = Math.max(MIN_H, vh - mode.origY - 6);
      const nextW = Math.max(MIN_W, Math.min(maxW, mode.origW + dx));
      const nextH = Math.max(MIN_H, Math.min(maxH, mode.origH + dy));
      setSize({ w: nextW, h: nextH });
    }
  };

  const handlePointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragModeRef.current) return;
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore release failure
    }
    dragModeRef.current = null;
  };

  const handleQuickSend = () => {
    const clean = msgText.trim();
    if (!clean || !onSendMessage) return;
    if (onSendMessage(node.nodeId, clean)) {
      setMsgText("");
      setMsgOpen(false);
    }
  };

  const isLocalSecondary = node.nodeId.endsWith("_cam2");
  const [localPingRipple, setLocalPingRipple] = useState<{
    x: number;
    y: number;
    ts: number;
  } | null>(null);

  const handleVideoClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onSendSpatialPing) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const ts = Date.now();
    setLocalPingRipple({ x, y, ts });
    window.setTimeout(() => {
      setLocalPingRipple((prev) => (prev && prev.ts === ts ? null : prev));
    }, 900);
    onSendSpatialPing(node.nodeId, x, y, "Указатель");
  };

  const [fallbackEntities, setFallbackEntities] = useState<
    MeshNodeTelemetry["entities"]
  >([]);
  const displayedEntities =
    node.entities.length > 0 ? node.entities : fallbackEntities;

  return (
    <div
      className="fixed z-30 flex flex-col bg-neutral-950/95 border border-white/20 shadow-2xl backdrop-blur-md overflow-hidden select-none"
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${size.w}px`,
        height: `${size.h}px`,
      }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {/* Draggable Title Bar */}
      <div
        className="flex items-center justify-between gap-1.5 px-2 py-1 bg-black/75 border-b border-white/10 text-[10px] font-mono text-white/90 cursor-move touch-none shrink-0"
        onPointerDown={handleDragStart}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        title="Перетащите окно в любое место экрана"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              stream ? "bg-emerald-400" : "bg-amber-300/80"
            }`}
            aria-hidden="true"
          />
          <Move className="w-3 h-3 text-white/40 shrink-0 hidden sm:block" />
          <span className="truncate font-semibold">{node.name}</span>
          {directionLabel && (
            <span className="text-white/45 shrink-0">· {directionLabel}</span>
          )}
          {node.p2pStatus === "open" && (
            <span
              className="inline-flex items-center gap-0.5 text-[8px] font-mono text-emerald-400 bg-emerald-950/70 border border-emerald-500/40 px-1 rounded shrink-0"
              title="Прямой P2P DataChannel активен"
            >
              <Zap className="w-2.5 h-2.5 fill-current" />
              {typeof node.p2pLatencyMs === "number" ? `${node.p2pLatencyMs}мс` : "P2P"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {!isLocalSecondary && !stream && onRequestStream && (
            <button
              type="button"
              onClick={() => onRequestStream(node.nodeId)}
              className="p-1 text-white/60 hover:text-white cursor-pointer"
              title="Перезапросить живой WebRTC поток"
              aria-label="Перезапросить живой поток"
            >
              <RefreshCw className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setFilterBarOpen((v) => !v)}
            className={`p-1 cursor-pointer ${
              localFilters.length > 0
                ? "text-cyan-300"
                : filterBarOpen
                  ? "text-white"
                  : "text-white/60 hover:text-white"
            }`}
            title="Фильтры видеопотока (скрытые объекты, камеры, ЭМ)"
            aria-label="Фильтры видеопотока"
          >
            <Layers className="w-3 h-3" />
          </button>
          {!isLocalSecondary && onSendMessage && (
            <button
              type="button"
              onClick={() => setMsgOpen((v) => !v)}
              className={`p-1 cursor-pointer ${
                msgOpen ? "text-emerald-400" : "text-white/60 hover:text-white"
              }`}
              title="Сказать на этом устройстве"
              aria-label="Отправить сообщение на устройство"
            >
              <MessageSquare className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={handleToggleMaximize}
            className="p-1 text-white/60 hover:text-white cursor-pointer"
            title={isMaximized ? "Свернуть размер" : "Развернуть видеоокно"}
            aria-label={isMaximized ? "Свернуть размер" : "Развернуть видеоокно"}
          >
            {isMaximized ? (
              <Minimize2 className="w-3 h-3" />
            ) : (
              <Maximize2 className="w-3 h-3" />
            )}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-white/60 hover:text-white cursor-pointer"
            title="Закрыть окно"
            aria-label="Закрыть окно внешнего видео"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {/* Optional compact per-stream filter selector bar */}
      {filterBarOpen && (
        <div className="flex items-center gap-1 px-1.5 py-1 bg-neutral-900 border-b border-white/10 text-[9.5px] font-mono shrink-0">
          {(
            [
              ["hidden-objects", "Объекты"],
              ["hidden-cameras", "Камеры/ИК"],
              ["em-field", "ЭМ"],
            ] as const
          ).map(([fid, label]) => {
            const on = localFilters.includes(fid);
            return (
              <button
                key={fid}
                type="button"
                onClick={() => toggleRemoteFilter(fid)}
                className={`px-1.5 py-0.5 border cursor-pointer ${
                  on
                    ? "border-cyan-400/70 bg-cyan-500/20 text-cyan-200"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}

      {/* Live Video Stream + Real-Time AR Labels + Independent Worker Filter Overlay + Spatial Ping tap */}
      <div
        className="relative flex-1 min-h-0 bg-black overflow-hidden cursor-crosshair group"
        onClick={handleVideoClick}
        title="Нажмите на видеопоток для отправки лазерной метки соавтору"
      >
        <RemoteVideoView
          stream={stream}
          fallbackJpg={node.previewJpg}
          alt={node.name}
          className="w-full h-full object-cover block"
          fallbackDetect={showLabels && node.entities.length === 0}
          onFallbackEntities={setFallbackEntities}
        />
        <StreamFilterOverlay
          activeFilters={localFilters}
          renderState={remoteWorkerFilters.renderState}
          layerCanvasesRef={remoteWorkerFilters.layerCanvasesRef}
          subscribeLayerDraw={remoteWorkerFilters.subscribeLayerDraw}
          compass={remoteCompass.snapshot}
          compact={size.w < 260}
          onRequestOrientationPermission={() =>
            void remoteCompass.requestOrientationPermission()
          }
        />
        <RemoteStreamLabelsOverlay
          entities={displayedEntities}
          isLiveStream={Boolean(stream)}
          p2pActive={node.p2pStatus === "open"}
          p2pLatencyMs={node.p2pLatencyMs}
          spatialPings={spatialPings}
          compact={size.w < 230}
          showLabels={showLabels}
        />

        {localPingRipple && (
          <span
            className="pointer-events-none absolute w-7 h-7 -ml-3.5 -mt-3.5 rounded-full border-2 border-amber-300 bg-amber-300/25 animate-ping z-[8]"
            style={{
              left: `${localPingRipple.x * 100}%`,
              top: `${localPingRipple.y * 100}%`,
            }}
          />
        )}

        {node.scene && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 px-2 py-1 bg-gradient-to-t from-black/80 to-transparent text-[9.5px] font-sans text-white/90 truncate z-[5]">
            {node.scene}
          </div>
        )}
      </div>

      {/* Optional quick inter-device speech composer */}
      {msgOpen && (
        <div className="flex items-center gap-1 p-1.5 bg-neutral-900 border-t border-white/10 shrink-0">
          <input
            type="text"
            value={msgText}
            maxLength={240}
            onChange={(e) => setMsgText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleQuickSend();
              }
            }}
            placeholder={`Сказать на ${node.name}...`}
            className="flex-1 min-w-0 bg-black/60 border border-white/15 px-2 py-1 text-[11px] text-white outline-none focus:border-emerald-400/70"
          />
          <button
            type="button"
            onClick={handleQuickSend}
            disabled={!msgText.trim()}
            className="px-2 py-1 bg-emerald-600/80 hover:bg-emerald-500 disabled:opacity-40 text-white text-[10px] font-mono flex items-center gap-1 cursor-pointer"
            aria-label="Отправить"
          >
            <Send className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Bottom-right free resize handle */}
      <div
        className="absolute right-0 bottom-0 w-4 h-4 cursor-nwse-resize touch-none z-20 flex items-end justify-end p-0.5"
        onPointerDown={handleResizeStart}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        title="Потяните, чтобы изменить размер"
      >
        <span
          className="block w-2.5 h-2.5 border-r-2 border-b-2 border-white/65"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
