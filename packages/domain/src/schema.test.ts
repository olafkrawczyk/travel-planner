import { describe, expect, it } from "vitest";
import {
  DaySchema,
  DEFAULT_TRIP_SETTINGS,
  TimeStringSchema,
  TimeWindowSchema,
  TripSchema,
  TripSettingsSchema,
  parseTrip,
  schemaVersion,
  windowsForDate,
  type Place,
} from "./schema";
import { parseHHMM } from "./time";

function baseTrip(): Record<string, unknown> {
  return {
    id: "t1",
    schemaVersion,
    name: "Trip",
    timezone: "UTC",
    days: [
      {
        id: "d1",
        date: "2026-04-01",
        start: "09:00",
        end: "21:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "hotel",
        baseEndId: "hotel",
      },
    ],
    places: [
      { id: "hotel", name: "Hotel", lat: 0, lng: 0, category: "hotel", dwellMin: 0, priority: 3 },
      { id: "p1", name: "P1", lat: 0, lng: 0, category: "museum", dwellMin: 60, priority: 2 },
    ],
    travelOverrides: [],
    settings: {},
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("DEFAULT_TRIP_SETTINGS", () => {
  it("equals the zod defaults of TripSettingsSchema", () => {
    expect(DEFAULT_TRIP_SETTINGS).toEqual(TripSettingsSchema.parse({}));
    expect(DEFAULT_TRIP_SETTINGS.solverStrategy).toBe("routeFirst");
  });
});

describe("TimeStringSchema (strict HH:mm)", () => {
  it.each(["00:00", "9:05", "09:30", "23:59"])("accepts %s", (s) => {
    expect(TimeStringSchema.parse(s)).toBe(s);
    expect(() => parseHHMM(TimeStringSchema.parse(s))).not.toThrow();
  });

  it.each(["24:01", "25:00", "99:99", "12:60", "1:5", "12:5"])("rejects %s", (s) => {
    expect(TimeStringSchema.safeParse(s).success).toBe(false);
  });

  it('normalizes legacy "24:00" (end-of-day midnight) to "23:59" so old trips still load', () => {
    expect(TimeStringSchema.parse("24:00")).toBe("23:59");
    const t = baseTrip();
    (t.days as Record<string, unknown>[])[0]!.end = "24:00";
    expect(parseTrip(t).days[0]!.end).toBe("23:59");
  });
});

describe("DaySchema date", () => {
  const day = {
    id: "d1",
    start: "09:00",
    end: "21:00",
    startLocation: "base",
    endLocation: "base",
    baseStartId: "h",
    baseEndId: "h",
  };
  it.each(["2026-13-45", "2026-02-30", "2025-02-29", "2026-00-10", "2026-04-31"])("rejects %s", (date) => {
    expect(DaySchema.safeParse({ ...day, date }).success).toBe(false);
  });
  it.each(["2026-04-01", "2024-02-29", "2026-12-31"])("accepts %s", (date) => {
    expect(DaySchema.safeParse({ ...day, date }).success).toBe(true);
  });
});

describe("TimeWindowSchema overnight windows", () => {
  it("clamps an overnight window's end to 23:59 instead of rejecting it", () => {
    expect(TimeWindowSchema.parse({ start: "18:00", end: "02:00" })).toEqual({ start: "18:00", end: "23:59" });
  });
  it("compares numerically, not lexically", () => {
    expect(TimeWindowSchema.parse({ start: "9:00", end: "17:00" })).toEqual({ start: "9:00", end: "17:00" });
  });
  it("loads a stored trip whose weekly pattern has an overnight window", () => {
    const t = baseTrip();
    const open = { kind: "open", windows: [{ start: "18:00", end: "02:00" }] };
    (t.places as Record<string, unknown>[])[1]!.openingHoursWeekly = {
      mon: open,
      tue: open,
      wed: open,
      thu: open,
      fri: open,
      sat: open,
      sun: open,
    };
    const trip = parseTrip(t);
    expect(trip.places[1]!.openingHoursWeekly!.mon).toEqual({
      kind: "open",
      windows: [{ start: "18:00", end: "23:59" }],
    });
  });
  it("keeps the synthetic CLOSED_ALL_DAY window intact", () => {
    const place: Place = {
      id: "p",
      name: "p",
      lat: 0,
      lng: 0,
      category: "museum",
      dwellMin: 0,
      priority: 2,
      openingHoursClosedDates: ["2026-04-01"],
    };
    expect(windowsForDate(place, "2026-04-01")).toEqual([{ start: "23:59", end: "00:00" }]);
  });
});

describe("parseTrip schemaVersion", () => {
  it("throws on a schemaVersion newer than this build supports (no silent field stripping)", () => {
    const t = { ...baseTrip(), schemaVersion: schemaVersion + 1, futureField: 1 };
    expect(() => parseTrip(t)).toThrow(/newer/);
  });
});

describe("TripSchema integrity", () => {
  it("rejects duplicate place ids", () => {
    const t = baseTrip();
    const places = t.places as Record<string, unknown>[];
    places.push({ ...places[1]! });
    expect(TripSchema.safeParse(t).success).toBe(false);
  });
  it("rejects duplicate day ids", () => {
    const t = baseTrip();
    const days = t.days as Record<string, unknown>[];
    days.push({ ...days[0]!, date: "2026-04-02" });
    expect(TripSchema.safeParse(t).success).toBe(false);
  });
  it("rejects negative weights", () => {
    const t = { ...baseTrip(), settings: { weights: { travel: -1 } } };
    expect(TripSchema.safeParse(t).success).toBe(false);
  });
  it("accepts the base fixture", () => {
    expect(TripSchema.safeParse(baseTrip()).success).toBe(true);
  });
});

describe("visitedPlaceIds (v5)", () => {
  it("migrates a v4 trip to v5 with an empty visited list", () => {
    const t = parseTrip({ ...baseTrip(), schemaVersion: 4 });
    expect(t.schemaVersion).toBe(5);
    expect(t.visitedPlaceIds).toEqual([]);
  });
  it("round-trips visited ids", () => {
    const base = baseTrip();
    const id = (base.places as { id: string }[])[0]!.id;
    expect(parseTrip({ ...base, visitedPlaceIds: [id] }).visitedPlaceIds).toEqual([id]);
  });
});
