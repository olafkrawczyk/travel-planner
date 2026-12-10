import { describe, expect, it } from "vitest";
import { Hub, type Subscriber } from "./hub";

function sub() {
  const got: Array<[string, unknown]> = [];
  const s: Subscriber = { send: (e, d) => got.push([e, d]) };
  return { s, got };
}

describe("Hub", () => {
  it("hub delivers published events to subscribers of that trip only", () => {
    const hub = new Hub({ perIp: 10, perTrip: 10, total: 10 });
    const a = sub();
    const b = sub();
    hub.subscribe("t1", "ip1", a.s);
    hub.subscribe("t2", "ip2", b.s);
    hub.publish("t1", "update", { rev: 2 });
    expect(a.got).toEqual([["update", { rev: 2 }]]);
    expect(b.got).toEqual([]);
  });

  it("unsubscribe stops delivery", () => {
    const hub = new Hub({ perIp: 10, perTrip: 10, total: 10 });
    const a = sub();
    const off = hub.subscribe("t1", "ip1", a.s);
    if (off === "limit") throw new Error("unexpected limit");
    off();
    hub.publish("t1", "update", {});
    expect(a.got).toEqual([]);
    expect(hub.size()).toBe(0);
  });

  it("enforces perIp, perTrip and total limits", () => {
    const hub = new Hub({ perIp: 2, perTrip: 3, total: 4 });
    expect(hub.subscribe("t1", "ipA", sub().s)).not.toBe("limit");
    expect(hub.subscribe("t2", "ipA", sub().s)).not.toBe("limit");
    expect(hub.subscribe("t3", "ipA", sub().s)).toBe("limit"); // per IP
    expect(hub.subscribe("t1", "ipB", sub().s)).not.toBe("limit");
    const off = hub.subscribe("t1", "ipC", sub().s); // t1 now has 3
    expect(off).not.toBe("limit");
    expect(hub.subscribe("t1", "ipD", sub().s)).toBe("limit"); // per trip
    expect(hub.subscribe("t9", "ipE", sub().s)).toBe("limit"); // total (4)
    if (off !== "limit") off();
    expect(hub.subscribe("t9", "ipE", sub().s)).not.toBe("limit");
  });

  it("delivers pre-serialized string payloads and handles synchronous unsubscribe during publish", () => {
    const hub = new Hub({ perIp: 10, perTrip: 10, total: 10 });
    const received: string[] = [];
    let offA: (() => void) | "limit" = "limit";
    offA = hub.subscribe("t1", "ip1", {
      send: (_e, d) => {
        received.push(`a:${String(d)}`);
        if (offA !== "limit") offA();
      },
    });
    hub.subscribe("t1", "ip2", { send: (_e, d) => received.push(`b:${String(d)}`) });

    const payload = '{"rev":2}';
    hub.publish("t1", "update", payload);
    expect(received).toEqual(['a:{"rev":2}', 'b:{"rev":2}']);
    expect(hub.size()).toBe(1);
  });
});
