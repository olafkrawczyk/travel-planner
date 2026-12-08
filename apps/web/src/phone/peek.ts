import type { Itinerary, Leg, Mode, Stop, Trip } from "@app/domain";

export function defaultDayIndex(trip: Trip, todayIso: string): number {
  const i = trip.days.findIndex((d) => d.date === todayIso);
  return i >= 0 ? i : 0;
}

export function localTodayIso(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const TRAVEL_MODE: Record<Mode, string> = { walk: "walking", car: "driving", transit: "transit" };

export function navigateUrl(to: { lat: number; lng: number }, mode: Mode): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=${TRAVEL_MODE[mode] ?? "transit"}`;
}

type DayRef = { dayIndex: number; start: string; firstPlaceId: string | null };

export type PeekState =
  | { kind: "needsPlan" }
  | { kind: "next"; stopIndex: number; stop: Stop; legIn: Leg | undefined }
  | ({ kind: "notToday" } & DayRef)
  | { kind: "allDone"; tomorrow: DayRef | null };

export function computePeek(args: {
  trip: Trip;
  itinerary: Itinerary | null;
  dayIndex: number;
  todayIso: string;
  dirty: boolean;
}): PeekState {
  const { trip, itinerary, dayIndex, todayIso, dirty } = args;
  const day = trip.days[dayIndex];
  const plan = day && itinerary?.days.find((d) => d.dayId === day.id);
  if (!itinerary || dirty || !day || !plan) return { kind: "needsPlan" };

  const dayRef = (index: number): DayRef | null => {
    const d = trip.days[index];
    if (!d) return null;
    const p = itinerary.days.find((x) => x.dayId === d.id);
    return { dayIndex: index, start: d.start, firstPlaceId: p?.stops[0]?.placeId ?? null };
  };

  if (day.date !== todayIso) return { kind: "notToday", ...dayRef(dayIndex)! };

  const visited = new Set(trip.visitedPlaceIds);
  const stopIndex = plan.stops.findIndex((s) => !visited.has(s.placeId));
  if (stopIndex >= 0) {
    return { kind: "next", stopIndex, stop: plan.stops[stopIndex]!, legIn: plan.legs[stopIndex] };
  }
  return { kind: "allDone", tomorrow: dayRef(dayIndex + 1) };
}
