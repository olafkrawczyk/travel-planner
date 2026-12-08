import type { Trip } from "@app/domain";

export function isVisited(trip: Trip, placeId: string): boolean {
  return trip.visitedPlaceIds.includes(placeId);
}

function withoutVisited(trip: Trip): string {
  const { visitedPlaceIds: _v, updatedAt: _u, ...rest } = trip;
  return JSON.stringify(rest);
}

/** True iff the trips differ and are equal once `visitedPlaceIds` and `updatedAt` are ignored. */
export function onlyVisitedChanged(a: Trip, b: Trip): boolean {
  if (JSON.stringify(a) === JSON.stringify(b)) return false;
  return withoutVisited(a) === withoutVisited(b);
}
