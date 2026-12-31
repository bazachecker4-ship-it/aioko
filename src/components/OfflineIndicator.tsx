import React from "react";
import { UploadCloud, WifiOff } from "lucide-react";

interface OfflineIndicatorProps {
  isOnline: boolean;
  outboxCount: number;
  compact?: boolean;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({
  isOnline,
  outboxCount,
  compact = false,
}) => {
  if (isOnline && outboxCount === 0) return null;

  return (
    <div
      className={`pointer-events-none flex items-center gap-1.5 font-mono text-[11px] tabular-nums ${
        compact ? "" : "hud-text-strong"
      }`}
      aria-live="polite"
    >
      {!isOnline ? (
        <>
          <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-400 hud-icon" />
          <span className="text-amber-200 hud-text">
            Офлайн{outboxCount > 0 ? ` · очередь ${outboxCount}` : ""}
          </span>
        </>
      ) : (
        <>
          <UploadCloud className="h-3.5 w-3.5 shrink-0 text-emerald-400 hud-icon" />
          <span className="text-emerald-200 hud-text">Синхронизация · {outboxCount}</span>
        </>
      )}
    </div>
  );
};
