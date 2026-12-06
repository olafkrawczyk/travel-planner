import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { Hub } from "./hub";
import { RateLimiter } from "./rateLimit";
import { TripStore } from "./tripStore";

const DAY_MS = 86_400_000;

const config = loadConfig();
const store = new TripStore(config.dbPath);
const hub = new Hub({ perIp: config.sseMaxPerIp, perTrip: config.sseMaxPerTrip, total: config.sseMaxTotal });
const app = createApp({
  config,
  store,
  hub,
  limiters: {
    create: new RateLimiter(config.rateCreatePerHour, 3_600_000),
    save: new RateLimiter(config.rateSavePerMin, 60_000),
    get: new RateLimiter(config.rateGetPerMin, 60_000),
  },
});

function sweep(): void {
  const n = store.sweep(config.retentionDays);
  if (n > 0) console.log(`retention sweep: deleted ${n} trip(s) untouched for ${config.retentionDays} days`);
}
sweep();
const sweepTimer = setInterval(sweep, DAY_MS);

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`travel-planner api listening on :${info.port} (db ${config.dbPath})`);
});

function shutdown(): void {
  clearInterval(sweepTimer);
  server.close();
  store.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
