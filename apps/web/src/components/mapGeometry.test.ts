import { describe, expect, it } from "vitest";
import { insetFitPadding, isHotelPlace, routeCoordKey } from "./mapGeometry";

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

describe("insetFitPadding (phone sheet/panel insets)", () => {
  it("returns null when no inset is set", () => {
    expect(insetFitPadding(null, null)).toBeNull();
  });
  it("pads the bottom by the sheet height", () => {
    expect(insetFitPadding(200, null)).toEqual({ top: 70, bottom: 216, left: 40, right: 40 });
  });
  it("pads the left by the side panel width", () => {
    expect(insetFitPadding(null, 380)).toEqual({ top: 70, bottom: 40, left: 396, right: 40 });
  });
});
