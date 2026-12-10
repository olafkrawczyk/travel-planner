export interface Subscriber {
  /** `data` may be a pre-serialized JSON string (preferred for fan-out) or an object. */
  send(event: string, data: string | unknown): void;
}

interface Entry {
  ip: string;
  sub: Subscriber;
}

/** In-memory registry of SSE subscribers per trip (single server instance). */
export class Hub {
  private byTrip = new Map<string, Set<Entry>>();
  private perIpCount = new Map<string, number>();
  private total = 0;

  constructor(private limits: { perIp: number; perTrip: number; total: number }) {}

  subscribe(tripId: string, ip: string, sub: Subscriber): (() => void) | "limit" {
    const set = this.byTrip.get(tripId);
    const ipCount = this.perIpCount.get(ip) ?? 0;
    if (
      this.total >= this.limits.total ||
      ipCount >= this.limits.perIp ||
      (set?.size ?? 0) >= this.limits.perTrip
    ) {
      return "limit";
    }
    const entry: Entry = { ip, sub };
    const s = set ?? new Set<Entry>();
    s.add(entry);
    this.byTrip.set(tripId, s);
    this.perIpCount.set(ip, ipCount + 1);
    this.total++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      s.delete(entry);
      if (s.size === 0) this.byTrip.delete(tripId);
      const n = (this.perIpCount.get(ip) ?? 1) - 1;
      if (n <= 0) this.perIpCount.delete(ip);
      else this.perIpCount.set(ip, n);
      this.total--;
    };
  }

  publish(tripId: string, event: string, data: string | unknown): void {
    const set = this.byTrip.get(tripId);
    if (!set) return;
    // Direct Set iteration is safe when subscribers synchronously unsubscribe (`set.delete`).
    for (const { sub } of set) {
      try {
        sub.send(event, data);
      } catch {
        /* a broken stream is cleaned up by its own abort handler */
      }
    }
  }

  size(): number {
    return this.total;
  }
}
