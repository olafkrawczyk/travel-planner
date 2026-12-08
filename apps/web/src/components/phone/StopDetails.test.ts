import { describe, expect, it } from "vitest";
import type { Place } from "@app/domain";
import { hoursSummary } from "./StopDetails";

const base: Place = {
  id: "p1",
  name: "Museum",
  lat: 35,
  lng: 139,
  category: "museum",
  dwellMin: 60,
  priority: 2,
} as Place;

// 2026-12-09 is a Wednesday.
const WED = "2026-12-09";
const open = (start: string, end: string) => ({ start, end });

describe("hoursSummary", () => {
  it("says hours are not set when nothing is on record", () => {
    expect(hoursSummary(base, WED)).toBe("Hours not set");
  });
  it("says open all day when explicitly confirmed", () => {
    expect(hoursSummary({ ...base, openingHoursAlwaysOpen: true }, WED)).toBe("Open all day");
  });
  it("lists the windows for that date from the weekly pattern", () => {
    const closed = { kind: "closed" as const };
    const weekly = {
      mon: closed,
      tue: closed,
      wed: { kind: "open" as const, windows: [open("09:00", "12:00"), open("13:00", "17:30")] },
      thu: closed,
      fri: closed,
      sat: closed,
      sun: closed,
    };
    expect(hoursSummary({ ...base, openingHoursWeekly: weekly }, WED)).toBe("Open 09:00–12:00, 13:00–17:30");
    expect(hoursSummary({ ...base, openingHoursWeekly: weekly }, "2026-12-10")).toBe("Closed that day");
  });
  it("honours explicit closed dates", () => {
    expect(hoursSummary({ ...base, openingHoursClosedDates: [WED] }, WED)).toBe("Closed that day");
  });
  it("falls back to the on-record state when there is no date", () => {
    expect(hoursSummary({ ...base, openingHoursClosedDates: [WED] }, undefined)).toBe("Hours vary by day");
    expect(hoursSummary(base, undefined)).toBe("Hours not set");
  });
});
