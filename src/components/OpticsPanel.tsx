import { X } from "lucide-react";
import type { AssistantSettings, VisionResolution, VoiceName } from "../types";

interface OpticsPanelProps {
  isOpen: boolean;
  settings: AssistantSettings;
  onChange: (patch: Partial<AssistantSettings>) => void;
  onClose: () => void;
}

const VOICES: Array<{ id: VoiceName; label: string }> = [
  { id: "Zephyr", label: "Zephyr" },
  { id: "Kore", label: "Kore" },
  { id: "Puck", label: "Puck" },
  { id: "Charon", label: "Charon" },
  { id: "Fenrir", label: "Fenrir" },
];

const RES_PRESETS: Array<{ value: VisionResolution; label: string; hint: string }> = [
  { value: 256, label: "256px", hint: "турбо" },
  { value: 320, label: "320px", hint: "быстро" },
  { value: 512, label: "512px", hint: "чётко" },
];

export function OpticsPanel({
  isOpen,
  settings,
  onChange,
  onClose,
}: OpticsPanelProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm bg-neutral-950/92 text-white border border-white/12 p-5 flex flex-col gap-4 hud-safe-bottom max-h-[90dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Настройки оптики и голоса"
      >
        <div className="flex items-center justify-between border-b border-white/10 pb-2.5">
          <h2 className="text-sm font-semibold tracking-tight">
            Оптика, видео и голос
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-w-[40px] min-h-[40px] -mr-2 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
            aria-label="Закрыть настройки"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Display toggles */}
        <div className="flex flex-col gap-2 text-xs">
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Режим Cardboard (стерео SBS)</span>
            <input
              type="checkbox"
              checked={settings.cardboardMode}
              onChange={(e) => onChange({ cardboardMode: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Полное погружение (скрыть кнопки и HUD)</span>
            <input
              type="checkbox"
              checked={settings.immersionMode}
              onChange={(e) => onChange({ immersionMode: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Радар камер за пределами кадра</span>
            <input
              type="checkbox"
              checked={settings.showEdgeRadar}
              onChange={(e) => onChange({ showEdgeRadar: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Транскрипция речи</span>
            <input
              type="checkbox"
              checked={settings.showSubtitles}
              onChange={(e) => onChange({ showSubtitles: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Показывать FPS и отклик</span>
            <input
              type="checkbox"
              checked={settings.showMetrics}
              onChange={(e) => onChange({ showMetrics: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Голосовое приветствие</span>
            <input
              type="checkbox"
              checked={settings.autoGreeting}
              onChange={(e) => onChange({ autoGreeting: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Прицел по центру</span>
            <input
              type="checkbox"
              checked={settings.showReticle}
              onChange={(e) => onChange({ showReticle: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Метки объектов и описание кадра</span>
            <input
              type="checkbox"
              checked={settings.showSpatialLabels}
              onChange={(e) => onChange({ showSpatialLabels: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Голосовые заметки в комнате</span>
            <input
              type="checkbox"
              checked={settings.showRoomPins}
              onChange={(e) => onChange({ showRoomPins: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
          <label className="flex items-center justify-between py-1 cursor-pointer">
            <span className="text-white/80">Управление взглядом (прицел)</span>
            <input
              type="checkbox"
              checked={settings.gazeInteract}
              onChange={(e) => onChange({ gazeInteract: e.target.checked })}
              className="accent-white w-4 h-4"
            />
          </label>
        </div>

        {/* Low-res video recognition preset */}
        <div className="flex flex-col gap-2 pt-2 border-t border-white/10">
          <span className="text-xs text-white/70">
            Разрешение для видеораспознания (меньше — быстрее отклик)
          </span>
          <div className="grid grid-cols-3 gap-2">
            {RES_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                onClick={() => onChange({ visionResolution: preset.value })}
                className={`px-2 py-2 text-[11px] font-mono border transition-colors cursor-pointer flex flex-col items-center ${
                  settings.visionResolution === preset.value
                    ? "border-white text-white bg-white/10"
                    : "border-white/15 text-white/55 hover:text-white/90"
                }`}
              >
                <span className="tabular-nums">{preset.label}</span>
                <span className="text-[9px] opacity-65">{preset.hint}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Cardboard sliders */}
        <div className="flex flex-col gap-3 pt-2 border-t border-white/10 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-xs text-white/80 font-medium">VR Режим (Pico / Quest)</span>
            <button
              type="button"
              onClick={() =>
                onChange({
                  cardboardMode: true,
                  immersionMode: true,
                  cardboardEyeGapPx: 8,
                  cardboardImmersion: 85,
                  eyeSeparationPx: 4,
                  lensDistortion: 0.2,
                  stereoDepthScale: 1.35,
                  hudConvergencePx: 8,
                })
              }
              className="px-2.5 py-1 text-[11px] font-mono bg-white/15 hover:bg-white/25 border border-white/30 text-white transition-colors cursor-pointer"
            >
              Включить VR (Pico)
            </button>
          </div>
          <p className="text-[11px] text-white/55 leading-snug">
            Можно настраивать здесь, голосом («Око, раздвинь глаза / усиль погружение») или удалённо через сеть девайсов.
          </p>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/75 font-medium">
              <span>Расстояние между глаз (разнос окон)</span>
              <span className="font-mono tabular-nums text-white/95">
                {settings.cardboardEyeGapPx}px
              </span>
            </span>
            <input
              type="range"
              min={0}
              max={140}
              step={2}
              value={settings.cardboardEyeGapPx}
              onChange={(e) =>
                onChange({ cardboardEyeGapPx: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Смещение центров (IPD)</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.eyeSeparationPx > 0 ? "+" : ""}
                {settings.eyeSeparationPx}px
              </span>
            </span>
            <input
              type="range"
              min={-48}
              max={48}
              step={1}
              value={settings.eyeSeparationPx}
              onChange={(e) =>
                onChange({ eyeSeparationPx: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/75 font-medium">
              <span>Эффект погружения (Cardboard)</span>
              <span className="font-mono tabular-nums text-white/95">
                {settings.cardboardImmersion}%
              </span>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={settings.cardboardImmersion}
              onChange={(e) =>
                onChange({ cardboardImmersion: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Глубина HUD (конвергенция)</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.hudConvergencePx}px
              </span>
            </span>
            <input
              type="range"
              min={-24}
              max={32}
              step={1}
              value={settings.hudConvergencePx}
              onChange={(e) =>
                onChange({ hudConvergencePx: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Масштаб линз</span>
              <span className="font-mono tabular-nums text-white/90">
                {Math.round(settings.lensZoom * 100)}%
              </span>
            </span>
            <input
              type="range"
              min={0.85}
              max={1.25}
              step={0.01}
              value={settings.lensZoom}
              onChange={(e) => onChange({ lensZoom: Number(e.target.value) })}
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1 pt-2 border-t border-white/10">
            <span className="flex justify-between text-white/70">
              <span>Угол пола (калибровка плоскости)</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.floorTiltOffsetDeg > 0 ? "+" : ""}
                {settings.floorTiltOffsetDeg}°
              </span>
            </span>
            <input
              type="range"
              min={-25}
              max={25}
              step={1}
              value={settings.floorTiltOffsetDeg}
              onChange={(e) =>
                onChange({ floorTiltOffsetDeg: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Крен горизонта</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.horizonRollOffsetDeg > 0 ? "+" : ""}
                {settings.horizonRollOffsetDeg}°
              </span>
            </span>
            <input
              type="range"
              min={-15}
              max={15}
              step={0.5}
              value={settings.horizonRollOffsetDeg}
              onChange={(e) =>
                onChange({ horizonRollOffsetDeg: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Глубина 3D (Cardboard стерео)</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.stereoDepthScale.toFixed(1)}×
              </span>
            </span>
            <input
              type="range"
              min={0.4}
              max={2}
              step={0.1}
              value={settings.stereoDepthScale}
              onChange={(e) =>
                onChange({ stereoDepthScale: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Смещение камер (стереобаза)</span>
              <span className="font-mono tabular-nums text-white/90">
                {settings.stereoCameraOffsetPx}px
              </span>
            </span>
            <input
              type="range"
              min={0}
              max={20}
              step={1}
              value={settings.stereoCameraOffsetPx}
              onChange={(e) =>
                onChange({ stereoCameraOffsetPx: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex justify-between text-white/70">
              <span>Коррекция линз (дисторсия)</span>
              <span className="font-mono tabular-nums text-white/90">
                {Math.round(settings.lensDistortion * 100)}%
              </span>
            </span>
            <input
              type="range"
              min={0}
              max={0.35}
              step={0.01}
              value={settings.lensDistortion}
              onChange={(e) =>
                onChange({ lensDistortion: Number(e.target.value) })
              }
              className="accent-white w-full"
            />
          </label>

          <button
            type="button"
            onClick={() =>
              onChange({
                cardboardEyeGapPx: 36,
                eyeSeparationPx: 0,
                cardboardImmersion: 65,
                hudConvergencePx: 12,
                lensZoom: 1,
                floorTiltOffsetDeg: 0,
                horizonRollOffsetDeg: 0,
                stereoDepthScale: 1.25,
                faceMaskScale: 1,
                lensDistortion: 0.16,
                stereoCameraOffsetPx: 7,
              })
            }
            className="mt-1 py-1.5 text-[11px] font-mono border border-white/15 text-white/70 hover:text-white hover:border-white/40 transition-colors cursor-pointer"
          >
            Сбросить калибровку
          </button>
        </div>

        {/* Voice picker */}
        <div className="flex flex-col gap-2 pt-2 border-t border-white/10">
          <span className="text-xs text-white/70">
            Голос ассистента (применится при новом подключении)
          </span>
          <div className="flex flex-wrap gap-2">
            {VOICES.map((voice) => (
              <button
                key={voice.id}
                type="button"
                onClick={() => onChange({ voiceName: voice.id })}
                className={`px-2.5 py-1.5 text-[11px] font-mono border transition-colors cursor-pointer ${
                  settings.voiceName === voice.id
                    ? "border-white text-white bg-white/10"
                    : "border-white/15 text-white/55 hover:text-white/90"
                }`}
              >
                {voice.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
