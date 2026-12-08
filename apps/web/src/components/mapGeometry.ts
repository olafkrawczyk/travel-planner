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
