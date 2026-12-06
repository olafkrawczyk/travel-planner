/** Server configuration — every limit from the design spec, env-overridable. */
export interface Config {
  port: number;
  dbPath: string;
  rateCreatePerHour: number;
  rateSavePerMin: number;
  rateGetPerMin: number;
  maxBodyBytes: number;
  maxTrips: number;
  maxDbBytes: number;
  sseMaxPerIp: number;
  sseMaxPerTrip: number;
  sseMaxTotal: number;
  /** Unread bytes queued for one SSE client before it is dropped. */
  sseMaxQueuedBytes: number;
  retentionDays: number;
  heartbeatMs: number;
}

function num(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Invalid ${key}: ${raw}`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  return {
    port: num(env, "PORT", 8787),
    dbPath: env.DB_PATH || "/data/trips.db",
    rateCreatePerHour: num(env, "RATE_CREATE_PER_HOUR", 10),
    rateSavePerMin: num(env, "RATE_SAVE_PER_MIN", 120),
    rateGetPerMin: num(env, "RATE_GET_PER_MIN", 120),
    maxBodyBytes: num(env, "MAX_BODY_BYTES", 1_000_000),
    maxTrips: num(env, "MAX_TRIPS", 10_000),
    maxDbBytes: num(env, "MAX_DB_BYTES", 1_000_000_000),
    sseMaxPerIp: num(env, "SSE_MAX_PER_IP", 10),
    sseMaxPerTrip: num(env, "SSE_MAX_PER_TRIP", 50),
    sseMaxTotal: num(env, "SSE_MAX_TOTAL", 1000),
    sseMaxQueuedBytes: num(env, "SSE_MAX_QUEUED_BYTES", 5_000_000),
    retentionDays: num(env, "RETENTION_DAYS", 180),
    heartbeatMs: num(env, "HEARTBEAT_MS", 25_000),
  };
}
