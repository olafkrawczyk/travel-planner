import { describe, expect, it } from "vitest";
import { describeShareOpenError, isEditableTarget } from "./App";
import { ShareError } from "./share";

// Pure-logic coverage for the shared-trip-open error copy (P2 #6) — no
// component-render harness in this repo, see PlaceEditor.test.ts.

describe("describeShareOpenError", () => {
  it("maps each typed ShareError code to a plain-language, non-technical cause", () => {
    expect(describeShareOpenError(new ShareError("unsupported", "x"))).toBe(
      "Could not open shared trip: This browser can't open shared trip links.",
    );
    expect(describeShareOpenError(new ShareError("malformed", "x"))).toBe(
      "Could not open shared trip: This share link is incomplete or corrupted.",
    );
    expect(describeShareOpenError(new ShareError("inflate", "x"))).toBe(
      "Could not open shared trip: This share link's data is corrupted.",
    );
    expect(describeShareOpenError(new ShareError("not-json", "x"))).toBe(
      "Could not open shared trip: This share link doesn't contain valid trip data.",
    );
    expect(describeShareOpenError(new ShareError("oversize", "x"))).toBe(
      "Could not open shared trip: This share link looks corrupted (unexpectedly large).",
    );
    expect(describeShareOpenError(new ShareError("encode", "x"))).toBe(
      "Could not open shared trip: Something went wrong while opening this link.",
    );
  });

  it("never leaks a raw exception message for a typed ShareError", () => {
    const raw = "some internal stack trace detail";
    const msg = describeShareOpenError(new ShareError("malformed", raw));
    expect(msg).not.toContain(raw);
  });

  it("falls back to an honest generic message for an untyped error (e.g. schema validation downstream of decode)", () => {
    expect(describeShareOpenError(new Error("Zod validation failed: place[3].lat"))).toBe(
      "Could not open shared trip — the link may be corrupted or out of date.",
    );
  });

  it("handles a non-Error throw without crashing", () => {
    expect(describeShareOpenError("plain string throw")).toBe(
      "Could not open shared trip — the link may be corrupted or out of date.",
    );
  });
});

describe("isEditableTarget (global shortcuts skip text editing)", () => {
  it("treats text inputs, textarea, select and contenteditable as editable", () => {
    expect(isEditableTarget({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(isEditableTarget({ tagName: "INPUT", type: "number" })).toBe(true);
    expect(isEditableTarget({ tagName: "INPUT", type: "time" })).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" })).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
  });
  it("leaves non-text targets to the global shortcuts", () => {
    expect(isEditableTarget({ tagName: "INPUT", type: "checkbox" })).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableTarget({ tagName: "BODY", isContentEditable: false })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
  });
});

describe("openLiveShareFromHash", () => {
  const UUID = "11111111-1111-4111-8111-111111111111";

  it("a #share=<uuid> hash calls openSharedLink with the uuid and strips the hash", async () => {
    const { openLiveShareFromHash } = await import("./App");
    const opened: string[] = [];
    let cleared = 0;
    const handled = openLiveShareFromHash(`#share=${UUID}`, async (id) => void opened.push(id), () => cleared++);
    expect(handled).toBe(true);
    expect(opened).toEqual([UUID]);
    expect(cleared).toBe(1);
  });

  it("an invalid #share= hash is ignored", async () => {
    const { openLiveShareFromHash } = await import("./App");
    const opened: string[] = [];
    expect(openLiveShareFromHash("#share=not-a-uuid", async (id) => void opened.push(id), () => {})).toBe(false);
    expect(openLiveShareFromHash("#trip=abc", async (id) => void opened.push(id), () => {})).toBe(false);
    expect(opened).toEqual([]);
  });
});
