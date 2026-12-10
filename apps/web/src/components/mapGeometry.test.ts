import { describe, expect, it } from "vitest";
import type { Itinerary } from "@app/domain";
import {
  buildPlaceDayMap,
  insetFitPadding,
  isHotelPlace,
  LruCache,
  markerZIndex,
  mergeRouteGeometries,
  resolveFocusedDayId,
  routeCoordKey,
} from "./mapGeometry";

describe("isHotelPlace", () => {
  it("is true only for category hotel", () => {
    expect(isHotelPlace({ category: "hotel" })).toBe(true);
  });
  it("does not treat 0-dwell non-hotel places as hotels", () => {
    expect(isHotelPlace({ category: "viewpoint" })).toBe(false);
    expect(isHotelPlace({ category: "other" })).toBe(false);
  });
});

describe("routeCoordKey (road-geometry cache key)", () => {
  const a: [number, number] = [139.7, 35.6];
  const b: [number, number] = [139.8, 35.7];
  const c: [number, number] = [139.9, 35.8];
  it("differs when a day's stops are reordered", () => {
    expect(routeCoordKey([a, b, c])).not.toBe(routeCoordKey([a, c, b]));
  });
  it("is stable for the same sequence and ignores sub-meter noise", () => {
    expect(routeCoordKey([a, b])).toBe(routeCoordKey([[139.700001, 35.600001], b]));
  });
});

describe("insetFitPadding (phone sheet/panel insets)", () => {
  it("returns null when no inset is set", () => {
    expect(insetFitPadding(null, null)).toBeNull();
  });
  it("pads the bottom by the sheet height", () => {
    expect(insetFitPadding(200, null)).toEqual({ top: 70, bottom: 216, left: 40, right: 40 });
  });
  it("pads the left by the side panel width", () => {
    expect(insetFitPadding(null, 380)).toEqual({ top: 70, bottom: 40, left: 396, right: 40 });
  });
});

function fakeItinerary(days: Array<{ dayId: string; stopIds: string[] }>): Itinerary {
  return {
    days: days.map(({ dayId, stopIds }) => ({
      dayId,
      stops: stopIds.map((placeId) => ({ placeId })),
    })),
  } as unknown as Itinerary;
}

describe("buildPlaceDayMap & resolveFocusedDayId", () => {
  const itin = fakeItinerary([
    { dayId: "d1", stopIds: ["p1", "p2"] },
    { dayId: "d2", stopIds: ["p3"] },
  ]);
  const placeDayMap = buildPlaceDayMap(itin);

  it("maps every scheduled stop to its day and handles null itinerary", () => {
    expect(placeDayMap.get("p1")).toBe("d1");
    expect(placeDayMap.get("p2")).toBe("d1");
    expect(placeDayMap.get("p3")).toBe("d2");
    expect(placeDayMap.get("hotel")).toBeUndefined();
    expect(buildPlaceDayMap(null).size).toBe(0);
  });

  it("prefers hovered stop's day over activeDayId", () => {
    expect(resolveFocusedDayId(placeDayMap, "p3", "d1", itin)).toBe("d2");
  });

  it("keeps the same focusedDayId when hovering sibling stops in the same day", () => {
    expect(resolveFocusedDayId(placeDayMap, "p1", "d2", itin)).toBe("d1");
    expect(resolveFocusedDayId(placeDayMap, "p2", "d2", itin)).toBe("d1");
  });

  it("falls back to activeDayId when hovering an unscheduled/hotel place or nothing", () => {
    expect(resolveFocusedDayId(placeDayMap, "hotel", "d2", itin)).toBe("d2");
    expect(resolveFocusedDayId(placeDayMap, null, "d2", itin)).toBe("d2");
  });

  it("falls back to Day 1 when both hover and activeDayId are null", () => {
    expect(resolveFocusedDayId(placeDayMap, null, null, itin)).toBe("d1");
    expect(resolveFocusedDayId(new Map(), null, null, null)).toBeNull();
  });
});

describe("markerZIndex", () => {
  it("prioritizes active day > inactive day > unscheduled/base and orders by stop number", () => {
    expect(markerZIndex(true, 0, 1)).toBe(510);
    expect(markerZIndex(true, 0, 3)).toBe(530);
    expect(markerZIndex(false, 1, 2)).toBe(120);
    expect(markerZIndex(false, -1, undefined)).toBe(10);
  });
});

describe("mergeRouteGeometries", () => {
  const polyA: [number, number][] = [[139.7, 35.6], [139.8, 35.7]];
  const polyB: [number, number][] = [[139.8, 35.7], [139.9, 35.8]];

  it("returns prev by reference when all entries already match", () => {
    const prev = { a: polyA, b: polyB };
    expect(mergeRouteGeometries(prev, [["a", polyA], ["b", polyB]])).toBe(prev);
  });

  it("batches new entries into a single object while preserving existing keys", () => {
    const prev = { a: polyA };
    const next = mergeRouteGeometries(prev, [["b", polyB]]);
    expect(next).not.toBe(prev);
    expect(next).toEqual({ a: polyA, b: polyB });
  });
});

describe("LruCache", () => {
  it("evicts the least-recently-used entry when capacity is exceeded", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    // Access "a" so "b" becomes LRU
    expect(cache.get("a")).toBe(1);
    cache.set("c", 3);
    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("overwrites existing keys in place without growing size and refreshes recency", () => {
    const cache = new LruCache<string, number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("a", 10);
    cache.set("c", 3);
    expect(cache.size).toBe(2);
    expect(cache.get("a")).toBe(10);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe(3);
  });

  it("caps at 200 entries", () => {
    const cache = new LruCache<string, number>(200);
    for (let i = 0; i < 250; i++) cache.set(`k${i}`, i);
    expect(cache.size).toBe(200);
    expect(cache.get("k0")).toBeUndefined();
    expect(cache.get("k49")).toBeUndefined();
    expect(cache.get("k50")).toBe(50);
    expect(cache.get("k249")).toBe(249);
  });
});
