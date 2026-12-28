import type { RemoteTrackedEntity, SpatialPingEvent } from "../types";

interface RemoteStreamLabelsOverlayProps {
  entities: RemoteTrackedEntity[];
  isLiveStream?: boolean;
  p2pActive?: boolean;
  p2pLatencyMs?: number | null;
  spatialPings?: SpatialPingEvent[];
  compact?: boolean;
  showLabels?: boolean;
}

/**
 * Renders sleek 3D-perspective spatial labels (obsidian depth plaques + anchor dots)
 * synchronized with live video frames, plus directional edge indicators for off-screen
 * entities, WebRTC DataChannel P2P status, and collaborative spatial laser beacons.
 */
export function RemoteStreamLabelsOverlay({
  entities,
  isLiveStream = false,
  p2pActive = false,
  p2pLatencyMs = null,
  spatialPings = [],
  compact = false,
  showLabels = true,
}: RemoteStreamLabelsOverlayProps) {
  const visibleEntities = showLabels ? entities.slice(0, compact ? 5 : 8) : [];

  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden z-[6] hud-spatial-stage"
      aria-hidden="true"
    >
      {/* Live stream & P2P transport micro-indicator */}
      <div
        className={`absolute top-1 left-1 flex items-center gap-1 font-mono font-semibold leading-none px-1.5 py-0.5 hud-spatial-plate ${
          compact ? "text-[6.5px]" : "text-[8px]"
        }`}
      >
        <span
          className={`inline-block rounded-full ${
            p2pActive
              ? "bg-emerald-400 hud-live-pulse"
              : isLiveStream
                ? "bg-emerald-400 hud-live-pulse"
                : "bg-amber-400"
          }`}
          style={{ width: compact ? 4 : 5, height: compact ? 4 : 5 }}
        />
        <span>
          {p2pActive
            ? `P2P${typeof p2pLatencyMs === "number" ? ` ${p2pLatencyMs}мс` : ""}`
            : isLiveStream
              ? "LIVE"
              : "КАДР"}
        </span>
      </div>

      {/* Sleek 3D depth-projected spatial object markers & off-screen directional indicators */}
      {visibleEntities.map((ent, idx) => {
        const rawCx = ent.cx ?? 0.5;
        const rawCy = ent.cy ?? 0.5;
        const isOffScreen = rawCx < 0 || rawCx > 1 || rawCy < 0 || rawCy > 1;

        const cx = Math.max(0.04, Math.min(0.96, rawCx));
        const cy = Math.max(0.08, Math.min(0.92, rawCy));
        const leftPct = Math.round(cx * 100);
        const topPct = Math.round(cy * 100);

        const areaDepth = Math.min(
          1,
          Math.max(0.18, Math.sqrt(Math.max(0.01, (ent.w || 0.2) * (ent.h || 0.2))) * 2.1)
        );
        const zPx = Math.round((areaDepth - 0.45) * 90);
        const scale = Number((0.78 + areaDepth * 0.34).toFixed(2));
        const tiltY = Math.round((0.5 - cx) * 18);
        const tiltX = Math.round((cy - 0.5) * 12);
        const accentColor =
          ent.kind === "person"
            ? "#34d399"
            : ent.kind === "action"
              ? "#fbbf24"
              : "#38bdf8";
        const displayTitle = ent.matchedName || ent.label;

        // Determine edge direction arrow if out of frame
        let edgeArrow = "";
        if (rawCx < 0) edgeArrow = "←";
        else if (rawCx > 1) edgeArrow = "→";
        if (rawCy < 0) edgeArrow = edgeArrow ? `${edgeArrow}↑` : "↑";
        else if (rawCy > 1) edgeArrow = edgeArrow ? `${edgeArrow}↓` : "↓";

        return (
          <div
            key={`${ent.label}-${idx}`}
            className="absolute top-0 left-0 will-change-transform transition-all duration-150"
            style={{
              left: `${leftPct}%`,
              top: `${topPct}%`,
              transform: `translate3d(-50%, -50%, ${zPx}px) rotateX(${tiltX}deg) rotateY(${tiltY}deg) scale(${scale})`,
              opacity: isOffScreen ? 0.75 : Number((0.68 + areaDepth * 0.3).toFixed(2)),
              zIndex: isOffScreen ? 12 : 8 + Math.round(areaDepth * 10),
            }}
          >
            {/* Surface anchor node + thin vertical stem / direction pointer */}
            <div className="relative flex flex-col items-center">
              <div
                className={`hud-spatial-plate flex items-stretch overflow-hidden px-1.5 py-0.5 mb-1.5 ${
                  isOffScreen ? "border-amber-400/80 bg-amber-950/90" : ""
                }`}
              >
                <span
                  className="w-[2px] shrink-0 mr-1"
                  style={{ backgroundColor: isOffScreen ? "#fbbf24" : accentColor }}
                />
                <div className="flex flex-col leading-none whitespace-nowrap">
                  <span
                    className={`font-sans font-bold text-white flex items-center gap-1 ${
                      compact ? "text-[7px]" : "text-[9px]"
                    }`}
                  >
                    {edgeArrow && (
                      <span className="font-mono font-extrabold text-amber-300">
                        {edgeArrow}
                      </span>
                    )}
                    <span>{displayTitle}</span>
                  </span>
                  {!compact && ent.action && (
                    <span className="font-mono text-[7px] text-white/75 mt-[1px]">
                      {ent.action}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center">
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full border border-black/80"
                  style={{ backgroundColor: isOffScreen ? "#fbbf24" : accentColor }}
                />
              </div>
            </div>
          </div>
        );
      })}

      {/* Collaborative real-time spatial laser/beacon pings */}
      {spatialPings.map((ping) => {
        const leftPct = Math.max(4, Math.min(96, ping.x * 100));
        const topPct = Math.max(6, Math.min(94, ping.y * 100));
        return (
          <div
            key={ping.id}
            className="absolute pointer-events-none transform -translate-x-1/2 -translate-y-1/2 flex flex-col items-center z-20"
            style={{ left: `${leftPct}%`, top: `${topPct}%` }}
          >
            <div className="relative flex items-center justify-center">
              <span className="w-6 h-6 rounded-full border-2 border-emerald-400 animate-ping opacity-85" />
              <span className="absolute w-2.5 h-2.5 rounded-full bg-emerald-400" />
            </div>
            <span
              className={`mt-0.5 px-1.5 py-0.5 hud-spatial-plate font-mono font-bold text-emerald-300 whitespace-nowrap ${
                compact ? "text-[6.5px]" : "text-[8px]"
              }`}
            >
              {ping.peerName}: {ping.label || "цель"}
            </span>
          </div>
        );
      })}
    </div>
  );
}
