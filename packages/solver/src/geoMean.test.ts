import { describe, expect, it } from "vitest";
import { meanLatLng, unwrapLng, wrapLng } from "./geoMean";

describe("geoMean helpers (antimeridian-safe longitude averaging)", () => {
  it("wrapLng maps any longitude into [-180, 180)", () => {
    expect(wrapLng(0)).toBe(0);
    expect(wrapLng(179.5)).toBe(179.5);
    expect(wrapLng(180)).toBe(-180);
    expect(wrapLng(180.1)).toBeCloseTo(-179.9, 9);
    expect(wrapLng(-180.1)).toBeCloseTo(179.9, 9);
    expect(wrapLng(540)).toBe(-180);
  });

  it("unwrapLng moves a longitude into [ref-180, ref+180)", () => {
    expect(unwrapLng(-179.9, 179.9)).toBeCloseTo(180.1, 9);
    expect(unwrapLng(179.9, -179.9)).toBeCloseTo(-180.1, 9);
    // Already within range: returned exactly unchanged.
    expect(unwrapLng(139.7, 135.5)).toBe(139.7);
  });

  it("meanLatLng averages across the antimeridian instead of through lng 0", () => {
    const m = meanLatLng([
      { lat: -17, lng: 179.9 },
      { lat: -17, lng: -179.9 },
      { lat: -17, lng: 179.95 },
    ])!;
    expect(m.lat).toBeCloseTo(-17, 9);
    expect(m.lng).toBeCloseTo(179.983333, 5);
  });

  it("meanLatLng supports weights and returns null for no usable points", () => {
    expect(meanLatLng([])).toBeNull();
    const m = meanLatLng([
      { lat: 0, lng: 0, weight: 3 },
      { lat: 4, lng: 4, weight: 1 },
    ])!;
    expect(m.lat).toBeCloseTo(1, 9);
    expect(m.lng).toBeCloseTo(1, 9);
  });
});
