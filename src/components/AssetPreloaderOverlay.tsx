import {
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import type {
  BackgroundAssetsSnapshot,
  ManagedAssetItem,
} from "../lib/pluginAssetManager";

interface AssetPreloaderOverlayProps {
  snapshot: BackgroundAssetsSnapshot;
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  onPause: () => void;
  onResume: () => void;
  onRetry: () => void;
  onClearCache: () => void;
  onToggleItem?: (id: string, enabled: boolean) => void;
}

function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 КБ";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
}

function statusBadge(item: ManagedAssetItem): { label: string; cls: string } {
  switch (item.status) {
    case "cached":
      return {
        label: "На устройстве",
        cls: "text-emerald-300 border-emerald-400/40 bg-emerald-500/12",
      };
    case "ready":
      return {
        label: "Подключён",
        cls: "text-cyan-300 border-cyan-400/40 bg-cyan-500/12",
      };
    case "downloading":
      return {
        label: item.speedKbps > 0 ? `${item.progressPct}% · ${item.speedKbps} КБ/с` : `${item.progressPct}%`,
        cls: "text-sky-200 border-sky-400/50 bg-sky-500/15",
      };
    case "checking":
      return {
        label: "Проверка кэша",
        cls: "text-white/75 border-white/20 bg-white/5",
      };
    case "queued":
      return {
        label: "В очереди",
        cls: "text-white/65 border-white/15 bg-white/5",
      };
    case "paused":
      return {
        label: `Пауза · ${item.progressPct}%`,
        cls: "text-amber-200 border-amber-400/45 bg-amber-500/12",
      };
    case "disabled":
      return {
        label: "Выключен",
        cls: "text-white/40 border-white/10 bg-white/[0.02]",
      };
    case "error":
      return {
        label: "Ошибка",
        cls: "text-rose-200 border-rose-400/50 bg-rose-500/15",
      };
    default:
      return {
        label: "Ожидание",
        cls: "text-white/55 border-white/15 bg-white/5",
      };
  }
}

/**
 * Non-blocking floating background preloader bar + expandable per-file/plugin manager.
 * Appears smoothly during active background downloads so the core app starts immediately,
 * showing real byte progress as plugins and large asset packs attach to the device.
 */
export function AssetPreloaderOverlay({
  snapshot,
  isOpen,
  onOpen,
  onClose,
  onPause,
  onResume,
  onRetry,
  onClearCache,
  onToggleItem,
}: AssetPreloaderOverlayProps) {
  const hasErrors = snapshot.items.some((i) => i.enabled && i.status === "error");
  const showFloatingBar =
    !isOpen &&
    snapshot.totalCount > 0 &&
    (!snapshot.allReady || snapshot.isPaused || hasErrors);

  const activeItem =
    snapshot.items.find((i) => i.status === "downloading") ??
    snapshot.items.find((i) => i.status === "queued" || i.status === "checking") ??
    null;

  return (
    <>
      {showFloatingBar && (
        <div className="pointer-events-none fixed bottom-24 md:bottom-4 left-3 z-[36] max-w-[290px]">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            className="pointer-events-auto w-full text-left bg-zinc-950/90 backdrop-blur-md border border-cyan-400/40 px-3 py-2 flex flex-col gap-1.5 shadow-[0_10px_28px_-6px_rgba(0,0,0,0.75)] hover:border-cyan-300/70 transition-colors cursor-pointer"
          >
            <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono">
              <span className="flex items-center gap-1.5 text-cyan-200 font-semibold truncate">
                {snapshot.isDownloading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-300 shrink-0" />
                ) : hasErrors ? (
                  <RefreshCw className="w-3.5 h-3.5 text-rose-300 shrink-0" />
                ) : (
                  <Pause className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                )}
                <span className="truncate">
                  {snapshot.isPaused
                    ? "Загрузка на паузе"
                    : hasErrors
                      ? "Ошибка загрузки файлов"
                      : "Фоновая загрузка"}
                </span>
              </span>
              <span className="text-white/90 tabular-nums shrink-0 font-semibold">
                {snapshot.overallPct}%
              </span>
            </div>

            <div className="w-full h-1.5 bg-white/10 overflow-hidden">
              <div
                className={`h-full transition-[width] duration-200 ${
                  hasErrors
                    ? "bg-rose-400"
                    : snapshot.isPaused
                      ? "bg-amber-400"
                      : "bg-gradient-to-r from-cyan-400 to-emerald-400"
                }`}
                style={{ width: `${snapshot.overallPct}%` }}
              />
            </div>

            <div className="flex items-center justify-between gap-2 text-[9.5px] font-mono text-white/60 tabular-nums">
              <span className="truncate">
                {activeItem
                  ? activeItem.title
                  : `${formatBytesShort(snapshot.loadedBytes)} / ${formatBytesShort(
                      snapshot.totalBytes
                    )}`}
              </span>
              <span className="shrink-0 text-white/80">
                {snapshot.readyCount}/{snapshot.totalCount}
              </span>
            </div>
          </button>
        </div>
      )}

      {isOpen && (
        <div
          className="fixed inset-0 z-[75] bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={onClose}
        >
          <div
            className="w-full sm:max-w-lg bg-zinc-950 border border-white/15 text-white flex flex-col max-h-[86dvh] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <HardDrive className="w-4 h-4 text-cyan-300 shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">
                    Модули и кэш файлов устройства
                  </div>
                  <div className="text-[10px] font-mono text-white/55 tabular-nums">
                    Готово {snapshot.readyCount} из {snapshot.totalCount} ·{" "}
                    {formatBytesShort(snapshot.loadedBytes)} /{" "}
                    {formatBytesShort(snapshot.totalBytes)} ({snapshot.overallPct}%)
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-8 h-8 flex items-center justify-center text-white/60 hover:text-white cursor-pointer"
                aria-label="Закрыть панель загрузки"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-4 pt-3 pb-2 border-b border-white/10 bg-white/[0.02] flex flex-col gap-2">
              <div className="w-full h-2 bg-white/10 overflow-hidden">
                <div
                  className={`h-full transition-[width] duration-200 ${
                    snapshot.allReady
                      ? "bg-emerald-400"
                      : snapshot.isPaused
                        ? "bg-amber-400"
                        : "bg-gradient-to-r from-cyan-400 to-emerald-400"
                  }`}
                  style={{ width: `${snapshot.overallPct}%` }}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                <span className="text-white/65">
                  {snapshot.allReady
                    ? "Все плагины и большие файлы сохранены локально."
                    : "Ядро работает сразу, модули подключаются по мере загрузки."}
                </span>
                <div className="flex items-center gap-1.5 font-mono">
                  {!snapshot.allReady && (
                    snapshot.isPaused ? (
                      <button
                        type="button"
                        onClick={onResume}
                        className="inline-flex items-center gap-1 px-2 py-1 border border-emerald-400/45 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 cursor-pointer"
                      >
                        <Play className="w-3 h-3" />
                        <span>Продолжить</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={onPause}
                        className="inline-flex items-center gap-1 px-2 py-1 border border-amber-400/45 bg-amber-500/12 text-amber-200 hover:bg-amber-500/20 cursor-pointer"
                      >
                        <Pause className="w-3 h-3" />
                        <span>Пауза</span>
                      </button>
                    )
                  )}
                  {hasErrors && (
                    <button
                      type="button"
                      onClick={onRetry}
                      className="inline-flex items-center gap-1 px-2 py-1 border border-sky-400/45 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25 cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Повтор</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onClearCache}
                    className="inline-flex items-center gap-1 px-2 py-1 border border-white/15 text-white/70 hover:text-white hover:border-white/35 cursor-pointer"
                    title="Удалить сохранённые большие файлы с устройства и скачать заново"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Перекачать</span>
                  </button>
                </div>
              </div>
            </div>

            <div className="p-4 overflow-y-auto flex flex-col gap-2">
              {snapshot.items.map((item) => {
                const badge = statusBadge(item);
                const done = item.status === "ready" || item.status === "cached";
                return (
                  <div
                    key={item.id}
                    className={`border p-2.5 flex flex-col gap-1.5 transition-opacity ${
                      item.enabled
                        ? "border-white/10 bg-white/[0.02]"
                        : "border-white/8 bg-black/30 opacity-60"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2 min-w-0">
                        {item.kind === "plugin" ? (
                          <Cpu className="w-3.5 h-3.5 text-sky-300 shrink-0 mt-0.5" />
                        ) : (
                          <Download className="w-3.5 h-3.5 text-cyan-300 shrink-0 mt-0.5" />
                        )}
                        <div className="min-w-0">
                          <div className="text-[11.5px] font-medium text-white truncate flex items-center gap-1.5">
                            <span className="truncate">{item.title}</span>
                            {done && item.enabled && (
                              <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                            )}
                          </div>
                          <div className="text-[10px] text-white/50 leading-snug">
                            {item.description}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span
                          className={`text-[9.5px] font-mono tabular-nums px-1.5 py-0.5 border shrink-0 ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                        {onToggleItem && (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={item.enabled}
                            aria-label={`${item.enabled ? "Выключить" : "Включить"} ${item.title}`}
                            onClick={() => onToggleItem(item.id, !item.enabled)}
                            className={`relative w-8 h-4.5 rounded-full border transition-colors cursor-pointer shrink-0 ${
                              item.enabled
                                ? "bg-emerald-500/35 border-emerald-400/60"
                                : "bg-white/5 border-white/20"
                            }`}
                          >
                            <span
                              className={`block w-3 h-3 rounded-full transition-transform ${
                                item.enabled
                                  ? "translate-x-4 bg-emerald-300"
                                  : "translate-x-0.5 bg-white/45"
                              }`}
                            />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <div className="flex-1 h-1 bg-white/10 overflow-hidden">
                        <div
                          className={`h-full transition-[width] duration-150 ${
                            done && item.enabled
                              ? "bg-emerald-400"
                              : item.status === "error"
                                ? "bg-rose-400"
                                : "bg-cyan-400"
                          }`}
                          style={{ width: `${item.progressPct}%` }}
                        />
                      </div>
                      <span className="text-[9.5px] font-mono text-white/55 tabular-nums shrink-0">
                        {formatBytesShort(item.loadedBytes)} / {formatBytesShort(item.totalBytes)}
                      </span>
                    </div>
                    {item.error && (
                      <div className="text-[10px] font-mono text-rose-300">
                        {item.error}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
