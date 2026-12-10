import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { parseTrip, type Trip } from "@app/domain";
import type { Config } from "./config";
import type { Hub } from "./hub";
import type { RateLimiter } from "./rateLimit";
import type { TripStore } from "./tripStore";

export interface AppDeps {
  config: Config;
  store: TripStore;
  hub: Hub;
  limiters: { create: RateLimiter; save: RateLimiter; get: RateLimiter };
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** nginx sets X-Real-IP from CF-Connecting-IP; nothing else is trusted. */
const clientIp = (c: Context) => c.req.header("x-real-ip") || "unknown";

const err = (c: Context, status: 400 | 404 | 409 | 413 | 429 | 503, code: string) =>
  c.json({ code }, status);

function limited(c: Context, limiter: RateLimiter): Response | null {
  const r = limiter.take(clientIp(c));
  if (r.ok) return null;
  c.header("Retry-After", String(r.retryAfterSec));
  return err(c, 429, "rate-limited");
}

/** Validate an incoming trip; returns the parsed trip and the raw schema version, or null. */
function validTrip(raw: unknown): { trip: Trip; rawVersion: number } | null {
  try {
    const rawVersion = Number((raw as { schemaVersion?: unknown } | null)?.schemaVersion ?? 0);
    return { trip: parseTrip(raw), rawVersion };
  } catch {
    return null;
  }
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body = await c.req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createApp({ config, store, hub, limiters }: AppDeps): Hono {
  const app = new Hono();

  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.get("content-type")?.startsWith("text/event-stream")) {
      c.res.headers.set("Cache-Control", "no-store");
    }
  });
  app.use(
    "/api/*",
    bodyLimit({ maxSize: config.maxBodyBytes, onError: (c) => err(c, 413, "too-large") }),
  );

  app.post("/api/trips", async (c) => {
    const rl = limited(c, limiters.create);
    if (rl) return rl;
    const body = await readJson(c);
    const id = body?.id;
    if (typeof id !== "string" || !UUID_V4.test(id)) return err(c, 400, "bad-id");
    const v = validTrip(body?.trip);
    if (!v) return err(c, 400, "invalid");
    if (store.count() >= config.maxTrips || store.sizeBytes() >= config.maxDbBytes) {
      return err(c, 503, "capacity");
    }
    const res = store.create(id.toLowerCase(), JSON.stringify(v.trip), v.trip.schemaVersion);
    if (res === "exists") return err(c, 409, "exists");
    return c.json({ id, rev: res.rev }, 201);
  });

  app.get("/api/trips/:id", (c) => {
    const rl = limited(c, limiters.get);
    if (rl) return rl;
    const id = c.req.param("id");
    if (!UUID_V4.test(id)) return err(c, 400, "bad-id");
    const row = store.get(id.toLowerCase());
    if (!row) return err(c, 404, "not-found");
    return c.body(`{"trip":${row.json},"rev":${row.rev}}`, 200, {
      "Content-Type": "application/json; charset=UTF-8",
    });
  });

  app.post("/api/trips/:id", async (c) => {
    const rl = limited(c, limiters.save);
    if (rl) return rl;
    const id = c.req.param("id").toLowerCase();
    if (!UUID_V4.test(id)) return err(c, 400, "bad-id");
    const body = await readJson(c);
    const baseRev = body?.baseRev;
    const clientId = body?.clientId;
    if (typeof baseRev !== "number" || typeof clientId !== "string" || clientId.length > 100) {
      return err(c, 400, "invalid");
    }
    const v = validTrip(body?.trip);
    if (!v) return store.getMeta(id) ? err(c, 400, "invalid") : err(c, 404, "not-found");
    const tripJson = JSON.stringify(v.trip);
    // An old cached client would silently drop fields it doesn't know about.
    const res = store.save(id, tripJson, v.trip.schemaVersion, baseRev, v.rawVersion);
    if (res === "not-found") return err(c, 404, "not-found");
    if (res === "client-outdated") return err(c, 409, "client-outdated");
    const ssePayload = `{"rev":${res.rev},"trip":${tripJson},"clientId":${JSON.stringify(clientId)}}`;
    hub.publish(id, "update", ssePayload);
    return c.json(res);
  });

  app.get("/api/trips/:id/events", (c) => {
    const rl = limited(c, limiters.get);
    if (rl) return rl;
    const id = c.req.param("id").toLowerCase();
    if (!UUID_V4.test(id)) return err(c, 400, "bad-id");
    const meta = store.getMeta(id);
    if (!meta) return err(c, 404, "not-found");

    // Subscribe before opening the stream so an over-limit client gets a real 429.
    let send: ((event: string, data: string | unknown) => void) | null = null;
    const off = hub.subscribe(id, clientIp(c), { send: (e, d) => send?.(e, d) });
    if (off === "limit") {
      c.header("Retry-After", "30");
      return err(c, 429, "too-many-streams");
    }
    store.touch(id);
    const res = streamSSE(c, async (stream) => {
      // Writes resolve only as the client reads; a client that stops reading
      // would otherwise make every update pile up in server memory.
      let queuedBytes = 0;
      send = (event, data) => {
        if (stream.aborted || stream.closed) return;
        const payload = typeof data === "string" ? data : JSON.stringify(data);
        queuedBytes += payload.length;
        if (queuedBytes > config.sseMaxQueuedBytes) {
          off();
          void stream.abort();
          return;
        }
        void stream.writeSSE({ event, data: payload }).finally(() => {
          queuedBytes -= payload.length;
        });
      };
      stream.onAbort(off);
      try {
        await stream.writeSSE({ event: "hello", data: `{"rev":${meta.rev}}` });
        while (!stream.aborted && !stream.closed) {
          await stream.sleep(config.heartbeatMs);
          if (stream.aborted || stream.closed) break;
          store.touch(id);
          // A real event (not an SSE comment) so clients can detect a dead stream.
          await stream.writeSSE({ event: "ping", data: "{}" });
        }
      } finally {
        off();
      }
    });
    res.headers.set("Cache-Control", "no-cache, no-transform");
    return res;
  });

  return app;
}
