import { describe, expect, it } from "vitest";
import { schemaVersion } from "@app/domain";
import { createApp } from "./app";
import { loadConfig, type Config } from "./config";
import { Hub } from "./hub";
import { RateLimiter } from "./rateLimit";
import { TripStore } from "./tripStore";
import { testTrip } from "./testTrip";

const ID = "11111111-1111-4111-8111-111111111111";

function setup(overrides: Partial<Config> = {}) {
  const config = { ...loadConfig({}), heartbeatMs: 60_000, ...overrides };
  const store = new TripStore(":memory:");
  const hub = new Hub({ perIp: config.sseMaxPerIp, perTrip: config.sseMaxPerTrip, total: config.sseMaxTotal });
  const limiters = {
    create: new RateLimiter(config.rateCreatePerHour, 3_600_000),
    save: new RateLimiter(config.rateSavePerMin, 60_000),
    get: new RateLimiter(config.rateGetPerMin, 60_000),
  };
  const app = createApp({ config, store, hub, limiters });
  const json = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", "x-real-ip": "1.2.3.4" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { app, store, hub, json };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string): Promise<string> {
  const dec = new TextDecoder();
  let buf = "";
  while (!buf.includes(needle)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`stream ended before ${needle}; got: ${buf}`);
    buf += dec.decode(value);
  }
  return buf;
}

describe("trips API", () => {
  it("create → get round-trips the trip and rev 1", async () => {
    const { json } = setup();
    const res = await json("POST", "/api/trips", { id: ID, trip: testTrip("Lisbon") });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: ID, rev: 1 });
    const got = await json("GET", `/api/trips/${ID}`);
    expect(got.status).toBe(200);
    const body = (await got.json()) as { trip: { name: string }; rev: number };
    expect(body.rev).toBe(1);
    expect(body.trip.name).toBe("Lisbon");
  });

  it("create rejects non-uuid id with 400 and invalid trip with 400", async () => {
    const { json } = setup();
    expect((await json("POST", "/api/trips", { id: "nope", trip: testTrip() })).status).toBe(400);
    const bad = await json("POST", "/api/trips", { id: ID, trip: { name: "x" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: "invalid" });
  });

  it("create duplicate id → 409 exists", async () => {
    const { json } = setup();
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const dup = await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: "exists" });
  });

  it("create at capacity → 503 capacity", async () => {
    const { json } = setup({ maxTrips: 1 });
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const res = await json("POST", "/api/trips", { id: "22222222-2222-4222-8222-222222222222", trip: testTrip() });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "capacity" });
  });

  it("save returns conflict:true when baseRev is stale and still stores the trip", async () => {
    const { json } = setup();
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const a = await json("POST", `/api/trips/${ID}`, { trip: testTrip("A"), baseRev: 1, clientId: "c1" });
    expect(await a.json()).toEqual({ rev: 2, conflict: false });
    const b = await json("POST", `/api/trips/${ID}`, { trip: testTrip("B"), baseRev: 1, clientId: "c2" });
    expect(await b.json()).toEqual({ rev: 3, conflict: true });
    const got = (await (await json("GET", `/api/trips/${ID}`)).json()) as { trip: { name: string } };
    expect(got.trip.name).toBe("B");
  });

  it("save with older schemaVersion than stored → 409 client-outdated", async () => {
    const { json, store } = setup();
    store.create(ID, JSON.stringify(testTrip()), schemaVersion + 1);
    const res = await json("POST", `/api/trips/${ID}`, { trip: testTrip(), baseRev: 1, clientId: "c" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "client-outdated" });
  });

  it("save on unknown id → 404", async () => {
    const { json } = setup();
    const res = await json("POST", `/api/trips/${ID}`, { trip: testTrip(), baseRev: 1, clientId: "c" });
    expect(res.status).toBe(404);
  });

  it("body over maxBodyBytes → 413", async () => {
    const { json } = setup({ maxBodyBytes: 1000 });
    const res = await json("POST", "/api/trips", { id: ID, trip: testTrip("x".repeat(2000)) });
    expect(res.status).toBe(413);
  });

  it("rate limit → 429 with Retry-After header", async () => {
    const { json } = setup({ rateCreatePerHour: 1 });
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const res = await json("POST", "/api/trips", { id: "22222222-2222-4222-8222-222222222222", trip: testTrip() });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  it("api responses carry Cache-Control: no-store", async () => {
    const { json } = setup();
    const res = await json("GET", `/api/trips/${ID}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("events stream sends hello with current rev, then update after a save from another client", async () => {
    const { app, json } = setup();
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const ac = new AbortController();
    const res = await app.request(`/api/trips/${ID}/events`, { headers: { "x-real-ip": "5.6.7.8" }, signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    const reader = res.body!.getReader();
    const hello = await readUntil(reader, '"rev":1');
    expect(hello).toContain("event: hello");
    await json("POST", `/api/trips/${ID}`, { trip: testTrip("Edited"), baseRev: 1, clientId: "other" });
    const upd = await readUntil(reader, '"rev":2');
    expect(upd).toContain("event: update");
    expect(upd).toContain('"clientId":"other"');
    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("events over the per-IP connection limit → 429", async () => {
    const { app, json } = setup({ sseMaxPerIp: 1 });
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const ac = new AbortController();
    const first = await app.request(`/api/trips/${ID}/events`, { headers: { "x-real-ip": "9.9.9.9" }, signal: ac.signal });
    expect(first.status).toBe(200);
    const second = await app.request(`/api/trips/${ID}/events`, { headers: { "x-real-ip": "9.9.9.9" } });
    expect(second.status).toBe(429);
    ac.abort();
    await first.body?.cancel().catch(() => {});
  });

  it("events stream sends a ping event every heartbeat", async () => {
    const { app, json } = setup({ heartbeatMs: 20 });
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const ac = new AbortController();
    const res = await app.request(`/api/trips/${ID}/events`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const got = await readUntil(reader, "event: ping");
    expect(got).toContain("event: ping");
    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("drops a stream whose client stops reading once its queue exceeds the cap", async () => {
    const { app, json, hub } = setup({ sseMaxQueuedBytes: 2_000 });
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const ac = new AbortController();
    const res = await app.request(`/api/trips/${ID}/events`, { signal: ac.signal });
    const reader = res.body!.getReader();
    await readUntil(reader, "event: hello"); // then never read again
    expect(hub.size()).toBe(1);
    for (let i = 0; i < 5; i++) {
      await json("POST", `/api/trips/${ID}`, { trip: testTrip("x".repeat(800)), baseRev: i + 1, clientId: "c" });
    }
    expect(hub.size()).toBe(0);
    ac.abort();
    await reader.cancel().catch(() => {});
  });

  it("events on unknown trip → 404", async () => {
    const { app } = setup();
    const res = await app.request(`/api/trips/${ID}/events`);
    expect(res.status).toBe(404);
  });

  it("GET returns valid pre-serialized JSON and POST broadcasts a pre-serialized JSON string", async () => {
    const { json, hub } = setup();
    await json("POST", "/api/trips", { id: ID, trip: testTrip("Kyoto") });

    const got = await json("GET", `/api/trips/${ID}`);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toContain("application/json");
    const parsedGet = JSON.parse(await got.text()) as { trip: { name: string }; rev: number };
    expect(parsedGet.rev).toBe(1);
    expect(parsedGet.trip.name).toBe("Kyoto");

    const received: unknown[] = [];
    hub.subscribe(ID, "1.2.3.4", { send: (_e, d) => received.push(d) });
    const clientId = 'client-"quoted"\\1';
    const saveRes = await json("POST", `/api/trips/${ID}`, {
      trip: testTrip("Osaka"),
      baseRev: 1,
      clientId,
    });
    expect(saveRes.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(typeof received[0]).toBe("string");
    const parsedEvent = JSON.parse(received[0] as string) as {
      rev: number;
      trip: { name: string };
      clientId: string;
    };
    expect(parsedEvent.rev).toBe(2);
    expect(parsedEvent.trip.name).toBe("Osaka");
    expect(parsedEvent.clientId).toBe(clientId);
  });

  it("POST preserves 404-before-400 precedence for missing trip with invalid body", async () => {
    const { json } = setup();
    const missing = await json("POST", `/api/trips/${ID}`, {
      trip: { name: "invalid" },
      baseRev: 1,
      clientId: "c1",
    });
    expect(missing.status).toBe(404);
    await json("POST", "/api/trips", { id: ID, trip: testTrip() });
    const invalid = await json("POST", `/api/trips/${ID}`, {
      trip: { name: "invalid" },
      baseRev: 1,
      clientId: "c1",
    });
    expect(invalid.status).toBe(400);
  });
});
