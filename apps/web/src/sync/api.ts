import type { Trip } from "@app/domain";

/** Non-2xx response from the live-share API. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly retryAfterSec?: number,
  ) {
    super(`Share API error ${status}${code ? ` (${code})` : ""}`);
    this.name = "ApiError";
  }
}

/** The request never got a response (offline, server down, DNS…). */
export class NetworkError extends Error {
  constructor(cause?: unknown) {
    super("Couldn't reach the server", cause !== undefined ? { cause } : undefined);
    this.name = "NetworkError";
  }
}

export interface ShareApi {
  create(id: string, trip: Trip): Promise<{ rev: number }>;
  /** `trip` is left raw: the caller parses it (so a newer schema can be detected). */
  get(id: string): Promise<{ trip: unknown; rev: number }>;
  /** Lightweight existence check (avoids parsing a large JSON body just to detect 404). */
  exists?(id: string): Promise<boolean>;
  save(id: string, body: { trip: Trip; baseRev: number; clientId: string }): Promise<{ rev: number; conflict: boolean }>;
  eventsUrl(id: string): string;
}

export function createShareApi(base = "/api", fetchImpl: typeof fetch = (...a) => fetch(...a)): ShareApi {
  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        ...init,
        headers: init?.body ? { "content-type": "application/json" } : undefined,
      });
    } catch (e) {
      throw new NetworkError(e);
    }
    if (!res.ok) {
      let code: string | undefined;
      try {
        code = ((await res.json()) as { code?: string }).code;
      } catch {
        /* non-JSON error body (e.g. nginx 413/502) */
      }
      const retry = Number(res.headers.get("retry-after"));
      throw new ApiError(res.status, code, Number.isFinite(retry) && retry > 0 ? retry : undefined);
    }
    return (await res.json()) as T;
  }

  return {
    async create(id, trip) {
      const r = await call<{ rev: number }>("/trips", { method: "POST", body: JSON.stringify({ id, trip }) });
      return { rev: r.rev };
    },
    get: (id) => call(`/trips/${id}`),
    async exists(id) {
      let res: Response;
      try {
        res = await fetchImpl(`${base}/trips/${id}`);
      } catch (e) {
        throw new NetworkError(e);
      }
      void res.body?.cancel?.().catch(() => {});
      if (res.status === 404) return false;
      if (!res.ok) throw new ApiError(res.status);
      return true;
    },
    save: (id, body) => call(`/trips/${id}`, { method: "POST", body: JSON.stringify(body) }),
    eventsUrl: (id) => `${base}/trips/${id}/events`,
  };
}
