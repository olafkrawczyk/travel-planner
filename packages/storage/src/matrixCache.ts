import Dexie, { type Table } from "dexie";

/**
 * Persistent cache for OSRM /table matrices (change add-osrm-travel-matrix,
 * task 2.1). Entries are keyed by rounded coordinates (4 decimals ≈ 11 m) +
 * profile + OSRM base URL, so reloads and re-solves hit IndexedDB instead of
 * the network; only new or moved places produce a new key.
 */

export interface CachedMatrix {
  key: string;
  /** Minutes matrix in the same node order as the key's coordinates. */
  durations: number[][];
  fetchedAt: string;
}

/** Cache contract (injectable for tests). */
export interface MatrixCache {
  get(key: string): Promise<CachedMatrix | undefined>;
  put(entry: CachedMatrix): Promise<void>;
  cleanStale?(maxEntries?: number, maxAgeMs?: number): Promise<number>;
}

export interface CacheCoord {
  lat: number;
  lng: number;
}

/** Stable cache key: rounded coords (4 decimals) + profile + base URL. */
export function matrixCacheKey(coords: CacheCoord[], profile: string, baseUrl: string): string {
  const rounded = coords.map((c) => `${c.lat.toFixed(4)},${c.lng.toFixed(4)}`).join(";");
  return `${baseUrl}|${profile}|${rounded}`;
}

const HOT_CACHE_MAX = 5;
const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_AGE_MS = 30 * 86_400_000;

/** Dexie/IndexedDB-backed `MatrixCache` with a small in-memory LRU hot cache. */
export class DexieMatrixCache implements MatrixCache {
  private db: Dexie;
  private cache: Table<CachedMatrix, string>;
  private hot = new Map<string, CachedMatrix>();

  constructor(name = "travel-planner-matrix") {
    this.db = new Dexie(name);
    this.db.version(1).stores({ matrixCache: "key" });
    this.db.version(2).stores({ matrixCache: "key, fetchedAt" });
    this.cache = this.db.table("matrixCache");
  }

  private hotSet(key: string, entry: CachedMatrix): void {
    if (this.hot.has(key)) {
      this.hot.delete(key);
    } else if (this.hot.size >= HOT_CACHE_MAX) {
      const oldest = this.hot.keys().next().value;
      if (oldest !== undefined) this.hot.delete(oldest);
    }
    this.hot.set(key, entry);
  }

  async get(key: string): Promise<CachedMatrix | undefined> {
    const cached = this.hot.get(key);
    if (cached !== undefined) {
      this.hot.delete(key);
      this.hot.set(key, cached);
      return cached;
    }
    const entry = await this.cache.get(key);
    if (entry) this.hotSet(key, entry);
    return entry;
  }

  async put(entry: CachedMatrix): Promise<void> {
    await this.cache.put(entry);
    this.hotSet(entry.key, entry);
  }

  /** Evict entries older than `maxAgeMs` and trim oldest excess entries above `maxEntries`. */
  async cleanStale(maxEntries = DEFAULT_MAX_ENTRIES, maxAgeMs = DEFAULT_MAX_AGE_MS): Promise<number> {
    const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
    let deleted = await this.cache.where("fetchedAt").below(cutoff).delete();
    const remaining = await this.cache.count();
    const excess = remaining - maxEntries;
    if (excess > 0) {
      const oldestKeys = await this.cache.orderBy("fetchedAt").limit(excess).primaryKeys();
      if (oldestKeys.length > 0) {
        await this.cache.bulkDelete(oldestKeys);
        deleted += oldestKeys.length;
      }
    }
    this.hot.clear();
    return deleted;
  }

  /** Delete the underlying database (used by tests to reset isolated DBs). */
  async deleteDatabase(): Promise<void> {
    this.hot.clear();
    this.db.close();
    await Dexie.delete(this.db.name);
  }
}
