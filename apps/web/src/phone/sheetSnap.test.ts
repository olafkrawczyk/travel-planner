import { describe, expect, it } from "vitest";
import { releaseSnap, snapHeightPx, tapSnap, type Snap } from "./sheetSnap";

describe("snapHeightPx", () => {
  it("portrait 390x844", () => {
    expect(snapHeightPx("peek", 844, 52, 200)).toBe(200);
    expect(snapHeightPx("half", 844, 52, 200)).toBe(422);
    expect(snapHeightPx("full", 844, 52, 200)).toBe(792);
  });
  it("landscape 844x390 clamps to [peek, viewport - topBar]", () => {
    expect(snapHeightPx("peek", 390, 52, 200)).toBe(200);
    expect(snapHeightPx("half", 390, 52, 200)).toBe(200);
    expect(snapHeightPx("full", 390, 52, 200)).toBe(338);
  });
});

describe("releaseSnap", () => {
  const heights: Record<Snap, number> = { peek: 200, half: 422, full: 792 };
  it("picks nearest without velocity", () => {
    expect(releaseSnap(210, 0, heights)).toBe("peek");
    expect(releaseSnap(400, 0.1, heights)).toBe("half");
    expect(releaseSnap(700, -0.2, heights)).toBe("full");
  });
  it("fast upward flick moves one snap up", () => {
    expect(releaseSnap(220, 0.8, heights)).toBe("half");
    expect(releaseSnap(420, 0.8, heights)).toBe("full");
  });
  it("fast downward flick moves one snap down", () => {
    expect(releaseSnap(780, -0.8, heights)).toBe("half");
    expect(releaseSnap(420, -0.8, heights)).toBe("peek");
  });
  it("does not go past the ends", () => {
    expect(releaseSnap(790, 0.8, heights)).toBe("full");
    expect(releaseSnap(200, -0.8, heights)).toBe("peek");
  });
});

describe("tapSnap", () => {
  it("cycles peek -> half -> full -> peek", () => {
    expect(tapSnap("peek")).toBe("half");
    expect(tapSnap("half")).toBe("full");
    expect(tapSnap("full")).toBe("peek");
  });
});
