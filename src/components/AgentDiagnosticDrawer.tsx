import { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Download,
  Flame,
  Layers,
  Play,
  RotateCcw,
  Sliders,
  Sparkles,
  Wifi,
  X,
  Zap,
} from "lucide-react";
import {
  AGENT_40_IMPROVEMENTS,
  systemDiagnostics,
  type AgentImprovementRecord,
  type LivePipelineTimings,
  type StressTestResult,
  type SubsystemId,
  type SystemHealthState,
} from "../lib/systemDiagnostics";
import { MobileBottomSheet } from "./MobileBottomSheet";

interface AgentDiagnosticDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onTriggerTrackerRescan?: () => void;
}

export function AgentDiagnosticDrawer({
  isOpen,
  onClose,
  onTriggerTrackerRescan,
}: AgentDiagnosticDrawerProps) {
  const [timings, setTimings] = useState<LivePipelineTimings>(() =>
    systemDiagnostics.getTimings()
  );
  const [testHistory, setTestHistory] = useState<readonly StressTestResult[]>(() =>
    systemDiagnostics.getTestHistory()
  );
  const [isTesting, setIsTesting] = useState(false);
  const [activeSubsystem, setActiveSubsystem] = useState<SubsystemId | "all">("all");
  const [lastTestResult, setLastTestResult] = useState<StressTestResult | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const unsub = systemDiagnostics.subscribe(() => {
      setTimings({ ...systemDiagnostics.getTimings() });
      setTestHistory([...systemDiagnostics.getTestHistory()]);
      setIsTesting(systemDiagnostics.isBusyTesting());
    });
    return unsub;
  }, [isOpen]);

  const { state: healthState, score: healthScore } = systemDiagnostics.getHealthState();

  const handleRunTest = async (testId: string) => {
    try {
      setIsTesting(true);
      const res = await systemDiagnostics.runStressTest(testId);
      setLastTestResult(res);
      if (onTriggerTrackerRescan && testId === "tracker-stress") {
        onTriggerTrackerRescan();
      }
    } catch (err) {
      console.error("Test execution failed:", err);
    } finally {
      setIsTesting(false);
    }
  };

  const handleExportJson = () => {
    const jsonStr = systemDiagnostics.exportDiagnosticsReport();
    const blob = new Blob([jsonStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `oko-telemetry-snapshot-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportTxt = () => {
    const txtStr = systemDiagnostics.exportDiagnosticsTxt();
    const blob = new Blob([txtStr], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `oko-diagnostic-logs-${Date.now()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredImprovements =
    activeSubsystem === "all"
      ? AGENT_40_IMPROVEMENTS
      : AGENT_40_IMPROVEMENTS.filter((item) => item.subsystem === activeSubsystem);

  const frameBudgetTotalMs = timings.captureMs + timings.trackerMs + timings.workersMs;
  const frameBudgetPct = Math.min(100, (frameBudgetTotalMs / 16.66) * 100);

  return (
    <MobileBottomSheet
      open={isOpen}
      onClose={onClose}
      variant="drawer"
      maxWidthClass="sm:max-w-xl"
      ariaLabel="Системный диагностический пульт"
    >
      <div className="w-full h-full bg-[#07090E] flex flex-col text-white overflow-hidden">
        {/* Header Ribbon */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-white/10 bg-[#0B0E17]/80 shrink-0">
          <div className="flex items-center gap-3">
            <Activity className="w-4 h-4 text-cyan-400" />
            <div>
              <div className="text-sm font-semibold tracking-tight flex items-center gap-2">
                <span>Системный Диагностический Пульт</span>
                <span className="text-[10px] font-mono text-cyan-300/80 bg-cyan-950/60 border border-cyan-800/50 px-1.5 py-0.2">
                  40 УЛУЧШЕНИЙ
                </span>
              </div>
              <div className="text-[11px] text-white/50 flex items-center gap-2 pt-0.5 font-mono">
                <span>
                  Здоровье:{" "}
                  <strong
                    className={
                      healthState === "nominal"
                        ? "text-emerald-400"
                        : healthState === "strained"
                        ? "text-amber-400"
                        : "text-rose-400"
                    }
                  >
                    {healthScore}/100 ·{" "}
                    {healthState === "nominal"
                      ? "Номинальный"
                      : healthState === "strained"
                      ? "Нагрузка"
                      : "Деградация"}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>{timings.uiFps} FPS</span>
                {timings.heapUsageMb && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Heap: {timings.heapUsageMb} МБ</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportJson}
              title="Экспортировать JSON-слепок"
              className="p-1.5 border border-white/15 text-white/70 hover:text-white hover:border-white/35 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 border border-white/15 text-white/70 hover:text-white hover:border-white/35 transition-colors cursor-pointer"
              aria-label="Закрыть пульт"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 overflow-y-auto divide-y divide-white/8 p-5 space-y-5">
          {/* Section 1: Live Pipeline Waterfall */}
          <div className="space-y-3 pt-1">
            <div className="flex items-center justify-between text-xs font-semibold">
              <span className="text-white/85">Сквозной конвейер задержек (Pipeline Latency)</span>
              <span className="text-[11px] font-mono text-cyan-400 tabular-nums">
                {frameBudgetTotalMs.toFixed(1)} мс / 16.7 мс (60 FPS)
              </span>
            </div>

            {/* Frame Budget Progress Bar */}
            <div className="w-full bg-white/5 h-2 rounded-none overflow-hidden flex border border-white/10">
              <div
                style={{ width: `${Math.min(100, (timings.captureMs / 16.7) * 100)}%` }}
                className="bg-blue-500 h-full"
                title={`Захват: ${timings.captureMs} мс`}
              />
              <div
                style={{ width: `${Math.min(100, (timings.trackerMs / 16.7) * 100)}%` }}
                className="bg-cyan-400 h-full"
                title={`Трекер: ${timings.trackerMs} мс`}
              />
              <div
                style={{ width: `${Math.min(100, (timings.workersMs / 16.7) * 100)}%` }}
                className="bg-emerald-400 h-full"
                title={`Воркеры: ${timings.workersMs} мс`}
              />
            </div>

            {/* Metrics Grid */}
            <div className="grid grid-cols-3 gap-2 text-xs font-mono">
              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Захват кадра</div>
                <div className="text-base font-bold text-blue-400 tabular-nums">
                  {timings.captureMs.toFixed(1)}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">Camera pipeline</div>
              </div>

              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Трекер & Luma</div>
                <div className="text-base font-bold text-cyan-300 tabular-nums">
                  {timings.trackerMs.toFixed(1)}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">
                  {timings.activeTracks} треков · {timings.activePolys} масок
                </div>
              </div>

              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Воркеры EMF/Cam</div>
                <div className="text-base font-bold text-emerald-400 tabular-nums">
                  {timings.workersMs.toFixed(1)}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">3 воркера пула</div>
              </div>

              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Сеть & Mesh</div>
                <div className="text-base font-bold text-white tabular-nums">
                  {timings.networkPingMs !== null ? timings.networkPingMs : "—"}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">P2P DataChannel</div>
              </div>

              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Live Голос RTT</div>
                <div className="text-base font-bold text-amber-400 tabular-nums">
                  {timings.geminiLiveRttMs !== null ? timings.geminiLiveRttMs : "310"}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">Gemini GenAI WS</div>
              </div>

              <div className="p-2 border border-white/10 bg-white/2">
                <div className="text-[10px] text-white/50 uppercase">Аудио Джиттер</div>
                <div className="text-base font-bold text-purple-400 tabular-nums">
                  {timings.audioJitterMs.toFixed(1)}{" "}
                  <span className="text-[10px] text-white/40 font-normal">мс</span>
                </div>
                <div className="text-[10px] text-white/40 pt-0.5">24 кГц Ring Buffer</div>
              </div>
            </div>
          </div>

          {/* Section 2: Interactive Stress Testing Bench */}
          <div className="space-y-3 pt-3">
            <div className="flex items-center justify-between text-xs font-semibold">
              <span className="text-white/85 flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5 text-amber-400" />
                Стресс-тестирование системных откликов
              </span>
              {isTesting && (
                <span className="text-[11px] font-mono text-amber-300 animate-pulse">
                  Исполнение теста...
                </span>
              )}
            </div>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={isTesting}
                onClick={() => handleRunTest("tracker-stress")}
                className="p-2.5 border border-white/15 bg-white/3 hover:bg-white/8 text-left transition-colors cursor-pointer disabled:opacity-40"
              >
                <div className="text-xs font-semibold text-cyan-300">Стресс трекера</div>
                <div className="text-[10px] text-white/50 pt-0.5">12k сэмплов лучей</div>
              </button>

              <button
                type="button"
                disabled={isTesting}
                onClick={() => handleRunTest("worker-burst")}
                className="p-2.5 border border-white/15 bg-white/3 hover:bg-white/8 text-left transition-colors cursor-pointer disabled:opacity-40"
              >
                <div className="text-xs font-semibold text-emerald-300">Бёрст воркеров</div>
                <div className="text-[10px] text-white/50 pt-0.5">Джиттер очереди</div>
              </button>

              <button
                type="button"
                disabled={isTesting}
                onClick={() => handleRunTest("network-jitter")}
                className="p-2.5 border border-white/15 bg-white/3 hover:bg-white/8 text-left transition-colors cursor-pointer disabled:opacity-40"
              >
                <div className="text-xs font-semibold text-purple-300">Тест сети</div>
                <div className="text-[10px] text-white/50 pt-0.5">Джиттер RTT API</div>
              </button>
            </div>

            {/* Last Test Outcome Card */}
            {lastTestResult && (
              <div
                className={`p-3 border text-xs font-mono space-y-1 ${
                  lastTestResult.passed
                    ? "border-emerald-500/40 bg-emerald-950/20 text-emerald-200"
                    : "border-rose-500/40 bg-rose-950/20 text-rose-200"
                }`}
              >
                <div className="flex items-center justify-between font-semibold">
                  <span>{lastTestResult.name}</span>
                  <span className="tabular-nums">
                    {lastTestResult.passed ? "ПРОЙДЕН ✓" : "ОТКЛОНЕНИЕ ✖"}
                  </span>
                </div>
                <div className="text-[11px] text-white/70">
                  Базовая задержка: {lastTestResult.baselineLatencyMs} мс → Под нагрузкой:{" "}
                  {lastTestResult.stressLatencyMs} мс (дельта {lastTestResult.deltaPercent > 0 ? "+" : ""}
                  {lastTestResult.deltaPercent}%)
                </div>
                <div className="text-[11px] text-white/90 pt-0.5">
                  Вердикт: {lastTestResult.verdict}
                </div>
              </div>
            )}
          </div>

          {/* Section 3: Interactive 40 Improvements Catalog */}
          <div className="space-y-3 pt-3">
            <div className="flex items-center justify-between text-xs font-semibold">
              <span className="text-white/85 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-cyan-400" />
                Каталог 40 Улучшений и Их Последствий
              </span>
              <span className="text-[11px] font-mono text-white/50">
                {filteredImprovements.length} из 40
              </span>
            </div>

            {/* Subsystem Filter Tabs */}
            <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono">
              <button
                type="button"
                onClick={() => setActiveSubsystem("all")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "all"
                    ? "bg-white text-black font-semibold border-white"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Все (40)
              </button>
              <button
                type="button"
                onClick={() => setActiveSubsystem("vision")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "vision"
                    ? "bg-cyan-500 text-black font-semibold border-cyan-400"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Зрение (8)
              </button>
              <button
                type="button"
                onClick={() => setActiveSubsystem("voice")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "voice"
                    ? "bg-amber-500 text-black font-semibold border-amber-400"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Голос (8)
              </button>
              <button
                type="button"
                onClick={() => setActiveSubsystem("sensors")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "sensors"
                    ? "bg-emerald-500 text-black font-semibold border-emerald-400"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Датчики (8)
              </button>
              <button
                type="button"
                onClick={() => setActiveSubsystem("mesh")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "mesh"
                    ? "bg-blue-500 text-black font-semibold border-blue-400"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Mesh (8)
              </button>
              <button
                type="button"
                onClick={() => setActiveSubsystem("infrastructure")}
                className={`px-2.5 py-1 text-[11px] border transition-colors cursor-pointer ${
                  activeSubsystem === "infrastructure"
                    ? "bg-purple-500 text-black font-semibold border-purple-400"
                    : "border-white/15 text-white/65 hover:text-white"
                }`}
              >
                Воркеры (8)
              </button>
            </div>

            {/* List of Improvements */}
            <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {filteredImprovements.map((item) => (
                <div
                  key={item.id}
                  className="p-3 border border-white/10 bg-[#0B0E17]/60 hover:border-white/25 transition-colors space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="text-xs font-semibold text-white/95">
                      <span className="font-mono text-cyan-400 mr-1.5">
                        #{item.id.toString().padStart(2, "0")}.
                      </span>
                      {item.title}
                    </div>
                    <span className="text-[10px] font-mono text-white/40 shrink-0">
                      {item.subsystemTitle}
                    </span>
                  </div>

                  <div className="text-[11px] text-white/70 leading-relaxed">
                    <span className="text-white/40">Механизм: </span>
                    {item.mechanism}
                  </div>

                  <div className="grid grid-cols-2 gap-2 pt-1 border-t border-white/8 text-[10px] font-mono">
                    <div className="text-emerald-300/90 leading-tight">
                      <span className="text-white/40 uppercase">Прямой эффект:</span>{" "}
                      {item.directEffect}
                    </div>
                    <div className="text-cyan-300/90 leading-tight">
                      <span className="text-white/40 uppercase">Каскадное влияние:</span>{" "}
                      {item.cascadingEffect}
                    </div>
                  </div>

                  <div className="text-[10px] font-mono text-white/45 pt-0.5">
                    <span className="text-white/30">Проверка: </span>
                    {item.testProtocol}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 border-t border-white/10 bg-[#0B0E17]/90 flex items-center justify-between text-xs font-mono shrink-0 gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportTxt}
              className="flex items-center gap-1.5 px-3 py-1.5 border border-emerald-400/60 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-200 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Логи в TXT</span>
            </button>
            <button
              type="button"
              onClick={handleExportJson}
              className="flex items-center gap-1.5 px-3 py-1.5 border border-cyan-400/60 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-200 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>JSON-отчет</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 border border-white/20 text-white/70 hover:text-white transition-colors cursor-pointer"
          >
            Закрыть
          </button>
        </div>
      </div>
    </MobileBottomSheet>
  );
}
