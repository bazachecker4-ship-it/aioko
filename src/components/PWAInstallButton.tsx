import React from "react";
import { Check, Download, PlusSquare, Share, X } from "lucide-react";
import type { PWAInstallState } from "../hooks/usePWAInstall";

interface PWAInstallButtonProps {
  pwa: PWAInstallState;
  compact?: boolean;
  onAction?: () => void;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({
  pwa,
  compact = false,
  onAction,
}) => {
  const { canNativeInstall, isInstalled, isIosSafari, showIosGuide, setShowIosGuide, promptInstall } = pwa;

  if (isInstalled) {
    if (compact) return null;
    return (
      <div className="flex items-center gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-200">
        <Check className="h-4 w-4 shrink-0 text-emerald-400" />
        <span>Установлено как приложение</span>
      </div>
    );
  }

  if (!canNativeInstall && !isIosSafari) {
    if (compact) return null;
    return (
      <div className="rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2.5 text-[11px] leading-relaxed text-zinc-400">
        Откройте меню браузера → «Установить приложение» для работы офлайн и запуска с экрана.
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          onAction?.();
          void promptInstall();
        }}
        className={`flex items-center justify-center gap-2 rounded-xl border font-medium transition active:scale-[0.98] ${
          compact
            ? "min-h-[44px] w-full border-emerald-400/35 bg-emerald-500/15 px-3 py-2 text-xs text-emerald-100 hover:bg-emerald-500/25"
            : "min-h-[44px] w-full border-emerald-400/35 bg-emerald-500/15 px-4 py-2.5 text-xs text-emerald-100 hover:bg-emerald-500/25"
        }`}
      >
        <Download className="h-4 w-4 shrink-0 text-emerald-300" />
        <span>Установить Око (PWA)</span>
      </button>

      {showIosGuide && (
        <div
          className="fixed inset-0 z-[80] flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4"
          onClick={() => setShowIosGuide(false)}
        >
          <div
            className="w-full max-w-sm rounded-t-3xl border border-white/15 bg-zinc-950/95 p-5 text-white shadow-2xl sm:rounded-2xl"
            style={{ paddingBottom: "max(20px, env(safe-area-inset-bottom))" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-3 h-1 w-9 rounded-full bg-white/25 sm:hidden" />
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-sm font-semibold text-white">Добавить Око на экран «Домой»</h3>
              <button
                type="button"
                onClick={() => setShowIosGuide(false)}
                className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-400 hover:bg-white/10 hover:text-white"
                aria-label="Закрыть инструкцию"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ol className="mt-4 space-y-3 text-xs text-zinc-300">
              <li className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3">
                <Share className="h-4 w-4 shrink-0 text-sky-300" />
                <span>1. Нажмите «Поделиться» в нижней панели Safari.</span>
              </li>
              <li className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3">
                <PlusSquare className="h-4 w-4 shrink-0 text-emerald-300" />
                <span>2. Выберите пункт «На экран «Домой»».</span>
              </li>
              <li className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] p-3">
                <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                <span>3. Подтвердите «Добавить» — Око запустится полноэкранно и офлайн.</span>
              </li>
            </ol>
          </div>
        </div>
      )}
    </>
  );
};
