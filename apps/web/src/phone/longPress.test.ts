import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLongPress } from "./longPress";

describe("createLongPress", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires after 500ms when the finger stays put", () => {
    const onFire = vi.fn();
    const lp = createLongPress(onFire);
    lp.start({ x: 10, y: 10 }, "payload");
    vi.advanceTimersByTime(499);
    expect(onFire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onFire).toHaveBeenCalledWith("payload");
    expect(lp.end()).toBe(true);
  });

  it("tolerates movement under 10px", () => {
    const onFire = vi.fn();
    const lp = createLongPress(onFire);
    lp.start({ x: 0, y: 0 }, 1);
    lp.move({ x: 6, y: 7 });
    vi.advanceTimersByTime(500);
    expect(onFire).toHaveBeenCalledOnce();
  });

  it("cancels on movement of 10px or more", () => {
    const onFire = vi.fn();
    const lp = createLongPress(onFire);
    lp.start({ x: 0, y: 0 }, 1);
    lp.move({ x: 10, y: 0 });
    vi.advanceTimersByTime(1000);
    expect(onFire).not.toHaveBeenCalled();
  });

  it("cancels when released early, and end() reports no fire", () => {
    const onFire = vi.fn();
    const lp = createLongPress(onFire);
    lp.start({ x: 0, y: 0 }, 1);
    vi.advanceTimersByTime(300);
    expect(lp.end()).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(onFire).not.toHaveBeenCalled();
  });

  it("cancel() stops a pending press", () => {
    const onFire = vi.fn();
    const lp = createLongPress(onFire);
    lp.start({ x: 0, y: 0 }, 1);
    lp.cancel();
    vi.advanceTimersByTime(1000);
    expect(onFire).not.toHaveBeenCalled();
  });
});
