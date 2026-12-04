import { describe, expect, it } from "vitest";
import { parseFlagNumber } from "./DevPanel";

describe("parseFlagNumber (dev panel numeric flags)", () => {
  it("accepts valid numbers", () => {
    expect(parseFlagNumber("4.5", true)).toBe(4.5);
    expect(parseFlagNumber("0", false)).toBe(0);
  });
  it("ignores empty input instead of writing 0", () => {
    expect(parseFlagNumber("", true)).toBeNull();
    expect(parseFlagNumber("  ", false)).toBeNull();
  });
  it("rejects invalid, negative, and (for positive-only flags) zero", () => {
    expect(parseFlagNumber("abc", false)).toBeNull();
    expect(parseFlagNumber("-1", false)).toBeNull();
    expect(parseFlagNumber("0", true)).toBeNull();
  });
});
