interface Bucket {
  tokens: number;
  at: number;
}

/** Continuous-refill token bucket per key (client IP). */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private lastPrune = 0;

  constructor(
    private capacity: number,
    private windowMs: number,
    private now: () => number = Date.now,
  ) {}

  private refill(b: Bucket, t: number): void {
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) * this.capacity) / this.windowMs);
    b.at = t;
  }

  take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    this.prune(t);
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.capacity, at: t };
      this.buckets.set(key, b);
    } else {
      this.refill(b, t);
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true };
    }
    const msUntilToken = ((1 - b.tokens) * this.windowMs) / this.capacity;
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(msUntilToken / 1000)) };
  }

  /** Drop buckets that have fully refilled so unique IPs don't accumulate forever. */
  private prune(t: number): void {
    if (t - this.lastPrune < this.windowMs) return;
    this.lastPrune = t;
    for (const [k, b] of this.buckets) {
      this.refill(b, t);
      if (b.tokens >= this.capacity) this.buckets.delete(k);
    }
  }
}
