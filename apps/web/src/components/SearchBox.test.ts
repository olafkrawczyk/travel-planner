import { describe, expect, it } from "vitest";
import { parseTrip, type Place, type Trip } from "@app/domain";
import { isAbortError, resolveSearchBias, searchBiasKey } from "./SearchBox";

function makeTrip(places: Place[], days: Trip["days"]): Trip {
  return parseTrip({
    id: "t1",
    name: "Test Trip",
    schemaVersion: 2,
    timezone: "Europe/London",
    days,
    places,
    travelOverrides: [],
    visitedPlaceIds: [],
    settings: {},
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  });
}

describe("isAbortError", () => {
  it("recognizes AbortError by name (DOMException or plain Error)", () => {
    const e = new Error("aborted");
    e.name = "AbortError";
    expect(isAbortError(e)).toBe(true);
    expect(isAbortError({ name: "AbortError" })).toBe(true);
  });
  it("does not swallow real failures", () => {
    expect(isAbortError(new Error("network"))).toBe(false);
    expect(isAbortError(new TypeError("Failed to fetch"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError("AbortError")).toBe(false);
  });
});

describe("resolveSearchBias", () => {
  const hotelLondon: Place = {
    id: "h1",
    name: "London Hotel",
    lat: 51.5074,
    lng: -0.1278,
    category: "hotel",
    dwellMin: 0,
    priority: 3,
  };
  const hotelOxford: Place = {
    id: "h2",
    name: "Oxford Hotel",
    lat: 51.752,
    lng: -1.2577,
    category: "hotel",
    dwellMin: 0,
    priority: 3,
  };
  const museum: Place = {
    id: "p1",
    name: "British Museum",
    lat: 51.5194,
    lng: -0.127,
    category: "museum",
    dwellMin: 90,
    priority: 1,
  };
  const park: Place = {
    id: "p2",
    name: "Hyde Park",
    lat: 51.5073,
    lng: -0.1657,
    category: "park",
    dwellMin: 60,
    priority: 2,
  };

  const trip = makeTrip(
    [hotelLondon, hotelOxford, museum, park],
    [
      {
        id: "d1",
        date: "2026-05-01",
        start: "09:00",
        end: "18:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "h1",
        baseEndId: "h1",
      },
      {
        id: "d2",
        date: "2026-05-02",
        start: "09:00",
        end: "18:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "h2",
        baseEndId: "h2",
      },
    ],
  );

  it("prefers live mapViewport over trip bases and places", () => {
    expect(resolveSearchBias({ lat: 48.8566, lng: 2.3522, zoom: 13.5 }, trip, "d2")).toEqual({
      lat: 48.8566,
      lng: 2.3522,
      zoom: 13.5,
    });
  });

  it("falls back to active day base hotel when mapViewport is null", () => {
    expect(resolveSearchBias(null, trip, "d2")).toEqual({
      lat: hotelOxford.lat,
      lng: hotelOxford.lng,
      zoom: 12,
    });
  });

  it("uses active day baseEndId when baseStartId is missing", () => {
    const tripWithMissingStart = makeTrip(
      [hotelLondon, hotelOxford],
      [
        {
          id: "d1",
          date: "2026-05-01",
          start: "09:00",
          end: "18:00",
          startLocation: "base",
          endLocation: "base",
          baseStartId: "h1",
          baseEndId: "h1",
        },
        {
          id: "d2",
          date: "2026-05-02",
          start: "09:00",
          end: "18:00",
          startLocation: "base",
          endLocation: "base",
          baseStartId: "missing",
          baseEndId: "h2",
        },
      ],
    );
    expect(resolveSearchBias(null, tripWithMissingStart, "d2")).toEqual({
      lat: hotelOxford.lat,
      lng: hotelOxford.lng,
      zoom: 12,
    });
  });

  it("falls back to first day base hotel when activeDayId is null or unknown", () => {
    expect(resolveSearchBias(null, trip, null)).toEqual({
      lat: hotelLondon.lat,
      lng: hotelLondon.lng,
      zoom: 12,
    });
    expect(resolveSearchBias(null, trip, "nonexistent")).toEqual({
      lat: hotelLondon.lat,
      lng: hotelLondon.lng,
      zoom: 12,
    });
  });

  it("falls back to mean of trip.places when day base hotels cannot be resolved", () => {
    const noBaseTrip = makeTrip(
      [museum, park],
      [
        {
          id: "d1",
          date: "2026-05-01",
          start: "09:00",
          end: "18:00",
          startLocation: "base",
          endLocation: "base",
          baseStartId: "missing",
          baseEndId: "missing",
        },
      ],
    );
    const bias = resolveSearchBias(null, noBaseTrip, "d1");
    expect(bias?.zoom).toBe(12);
    expect(bias?.lat).toBeCloseTo((museum.lat + park.lat) / 2, 6);
    expect(bias?.lng).toBeCloseTo((museum.lng + park.lng) / 2, 6);
  });

  it("returns undefined for null trip or empty trip with no places", () => {
    expect(resolveSearchBias(null, null, null)).toBeUndefined();
    const emptyPlacesTrip = makeTrip([], []);
    expect(resolveSearchBias(null, emptyPlacesTrip, null)).toBeUndefined();
  });

  it("ignores non-finite mapViewport and falls back to trip", () => {
    expect(resolveSearchBias({ lat: Number.NaN, lng: 0, zoom: 12 }, trip, "d1")).toEqual({
      lat: hotelLondon.lat,
      lng: hotelLondon.lng,
      zoom: 12,
    });
  });
});

describe("searchBiasKey", () => {
  it("returns empty string for undefined or invalid bias", () => {
    expect(searchBiasKey(undefined)).toBe("");
    expect(searchBiasKey({ lat: Number.NaN, lng: 0 })).toBe("");
  });

  it("remains stable across tiny pans within the same quantized cell", () => {
    const k1 = searchBiasKey({ lat: 51.501, lng: -0.121, zoom: 12.1 });
    const k2 = searchBiasKey({ lat: 51.504, lng: -0.124, zoom: 12.4 });
    expect(k1).toBe("51.50,-0.12,z12");
    expect(k2).toBe(k1);
  });

  it("changes when panning to another quantized cell or zoom bucket", () => {
    const london = searchBiasKey({ lat: 51.501, lng: -0.121, zoom: 12 });
    const nearby = searchBiasKey({ lat: 51.52, lng: -0.121, zoom: 12 });
    const zoomed = searchBiasKey({ lat: 51.501, lng: -0.121, zoom: 14 });
    expect(nearby).not.toBe(london);
    expect(zoomed).not.toBe(london);
  });

  it("clamps zoom to [6, 15]", () => {
    expect(searchBiasKey({ lat: 51.5, lng: -0.12, zoom: 2 })).toBe(
      searchBiasKey({ lat: 51.5, lng: -0.12, zoom: 6 }),
    );
    expect(searchBiasKey({ lat: 51.5, lng: -0.12, zoom: 19 })).toBe(
      searchBiasKey({ lat: 51.5, lng: -0.12, zoom: 15 }),
    );
  });
});
