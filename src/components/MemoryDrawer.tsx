import { useMemo, useState } from "react";
import {
  Cloud,
  HardDrive,
  LogOut,
  Plus,
  Search,
  Trash2,
  X,
  Edit3,
  Check,
} from "lucide-react";
import type { User } from "firebase/auth";
import type { FactMemory, MemoryCategory, PersonMemory } from "../types";

interface MemoryDrawerProps {
  isOpen: boolean;
  user: User | null;
  authLoading: boolean;
  people: PersonMemory[];
  memories: FactMemory[];
  onClose: () => void;
  onSignIn: () => void;
  onSignOut: () => void;
  onSavePerson: (input: {
    id?: string;
    name: string;
    role: string;
    appearance: string;
    notes: string;
    tags: string[];
  }) => Promise<void>;
  onDeletePerson: (id: string) => Promise<void>;
  onSaveMemory: (input: {
    id?: string;
    title: string;
    content: string;
    category: MemoryCategory;
  }) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  fact: "Факт",
  note: "Заметка",
  location: "Место",
  task: "Задача",
};

export function MemoryDrawer({
  isOpen,
  user,
  authLoading,
  people,
  memories,
  onClose,
  onSignIn,
  onSignOut,
  onSavePerson,
  onDeletePerson,
  onSaveMemory,
  onDeleteMemory,
}: MemoryDrawerProps) {
  const [tab, setTab] = useState<"people" | "facts">("people");
  const [query, setQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Person form state
  const [editingPersonId, setEditingPersonId] = useState<string | undefined>(
    undefined
  );
  const [pName, setPName] = useState("");
  const [pRole, setPRole] = useState("");
  const [pAppearance, setPAppearance] = useState("");
  const [pNotes, setPNotes] = useState("");
  const [pTags, setPTags] = useState("");

  // Fact form state
  const [editingMemoryId, setEditingMemoryId] = useState<string | undefined>(
    undefined
  );
  const [mTitle, setMTitle] = useState("");
  const [mContent, setMContent] = useState("");
  const [mCategory, setMCategory] = useState<MemoryCategory>("fact");

  const q = query.trim().toLowerCase();

  const filteredPeople = useMemo(() => {
    if (!q) return people;
    return people.filter((p) =>
      [p.name, p.role, p.appearance, p.notes, p.tags.join(" ")]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [people, q]);

  const filteredMemories = useMemo(() => {
    if (!q) return memories;
    return memories.filter((m) =>
      [m.title, m.content, CATEGORY_LABELS[m.category]]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [memories, q]);

  if (!isOpen) return null;

  const resetForms = () => {
    setEditingPersonId(undefined);
    setPName("");
    setPRole("");
    setPAppearance("");
    setPNotes("");
    setPTags("");
    setEditingMemoryId(undefined);
    setMTitle("");
    setMContent("");
    setMCategory("fact");
    setFormError(null);
    setShowAdd(false);
  };

  const openEditPerson = (p: PersonMemory) => {
    setTab("people");
    setEditingPersonId(p.id);
    setPName(p.name);
    setPRole(p.role);
    setPAppearance(p.appearance);
    setPNotes(p.notes);
    setPTags(p.tags.join(", "));
    setFormError(null);
    setShowAdd(true);
  };

  const openEditMemory = (m: FactMemory) => {
    setTab("facts");
    setEditingMemoryId(m.id);
    setMTitle(m.title);
    setMContent(m.content);
    setMCategory(m.category);
    setFormError(null);
    setShowAdd(true);
  };

  const handleSubmitPerson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pName.trim()) {
      setFormError("Укажите имя человека.");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await onSavePerson({
        id: editingPersonId,
        name: pName.trim(),
        role: pRole.trim(),
        appearance: pAppearance.trim(),
        notes: pNotes.trim(),
        tags: pTags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
          .slice(0, 8),
      });
      resetForms();
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Не удалось сохранить запись."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mTitle.trim() || !mContent.trim()) {
      setFormError("Заполните заголовок и описание.");
      return;
    }
    setBusy(true);
    setFormError(null);
    try {
      await onSaveMemory({
        id: editingMemoryId,
        title: mTitle.trim(),
        content: mContent.trim(),
        category: mCategory,
      });
      resetForms();
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Не удалось сохранить факт."
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <aside
        className="w-full max-w-md h-full bg-neutral-950/92 text-white border-l border-white/10 flex flex-col hud-safe-top hud-safe-bottom"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Память ассистента"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-4 pb-3 border-b border-white/10">
          <div className="flex items-center gap-2 min-w-0">
            <h2 className="text-sm font-semibold tracking-tight whitespace-nowrap">
              Память
            </h2>
            <span aria-hidden="true" className="text-white/30">
              ·
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-white/55 whitespace-nowrap">
              {user ? (
                <>
                  <Cloud className="w-3 h-3" /> облако
                </>
              ) : (
                <>
                  <HardDrive className="w-3 h-3" /> локально
                </>
              )}
            </span>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="min-w-[44px] min-h-[44px] -mr-2 flex items-center justify-center text-white/65 hover:text-white transition-colors cursor-pointer"
            aria-label="Закрыть память"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Cloud sync strip */}
        <div className="px-5 py-2.5 border-b border-white/10 flex items-center justify-between gap-3">
          {user ? (
            <>
              <p className="text-xs text-white/70 truncate">
                {user.displayName || user.email || "Аккаунт Google"}
              </p>
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex items-center gap-1.5 text-[11px] font-mono text-white/60 hover:text-white transition-colors whitespace-nowrap shrink-0 min-h-[36px] px-1 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                Выйти
              </button>
            </>
          ) : (
            <>
              <p className="text-[11px] text-white/55 leading-snug">
                Войдите, чтобы синхронизировать людей и факты между устройствами.
              </p>
              <button
                type="button"
                disabled={authLoading}
                onClick={onSignIn}
                className="text-xs font-medium text-white bg-white/12 hover:bg-white/20 px-3 py-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {authLoading ? "Вход..." : "Google"}
              </button>
            </>
          )}
        </div>

        {/* Tabs + add trigger */}
        <div className="px-5 pt-3 pb-2 flex items-center justify-between gap-3">
          <div className="flex items-center gap-4 text-xs font-medium">
            <button
              type="button"
              onClick={() => {
                setTab("people");
                setShowAdd(false);
                setFormError(null);
              }}
              className={`pb-1.5 border-b transition-colors whitespace-nowrap cursor-pointer ${
                tab === "people"
                  ? "text-white border-white"
                  : "text-white/50 border-transparent hover:text-white/80"
              }`}
            >
              Люди <span className="font-mono text-[10px] tabular-nums opacity-70">{people.length}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTab("facts");
                setShowAdd(false);
                setFormError(null);
              }}
              className={`pb-1.5 border-b transition-colors whitespace-nowrap cursor-pointer ${
                tab === "facts"
                  ? "text-white border-white"
                  : "text-white/50 border-transparent hover:text-white/80"
              }`}
            >
              Факты <span className="font-mono text-[10px] tabular-nums opacity-70">{memories.length}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              if (showAdd) {
                resetForms();
              } else {
                setEditingPersonId(undefined);
                setEditingMemoryId(undefined);
                setFormError(null);
                setShowAdd(true);
              }
            }}
            className="inline-flex items-center gap-1 text-xs font-medium text-white/85 hover:text-white min-h-[36px] px-2 cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            {showAdd ? "Скрыть" : "Добавить"}
          </button>
        </div>

        {/* Search */}
        {!showAdd && (
          <div className="px-5 pb-3">
            <div className="flex items-center gap-2 border-b border-white/15 py-1.5">
              <Search className="w-3.5 h-3.5 text-white/40 shrink-0" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  tab === "people"
                    ? "Поиск по имени, роли или приметам..."
                    : "Поиск по фактам и заметкам..."
                }
                className="w-full bg-transparent text-xs text-white placeholder:text-white/35 focus:outline-none"
              />
            </div>
          </div>
        )}

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-5 pb-6">
          {showAdd && tab === "people" && (
            <form onSubmit={handleSubmitPerson} className="flex flex-col gap-3 pt-2">
              <input
                type="text"
                value={pName}
                onChange={(e) => setPName(e.target.value)}
                placeholder="Имя *"
                maxLength={100}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none"
              />
              <input
                type="text"
                value={pRole}
                onChange={(e) => setPRole(e.target.value)}
                placeholder="Роль (коллега, друг, клиент...)"
                maxLength={120}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none"
              />
              <input
                type="text"
                value={pAppearance}
                onChange={(e) => setPAppearance(e.target.value)}
                placeholder="Приметы с камеры (очки, синяя куртка...)"
                maxLength={400}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none"
              />
              <textarea
                value={pNotes}
                onChange={(e) => setPNotes(e.target.value)}
                placeholder="Заметки, контекст, предпочтения..."
                maxLength={1200}
                rows={3}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none resize-none"
              />
              <input
                type="text"
                value={pTags}
                onChange={(e) => setPTags(e.target.value)}
                placeholder="Теги через запятую"
                maxLength={200}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none"
              />
              {formError && (
                <p className="text-[11px] text-rose-300">{formError}</p>
              )}
              <div className="flex items-center gap-3 pt-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 bg-white text-black px-4 py-2 text-xs font-semibold hover:bg-white/90 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  {editingPersonId ? "Обновить" : "Сохранить"}
                </button>
                <button
                  type="button"
                  onClick={resetForms}
                  className="text-xs text-white/60 hover:text-white py-2 px-2 cursor-pointer"
                >
                  Отмена
                </button>
              </div>
            </form>
          )}

          {showAdd && tab === "facts" && (
            <form onSubmit={handleSubmitMemory} className="flex flex-col gap-3 pt-2">
              <div className="flex items-center gap-3 text-[11px]">
                {(["fact", "note", "location", "task"] as MemoryCategory[]).map(
                  (cat) => (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setMCategory(cat)}
                      className={`py-1 border-b transition-colors cursor-pointer ${
                        mCategory === cat
                          ? "text-white border-white font-medium"
                          : "text-white/45 border-transparent hover:text-white/75"
                      }`}
                    >
                      {CATEGORY_LABELS[cat]}
                    </button>
                  )
                )}
              </div>
              <input
                type="text"
                value={mTitle}
                onChange={(e) => setMTitle(e.target.value)}
                placeholder="Заголовок *"
                maxLength={140}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none"
              />
              <textarea
                value={mContent}
                onChange={(e) => setMContent(e.target.value)}
                placeholder="Что запомнить *"
                maxLength={1200}
                rows={4}
                className="bg-transparent border-b border-white/20 py-2 text-xs text-white placeholder:text-white/35 focus:border-white focus:outline-none resize-none"
              />
              {formError && (
                <p className="text-[11px] text-rose-300">{formError}</p>
              )}
              <div className="flex items-center gap-3 pt-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 bg-white text-black px-4 py-2 text-xs font-semibold hover:bg-white/90 transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" />
                  {editingMemoryId ? "Обновить" : "Сохранить"}
                </button>
                <button
                  type="button"
                  onClick={resetForms}
                  className="text-xs text-white/60 hover:text-white py-2 px-2 cursor-pointer"
                >
                  Отмена
                </button>
              </div>
            </form>
          )}

          {!showAdd && tab === "people" && (
            <div className="divide-y divide-white/10">
              {filteredPeople.length === 0 ? (
                <p className="text-xs text-white/45 py-8 text-center">
                  {people.length === 0
                    ? "Скажите в эфире: «Запомни, это Алексей, мой коллега» — и он появится здесь."
                    : "Ничего не найдено."}
                </p>
              ) : (
                filteredPeople.map((p) => (
                  <div key={p.id} className="py-3 flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2 text-xs">
                        <span className="font-semibold text-white truncate">
                          {p.name}
                        </span>
                        {p.role && (
                          <>
                            <span aria-hidden="true" className="text-white/30">
                              ·
                            </span>
                            <span className="text-white/55 truncate">
                              {p.role}
                            </span>
                          </>
                        )}
                      </div>
                      {p.appearance && (
                        <p className="text-[11px] text-sky-200/80 mt-0.5 leading-snug">
                          {p.appearance}
                        </p>
                      )}
                      {p.notes && (
                        <p className="text-[11px] text-white/60 mt-0.5 leading-snug">
                          {p.notes}
                        </p>
                      )}
                      {p.tags.length > 0 && (
                        <p className="text-[10px] font-mono text-white/40 mt-1">
                          {p.tags.join(" · ")}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center shrink-0">
                      <button
                        type="button"
                        onClick={() => openEditPerson(p)}
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-white/45 hover:text-white cursor-pointer"
                        aria-label={`Изменить ${p.name}`}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeletePerson(p.id)}
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-white/40 hover:text-rose-300 cursor-pointer"
                        aria-label={`Удалить ${p.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {!showAdd && tab === "facts" && (
            <div className="divide-y divide-white/10">
              {filteredMemories.length === 0 ? (
                <p className="text-xs text-white/45 py-8 text-center">
                  {memories.length === 0
                    ? "Скажите: «Запомни, ключи на верхней полке» — и ассистент сохранит это навсегда."
                    : "Ничего не найдено."}
                </p>
              ) : (
                filteredMemories.map((m) => (
                  <div key={m.id} className="py-3 flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2 text-xs">
                        <span className="font-semibold text-white truncate">
                          {m.title}
                        </span>
                        <span aria-hidden="true" className="text-white/30">
                          ·
                        </span>
                        <span className="text-[10px] font-mono text-white/50">
                          {CATEGORY_LABELS[m.category]}
                        </span>
                      </div>
                      <p className="text-[11px] text-white/65 mt-0.5 leading-snug">
                        {m.content}
                      </p>
                    </div>
                    <div className="flex items-center shrink-0">
                      <button
                        type="button"
                        onClick={() => openEditMemory(m)}
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-white/45 hover:text-white cursor-pointer"
                        aria-label={`Изменить ${m.title}`}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeleteMemory(m.id)}
                        className="min-w-[36px] min-h-[36px] flex items-center justify-center text-white/40 hover:text-rose-300 cursor-pointer"
                        aria-label={`Удалить ${m.title}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
