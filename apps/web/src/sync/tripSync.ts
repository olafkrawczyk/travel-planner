import { parseTrip, schemaVersion, type Trip } from "@app/domain";
import type { TripRepository } from "@app/storage";
import { ApiError, NetworkError, type ShareApi } from "./api";

/**
 * Per-tab live-share sync for the open shared trip (see
 * docs/superpowers/specs/2026-12-04-live-share-design.md, "sync engine").
 *
 * Outbound: every successful local save is coalesced (one POST per debounce
 * window, at most one in flight, always the newest trip). Inbound: SSE
 * `update` events from other clients are applied unless this tab has its own
 * unsent edit — that edit lands later and wins (last write wins). On every
 * (re)connect the server's `hello` rev is reconciled with local state.
 */

export type SyncStatus = "synced" | "syncing" | "offline" | "outdated";

export interface EventSourceLike {
  /** 0 connecting, 1 open, 2 closed (the browser gave up — we must reopen). */
  readonly readyState: number;
  addEventListener(type: "hello" | "update" | "ping" | "open" | "error", fn: (e: { data?: string }) => void): void;
  close(): void;
}

export interface TripSyncDeps {
  api: ShareApi;
  repo: TripRepository;
  openEvents: (url: string) => EventSourceLike;
  /** Random per tab; lets us drop the server's echo of our own saves. */
  clientId: string;
  /** Apply a collaborator's trip (the store persists it and updates the UI).
   *  Resolves false when the store declined it because a local edit is in
   *  progress — that edit will be pushed and win. */
  onRemoteTrip: (trip: Trip, remoteRev: number) => Promise<boolean>;
  onStatus: (s: SyncStatus) => void;
  onNotice: (message: string) => void;
  /** The server no longer has this share (expired); the link was removed. */
  onUnlinked: () => void;
  debounceMs?: number;
}

export const SYNC_NOTICES = {
  conflict: "Someone else changed this trip just before your edit — yours was saved on top",
  outdated: "A newer version of the app is available — reload to keep syncing",
  rateLimited: "Too many changes — retrying shortly",
  tooLarge: "This trip is too large to sync",
  failed: "Couldn't sync this trip — your changes are saved on this device",
} as const;

const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 60_000;
const SERVER_ERROR_RETRY_MS = 10_000;
/** Server pings every ~25 s; silence this long means a half-open connection. */
const STALL_MS = 65_000;

export class TripSync {
  private localId = "";
  private shareId = "";
  private es: EventSourceLike | null = null;
  private active = false;
  private outdated = false;
  /** Server revision this tab last matched (max of memory and storage). */
  private remoteRev = 0;
  private ready: Promise<void> = Promise.resolve();

  /** Newest local trip not yet sent. */
  private pending: Trip | null = null;
  /** Bumped on every local save; a push only clears pendingPush if no newer save arrived. */
  private seq = 0;
  private inFlight = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = RECONNECT_MIN_MS;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private status: SyncStatus | null = null;
  private listeningNetwork = false;

  constructor(private deps: TripSyncDeps) {}

  private clearConnection(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.watchdog) { clearTimeout(this.watchdog); this.watchdog = null; }
    this.es?.close();
    this.es = null;
  }

  private readonly handleOffline = (): void => {
    if (!this.active) return;
    this.clearConnection();
    if (!this.outdated) this.setStatus("offline");
  };

  private readonly handleOnline = (): void => {
    if (!this.active) return;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.clearConnection();
    if (!this.outdated) this.setStatus("syncing");
    this.open();
  };

  private isBrowserOffline(): boolean {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  start(localId: string, shareId: string): void {
    this.stop();
    this.localId = localId;
    this.shareId = shareId;
    this.active = true;
    this.outdated = false;
    this.reconnectDelay = RECONNECT_MIN_MS;
    this.ready = this.deps.repo.getSyncMeta(localId).then((m) => {
      this.remoteRev = Math.max(this.remoteRev, m?.remoteRev ?? 0);
    });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", this.handleOnline);
      window.addEventListener("offline", this.handleOffline);
      this.listeningNetwork = true;
    }
    if (this.isBrowserOffline()) {
      this.setStatus("offline");
      return;
    }
    this.setStatus("syncing");
    this.open();
  }

  stop(): void {
    this.active = false;
    if (this.listeningNetwork && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("online", this.handleOnline);
      window.removeEventListener("offline", this.handleOffline);
    }
    this.listeningNetwork = false;
    this.es?.close();
    this.es = null;
    for (const t of [this.flushTimer, this.retryTimer, this.reconnectTimer, this.watchdog]) if (t) clearTimeout(t);
    this.flushTimer = this.retryTimer = this.reconnectTimer = this.watchdog = null;
    this.pending = null;
    this.inFlight = false;
    this.remoteRev = 0;
    this.status = null;
  }

  localSaved(trip: Trip): void {
    if (!this.active || this.outdated) return;
    this.pending = trip;
    this.seq++;
    this.setStatus("syncing");
    this.scheduleFlush(this.deps.debounceMs ?? 500);
  }

  // ---- outbound -----------------------------------------------------------

  /** Fixed-window coalescing: a running timer is NOT reset, so a long drag still syncs. */
  private scheduleFlush(ms: number): void {
    if (this.flushTimer || this.retryTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, ms);
  }

  private async flush(): Promise<void> {
    if (!this.active || this.outdated || this.inFlight || !this.pending) return;
    await this.ready;
    const trip = this.pending;
    const mySeq = this.seq;
    this.pending = null;
    this.inFlight = true;
    const session = this.localId;
    try {
      const res = await this.deps.api.save(this.shareId, { trip, baseRev: this.remoteRev, clientId: this.deps.clientId });
      if (!this.active || session !== this.localId) return;
      this.remoteRev = Math.max(this.remoteRev, res.rev);
      if (res.conflict) this.deps.onNotice(SYNC_NOTICES.conflict);
      if (mySeq === this.seq && !this.pending) {
        await this.deps.repo.markPushed(this.localId, res.rev);
        this.reconnectDelay = RECONNECT_MIN_MS;
        this.setStatus("synced");
      }
    } catch (e) {
      if (!this.active || session !== this.localId) return;
      this.handleSaveError(e, trip);
    } finally {
      if (session === this.localId) this.inFlight = false;
    }
    if (this.active && this.pending && !this.outdated && !this.retryTimer) {
      this.scheduleFlush(this.deps.debounceMs ?? 500);
    }
  }

  private handleSaveError(e: unknown, trip: Trip): void {
    const requeue = () => {
      this.pending ??= trip;
    };
    if (e instanceof NetworkError) {
      requeue(); // pushed again on the next `hello` (stream reconnect)
      this.setStatus("offline");
      return;
    }
    if (!(e instanceof ApiError)) {
      requeue();
      this.setStatus("offline");
      this.deps.onNotice(SYNC_NOTICES.failed);
      return;
    }
    if (e.status === 429) {
      requeue();
      this.deps.onNotice(SYNC_NOTICES.rateLimited);
      this.retryAfter((e.retryAfterSec ?? 5) * 1000);
    } else if (e.status === 409 && e.code === "client-outdated") {
      this.markOutdated();
    } else if (e.status === 404) {
      void this.unlink();
    } else if (e.status === 413) {
      // Not retried until the next local save (pendingPush stays set in storage).
      this.setStatus("offline");
      this.deps.onNotice(SYNC_NOTICES.tooLarge);
    } else if (e.status >= 500) {
      requeue();
      this.setStatus("offline");
      this.retryAfter(SERVER_ERROR_RETRY_MS);
    } else {
      this.setStatus("offline");
      this.deps.onNotice(SYNC_NOTICES.failed);
    }
  }

  private retryAfter(ms: number): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, ms);
  }

  // ---- inbound ------------------------------------------------------------

  private open(): void {
    const es = this.deps.openEvents(this.deps.api.eventsUrl(this.shareId));
    this.es = es;
    this.armWatchdog(es);
    es.addEventListener("open", () => this.armWatchdog(es));
    es.addEventListener("ping", () => this.armWatchdog(es));
    es.addEventListener("hello", (e) => {
      this.armWatchdog(es);
      void this.onHello(e.data);
    });
    es.addEventListener("update", (e) => {
      this.armWatchdog(es);
      void this.onUpdate(e.data);
    });
    es.addEventListener("error", () => {
      if (!this.active || this.es !== es) return;
      if (!this.outdated) this.setStatus("offline");
      // EventSource retries by itself on network drops, but gives up for good
      // on a non-200 answer (e.g. nginx 502 while the api restarts).
      if (es.readyState === 2 && !this.isBrowserOffline()) {
        this.scheduleReconnect();
        void this.checkStillShared();
      }
    });
  }

  /** The stream was refused for good: if the share expired (404), unlink it
   *  instead of retrying and showing "offline" forever. */
  private async checkStillShared(): Promise<void> {
    if (this.isBrowserOffline()) return;
    const session = this.localId;
    try {
      if (this.deps.api.exists) {
        const ok = await this.deps.api.exists(this.shareId);
        if (!ok && this.active && session === this.localId) await this.unlink();
      } else {
        await this.deps.api.get(this.shareId);
      }
    } catch (e) {
      if (this.active && session === this.localId && e instanceof ApiError && e.status === 404) await this.unlink();
    }
  }

  /** Reopen the stream if it goes silent (e.g. a proxy or network keeps a dead connection open). */
  private armWatchdog(es: EventSourceLike): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (!this.active || this.es !== es) return;
      if (!this.outdated) this.setStatus("offline");
      es.close();
      this.open();
    }, STALL_MS);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.isBrowserOffline()) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.active) return;
      this.es?.close();
      this.open();
    }, delay);
  }

  private hasLocalWork(): boolean {
    return this.pending !== null || this.inFlight || this.flushTimer !== null || this.retryTimer !== null;
  }

  private async onHello(data: string | undefined): Promise<void> {
    if (!this.active) return;
    await this.ready;
    const serverRev = parse<{ rev: number }>(data)?.rev ?? 0;
    const meta = await this.deps.repo.getSyncMeta(this.localId);
    if (!this.active) return;
    if (!meta) {
      // Unlinked meanwhile (e.g. another tab saw a 404).
      this.stop();
      return;
    }
    this.remoteRev = Math.max(this.remoteRev, meta.remoteRev);
    if (this.outdated) return;
    if (meta.pendingPush || this.pending) {
      // Unsent local edits (possibly from before a reload) win: push them.
      if (!this.pending) this.pending = (await this.deps.repo.get(this.localId)) ?? null;
      if (this.retryTimer) return; // a rate-limit retry is already scheduled
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = null;
      await this.flush();
      return;
    }
    if (serverRev > this.remoteRev && !this.hasLocalWork()) {
      try {
        const got = await this.deps.api.get(this.shareId);
        await this.applyInbound(got.rev, got.trip);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) await this.unlink();
        else this.setStatus("offline");
        return;
      }
    }
    if (!this.hasLocalWork() && !this.outdated) this.setStatus("synced");
  }

  private async onUpdate(data: string | undefined): Promise<void> {
    if (!this.active || this.outdated || this.hasLocalWork()) return;
    await this.ready;
    if (!this.active || this.outdated || this.hasLocalWork()) return;
    const msg = parse<{ rev: number; trip: unknown; clientId: string }>(data);
    if (!msg || msg.clientId === this.deps.clientId) return;
    await this.applyInbound(msg.rev, msg.trip);
  }

  private async applyInbound(rev: number, raw: unknown): Promise<void> {
    if (!this.active || this.outdated) return;
    if (rev <= this.remoteRev) return; // stale or already applied
    if (this.hasLocalWork()) return; // our edit lands after this one and wins
    const rawVersion = Number((raw as { schemaVersion?: unknown } | null)?.schemaVersion ?? 0);
    if (rawVersion > schemaVersion) {
      this.markOutdated();
      return;
    }
    let trip: Trip;
    try {
      trip = parseTrip(raw);
    } catch {
      return; // the server validates every write; an unparseable trip is ignored
    }
    const applied = await this.deps.onRemoteTrip(trip, rev);
    // Declined → keep the old remoteRev so our next push reports the conflict.
    if (applied) this.remoteRev = Math.max(this.remoteRev, rev);
    if (this.active && !this.hasLocalWork()) this.setStatus("synced");
  }

  // ---- shared -------------------------------------------------------------

  private markOutdated(): void {
    this.outdated = true;
    this.pending = null;
    this.setStatus("outdated");
    this.deps.onNotice(SYNC_NOTICES.outdated);
  }

  private async unlink(): Promise<void> {
    const id = this.localId;
    this.stop();
    await this.deps.repo.unlinkShare(id);
    this.deps.onUnlinked();
  }

  private setStatus(s: SyncStatus): void {
    if (this.status === s) return;
    this.status = s;
    this.deps.onStatus(s);
  }
}

function parse<T>(data: string | undefined): T | null {
  if (!data) return null;
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}
