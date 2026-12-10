import { TripSchema, type Trip } from "@app/domain";

export function isVisited(trip: Trip, placeId: string): boolean {
  return trip.visitedPlaceIds.includes(placeId);
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  const la = a?.length ?? 0;
  if (la !== (b?.length ?? 0)) return false;
  for (let i = 0; i < la; i++) if (a![i] !== b![i]) return false;
  return true;
}

/** Single-pass structural equality treating absent keys and explicit `undefined` alike. */
function deepEqualIgnoringUndefined(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqualIgnoringUndefined(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  let countA = 0;
  for (const k of Object.keys(oa)) {
    if (oa[k] === undefined) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !deepEqualIgnoringUndefined(oa[k], ob[k])) return false;
  }
  let countB = 0;
  for (const k of Object.keys(ob)) if (ob[k] !== undefined) countB++;
  return countA === countB;
}

function restEqual(a: Trip, b: Trip): boolean {
  return (
    a.id === b.id && a.schemaVersion === b.schemaVersion && a.name === b.name &&
    a.timezone === b.timezone && a.createdAt === b.createdAt &&
    deepEqualIgnoringUndefined(a.places, b.places) && deepEqualIgnoringUndefined(a.days, b.days) &&
    deepEqualIgnoringUndefined(a.settings, b.settings) &&
    deepEqualIgnoringUndefined(a.travelOverrides, b.travelOverrides) &&
    deepEqualIgnoringUndefined(a.carRentals, b.carRentals)
  );
}

/** True iff the trips differ and are equal once `visitedPlaceIds` and `updatedAt` are ignored. */
export function onlyVisitedChanged(a: Trip, b: Trip): boolean {
  if (a === b) return false;
  if (a.updatedAt === b.updatedAt && sameStringArray(a.visitedPlaceIds, b.visitedPlaceIds)) return false;
  // O(1) Immer structural-sharing fast path (local undo/redo of toggleVisited).
  if (
    a.places === b.places && a.days === b.days && a.settings === b.settings &&
    a.travelOverrides === b.travelOverrides && a.carRentals === b.carRentals &&
    a.name === b.name && a.timezone === b.timezone && a.createdAt === b.createdAt &&
    a.id === b.id && a.schemaVersion === b.schemaVersion
  ) return true;
  if (restEqual(a, b)) return true;
  // Fallback: normalise through Zod only when raw structural equality fails.
  const pa = TripSchema.safeParse(a);
  const pb = TripSchema.safeParse(b);
  if (!pa.success && !pb.success) return false;
  const ca = pa.success ? pa.data : a;
  const cb = pb.success ? pb.data : b;
  return !(ca.updatedAt === cb.updatedAt && sameStringArray(ca.visitedPlaceIds, cb.visitedPlaceIds)) && restEqual(ca, cb);
}
