const OUTBOX_STORAGE_KEY = "oko_offline_outbox_v1";
const MAX_OUTBOX_ITEMS = 120;

export type OutboxItemKind =
  | "mesh-drop"
  | "mesh-task"
  | "memory-sync"
  | "spatial-ping"
  | "mesh-message";

export interface OfflineOutboxItem {
  id: string;
  kind: OutboxItemKind;
  payload: Record<string, unknown>;
  createdAtMs: number;
  attempts: number;
}

function readOutbox(): OfflineOutboxItem[] {
  try {
    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is OfflineOutboxItem =>
          Boolean(
            item &&
              typeof item.id === "string" &&
              typeof item.kind === "string" &&
              item.payload &&
              typeof item.payload === "object"
          )
      )
      .slice(-MAX_OUTBOX_ITEMS);
  } catch {
    return [];
  }
}

function writeOutbox(items: OfflineOutboxItem[]): void {
  try {
    localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(items.slice(-MAX_OUTBOX_ITEMS)));
  } catch {
    // Ignore quota overflow gracefully
  }
}

export function enqueueOutbox(
  kind: OutboxItemKind,
  payload: Record<string, unknown>,
  id?: string
): OfflineOutboxItem[] {
  const existing = readOutbox();
  const nextId = id || `ob_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const deduped = existing.filter((x) => x.id !== nextId);
  const next = [
    ...deduped,
    {
      id: nextId,
      kind,
      payload,
      createdAtMs: Date.now(),
      attempts: 0,
    },
  ].slice(-MAX_OUTBOX_ITEMS);
  writeOutbox(next);
  return next;
}

export function peekOutbox(): OfflineOutboxItem[] {
  return readOutbox();
}

export function getOutboxCount(): number {
  return readOutbox().length;
}

export function removeOutboxItems(ids: string[]): OfflineOutboxItem[] {
  if (ids.length === 0) return readOutbox();
  const removeSet = new Set(ids);
  const next = readOutbox().filter((item) => !removeSet.has(item.id));
  writeOutbox(next);
  return next;
}

export function markOutboxAttempts(ids: string[]): void {
  if (ids.length === 0) return;
  const set = new Set(ids);
  const next = readOutbox()
    .map((item) => (set.has(item.id) ? { ...item, attempts: (item.attempts || 0) + 1 } : item))
    .filter((item) => item.attempts < 10);
  writeOutbox(next);
}

export function clearOutbox(): void {
  try {
    localStorage.removeItem(OUTBOX_STORAGE_KEY);
  } catch {
    // ignore
  }
}
