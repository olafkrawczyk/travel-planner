import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseTrip, type Trip } from "@app/domain";

const h = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const syncs: any[] = [];
  const api = {
    create: vi.fn(),
    get: vi.fn(),
    save: vi.fn(),
    eventsUrl: (id: string) => `/api/trips/${id}/events`,
  };
  const solve = vi.fn((..._args: unknown[]): Promise<unknown> => new Promise(() => {}));
  return { syncs, api, solve };
});

vi.mock("./worker/solverClient", () => ({
  solverClient: {
    solve: h.solve,
    resolve: vi.fn(() => new Promise(() => {})),
    evaluateBaseSuggestions: vi.fn(() => Promise.resolve([])),
    cancelShadowSolves: vi.fn(),
  },
}));
vi.mock("@app/storage", () => ({
  LocalRepository: class {},
  DexieMatrixCache: class {
    async get() {
      return undefined;
    }
    async put() {}
  },
  matrixCacheKey: () => "k",
}));
vi.mock("./sync/api", async (orig) => {
  const real = await orig<typeof import("./sync/api")>();
  return { ...real, createShareApi: () => h.api };
});
vi.mock("./sync/tripSync", async (orig) => ({
  ...(await orig<typeof import("./sync/tripSync")>()),
  TripSync: class {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    started: any = null;
    stopped = false;
    saved: Trip[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(readonly deps: any) {
      h.syncs.push(this);
    }
    start(localId: string, shareId: string) {
      this.started = [localId, shareId];
    }
    stop() {
      this.stopped = true;
    }
    localSaved(t: Trip) {
      this.saved.push(t);
    }
  },
}));

import { ApiError, NetworkError } from "./sync/api";
import { useStore } from "./store";
import { dateRange, emptyTrip } from "./tripFactory";

const SHARE = "11111111-1111-4111-8111-111111111111";

interface Meta {
  shareId: string;
  remoteRev: number;
  pendingPush: boolean;
}

/** In-memory stand-in for LocalRepository incl. share metadata. */
class FakeRepo {
  trips = new Map<string, { trip: Trip; rev: number }>();
  meta = new Map<string, Meta>();
  private n = 0;
  /** Test hooks: hold put/applyRemote until released. */
  putGate: Promise<void> | null = null;
  applyGate: Promise<void> | null = null;
  async list() {
    return { trips: [...this.trips.values()].map((r) => r.trip), failedCount: 0 };
  }
  async get(id: string) {
    return this.trips.get(id)?.trip;
  }
  async getWithRevision(id: string) {
    return this.trips.get(id);
  }
  async put(trip: Trip) {
    if (this.putGate) await this.putGate;
    const rev = (this.trips.get(trip.id)?.rev ?? 0) + 1;
    this.trips.set(trip.id, { trip, rev });
    const m = this.meta.get(trip.id);
    if (m) this.meta.set(trip.id, { ...m, pendingPush: true });
    return { rev, conflict: false };
  }
  async delete(id: string) {
    this.trips.delete(id);
    this.meta.delete(id);
  }
  async exportJson(id: string) {
    return JSON.stringify(this.trips.get(id)!.trip);
  }
  async importJson(json: string) {
    const trip = { ...(JSON.parse(json) as Trip), id: `trip_imported_${++this.n}` };
    await this.put(trip);
    return trip;
  }
  async getSyncMeta(id: string) {
    return this.meta.get(id);
  }
  async findByShareId(shareId: string) {
    for (const [id, m] of this.meta) if (m.shareId === shareId) return this.trips.get(id)?.trip;
    return undefined;
  }
  async linkShare(id: string, shareId: string, remoteRev: number) {
    this.meta.set(id, { shareId, remoteRev, pendingPush: false });
  }
  async unlinkShare(id: string) {
    this.meta.delete(id);
  }
  async markPushed() {}
  async applyRemote(trip: Trip, remoteRev: number) {
    if (this.applyGate) await this.applyGate;
    const m0 = this.meta.get(trip.id);
    if (m0?.pendingPush || (m0?.remoteRev ?? 0) >= remoteRev) return null;
    const rev = (this.trips.get(trip.id)?.rev ?? 0) + 1;
    this.trips.set(trip.id, { trip, rev });
    const m = this.meta.get(trip.id)!;
    this.meta.set(trip.id, { ...m, remoteRev, pendingPush: false });
    return rev;
  }
}

let repo: FakeRepo;
const writeText = vi.fn(async () => {});

function makeTrip(name = "Shared trip"): Trip {
  return emptyTrip(name, dateRange("2026-05-01", "2026-05-03"));
}

async function seed(trip: Trip, linked = false) {
  await repo.put(trip);
  if (linked) await repo.linkShare(trip.id, SHARE, 1);
  useStore.setState({ trips: [trip] });
}

const lastSync = () => h.syncs[h.syncs.length - 1];

beforeEach(() => {
  vi.clearAllMocks();
  h.syncs.length = 0;
  useStore.getState().closeTrip();
  repo = new FakeRepo();
  useStore.setState({
    repo: repo as unknown as ReturnType<typeof useStore.getState>["repo"],
    trips: [],
    toast: null,
    toasts: [],
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("window", { location: { origin: "https://travel.example", pathname: "/" } });
});
afterEach(() => vi.unstubAllGlobals());

describe("shareTripLive", () => {
  it("shareTripLive creates a share once and reuses the link afterwards", async () => {
    const trip = makeTrip();
    await seed(trip);
    h.api.create.mockResolvedValueOnce({ rev: 1 });
    const first = await useStore.getState().shareTripLive(trip.id);
    expect(first).toBe("Link copied — anyone with it can edit");
    expect(h.api.create).toHaveBeenCalledTimes(1);
    const shareId = (await repo.getSyncMeta(trip.id))!.shareId;
    expect(writeText).toHaveBeenLastCalledWith(`https://travel.example/#share=${shareId}`);
    const second = await useStore.getState().shareTripLive(trip.id);
    expect(second).toBe("Link copied");
    expect(h.api.create).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenLastCalledWith(`https://travel.example/#share=${shareId}`);
  });

  it("shareTripLive falls back to the snapshot link when the server is unreachable", async () => {
    const trip = makeTrip();
    await seed(trip);
    h.api.create.mockRejectedValueOnce(new NetworkError());
    vi.stubGlobal("CompressionStream", undefined); // snapshot path then reports its own message
    const msg = await useStore.getState().shareTripLive(trip.id);
    expect(msg).toMatch(/^Live sharing is unavailable right now — /);
    expect(await repo.getSyncMeta(trip.id)).toBeUndefined();
  });

  it("shareTripLive falls back on 503 capacity and on 413", async () => {
    const trip = makeTrip();
    await seed(trip);
    vi.stubGlobal("CompressionStream", undefined);
    h.api.create.mockRejectedValueOnce(new ApiError(503, "capacity"));
    expect(await useStore.getState().shareTripLive(trip.id)).toMatch(/^Live sharing is unavailable right now — /);
    h.api.create.mockRejectedValueOnce(new ApiError(413, "too-large"));
    expect(await useStore.getState().shareTripLive(trip.id)).toMatch(/^Live sharing is unavailable right now — /);
  });

  it("sharing the open trip starts syncing it", async () => {
    const trip = makeTrip();
    await seed(trip);
    await useStore.getState().openTrip(trip.id);
    h.api.create.mockResolvedValueOnce({ rev: 1 });
    await useStore.getState().shareTripLive(trip.id);
    const shareId = (await repo.getSyncMeta(trip.id))!.shareId;
    expect(lastSync().started).toEqual([trip.id, shareId]);
    expect(useStore.getState().currentShareId).toBe(shareId);
  });
});

describe("openSharedLink", () => {
  it("openSharedLink twice opens the same local trip without duplicating", async () => {
    h.api.get.mockResolvedValue({ trip: makeTrip("From link"), rev: 3 });
    await Promise.all([useStore.getState().openSharedLink(SHARE), useStore.getState().openSharedLink(SHARE)]);
    await useStore.getState().openSharedLink(SHARE);
    expect(h.api.get).toHaveBeenCalledTimes(1);
    expect(repo.trips.size).toBe(1);
    expect(useStore.getState().trips).toHaveLength(1);
    const open = useStore.getState().currentTrip!;
    expect(open.name).toBe("From link");
    expect(await repo.getSyncMeta(open.id)).toEqual({ shareId: SHARE, remoteRev: 3, pendingPush: false });
    expect(lastSync().started).toEqual([open.id, SHARE]);
  });

  it("openSharedLink after deleting the local copy re-imports a fresh linked trip", async () => {
    h.api.get.mockResolvedValue({ trip: makeTrip("From link"), rev: 3 });
    await useStore.getState().openSharedLink(SHARE);
    const firstId = useStore.getState().currentTrip!.id;
    await useStore.getState().deleteTrip(firstId);
    await useStore.getState().openSharedLink(SHARE);
    const secondId = useStore.getState().currentTrip!.id;
    expect(secondId).not.toBe(firstId);
    expect(h.api.get).toHaveBeenCalledTimes(2);
    expect((await repo.getSyncMeta(secondId))?.shareId).toBe(SHARE);
  });

  it("openSharedLink shows the expired message on 404 and the server message on network error", async () => {
    h.api.get.mockRejectedValueOnce(new ApiError(404, "not-found"));
    await useStore.getState().openSharedLink(SHARE);
    expect(useStore.getState().toast).toBe("This shared trip has expired or doesn't exist");
    h.api.get.mockRejectedValueOnce(new NetworkError());
    await useStore.getState().openSharedLink(SHARE);
    expect(useStore.getState().toast).toBe("Couldn't reach the server");
    expect(repo.trips.size).toBe(0);
  });

  it("a link to a trip saved by a newer app version asks for a reload", async () => {
    h.api.get.mockResolvedValueOnce({ trip: { ...makeTrip(), schemaVersion: 999 }, rev: 1 });
    await useStore.getState().openSharedLink(SHARE);
    expect(useStore.getState().toast).toBe("A newer version of the app is available — reload to keep syncing");
    expect(repo.trips.size).toBe(0);
  });

  it("openSharedLink imports via repo.put directly without redundant importJson round-trip", async () => {
    const importSpy = vi.spyOn(repo, "importJson");
    h.api.get.mockResolvedValueOnce({ trip: makeTrip("Direct"), rev: 2 });
    await useStore.getState().openSharedLink(SHARE);
    expect(importSpy).not.toHaveBeenCalled();
    expect(useStore.getState().currentTrip?.name).toBe("Direct");
  });
});

describe("sync lifecycle", () => {
  it("local edits of a shared open trip call sync.localSaved; unshared trips do not", async () => {
    const shared = makeTrip("Shared");
    await seed(shared, true);
    await useStore.getState().openTrip(shared.id);
    useStore.getState().mutateTrip((d) => {
      d.name = "Renamed";
    });
    await vi.waitFor(() => expect(lastSync().saved.map((t: Trip) => t.name)).toEqual(["Renamed"]));

    const solo = makeTrip("Solo");
    await seed(solo);
    await useStore.getState().openTrip(solo.id);
    const before = h.syncs.length;
    useStore.getState().mutateTrip((d) => {
      d.name = "Solo renamed";
    });
    await vi.waitFor(() => expect(useStore.getState().saveState).toBe("saved"));
    expect(h.syncs.length).toBe(before);
    expect(useStore.getState().syncStatus).toBeNull();
  });

  it("remote trip replaces currentTrip, clears undo/redo, regenerates and toasts", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    useStore.setState({ past: [trip], future: [trip], dirty: false, pendingChanges: 0 });
    h.solve.mockClear();
    const remote = { ...trip, id: "trip_on_someone_elses_device", name: "Theirs" };
    await lastSync().deps.onRemoteTrip(remote, 5);
    const s = useStore.getState();
    expect(h.solve).toHaveBeenCalledTimes(1);
    expect((h.solve.mock.calls[0]?.[0] as Trip).name).toBe("Theirs");
    expect(s.solving).toBe(true);
    expect(s.currentTrip?.name).toBe("Theirs");
    expect(s.currentTrip?.id).toBe(trip.id);
    expect(s.trips.find((t) => t.id === trip.id)?.name).toBe("Theirs");
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.dirty).toBe(false);
    expect(s.toast).toBe("Trip updated by a collaborator");
    expect(repo.trips.get(trip.id)?.trip.name).toBe("Theirs");
  });

  it("a collaborator's visited-only change is applied silently", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    useStore.setState({ dirty: false, pendingChanges: 0, toast: null, toasts: [], past: [trip] });
    h.solve.mockClear();
    const before = useStore.getState();
    await lastSync().deps.onRemoteTrip({ ...trip, visitedPlaceIds: ["p1"] }, 5);
    const s = useStore.getState();
    expect(s.currentTrip?.visitedPlaceIds).toEqual(["p1"]);
    expect(s.trips.find((t) => t.id === trip.id)?.visitedPlaceIds).toEqual(["p1"]);
    expect(h.solve).not.toHaveBeenCalled();
    expect(s.toast).toBeNull();
    expect(s.toasts).toBe(before.toasts);
    expect(s.dirty).toBe(false);
    expect(s.pendingChanges).toBe(0);
    expect(s.past).toEqual([]);
  });

  it("a collaborator's visited-only change is silent after local store edits (parsed remote)", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    // Edit through store actions: a place from an object literal (key order
    // unlike PlaceSchema) and a day lock set via immer.
    useStore.getState().addPlace({
      priority: 2,
      dwellMin: 45,
      category: "museum",
      lng: 139.7,
      lat: 35.6,
      name: "Literal place",
      id: "p_lit",
    });
    useStore.getState().mutateTrip((d) => {
      d.days[0]!.locked = true;
    });
    const local = useStore.getState().currentTrip!;
    await new Promise((r) => setTimeout(r, 0)); // let the local saves land
    // ...and let those edits have been pushed, so the remote revision applies.
    repo.meta.set(trip.id, { shareId: SHARE, remoteRev: 1, pendingPush: false });
    useStore.setState({ dirty: false, pendingChanges: 0, toast: null, toasts: [] });
    const pastBefore = useStore.getState().past;
    expect(pastBefore.length).toBeGreaterThan(0);
    h.solve.mockClear();
    // What TripSync hands over: the collaborator's copy run through parseTrip.
    const remote = parseTrip({
      ...JSON.parse(JSON.stringify(local)),
      visitedPlaceIds: ["p_lit"],
      updatedAt: "2030-01-01T00:00:00.000Z",
    });
    await lastSync().deps.onRemoteTrip(remote, 5);
    const s = useStore.getState();
    expect(s.currentTrip?.visitedPlaceIds).toEqual(["p_lit"]);
    expect(h.solve).not.toHaveBeenCalled();
    expect(s.toast).toBeNull();
    expect(s.dirty).toBe(false);
    expect(s.pendingChanges).toBe(0);
  });

  it("a visited change together with another edit toasts and regenerates", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    h.solve.mockClear();
    await lastSync().deps.onRemoteTrip({ ...trip, name: "Theirs", visitedPlaceIds: ["p1"] }, 5);
    expect(h.solve).toHaveBeenCalledTimes(1);
    expect(useStore.getState().toast).toBe("Trip updated by a collaborator");
  });

  it("a declined collaborator update does not start a solve", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    h.solve.mockClear();
    let release!: () => void;
    repo.putGate = new Promise((r) => (release = r)); // local save stays in flight
    useStore.getState().mutateTrip((d) => {
      d.name = "Mine edited";
    });
    const applied = lastSync().deps.onRemoteTrip({ ...trip, name: "Theirs" }, 2);
    repo.putGate = null;
    release();
    expect(await applied).toBe(false);
    expect(h.solve).not.toHaveBeenCalled();
  });

  it("a collaborator's update arriving while a local edit is still being saved does not overwrite it", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    let release!: () => void;
    repo.putGate = new Promise((r) => (release = r));
    useStore.getState().mutateTrip((d) => {
      d.name = "Mine edited";
    });
    const applied = lastSync().deps.onRemoteTrip({ ...trip, name: "Theirs" }, 2);
    repo.putGate = null;
    release();
    expect(await applied).toBe(false);
    expect(useStore.getState().currentTrip?.name).toBe("Mine edited");
    expect(repo.trips.get(trip.id)?.trip.name).toBe("Mine edited");
  });

  it("an edit made while a remote update is being stored keeps the user's version on screen", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    let release!: () => void;
    repo.applyGate = new Promise((r) => (release = r));
    const applied = lastSync().deps.onRemoteTrip({ ...trip, name: "Theirs" }, 2);
    await Promise.resolve();
    await Promise.resolve();
    useStore.getState().mutateTrip((d) => {
      d.name = "Mine edited";
    });
    repo.applyGate = null;
    release();
    expect(await applied).toBe(false);
    await vi.waitFor(() => expect(useStore.getState().saveState).toBe("saved"));
    expect(useStore.getState().currentTrip?.name).toBe("Mine edited");
    expect(repo.trips.get(trip.id)?.trip.name).toBe("Mine edited");
    expect(useStore.getState().toasts.some((t) => /another tab/.test(t.message))).toBe(false);
  });

  it("when another tab here has a newer unpushed edit, the remote update shows the stored copy", async () => {
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    await repo.put({ ...trip, name: "Other tab edit" }); // same browser, pendingPush
    expect(await lastSync().deps.onRemoteTrip({ ...trip, name: "Older remote" }, 2)).toBe(true);
    expect(useStore.getState().currentTrip?.name).toBe("Other tab edit");
    expect(useStore.getState().currentTripRev).toBe(repo.trips.get(trip.id)?.rev);
  });

  it("a solve in flight when a remote update lands is superseded by a solve of the remote trip", async () => {
    let finish!: (it: unknown) => void;
    h.solve.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    const trip = makeTrip("Mine");
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id); // starts the (held) solve
    h.solve.mockClear();
    await lastSync().deps.onRemoteTrip({ ...trip, name: "Theirs" }, 2);
    finish({ days: [], unscheduled: [], stats: { totalTravelMin: 0, totalWaitMin: 0, score: 0 } });
    await Promise.resolve();
    const s = useStore.getState();
    expect(h.solve).toHaveBeenCalledTimes(1);
    expect((h.solve.mock.calls[0]?.[0] as Trip).name).toBe("Theirs");
    // The stale result is ignored; the new solve is still running.
    expect(s.solving).toBe(true);
    expect(s.itinerary).toBeNull();
    expect(s.currentTrip?.name).toBe("Theirs");
  });

  it("switching or closing trips stops the sync engine", async () => {
    const a = makeTrip("A");
    const b = makeTrip("B");
    await seed(a, true);
    await repo.put(b);
    useStore.setState({ trips: [a, b] });
    await useStore.getState().openTrip(a.id);
    const syncA = lastSync();
    await useStore.getState().openTrip(b.id);
    expect(syncA.stopped).toBe(true);
    expect(useStore.getState().currentShareId).toBeNull();
    await useStore.getState().openTrip(a.id);
    const syncA2 = lastSync();
    useStore.getState().closeTrip();
    expect(syncA2.stopped).toBe(true);
    expect(useStore.getState().syncStatus).toBeNull();
  });

  it("an expired share unlinks and tells the user", async () => {
    const trip = makeTrip();
    await seed(trip, true);
    await useStore.getState().openTrip(trip.id);
    lastSync().deps.onUnlinked();
    expect(useStore.getState().currentShareId).toBeNull();
    expect(useStore.getState().toast).toBe("This shared trip has expired or doesn't exist");
  });
});
