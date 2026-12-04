import { describe, expect, it } from "vitest";
import { isAbortError } from "./SearchBox";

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
