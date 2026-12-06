import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncT } from "node:sqlite";

// Loaded via require: Vite 5 (vitest) doesn't list `node:sqlite` as a builtin
// and strips the `node:` prefix, so a static import fails under test.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export interface StoredTrip {
  id: string;
  json: string;
  rev: number;
  schemaVersion: number;
}

/** SQLite persistence for shared trips (one row per share UUID). */
export class TripStore {
  private db: DatabaseSyncT;

  constructor(
    path: string,
    private now: () => Date = () => new Date(),
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(`CREATE TABLE IF NOT EXISTS trips (
      id             TEXT PRIMARY KEY,
      json           TEXT NOT NULL,
      rev            INTEGER NOT NULL,
      schema_version INTEGER NOT NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      last_access_at TEXT NOT NULL
    )`);
  }

  private iso(): string {
    return this.now().toISOString();
  }

  create(id: string, json: string, schemaVersion: number): { rev: 1 } | "exists" {
    const t = this.iso();
    const res = this.db
      .prepare(
        `INSERT INTO trips (id, json, rev, schema_version, created_at, updated_at, last_access_at)
         VALUES (?, ?, 1, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, json, schemaVersion, t, t, t);
    return Number(res.changes) === 1 ? { rev: 1 } : "exists";
  }

  get(id: string): StoredTrip | undefined {
    const row = this.db
      .prepare("SELECT id, json, rev, schema_version FROM trips WHERE id = ?")
      .get(id) as { id: string; json: string; rev: number; schema_version: number } | undefined;
    if (!row) return undefined;
    this.touch(id);
    return { id: row.id, json: row.json, rev: Number(row.rev), schemaVersion: Number(row.schema_version) };
  }

  save(
    id: string,
    json: string,
    schemaVersion: number,
    baseRev: number,
  ): { rev: number; conflict: boolean } | "not-found" {
    // Single-threaded synchronous sqlite: read + write cannot interleave with another request.
    const row = this.db.prepare("SELECT rev FROM trips WHERE id = ?").get(id) as { rev: number } | undefined;
    if (!row) return "not-found";
    const prev = Number(row.rev);
    const rev = prev + 1;
    const t = this.iso();
    this.db
      .prepare("UPDATE trips SET json = ?, rev = ?, schema_version = ?, updated_at = ?, last_access_at = ? WHERE id = ?")
      .run(json, rev, schemaVersion, t, t, id);
    return { rev, conflict: baseRev !== prev };
  }

  touch(id: string): void {
    this.db.prepare("UPDATE trips SET last_access_at = ? WHERE id = ?").run(this.iso(), id);
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM trips").get() as { n: number };
    return Number(row.n);
  }

  sizeBytes(): number {
    const pc = this.db.prepare("PRAGMA page_count").get() as { page_count: number };
    const ps = this.db.prepare("PRAGMA page_size").get() as { page_size: number };
    return Number(pc.page_count) * Number(ps.page_size);
  }

  sweep(olderThanDays: number): number {
    const cutoff = new Date(this.now().getTime() - olderThanDays * 86_400_000).toISOString();
    const res = this.db.prepare("DELETE FROM trips WHERE last_access_at < ?").run(cutoff);
    return Number(res.changes);
  }

  close(): void {
    this.db.close();
  }
}
