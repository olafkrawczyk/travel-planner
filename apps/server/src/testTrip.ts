import { parseTrip, schemaVersion, type Trip } from "@app/domain";

/** Minimal valid trip for server tests (test-only helper). */
export function testTrip(name = "Test trip"): Trip {
  const now = "2026-05-01T00:00:00.000Z";
  return parseTrip({
    id: "trip_test",
    schemaVersion,
    name,
    timezone: "UTC",
    days: [
      {
        id: "day_1",
        date: "2026-05-01",
        start: "09:00",
        end: "18:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "place_hotel",
        baseEndId: "place_hotel",
      },
    ],
    places: [
      { id: "place_hotel", name: "Hotel", lat: 35.68, lng: 139.76, category: "hotel", dwellMin: 0, priority: 3 },
    ],
    travelOverrides: [],
    carRentals: [],
    settings: {},
    createdAt: now,
    updatedAt: now,
  });
}
