import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import { Search, Mic, MicOff, X, Radio, User, BookOpen, Sparkles, Eye } from "lucide-react";
import type { PersonMemory, FactMemory, MeshNodeTelemetry } from "../types";

interface VoiceSearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  people: PersonMemory[];
  memories: FactMemory[];
  meshNodes: MeshNodeTelemetry[];
  sceneDescription: string;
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
  onSelectNode,
  onNotice,
}: VoiceSearchModalProps) {
  const [query, setQuery] = useState("");
  const [isListening, setIsListening] = useState(false);
  const recognitionRef = useRef<any>(null);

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

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-md p-4 animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl bg-neutral-950 border border-white/20 text-white shadow-2xl overflow-hidden flex flex-col max-h-[85dvh]"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Голосовой поиск по памяти и камерам"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-white/10 bg-white/[0.02]">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-5 h-5 text-amber-400" />
            <h2 className="text-sm font-semibold tracking-wide">
              Голосовой поиск по памяти и камерам
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 flex items-center justify-center text-white/60 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors"
            aria-label="Закрыть поиск"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Input Bar */}
        <div className="p-4 border-b border-white/10 flex items-center gap-2.5 bg-neutral-900/50">
          <div className="relative flex-1 flex items-center">
            <Search className="absolute left-3.5 w-4 h-4 text-white/40" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Спросите про людей, факты, ключи или камеры..."
              className="w-full bg-black/60 border border-white/15 pl-10 pr-4 py-2.5 text-xs text-white placeholder-white/40 focus:outline-none focus:border-white/50 transition-colors"
              autoFocus
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-3 text-white/40 hover:text-white text-xs"
              >
                Очистить
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={isListening ? stopListening : startListening}
            className={`px-4 py-2.5 flex items-center gap-2 text-xs font-medium border transition-all ${
              isListening
                ? "bg-red-500/20 border-red-500/60 text-red-300 animate-pulse"
                : "bg-white/10 hover:bg-white/20 border-white/20 text-white"
            }`}
          >
            {isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            <span>{isListening ? "Слушаю..." : "Голос"}</span>
          </button>
        </div>

        {/* Results Body */}
        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4 text-xs">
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
    </div>
  );
}
