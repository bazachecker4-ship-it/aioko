import type { DiscoveredMeshRoom } from "../hooks/useMultiDeviceMesh";
import type { MemoryTombstone } from "../types";
import type { DetectedFaceInput, DetectedObjectInput } from "./fastObjectTracker";

const LABEL_ALIASES_KEY = "oko_label_aliases_v1";
const SPATIAL_CACHE_KEY = "oko_spatial_cache_v1";
const MESH_ROOMS_CACHE_KEY = "oko_mesh_rooms_cache_v1";
const TOMBSTONES_KEY = "oko_memory_tombstones_v1";
const TOMBSTONE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export interface LabelAliasEntry {
  rawKey: string;
  rawLabel: string;
  customLabel: string;
  kind?: "person" | "object" | "action" | "device" | "text" | "hazard";
  notes?: string;
  color?: string;
  segmented?: boolean;
  updatedAtMs: number;
}

export interface LocalSpatialCache {
  sceneDescription: string;
  objects: DetectedObjectInput[];
  faces: DetectedFaceInput[];
  updatedAtMs: number;
}

export function normalizeAliasKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function loadLocalLabelAliases(): LabelAliasEntry[] {
  try {
    const raw = localStorage.getItem(LABEL_ALIASES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (e): e is LabelAliasEntry =>
          Boolean(
            e &&
              typeof e.rawKey === "string" &&
              typeof e.customLabel === "string" &&
              e.customLabel.trim()
          )
      )
      .slice(0, 120);
  } catch {
    return [];
  }
}

export function saveLocalLabelAlias(
  rawLabel: string,
  customLabel: string,
  kind?: "person" | "object" | "action" | "device" | "text" | "hazard",
  notes?: string,
  color?: string
): LabelAliasEntry[] {
  const cleanRaw = rawLabel.trim().slice(0, 48);
  const cleanCustom = customLabel.trim().slice(0, 48);
  const rawKey = normalizeAliasKey(cleanRaw);
  if (!rawKey || !cleanCustom) return loadLocalLabelAliases();

  const existing = loadLocalLabelAliases().filter((e) => e.rawKey !== rawKey);
  const next: LabelAliasEntry[] = [
    {
      rawKey,
      rawLabel: cleanRaw,
      customLabel: cleanCustom,
      kind,
      notes: notes ? notes.trim().slice(0, 160) : undefined,
      color: color ? color.trim() : undefined,
      updatedAtMs: Date.now(),
    },
    ...existing,
  ].slice(0, 120);

  try {
    localStorage.setItem(LABEL_ALIASES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
  return next;
}

export function removeLocalLabelAlias(rawKey: string): LabelAliasEntry[] {
  const next = loadLocalLabelAliases().filter((e) => e.rawKey !== rawKey);
  try {
    localStorage.setItem(LABEL_ALIASES_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function buildAliasLookupMap(
  aliases: LabelAliasEntry[]
): Map<string, LabelAliasEntry> {
  const map = new Map<string, LabelAliasEntry>();
  for (const entry of aliases) {
    map.set(entry.rawKey, entry);
  }
  return map;
}

export function resolveLabelWithAliases(
  rawLabel: string,
  aliasMap: Map<string, LabelAliasEntry>
): string {
  const key = normalizeAliasKey(rawLabel);
  if (!key) return rawLabel;
  const hit = aliasMap.get(key);
  return hit ? hit.customLabel : rawLabel;
}

export function loadLocalSpatialCache(): LocalSpatialCache | null {
  try {
    const raw = localStorage.getItem(SPATIAL_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LocalSpatialCache>;
    if (!parsed || typeof parsed.updatedAtMs !== "number") return null;
    // Keep spatial snapshot relevant for 24h locally
    if (Date.now() - parsed.updatedAtMs > 24 * 60 * 60 * 1000) return null;
    return {
      sceneDescription:
        typeof parsed.sceneDescription === "string" ? parsed.sceneDescription : "",
      objects: Array.isArray(parsed.objects) ? parsed.objects.slice(0, 15) : [],
      faces: Array.isArray(parsed.faces) ? parsed.faces.slice(0, 4) : [],
      updatedAtMs: parsed.updatedAtMs,
    };
  } catch {
    return null;
  }
}

export function saveLocalSpatialCache(cache: LocalSpatialCache): void {
  try {
    const compact: LocalSpatialCache = {
      sceneDescription: cache.sceneDescription.slice(0, 240),
      objects: cache.objects.slice(0, 15).map((o) => ({
        kind: o.kind,
        label: o.label.slice(0, 32),
        action: o.action?.slice(0, 36),
        detail: o.detail?.slice(0, 36),
        distance: o.distance?.slice(0, 12),
        depth: o.depth,
        plane: o.plane,
        ymin: Number(o.ymin.toFixed(3)),
        xmin: Number(o.xmin.toFixed(3)),
        ymax: Number(o.ymax.toFixed(3)),
        xmax: Number(o.xmax.toFixed(3)),
      })),
      faces: cache.faces.slice(0, 4).map((f) => ({
        label: f.label,
        matchedName: f.matchedName,
        matchConfidence: f.matchConfidence,
        expression: f.expression,
        depth: f.depth,
        ymin: Number(f.ymin.toFixed(3)),
        xmin: Number(f.xmin.toFixed(3)),
        ymax: Number(f.ymax.toFixed(3)),
        xmax: Number(f.xmax.toFixed(3)),
      })),
      updatedAtMs: cache.updatedAtMs,
    };
    localStorage.setItem(SPATIAL_CACHE_KEY, JSON.stringify(compact));
  } catch {
    // ignore quota errors
  }
}

export function loadLocalMeshRoomsCache(): DiscoveredMeshRoom[] {
  try {
    const raw = localStorage.getItem(MESH_ROOMS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DiscoveredMeshRoom[]).slice(0, 12) : [];
  } catch {
    return [];
  }
}

export function saveLocalMeshRoomsCache(rooms: DiscoveredMeshRoom[]): void {
  try {
    localStorage.setItem(MESH_ROOMS_CACHE_KEY, JSON.stringify(rooms.slice(0, 12)));
  } catch {
    // ignore
  }
}

export function estimateLocalCacheSizeKb(): number {
  try {
    let totalBytes = 0;
    const keys = [
      "oko_settings_v1",
      "oko_people_v1",
      "oko_memories_v1",
      "oko_room_pins_v1",
      LABEL_ALIASES_KEY,
      SPATIAL_CACHE_KEY,
      MESH_ROOMS_CACHE_KEY,
    ];
    for (const k of keys) {
      const val = localStorage.getItem(k);
      if (val) totalBytes += (val.length + k.length) * 2;
    }
    return Number((totalBytes / 1024).toFixed(1));
  } catch {
    return 0;
  }
}

export function clearVolatileLocalCaches(): void {
  try {
    localStorage.removeItem(SPATIAL_CACHE_KEY);
    localStorage.removeItem(MESH_ROOMS_CACHE_KEY);
    localStorage.removeItem(LABEL_ALIASES_KEY);
  } catch {
    // ignore
  }
}

export function loadMemoryTombstones(): MemoryTombstone[] {
  try {
    const raw = localStorage.getItem(TOMBSTONES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - TOMBSTONE_TTL_MS;
    return parsed
      .filter(
        (t): t is MemoryTombstone =>
          Boolean(
            t &&
              typeof t.id === "string" &&
              (t.kind === "person" || t.kind === "memory" || t.kind === "alias") &&
              typeof t.deletedAtMs === "number" &&
              t.deletedAtMs >= cutoff
          )
      )
      .slice(-200);
  } catch {
    return [];
  }
}

export function recordMemoryTombstone(
  id: string,
  kind: "person" | "memory" | "alias",
  deletedAtMs = Date.now()
): MemoryTombstone[] {
  const existing = loadMemoryTombstones().filter((t) => !(t.id === id && t.kind === kind));
  const next = [...existing, { id, kind, deletedAtMs }].slice(-200);
  try {
    localStorage.setItem(TOMBSTONES_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function mergeMemoryTombstones(incoming: MemoryTombstone[]): MemoryTombstone[] {
  if (!Array.isArray(incoming) || incoming.length === 0) return loadMemoryTombstones();
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  const map = new Map<string, MemoryTombstone>();
  for (const t of [...loadMemoryTombstones(), ...incoming]) {
    if (!t || typeof t.id !== "string" || typeof t.deletedAtMs !== "number" || t.deletedAtMs < cutoff) {
      continue;
    }
    const key = `${t.kind}:${t.id}`;
    const prev = map.get(key);
    if (!prev || t.deletedAtMs > prev.deletedAtMs) {
      map.set(key, t);
    }
  }
  const next = Array.from(map.values()).slice(-200);
  try {
    localStorage.setItem(TOMBSTONES_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function mergeRemoteLabelAliases(
  incoming: Array<Omit<LabelAliasEntry, "rawKey"> & { rawKey?: string }>,
  tombstones: MemoryTombstone[]
): LabelAliasEntry[] {
  const current = loadLocalLabelAliases();
  const map = new Map<string, LabelAliasEntry>();
  for (const entry of current) {
    map.set(entry.rawKey, entry);
  }
  const deletedMap = new Map<string, number>();
  for (const t of tombstones) {
    if (t.kind === "alias") deletedMap.set(t.id, t.deletedAtMs);
  }

  let changed = false;
  for (const raw of incoming) {
    const rawLabel = typeof raw.rawLabel === "string" ? raw.rawLabel.trim().slice(0, 48) : "";
    const customLabel =
      typeof raw.customLabel === "string" ? raw.customLabel.trim().slice(0, 48) : "";
    if (!rawLabel || !customLabel) continue;
    const rawKey = raw.rawKey?.trim() || normalizeAliasKey(rawLabel);
    if (!rawKey) continue;
    const deletedAt = deletedMap.get(rawKey) || 0;
    const incomingTs = typeof raw.updatedAtMs === "number" ? raw.updatedAtMs : Date.now();
    if (deletedAt >= incomingTs) continue;
    const prev = map.get(rawKey);
    if (!prev || incomingTs > prev.updatedAtMs) {
      map.set(rawKey, {
        rawKey,
        rawLabel,
        customLabel,
        kind: raw.kind,
        notes: raw.notes?.trim().slice(0, 160),
        color: raw.color?.trim(),
        segmented: raw.segmented,
        updatedAtMs: incomingTs,
      });
      changed = true;
    }
  }

  for (const [rawKey, delTs] of deletedMap.entries()) {
    const prev = map.get(rawKey);
    if (prev && delTs > prev.updatedAtMs) {
      map.delete(rawKey);
      changed = true;
    }
  }

  const next = Array.from(map.values())
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    .slice(0, 120);
  if (changed) {
    try {
      localStorage.setItem(LABEL_ALIASES_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}
