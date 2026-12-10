import { describe, expect, it, vi } from "vitest";
import { OsrmClient, OsrmError } from "./osrm";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** 2×2 durations in SECONDS (OSRM returns seconds). */
const secondsMatrix = [
  [0, 600],
  [900, 0],
];

describe("OsrmClient.fetchTable", () => {
  it("requests the demo /table/v1/foot endpoint with lng,lat pairs and parses durations into minutes", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse({ durations: secondsMatrix }));
    const client = new OsrmClient({ fetchFn });
    const matrix = await client.fetchTable([
      { lat: 35.6812, lng: 139.7671 },
      { lat: 35.7148, lng: 139.7967 },
    ]);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const url = fetchFn.mock.calls[0]![0] as string;
    expect(url).toBe(
      "https://router.project-osrm.org/table/v1/foot/139.7671,35.6812;139.7967,35.7148?annotations=duration",
    );

    // seconds → minutes, rounded to 1 decimal.
    expect(matrix).toEqual([
      [0, 10],
      [15, 0],
    ]);
  });

  it("rounds fractional minutes to 1 decimal", async () => {
    // 95 seconds = 1.5833… min → 1.6; 1234 seconds = 20.5666… min → 20.6
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse({ durations: [[0, 95], [1234, 0]] }));
    const client = new OsrmClient({ fetchFn });
    const matrix = await client.fetchTable([
      { lat: 0, lng: 0 },
      { lat: 0, lng: 1 },
    ]);
    expect(matrix).toEqual([
      [0, 1.6],
      [20.6, 0],
    ]);
  });

  it("honours a custom base URL and profile", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse({ durations: [[0]] }));
    const client = new OsrmClient({ fetchFn, baseUrl: "https://osrm.example.com/", profile: "walking" });
    await client.fetchTable([{ lat: 1, lng: 2 }]);
    expect(fetchFn.mock.calls[0]![0]).toBe("https://osrm.example.com/table/v1/walking/2,1?annotations=duration");
  });

  it("throws a typed http error on non-2xx responses", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse({ message: "boom" }, 500));
    const client = new OsrmClient({ fetchFn });
    const err = await client
      .fetchTable([{ lat: 0, lng: 0 }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("http");
  });

  it("throws a typed network error when fetch rejects", async () => {
    const fetchFn = vi.fn().mockRejectedValue(new TypeError("offline"));
    const client = new OsrmClient({ fetchFn });
    const err = await client
      .fetchTable([{ lat: 0, lng: 0 }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("network");
  });

  it("throws a typed malformed error for invalid JSON", async () => {
    const fetchFn = vi.fn().mockImplementation(
      () =>
        new Response("not json", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const client = new OsrmClient({ fetchFn });
    const err = await client
      .fetchTable([{ lat: 0, lng: 0 }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("malformed");
  });

  it.each([
    ["missing durations", {}],
    ["wrong row count", { durations: [[0, 1]] }],
    ["wrong row length", { durations: [[0, 1], [2]] }],
    ["non-numeric entry", { durations: [[0, "x"], [1, 0]] }],
  ])("throws a typed malformed error for %s", async (_name, body) => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(body));
    const client = new OsrmClient({ fetchFn });
    const err = await client
      .fetchTable([
        { lat: 0, lng: 0 },
        { lat: 0, lng: 1 },
      ])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("malformed");
  });

  it("treats a null cell as 'no data for this pair' (NaN) instead of discarding the whole matrix", async () => {
    // OSRM legitimately returns null for a genuinely unroutable pair
    // (islands, ferries, unsnapped points) — this must not throw, and must
    // not poison the OTHER, perfectly good cells in the same response.
    const fetchFn = vi.fn().mockImplementation(() =>
      jsonResponse({
        durations: [
          [0, null, 120],
          [null, 0, 60],
          [120, 60, 0],
        ],
      }),
    );
    const client = new OsrmClient({ fetchFn });
    const result = await client.fetchTable([
      { lat: 0, lng: 0 },
      { lat: 0, lng: 1 },
      { lat: 0, lng: 2 },
    ]);
    expect(Number.isNaN(result[0]![1])).toBe(true);
    expect(Number.isNaN(result[1]![0])).toBe(true);
    // Every other cell still parses normally.
    expect(result[0]![2]).toBe(2);
    expect(result[1]![2]).toBe(1);
    expect(result[2]![0]).toBe(2);
  });

  it("throws a typed oversize error before fetching when the node count exceeds the limit", async () => {
    const fetchFn = vi.fn();
    const client = new OsrmClient({ fetchFn, maxNodes: 3 });
    const coords = [
      { lat: 0, lng: 0 },
      { lat: 0, lng: 1 },
      { lat: 0, lng: 2 },
      { lat: 0, lng: 3 },
    ];
    const err = await client.fetchTable(coords).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("oversize");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns an empty matrix for zero coordinates without fetching", async () => {
    const fetchFn = vi.fn();
    const client = new OsrmClient({ fetchFn });
    expect(await client.fetchTable([])).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("formats coordinates in fixed-point notation (never exponent form like 5e-7)", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse({ durations: [[0, 0], [0, 0]] }));
    const client = new OsrmClient({ fetchFn });
    await client.fetchTable([
      { lat: 0.0000012, lng: -0.0000001 },
      { lat: 1e-7, lng: 12.3456789 },
    ]);
    const url = fetchFn.mock.calls[0]![0] as string;
    expect(url).not.toMatch(/e-/);
    expect(url).toContain("/table/v1/foot/0,0.000001;12.345679,0?");
  });

  it("passes an abort signal and maps a timeout to a typed network error", async () => {
    const fetchFn = vi.fn().mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const client = new OsrmClient({ fetchFn, timeoutMs: 20 });
    const err = await client.fetchTable([{ lat: 0, lng: 0 }]).catch((e: unknown) => e);
    expect(fetchFn.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
    expect(err).toBeInstanceOf(OsrmError);
    expect((err as OsrmError).kind).toBe("network");
  });

  it("deduplicates concurrent in-flight /table requests sharing fetchFn and isolates distinct fetchFns", async () => {
    let resolveFetch!: (res: Response) => void;
    const fetchShared = vi.fn().mockImplementation(
      () => new Promise<Response>((resolve) => (resolveFetch = resolve)),
    );
    const fetchOther = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ durations: [[0, 60], [60, 0]] })));

    const coords = [
      { lat: 35.68, lng: 139.76 },
      { lat: 35.71, lng: 139.79 },
    ];
    const clientA = new OsrmClient({ fetchFn: fetchShared });
    const clientB = new OsrmClient({ fetchFn: fetchShared });
    const clientOther = new OsrmClient({ fetchFn: fetchOther });

    const pA = clientA.fetchTable(coords);
    const pB = clientB.fetchTable(coords);
    const otherMatrix = await clientOther.fetchTable(coords);

    expect(fetchShared).toHaveBeenCalledTimes(1);
    expect(fetchOther).toHaveBeenCalledTimes(1);
    expect(otherMatrix).toEqual([[0, 1], [1, 0]]);

    resolveFetch(jsonResponse({ durations: secondsMatrix }));
    const [mA, mB] = await Promise.all([pA, pB]);
    expect(mA).toEqual([[0, 10], [15, 0]]);
    expect(mB).toEqual(mA);

    // After settlement, a subsequent call issues a new fetch.
    fetchShared.mockImplementationOnce(() => Promise.resolve(jsonResponse({ durations: secondsMatrix })));
    await clientA.fetchTable(coords);
    expect(fetchShared).toHaveBeenCalledTimes(2);
  });
});

describe("OsrmClient.fetchRoute", () => {
  it("formats coordinates in fixed-point notation", async () => {
    const fetchFn = vi.fn().mockImplementation(() =>
      jsonResponse({ code: "Ok", routes: [{ geometry: { coordinates: [[0, 0]] } }] }),
    );
    const client = new OsrmClient({ fetchFn });
    await client.fetchRoute([
      { lat: 0.0000012, lng: 1 },
      { lat: 2, lng: 3 },
    ]);
    const url = fetchFn.mock.calls[0]![0] as string;
    expect(url).not.toMatch(/e-/);
    expect(url).toContain("/route/v1/foot/1,0.000001;3,2?");
  });

  it("returns null (not a hang) when the request times out", async () => {
    const fetchFn = vi.fn().mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const client = new OsrmClient({ fetchFn, timeoutMs: 20 });
    const res = await client.fetchRoute([
      { lat: 0, lng: 0 },
      { lat: 1, lng: 1 },
    ]);
    expect(res).toBeNull();
    expect(fetchFn.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
