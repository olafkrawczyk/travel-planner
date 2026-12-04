import { describe, expect, it } from "vitest";
import { isHotelPlace, routeCoordKey } from "./mapGeometry";

describe("isHotelPlace", () => {
  it("is true only for category hotel", () => {
    expect(isHotelPlace({ category: "hotel" })).toBe(true);
  });
  it("does not treat 0-dwell non-hotel places as hotels", () => {
    expect(isHotelPlace({ category: "viewpoint" })).toBe(false);
    expect(isHotelPlace({ category: "other" })).toBe(false);
  });
});

describe("routeCoordKey (road-geometry cache key)", () => {
  const a: [number, number] = [139.7, 35.6];
  const b: [number, number] = [139.8, 35.7];
  const c: [number, number] = [139.9, 35.8];
  it("differs when a day's stops are reordered", () => {
    expect(routeCoordKey([a, b, c])).not.toBe(routeCoordKey([a, c, b]));
  });
  it("is stable for the same sequence and ignores sub-meter noise", () => {
    expect(routeCoordKey([a, b])).toBe(routeCoordKey([[139.700001, 35.600001], b]));
  });
});
