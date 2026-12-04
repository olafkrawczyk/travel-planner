import { describe, expect, it } from "vitest";
import { nextDayTime, parseLegMinutes } from "./Timeline";

describe("nextDayTime (day start/end commit guard)", () => {
  it("returns the new time when changed", () => {
    expect(nextDayTime("08:30", "09:00")).toBe("08:30");
  });
  it("returns null when unchanged (no undo entry / re-solve)", () => {
    expect(nextDayTime("09:00", "09:00")).toBeNull();
  });
  it("returns null for cleared/malformed input", () => {
    expect(nextDayTime("", "09:00")).toBeNull();
    expect(nextDayTime("9", "09:00")).toBeNull();
  });
});

describe("parseLegMinutes", () => {
  it("rounds valid minutes", () => {
    expect(parseLegMinutes("12")).toBe(12);
    expect(parseLegMinutes("12.6")).toBe(13);
    expect(parseLegMinutes("0")).toBe(0);
  });
  it("rejects empty/invalid/negative input rather than submitting 0", () => {
    expect(parseLegMinutes("")).toBeNull();
    expect(parseLegMinutes("abc")).toBeNull();
    expect(parseLegMinutes("-3")).toBeNull();
  });
});
