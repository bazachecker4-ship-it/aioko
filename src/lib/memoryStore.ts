import type { User } from "firebase/auth";
import type { Timestamp, Unsubscribe } from "firebase/firestore";
import {
  getFirebaseServices,
  handleFirestoreError,
  OperationType,
} from "./firebase";
import type { FactMemory, MemoryCategory, PersonMemory } from "../types";

const LOCAL_PEOPLE_KEY = "oko_people_v1";
const LOCAL_MEMORIES_KEY = "oko_memories_v1";
const ID_SAFE_RE = /^[a-zA-Z0-9_-]+$/;
const VALID_CATEGORIES = new Set<MemoryCategory>([
  "fact",
  "note",
  "location",
  "task",
]);

function makeSafeId(prefix: string): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const raw = `${prefix}_${random}`;
  return ID_SAFE_RE.test(raw) ? raw.slice(0, 128) : `${prefix}_${Date.now()}`;
}

function clampStr(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function sanitizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const cleaned: string[] = [];
  for (const tag of tags) {
    if (typeof tag === "string") {
      const t = tag.trim().slice(0, 40);
      if (t.length > 0 && !cleaned.includes(t)) {
        cleaned.push(t);
      }
    }
    if (cleaned.length >= 8) break;
  }
  return cleaned;
}

function sanitizeCategory(value: unknown): MemoryCategory {
  if (
    typeof value === "string" &&
    VALID_CATEGORIES.has(value as MemoryCategory)
  ) {
    return value as MemoryCategory;
  }
  return "fact";
}

function toMs(val: unknown): number {
  if (typeof val === "number") return val;
  if (
    val &&
    typeof val === "object" &&
    "toMillis" in val &&
    typeof (val as Timestamp).toMillis === "function"
  ) {
    return (val as Timestamp).toMillis();
  }
  return Date.now();
}

export function loadLocalPeople(): PersonMemory[] {
  try {
    const raw = localStorage.getItem(LOCAL_PEOPLE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PersonMemory[]) : [];
  } catch {
    return [];
  }
}

export function saveLocalPeople(items: PersonMemory[]): void {
  try {
    localStorage.setItem(LOCAL_PEOPLE_KEY, JSON.stringify(items.slice(0, 100)));
  } catch {
    // ignore storage quota errors
  }
}

export function loadLocalMemories(): FactMemory[] {
  try {
    const raw = localStorage.getItem(LOCAL_MEMORIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as FactMemory[]) : [];
  } catch {
    return [];
  }
}

export function saveLocalMemories(items: FactMemory[]): void {
  try {
    localStorage.setItem(
      LOCAL_MEMORIES_KEY,
      JSON.stringify(items.slice(0, 150))
    );
  } catch {
    // ignore storage quota errors
  }
}

const ensuredProfiles = new Map<string, Promise<void>>();

async function ensureProfileReady(uid: string): Promise<void> {
  const inflight = ensuredProfiles.get(uid);
  if (inflight) return inflight;

  const task = (async () => {
    const [{ auth, db }, fs] = await Promise.all([
      getFirebaseServices(),
      import("firebase/firestore"),
    ]);
    const ref = fs.doc(db, "users", uid);
    const snap = await fs.getDoc(ref);
    if (!snap.exists()) {
      const currentUser = auth.currentUser;
      const displayName =
        clampStr(
          currentUser?.displayName ||
            currentUser?.email?.split("@")[0] ||
            "Пользователь",
          120
        ) || "Пользователь";
      await fs.setDoc(ref, {
        uid,
        displayName,
        createdAt: fs.serverTimestamp(),
        updatedAt: fs.serverTimestamp(),
      });
    }
  })().catch((err) => {
    ensuredProfiles.delete(uid);
    throw err;
  });

  ensuredProfiles.set(uid, task);
  return task;
}

export async function ensureUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  try {
    await ensureProfileReady(user.uid);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribePeople(
  uid: string,
  onData: (people: PersonMemory[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/people`;
  let cancelled = false;
  let unsubInner: Unsubscribe | null = null;

  void (async () => {
    try {
      const [{ db }, fs] = await Promise.all([
        getFirebaseServices(),
        import("firebase/firestore"),
      ]);
      if (cancelled) return;
      const q = fs.query(
        fs.collection(db, "users", uid, "people"),
        fs.where("ownerId", "==", uid),
        fs.limit(100)
      );
      unsubInner = fs.onSnapshot(
        q,
        (snapshot) => {
          const items: PersonMemory[] = snapshot.docs.map((d) => {
            const data = d.data();
            return {
              id: typeof data.id === "string" ? data.id : d.id,
              ownerId: typeof data.ownerId === "string" ? data.ownerId : uid,
              name: typeof data.name === "string" ? data.name : "",
              role: typeof data.role === "string" ? data.role : "",
              appearance:
                typeof data.appearance === "string" ? data.appearance : "",
              notes: typeof data.notes === "string" ? data.notes : "",
              tags: sanitizeTags(data.tags),
              createdAtMs: toMs(data.createdAt),
              updatedAtMs: toMs(data.updatedAt),
            };
          });
          items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
          onData(items);
        },
        (error) => {
          try {
            handleFirestoreError(error, OperationType.LIST, path);
          } catch (wrapped) {
            onError(
              wrapped instanceof Error ? wrapped : new Error(String(wrapped))
            );
          }
        }
      );
    } catch (error) {
      if (!cancelled) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  })();

  return () => {
    cancelled = true;
    unsubInner?.();
  };
}

export function subscribeMemories(
  uid: string,
  onData: (memories: FactMemory[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const path = `users/${uid}/memories`;
  let cancelled = false;
  let unsubInner: Unsubscribe | null = null;

  void (async () => {
    try {
      const [{ db }, fs] = await Promise.all([
        getFirebaseServices(),
        import("firebase/firestore"),
      ]);
      if (cancelled) return;
      const q = fs.query(
        fs.collection(db, "users", uid, "memories"),
        fs.where("ownerId", "==", uid),
        fs.limit(100)
      );
      unsubInner = fs.onSnapshot(
        q,
        (snapshot) => {
          const items: FactMemory[] = snapshot.docs.map((d) => {
            const data = d.data();
            return {
              id: typeof data.id === "string" ? data.id : d.id,
              ownerId: typeof data.ownerId === "string" ? data.ownerId : uid,
              title: typeof data.title === "string" ? data.title : "",
              content: typeof data.content === "string" ? data.content : "",
              category: sanitizeCategory(data.category),
              createdAtMs: toMs(data.createdAt),
              updatedAtMs: toMs(data.updatedAt),
            };
          });
          items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
          onData(items);
        },
        (error) => {
          try {
            handleFirestoreError(error, OperationType.LIST, path);
          } catch (wrapped) {
            onError(
              wrapped instanceof Error ? wrapped : new Error(String(wrapped))
            );
          }
        }
      );
    } catch (error) {
      if (!cancelled) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    }
  })();

  return () => {
    cancelled = true;
    unsubInner?.();
  };
}

export async function createOrUpdatePersonRemote(
  uid: string,
  existing: PersonMemory | null,
  input: {
    name: string;
    role?: string;
    appearance?: string;
    notes?: string;
    tags?: string[];
  }
): Promise<PersonMemory> {
  const name = clampStr(input.name, 100);
  if (!name) {
    throw new Error("Имя человека не может быть пустым.");
  }

  const [{ db }, fs] = await Promise.all([
    getFirebaseServices(),
    import("firebase/firestore"),
  ]);

  const now = Date.now();
  const isRemoteOwned = Boolean(
    existing && existing.ownerId === uid && ID_SAFE_RE.test(existing.id)
  );
  if (existing && isRemoteOwned) {
    const path = `users/${uid}/people/${existing.id}`;
    const role = clampStr(
      input.role !== undefined && input.role !== "" ? input.role : existing.role,
      120
    );
    const appearance = clampStr(
      input.appearance !== undefined && input.appearance !== ""
        ? input.appearance
        : existing.appearance,
      400
    );
    const mergedNotes = input.notes
      ? existing.notes && !existing.notes.includes(input.notes.trim())
        ? clampStr(`${existing.notes}; ${input.notes.trim()}`, 1200)
        : clampStr(input.notes, 1200)
      : existing.notes;
    const tags = sanitizeTags([
      ...(existing.tags || []),
      ...(input.tags || []),
    ]);

    try {
      await fs.updateDoc(fs.doc(db, "users", uid, "people", existing.id), {
        name,
        role,
        appearance,
        notes: mergedNotes,
        tags,
        updatedAt: fs.serverTimestamp(),
      });
      return {
        ...existing,
        name,
        role,
        appearance,
        notes: mergedNotes,
        tags,
        updatedAtMs: now,
      };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code || "")
          : "";
      // Only fall back to creating a fresh doc if the remote doc disappeared;
      // otherwise surface the structured Firestore error immediately.
      if (code !== "not-found") {
        handleFirestoreError(error, OperationType.UPDATE, path);
      }
    }
  }

  await ensureProfileReady(uid);
  const id = makeSafeId("per");
  const path = `users/${uid}/people/${id}`;
  const role = clampStr(input.role || "", 120);
  const appearance = clampStr(input.appearance || "", 400);
  const notes = clampStr(input.notes || "", 1200);
  const tags = sanitizeTags(input.tags || []);

  try {
    await fs.setDoc(fs.doc(db, "users", uid, "people", id), {
      id,
      ownerId: uid,
      name,
      role,
      appearance,
      notes,
      tags,
      createdAt: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }

  return {
    id,
    ownerId: uid,
    name,
    role,
    appearance,
    notes,
    tags,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export async function replacePersonRemote(
  uid: string,
  person: PersonMemory
): Promise<void> {
  const path = `users/${uid}/people/${person.id}`;
  try {
    const [{ db }, fs] = await Promise.all([
      getFirebaseServices(),
      import("firebase/firestore"),
    ]);
    await fs.updateDoc(fs.doc(db, "users", uid, "people", person.id), {
      name: clampStr(person.name, 100) || "Без имени",
      role: clampStr(person.role, 120),
      appearance: clampStr(person.appearance, 400),
      notes: clampStr(person.notes, 1200),
      tags: sanitizeTags(person.tags),
      updatedAt: fs.serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deletePersonRemote(
  uid: string,
  personId: string
): Promise<void> {
  const path = `users/${uid}/people/${personId}`;
  try {
    const [{ db }, fs] = await Promise.all([
      getFirebaseServices(),
      import("firebase/firestore"),
    ]);
    await fs.deleteDoc(fs.doc(db, "users", uid, "people", personId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createOrUpdateMemoryRemote(
  uid: string,
  existing: FactMemory | null,
  input: {
    title: string;
    content: string;
    category?: string;
  }
): Promise<FactMemory> {
  const title = clampStr(input.title, 140);
  const content = clampStr(input.content, 1200);
  if (!title || !content) {
    throw new Error("Заголовок и текст записи не могут быть пустыми.");
  }
  const category = sanitizeCategory(input.category || existing?.category);
  const now = Date.now();

  const [{ db }, fs] = await Promise.all([
    getFirebaseServices(),
    import("firebase/firestore"),
  ]);

  const isRemoteOwned = Boolean(
    existing && existing.ownerId === uid && ID_SAFE_RE.test(existing.id)
  );
  if (existing && isRemoteOwned) {
    const path = `users/${uid}/memories/${existing.id}`;
    try {
      await fs.updateDoc(fs.doc(db, "users", uid, "memories", existing.id), {
        title,
        content,
        category,
        updatedAt: fs.serverTimestamp(),
      });
      return {
        ...existing,
        title,
        content,
        category,
        updatedAtMs: now,
      };
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: unknown }).code || "")
          : "";
      if (code !== "not-found") {
        handleFirestoreError(error, OperationType.UPDATE, path);
      }
    }
  }

  await ensureProfileReady(uid);
  const id = makeSafeId("mem");
  const path = `users/${uid}/memories/${id}`;
  try {
    await fs.setDoc(fs.doc(db, "users", uid, "memories", id), {
      id,
      ownerId: uid,
      title,
      content,
      category,
      createdAt: fs.serverTimestamp(),
      updatedAt: fs.serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }

  return {
    id,
    ownerId: uid,
    title,
    content,
    category,
    createdAtMs: now,
    updatedAtMs: now,
  };
}

export async function deleteMemoryRemote(
  uid: string,
  memoryId: string
): Promise<void> {
  const path = `users/${uid}/memories/${memoryId}`;
  try {
    const [{ db }, fs] = await Promise.all([
      getFirebaseServices(),
      import("firebase/firestore"),
    ]);
    await fs.deleteDoc(fs.doc(db, "users", uid, "memories", memoryId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export function buildMemorySnapshot(
  people: PersonMemory[],
  memories: FactMemory[]
): string {
  const lines: string[] = [];
  if (people.length > 0) {
    lines.push("Люди:");
    for (const p of people.slice(0, 40)) {
      const parts = [p.name];
      if (p.role) parts.push(`роль: ${p.role}`);
      if (p.appearance) parts.push(`приметы: ${p.appearance}`);
      if (p.notes) parts.push(`заметки: ${p.notes}`);
      if (p.tags.length > 0) parts.push(`теги: ${p.tags.join(", ")}`);
      lines.push(`- ${parts.join(" | ")}`);
    }
  }
  if (memories.length > 0) {
    lines.push("Факты и заметки:");
    for (const m of memories.slice(0, 50)) {
      lines.push(`- [${m.category}] ${m.title}: ${m.content}`);
    }
  }
  return lines.join("\n").slice(0, 7500);
}

export { makeSafeId, clampStr, sanitizeTags, sanitizeCategory };
