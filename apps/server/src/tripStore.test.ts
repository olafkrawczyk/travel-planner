import { describe, expect, it } from "vitest";
import { TripStore } from "./tripStore";
import { loadConfig } from "./config";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";

function makeStore() {
  let now = new Date("2026-01-01T00:00:00Z");
  const store = new TripStore(":memory:", () => now);
  return { store, advanceDays: (d: number) => (now = new Date(now.getTime() + d * 86_400_000)) };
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
