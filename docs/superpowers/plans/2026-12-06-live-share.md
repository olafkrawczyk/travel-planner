# Live Share & Collaborate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share stores the trip on our own server under a UUID; everyone with the link edits the same trip, every local save is POSTed, and other open tabs receive saved updates over SSE.

**Architecture:** New `apps/server` (Hono + `node:sqlite`, bundled with esbuild) behind the existing nginx at `/api`, reached publicly through the existing host-level Cloudflare tunnel. The web app keeps IndexedDB as the source of truth; a per-tab `TripSync` engine pushes local saves of shared trips (debounced, last write wins) and applies inbound SSE updates. Share-link metadata (`shareId`, `remoteRev`, `pendingPush`) lives on the Dexie row, never in the `Trip` document.

**Tech Stack:** Node 22, Hono 4 + `@hono/node-server`, `node:sqlite`, esbuild, Dexie 4, Zustand, Vitest 2, nginx, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-04-live-share-design.md` — read it before any task.

## Global Constraints

- Only shared trips touch the server; unshared trips and the offline PWA must work with the server unreachable.
- Every incoming trip on the server goes through `parseTrip` from `@app/domain`; 400 on failure.
- Share id: UUID v4 from `crypto.randomUUID()`, validated server-side with `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i`.
- Share link format: `${location.origin}/#share=<uuid>`. Old `#trip=` links keep working unchanged.
- Concurrency: last write wins on the whole trip. Server never refuses a save for a stale `baseRev`; it returns `conflict: true`.
- Limits (env-configurable, these defaults): create 10/hour/IP; save 120/min/IP; get 120/min/IP (SSE connects count as get); body 1 MB (`1_000_000` bytes); 10 000 trips or 1 GB DB file → create `503 {code:"capacity"}`; SSE max 10/IP, 50/trip, 1 000 total → 429; retention 180 days untouched, swept daily; heartbeat ~25 s.
- Over-limit responses: `429` with `Retry-After` (seconds).
- `/api/*` responses send `Cache-Control: no-store`; events response sends `Content-Type: text/event-stream` and `Cache-Control: no-cache, no-transform`.
- Server trusts only `X-Real-IP` for the client IP; nginx sets it from `CF-Connecting-IP`, falling back to `$remote_addr`.
- API server publishes no host port; nginx stays on `127.0.0.1:3007`. No tunnel/DNS changes.
- User-facing copy fixed by the spec (use verbatim):
  - Share created: `Link copied — anyone with it can edit`
  - Remote applied: `Trip updated by a collaborator — Regenerate to re-plan`
  - Save conflict: `Someone else changed this trip just before your edit — yours was saved on top`
  - Link 404: `This shared trip has expired or doesn't exist`
  - Network failure opening link: `Couldn't reach the server`
  - Outdated client: `A newer version of the app is available — reload to keep syncing`
  - Rate limited: `Too many changes — retrying shortly`
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Work on branch `feat/live-share`.
- **Do not run `docker compose up` against the real stack** (container `travel-planner` serves the live site) except in Task 10, after the user says go.

## Review Focus

1. **Drag bursts:** dragging places fires many persists in seconds → one coalesced POST per debounce window carrying the newest trip; a 429 retries the *newest* state after `Retry-After`. (Task 7 tests.)
2. **Opening the same `#share=` link twice in one browser** (or in the sharer's own browser) → opens the existing linked trip, never a duplicate. (Task 8 test.)
3. **A collaborator's update lands while a local solve is in flight** → the stale solve finishing must not clear `dirty` or overwrite the newer trip. (Task 8 test.)
4. **Deleting a shared trip locally, then reopening its link** → re-imports a fresh linked copy; server copy unaffected. (Task 8 test.)
5. **Trip grows past 1 MB** → save gets 413: status shows offline/not synced with a toast, no retry loop; create falls back to the snapshot link. (Task 7 and Task 8 tests.)

---

## File Structure

```
apps/server/                      NEW workspace package @app/server
  package.json, tsconfig.json, build.mjs (esbuild bundle → dist/main.js), Dockerfile
  src/config.ts      env → Config (all limits)
  src/tripStore.ts   SQLite access (node:sqlite)
  src/rateLimit.ts   token-bucket limiter keyed by IP
  src/hub.ts         in-memory SSE subscriber registry + limits
  src/app.ts         createApp(deps) → Hono app (routes, validation, SSE)
  src/main.ts        wires config/store/hub, serves, daily sweep
  src/*.test.ts
packages/storage/src/repository.ts, localRepository.ts   sync metadata on rows
apps/web/src/sync/api.ts          fetch client for /api
apps/web/src/sync/tripSync.ts     per-tab sync engine
apps/web/src/share.ts             + SHARE_PREFIX / parseShareHash / shareUrl
apps/web/src/store.ts             share/open-link actions, sync lifecycle, remote apply
apps/web/src/components/SyncBadge.tsx  status indicator
apps/web/src/App.tsx, components/TripScreen.tsx, components/TripList.tsx
docker/nginx.conf, docker-compose.yml, apps/web/vite.config.ts, vitest.config.ts, tsconfig.json, package.json, README.md, .gitignore
```

---

### Task 1: Server package scaffold + SQLite trip store

**Files:**
- Create: `apps/server/package.json`, `apps/server/tsconfig.json`, `apps/server/src/config.ts`, `apps/server/src/tripStore.ts`
- Test: `apps/server/src/tripStore.test.ts`
- Modify: `vitest.config.ts` (add `"apps/server/src/**/*.test.ts"` to `include`), `tsconfig.json` (add reference `apps/server`)

**Interfaces:**
- Produces:
  ```ts
  // config.ts
  export interface Config {
    port: number; dbPath: string;
    rateCreatePerHour: number; rateSavePerMin: number; rateGetPerMin: number;
    maxBodyBytes: number; maxTrips: number; maxDbBytes: number;
    sseMaxPerIp: number; sseMaxPerTrip: number; sseMaxTotal: number;
    retentionDays: number; heartbeatMs: number;
  }
  export function loadConfig(env?: Record<string, string | undefined>): Config
  // env names: PORT=8787 DB_PATH=/data/trips.db RATE_CREATE_PER_HOUR=10 RATE_SAVE_PER_MIN=120
  // RATE_GET_PER_MIN=120 MAX_BODY_BYTES=1000000 MAX_TRIPS=10000 MAX_DB_BYTES=1000000000
  // SSE_MAX_PER_IP=10 SSE_MAX_PER_TRIP=50 SSE_MAX_TOTAL=1000 RETENTION_DAYS=180 HEARTBEAT_MS=25000

  // tripStore.ts
  export interface StoredTrip { id: string; json: string; rev: number; schemaVersion: number }
  export class TripStore {
    constructor(path: string, now?: () => Date)   // ":memory:" in tests
    create(id: string, json: string, schemaVersion: number): { rev: 1 } | "exists"
    get(id: string): StoredTrip | undefined        // also bumps last_access_at
    save(id: string, json: string, schemaVersion: number, baseRev: number):
      { rev: number; conflict: boolean } | "not-found"
    touch(id: string): void
    count(): number
    sizeBytes(): number                            // page_count * page_size
    sweep(olderThanDays: number): number           // rows deleted
    close(): void
  }
  ```
  Table per spec plus `schema_version INTEGER NOT NULL` and `last_access_at TEXT NOT NULL`; `CREATE TABLE IF NOT EXISTS`; `PRAGMA journal_mode=WAL`.

- [ ] **Step 1: Scaffold package.** `package.json` name `@app/server`, `"type": "module"`, deps `@app/domain: workspace:*`, `hono`, `@hono/node-server`; devDeps `esbuild`, `@types/node`. Scripts: `"build": "node build.mjs"`, `"dev": "node --watch dist/main.js"` placeholder until Task 3. `tsconfig.json` extends base, `rootDir: src`, references `../../packages/domain`. Run `pnpm install`; expected: lockfile updated, no errors.

- [ ] **Step 2: Write failing tests** in `tripStore.test.ts` (`new TripStore(":memory:", () => clock)`):
  - `create then get returns rev 1 and same json`
  - `create with an existing id returns "exists"`
  - `save bumps rev and reports conflict only when baseRev differs` — create; `save(id, j2, 1, 1)` → `{rev:2, conflict:false}`; `save(id, j3, 1, 1)` → `{rev:3, conflict:true}`
  - `save on missing id returns "not-found"`
  - `sweep deletes rows untouched for N days and keeps touched ones` — create a, b at t0; advance clock 181 days; `get(b)`; `sweep(180)` → 1 (a gone, b remains)
  - `count and sizeBytes reflect stored rows` — `count()` 2 after two creates; `sizeBytes() > 0`
  - `loadConfig defaults` — `loadConfig({})` has `rateCreatePerHour 10`, `maxBodyBytes 1_000_000`, `retentionDays 180`, `port 8787`; `loadConfig({MAX_TRIPS:"5"}).maxTrips === 5`

- [ ] **Step 3: Run** `pnpm vitest run apps/server` — expected FAIL (modules missing).

- [ ] **Step 4: Implement** `config.ts` and `tripStore.ts` (use `DatabaseSync` from `node:sqlite`, prepared statements).

- [ ] **Step 5: Run** `pnpm vitest run apps/server` — expected PASS. Run `pnpm typecheck` — expected clean.

- [ ] **Step 6: Commit** `feat(server): scaffold @app/server with SQLite trip store`.

---

### Task 2: Rate limiter + SSE hub

**Files:**
- Create: `apps/server/src/rateLimit.ts`, `apps/server/src/hub.ts`
- Test: `apps/server/src/rateLimit.test.ts`, `apps/server/src/hub.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export class RateLimiter {
    constructor(capacity: number, windowMs: number, now?: () => number) // refill capacity/windowMs continuously
    take(key: string): { ok: true } | { ok: false; retryAfterSec: number }
  }
  export interface Subscriber { send(event: string, data: unknown): void }
  export class Hub {
    constructor(limits: { perIp: number; perTrip: number; total: number })
    subscribe(tripId: string, ip: string, sub: Subscriber): (() => void) | "limit"  // returns unsubscribe
    publish(tripId: string, event: string, data: unknown): void
    size(): number
  }
  ```
  `RateLimiter` must drop idle keys (e.g. prune buckets that are full on access sweep) so memory doesn't grow unbounded with unique IPs.

- [ ] **Step 1: Write failing tests:**
  - `allows capacity requests then refuses with retryAfterSec >= 1` — `new RateLimiter(3, 60_000, clock)`: 3× ok, 4th `{ok:false}` with `retryAfterSec` in `[1, 60]`
  - `refills over time` — after advancing clock 20 000 ms, one more `take` ok
  - `keys are independent` — exhausting "a" leaves "b" ok
  - `hub delivers published events to subscribers of that trip only`
  - `unsubscribe stops delivery`
  - `enforces perIp, perTrip and total limits` — limits `{perIp:2, perTrip:3, total:4}`: 3rd sub from same IP → `"limit"`; 4th sub on one trip (distinct IPs) → `"limit"`; 5th overall → `"limit"`; after one unsubscribe a new one succeeds

- [ ] **Step 2: Run** `pnpm vitest run apps/server` — expected FAIL.
- [ ] **Step 3: Implement** both classes.
- [ ] **Step 4: Run** — expected PASS.
- [ ] **Step 5: Commit** `feat(server): rate limiter and SSE hub`.

---

### Task 3: HTTP app — routes, validation, SSE, entrypoint, bundle

**Files:**
- Create: `apps/server/src/app.ts`, `apps/server/src/main.ts`, `apps/server/build.mjs`
- Test: `apps/server/src/app.test.ts`
- Modify: `apps/server/package.json` scripts

**Interfaces:**
- Consumes: `Config`, `TripStore`, `RateLimiter`, `Hub` (Tasks 1–2); `parseTrip`, `schemaVersion` from `@app/domain`.
- Produces (HTTP contract the web client in Task 6 relies on):
  ```
  POST /api/trips              {id, trip}                → 201 {id, rev:1} | 400 {code:"invalid"} | 409 {code:"exists"} | 503 {code:"capacity"} | 413 | 429
  GET  /api/trips/:id                                    → 200 {trip, rev} | 404 {code:"not-found"} | 400 bad id | 429
  POST /api/trips/:id          {trip, baseRev, clientId} → 200 {rev, conflict} | 400 | 404 | 409 {code:"client-outdated"} | 413 | 429
  GET  /api/trips/:id/events   SSE: `event: hello` data {rev}; `event: update` data {rev, trip, clientId}; `: ping` comment every heartbeatMs
                                                         → 404 if trip missing, 429 if hub/rate limit
  ```
  ```ts
  export interface AppDeps { config: Config; store: TripStore; hub: Hub; limiters: { create: RateLimiter; save: RateLimiter; get: RateLimiter } }
  export function createApp(deps: AppDeps): Hono
  ```
  Rules: IP = `X-Real-IP` header or `"unknown"`. Body cap via `hono/body-limit` at `config.maxBodyBytes` → 413. Capacity check on create: `store.count() >= maxTrips || store.sizeBytes() >= maxDbBytes`. `client-outdated`: raw incoming `trip.schemaVersion` (before `parseTrip`) `<` stored `schemaVersion`. Stored JSON is `JSON.stringify(parseTrip(raw))`. After save, `hub.publish(id, "update", {rev, trip: parsed, clientId})`. Events route uses `streamSSE` from `hono/streaming`, calls `store.touch`, unsubscribes on abort. Every `/api/*` response sets `Cache-Control: no-store` except events (`no-cache, no-transform`).

- [ ] **Step 1: Write failing tests** with `createApp(...)` over `new TripStore(":memory:")` and `app.request(...)`; build a valid trip with `emptyTrip("T", dateRange("2026-05-01","2026-05-03"))` from `apps/web/src/tripFactory` (or a minimal fixture via `parseTrip`):
  - `create → get round-trips the trip and rev 1`
  - `create rejects non-uuid id with 400 and invalid trip with 400`
  - `create duplicate id → 409 exists`
  - `create at capacity → 503 capacity` (config `maxTrips: 1`)
  - `save returns conflict:true when baseRev is stale and still stores the trip`
  - `save with older schemaVersion than stored → 409 client-outdated` (seed store row with `schemaVersion + 1` directly via `store.create`)
  - `save on unknown id → 404`
  - `body over maxBodyBytes → 413` (config `maxBodyBytes: 1000`)
  - `rate limit → 429 with Retry-After header` (config `rateCreatePerHour: 1`, two creates)
  - `api responses carry Cache-Control: no-store`
  - `events stream sends hello with current rev, then update after a save from another client` — open `GET /events`, read the response body reader until `event: hello` with `"rev":1`; POST a save; read until `event: update` containing `"rev":2` and the posted `clientId`; assert `content-type` starts with `text/event-stream` and `cache-control` is `no-cache, no-transform`
  - `events on unknown trip → 404`

- [ ] **Step 2: Run** `pnpm vitest run apps/server` — expected FAIL.
- [ ] **Step 3: Implement `createApp`.**
- [ ] **Step 4: Run** — expected PASS.
- [ ] **Step 5: Implement `main.ts`** (`loadConfig()`, `new TripStore(config.dbPath)`, limiters: create `(rateCreatePerHour, 3_600_000)`, save/get `(…PerMin, 60_000)`; `serve({fetch: app.fetch, port})`; `setInterval(() => store.sweep(retentionDays), 24h)` plus one sweep at boot; SIGTERM closes store) and `build.mjs` (esbuild: entry `src/main.ts`, `bundle: true`, `platform: "node"`, `format: "esm"`, `target: "node22"`, outfile `dist/main.js`, alias `@app/domain` → `../../packages/domain/src/index.ts`, banner `import { createRequire } from "module"; const require = createRequire(import.meta.url);`). Scripts: `build: node build.mjs`, `dev: node build.mjs --watch & node --watch dist/main.js` (builder may refine).
- [ ] **Step 6: Verify bundle:** `pnpm --filter @app/server build && DB_PATH=/tmp/claude-scratch-trips.db PORT=8799 node apps/server/dist/main.js &` then `curl -s -o /dev/null -w '%{http_code}' localhost:8799/api/trips/00000000-0000-4000-8000-000000000000` — expected `404`. Kill the process, delete the db file.
- [ ] **Step 7: Commit** `feat(server): trips API with SSE, limits and bundle`.

---

### Task 4: Infra — Docker, nginx, compose, Vite proxy, PWA, docs

**Files:**
- Create: `apps/server/Dockerfile`, `.env.example` (only if any env needs overriding; else skip)
- Modify: `docker/nginx.conf`, `docker-compose.yml`, `apps/web/vite.config.ts`, root `package.json`, `README.md`

**Interfaces:**
- Consumes: `apps/server/dist/main.js` (Task 3), port 8787.
- Produces: nginx `/api/` → `http://api:8787`; compose service `api`.

- [ ] **Step 1: `apps/server/Dockerfile`:** `FROM node:22-alpine`, `WORKDIR /app`, copy `apps/server/dist/main.js`, `ENV DB_PATH=/data/trips.db NODE_ENV=production`, `VOLUME /data`, `USER node` (ensure `/data` owned by node), `CMD ["node","main.js"]`. Build context is repo root (like the web image, dist is built on the host first).
- [ ] **Step 2: Compose:** add service `api` (build `apps/server/Dockerfile`, `container_name: travel-planner-api`, `restart: unless-stopped`, volume `trips-data:/data`, **no `ports`**); `travel-planner` gets `depends_on: [api]`; declare `volumes: trips-data:`.
- [ ] **Step 3: nginx:** add at http-context top of the file `map $http_cf_connecting_ip $client_ip { "" $remote_addr; default $http_cf_connecting_ip; }`; `client_max_body_size 1m;`; `location /api/ { proxy_pass http://api:8787; proxy_http_version 1.1; proxy_set_header Connection ""; proxy_set_header Host $host; proxy_set_header X-Real-IP $client_ip; proxy_buffering off; proxy_cache off; proxy_read_timeout 1h; gzip off; }`. Keep the SPA fallback after it.
- [ ] **Step 4: Validate nginx config:** `docker run --rm --add-host api:127.0.0.1 -v $PWD/docker/nginx.conf:/etc/nginx/conf.d/default.conf:ro nginx:alpine nginx -t` — expected `syntax is ok` / `test is successful`.
- [ ] **Step 5: Vite:** `server.proxy` `{"/api": {target: "http://localhost:8787", changeOrigin: false}}`; workbox `navigateFallbackDenylist: [/^\/api\//]`. Root script `"dev:server": "pnpm --filter @app/server dev"`; root `build` already runs `pnpm -r build` (server included).
- [ ] **Step 6: README:** "Live sharing" section — architecture one-liner, `pnpm build && docker compose up -d --build`, data volume `trips-data`, env vars table (from `loadConfig`), and the existing tunnel (`cloudflared-travel.service` → `~/.cloudflared/travel-planner.yml` → `travel.olafkrawczyk.com` → `127.0.0.1:3007`, no changes needed).
- [ ] **Step 7: Verify** `pnpm build` succeeds (web + server). `docker compose config` — expected valid, shows `api` with no published ports. Do **not** `up`.
- [ ] **Step 8: Commit** `chore(infra): api container, nginx /api proxy, dev proxy, docs`.

---

### Task 5: Storage — share metadata on Dexie rows

**Files:**
- Modify: `packages/storage/src/repository.ts`, `packages/storage/src/localRepository.ts`, `packages/storage/src/index.ts`
- Test: `packages/storage/src/localRepository.test.ts` (uses `fake-indexeddb/auto`, already a devDep)

**Interfaces:**
- Produces (added to `TripRepository` and implemented by `LocalRepository`):
  ```ts
  export interface SyncMeta { shareId: string; remoteRev: number; pendingPush: boolean }
  getSyncMeta(id: string): Promise<SyncMeta | undefined>
  findByShareId(shareId: string): Promise<Trip | undefined>
  linkShare(id: string, shareId: string, remoteRev: number): Promise<void>   // pendingPush=false
  unlinkShare(id: string): Promise<void>                                     // clears all three
  markPushed(id: string, remoteRev: number): Promise<void>                   // remoteRev set, pendingPush=false
  applyRemote(trip: Trip, remoteRev: number): Promise<number>                // trip.id is the LOCAL id; no expectedRev check;
                                                                             // writes json, rev+1, remoteRev, pendingPush=false; returns new local rev
  ```
  `put` must **preserve** `shareId`/`remoteRev` on the existing row and set `pendingPush: true` when the row has a `shareId`. Dexie: add `this.db.version(2).stores({ trips: "id, shareId" })` after version 1.

- [ ] **Step 1: Write failing tests:**
  - `put on a linked row keeps shareId and sets pendingPush`
  - `put on an unlinked row leaves no sync meta`
  - `markPushed clears pendingPush and sets remoteRev`
  - `applyRemote writes the trip, bumps rev without conflict, clears pendingPush` — after `put(t)` (rev 1) and `applyRemote(t2, 7)`: `getWithRevision` → rev 2, trip name of t2; meta `{remoteRev:7, pendingPush:false}`
  - `findByShareId returns the linked trip; unlinkShare removes it from lookup`
  - `version 1 rows still load after upgrade` — open a raw Dexie v1 db with the same name, insert `{id, json}`, close; `new LocalRepository(name).list()` returns it
- [ ] **Step 2: Run** `pnpm vitest run packages/storage` — expected FAIL.
- [ ] **Step 3: Implement.** Extend `StoredRow` with optional `shareId`, `remoteRev`, `pendingPush`.
- [ ] **Step 4: Run** — expected PASS. Update the `@app/storage` mock in `apps/web/src/store.test.ts` with no-op versions of the new methods so existing store tests still pass: `pnpm vitest run apps/web` — expected PASS.
- [ ] **Step 5: Commit** `feat(storage): share sync metadata on trip rows`.

---

### Task 6: Web API client + share-link helpers

**Files:**
- Create: `apps/web/src/sync/api.ts`
- Modify: `apps/web/src/share.ts`
- Test: `apps/web/src/sync/api.test.ts`, `apps/web/src/share.test.ts`

**Interfaces:**
- Consumes: HTTP contract from Task 3.
- Produces:
  ```ts
  // sync/api.ts
  export class ApiError extends Error {
    constructor(readonly status: number, readonly code?: string, readonly retryAfterSec?: number)
  }
  export class NetworkError extends Error {}
  export interface ShareApi {
    create(id: string, trip: Trip): Promise<{ rev: number }>
    get(id: string): Promise<{ trip: unknown; rev: number }>   // trip left raw: caller parses (newer-schema detection)
    save(id: string, body: { trip: Trip; baseRev: number; clientId: string }): Promise<{ rev: number; conflict: boolean }>
    eventsUrl(id: string): string
  }
  export function createShareApi(base?: string /* "/api" */, fetchImpl?: typeof fetch): ShareApi
  // share.ts
  export const SHARE_PREFIX = "#share=";
  export function parseShareHash(hash: string): string | null   // uuid or null
  export function shareUrl(shareId: string): string             // `${origin}${pathname}#share=${id}`
  ```
- [ ] **Step 1: Write failing tests** (inject a fake `fetch`):
  - `create posts {id, trip} to /api/trips and returns rev`
  - `non-2xx becomes ApiError with status, code and Retry-After seconds` (429 + header `Retry-After: 7` → `retryAfterSec 7`; 409 body `{code:"client-outdated"}` → `code`)
  - `fetch rejection becomes NetworkError`
  - `parseShareHash accepts a v4 uuid and rejects junk` (`"#share=abc"` → null; `"#trip=…"` → null)
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/sync apps/web/src/share.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(web): share API client and #share= link helpers`.

---

### Task 7: TripSync engine

**Files:**
- Create: `apps/web/src/sync/tripSync.ts`
- Test: `apps/web/src/sync/tripSync.test.ts`

**Interfaces:**
- Consumes: `ShareApi`, `ApiError`, `NetworkError` (Task 6); `TripRepository` sync methods (Task 5); `schemaVersion` from `@app/domain`.
- Produces:
  ```ts
  export type SyncStatus = "synced" | "syncing" | "offline" | "outdated";
  export interface EventSourceLike {
    addEventListener(type: "hello" | "update" | "open" | "error", fn: (e: { data?: string }) => void): void;
    close(): void;
  }
  export interface TripSyncDeps {
    api: ShareApi;
    repo: TripRepository;
    openEvents: (url: string) => EventSourceLike;
    clientId: string;                                   // random per tab
    onRemoteTrip: (trip: Trip, remoteRev: number) => Promise<void>;  // store applies (Task 8)
    onStatus: (s: SyncStatus) => void;
    onNotice: (message: string) => void;                // toast
    onUnlinked: () => void;                             // server said 404
    debounceMs?: number;                                // default 500
  }
  export class TripSync {
    constructor(deps: TripSyncDeps)
    start(localId: string, shareId: string): void
    stop(): void
    localSaved(trip: Trip): void                        // call after every successful local persist of the open shared trip
  }
  ```
  Behaviour (from spec "sync engine" + "edge cases"): debounce & coalesce, max one request in flight, always send newest trip with `baseRev = meta.remoteRev`; on success `repo.markPushed` **only if no newer local save arrived meanwhile** (else keep pending and send again). Inbound `update`: ignore if `clientId` ours, `rev <= remoteRev`, or a save is pending/in flight; if raw `trip.schemaVersion > schemaVersion` → status `outdated` + outdated notice, stop pushing; else parse with `parseTrip` and call `onRemoteTrip`. `hello {rev}`: `pendingPush` → push `repo.get(localId)`; else if `rev > remoteRev` → `api.get` and apply as inbound. Errors: `NetworkError` → `offline` (retry on next `hello`/open); 429 → notice `Too many changes — retrying shortly`, retry newest after `retryAfterSec`; 409 `client-outdated` → `outdated` + notice, pause pushes; 404 → `repo.unlinkShare`, `onUnlinked`, `stop()`; 413 → `offline` + notice "This trip is too large to sync", no retry until next local save. `conflict: true` → conflict notice (copy in Global Constraints).

- [ ] **Step 1: Write failing tests** (fake api/repo/EventSource, `vi.useFakeTimers()`):
  - `coalesces a burst of local saves into one POST with the newest trip`
  - `sends the next save after the in-flight one resolves, not concurrently`
  - `marks pushed only when no newer save arrived during the request`
  - `ignores its own echo and stale revs`
  - `ignores inbound updates while a local save is pending or in flight`
  - `applies a newer inbound update via onRemoteTrip with parsed trip and rev`
  - `hello with pendingPush pushes the local trip; hello with newer server rev pulls and applies`
  - `network error sets offline; next hello resyncs and sets synced`
  - `429 shows the rate-limit notice and retries the newest trip after Retry-After`
  - `409 client-outdated sets outdated, shows reload notice and stops pushing`
  - `inbound trip with a newer schemaVersion sets outdated instead of applying`
  - `404 unlinks the share, calls onUnlinked and closes the event source`
  - `413 sets offline with a too-large notice and does not retry by itself`
  - `conflict:true shows the conflict notice`
  - `stop closes the event source and cancels pending timers`
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/sync/tripSync.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(web): TripSync engine (debounced push, SSE apply, recovery)`.

---

### Task 8: Store integration

**Files:**
- Modify: `apps/web/src/store.ts`
- Test: `apps/web/src/store.test.ts` (mock `./sync/api` and `./sync/tripSync`; extend the `@app/storage` mock with an in-memory sync-meta map)

**Interfaces:**
- Consumes: `TripSync`, `SyncStatus` (Task 7); `createShareApi`, `ApiError`, `NetworkError` (Task 6); `shareUrl` and existing `shareTrip` snapshot flow from `share.ts`; repo sync methods (Task 5).
- Produces (new `StoreState` members):
  ```ts
  syncStatus: SyncStatus | null;               // null = open trip not shared
  currentShareId: string | null;
  shareTripLive(id: string): Promise<string>;  // returns toast text; copies link
  openSharedLink(shareId: string): Promise<void>;
  ```
  Behaviour:
  - `shareTripLive`: linked → copy `shareUrl(shareId)`, return `"Link copied"`. Else `crypto.randomUUID()` → `api.create` → `repo.linkShare(id, uuid, rev)` → copy → `"Link copied — anyone with it can edit"`; if the trip is open, start sync. On `NetworkError`, 503 `capacity` or 413 → fall back to `shareTrip(json, name)` (existing snapshot) and return `"Live sharing is unavailable right now — " + <snapshot message>`.
  - `openSharedLink`: `repo.findByShareId` → `openTrip(localId)`. Else `api.get` → raw `schemaVersion > schemaVersion` → outdated toast; else `repo.importJson(JSON.stringify(trip))` → `linkShare(newId, shareId, rev)` → refresh `trips` → `openTrip`. 404 → `This shared trip has expired or doesn't exist`; `NetworkError` → `Couldn't reach the server`.
  - Lifecycle: `openTrip` reads `getSyncMeta` and starts one `TripSync` (stopping any previous); `closeTrip`, `createTrip`, `loadSampleTrip`, `deleteTrip` of the open trip stop it. Per-tab `clientId = crypto.randomUUID()` at module load.
  - `persist()` success for the open shared trip → `sync.localSaved(trip)`.
  - `onRemoteTrip(trip, rev)`: chained on `persistPromise`; `localRev = await repo.applyRemote({...trip, id: localId}, rev)`; `invalidateSolves()`; set `currentTrip`, `currentTripRev: localRev`, replace in `trips`, `past: [], future: []`, `dirty: true`, `pendingChanges: pendingChanges + 1`, `solving: false`, toast `Trip updated by a collaborator — Regenerate to re-plan`. Ignore if the open trip changed meanwhile.
  - `onUnlinked`: `currentShareId: null`, `syncStatus: null`, toast `This shared trip has expired or doesn't exist`.

- [ ] **Step 1: Write failing tests:**
  - `shareTripLive creates a share once and reuses the link afterwards` (api.create called once; second call returns "Link copied"; clipboard mocked via `vi.stubGlobal("navigator", {clipboard:{writeText}})`)
  - `shareTripLive falls back to the snapshot link when the server is unreachable`
  - `shareTripLive falls back on 503 capacity and on 413`
  - `openSharedLink twice opens the same local trip without duplicating` (Review Focus 2)
  - `openSharedLink after deleting the local copy re-imports a fresh linked trip` (Review Focus 4)
  - `openSharedLink shows the expired message on 404 and the server message on network error`
  - `local edits of a shared open trip call sync.localSaved; unshared trips do not`
  - `remote trip replaces currentTrip, clears undo/redo, marks dirty and toasts`
  - `a solve in flight when a remote update lands does not clear dirty or overwrite the trip` (Review Focus 3: hold the mocked `solverClient.solve` promise, apply remote, resolve the solve, assert `dirty === true` and `currentTrip` equals the remote one)
  - `switching or closing trips stops the sync engine`
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/store.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm vitest run` (whole suite) — PASS; `pnpm typecheck` — clean.
- [ ] **Step 5: Commit** `feat(web): live share actions and sync lifecycle in the store`.

---

### Task 9: UI wiring — share buttons, link handling, sync badge

**Files:**
- Create: `apps/web/src/components/SyncBadge.tsx`
- Modify: `apps/web/src/App.tsx` (hash handler), `apps/web/src/components/TripScreen.tsx` (`handleShare`, badge in header next to the save state), `apps/web/src/components/TripList.tsx` (`handleShare`), `apps/web/src/components/LiveRegion.tsx` (announce sync status changes politely)
- Test: `apps/web/src/App.test.ts` (extend existing hash tests)

**Interfaces:**
- Consumes: `shareTripLive`, `openSharedLink`, `syncStatus` (Task 8); `parseShareHash` (Task 6).
- Produces: none.

Copy for the badge (builder may restyle): synced `Shared · synced`, syncing `Syncing…`, offline `Offline — not synced`, outdated `Update available — reload` (click reloads). Hidden when `syncStatus === null`.

- [ ] **Step 1: Write failing tests:** `a #share=<uuid> hash calls openSharedLink with the uuid and strips the hash`; `an invalid #share= hash is ignored`; `#trip= links still import as before` (existing test keeps passing).
- [ ] **Step 2: Run** `pnpm vitest run apps/web/src/App.test.ts` — FAIL.
- [ ] **Step 3: Implement** (hash handler mirrors the `#trip=` branch; both share buttons call `shareTripLive(id)` and toast the result).
- [ ] **Step 4: Run** full `pnpm vitest run` — PASS; `pnpm --filter @app/web build` — succeeds.
- [ ] **Step 5: Manual check in dev** (use the `run` skill / Playwright): `pnpm --filter @app/server build && DB_PATH=<scratchpad>/dev.db node apps/server/dist/main.js` + `pnpm dev`. In tab A create a trip, Share → toast `Link copied — anyone with it can edit`; open the link in tab B (separate browser context); change a day's end time in B → within ~1 s tab A shows the update toast and the badge reads `Shared · synced`; stop the server, edit in A → badge `Offline — not synced`; restart server → badge returns to synced and B receives A's edit.
- [ ] **Step 6: Commit** `feat(web): live share UI, #share= links and sync badge`.

---

### Task 10: Deploy (requires the user's go-ahead)

The local compose stack **is** production (`travel.olafkrawczyk.com` via the host tunnel). Ask the user before this task.

- [ ] **Step 1:** `pnpm build && docker compose up -d --build` — expected both `travel-planner` and `travel-planner-api` running (`docker ps`).
- [ ] **Step 2:** `curl -s -o /dev/null -w '%{http_code}\n' https://travel.olafkrawczyk.com/api/trips/00000000-0000-4000-8000-000000000000` — expected `404`; check response has `cache-control: no-store`.
- [ ] **Step 3:** Create a share from the live site, then `curl -N https://travel.olafkrawczyk.com/api/trips/<uuid>/events` — expected `event: hello` immediately and `: ping` roughly every 25 s for > 2 minutes (proves Cloudflare isn't buffering or cutting it).
- [ ] **Step 4:** `docker logs travel-planner-api` shows client IPs from `X-Real-IP` that are not the Docker gateway (confirms `CF-Connecting-IP` passthrough) — log the IP in the request logger at debug level if needed.
- [ ] **Step 5:** Report results to the user; no commit unless fixes were needed.
