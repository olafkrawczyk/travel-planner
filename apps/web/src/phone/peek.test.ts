import type { Itinerary, Leg, Trip } from "@app/domain";
import { describe, expect, it } from "vitest";
import { computePeek, defaultDayIndex, localTodayIso, navigateUrl } from "./peek";

const stop = (placeId: string) => ({ placeId, arrive: "09:00", depart: "10:00", waitMin: 0 });
const leg = (mode: Leg["mode"], minutes: number) => ({ mode, minutes }) as unknown as Leg;

function mk(visited: string[] = []) {
  const trip = {
    days: [
      { id: "d1", date: "2026-05-01", start: "09:00" },
      { id: "d2", date: "2026-05-02", start: "08:30" },
      { id: "d3", date: "2026-05-03", start: "10:00" },
    ],
    visitedPlaceIds: visited,
  } as unknown as Trip;
  const legs = [leg("walk", 5), leg("car", 10), leg("transit", 15), leg("walk", 20)];
  const itinerary = {
    days: [
      { dayId: "d1", stops: [stop("a"), stop("b"), stop("c")], legs, slackMin: 0 },
      { dayId: "d2", stops: [stop("x"), stop("y")], legs: [], slackMin: 0 },
      { dayId: "d3", stops: [], legs: [], slackMin: 0 },
    ],
    unscheduled: [],
  } as unknown as Itinerary;
  return { trip, itinerary };
}

describe("defaultDayIndex", () => {
  it("matches today", () => {
    expect(defaultDayIndex(mk().trip, "2026-05-02")).toBe(1);
  });
  it("falls back to 0", () => {
    expect(defaultDayIndex(mk().trip, "2030-01-01")).toBe(0);
  });
});

describe("localTodayIso", () => {
  it("formats local date", () => {
    expect(localTodayIso(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
  });
});

describe("navigateUrl", () => {
  it("maps modes and omits origin", () => {
    const to = { lat: 35.1, lng: 139.2 };
    const w = navigateUrl(to, "walk");
    expect(w).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=35.1,139.2&travelmode=walking",
    );
    expect(w).not.toContain("origin");
    expect(navigateUrl(to, "car")).toContain("travelmode=driving");
    expect(navigateUrl(to, "transit")).toContain("travelmode=transit");
  });
});

describe("computePeek", () => {
  const today = "2026-05-01";
  it("needsPlan without itinerary, when dirty, or missing day plan", () => {
    const { trip, itinerary } = mk();
    expect(computePeek({ trip, itinerary: null, dayIndex: 0, todayIso: today, dirty: false })).toEqual({ kind: "needsPlan" });
    expect(computePeek({ trip, itinerary, dayIndex: 0, todayIso: today, dirty: true })).toEqual({ kind: "needsPlan" });
    const partial = { ...itinerary, days: [] } as Itinerary;
    expect(computePeek({ trip, itinerary: partial, dayIndex: 0, todayIso: today, dirty: false })).toEqual({ kind: "needsPlan" });
  });
  it("notToday when the day is not today", () => {
    const { trip, itinerary } = mk();
    expect(computePeek({ trip, itinerary, dayIndex: 1, todayIso: today, dirty: false })).toEqual({
      kind: "notToday",
      dayIndex: 1,
      start: "08:30",
      firstPlaceId: "x",
    });
    expect(computePeek({ trip, itinerary, dayIndex: 2, todayIso: today, dirty: false })).toEqual({
      kind: "notToday",
      dayIndex: 2,
      start: "10:00",
      firstPlaceId: null,
    });
  });
  it("next returns first unvisited stop with legIn", () => {
    const { trip, itinerary } = mk();
    const p = computePeek({ trip, itinerary, dayIndex: 0, todayIso: today, dirty: false });
    expect(p).toMatchObject({ kind: "next", stopIndex: 0 });
    expect(p.kind === "next" && p.legIn).toBe(itinerary.days[0]!.legs[0]);
  });
  it("next skips visited stops and ignores stale ids", () => {
    const { trip, itinerary } = mk(["a", "b", "zzz"]);
    const p = computePeek({ trip, itinerary, dayIndex: 0, todayIso: today, dirty: false });
    expect(p).toMatchObject({ kind: "next", stopIndex: 2 });
    expect(p.kind === "next" && p.stop.placeId).toBe("c");
    expect(p.kind === "next" && p.legIn).toBe(itinerary.days[0]!.legs[2]);
  });
  it("allDone points to tomorrow's first stop", () => {
    const { trip, itinerary } = mk(["a", "b", "c"]);
    expect(computePeek({ trip, itinerary, dayIndex: 0, todayIso: today, dirty: false })).toEqual({
      kind: "allDone",
      tomorrow: { dayIndex: 1, start: "08:30", firstPlaceId: "x" },
    });
  });
  it("allDone on empty day today; null tomorrow on last day", () => {
    const { trip, itinerary } = mk();
    expect(computePeek({ trip, itinerary, dayIndex: 2, todayIso: "2026-05-03", dirty: false })).toEqual({
      kind: "allDone",
      tomorrow: null,
    });
    expect(computePeek({ trip, itinerary, dayIndex: 1, todayIso: "2026-05-02", dirty: false }).kind).toBe("next");
  });
  it("tomorrow with an empty plan has null firstPlaceId", () => {
    const { trip, itinerary } = mk(["x", "y"]);
    expect(computePeek({ trip, itinerary, dayIndex: 1, todayIso: "2026-05-02", dirty: false })).toEqual({
      kind: "allDone",
      tomorrow: { dayIndex: 2, start: "10:00", firstPlaceId: null },
    });
  });
});
