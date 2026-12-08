import { describe, expect, it } from "vitest";
import { maxSheetVh } from "./sheetClamp";

describe("maxSheetVh", () => {
  it("keeps the sheet top at or below the limit, rounded down", () => {
    expect(maxSheetVh(844, 200)).toBe(76);
  });
  it("caps at 85", () => {
    expect(maxSheetVh(1194, 120)).toBe(85);
  });
  it("never goes below the sheet minimum", () => {
    expect(maxSheetVh(400, 380)).toBe(20);
  });
});
