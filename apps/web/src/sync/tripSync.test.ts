import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schemaVersion, type Trip } from "@app/domain";
import type { SyncMeta, TripRepository } from "@app/storage";
import { ApiError, NetworkError, type ShareApi } from "./api";
import { TripSync, type EventSourceLike, type SyncStatus } from "./tripSync";

const SHARE = "11111111-1111-4111-8111-111111111111";
const LOCAL = "trip_local";

function trip(name: string): Trip {
  return {
    id: LOCAL,
    schemaVersion,
    name,
    timezone: "UTC",
    days: [
      { id: "d1", date: "2026-05-01", start: "09:00", end: "18:00", startLocation: "base", endLocation: "base", baseStartId: "h", baseEndId: "h" },
    ],
    places: [{ id: "h", name: "Hotel", lat: 1, lng: 1, category: "hotel", dwellMin: 0, priority: 3 }],
    travelOverrides: [],
    carRentals: [],
    visitedPlaceIds: [],
    settings: {} as Trip["settings"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as Trip;
}

class FakeES implements EventSourceLike {
  readyState = 1;
  closed = false;
  private listeners = new Map<string, Array<(e: { data?: string }) => void>>();
  constructor(readonly url: string) {}
  addEventListener(type: string, fn: (e: { data?: string }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, data?: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: data === undefined ? undefined : JSON.stringify(data) });
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(meta: SyncMeta = { shareId: SHARE, remoteRev: 1, pendingPush: false }) {
  let stored: SyncMeta | undefined = { ...meta };
  let localTrip = trip("local");
  const repo = {
    getSyncMeta: vi.fn(async () => (stored ? { ...stored } : undefined)),
    markPushed: vi.fn(async (_id: string, remoteRev: number) => {
      if (stored) stored = { ...stored, remoteRev, pendingPush: false };
    }),
    unlinkShare: vi.fn(async () => {
      stored = undefined;
    }),
    get: vi.fn(async () => localTrip),
  } as unknown as TripRepository;
  const api = {
    create: vi.fn(),
    get: vi.fn(),
    save: vi.fn(async () => ({ rev: 2, conflict: false })),
    eventsUrl: (id: string) => `/api/trips/${id}/events`,
  } satisfies ShareApi;
  const sources: FakeES[] = [];
  const statuses: SyncStatus[] = [];
  const notices: string[] = [];
  const remote: Array<[Trip, number]> = [];
  const onUnlinked = vi.fn();
  const sync = new TripSync({
    api,
    repo,
    clientId: "me",
    openEvents: (url) => {
      const es = new FakeES(url);
      sources.push(es);
      return es;
    },
    onRemoteTrip: async (t, rev) => {
      remote.push([t, rev]);
      return true;
    },
    onStatus: (s) => statuses.push(s),
    onNotice: (m) => notices.push(m),
    onUnlinked,
    debounceMs: 500,
  });
  return {
    sync,
    repo,
    api,
    sources,
    statuses,
    notices,
    remote,
    onUnlinked,
    es: () => sources[sources.length - 1]!,
    meta: () => stored,
    setLocal: (t: Trip) => (localTrip = t),
  };
}

const tick = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("TripSync outbound", () => {
  it("coalesces a burst of local saves into one POST with the newest trip", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    t.sync.localSaved(trip("b"));
    t.sync.localSaved(trip("c"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.api.save).toHaveBeenCalledTimes(1);
    expect(t.api.save).toHaveBeenCalledWith(SHARE, { trip: trip("c"), baseRev: 1, clientId: "me" });
    expect(t.meta()).toEqual({ shareId: SHARE, remoteRev: 2, pendingPush: false });
    expect(t.statuses.at(-1)).toBe("synced");
  });

  it("sends the next save after the in-flight one resolves, not concurrently", async () => {
    const t = setup();
    const first = deferred<{ rev: number; conflict: boolean }>();
    t.api.save.mockImplementationOnce(() => first.promise);
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    t.sync.localSaved(trip("b"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.api.save).toHaveBeenCalledTimes(1);
    first.resolve({ rev: 2, conflict: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(t.api.save).toHaveBeenCalledTimes(2);
    expect(t.api.save).toHaveBeenLastCalledWith(SHARE, { trip: trip("b"), baseRev: 2, clientId: "me" });
  });

  it("marks pushed only when no newer save arrived during the request", async () => {
    const t = setup();
    const first = deferred<{ rev: number; conflict: boolean }>();
    t.api.save.mockImplementationOnce(() => first.promise);
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    t.sync.localSaved(trip("b"));
    first.resolve({ rev: 2, conflict: false });
    await tick();
    expect(t.repo.markPushed).not.toHaveBeenCalled();
    t.api.save.mockResolvedValueOnce({ rev: 3, conflict: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(t.repo.markPushed).toHaveBeenCalledWith(LOCAL, 3);
  });

  it("conflict:true shows the conflict notice", async () => {
    const t = setup();
    t.api.save.mockResolvedValueOnce({ rev: 5, conflict: true });
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.notices).toContain("Someone else changed this trip just before your edit — yours was saved on top");
  });
});

describe("TripSync inbound", () => {
  it("ignores its own echo and stale revs", async () => {
    const t = setup({ shareId: SHARE, remoteRev: 3, pendingPush: false });
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.es().emit("update", { rev: 4, trip: trip("echo"), clientId: "me" });
    t.es().emit("update", { rev: 3, trip: trip("stale"), clientId: "other" });
    await tick();
    expect(t.remote).toEqual([]);
  });

  it("ignores inbound updates while a local save is pending or in flight", async () => {
    const t = setup();
    const first = deferred<{ rev: number; conflict: boolean }>();
    t.api.save.mockImplementationOnce(() => first.promise);
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("mine"));
    t.es().emit("update", { rev: 2, trip: trip("theirs"), clientId: "other" }); // pending
    await vi.advanceTimersByTimeAsync(500);
    t.es().emit("update", { rev: 3, trip: trip("theirs2"), clientId: "other" }); // in flight
    await tick();
    expect(t.remote).toEqual([]);
    first.resolve({ rev: 4, conflict: true });
    await tick();
  });

  it("applies a newer inbound update via onRemoteTrip with parsed trip and rev", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.es().emit("update", { rev: 2, trip: trip("theirs"), clientId: "other" });
    await tick();
    expect(t.remote).toHaveLength(1);
    expect(t.remote[0]![0].name).toBe("theirs");
    expect(t.remote[0]![1]).toBe(2);
  });

  it("a remote trip the store declines does not advance remoteRev (our next push reports the conflict)", async () => {
    const t = setup();
    const declining = new TripSync({ ...(t.sync as unknown as { deps: ConstructorParameters<typeof TripSync>[0] }).deps, onRemoteTrip: async () => false });
    declining.start(LOCAL, SHARE);
    await tick();
    t.es().emit("update", { rev: 2, trip: trip("theirs"), clientId: "other" });
    await tick();
    declining.localSaved(trip("mine"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.api.save).toHaveBeenLastCalledWith(SHARE, { trip: trip("mine"), baseRev: 1, clientId: "me" });
    declining.stop();
  });

  it("inbound trip with a newer schemaVersion sets outdated instead of applying", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.es().emit("update", { rev: 2, trip: { ...trip("future"), schemaVersion: schemaVersion + 1 }, clientId: "other" });
    await tick();
    expect(t.remote).toEqual([]);
    expect(t.statuses.at(-1)).toBe("outdated");
    expect(t.notices).toContain("A newer version of the app is available — reload to keep syncing");
  });
});

describe("TripSync reconnect and errors", () => {
  it("hello with pendingPush pushes the local trip; hello with newer server rev pulls and applies", async () => {
    const a = setup({ shareId: SHARE, remoteRev: 1, pendingPush: true });
    a.setLocal(trip("offline edit"));
    a.sync.start(LOCAL, SHARE);
    await tick();
    a.es().emit("hello", { rev: 4 });
    await tick();
    expect(a.api.save).toHaveBeenCalledWith(SHARE, { trip: trip("offline edit"), baseRev: 1, clientId: "me" });

    const b = setup({ shareId: SHARE, remoteRev: 1, pendingPush: false });
    b.api.get.mockResolvedValueOnce({ trip: trip("server"), rev: 4 });
    b.sync.start(LOCAL, SHARE);
    await tick();
    b.es().emit("hello", { rev: 4 });
    await tick();
    expect(b.remote.map(([tr, rev]) => [tr.name, rev])).toEqual([["server", 4]]);
    expect(b.statuses.at(-1)).toBe("synced");
  });

  it("network error sets offline; next hello resyncs and sets synced", async () => {
    const t = setup();
    t.api.save.mockRejectedValueOnce(new NetworkError());
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.statuses.at(-1)).toBe("offline");
    t.api.save.mockResolvedValueOnce({ rev: 2, conflict: false });
    t.es().emit("hello", { rev: 1 });
    await tick();
    expect(t.api.save).toHaveBeenCalledTimes(2);
    expect(t.statuses.at(-1)).toBe("synced");
  });

  it("reopens the event stream with backoff when the browser gives up on it", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    const first = t.es();
    first.readyState = 2; // e.g. nginx answered 502 while the api restarted
    first.emit("error");
    expect(t.statuses.at(-1)).toBe("offline");
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.sources.length).toBe(2);
    expect(first.closed).toBe(true);
  });

  it("reopens a silent stream after the watchdog window (half-open connection)", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.es().emit("hello", { rev: 1 });
    await tick();
    await vi.advanceTimersByTimeAsync(60_000);
    t.es().emit("ping", {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sources.length).toBe(1); // pings keep it alive
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sources.length).toBe(2);
    expect(t.sources[0]!.closed).toBe(true);
  });

  it("a stream refused because the share expired unlinks it instead of staying offline", async () => {
    const t = setup();
    t.api.get.mockRejectedValueOnce(new ApiError(404, "not-found"));
    t.sync.start(LOCAL, SHARE);
    await tick();
    const es = t.es();
    es.readyState = 2; // server answered 404 to the events request
    es.emit("error");
    await tick();
    expect(t.repo.unlinkShare).toHaveBeenCalledWith(LOCAL);
    expect(t.onUnlinked).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.sources.length).toBe(1); // no reconnect loop
  });

  it("429 shows the rate-limit notice and retries the newest trip after Retry-After", async () => {
    const t = setup();
    t.api.save.mockRejectedValueOnce(new ApiError(429, "rate-limited", 3));
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.notices).toContain("Too many changes — retrying shortly");
    t.sync.localSaved(trip("b"));
    await vi.advanceTimersByTimeAsync(2900);
    expect(t.api.save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(t.api.save).toHaveBeenCalledTimes(2);
    expect(t.api.save).toHaveBeenLastCalledWith(SHARE, { trip: trip("b"), baseRev: 1, clientId: "me" });
  });

  it("409 client-outdated sets outdated, shows reload notice and stops pushing", async () => {
    const t = setup();
    t.api.save.mockRejectedValueOnce(new ApiError(409, "client-outdated"));
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.statuses.at(-1)).toBe("outdated");
    expect(t.notices).toContain("A newer version of the app is available — reload to keep syncing");
    t.sync.localSaved(trip("b"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.api.save).toHaveBeenCalledTimes(1);
  });

  it("404 unlinks the share, calls onUnlinked and closes the event source", async () => {
    const t = setup();
    t.api.save.mockRejectedValueOnce(new ApiError(404, "not-found"));
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.repo.unlinkShare).toHaveBeenCalledWith(LOCAL);
    expect(t.onUnlinked).toHaveBeenCalled();
    expect(t.es().closed).toBe(true);
  });

  it("413 sets offline with a too-large notice and does not retry by itself", async () => {
    const t = setup();
    t.api.save.mockRejectedValueOnce(new ApiError(413, "too-large"));
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.statuses.at(-1)).toBe("offline");
    expect(t.notices).toContain("This trip is too large to sync");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.api.save).toHaveBeenCalledTimes(1);
  });

  it("stop closes the event source and cancels pending timers", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("a"));
    t.sync.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.api.save).not.toHaveBeenCalled();
    expect(t.es().closed).toBe(true);
  });

  it("onUpdate skips JSON.parse when local edits are pending or client is outdated", async () => {
    const t = setup();
    t.sync.start(LOCAL, SHARE);
    await tick();
    t.sync.localSaved(trip("mine"));
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      t.es().emit("update", { rev: 2, trip: trip("theirs"), clientId: "other" });
      await tick();
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }
    t.sync.stop();
  });

  it("checkStillShared uses api.exists when available and skips while navigator.onLine is false", async () => {
    const t = setup();
    const exists = vi.fn(async () => false);
    (t.api as ShareApi).exists = exists;
    t.sync.start(LOCAL, SHARE);
    await tick();
    vi.stubGlobal("navigator", { onLine: false });
    try {
      const es = t.es();
      es.readyState = 2;
      es.emit("error");
      await tick();
      expect(exists).not.toHaveBeenCalled();
      expect(t.api.get).not.toHaveBeenCalled();

      vi.stubGlobal("navigator", { onLine: true });
      es.emit("error");
      await tick();
      expect(exists).toHaveBeenCalledWith(SHARE);
      expect(t.api.get).not.toHaveBeenCalled();
      expect(t.onUnlinked).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("pauses timers on window offline, reconnects immediately on online, and cleans up listeners on stop", async () => {
    const listeners = new Map<string, Set<() => void>>();
    const fakeWindow = {
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        listeners.get(type)?.delete(fn);
      }),
    };
    const emitWin = (type: string) => {
      for (const fn of listeners.get(type) ?? []) fn();
    };
    vi.stubGlobal("window", fakeWindow);
    try {
      const t = setup();
      t.sync.start(LOCAL, SHARE);
      await tick();
      expect(t.sources).toHaveLength(1);

      emitWin("offline");
      expect(t.statuses.at(-1)).toBe("offline");
      expect(t.sources[0]!.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(t.sources).toHaveLength(1); // no watchdog/reconnect while offline

      emitWin("online");
      expect(t.sources).toHaveLength(2); // reconnected immediately
      expect(t.statuses.at(-1)).toBe("syncing");

      t.sync.stop();
      expect(listeners.get("online")?.size ?? 0).toBe(0);
      expect(listeners.get("offline")?.size ?? 0).toBe(0);
      emitWin("online");
      expect(t.sources).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
