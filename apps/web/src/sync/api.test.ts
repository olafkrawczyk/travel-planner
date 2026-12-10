import { describe, expect, it, vi } from "vitest";
import type { Trip } from "@app/domain";
import { ApiError, NetworkError, createShareApi } from "./api";

const ID = "11111111-1111-4111-8111-111111111111";
const trip = { id: "trip_1", name: "T" } as unknown as Trip;

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));
}

describe("share api", () => {
  it("create posts {id, trip} to /api/trips and returns rev", async () => {
    const f = respond(201, { id: ID, rev: 1 });
    const api = createShareApi("/api", f as unknown as typeof fetch);
    expect(await api.create(ID, trip)).toEqual({ rev: 1 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/trips");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ id: ID, trip });
  });

  it("non-2xx becomes ApiError with status, code and Retry-After seconds", async () => {
    const limited = createShareApi("/api", respond(429, { code: "rate-limited" }, { "Retry-After": "7" }) as unknown as typeof fetch);
    const e1 = await limited.save(ID, { trip, baseRev: 1, clientId: "c" }).catch((e) => e);
    expect(e1).toBeInstanceOf(ApiError);
    expect(e1).toMatchObject({ status: 429, code: "rate-limited", retryAfterSec: 7 });
    const outdated = createShareApi("/api", respond(409, { code: "client-outdated" }) as unknown as typeof fetch);
    const e2 = await outdated.save(ID, { trip, baseRev: 1, clientId: "c" }).catch((e) => e);
    expect(e2).toMatchObject({ status: 409, code: "client-outdated" });
  });

  it("fetch rejection becomes NetworkError", async () => {
    const api = createShareApi("/api", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    await expect(api.get(ID)).rejects.toBeInstanceOf(NetworkError);
  });

  it("eventsUrl points at the trip's SSE endpoint", () => {
    expect(createShareApi("/api").eventsUrl(ID)).toBe(`/api/trips/${ID}/events`);
  });

  it("exists checks 200/404 without parsing JSON body and cancels the response stream", async () => {
    const jsonSpy = vi.fn(async () => ({}));
    const cancelSpy = vi.fn(async () => {});
    const okFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: jsonSpy,
      body: { cancel: cancelSpy },
    }));
    const okApi = createShareApi("/api", okFetch as unknown as typeof fetch);
    expect(await okApi.exists!(ID)).toBe(true);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    const notFoundApi = createShareApi("/api", respond(404, { code: "not-found" }) as unknown as typeof fetch);
    expect(await notFoundApi.exists!(ID)).toBe(false);

    const errApi = createShareApi("/api", respond(502, {}) as unknown as typeof fetch);
    await expect(errApi.exists!(ID)).rejects.toBeInstanceOf(ApiError);

    const netApi = createShareApi(
      "/api",
      vi.fn(async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
    );
    await expect(netApi.exists!(ID)).rejects.toBeInstanceOf(NetworkError);
  });
});
