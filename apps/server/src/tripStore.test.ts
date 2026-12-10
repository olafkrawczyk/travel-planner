import { describe, expect, it } from "vitest";
import { TripStore } from "./tripStore";
import { loadConfig } from "./config";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

function makeStore() {
  let now = new Date("2026-01-01T00:00:00Z");
  const store = new TripStore(":memory:", () => now);
  return {
    store,
    advanceMs: (ms: number) => (now = new Date(now.getTime() + ms)),
    advanceDays: (d: number) => (now = new Date(now.getTime() + d * 86_400_000)),
  };
}

describe("TripStore", () => {
  it("create then get returns rev 1 and same json", () => {
    const { store } = makeStore();
    expect(store.create(ID_A, '{"a":1}', 4)).toEqual({ rev: 1 });
    expect(store.get(ID_A)).toEqual({ id: ID_A, json: '{"a":1}', rev: 1, schemaVersion: 4 });
  });

  it('create with an existing id returns "exists"', () => {
    const { store } = makeStore();
    store.create(ID_A, "{}", 4);
    expect(store.create(ID_A, "{}", 4)).toBe("exists");
  });

  it("save bumps rev and reports conflict only when baseRev differs", () => {
    const { store } = makeStore();
    store.create(ID_A, "{}", 4);
    expect(store.save(ID_A, '{"v":2}', 4, 1)).toEqual({ rev: 2, conflict: false });
    expect(store.save(ID_A, '{"v":3}', 4, 1)).toEqual({ rev: 3, conflict: true });
    expect(store.get(ID_A)?.json).toBe('{"v":3}');
  });

  it('save on missing id returns "not-found"', () => {
    const { store } = makeStore();
    expect(store.save(ID_A, "{}", 4, 1)).toBe("not-found");
  });

  it("sweep deletes rows untouched for N days and keeps touched ones", () => {
    const { store, advanceDays } = makeStore();
    store.create(ID_A, "{}", 4);
    store.create(ID_B, "{}", 4);
    advanceDays(181);
    store.get(ID_B);
    expect(store.sweep(180)).toBe(1);
    expect(store.get(ID_A)).toBeUndefined();
    expect(store.get(ID_B)).toBeDefined();
  });

  it("count and sizeBytes reflect stored rows", () => {
    const { store } = makeStore();
    store.create(ID_A, "{}", 4);
    store.create(ID_B, "{}", 4);
    expect(store.count()).toBe(2);
    expect(store.sizeBytes()).toBeGreaterThan(0);
  });

  it("getMeta returns rev and schemaVersion without loading json, or undefined when missing", () => {
    const { store } = makeStore();
    expect(store.getMeta(ID_A)).toBeUndefined();
    store.create(ID_A, '{"big":true}', 4);
    expect(store.getMeta(ID_A)).toEqual({ rev: 1, schemaVersion: 4 });
    store.save(ID_A, '{"big":false}', 5, 1);
    expect(store.getMeta(ID_A)).toEqual({ rev: 2, schemaVersion: 5 });
  });

  it("save rejects client-outdated when minSchemaVersion < stored schemaVersion", () => {
    const { store } = makeStore();
    store.create(ID_A, '{"v":1}', 5);
    expect(store.save(ID_A, '{"v":2}', 5, 1, 4)).toBe("client-outdated");
    expect(store.get(ID_A)).toEqual({ id: ID_A, json: '{"v":1}', rev: 1, schemaVersion: 5 });
    expect(store.save(ID_A, '{"v":2}', 5, 1, 5)).toEqual({ rev: 2, conflict: false });
    expect(store.get(ID_A)?.json).toBe('{"v":2}');
  });

  it("throttles touch writes within 30 minutes using the injected clock", () => {
    const { store, advanceMs, advanceDays } = makeStore();
    store.create(ID_A, "{}", 4);
    store.create(ID_B, "{}", 4);
    // 10 min later: touch is throttled (within 30 min window), so ID_A keeps t=0 last_access_at.
    advanceMs(10 * 60_000);
    store.touch(ID_A);
    // 25 more min later (35 min total): ID_B touch exceeds 30 min threshold and updates DB.
    advanceMs(25 * 60_000);
    store.touch(ID_B);
    // Advance to 180 days + 15 min after creation: ID_A (t=0) is older than 180d, ID_B (t=35m) is not.
    advanceDays(180);
    advanceMs(-20 * 60_000);
    expect(store.sweep(180)).toBe(1);
    expect(store.getMeta(ID_A)).toBeUndefined();
    expect(store.getMeta(ID_B)).toEqual({ rev: 1, schemaVersion: 4 });
  });
});

describe("loadConfig", () => {
  it("loadConfig defaults", () => {
    const c = loadConfig({});
    expect(c.rateCreatePerHour).toBe(10);
    expect(c.maxBodyBytes).toBe(1_000_000);
    expect(c.retentionDays).toBe(180);
    expect(c.port).toBe(8787);
    expect(loadConfig({ MAX_TRIPS: "5" }).maxTrips).toBe(5);
  });
});
