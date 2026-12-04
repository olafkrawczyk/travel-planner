/**
 * Antimeridian-safe longitude helpers. Averaging raw longitudes breaks for
 * points straddling lng ±180 (179.9 and -179.9 average to 0, the far side of
 * the planet). Callers instead unwrap every longitude relative to a
 * reference point, average in that continuous space, and wrap the result
 * back into [-180, 180).
 */

/** `lng` shifted by a multiple of 360 into `[ref - 180, ref + 180)`.
 *  Returned exactly unchanged when it is already in that range. */
export function unwrapLng(lng: number, ref: number): number {
  const k = Math.floor((lng - ref + 180) / 360);
  return k === 0 ? lng : lng - 360 * k;
}

/** `lng` wrapped into `[-180, 180)`. Returned exactly unchanged when it is
 *  already in that range. */
export function wrapLng(lng: number): number {
  const k = Math.floor((lng + 180) / 360);
  return k === 0 ? lng : lng - 360 * k;
}

/**
 * (Optionally weighted) mean of `points`, with longitudes unwrapped relative
 * to the first point before averaging. Returns null for an empty input or a
 * non-positive total weight. Callers are responsible for filtering out
 * non-finite coordinates first.
 */
export function meanLatLng(
  points: readonly { lat: number; lng: number; weight?: number }[],
): { lat: number; lng: number } | null {
  if (points.length === 0) return null;
  const ref = points[0]!.lng;
  let w = 0;
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    const pw = p.weight ?? 1;
    w += pw;
    lat += p.lat * pw;
    lng += unwrapLng(p.lng, ref) * pw;
  }
  if (!(w > 0)) return null;
  return { lat: lat / w, lng: wrapLng(lng / w) };
}
