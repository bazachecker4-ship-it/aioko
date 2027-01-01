import { type MutableRefObject, useEffect, useRef } from "react";
import type { StreamFilterRenderState } from "../hooks/useStreamFilterWorkers";
import type { CompassSensorSnapshot } from "../hooks/useCompassAndSensors";
import type { StreamFilterId } from "../types";

interface StreamFilterOverlayProps {
  activeFilters: StreamFilterId[];
  renderState: StreamFilterRenderState;
  layerCanvasesRef: MutableRefObject<Partial<Record<StreamFilterId, HTMLCanvasElement>>>;
  subscribeLayerDraw: (cb: () => void) => () => void;
  compass: CompassSensorSnapshot;
  facingMode?: "environment" | "user";
  zoom?: number;
  offsetX?: number;
  compact?: boolean;
  onRequestOrientationPermission?: () => void;
}

const PROC_W = 224;
const PROC_H = 126;

/**
 * Renders off-thread Web Worker filter pixel buffers cleanly over any video stream
 * along with precision optical/EM reticles and live compass telemetry.
 */
export function StreamFilterOverlay({
  activeFilters,
  renderState,
  layerCanvasesRef,
  subscribeLayerDraw,
  compass,
  facingMode = "environment",
  zoom = 1,
  offsetX = 0,
  compact = false,
  onRequestOrientationPermission,
}: StreamFilterOverlayProps) {
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const mirror = facingMode === "user";

  // Repaint composite canvas immediately whenever any independent worker delivers a new overlay frame
  useEffect(() => {
    if (activeFilters.length === 0) return;

    const drawAllLayers = () => {
      const target = displayCanvasRef.current;
      if (!target) return;
      if (target.width !== PROC_W || target.height !== PROC_H) {
        target.width = PROC_W;
        target.height = PROC_H;
      }
      const ctx = target.getContext("2d");
      if (!ctx) return;
      ctx.clearRect(0, 0, PROC_W, PROC_H);

      ctx.save();
      ctx.globalCompositeOperation = "screen";
      for (const id of activeFilters) {
        if (id === "em-vision") continue;
        const layer = layerCanvasesRef.current[id];
        if (layer && layer.width > 0 && layer.height > 0) {
          ctx.drawImage(layer, 0, 0, PROC_W, PROC_H);
        }
      }
      ctx.restore();
    };

    drawAllLayers();
    return subscribeLayerDraw(drawAllLayers);
  }, [activeFilters, layerCanvasesRef, subscribeLayerDraw]);

  const hasObjects = activeFilters.includes("hidden-objects");
  const hasCameras = activeFilters.includes("hidden-cameras");
  const hasEm = activeFilters.includes("em-field");
  if (!hasObjects && !hasCameras && !hasEm) return null;

  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden z-[6]">
      {/* Off-thread worker pixel composite canvas aligned with video transform */}
      <canvas
        ref={displayCanvasRef}
        className="w-full h-full object-cover block opacity-90"
        style={{
          transform: `translate3d(${offsetX}px, 0, 0) scaleX(${
            (mirror ? -1 : 1) * zoom
          }) scaleY(${zoom})`,
        }}
        aria-hidden="true"
      />

      {/* Precision vector boxes / optical target reticles */}
      <div
        className="absolute inset-0"
        style={{
          transform: `translate3d(${offsetX}px, 0, 0) scale(${zoom})`,
        }}
      >
        {hasObjects &&
          renderState.hiddenObjects.map((obj, idx) => {
            const x = mirror ? 1 - obj.cx : obj.cx;
            return (
              <div
                key={`ho-${idx}`}
                className="absolute -translate-x-1/2 -translate-y-1/2 border border-cyan-400/75 bg-cyan-500/5"
                style={{
                  left: `${(x * 100).toFixed(1)}%`,
                  top: `${(obj.cy * 100).toFixed(1)}%`,
                  width: `${(obj.w * 100).toFixed(1)}%`,
                  height: `${(obj.h * 100).toFixed(1)}%`,
                }}
              >
                {!compact && (
                  <span className="absolute -top-3.5 left-0 text-[9px] font-mono tabular-nums text-cyan-300 bg-black/75 px-1 leading-tight whitespace-nowrap">
                    {obj.kind} {obj.score}%
                  </span>
                )}
              </div>
            );
          })}

        {hasCameras &&
          renderState.hiddenCameras.map((cam, idx) => {
            const x = mirror ? 1 - cam.cx : cam.cx;
            const isIr = cam.kind === "ИК-диод";
            const isOptic = cam.kind === "оптика";
            return (
              <div
                key={`hc-${idx}`}
                className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center"
                style={{
                  left: `${(x * 100).toFixed(1)}%`,
                  top: `${(cam.cy * 100).toFixed(1)}%`,
                }}
              >
                <div
                  className={`w-7 h-7 rounded-full border-2 flex items-center justify-center ${
                    isIr
                      ? "border-rose-400 shadow-[0_0_10px_rgba(251,113,133,0.7)]"
                      : isOptic
                        ? "border-amber-300 shadow-[0_0_10px_rgba(252,211,77,0.65)]"
                        : "border-cyan-300/80"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isIr
                        ? "bg-rose-400"
                        : isOptic
                          ? "bg-amber-300"
                          : "bg-cyan-300"
                    }`}
                  />
                </div>
                {!compact && (
                  <span
                    className={`mt-0.5 text-[9px] font-mono tabular-nums px-1 bg-black/80 whitespace-nowrap ${
                      isIr
                        ? "text-rose-300"
                        : isOptic
                          ? "text-amber-200"
                          : "text-cyan-200"
                    }`}
                  >
                    {cam.kind} {cam.confidence}%
                  </span>
                )}
              </div>
            );
          })}

        {hasEm && renderState.emPeak && renderState.emAnomalyPct >= 22 && (
          <div
            className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center"
            style={{
              left: `${((mirror ? 1 - renderState.emPeak.cx : renderState.emPeak.cx) * 100).toFixed(1)}%`,
              top: `${(renderState.emPeak.cy * 100).toFixed(1)}%`,
            }}
          >
            <div className="w-8 h-8 border border-dashed border-amber-400/80 rotate-45 flex items-center justify-center">
              <div className="w-2 h-2 bg-amber-400/90" />
            </div>
            {!compact && (
              <span className="mt-1 text-[9px] font-mono tabular-nums text-amber-200 bg-black/80 px-1 whitespace-nowrap">
                ЭМ пик {renderState.emAnomalyPct}%
              </span>
            )}
          </div>
        )}
      </div>

      {/* Compact tabular compass & active worker readouts (scientific precision strip) */}
      {!compact && (
        <div className="pointer-events-none absolute left-3 bottom-20 sm:bottom-16 z-[7] flex flex-col gap-1 max-w-[85vw]">
          <div className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-0.5 bg-neutral-950/82 border border-white/15 px-2.5 py-1 text-[10px] font-mono tabular-nums text-white/90">
            {compass.compassDeg !== null ? (
              <span className="text-cyan-300">
                компас {compass.compassDeg}° {compass.compassCardinal}
              </span>
            ) : compass.needsOrientationPermission &&
              onRequestOrientationPermission ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRequestOrientationPermission();
                }}
                className="pointer-events-auto text-amber-300 hover:text-amber-200 underline cursor-pointer"
              >
                вкл. компас
              </button>
            ) : (
              <span className="text-white/55">компас: ожидание</span>
            )}

            {hasObjects && (
              <span className="text-cyan-200">
                объекты: {renderState.hiddenObjects.length} (
                {renderState.workerComputeMs["hidden-objects"]}мс)
              </span>
            )}

            {hasCameras && (
              <span
                className={
                  renderState.hiddenCameras.length > 0
                    ? "text-amber-300 font-semibold"
                    : "text-white/80"
                }
              >
                камеры/ИК: {renderState.hiddenCameras.length} (
                {renderState.workerComputeMs["hidden-cameras"]}мс)
              </span>
            )}

            {hasEm && (
              <span
                className={
                  renderState.emAnomalyPct >= 55
                    ? "text-rose-300 font-semibold"
                    : renderState.emAnomalyPct >= 28
                      ? "text-amber-300"
                      : "text-violet-300"
                }
              >
                ЭМ: {renderState.emAnomalyPct}%
                {compass.magneticUt !== null
                  ? ` · ${compass.magneticUt} мкТл`
                  : ""}
                {" "}({renderState.workerComputeMs["em-field"]}мс)
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
