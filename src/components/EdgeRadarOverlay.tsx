import type { MeshNodeTelemetry } from "../types";

interface EdgeRadarOverlayProps {
  nodes: MeshNodeTelemetry[];
  viewerBearingDeg: number;
  eyeOffsetPx?: number;
  isStereo?: boolean;
  darkSurface?: boolean;
  enabled: boolean;
  onSelectNode?: (node: MeshNodeTelemetry) => void;
}

function normalizeDeg(deg: number): number {
  let d = ((deg + 180) % 360 + 360) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function summarizeNodeCue(node: MeshNodeTelemetry): {
  text: string;
  hasPerson: boolean;
} {
  const person = node.entities.find(
    (e) => e.kind === "person" || Boolean(e.matchedName)
  );
  if (person) {
    const label = person.matchedName || person.label;
    const extra = person.action || person.distance || "";
    return {
      text: `${node.name} · ${label}${extra ? ` (${extra})` : ""}`,
      hasPerson: true,
    };
  }
  const firstObj = node.entities[0];
  if (firstObj) {
    const extra = firstObj.action || firstObj.distance || "";
    return {
      text: `${node.name} · ${firstObj.label}${extra ? ` ${extra}` : ""}`,
      hasPerson: false,
    };
  }
  return {
    text: node.scene ? `${node.name} · ${node.scene}` : `${node.name} · на связи`,
    hasPerson: false,
  };
}

export function EdgeRadarOverlay({
  nodes,
  viewerBearingDeg,
  eyeOffsetPx = 0,
  isStereo = false,
  darkSurface = false,
  enabled,
  onSelectNode,
}: EdgeRadarOverlayProps) {
  if (!enabled || nodes.length === 0) return null;

  const leftCues: Array<{ node: MeshNodeTelemetry; delta: number; text: string; hasPerson: boolean }> = [];
  const rightCues: Array<{ node: MeshNodeTelemetry; delta: number; text: string; hasPerson: boolean }> = [];
  const backCues: Array<{ node: MeshNodeTelemetry; delta: number; text: string; hasPerson: boolean }> = [];
  const frontCues: Array<{ node: MeshNodeTelemetry; delta: number; text: string; hasPerson: boolean }> = [];

  for (const node of nodes.slice(0, 8)) {
    const delta = normalizeDeg(node.bearingDeg - viewerBearingDeg);
    const { text, hasPerson } = summarizeNodeCue(node);
    const abs = Math.abs(delta);
    if (abs <= 26) {
      frontCues.push({ node, delta, text, hasPerson });
    } else if (abs >= 136) {
      backCues.push({ node, delta, text, hasPerson });
    } else if (delta < 0) {
      leftCues.push({ node, delta, text, hasPerson });
    } else {
      rightCues.push({ node, delta, text, hasPerson });
    }
  }

  const baseTextCls = isStereo ? "text-[7.5px] max-w-[140px]" : "text-[10px] max-w-[230px]";
  const haloCls = darkSurface ? "" : "hud-label-ink";
  const personCls = darkSurface ? "text-emerald-300" : "text-emerald-950";
  const defaultCls = darkSurface ? "text-white" : "text-zinc-950";

  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{ transform: `translate3d(${eyeOffsetPx}px, 0, 0)` }}
      aria-hidden={isStereo ? "true" : undefined}
    >
      {/* Left off-FOV radar column */}
      {leftCues.length > 0 && (
        <div
          className={`absolute top-1/2 -translate-y-1/2 flex flex-col gap-1.5 items-start ${
            isStereo ? "left-3" : "left-2.5"
          }`}
        >
          {leftCues.slice(0, 4).map((c) => (
            <button
              key={c.node.nodeId}
              type="button"
              onClick={(e) => {
                if (!onSelectNode) return;
                e.stopPropagation();
                onSelectNode(c.node);
              }}
              className={`flex items-center gap-1 font-mono font-semibold truncate ${haloCls} ${baseTextCls} ${
                c.hasPerson ? personCls : defaultCls
              } ${onSelectNode ? "pointer-events-auto cursor-pointer hover:opacity-75" : ""}`}
            >
              <span aria-hidden="true" className="shrink-0">
                ◀
              </span>
              <span className="truncate">{c.text}</span>
            </button>
          ))}
        </div>
      )}

      {/* Right off-FOV radar column */}
      {rightCues.length > 0 && (
        <div
          className={`absolute top-1/2 -translate-y-1/2 flex flex-col gap-1.5 items-end ${
            isStereo ? "right-3" : "right-2.5"
          }`}
        >
          {rightCues.slice(0, 4).map((c) => (
            <button
              key={c.node.nodeId}
              type="button"
              onClick={(e) => {
                if (!onSelectNode) return;
                e.stopPropagation();
                onSelectNode(c.node);
              }}
              className={`flex items-center gap-1 font-mono font-semibold truncate ${haloCls} ${baseTextCls} ${
                c.hasPerson ? personCls : defaultCls
              } ${onSelectNode ? "pointer-events-auto cursor-pointer hover:opacity-75" : ""}`}
            >
              <span className="truncate">{c.text}</span>
              <span aria-hidden="true" className="shrink-0">
                ▶
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Ahead / Remote Overlap Indicator near top-center (shows all auto-joined peers) */}
      {frontCues.length > 0 && (
        <div
          className={`absolute left-1/2 -translate-x-1/2 flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 max-w-[90%] ${
            isStereo ? "top-10" : "top-[74px]"
          }`}
        >
          {frontCues.slice(0, 6).map((c) => (
            <button
              key={c.node.nodeId}
              type="button"
              onClick={(e) => {
                if (!onSelectNode) return;
                e.stopPropagation();
                onSelectNode(c.node);
              }}
              className={`flex items-center gap-1 font-mono font-semibold truncate ${haloCls} ${baseTextCls} ${
                c.hasPerson ? personCls : defaultCls
              } ${onSelectNode ? "pointer-events-auto cursor-pointer hover:opacity-75" : ""}`}
            >
              <span aria-hidden="true">▲</span>
              <span className="truncate">{c.text}</span>
            </button>
          ))}
        </div>
      )}

      {/* Behind-the-back 180° radar indicator near lower edge */}
      {backCues.length > 0 && (
        <div
          className={`absolute left-1/2 -translate-x-1/2 flex flex-wrap items-center justify-center gap-x-3 gap-y-0.5 max-w-[90%] ${
            isStereo ? "bottom-11" : "bottom-14"
          }`}
        >
          {backCues.slice(0, 4).map((c) => (
            <button
              key={c.node.nodeId}
              type="button"
              onClick={(e) => {
                if (!onSelectNode) return;
                e.stopPropagation();
                onSelectNode(c.node);
              }}
              className={`flex items-center gap-1 font-mono font-semibold truncate ${haloCls} ${baseTextCls} ${
                c.hasPerson ? personCls : defaultCls
              } ${onSelectNode ? "pointer-events-auto cursor-pointer hover:opacity-75" : ""}`}
            >
              <span aria-hidden="true">▼</span>
              <span className="truncate">{c.text}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
