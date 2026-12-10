import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryGeoCache,
  PhotonClient,
  quantizeSearchBias,
  type GeoCache,
  type GeoResult,
} from "./index";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

const photonPayload = {
  features: [
    {
      type: "Feature",
      geometry: { coordinates: [139.7967, 35.7148] },
      properties: {
        osm_id: 123,
        osm_type: "W",
        name: "Sensō-ji",
        city: "Tokyo",
        country: "Japan",
        street: "Marszałkowska",
        housenumber: "12",
      },
    },
    {
      type: "Feature",
      geometry: { coordinates: [0, 0] },
      properties: { country: "Nowhere" }, // no name → filtered out
    },
  ],
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("PhotonClient", () => {
  it("debounces bursts into a single request", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 300 });
    const p1 = client.search("sensoji");
    const p2 = client.search("sensoji");
    const p3 = client.search("sensoji");
    vi.advanceTimersByTime(400);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r1).toHaveLength(1);
    expect(r1[0]!.name).toBe("Sensō-ji");
    expect(r1[0]!.street).toBe("Marszałkowska 12");
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
  });

  it("caches results so repeated queries do not hit the network", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });
    const first = client.search("sensoji");
    vi.advanceTimersByTime(10);
    const awaitedFirst = await first;
    const second = await client.search("sensoji"); // cache hit, no debounce wait needed
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second).toEqual(awaitedFirst);
    expect(awaitedFirst).toHaveLength(1);
  });

  it("uses a provided cache implementation", async () => {
    class Recorder implements GeoCache {
      store = new Map<string, unknown>();
      get(key: string): GeoResult[] | undefined {
        return this.store.get(key) as GeoResult[] | undefined;
      }
      set(key: string, v: GeoResult[]) {
        this.store.set(key, v);
      }
    }
    const cache = new Recorder();
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, cache, debounceMs: 0 });
    const first = client.search("sensoji");
    vi.advanceTimersByTime(10);
    await first;
    expect(cache.store.size).toBe(1);
    expect(cache.get("en:10:sensoji")).toHaveLength(1);
    expect(new MemoryGeoCache() instanceof MemoryGeoCache).toBe(true);
  });

  it("only fetches the latest query of a burst; superseded searches settle with its result", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 300 });
    const p1 = client.search("sen");
    const p2 = client.search("sens");
    const p3 = client.search("sensoji");
    vi.advanceTimersByTime(400);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![0]).toContain("q=sensoji");
    expect(r3).toHaveLength(1);
    expect(r1).toEqual(r3);
    expect(r2).toEqual(r3);
  });

  it("superseded searches reject together with the latest one when it fails", async () => {
    const fetchFn = vi.fn().mockImplementation(() => new Response("", { status: 500 }));
    const client = new PhotonClient({ fetchFn, debounceMs: 300 });
    const p1 = client.search("sen").catch((e: unknown) => e);
    const p2 = client.search("sensoji").catch((e: unknown) => e);
    vi.advanceTimersByTime(400);
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(e1).toBeInstanceOf(Error);
    expect(e2).toBe(e1);
  });

  it("normalizes case and surrounding whitespace in cache keys", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });
    const first = client.search("sensoji");
    vi.advanceTimersByTime(10);
    const r1 = await first;
    const r2 = await client.search("  SENSOJI  ");
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r2).toEqual(r1);
  });

  it("evicts least-recently-used entries when MemoryGeoCache exceeds maxEntries", () => {
    const cache = new MemoryGeoCache(2);
    const item = (id: string): GeoResult[] => [{ id, name: id, lat: 0, lng: 0 }];
    cache.set("a", item("a"));
    cache.set("b", item("b"));
    // Refresh "a" so "b" is now least recently used.
    expect(cache.get("a")).toEqual(item("a"));
    cache.set("c", item("c"));
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toEqual(item("a"));
    expect(cache.get("c")).toEqual(item("c"));
  });

  it("passes an AbortSignal timeout to fetchFn", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0, timeoutMs: 2_500 });
    const p = client.search("tokyo");
    vi.advanceTimersByTime(10);
    await p;
    expect(fetchFn.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("preserves exact URL and cache key when bias is omitted or invalid", async () => {
    class Recorder implements GeoCache {
      store = new Map<string, GeoResult[]>();
      get(key: string) {
        return this.store.get(key);
      }
      set(key: string, v: GeoResult[]) {
        this.store.set(key, v);
      }
    }
    const cache = new Recorder();
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, cache, debounceMs: 0 });

    const p1 = client.search("sensoji");
    vi.advanceTimersByTime(10);
    await p1;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]![0]).toBe("https://photon.komoot.io/api?q=sensoji&lang=en&limit=10");
    expect(cache.store.has("en:10:sensoji")).toBe(true);

    // Invalid (non-finite) bias falls back to the exact same unbiased cache key.
    await client.search("sensoji", 10, { lat: Number.NaN, lng: 0, zoom: 12 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("sends lat, lon, zoom, and location_bias_scale URL parameters when bias is provided", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });
    const p = client.search("big", 10, {
      lat: 51.5074,
      lng: -0.1278,
      zoom: 12.4,
      locationBiasScale: 0.256,
    });
    vi.advanceTimersByTime(10);
    await p;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const url = String(fetchFn.mock.calls[0]![0]);
    expect(url).toBe(
      "https://photon.komoot.io/api?q=big&lang=en&limit=10&lat=51.51&lon=-0.13&zoom=12&location_bias_scale=0.26",
    );
  });

  it("clamps zoom to [6, 15] and locationBiasScale to [0, 1]", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });

    const low = client.search("cafe", 10, { lat: 51.5, lng: -0.12, zoom: 2, locationBiasScale: -0.5 });
    vi.advanceTimersByTime(10);
    await low;
    expect(String(fetchFn.mock.calls[0]![0])).toContain("&lat=51.5&lon=-0.12&zoom=6&location_bias_scale=0");

    const high = client.search("cafe", 10, { lat: 51.5, lng: -0.12, zoom: 20, locationBiasScale: 1.8 });
    vi.advanceTimersByTime(10);
    await high;
    expect(String(fetchFn.mock.calls[1]![0])).toContain("&lat=51.5&lon=-0.12&zoom=15&location_bias_scale=1");

    // Re-querying with zoom 6 hits the same cache entry as zoom 2 (clamped to 6).
    await client.search("cafe", 10, { lat: 51.5, lng: -0.12, zoom: 6, locationBiasScale: 0 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("hits cache across small map pans via 2-decimal coordinate quantization", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });

    const p1 = client.search("big", 10, { lat: 51.501, lng: -0.121, zoom: 12.1 });
    vi.advanceTimersByTime(10);
    const r1 = await p1;

    // Slight pan within the same 0.01-degree cell and same rounded zoom -> immediate cache hit.
    const r2 = await client.search("big", 10, { lat: 51.504, lng: -0.124, zoom: 12.4 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(r2).toEqual(r1);
  });

  it("keeps separate cache entries for different cities for the same query", async () => {
    const londonPayload = {
      features: [
        {
          type: "Feature",
          geometry: { coordinates: [-0.1246, 51.5007] },
          properties: { osm_id: 1, osm_type: "W", name: "Big Ben", city: "London", country: "United Kingdom" },
        },
      ],
    };
    const tokyoPayload = {
      features: [
        {
          type: "Feature",
          geometry: { coordinates: [139.7945, 35.6298] },
          properties: { osm_id: 2, osm_type: "W", name: "Tokyo Big Sight", city: "Tokyo", country: "Japan" },
        },
      ],
    };
    const fetchFn = vi.fn().mockImplementation((url: string) => {
      return url.includes("lat=51.5") ? jsonResponse(londonPayload) : jsonResponse(tokyoPayload);
    });
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });

    const pLondon = client.search("big", 10, { lat: 51.501, lng: -0.125, zoom: 12 });
    vi.advanceTimersByTime(10);
    const londonResults = await pLondon;

    const pTokyo = client.search("big", 10, { lat: 35.63, lng: 139.79, zoom: 12 });
    vi.advanceTimersByTime(10);
    const tokyoResults = await pTokyo;

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(londonResults[0]!.name).toBe("Big Ben");
    expect(tokyoResults[0]!.name).toBe("Tokyo Big Sight");

    // Returning to London hits cache with London's result.
    const londonAgain = await client.search("big", 10, { lat: 51.502, lng: -0.126, zoom: 12 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(londonAgain[0]!.name).toBe("Big Ben");
  });

  it("preserves queries containing colons and @ symbols with and without bias", async () => {
    const fetchFn = vi.fn().mockImplementation(() => jsonResponse(photonPayload));
    const client = new PhotonClient({ fetchFn, debounceMs: 0 });

    const p1 = client.search("cafe:1@plaza", 10);
    vi.advanceTimersByTime(10);
    await p1;
    expect(String(fetchFn.mock.calls[0]![0])).toBe(
      `https://photon.komoot.io/api?q=${encodeURIComponent("cafe:1@plaza")}&lang=en&limit=10`,
    );

    const p2 = client.search("cafe:1@plaza", 10, { lat: 48.8566, lng: 2.3522, zoom: 13 });
    vi.advanceTimersByTime(10);
    await p2;
    expect(String(fetchFn.mock.calls[1]![0])).toBe(
      `https://photon.komoot.io/api?q=${encodeURIComponent("cafe:1@plaza")}&lang=en&limit=10&lat=48.86&lon=2.35&zoom=13`,
    );
  });
});

describe("quantizeSearchBias", () => {
  it("returns undefined for missing or non-finite coordinates", () => {
    expect(quantizeSearchBias(undefined)).toBeUndefined();
    expect(quantizeSearchBias({ lat: Number.NaN, lng: 10 })).toBeUndefined();
    expect(quantizeSearchBias({ lat: 10, lng: Number.POSITIVE_INFINITY })).toBeUndefined();
  });

  it("quantizes coordinates to 2 decimals without -0 and omits non-finite optional fields", () => {
    expect(quantizeSearchBias({ lat: -0.001, lng: -0.004, zoom: Number.NaN, locationBiasScale: Number.NaN })).toEqual({
      lat: 0,
      lng: 0,
    });
    const q = quantizeSearchBias({ lat: -0.001, lng: -0.004 })!;
    expect(Object.is(q.lat, -0)).toBe(false);
    expect(Object.is(q.lng, -0)).toBe(false);
  });
});
