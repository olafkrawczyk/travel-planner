import { describe, expect, it } from "vitest";
import { RateLimiter } from "./rateLimit";

function clock() {
  let t = 0;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe("RateLimiter", () => {
  it("allows capacity requests then refuses with retryAfterSec >= 1", () => {
    const c = clock();
    const rl = new RateLimiter(3, 60_000, c.now);
    for (let i = 0; i < 3; i++) expect(rl.take("ip")).toEqual({ ok: true });
    const r = rl.take("ip");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.retryAfterSec).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSec).toBeLessThanOrEqual(60);
    }
  });

  it("refills over time", () => {
    const c = clock();
    const rl = new RateLimiter(3, 60_000, c.now);
    for (let i = 0; i < 3; i++) rl.take("ip");
    expect(rl.take("ip").ok).toBe(false);
    c.advance(20_000);
    expect(rl.take("ip").ok).toBe(true);
  });

  it("keys are independent", () => {
    const rl = new RateLimiter(1, 60_000, clock().now);
    rl.take("a");
    expect(rl.take("a").ok).toBe(false);
    expect(rl.take("b").ok).toBe(true);
  });
});
