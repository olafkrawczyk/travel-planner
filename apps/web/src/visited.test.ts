import { describe, expect, it } from "vitest";
import { multiHotelSampleTrip } from "./tripFactory";
import { tokyoHakoneSample } from "./samples/tokyo-hakone";
import { isVisited, onlyVisitedChanged } from "./visited";

const tokyoHakoneTrip = () => multiHotelSampleTrip(tokyoHakoneSample, "2026-04-01");

describe("visited", () => {
  it("isVisited reflects visitedPlaceIds", () => {
    const t = tokyoHakoneTrip();
    expect(isVisited(t, "x")).toBe(false);
    expect(isVisited({ ...t, visitedPlaceIds: ["x"] }, "x")).toBe(true);
  });

  it("onlyVisitedChanged is true when only visitedPlaceIds/updatedAt differ", () => {
    const a = tokyoHakoneTrip();
    const b = { ...a, visitedPlaceIds: ["p"], updatedAt: "2030-01-01T00:00:00.000Z" };
    expect(onlyVisitedChanged(a, b)).toBe(true);
  });

  it("onlyVisitedChanged is false for identical trips", () => {
    const a = tokyoHakoneTrip();
    expect(onlyVisitedChanged(a, { ...a })).toBe(false);
  });

  it("onlyVisitedChanged is false when a place name also changed", () => {
    const a = tokyoHakoneTrip();
    const b = {
      ...a,
      visitedPlaceIds: ["p"],
      places: a.places.map((p, i) => (i === 0 ? { ...p, name: "Renamed" } : p)),
    };
    expect(onlyVisitedChanged(a, b)).toBe(false);
  });
});
