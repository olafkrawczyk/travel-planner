interface Bucket {
  tokens: number;
  at: number;
}

const DEFAULT_MAX_BUCKETS = 50_000;
const EVICT_SCAN_LIMIT = 16;

/** Continuous-refill token bucket per key (client IP). */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private lastPrune = 0;
  private maxBuckets: number;

  constructor(
    private capacity: number,
    private windowMs: number,
    private now: () => number = Date.now,
    maxBuckets: number = DEFAULT_MAX_BUCKETS,
  ) {
    this.maxBuckets = Math.max(1, maxBuckets);
  }

  private refill(b: Bucket, t: number): void {
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) * this.capacity) / this.windowMs);
    b.at = t;
  }

  take(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    this.prune(t);
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= this.maxBuckets) {
        this.evict(t);
      }
      b = { tokens: this.capacity, at: t };
      this.buckets.set(key, b);
    } else {
      this.refill(b, t);
      // Refresh LRU position so active keys stay at the back of the Map.
      this.buckets.delete(key);
      this.buckets.set(key, b);
    }
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true };
    }
    const msUntilToken = ((1 - b.tokens) * this.windowMs) / this.capacity;
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil(msUntilToken / 1000)) };
  }

  size(): number {
    return this.buckets.size;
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

  /** Bounded O(1) eviction at capacity: drop refilled entries from the front, or oldest if still full. */
  private evict(t: number): void {
    let scanned = 0;
    let evicted = 0;
    for (const [k, b] of this.buckets) {
      if (++scanned > EVICT_SCAN_LIMIT) break;
      this.refill(b, t);
      if (b.tokens >= this.capacity) {
        this.buckets.delete(k);
        evicted++;
      }
    }
    if (evicted === 0) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
  }
}
