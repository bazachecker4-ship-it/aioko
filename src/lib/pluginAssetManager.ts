/**
 * Modular Background Plugin & Large-Asset Loader with Persistent IndexedDB Storage.
 * - Ensures zero-delay fast startup by booting the core shell first.
 * - Checks IndexedDB on the device for large data packs (/api/assets/pack/*).
 * - Streams missing files in the background via ReadableStream with real byte progress.
 * - Incrementally loads & activates Vite lazy-split React plugins and data packs as soon as ready.
 */

export type AssetEntryKind = "plugin" | "pack";

export type AssetLoadStatus =
  | "pending"
  | "checking"
  | "queued"
  | "downloading"
  | "cached"
  | "ready"
  | "paused"
  | "disabled"
  | "error";

export interface ManagedAssetItem {
  id: string;
  title: string;
  description: string;
  kind: AssetEntryKind;
  version: string;
  status: AssetLoadStatus;
  enabled: boolean;
  progressPct: number; // 0..100
  loadedBytes: number;
  totalBytes: number;
  speedKbps: number;
  fromDeviceCache: boolean;
  error?: string;
}

export interface SpatialOntologyEntry {
  k: string;
  h: number;
  plane: string;
  em: boolean;
  bandHint: string;
}

export interface EmSignatureProfile {
  id: string;
  label: string;
  freqHz: number[];
  expectedUtDelta: [number, number];
  pwmCarrierHz: number;
  rfBandMhz: number;
  harmonics: number[];
}

export interface BackgroundAssetsSnapshot {
  items: ManagedAssetItem[];
  overallPct: number;
  loadedBytes: number;
  totalBytes: number;
  readyCount: number;
  totalCount: number;
  isDownloading: boolean;
  isPaused: boolean;
  allReady: boolean;
  lastActivatedTitle: string | null;
}

interface StoredPackRecord {
  id: string;
  version: string;
  byteLength: number;
  savedAtMs: number;
  payload: unknown;
}

interface PluginDefinition {
  id: string;
  title: string;
  description: string;
  version: string;
  estimatedBytes: number;
  loader: () => Promise<unknown>;
}

interface ServerPackDescriptor {
  id: string;
  title: string;
  description: string;
  version: string;
  category: string;
  bytes: number;
  url: string;
}

const IDB_NAME = "oko_device_assets_v1";
const IDB_VERSION = 1;
const IDB_STORE = "packs";
const DISABLED_KEY = "oko_disabled_plugins_v1";

function loadDisabledIds(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(DISABLED_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr)
      ? new Set(arr.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function saveDisabledIds(ids: Set<string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DISABLED_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage quota errors
  }
}

const PLUGIN_DEFINITIONS: PluginDefinition[] = [
  {
    id: "plugin-em-vision",
    title: "Плагин ЭМ-зрения и аномалий",
    description: "Обработка контуров, фантомных аномалий и волновых колец",
    version: "1.2.0",
    estimatedBytes: 56_000,
    loader: () => import("../components/EmVisionOverlay"),
  },
  {
    id: "plugin-mesh",
    title: "Плагин роя устройств и лобби",
    description: "WebRTC 8 потоков, очередь лобби и ИИ-наблюдатель",
    version: "1.2.0",
    estimatedBytes: 108_000,
    loader: () =>
      Promise.all([
        import("../components/MeshHubDrawer"),
        import("../components/MeshLobbyModal"),
      ]),
  },
  {
    id: "plugin-voice-search",
    title: "Плагин поиска и долгой памяти",
    description: "Веб-поиск, голосовой поиск по узлам и библиотека памяти",
    version: "1.2.0",
    estimatedBytes: 62_000,
    loader: () =>
      Promise.all([
        import("../components/VoiceSearchModal"),
        import("../components/MemoryDrawer"),
      ]),
  },
  {
    id: "plugin-optics-diag",
    title: "Плагин 3D-оптики, Bluetooth и пульта",
    description: "Калибровка Cardboard, BLE-датчики и системная диагностика",
    version: "1.2.0",
    estimatedBytes: 74_000,
    loader: () =>
      Promise.all([
        import("../components/OpticsPanel"),
        import("../components/BluetoothDrawer"),
        import("../components/AgentDiagnosticDrawer"),
      ]),
  },
];

function openAssetDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readPackFromDb(id: string): Promise<StoredPackRecord | null> {
  const db = await openAssetDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(id);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as StoredPackRecord | undefined) ?? null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function writePackToDb(record: StoredPackRecord): Promise<void> {
  const db = await openAssetDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.put(record);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function clearAssetDb(): Promise<void> {
  const db = await openAssetDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

class PluginAssetManager {
  private items = new Map<string, ManagedAssetItem>();
  private orderedIds: string[] = [];
  private listeners = new Set<() => void>();
  private packPayloads = new Map<string, unknown>();
  private packReadyCallbacks = new Map<string, Set<(payload: unknown) => void>>();

  private spatialOntology: SpatialOntologyEntry[] = [];
  private emSignatures: EmSignatureProfile[] = [];
  private opticsLutLoaded = false;

  private disabledIds: Set<string> = loadDisabledIds();
  private started = false;
  private isPaused = false;
  private isRunningLoop = false;
  private activeAbortController: AbortController | null = null;
  private lastActivatedTitle: string | null = null;
  private cachedSnapshot: BackgroundAssetsSnapshot | null = null;

  constructor() {
    for (const pl of PLUGIN_DEFINITIONS) {
      const enabled = !this.disabledIds.has(pl.id);
      this.orderedIds.push(pl.id);
      this.items.set(pl.id, {
        id: pl.id,
        title: pl.title,
        description: pl.description,
        kind: "plugin",
        version: pl.version,
        status: enabled ? "pending" : "disabled",
        enabled,
        progressPct: 0,
        loadedBytes: 0,
        totalBytes: pl.estimatedBytes,
        speedKbps: 0,
        fromDeviceCache: false,
      });
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.cachedSnapshot = null;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore subscriber errors
      }
    }
  }

  public onPackReady(packId: string, cb: (payload: unknown) => void): () => void {
    let set = this.packReadyCallbacks.get(packId);
    if (!set) {
      set = new Set();
      this.packReadyCallbacks.set(packId, set);
    }
    set.add(cb);
    if (this.packPayloads.has(packId)) {
      try {
        cb(this.packPayloads.get(packId));
      } catch {
        // ignore
      }
    }
    return () => {
      set?.delete(cb);
    };
  }

  public getSpatialOntology(): readonly SpatialOntologyEntry[] {
    return this.spatialOntology;
  }

  public getEmSignatures(): readonly EmSignatureProfile[] {
    return this.emSignatures;
  }

  public isOpticsLutReady(): boolean {
    return this.opticsLutLoaded;
  }

  public isPluginReady(id: string): boolean {
    const it = this.items.get(id);
    return Boolean(it && (it.status === "ready" || it.status === "cached"));
  }

  public getSnapshot(): BackgroundAssetsSnapshot {
    if (this.cachedSnapshot) return this.cachedSnapshot;
    const list = this.orderedIds
      .map((id) => this.items.get(id))
      .filter((x): x is ManagedAssetItem => Boolean(x));

    let loadedBytes = 0;
    let totalBytes = 0;
    let readyCount = 0;
    let enabledCount = 0;
    let isDownloading = false;

    for (const item of list) {
      if (!item.enabled) continue;
      enabledCount += 1;
      const tb = Math.max(1, item.totalBytes);
      totalBytes += tb;
      const done = item.status === "ready" || item.status === "cached";
      loadedBytes += done ? tb : Math.min(tb, item.loadedBytes);
      if (done) readyCount += 1;
      if (item.status === "downloading" || item.status === "checking") {
        isDownloading = true;
      }
    }

    const totalCount = enabledCount;
    const allReady = readyCount === totalCount;
    const overallPct =
      totalBytes > 0
        ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100))
        : allReady
          ? 100
          : 0;

    this.cachedSnapshot = {
      items: list,
      overallPct,
      loadedBytes,
      totalBytes,
      readyCount,
      totalCount,
      isDownloading,
      isPaused: this.isPaused,
      allReady,
      lastActivatedTitle: this.lastActivatedTitle,
    };
    return this.cachedSnapshot;
  }

  private activatePackPayload(packId: string, payload: unknown): void {
    this.packPayloads.set(packId, payload);
    if (packId === "pack-spatial-ontology" && payload && typeof payload === "object") {
      const rec = payload as { entries?: unknown };
      if (Array.isArray(rec.entries)) {
        this.spatialOntology = rec.entries.filter(
          (e): e is SpatialOntologyEntry =>
            Boolean(e && typeof e === "object" && typeof (e as SpatialOntologyEntry).k === "string")
        );
      }
    } else if (packId === "pack-em-signatures" && payload && typeof payload === "object") {
      const rec = payload as { profiles?: unknown };
      if (Array.isArray(rec.profiles)) {
        this.emSignatures = rec.profiles.filter(
          (e): e is EmSignatureProfile =>
            Boolean(e && typeof e === "object" && typeof (e as EmSignatureProfile).id === "string")
        );
      }
    } else if (packId === "pack-optics-lut") {
      this.opticsLutLoaded = true;
    }
    const cbs = this.packReadyCallbacks.get(packId);
    if (cbs) {
      for (const cb of cbs) {
        try {
          cb(payload);
        } catch {
          // ignore callback errors
        }
      }
    }
  }

  /**
   * Starts deferred background loading after the core shell has rendered.
   * Existing cached files in IndexedDB activate immediately with 0 network bytes.
   */
  public startBackgroundPipeline(): void {
    if (this.started) return;
    this.started = true;
    this.isPaused = false;

    const schedule = (fn: () => void) => {
      if (typeof window === "undefined") return;
      const ric = (
        window as unknown as {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback;
      if (typeof ric === "function") {
        ric(fn, { timeout: 350 });
      } else {
        window.setTimeout(fn, 90);
      }
    };

    schedule(() => {
      void this.runPipeline();
    });
  }

  public async preloadPluginNow(pluginId: string): Promise<void> {
    const def = PLUGIN_DEFINITIONS.find((p) => p.id === pluginId);
    if (!def) return;
    const item = this.items.get(pluginId);
    if (!item || item.status === "ready" || item.status === "cached") return;

    item.status = "downloading";
    item.progressPct = 35;
    item.loadedBytes = Math.round(item.totalBytes * 0.35);
    this.emit();

    const t0 = performance.now();
    try {
      await def.loader();
      const elapsedSec = Math.max(0.05, (performance.now() - t0) / 1000);
      item.status = "ready";
      item.progressPct = 100;
      item.loadedBytes = item.totalBytes;
      item.speedKbps = Math.round(item.totalBytes / 1024 / elapsedSec);
      this.lastActivatedTitle = item.title;
      this.emit();
    } catch (err) {
      item.status = "error";
      item.error = err instanceof Error ? err.message : "Ошибка загрузки плагина";
      this.emit();
    }
  }

  private async runPipeline(): Promise<void> {
    if (this.isRunningLoop || this.isPaused) return;
    this.isRunningLoop = true;

    try {
      // 1. Discover large resource packs from server manifest
      let manifestPacks: ServerPackDescriptor[] = [];
      try {
        const res = await fetch("/api/assets/manifest");
        if (res.ok) {
          const data = (await res.json()) as { packs?: ServerPackDescriptor[] };
          if (Array.isArray(data.packs)) {
            manifestPacks = data.packs;
          }
        }
      } catch {
        // Offline or unreachable — fall back to already cached packs in IndexedDB
      }

      for (const mp of manifestPacks) {
        if (!this.items.has(mp.id)) {
          const enabled = !this.disabledIds.has(mp.id);
          this.orderedIds.push(mp.id);
          this.items.set(mp.id, {
            id: mp.id,
            title: mp.title,
            description: mp.description,
            kind: "pack",
            version: mp.version,
            status: enabled ? "checking" : "disabled",
            enabled,
            progressPct: 0,
            loadedBytes: 0,
            totalBytes: Math.max(1024, mp.bytes),
            speedKbps: 0,
            fromDeviceCache: false,
          });
        }
      }
      this.emit();

      // 2. Check device IndexedDB first for every enabled pack; mount cached ones instantly
      const packsToDownload: ServerPackDescriptor[] = [];
      for (const mp of manifestPacks) {
        const item = this.items.get(mp.id);
        if (!item || !item.enabled) continue;
        const cached = await readPackFromDb(mp.id);
        if (cached && cached.version === mp.version && cached.payload) {
          this.activatePackPayload(mp.id, cached.payload);
          item.status = "cached";
          item.fromDeviceCache = true;
          item.totalBytes = cached.byteLength || mp.bytes;
          item.loadedBytes = item.totalBytes;
          item.progressPct = 100;
          item.speedKbps = 0;
          this.emit();
        } else {
          item.status = "queued";
          item.fromDeviceCache = false;
          packsToDownload.push(mp);
        }
      }
      this.emit();

      // 3. Incrementally preload enabled lazy UI/DSP plugins in background for zero-stutter activation
      for (const def of PLUGIN_DEFINITIONS) {
        if (this.isPaused) break;
        const item = this.items.get(def.id);
        if (!item || !item.enabled || item.status === "ready" || item.status === "cached") continue;
        await this.preloadPluginNow(def.id);
        // Yield briefly to keep UI/video frames smooth at 60fps
        await new Promise((r) => window.setTimeout(r, 40));
      }

      // 4. Download missing large files via ReadableStream with live byte progress and persist to IndexedDB
      for (const mp of packsToDownload) {
        if (this.isPaused) break;
        const item = this.items.get(mp.id);
        if (!item || !item.enabled || item.status === "ready" || item.status === "cached") continue;

        const ctrl = new AbortController();
        this.activeAbortController = ctrl;
        item.status = "downloading";
        item.loadedBytes = 0;
        item.progressPct = 0;
        item.error = undefined;
        this.emit();

        const startedAt = performance.now();
        try {
          const res = await fetch(mp.url, { signal: ctrl.signal });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const headerLen = Number(
            res.headers.get("content-length") || res.headers.get("x-pack-bytes") || mp.bytes
          );
          const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : mp.bytes;
          item.totalBytes = totalBytes;

          let fullText = "";
          if (res.body) {
            const reader = res.body.getReader();
            const decoder = new TextDecoder("utf-8");
            let loaded = 0;
            let lastEmit = 0;

            while (true) {
              if (this.isPaused) {
                ctrl.abort();
                break;
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                loaded += value.byteLength;
                fullText += decoder.decode(value, { stream: true });
                const elapsedSec = Math.max(0.04, (performance.now() - startedAt) / 1000);
                item.loadedBytes = Math.min(totalBytes, loaded);
                item.progressPct = Math.min(99, Math.round((loaded / totalBytes) * 100));
                item.speedKbps = Math.round(loaded / 1024 / elapsedSec);

                const now = performance.now();
                if (now - lastEmit >= 75) {
                  lastEmit = now;
                  this.emit();
                }
              }
            }
            fullText += decoder.decode();
          } else {
            fullText = await res.text();
            item.loadedBytes = totalBytes;
          }

          if (this.isPaused) {
            item.status = "paused";
            this.emit();
            break;
          }

          const payload = JSON.parse(fullText) as unknown;
          await writePackToDb({
            id: mp.id,
            version: mp.version,
            byteLength: totalBytes,
            savedAtMs: Date.now(),
            payload,
          });

          this.activatePackPayload(mp.id, payload);
          const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
          item.status = "ready";
          item.loadedBytes = totalBytes;
          item.progressPct = 100;
          item.speedKbps = Math.round(totalBytes / 1024 / elapsedSec);
          this.lastActivatedTitle = item.title;
          this.emit();
        } catch (err) {
          if (ctrl.signal.aborted || this.isPaused) {
            item.status = "paused";
          } else {
            item.status = "error";
            item.error = err instanceof Error ? err.message : "Ошибка загрузки";
          }
          this.emit();
        } finally {
          if (this.activeAbortController === ctrl) {
            this.activeAbortController = null;
          }
        }
      }
    } finally {
      this.isRunningLoop = false;
      this.emit();
    }
  }

  public pause(): void {
    this.isPaused = true;
    this.activeAbortController?.abort();
    for (const item of this.items.values()) {
      if (item.status === "downloading" || item.status === "queued") {
        item.status = "paused";
      }
    }
    this.emit();
  }

  public resume(): void {
    this.isPaused = false;
    for (const item of this.items.values()) {
      if (item.status === "paused" || item.status === "error") {
        item.status = "queued";
        item.error = undefined;
      }
    }
    this.emit();
    void this.runPipeline();
  }

  public isItemEnabled(id: string): boolean {
    return !this.disabledIds.has(id);
  }

  public setItemEnabled(id: string, enabled: boolean): void {
    const item = this.items.get(id);
    if (!item) return;

    if (enabled) {
      this.disabledIds.delete(id);
      saveDisabledIds(this.disabledIds);
      item.enabled = true;
      if (item.status === "disabled") {
        item.status = "queued";
        item.error = undefined;
      }
      this.isPaused = false;
      this.emit();
      void this.runPipeline();
    } else {
      this.disabledIds.add(id);
      saveDisabledIds(this.disabledIds);
      item.enabled = false;
      item.status = "disabled";
      item.speedKbps = 0;
      if (item.kind === "pack") {
        this.packPayloads.delete(id);
        if (id === "pack-spatial-ontology") this.spatialOntology = [];
        if (id === "pack-em-signatures") this.emSignatures = [];
        if (id === "pack-optics-lut") this.opticsLutLoaded = false;
      }
      this.emit();
    }
  }

  public retryMissing(): void {
    this.isPaused = false;
    for (const item of this.items.values()) {
      if (
        item.enabled &&
        (item.status === "error" || item.status === "paused" || item.status === "pending")
      ) {
        item.status = "queued";
        item.error = undefined;
      }
    }
    this.emit();
    void this.runPipeline();
  }

  public async clearCachedPacks(): Promise<void> {
    this.pause();
    await clearAssetDb();
    this.packPayloads.clear();
    this.spatialOntology = [];
    this.emSignatures = [];
    this.opticsLutLoaded = false;

    for (const item of this.items.values()) {
      if (item.kind === "pack") {
        item.status = item.enabled ? "queued" : "disabled";
        item.progressPct = 0;
        item.loadedBytes = 0;
        item.speedKbps = 0;
        item.fromDeviceCache = false;
        item.error = undefined;
      }
    }
    this.isPaused = false;
    this.emit();
    void this.runPipeline();
  }
}

export const pluginAssetManager = new PluginAssetManager();
