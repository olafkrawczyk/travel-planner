import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncT, StatementSync } from "node:sqlite";

// Loaded via require: Vite 5 (vitest) doesn't list `node:sqlite` as a builtin
// and strips the `node:` prefix, so a static import fails under test.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export interface StoredTrip {
  id: string;
  json: string;
  rev: number;
  schemaVersion: number;
}

export interface TripMeta {
  rev: number;
  schemaVersion: number;
}

const TOUCH_INTERVAL_MS = 30 * 60 * 1000;

/** SQLite persistence for shared trips (one row per share UUID). */
export class TripStore {
  private db: DatabaseSyncT;
  private pageSize: number;
  private lastTouchedMs = new Map<string, number>();

  private stmtCreate: StatementSync;
  private stmtGet: StatementSync;
  private stmtGetMeta: StatementSync;
  private stmtUpdate: StatementSync;
  private stmtTouch: StatementSync;
  private stmtCount: StatementSync;
  private stmtPageCount: StatementSync;
  private stmtSweep: StatementSync;

  constructor(
    path: string,
    private now: () => Date = () => new Date(),
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec("PRAGMA synchronous=NORMAL");
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec(`CREATE TABLE IF NOT EXISTS trips (
      id             TEXT PRIMARY KEY,
      json           TEXT NOT NULL,
      rev            INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      last_access_at TEXT NOT NULL
    )`);
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_trips_last_access ON trips(last_access_at)");

    const ps = this.db.prepare("PRAGMA page_size").get() as { page_size: number };
    this.pageSize = Number(ps.page_size);

    this.stmtCreate = this.db.prepare(
      `INSERT INTO trips (id, json, rev, schema_version, created_at, updated_at, last_access_at)
       VALUES (?, ?, 1, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    );
    this.stmtGet = this.db.prepare("SELECT id, json, rev, schema_version FROM trips WHERE id = ?");
    this.stmtGetMeta = this.db.prepare("SELECT rev, schema_version FROM trips WHERE id = ?");
    this.stmtUpdate = this.db.prepare(
      "UPDATE trips SET json = ?, rev = ?, schema_version = ?, updated_at = ?, last_access_at = ? WHERE id = ?",
    );
    this.stmtTouch = this.db.prepare("UPDATE trips SET last_access_at = ? WHERE id = ?");
    this.stmtCount = this.db.prepare("SELECT COUNT(*) AS n FROM trips");
    this.stmtPageCount = this.db.prepare("PRAGMA page_count");
    this.stmtSweep = this.db.prepare("DELETE FROM trips WHERE last_access_at < ?");
  }

  create(id: string, json: string, schemaVersion: number): { rev: 1 } | "exists" {
    const nowMs = this.now().getTime();
    const t = new Date(nowMs).toISOString();
    const res = this.stmtCreate.run(id, json, schemaVersion, t, t, t);
    if (Number(res.changes) === 1) {
      this.lastTouchedMs.set(id, nowMs);
      return { rev: 1 };
    }
    return "exists";
  }

  get(id: string): StoredTrip | undefined {
    const row = this.stmtGet.get(id) as
      | { id: string; json: string; rev: number; schema_version: number }
      | undefined;
    if (!row) return undefined;
    this.touch(id);
    return { id: row.id, json: row.json, rev: Number(row.rev), schemaVersion: Number(row.schema_version) };
  }

  getMeta(id: string): TripMeta | undefined {
    const row = this.stmtGetMeta.get(id) as { rev: number; schema_version: number } | undefined;
    if (!row) return undefined;
    return { rev: Number(row.rev), schemaVersion: Number(row.schema_version) };
  }

  save(
    id: string,
    json: string,
    schemaVersion: number,
    baseRev: number,
  ): { rev: number; conflict: boolean } | "not-found";
  save(
    id: string,
    json: string,
    schemaVersion: number,
    baseRev: number,
    minSchemaVersion: number,
  ): { rev: number; conflict: boolean } | "not-found" | "client-outdated";
  save(
    id: string,
    json: string,
    schemaVersion: number,
    baseRev: number,
    minSchemaVersion?: number,
  ): { rev: number; conflict: boolean } | "not-found" | "client-outdated" {
    // Single-threaded synchronous sqlite: read + write cannot interleave with another request.
    const row = this.stmtGetMeta.get(id) as { rev: number; schema_version: number } | undefined;
    if (!row) return "not-found";
    if (minSchemaVersion !== undefined && minSchemaVersion < Number(row.schema_version)) {
      return "client-outdated";
    }
    const prev = Number(row.rev);
    const rev = prev + 1;
    const nowMs = this.now().getTime();
    const t = new Date(nowMs).toISOString();
    this.stmtUpdate.run(json, rev, schemaVersion, t, t, id);
    this.lastTouchedMs.set(id, nowMs);
    return { rev, conflict: baseRev !== prev };
  }

  touch(id: string): void {
    const nowMs = this.now().getTime();
    const prev = this.lastTouchedMs.get(id);
    if (prev !== undefined && nowMs >= prev && nowMs - prev < TOUCH_INTERVAL_MS) return;
    const res = this.stmtTouch.run(new Date(nowMs).toISOString(), id);
    if (Number(res.changes) > 0) this.lastTouchedMs.set(id, nowMs);
  }

  count(): number {
    const row = this.stmtCount.get() as { n: number };
    return Number(row.n);
  }

  sizeBytes(): number {
    const pc = this.stmtPageCount.get() as { page_count: number };
    return Number(pc.page_count) * this.pageSize;
  }

  sweep(olderThanDays: number): number {
    const cutoffMs = this.now().getTime() - olderThanDays * 86_400_000;
    const cutoff = new Date(cutoffMs).toISOString();
    const res = this.stmtSweep.run(cutoff);
    for (const [id, touchedAt] of this.lastTouchedMs) {
      if (touchedAt < cutoffMs) this.lastTouchedMs.delete(id);
    }
    return Number(res.changes);
  }

  close(): void {
    this.db.close();
  }
}
