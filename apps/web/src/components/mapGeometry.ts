import type { Itinerary, Place } from "@app/domain";

/** Hotels are the lodging/base markers — by category only. `normalizePlace`
 *  forces every hotel's `dwellMin` to 0, but a 0-dwell non-hotel (a quick
 *  photo stop, a pass-through) is an ordinary place and must not be styled
 *  or hidden as a hotel. */
export function isHotelPlace(place: Pick<Place, "category">): boolean {
  return place.category === "hotel";
}

/** Stable key for a day route's coordinate sequence ([lng, lat] pairs,
 *  rounded to ~1 m). Road geometry is cached and looked up by this key —
 *  not by day id — so a reordered/edited day never shows the previous
 *  order's road shape; it falls back to straight lines until a fetch for
 *  the new sequence succeeds. */
export function routeCoordKey(coords: readonly (readonly [number, number])[]): string {
  return coords.map(([lng, lat]) => `${lng.toFixed(5)},${lat.toFixed(5)}`).join(";");
}

/** `fitBounds` padding on phones, where the trip sheet (portrait: bottom
 *  inset) or side panel (landscape: left inset) covers part of the map.
 *  Null when neither inset is set — MapView keeps its own padding then. */
export function insetFitPadding(
  bottomInsetPx: number | null,
  leftInsetPx: number | null,
): { top: number; bottom: number; left: number; right: number } | null {
  if (bottomInsetPx !== null) return { top: 70, bottom: bottomInsetPx + 16, left: 40, right: 40 };
  if (leftInsetPx !== null) return { top: 70, bottom: 40, left: leftInsetPx + 16, right: 40 };
  return null;
}

/** `placeId → dayId` lookup for every scheduled stop in an itinerary. */
export function buildPlaceDayMap(itinerary: Itinerary | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!itinerary) return map;
  for (const plan of itinerary.days) {
    for (const stop of plan.stops) map.set(stop.placeId, plan.dayId);
  }
  return map;
}

/** Focused day for sibling route layers: hovered stop's day → active day → Day 1. */
export function resolveFocusedDayId(
  placeDayMap: ReadonlyMap<string, string>,
  hoveredPlaceId: string | null,
  activeDayId: string | null,
  itinerary: Itinerary | null,
): string | null {
  const hoveredDayId = hoveredPlaceId ? (placeDayMap.get(hoveredPlaceId) ?? null) : null;
  return hoveredDayId ?? activeDayId ?? itinerary?.days[0]?.dayId ?? null;
}

/** Stacking z-index for a marker wrap: active day > inactive day > unscheduled/base. */
export function markerZIndex(isActiveDay: boolean, dayIndex: number, stopNumber: number | undefined): number {
  return (isActiveDay ? 500 : dayIndex >= 0 ? 100 : 10) + (stopNumber ?? 0) * 10;
}

/** Batch-merge route geometries, returning `prev` unchanged when every entry already matches. */
export function mergeRouteGeometries<T>(
  prev: Record<string, T>,
  entries: ReadonlyArray<readonly [string, T]>,
): Record<string, T> {
  if (!entries.some(([key, value]) => prev[key] !== value)) return prev;
  const next = { ...prev };
  for (const [key, value] of entries) next[key] = value;
  return next;
}

/** Fixed-capacity LRU cache backed by Map insertion order. */
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly maxEntries: number) {}
  get size(): number { return this.map.size; }
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key: K, value: V): void {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }
}
