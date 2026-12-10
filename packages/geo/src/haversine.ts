/** Earth radius in kilometres. */
const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;
const HALF_DEG_TO_RAD = Math.PI / 360;
const TWO_R = 2 * EARTH_RADIUS_KM;

/**
 * Great-circle distance between two coordinates in kilometres (haversine).
 */
export function haversineKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  if (lat1 === lat2 && lng1 === lng2) return 0;
  const sinLat = Math.sin((lat2 - lat1) * HALF_DEG_TO_RAD);
  const sinLng = Math.sin((lng2 - lng1) * HALF_DEG_TO_RAD);
  const a =
    sinLat * sinLat +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * sinLng * sinLng;
  return TWO_R * Math.asin(Math.min(1, Math.sqrt(a)));
}
