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

  it("bounds bucket count to maxBuckets with LRU eviction", () => {
    const c = clock();
    const rl = new RateLimiter(2, 60_000, c.now, 3);
    rl.take("a");
    rl.take("a"); // "a" exhausted
    rl.take("b");
    rl.take("c");
    expect(rl.size()).toBe(3);

    // Refresh "a" so "b" becomes the oldest entry.
    expect(rl.take("a").ok).toBe(false);
    rl.take("d"); // triggers eviction of "b"
    expect(rl.size()).toBe(3);
    // "a" is still tracked and still rate-limited; "b" was evicted and gets a fresh bucket.
    expect(rl.take("a").ok).toBe(false);
    expect(rl.take("b").ok).toBe(true);
    expect(rl.size()).toBe(3);
  });

  it("evicts refilled buckets at the front before evicting active buckets", () => {
    const c = clock();
    const rl = new RateLimiter(2, 60_000, c.now, 3);
    rl.take("a"); // 1 token left; refills to full in 30s
    c.advance(10_000);
    rl.take("b");
    rl.take("b"); // 0 tokens left; needs 60s to refill
    rl.take("c");
    rl.take("c"); // 0 tokens left
    c.advance(25_000); // t=35s (< windowMs=60s so prune hasn't run), "a" is fully refilled
    rl.take("d");
    expect(rl.size()).toBe(3);
    // Active exhausted buckets "b" and "c" must remain tracked (0.83 tokens < 1).
    expect(rl.take("b").ok).toBe(false);
    expect(rl.take("c").ok).toBe(false);
  });
});
