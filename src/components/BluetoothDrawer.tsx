import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Battery,
  Bluetooth,
  BluetoothConnected,
  BluetoothOff,
  Compass,
  Headphones,
  HeartPulse,
  Mic,
  RefreshCw,
  Ruler,
  Send,
  Thermometer,
  Trash2,
  X,
} from "lucide-react";
import type {
  AudioDeviceOption,
  ConnectedBluetoothDevice,
} from "../types";

interface BluetoothDrawerProps {
  isOpen: boolean;
  isBleSupported: boolean;
  isBlePolicyBlocked?: boolean;
  isBleAvailable?: boolean | null;
  devices: ConnectedBluetoothDevice[];
  isScanning: boolean;
  lastError: string | null;
  audioInputs: AudioDeviceOption[];
  audioOutputs: AudioDeviceOption[];
  audioLabelsHidden?: boolean;
  selectedAudioInputId: string;
  selectedAudioOutputId: string;
  spatialContextSummary: string;
  onConnectBle: () => void;
  onReconnectBle: (deviceId: string) => void;
  onDisconnectBle: (deviceId: string) => void;
  onSendUart: (deviceId: string, command: string) => Promise<boolean>;
  onSelectAudioInput: (deviceId: string) => void;
  onSelectAudioOutput: (deviceId: string) => void;
  onRefreshAudio: () => void;
  onRequestAudioLabels?: () => void;
  onClose: () => void;
}

const STATUS_LABELS: Record<ConnectedBluetoothDevice["status"], string> = {
  connecting: "подключение",
  connected: "подключено",
  reconnecting: "переподключение",
  disconnected: "отключено",
};

export function BluetoothDrawer({
  isOpen,
  isBleSupported,
  isBlePolicyBlocked = false,
  isBleAvailable = null,
  devices,
  isScanning,
  lastError,
  audioInputs,
  audioOutputs,
  audioLabelsHidden = false,
  selectedAudioInputId,
  selectedAudioOutputId,
  spatialContextSummary,
  onConnectBle,
  onReconnectBle,
  onDisconnectBle,
  onSendUart,
  onSelectAudioInput,
  onSelectAudioOutput,
  onRefreshAudio,
  onRequestAudioLabels,
  onClose,
}: BluetoothDrawerProps) {
  const [uartDrafts, setUartDrafts] = useState<Record<string, string>>({});
  const onRefreshAudioRef = useRef(onRefreshAudio);
  onRefreshAudioRef.current = onRefreshAudio;

  useEffect(() => {
    if (isOpen) {
      onRefreshAudioRef.current();
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const connectedCount = devices.filter((d) => d.status === "connected").length;

  const handleSendCommand = async (deviceId: string) => {
    const cmd = (uartDrafts[deviceId] || "").trim();
    if (!cmd) return;
    const ok = await onSendUart(deviceId, cmd);
    if (ok) {
      setUartDrafts((prev) => ({ ...prev, [deviceId]: "" }));
    }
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
        aria-label="Bluetooth-устройства и сенсоры"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
          <div className="flex items-center gap-2">
            {connectedCount > 0 ? (
              <BluetoothConnected className="w-4 h-4 text-emerald-400" />
            ) : (
              <Bluetooth className="w-4 h-4 text-white/80" />
            )}
            <h2 className="text-sm font-semibold tracking-tight">
              Bluetooth-устройства и сенсоры
            </h2>
            {connectedCount > 0 && (
              <span className="text-[10px] font-mono text-emerald-400 tabular-nums">
                {connectedCount} акт.
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[40px] min-h-[40px] -mr-2 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
            aria-label="Закрыть Bluetooth"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* BLE Pairing Action */}
        <div className="flex flex-col gap-2.5 text-xs">
          {!isBleSupported ? (
            <div className="flex items-start gap-2 border border-amber-500/30 bg-amber-950/25 p-2.5 text-[11px] text-amber-200/90 leading-snug">
              <BluetoothOff className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
              <span>
                Web Bluetooth не поддерживается в этом браузере. Для BLE-сенсоров используйте Chrome, Edge или Android; Bluetooth-гарнитуры и микрофоны можно выбрать ниже.
              </span>
            </div>
          ) : isBlePolicyBlocked ? (
            <div className="flex items-start gap-2 border border-amber-500/35 bg-amber-950/30 p-2.5 text-[11px] text-amber-200 leading-snug">
              <BluetoothOff className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
              <span>
                В текущем встроенном окне Web Bluetooth заблокирован политикой безопасности (Permissions Policy). Откройте приложение в отдельной вкладке браузера Chrome/Edge или на Android по HTTPS.
              </span>
            </div>
          ) : (
            <button
              type="button"
              disabled={isScanning || isBleAvailable === false}
              onClick={onConnectBle}
              className="w-full py-2.5 px-3 bg-white/10 hover:bg-white/18 disabled:opacity-50 border border-white/25 text-white font-mono text-[11px] font-semibold tracking-wide flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <Bluetooth className={`w-3.5 h-3.5 ${isScanning ? "animate-pulse" : ""}`} />
              <span>
                {isBleAvailable === false
                  ? "Bluetooth-адаптер выключен"
                  : isScanning
                    ? "Поиск Bluetooth-устройств..."
                    : "Подключить Bluetooth-устройство (BLE)"}
              </span>
            </button>
          )}

          <p className="text-[11px] text-white/55 leading-snug">
            Поддерживаются реальные BLE-сенсоры: дальномеры ToF/LiDAR и трекеры головы (Nordic UART), датчики пульса, температуры/влажности/давления и заряд умных очков или контроллеров.
          </p>

          {lastError && (
            <div className="border border-rose-500/35 bg-rose-950/30 px-2.5 py-2 text-[11px] text-rose-200">
              {lastError}
            </div>
          )}
        </div>

        {/* Connected BLE Peripherals List */}
        {devices.length > 0 && (
          <div className="flex flex-col gap-2 pt-2.5 border-t border-white/10 text-xs">
            <span className="text-[11px] text-white/70 font-medium">
              Сопряжённые BLE-устройства ({devices.length})
            </span>

            {devices.map((dev) => {
              const t = dev.telemetry;
              const isConnected = dev.status === "connected";
              return (
                <div
                  key={dev.id}
                  className="border border-white/12 bg-white/[0.03] p-3 flex flex-col gap-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                            isConnected
                              ? "bg-emerald-400"
                              : dev.status === "reconnecting" || dev.status === "connecting"
                                ? "bg-amber-400 animate-pulse"
                                : "bg-rose-400"
                          }`}
                        />
                        <span className="font-semibold text-white truncate">
                          {dev.name}
                        </span>
                      </div>
                      <div className="text-[10px] font-mono text-white/50 mt-0.5">
                        {STATUS_LABELS[dev.status]}
                        {t.manufacturer || t.model
                          ? ` · ${[t.manufacturer, t.model].filter(Boolean).join(" ")}`
                          : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {!isConnected && dev.status !== "connecting" && (
                        <button
                          type="button"
                          onClick={() => onReconnectBle(dev.id)}
                          className="p-1.5 border border-white/15 text-white/70 hover:text-white cursor-pointer"
                          title="Переподключить"
                          aria-label="Переподключить устройство"
                        >
                          <RefreshCw className="w-3 h-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onDisconnectBle(dev.id)}
                        className="p-1.5 border border-white/15 text-white/60 hover:text-rose-300 cursor-pointer"
                        title="Отключить"
                        aria-label="Отключить устройство"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>

                  {/* Live real GATT telemetry metrics */}
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-[10.5px] font-mono text-white/85">
                    {t.batteryPct !== null && (
                      <span className="inline-flex items-center gap-1">
                        <Battery className="w-3 h-3 text-emerald-400" />
                        {t.batteryPct}%
                      </span>
                    )}
                    {t.distanceM !== null && (
                      <span
                        className={`inline-flex items-center gap-1 ${
                          t.obstacleAlert ? "text-amber-300 font-bold" : "text-sky-300"
                        }`}
                      >
                        <Ruler className="w-3 h-3" />
                        {t.distanceM}м
                      </span>
                    )}
                    {t.obstacleAlert && (
                      <span className="inline-flex items-center gap-1 text-amber-300 font-semibold">
                        <AlertTriangle className="w-3 h-3" />
                        препятствие
                      </span>
                    )}
                    {t.headingDeg !== null && (
                      <span className="inline-flex items-center gap-1 text-sky-300">
                        <Compass className="w-3 h-3" />
                        {t.headingDeg}°
                        {t.pitchDeg !== null ? ` / ${t.pitchDeg}°` : ""}
                      </span>
                    )}
                    {t.heartRateBpm !== null && (
                      <span className="inline-flex items-center gap-1 text-rose-300">
                        <HeartPulse className="w-3 h-3" />
                        {t.heartRateBpm} уд/мин
                      </span>
                    )}
                    {t.temperatureC !== null && (
                      <span className="inline-flex items-center gap-1 text-amber-200">
                        <Thermometer className="w-3 h-3" />
                        {t.temperatureC}°C
                        {t.humidityPct !== null ? ` · ${t.humidityPct}%` : ""}
                        {t.pressureHpa !== null ? ` · ${t.pressureHpa}гПа` : ""}
                      </span>
                    )}
                  </div>

                  {t.lastUartText && (
                    <div className="text-[10px] font-mono text-white/60 bg-black/50 border border-white/10 px-2 py-1 truncate">
                      {t.lastUartText}
                    </div>
                  )}

                  {dev.services.length > 0 && (
                    <div className="text-[9.5px] font-mono text-white/45 leading-relaxed">
                      Сервисы: {dev.services.slice(0, 6).join(", ")}
                    </div>
                  )}

                  {dev.error && (
                    <div className="text-[10px] text-rose-300">{dev.error}</div>
                  )}

                  {/* Optional UART command sender for smart-glasses / ESP32 sensors */}
                  {dev.hasUartWrite && isConnected && (
                    <div className="flex items-center gap-1.5 pt-1">
                      <input
                        type="text"
                        value={uartDrafts[dev.id] || ""}
                        onChange={(e) =>
                          setUartDrafts((prev) => ({
                            ...prev,
                            [dev.id]: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            void handleSendCommand(dev.id);
                          }
                        }}
                        placeholder="Команда BLE (например: CAL, PING)"
                        className="flex-1 bg-black/60 border border-white/15 px-2 py-1 text-[10.5px] font-mono text-white outline-none focus:border-white/45"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSendCommand(dev.id)}
                        className="px-2 py-1 border border-white/20 text-white/85 hover:text-white cursor-pointer"
                        title="Отправить команду"
                        aria-label="Отправить BLE-команду"
                      >
                        <Send className="w-3 h-3" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Bluetooth / External Headset Audio Routing */}
        <div className="flex flex-col gap-2.5 pt-2.5 border-t border-white/10 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-white/75 font-medium flex items-center gap-1.5">
              <Headphones className="w-3.5 h-3.5" />
              Гарнитура, очки и микрофон (аудио)
            </span>
            <div className="flex items-center gap-2">
              {audioLabelsHidden && onRequestAudioLabels && (
                <button
                  type="button"
                  onClick={onRequestAudioLabels}
                  className="text-[10px] font-mono text-sky-300 hover:text-sky-200 underline underline-offset-2 cursor-pointer"
                >
                  Показать имена
                </button>
              )}
              <button
                type="button"
                onClick={onRefreshAudio}
                className="text-[10px] font-mono text-white/60 hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Обновить</span>
              </button>
            </div>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] text-white/55 flex items-center gap-1">
              <Mic className="w-3 h-3" />
              Микрофон для голоса
            </span>
            <select
              value={selectedAudioInputId}
              onChange={(e) => onSelectAudioInput(e.target.value)}
              className="bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/45"
            >
              <option value="" className="bg-neutral-950">
                По умолчанию (система)
              </option>
              {audioInputs.map((opt) => (
                <option
                  key={opt.deviceId}
                  value={opt.deviceId}
                  className="bg-neutral-950"
                >
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[10.5px] text-white/55 flex items-center gap-1">
              <Headphones className="w-3 h-3" />
              Наушники / динамик очков
            </span>
            <select
              value={selectedAudioOutputId}
              onChange={(e) => onSelectAudioOutput(e.target.value)}
              className="bg-white/5 border border-white/15 px-2.5 py-1.5 text-xs text-white outline-none focus:border-white/45"
            >
              <option value="" className="bg-neutral-950">
                По умолчанию (система)
              </option>
              {audioOutputs.map((opt) => (
                <option
                  key={opt.deviceId}
                  value={opt.deviceId}
                  className="bg-neutral-950"
                >
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Live Spatial AI Context Preview */}
        {spatialContextSummary && (
          <div className="border border-white/10 bg-black/50 p-2 text-[10px] font-mono text-white/65 whitespace-pre-wrap leading-relaxed">
            {spatialContextSummary}
          </div>
        )}
      </div>
    </div>
  );
}
