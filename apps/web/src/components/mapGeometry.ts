import type { Place } from "@app/domain";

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
