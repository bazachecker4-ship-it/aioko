import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import {
  Search,
  Mic,
  MicOff,
  X,
  Radio,
  User,
  BookOpen,
  Sparkles,
  Eye,
  ScanText,
  ScanFace,
  Globe,
  Camera,
  Loader2,
  ExternalLink,
  RefreshCw,
  Radar,
} from "lucide-react";
import type {
  PersonMemory,
  FactMemory,
  MeshNodeTelemetry,
  SwarmCrossSearchHit,
} from "../types";
import { MobileBottomSheet } from "./MobileBottomSheet";

interface FrameTextMatch {
  text: string;
  category: "sign" | "label" | "document" | "product" | "name" | "other";
  context: string;
  searchQuery: string;
}

interface FrameFaceMatch {
  label: string;
  appearance: string;
  expression: string;
  matchedName: string;
  matchConfidence: number;
  nametagOrHint: string;
}

interface FrameScanResult {
  summary: string;
  texts: FrameTextMatch[];
  faces: FrameFaceMatch[];
  suggestedQueries: string[];
}

interface WebSearchResult {
  query: string;
  answer: string;
  sources: Array<{ title: string; url: string }>;
}

const TEXT_CATEGORY_LABELS: Record<FrameTextMatch["category"], string> = {
  sign: "вывеска",
  label: "этикетка",
  document: "документ",
  product: "товар",
  name: "имя",
  other: "текст",
};

interface VoiceSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  people: PersonMemory[];
  memories: FactMemory[];
  meshNodes: MeshNodeTelemetry[];
  sceneDescription: string;
  crossSearchHits?: SwarmCrossSearchHit[];
  crossSearchPending?: boolean;
  onRunCrossSearch?: (query: string) => void;
  captureSearchFrame?: () => string | null;
  onSelectNode: (node: MeshNodeTelemetry) => void;
  onNotice: (text: string, kind?: "system" | "person" | "error") => void;
}

export function VoiceSearchModal({
  isOpen,
  onClose,
  people,
  memories,
  meshNodes,
  sceneDescription,
  crossSearchHits = [],
  crossSearchPending = false,
  onRunCrossSearch,
  captureSearchFrame,
  onSelectNode,
  onNotice,
}: VoiceSearchModalProps) {
  const [query, setQuery] = useState("");
  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef<any>(null);

  const [isScanningFrame, setIsScanningFrame] = useState(false);
  const [scanMode, setScanMode] = useState<"all" | "text" | "faces">("all");
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [frameResult, setFrameResult] = useState<FrameScanResult | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  const [isSearchingWeb, setIsSearchingWeb] = useState(false);
  const [webResult, setWebResult] = useState<WebSearchResult | null>(null);
  const [webError, setWebError] = useState<string | null>(null);

  const startListening = useCallback(() => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      onNotice("Голосовой ввод не поддерживается в этом браузере", "error");
      return;
    }
    try {
      if (recognitionRef.current) {
        recognitionRef.current.abort();
      }
      const recognition = new SpeechRecognition();
      recognition.lang = "ru-RU";
      recognition.continuous = false;
      recognition.interimResults = true;

      recognition.onstart = () => {
        setIsListening(true);
        onNotice("Слушаю поисковый запрос...", "system");
      };

      recognition.onresult = (event: any) => {
        let text = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          text += event.results[i][0].transcript;
        }
        if (text) {
          setQuery(text);
        }
      };

      recognition.onerror = () => {
        setIsListening(false);
      };

      recognition.onend = () => {
        setIsListening(false);
      };

      recognitionRef.current = recognition;
      recognition.start();
    } catch (err) {
      console.error("Speech recognition error:", err);
      setIsListening(false);
    }
  }, [onNotice]);

  const stopListening = useCallback(() => {
    if (recognitionRef.current) {
      recognitionRef.current.abort();
      recognitionRef.current = null;
    }
    setIsListening(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopListening();
    }
  }, [isOpen, stopListening]);

  const runFrameScan = useCallback(
    async (mode: "all" | "text" | "faces") => {
      if (!captureSearchFrame) {
        setScanError("Камера недоступна для снимка кадра.");
        return;
      }
      const base64 = captureSearchFrame();
      if (!base64) {
        setScanError("Камера ещё не готова. Попробуйте через секунду.");
        return;
      }

      setScanMode(mode);
      setIsScanningFrame(true);
      setScanError(null);
      setWebError(null);
      setSnapshotUrl(`data:image/jpeg;base64,${base64}`);

      try {
        const res = await fetch("/api/search/frame", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            image: base64,
            mode,
            query: query.trim(),
            people: people.slice(0, 25).map((p) => ({
              name: p.name,
              role: p.role,
              appearance: p.appearance,
              notes: p.notes,
            })),
          }),
        });
        const data = (await res.json()) as Partial<FrameScanResult> & { error?: string };
        if (!res.ok) {
          throw new Error(data.error || "Ошибка сканирования кадра");
        }
        const parsed: FrameScanResult = {
          summary: typeof data.summary === "string" ? data.summary : "",
          texts: Array.isArray(data.texts) ? data.texts : [],
          faces: Array.isArray(data.faces) ? data.faces : [],
          suggestedQueries: Array.isArray(data.suggestedQueries) ? data.suggestedQueries : [],
        };
        setFrameResult(parsed);

        if (parsed.faces.length === 1 && parsed.faces[0].matchedName) {
          setQuery(parsed.faces[0].matchedName);
        }
        onNotice(
          mode === "text"
            ? `Распознано текстов: ${parsed.texts.length}`
            : mode === "faces"
              ? `Найдено лиц: ${parsed.faces.length}`
              : `Текстов: ${parsed.texts.length}, лиц: ${parsed.faces.length}`,
          "system"
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Не удалось проанализировать кадр.";
        setScanError(msg);
        onNotice("ошибка поиска по кадру", "error");
      } finally {
        setIsScanningFrame(false);
      }
    },
    [captureSearchFrame, query, people, onNotice]
  );

  const runWebSearch = useCallback(
    async (searchQuery: string, contextText?: string) => {
      const clean = searchQuery.trim();
      if (!clean) return;
      setQuery(clean);
      setIsSearchingWeb(true);
      setWebError(null);
      try {
        const res = await fetch("/api/search/web", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            query: clean,
            context: contextText || frameResult?.summary || sceneDescription || "",
          }),
        });
        const data = (await res.json()) as Partial<WebSearchResult> & { error?: string };
        if (!res.ok) {
          throw new Error(data.error || "Ошибка поиска в сети");
        }
        setWebResult({
          query: data.query || clean,
          answer: data.answer || "Ничего не найдено.",
          sources: Array.isArray(data.sources) ? data.sources : [],
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Не удалось выполнить поиск в сети.";
        setWebError(msg);
      } finally {
        setIsSearchingWeb(false);
      }
    },
    [frameResult?.summary, sceneDescription]
  );

  // Search filter across people, memories, and mesh node streams/entities
  const lowerQuery = query.trim().toLowerCase();

  const filteredPeople = useMemo(() => {
    if (!lowerQuery) return people.slice(0, 5);
    return people.filter(
      (p) =>
        p.name.toLowerCase().includes(lowerQuery) ||
        p.role.toLowerCase().includes(lowerQuery) ||
        p.appearance.toLowerCase().includes(lowerQuery) ||
        p.notes.toLowerCase().includes(lowerQuery) ||
        p.tags.some((t) => t.toLowerCase().includes(lowerQuery))
    );
  }, [people, lowerQuery]);

  const filteredMemories = useMemo(() => {
    if (!lowerQuery) return memories.slice(0, 5);
    return memories.filter(
      (m) =>
        m.title.toLowerCase().includes(lowerQuery) ||
        m.content.toLowerCase().includes(lowerQuery) ||
        m.category.toLowerCase().includes(lowerQuery)
    );
  }, [memories, lowerQuery]);

  const filteredNodes = useMemo(() => {
    if (!lowerQuery) return meshNodes;
    return meshNodes.filter(
      (n) =>
        n.name.toLowerCase().includes(lowerQuery) ||
        n.scene.toLowerCase().includes(lowerQuery) ||
        n.entities.some(
          (e) =>
            e.label.toLowerCase().includes(lowerQuery) ||
            (e.matchedName && e.matchedName.toLowerCase().includes(lowerQuery)) ||
            (e.action && e.action.toLowerCase().includes(lowerQuery))
        )
    );
  }, [meshNodes, lowerQuery]);

  return (
    <MobileBottomSheet
      open={isOpen}
      onClose={onClose}
      variant="modal"
      maxWidthClass="sm:max-w-xl"
      ariaLabel="Поиск по памяти, лицам, тексту и камерам"
    >
      <div className="w-full overflow-hidden flex flex-col max-h-[84dvh]">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center gap-2.5 min-w-0">
            <Sparkles className="w-4 h-4 text-amber-400 shrink-0" />
            <h2 className="text-sm font-semibold tracking-wide truncate">
              Поиск по памяти, лицам и тексту
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 flex items-center justify-center text-white/60 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            aria-label="Закрыть поиск"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Input Bar */}
        <div className="p-3 sm:p-4 border-b border-white/10 flex flex-col gap-2.5 bg-neutral-900/50">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 flex items-center">
              <Search className="absolute left-3 w-4 h-4 text-white/40 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && query.trim()) {
                    void runWebSearch(query);
                  }
                }}
                placeholder="Имя, текст с кадра, заметка или запрос..."
                className="w-full bg-black/60 border border-white/15 pl-9 pr-16 py-2.5 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/50 transition-colors"
                autoFocus
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute right-2.5 text-white/45 hover:text-white text-[11px] cursor-pointer"
                >
                  Сброс
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={isListening ? stopListening : startListening}
              className={`px-3 py-2.5 flex items-center gap-1.5 text-xs font-medium border transition-all cursor-pointer shrink-0 ${
                isListening
                  ? "bg-red-500/20 border-red-500/60 text-red-300 animate-pulse"
                  : "bg-white/10 hover:bg-white/20 border-white/20 text-white"
              }`}
              title="Голосовой ввод"
            >
              {isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              <span className="hidden sm:inline">{isListening ? "Слушаю" : "Голос"}</span>
            </button>
            <button
              type="button"
              disabled={!query.trim() || isSearchingWeb}
              onClick={() => void runWebSearch(query)}
              className="px-3 py-2.5 flex items-center gap-1.5 text-xs font-medium border border-sky-500/40 bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-40 text-sky-200 transition-colors cursor-pointer shrink-0"
              title="Найти информацию в сети"
            >
              {isSearchingWeb ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Globe className="w-4 h-4" />
              )}
              <span className="hidden sm:inline">В сети</span>
            </button>
          </div>

          {/* Visual Frame Scan Actions */}
          {captureSearchFrame && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={isScanningFrame}
                onClick={() => void runFrameScan("all")}
                className={`px-2.5 py-1.5 text-[11px] font-medium border flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                  scanMode === "all" && frameResult
                    ? "border-amber-400/60 bg-amber-500/15 text-amber-200"
                    : "border-white/15 bg-white/5 hover:bg-white/12 text-white/90"
                }`}
              >
                {isScanningFrame && scanMode === "all" ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Camera className="w-3.5 h-3.5" />
                )}
                <span>Скан кадра</span>
              </button>

              <button
                type="button"
                disabled={isScanningFrame}
                onClick={() => void runFrameScan("text")}
                className={`px-2.5 py-1.5 text-[11px] font-medium border flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                  scanMode === "text" && frameResult
                    ? "border-sky-400/60 bg-sky-500/15 text-sky-200"
                    : "border-white/15 bg-white/5 hover:bg-white/12 text-white/90"
                }`}
              >
                {isScanningFrame && scanMode === "text" ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ScanText className="w-3.5 h-3.5" />
                )}
                <span>Текст (OCR)</span>
              </button>

              <button
                type="button"
                disabled={isScanningFrame}
                onClick={() => void runFrameScan("faces")}
                className={`px-2.5 py-1.5 text-[11px] font-medium border flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                  scanMode === "faces" && frameResult
                    ? "border-emerald-400/60 bg-emerald-500/15 text-emerald-200"
                    : "border-white/15 bg-white/5 hover:bg-white/12 text-white/90"
                }`}
              >
                {isScanningFrame && scanMode === "faces" ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ScanFace className="w-3.5 h-3.5" />
                )}
                <span>Лица</span>
              </button>

              {onRunCrossSearch && (
                <button
                  type="button"
                  disabled={!query.trim() || crossSearchPending}
                  onClick={() => onRunCrossSearch(query)}
                  className="px-2.5 py-1.5 text-[11px] font-medium border border-purple-400/45 bg-purple-500/15 hover:bg-purple-500/25 disabled:opacity-40 text-purple-100 flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {crossSearchPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Radar className="w-3.5 h-3.5" />
                  )}
                  <span>По рою</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Results Body */}
        <div className="flex-1 overflow-y-auto p-3 sm:p-4 flex flex-col gap-4 text-xs">
          {/* Cross-Camera Swarm Search Results */}
          {(crossSearchPending || crossSearchHits.length > 0) && (
            <div className="border border-purple-400/35 bg-purple-950/20 p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-mono uppercase tracking-wider text-purple-200 flex items-center gap-1.5">
                  <Radar className="w-3.5 h-3.5" />
                  {crossSearchPending
                    ? "Опрос камер роя..."
                    : `Найдено в рое (${crossSearchHits.length})`}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                {crossSearchHits.map((hit) => {
                  const matchedNode = meshNodes.find((n) => n.nodeId === hit.nodeId);
                  return (
                    <div
                      key={`${hit.nodeId}_${hit.ts}`}
                      className="flex items-start gap-2.5 border border-white/12 bg-black/45 p-2"
                    >
                      {hit.imageJpg && (
                        <img
                          src={hit.imageJpg}
                          alt={hit.nodeName}
                          className="w-16 h-12 object-cover border border-white/15 shrink-0"
                        />
                      )}
                      <div className="flex-1 min-w-0 flex flex-col gap-0.5">
                        <span className="font-semibold text-white truncate">
                          {hit.nodeName}
                        </span>
                        <p className="text-[11px] text-white/80 leading-snug">
                          {hit.matchText}
                        </p>
                      </div>
                      {matchedNode && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectNode(matchedNode);
                            onClose();
                          }}
                          className="px-2.5 py-1.5 bg-purple-500/25 border border-purple-400/50 text-purple-100 text-[10px] font-mono shrink-0 cursor-pointer"
                        >
                          Открыть
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Web Search Grounded Result */}
          {(isSearchingWeb || webResult || webError) && (
            <div className="border border-sky-500/35 bg-sky-950/20 p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-mono uppercase tracking-wider text-sky-300 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5" />
                  {isSearchingWeb
                    ? "Поиск информации в сети..."
                    : `Найдено по запросу: ${webResult?.query ?? query}`}
                </span>
                {!isSearchingWeb && (
                  <button
                    type="button"
                    onClick={() => {
                      setWebResult(null);
                      setWebError(null);
                    }}
                    className="text-white/45 hover:text-white cursor-pointer"
                    aria-label="Скрыть результат поиска"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {isSearchingWeb && (
                <div className="flex items-center gap-2 text-sky-200/80 text-[11px] py-1">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Подбираю сведения...</span>
                </div>
              )}

              {webError && <p className="text-[11px] text-rose-300">{webError}</p>}

              {webResult && !isSearchingWeb && (
                <>
                  <p className="text-white/92 leading-relaxed whitespace-pre-line">
                    {webResult.answer}
                  </p>
                  {webResult.sources.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1 border-t border-white/10">
                      {webResult.sources.map((src) => (
                        <a
                          key={src.url}
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[10px] text-sky-300 hover:text-sky-200 bg-sky-950/50 border border-sky-500/30 px-2 py-0.5 max-w-full truncate"
                        >
                          <ExternalLink className="w-2.5 h-2.5 shrink-0" />
                          <span className="truncate">{src.title}</span>
                        </a>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Frame Scan Results (OCR texts & Faces) */}
          {(snapshotUrl || isScanningFrame || scanError || frameResult) && (
            <div className="border border-amber-500/30 bg-white/[0.03] p-3 flex flex-col gap-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  {snapshotUrl && (
                    <img
                      src={snapshotUrl}
                      alt="Снимок кадра"
                      className="w-16 h-12 object-cover border border-white/15 shrink-0"
                    />
                  )}
                  <div className="min-w-0 flex flex-col gap-0.5">
                    <span className="text-[10px] font-mono uppercase tracking-wider text-amber-300">
                      {isScanningFrame ? "Анализ кадра..." : "Результат сканирования кадра"}
                    </span>
                    {frameResult?.summary && !isScanningFrame && (
                      <p className="text-[11px] text-white/85 leading-snug">
                        {frameResult.summary}
                      </p>
                    )}
                    {scanError && (
                      <p className="text-[11px] text-rose-300">{scanError}</p>
                    )}
                  </div>
                </div>
                {captureSearchFrame && (
                  <button
                    type="button"
                    disabled={isScanningFrame}
                    onClick={() => void runFrameScan(scanMode)}
                    className="p-1.5 border border-white/15 text-white/65 hover:text-white disabled:opacity-40 cursor-pointer shrink-0"
                    title="Переснять кадр"
                    aria-label="Переснять кадр"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isScanningFrame ? "animate-spin" : ""}`} />
                  </button>
                )}
              </div>

              {/* Recognized Texts */}
              {frameResult && frameResult.texts.length > 0 && (
                <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
                  <span className="text-[10px] font-mono uppercase tracking-wider text-sky-300 flex items-center gap-1.5">
                    <ScanText className="w-3.5 h-3.5" /> Распознанные тексты ({frameResult.texts.length})
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {frameResult.texts.map((item, idx) => (
                      <div
                        key={`${item.text}-${idx}`}
                        className="flex items-start justify-between gap-2 border border-white/10 bg-black/40 p-2"
                      >
                        <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[9px] font-mono uppercase text-sky-300 bg-sky-950/60 border border-sky-500/30 px-1 py-0.5">
                              {TEXT_CATEGORY_LABELS[item.category]}
                            </span>
                            <button
                              type="button"
                              onClick={() => setQuery(item.text)}
                              className="text-left font-medium text-white hover:text-sky-200 break-words cursor-pointer"
                              title="Искать в памяти"
                            >
                              {item.text}
                            </button>
                          </div>
                          {item.context && (
                            <span className="text-[10.5px] text-white/55">
                              {item.context}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void runWebSearch(item.searchQuery || item.text, item.context)
                          }
                          className="px-2 py-1 text-[10px] font-mono bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/35 text-sky-200 shrink-0 flex items-center gap-1 cursor-pointer"
                          title="Найти информацию в сети"
                        >
                          <Globe className="w-3 h-3" />
                          <span>Инфо</span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Recognized Faces / People */}
              {frameResult && frameResult.faces.length > 0 && (
                <div className="flex flex-col gap-1.5 pt-2 border-t border-white/10">
                  <span className="text-[10px] font-mono uppercase tracking-wider text-emerald-300 flex items-center gap-1.5">
                    <ScanFace className="w-3.5 h-3.5" /> Лица и люди в кадре ({frameResult.faces.length})
                  </span>
                  <div className="flex flex-col gap-1.5">
                    {frameResult.faces.map((face, idx) => (
                      <div
                        key={`${face.label}-${idx}`}
                        className={`flex items-start justify-between gap-2 border p-2 ${
                          face.matchedName
                            ? "border-emerald-500/40 bg-emerald-950/20"
                            : "border-white/10 bg-black/40"
                        }`}
                      >
                        <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-white">
                              {face.matchedName || face.label}
                            </span>
                            {face.matchedName && (
                              <span className="text-[9.5px] font-mono text-emerald-300 bg-emerald-950/70 border border-emerald-500/35 px-1.5 py-0.5">
                                память · {face.matchConfidence}%
                              </span>
                            )}
                            {face.expression && (
                              <span className="text-[10px] text-white/55">
                                ({face.expression})
                              </span>
                            )}
                          </div>
                          {face.appearance && (
                            <span className="text-[10.5px] text-white/70">
                              {face.appearance}
                            </span>
                          )}
                          {face.nametagOrHint && (
                            <span className="text-[10.5px] text-sky-300">
                              Надпись/бейдж: {face.nametagOrHint}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-col gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setQuery(
                                face.matchedName ||
                                  face.nametagOrHint ||
                                  face.appearance.split(",")[0]?.trim() ||
                                  face.label
                              )
                            }
                            className="px-2 py-1 text-[10px] font-mono bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-200 cursor-pointer"
                          >
                            В памяти
                          </button>
                          {face.nametagOrHint && (
                            <button
                              type="button"
                              onClick={() =>
                                void runWebSearch(face.nametagOrHint, face.appearance)
                              }
                              className="px-2 py-1 text-[10px] font-mono bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/35 text-sky-200 cursor-pointer"
                            >
                              В сети
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Quick Suggested Queries */}
              {frameResult && frameResult.suggestedQueries.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-2 border-t border-white/10">
                  {frameResult.suggestedQueries.map((sq) => (
                    <button
                      key={sq}
                      type="button"
                      onClick={() => void runWebSearch(sq)}
                      className="px-2 py-1 text-[10.5px] border border-white/15 bg-white/5 hover:bg-white/12 text-white/85 cursor-pointer flex items-center gap-1"
                    >
                      <Search className="w-2.5 h-2.5 opacity-60" />
                      <span>{sq}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Current Local Scene */}
          {sceneDescription && (!lowerQuery || sceneDescription.toLowerCase().includes(lowerQuery)) && (
            <div className="border border-white/10 bg-white/[0.03] p-3 flex flex-col gap-1.5">
              <span className="text-[10px] font-mono uppercase tracking-wider text-amber-400 flex items-center gap-1.5">
                <Eye className="w-3.5 h-3.5" /> Текущая сцена (главная камера)
              </span>
              <p className="text-white/90 leading-snug">{sceneDescription}</p>
            </div>
          )}

          {/* People Results */}
          <div className="flex flex-col gap-2">
            <span className="text-[10px] font-mono uppercase tracking-wider text-emerald-400 flex items-center gap-1.5">
              <User className="w-3.5 h-3.5" /> Люди в памяти ({filteredPeople.length})
            </span>
            {filteredPeople.length === 0 ? (
              <p className="text-white/40 text-[11px] py-1">Люди не найдены.</p>
            ) : (
              <div className="grid grid-cols-1 gap-2">
                {filteredPeople.map((p) => (
                  <div
                    key={p.id}
                    className="border border-white/10 bg-white/[0.02] p-2.5 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-white">{p.name}</span>
                      {p.role && <span className="text-[10px] text-emerald-300">{p.role}</span>}
                    </div>
                    {p.appearance && (
                      <p className="text-[11px] text-white/75">Приметы: {p.appearance}</p>
                    )}
                    {p.notes && <p className="text-[11px] text-white/60">{p.notes}</p>}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Facts / Memories Results */}
          <div className="flex flex-col gap-2">
            <span className="text-[10px] font-mono uppercase tracking-wider text-sky-400 flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5" /> Факты и заметки ({filteredMemories.length})
            </span>
            {filteredMemories.length === 0 ? (
              <p className="text-white/40 text-[11px] py-1">Записи не найдены.</p>
            ) : (
              <div className="grid grid-cols-1 gap-2">
                {filteredMemories.map((m) => (
                  <div
                    key={m.id}
                    className="border border-white/10 bg-white/[0.02] p-2.5 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-white">{m.title}</span>
                      <span className="text-[9px] font-mono text-sky-300 uppercase px-1 py-0.2 bg-sky-950/60 border border-sky-500/30">
                        {m.category}
                      </span>
                    </div>
                    <p className="text-[11px] text-white/80">{m.content}</p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Connected Device Streams & Entities */}
          <div className="flex flex-col gap-2">
            <span className="text-[10px] font-mono uppercase tracking-wider text-purple-400 flex items-center gap-1.5">
              <Radio className="w-3.5 h-3.5" /> Видеопотоки и объекты с других устройств ({filteredNodes.length})
            </span>
            {filteredNodes.length === 0 ? (
              <p className="text-white/40 text-[11px] py-1">Нет активных внешних камер.</p>
            ) : (
              <div className="grid grid-cols-1 gap-2">
                {filteredNodes.map((node) => (
                  <div
                    key={node.nodeId}
                    className="border border-white/12 bg-white/[0.03] p-2.5 flex items-center justify-between gap-3 cursor-pointer hover:border-white/30 transition-colors"
                    onClick={() => {
                      onSelectNode(node);
                      onClose();
                    }}
                  >
                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-white truncate">{node.name}</span>
                        {node.p2pStatus === "open" && (
                          <span className="text-[8px] font-mono text-emerald-400 bg-emerald-950 px-1 py-0.2">
                            P2P
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-white/70 truncate">
                        {node.scene || "Сцена активна"}
                      </p>
                      {node.entities.length > 0 && (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {node.entities.slice(0, 4).map((ent, idx) => (
                            <span
                              key={idx}
                              className="text-[9px] font-mono bg-white/10 px-1 py-0.2 text-white/90"
                            >
                              {ent.matchedName || ent.label}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="px-2.5 py-1.5 bg-white/15 hover:bg-white/25 text-white text-[10px] font-mono shrink-0"
                    >
                      Открыть
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </MobileBottomSheet>
  );
}
