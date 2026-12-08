import { describe, expect, it } from "vitest";
import { LANDSCAPE_PHONE_QUERY, PHONE_QUERY } from "./layout";

describe("LANDSCAPE_PHONE_QUERY", () => {
  it("adds orientation to every branch and never parenthesizes the list", () => {
    const branches = LANDSCAPE_PHONE_QUERY.split(", ");
    expect(branches).toHaveLength(PHONE_QUERY.split(", ").length);
    for (const b of branches) expect(b).toContain("(orientation: landscape)");
    expect(LANDSCAPE_PHONE_QUERY).not.toContain("((");
  });
});
