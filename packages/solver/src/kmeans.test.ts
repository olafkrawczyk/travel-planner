import { describe, expect, it } from "vitest";
import { kMeans } from "./kmeans";
import { place, DEG_PER_KM } from "./testUtils";

describe("kMeans", () => {
  it("returns an empty assignment for k <= 0", () => {
    const places = [place({ id: "a", lat: 0, lng: 0 })];
    expect(kMeans(places, 0)).toEqual([]);
    expect(kMeans(places, -1)).toEqual([]);
  });

  it("assigns one place per cluster when k >= places.length", () => {
    const places = [place({ id: "a", lat: 0, lng: 0 }), place({ id: "b", lat: 1, lng: 1 })];
    expect(kMeans(places, 5)).toEqual([0, 1]);
    expect(kMeans(places, 2)).toEqual([0, 1]);
  });

  it("groups two tight, well-separated clusters correctly", () => {
    // Group A near (0,0), group B ~50km away — far larger than any
    // reasonable cluster radius, so k-means should never confuse them.
    const a1 = place({ id: "a1", lat: 0, lng: 0 });
    const a2 = place({ id: "a2", lat: 0.2 * DEG_PER_KM, lng: 0 });
    const a3 = place({ id: "a3", lat: 0, lng: 0.2 * DEG_PER_KM });
    const b1 = place({ id: "b1", lat: 50 * DEG_PER_KM, lng: 0 });
    const b2 = place({ id: "b2", lat: 50.2 * DEG_PER_KM, lng: 0 });
    const places = [a1, a2, a3, b1, b2];

    const assignments = kMeans(places, 2);
    expect(assignments).toHaveLength(5);
    // The three "a" places share a cluster, distinct from the two "b" places.
    expect(assignments[0]).toBe(assignments[1]);
    expect(assignments[0]).toBe(assignments[2]);
    expect(assignments[3]).toBe(assignments[4]);
    expect(assignments[0]).not.toBe(assignments[3]);
  });

  it("is deterministic across repeated runs on the same input", () => {
    const places = Array.from({ length: 12 }, (_, i) =>
      place({ id: `p${i}`, lat: (i % 4) * DEG_PER_KM, lng: Math.floor(i / 4) * 40 * DEG_PER_KM }),
    );
    const first = kMeans(places, 3);
    const second = kMeans(places, 3);
    expect(second).toEqual(first);
  });

  it("respects a capacity constraint, never overfilling a cluster", () => {
    // 9 places, k=3, capacity=3 -> every cluster must end up with exactly 3.
    const places = Array.from({ length: 9 }, (_, i) =>
      place({ id: `p${i}`, lat: (i % 3) * DEG_PER_KM, lng: Math.floor(i / 3) * 40 * DEG_PER_KM }),
    );
    const assignments = kMeans(places, 3, { capacity: 3 });
    const counts = new Map<number, number>();
    for (const c of assignments) counts.set(c, (counts.get(c) ?? 0) + 1);
    expect(counts.size).toBe(3);
    for (const count of counts.values()) expect(count).toBe(3);
  });

  it("assigns every place even when capacity is tighter than an even split", () => {
    const places = Array.from({ length: 7 }, (_, i) => place({ id: `p${i}`, lat: i * DEG_PER_KM, lng: 0 }));
    // capacity * k = 2 * 3 = 6 < 7 places: the safety-net fallback must still
    // place the 7th place somewhere rather than leaving it unassigned.
    const assignments = kMeans(places, 3, { capacity: 2 });
    expect(assignments).toHaveLength(7);
    for (const c of assignments) expect(c).toBeGreaterThanOrEqual(0);
  });
});

describe("kMeans regressions", () => {
  it("floors a non-integer k instead of crashing", () => {
    const places = [0, 1, 2, 3, 4].map((i) => place({ id: `p${i}`, lat: i, lng: i }));
    const a = kMeans(places, 2.5);
    expect(a).toHaveLength(5);
    for (const c of a) expect([0, 1]).toContain(c);
    expect(kMeans(places, 2.5, { capacity: 3 })).toHaveLength(5);
    expect(kMeans(places, 0.5)).toEqual([]);
    expect(kMeans(places, Number.NaN)).toEqual([]);
  });

  it("averages longitudes across the antimeridian when updating centroids", () => {
    // Cluster A straddles lng 180; cluster B sits at lng 60. With naive
    // averaging A's centroid jumps to lng 0, after which A's own points are
    // nearer B's centroid and the clustering collapses.
    const a = [179.9, -179.9, 179.95, -179.95].map((lng, i) => place({ id: `a${i}`, lat: -17, lng }));
    const b = [60, 60.01, 60.02].map((lng, i) => place({ id: `b${i}`, lat: -17, lng }));
    const assignments = kMeans([...a, ...b], 2);
    const aCluster = assignments[0]!;
    expect(assignments.slice(0, 4).every((c) => c === aCluster)).toBe(true);
    expect(assignments.slice(4).every((c) => c !== aCluster)).toBe(true);
  });

  it("incremental k-means++ seeding and capacity fallback are deterministic for larger k", () => {
    const places = Array.from({ length: 25 }, (_, i) =>
      place({
        id: `p${i}`,
        lat: 35.6 + (i % 5) * 4 * DEG_PER_KM,
        lng: 139.6 + Math.floor(i / 5) * 4 * DEG_PER_KM,
      }),
    );
    const a1 = kMeans(places, 5);
    const a2 = kMeans(places, 5);
    expect(a1).toEqual(a2);
    expect(new Set(a1).size).toBe(5);

    // Capacity tighter than N/k exercises the fallback nearest-centroid reuse path.
    const tight1 = kMeans(places, 5, { capacity: 4 });
    const tight2 = kMeans(places, 5, { capacity: 4 });
    expect(tight1).toEqual(tight2);
    expect(tight1).toHaveLength(25);
    for (const c of tight1) expect(c).toBeGreaterThanOrEqual(0);
  });
});
