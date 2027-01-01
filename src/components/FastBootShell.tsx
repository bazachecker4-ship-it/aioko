import { Component, useEffect, useState, type ComponentType } from "react";

type AppComponent = ComponentType<Record<string, never>>;

interface BootStage {
  id: string;
  label: string;
  status: "done" | "loading" | "pending" | "error";
}

function loadAppWithRetry(
  attempt: number,
  onProgress: (pct: number, detail: string) => void
): Promise<AppComponent> {
  onProgress(attempt === 0 ? 32 : Math.min(82, 32 + attempt * 14), "Загрузка модулей зрения и связи...");
  return import("../App").then((mod) => {
    onProgress(100, "Модули готовы");
    return mod.default as AppComponent;
  });
}

class BootRenderBoundary extends Component<
  { children: React.ReactNode },
  { err: Error | null }
> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) {
    return { err };
  }
  render() {
    if (this.state.err) {
      return (
        <div
          className="fixed inset-0 flex flex-col items-center justify-center bg-black text-white px-6 text-center gap-3 font-mono"
          style={{ backgroundColor: "#000000", color: "#f8fafc" }}
        >
          <div className="text-sm font-semibold">Ошибка запуска модуля</div>
          <div className="text-xs text-white/65 max-w-md break-words">
            {this.state.err.message}
          </div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-2 px-4 py-2 text-xs border border-white/30 hover:border-white/60 cursor-pointer"
          >
            Перезагрузить
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * Ultra-lightweight (< 4KB) fast-start shell rendered immediately on page open.
 * Streams the main spatial App bundle & heavy subsystems asynchronously in the
 * background with automatic retries so the interface never stalls on a white screen.
 */
export function FastBootShell() {
  const [LoadedApp, setLoadedApp] = useState<AppComponent | null>(null);
  const [pct, setPct] = useState(18);
  const [statusText, setStatusText] = useState("Быстрый старт ядра...");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setErrorMsg(null);
    setPct(24);
    setStatusText("Подключение интерфейса и камеры...");

    const run = async () => {
      const maxAttempts = 4;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (cancelled) return;
        try {
          const Comp = await loadAppWithRetry(attempt, (nextPct, detail) => {
            if (!cancelled) {
              setPct(nextPct);
              setStatusText(detail);
            }
          });
          if (!cancelled) {
            setLoadedApp(() => Comp);
          }
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < maxAttempts - 1) {
            const delayMs = 300 * (attempt + 1);
            if (!cancelled) {
              setStatusText(
                `Повторная дозагрузка (${attempt + 2}/${maxAttempts})...`
              );
            }
            await new Promise((r) => window.setTimeout(r, delayMs));
          } else if (!cancelled) {
            setErrorMsg(msg || "Не удалось дозагрузить модули приложения");
          }
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [retryToken]);

  if (LoadedApp) {
    return (
      <BootRenderBoundary>
        <LoadedApp />
      </BootRenderBoundary>
    );
  }

  const stages: BootStage[] = [
    { id: "core", label: "Базовое ядро и экран", status: "done" },
    {
      id: "app",
      label: "Пространственный HUD и зрение",
      status: errorMsg ? "error" : pct >= 100 ? "done" : "loading",
    },
    {
      id: "bg",
      label: "Облако и пакеты данных (в фоне)",
      status: pct >= 100 ? "loading" : "pending",
    },
  ];

  return (
    <div
      className="fixed inset-0 flex flex-col items-center justify-center bg-black text-white px-6 select-none"
      style={{ backgroundColor: "#000000", color: "#f8fafc" }}
    >
      <div className="w-full max-w-xs flex flex-col gap-4">
        <div className="flex items-center justify-between font-mono text-xs">
          <span className="font-bold tracking-widest text-white">ОКО</span>
          <span className="text-cyan-300 tabular-nums">{pct}%</span>
        </div>

        <div className="w-full h-1.5 bg-white/10 overflow-hidden">
          <div
            className={`h-full transition-[width] duration-200 ${
              errorMsg
                ? "bg-rose-400"
                : "bg-gradient-to-r from-cyan-400 to-emerald-400"
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="flex flex-col gap-1.5 font-mono text-[10.5px]">
          {stages.map((s) => (
            <div key={s.id} className="flex items-center justify-between gap-2">
              <span className="text-white/75 truncate">{s.label}</span>
              <span
                className={
                  s.status === "done"
                    ? "text-emerald-300"
                    : s.status === "error"
                      ? "text-rose-300"
                      : s.status === "loading"
                        ? "text-cyan-300"
                        : "text-white/35"
                }
              >
                {s.status === "done"
                  ? "готово"
                  : s.status === "error"
                    ? "сбой"
                    : s.status === "loading"
                      ? "загрузка..."
                      : "в очереди"}
              </span>
            </div>
          ))}
        </div>

        <div className="text-[11px] font-mono text-white/55 truncate">
          {errorMsg ? errorMsg : statusText}
        </div>

        {errorMsg && (
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={() => setRetryToken((n) => n + 1)}
              className="flex-1 py-2 text-xs font-mono border border-cyan-400/50 bg-cyan-500/15 text-cyan-100 hover:bg-cyan-500/25 cursor-pointer"
            >
              Повторить
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-2 text-xs font-mono border border-white/25 text-white/80 hover:text-white cursor-pointer"
            >
              Сброс
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
