import type { MutableRefObject } from "react";
import { Bluetooth, Camera, Compass, Radio, Wifi } from "lucide-react";
import type { CompassSensorSnapshot } from "../hooks/useCompassAndSensors";
import type {
  ConnectedBluetoothDevice,
  LiveConnectionState,
  MeshNodeTelemetry,
} from "../types";

export interface CustomStreamItem {
  id: string;
  name: string;
  url: string;
  kind?: string;
}

interface SensorOnlyViewportProps {
  compass: CompassSensorSnapshot;
  bluetoothDevices: ConnectedBluetoothDevice[];
  externalNodes: MeshNodeTelemetry[];
  customStreams?: CustomStreamItem[];
  audioLevel: number;
  waveformSamplesRef: MutableRefObject<Float32Array>;
  liveState: LiveConnectionState;
  onEnableVideo: () => void;
}

export function SensorOnlyViewport({
  compass,
  bluetoothDevices,
  externalNodes,
  customStreams = [],
  audioLevel,
  liveState,
  onEnableVideo,
}: SensorOnlyViewportProps) {
  const connectedBt = bluetoothDevices.filter((d) => d.status === "connected");
  const isLive = liveState === "listening" || liveState === "speaking";
  const ringScale = isLive ? 1 + Math.min(0.28, audioLevel * 0.45) : 1;

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#05070a] text-slate-100 select-none">
      {/* Subtle architectural hairlines and radial vignette */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(circle at 50% 48%, rgba(16, 185, 129, 0.08) 0%, rgba(5, 7, 10, 0.96) 62%, #020305 100%)",
        }}
        aria-hidden="true"
      />
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.06]"
        style={{
          backgroundImage:
            "linear-gradient(to right, #94a3b8 1px, transparent 1px), linear-gradient(to bottom, #94a3b8 1px, transparent 1px)",
          backgroundSize: "48px 48px",
        }}
        aria-hidden="true"
      />

      {/* Center minimalist compass & audio pulse ring */}
      <div className="absolute inset-0 flex flex-col items-center justify-center px-6">
        <div
          className="relative flex h-44 w-44 items-center justify-center rounded-full border border-white/10 transition-transform duration-150 sm:h-52 sm:w-52"
          style={{ transform: `scale(${ringScale.toFixed(3)})` }}
        >
          <div className="absolute inset-3 rounded-full border border-emerald-400/20" />
          <div className="flex flex-col items-center gap-1 text-center font-mono">
            <Compass className="h-5 w-5 text-emerald-400/80" aria-hidden="true" />
            <span className="text-2xl font-semibold tracking-tight text-white tabular-nums">
              {compass.compassDeg !== null
                ? `${Math.round(compass.compassDeg)}°`
                : "—"}
            </span>
            <span className="text-[11px] uppercase tracking-[0.22em] text-emerald-300/80">
              {compass.compassCardinal || "—"}
            </span>
            {compass.magneticUt !== null && (
              <span className="mt-0.5 text-[10px] text-slate-400 tabular-nums">
                {compass.magneticUt.toFixed(1)} мкТл
                {compass.magneticDeltaUt !== null
                  ? ` (${compass.magneticDeltaUt >= 0 ? "+" : ""}${compass.magneticDeltaUt.toFixed(1)})`
                  : ""}
              </span>
            )}
          </div>
        </div>

        {/* Live telemetry summary row (real sensor data only) */}
        <div className="mt-7 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 font-mono text-[11px] text-slate-300/90">
          <div className="flex items-center gap-1.5">
            <Radio className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>
              {liveState === "speaking"
                ? "ассистент говорит"
                : liveState === "listening"
                  ? "микрофон активен"
                  : liveState === "connecting"
                    ? "подключение"
                    : "режим датчиков"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <Wifi className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
            <span className="tabular-nums">узлы: {externalNodes.length}</span>
          </div>

          <div className="flex items-center gap-1.5">
            <Bluetooth className="h-3.5 w-3.5 text-sky-300" aria-hidden="true" />
            <span className="tabular-nums">BLE: {connectedBt.length}</span>
          </div>
        </div>

        {/* Connected external hardware / nodes readout */}
        {(connectedBt.length > 0 ||
          externalNodes.length > 0 ||
          customStreams.length > 0) && (
          <div className="mt-5 flex max-w-md flex-wrap items-center justify-center gap-x-4 gap-y-1.5 font-mono text-[10px] text-slate-400">
            {connectedBt.slice(0, 4).map((dev) => {
              const parts: string[] = [dev.name];
              if (dev.telemetry.distanceM !== null) {
                parts.push(`${dev.telemetry.distanceM.toFixed(1)}м`);
              }
              if (dev.telemetry.temperatureC !== null) {
                parts.push(`${dev.telemetry.temperatureC.toFixed(1)}°C`);
              }
              if (dev.telemetry.batteryPct !== null) {
                parts.push(`${dev.telemetry.batteryPct}%`);
              }
              return (
                <span key={dev.id} className="text-sky-300/90 tabular-nums">
                  {parts.join(" · ")}
                </span>
              );
            })}
            {externalNodes.slice(0, 4).map((node) => (
              <span key={node.nodeId} className="text-emerald-300/90">
                {node.name}
                {node.scene ? `: ${node.scene}` : ""}
              </span>
            ))}
            {customStreams.slice(0, 4).map((s) => (
              <span key={s.id} className="text-amber-300/90">
                {s.name}
              </span>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={onEnableVideo}
          className="pointer-events-auto mt-8 inline-flex min-h-[40px] cursor-pointer items-center gap-2 border border-white/20 bg-white/5 px-4 py-2 font-mono text-[11px] font-medium tracking-wider text-white transition-colors hover:border-emerald-400/50 hover:bg-emerald-500/15"
        >
          <Camera className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
          <span>Включить камеру</span>
        </button>
      </div>
    </div>
  );
}
