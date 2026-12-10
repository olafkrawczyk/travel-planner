import { describe, expect, it, vi } from "vitest";
import { produce } from "immer";
import { TripSchema, parseTrip, type Place, type Trip } from "@app/domain";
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

  describe("canonical comparison (parsed remote vs locally edited trip)", () => {
    /** A trip as loaded from storage, then edited in the session the way the store does it. */
    function locallyEdited(): Trip {
      const loaded = parseTrip(JSON.parse(JSON.stringify(tokyoHakoneTrip())));
      return produce(loaded, (d) => {
        d.days[0]!.locked = true;
        // Object literal in a different key order than PlaceSchema, no optional fields.
        const literal = {
          priority: 2,
          dwellMin: 60,
          category: "museum",
          lng: 139.7,
          lat: 35.6,
          name: "Local literal",
          id: "p_literal",
        } satisfies Place;
        d.places.push(literal);
        // A settings object rebuilt with a different key order.
        const { walkSpeedKmh, ...restSettings } = d.settings;
        d.settings = { ...restSettings, walkSpeedKmh } as Trip["settings"];
      });
    }
    /** What a collaborator's push looks like after the sync layer's parseTrip. */
    const remoteOf = (t: Trip, visited: string[], updatedAt = "2030-01-01T00:00:00.000Z"): Trip =>
      parseTrip({ ...JSON.parse(JSON.stringify(t)), visitedPlaceIds: visited, updatedAt });

    it("is true when the only difference beyond key order is a visited id", () => {
      const local = locallyEdited();
      const remote = remoteOf(local, [local.places[0]!.id]);
      expect(JSON.stringify(local)).not.toBe(JSON.stringify({ ...remote, visitedPlaceIds: [], updatedAt: local.updatedAt }));
      expect(onlyVisitedChanged(local, remote)).toBe(true);
      expect(onlyVisitedChanged(remote, local)).toBe(true);
    });

    it("treats an explicit undefined optional field like an absent one", () => {
      const local = produce(locallyEdited(), (d) => {
        d.places[0]!.notes = undefined;
      });
      expect(onlyVisitedChanged(local, remoteOf(local, ["x"]))).toBe(true);
    });

    it("is still false when something else really changed", () => {
      const local = locallyEdited();
      const remote = produce(remoteOf(local, [local.places[0]!.id]), (d) => {
        d.days[0]!.locked = false;
      });
      expect(onlyVisitedChanged(local, remote)).toBe(false);
    });

    it("is false when only key order differs (nothing changed)", () => {
      const local = locallyEdited();
      const remote = remoteOf(local, local.visitedPlaceIds, local.updatedAt);
      expect(JSON.stringify(local)).not.toBe(JSON.stringify(remote));
      expect(onlyVisitedChanged(local, remote)).toBe(false);
    });

    it("skips TripSchema.safeParse on Immer reference fast-path and early-exit paths", () => {
      const a = tokyoHakoneTrip();
      const toggled = produce(a, (d) => {
        d.visitedPlaceIds.push(d.places[0]!.id);
        d.updatedAt = "2030-01-01T00:00:00.000Z";
      });
      const local = locallyEdited();
      const remote = remoteOf(local, [local.places[0]!.id]);
      const spy = vi.spyOn(TripSchema, "safeParse");
      try {
        expect(onlyVisitedChanged(a, a)).toBe(false);
        expect(onlyVisitedChanged(a, { ...a })).toBe(false);
        expect(onlyVisitedChanged(a, toggled)).toBe(true);
        // Raw structural equality between local and parsed remote also skips Zod.
        expect(onlyVisitedChanged(local, remote)).toBe(true);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it("falls back to Zod normalization when raw trips differ only in schema defaults", () => {
      const local = tokyoHakoneTrip();
      const withLegacyEnd = produce(local, (d) => {
        d.days[0]!.end = "24:00";
      });
      const remote = remoteOf(withLegacyEnd, [local.places[0]!.id]);
      expect(remote.days[0]!.end).toBe("23:59");
      expect(onlyVisitedChanged(withLegacyEnd, remote)).toBe(true);
    });
  });
});
