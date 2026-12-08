import { TripSchema, type Trip } from "@app/domain";

export function isVisited(trip: Trip, placeId: string): boolean {
  return trip.visitedPlaceIds.includes(placeId);
}

/** JSON with object keys sorted; `undefined` members are dropped as JSON.stringify does. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(v).sort()) sorted[k] = (v as Record<string, unknown>)[k];
    return sorted;
  });
}

/**
 * The trip as it would look after a save/load round trip: zod defaults and
 * normalisations applied (a remote trip always went through `parseTrip`; one
 * edited in this session may not have), keys in a fixed order, absent and
 * `undefined` optional fields alike. A trip the schema rejects (a transient
 * mid-edit state) is compared as-is.
 */
function canonical(trip: Trip): Trip {
  const parsed = TripSchema.safeParse(trip);
  return parsed.success ? parsed.data : trip;
}

/** True iff the trips differ and are equal once `visitedPlaceIds` and `updatedAt` are ignored. */
export function onlyVisitedChanged(a: Trip, b: Trip): boolean {
  const ca = canonical(a);
  const cb = canonical(b);
  if (stableStringify(ca) === stableStringify(cb)) return false;
  const { visitedPlaceIds: _va, updatedAt: _ua, ...restA } = ca;
  const { visitedPlaceIds: _vb, updatedAt: _ub, ...restB } = cb;
  return stableStringify(restA) === stableStringify(restB);
}
