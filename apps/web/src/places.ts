import type { Place, Trip } from "@app/domain";

/**
 * Does `placeId` serve as a day's sleep/wake base hotel (`baseStartId` or `baseEndId`)?
 * Checked BEFORE any delete so a base hotel is never removed while a day
 * still points at it (a dangling base makes the solver's travel matrix treat
 * the id as an unknown node — 0-minute "free" travel — and disables the API
 * matrix and stay validation for the whole trip; see PlaceEditor's onDelete).
 * Fixed start/end locations (`startLocation`/`endLocation`) are reset to
 * "base" automatically on deletion, so they do not block place removal.
 * Returns the first affected day (0-based index, plus its id) or null.
 */
export function baseUsage(trip: Trip, placeId: string): { dayIndex: number; dayId: string } | null {
  for (let i = 0; i < trip.days.length; i++) {
    const day = trip.days[i]!;
    if (day.baseStartId === placeId || day.baseEndId === placeId) {
      return { dayIndex: i, dayId: day.id };
    }
  }
  return null;
}

/**
 * Enforce the "a hotel is a sleep base, not a schedulable stop" invariant
 * that `PlaceSchema` itself doesn't encode. The solver excludes
 * `category === "hotel"` from schedulable places entirely, so these fields
 * are silently ignored on a hotel — normalize them away instead of letting
 * the editor persist values that look meaningful but never do anything:
 *
 *  - `dwellMin`: how long to linger at a stop. A hotel is never visited as a
 *    stop, so there is no dwell to time — forced to 0.
 *  - `priority`: ranks candidates competing for schedule time. Hotels never
 *    enter that competition — pinned to 3 (the lowest weight), i.e. inert.
 *  - `appointment`: books a place into a specific day/time slot in the
 *    timeline. A hotel isn't placed in the timeline at all — stripped.
 *  - `openingHours`: gates *visiting* hours for a scheduled stop. A base has
 *    no visiting hours — stripped.
 *  - `openingHoursWeekly`/`openingHoursClosedDates`/`openingHoursAlwaysOpen`:
 *    the weekly-recurring-pattern/exceptions/always-open fields added
 *    alongside `openingHours` (see schema.ts) — same rationale as
 *    `openingHours` above, a hotel has no visiting hours to gate — stripped.
 *  - `forceDayId`: forces an otherwise-unscheduled place into a day. Hotels
 *    are never unscheduled candidates — stripped.
 *
 * Non-hotels pass through unchanged (same object identity when nothing
 * changes, so callers can cheaply tell whether normalization did anything).
 */
export function normalizePlace(place: Place): Place {
  if (place.category !== "hotel") return place;
  const dirty =
    place.dwellMin !== 0 ||
    place.priority !== 3 ||
    place.appointment !== undefined ||
    place.openingHours !== undefined ||
    place.openingHoursWeekly !== undefined ||
    place.openingHoursClosedDates !== undefined ||
    place.openingHoursAlwaysOpen !== undefined ||
    place.forceDayId !== undefined;
  if (!dirty) return place;
  const {
    appointment: _appointment,
    openingHours: _openingHours,
    openingHoursWeekly: _openingHoursWeekly,
    openingHoursClosedDates: _openingHoursClosedDates,
    openingHoursAlwaysOpen: _openingHoursAlwaysOpen,
    forceDayId: _forceDayId,
    ...rest
  } = place;
  return { ...rest, dwellMin: 0, priority: 3 };
}

/**
 * A deleted place must not leave dangling `startLocation`/`endLocation`
 * references — unlike `baseStartId`/`baseEndId` (blocked outright by
 * `baseUsage`), these are per-day overrides of the base and safely fall back
 * to `"base"` when their target disappears (intercity transfer days feature).
 * Mutates `days` in place; returns nothing.
 */
export function clearDanglingDayLocations(days: Trip["days"], deletedPlaceId: string): void {
  for (const day of days) {
    if (day.startLocation === deletedPlaceId) day.startLocation = "base";
    if (day.endLocation === deletedPlaceId) day.endLocation = "base";
  }
}

/** Remove a place and every reference to it (days' pinnedOrder, fixed
 *  start/end locations, travel overrides, visited marks). Callers must check
 *  `baseUsage` first. Mutates the draft. */
export function removePlaceFromTrip(draft: Trip, placeId: string): void {
  draft.places = draft.places.filter((x) => x.id !== placeId);
  // No early return — every day's pinnedOrder must be cleaned up.
  for (const day of draft.days) {
    day.pinnedOrder = day.pinnedOrder?.filter((x) => x !== placeId);
  }
  clearDanglingDayLocations(draft.days, placeId);
  draft.travelOverrides = (draft.travelOverrides || []).filter(
    (o) => o.fromId !== placeId && o.toId !== placeId,
  );
  draft.visitedPlaceIds = draft.visitedPlaceIds.filter((x) => x !== placeId);
  // forceDayId/appointment live on the place itself, so they went with it.
}
