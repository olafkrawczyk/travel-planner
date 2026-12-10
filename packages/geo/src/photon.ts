/**
 * Photon (komoot) geocoding client.
 * Usage-policy hygiene: debounced requests, a pluggable result cache,
 * identifying headers where the environment allows them, typed results.
 */

export interface GeoResult {
  id: string;
  name: string;
  country?: string;
  city?: string;
  /** Street + house number, e.g. "ul. Marszałkowska 12" — lets the UI disambiguate same-named results in the same city. */
  street?: string;
  lat: number;
  lng: number;
  osmId?: string;
}

export interface PhotonSearchBias {
  lat: number;
  lng: number;
  /** Web-map zoom level (clamped to [6, 15] for balanced city/neighborhood biasing). */
  zoom?: number;
  /** Optional Photon location_bias_scale (0..1; lower = stronger proximity weight). */
  locationBiasScale?: number;
}

/**
 * Normalize and quantize a location-bias hint for Photon queries.
 * Coordinates snap to 2 decimal places (~1.1 km grid) so small pans share cache entries.
 */
export function quantizeSearchBias(bias?: PhotonSearchBias): PhotonSearchBias | undefined {
  if (!bias || !Number.isFinite(bias.lat) || !Number.isFinite(bias.lng)) {
    return undefined;
  }
  const rawLat = +bias.lat.toFixed(2);
  const rawLng = +bias.lng.toFixed(2);
  const result: PhotonSearchBias = {
    lat: rawLat === 0 ? 0 : rawLat,
    lng: rawLng === 0 ? 0 : rawLng,
  };
  if (bias.zoom !== undefined && Number.isFinite(bias.zoom)) {
    result.zoom = Math.max(6, Math.min(15, Math.round(bias.zoom)));
  }
  if (bias.locationBiasScale !== undefined && Number.isFinite(bias.locationBiasScale)) {
    const clamped = Math.max(0, Math.min(1, bias.locationBiasScale));
    const rounded = +clamped.toFixed(2);
    result.locationBiasScale = rounded === 0 ? 0 : rounded;
  }
  return result;
}

export interface GeoCache {
  get(key: string): GeoResult[] | undefined | Promise<GeoResult[] | undefined>;
  set(key: string, value: GeoResult[]): void | Promise<void>;
}

/** Bounded in-memory LRU cache used when no persistent cache is supplied. */
export class MemoryGeoCache implements GeoCache {
  private map = new Map<string, GeoResult[]>();
  private maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string): GeoResult[] | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    // Refresh LRU position.
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: GeoResult[]): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
}

export interface PhotonClientOptions {
  /** Base URL override (e.g. self-hosted Photon). Defaults to the public instance. */
  baseUrl?: string;
  cache?: GeoCache;
  /** Debounce window in ms (default 300). */
  debounceMs?: number;
  /** Per-request timeout in ms (default 10000). */
  timeoutMs?: number;
  /** Identifying app name sent as User-Agent/From where the environment allows. */
  appName?: string;
  contactEmail?: string;
  /** Language bias for results. */
  lang?: string;
  fetchFn?: typeof fetch;
}

const DEFAULT_BASE = "https://photon.komoot.io";
const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_TIMEOUT_MS = 10_000;

interface PhotonFeature {
  geometry: { coordinates: [number, number] };
  properties: {
    osm_id?: number;
    osm_type?: string;
    name?: string;
    country?: string;
    city?: string;
    countrycode?: string;
    street?: string;
    housenumber?: string;
  };
  type?: string;
}

function toResults(json: { features?: PhotonFeature[] }): GeoResult[] {
  return (json.features ?? [])
    .filter((f) => f.geometry?.coordinates && f.properties?.name)
    .map((f, i) => ({
      id: `${f.properties.osm_type ?? "n"}${f.properties.osm_id ?? i}`,
      name: f.properties.name!,
      country: f.properties.country ?? f.properties.countrycode,
      city: f.properties.city,
      street: [f.properties.street, f.properties.housenumber].filter(Boolean).join(" ") || undefined,
      lat: f.geometry.coordinates[1],
      lng: f.geometry.coordinates[0],
      osmId: f.properties.osm_id ? `${f.properties.osm_type ?? "n"}/${f.properties.osm_id}` : undefined,
    }));
}

export class PhotonClient {
  private cache: GeoCache;
  private baseUrl: string;
  private debounceMs: number;
  private timeoutMs: number;
  private lang: string;
  private fetchFn: typeof fetch;
  private appName: string;
  private contactEmail?: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: {
    cacheKey: string;
    query: string;
    limit: number;
    bias?: PhotonSearchBias;
    resolve: (r: GeoResult[]) => void;
    reject: (e: unknown) => void;
  }[] = [];

  constructor(opts: PhotonClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE;
    this.cache = opts.cache ?? new MemoryGeoCache();
    this.debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.lang = opts.lang ?? "en";
    this.appName = opts.appName ?? "travel-planner";
    this.contactEmail = opts.contactEmail;
    this.fetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  }

  /** Debounced search: resolves with cached results immediately when available. */
  search(query: string, limit = 10, bias?: PhotonSearchBias): Promise<GeoResult[]> {
    const normalized = query.trim().toLowerCase();
    const normBias = quantizeSearchBias(bias);
    const biasSuffix = normBias
      ? `@${normBias.lat.toFixed(2)},${normBias.lng.toFixed(2)}${normBias.zoom !== undefined ? `,z${normBias.zoom}` : ""}${normBias.locationBiasScale !== undefined ? `,s${normBias.locationBiasScale}` : ""}`
      : "";
    const key = `${this.lang}:${limit}:${normalized}${biasSuffix}`;
    const cached = this.cache.get(key);
    if (Array.isArray(cached)) return Promise.resolve(cached);
    if (cached) {
      // Async cache: honour its promise before enqueueing a network request.
      return Promise.resolve(cached).then((awaited) => awaited ?? this.enqueue(key, normalized, limit, normBias));
    }
    return this.enqueue(key, normalized, limit, normBias);
  }

  /**
   * Install/reset the debounce timer and register this query. When the timer
   * fires only the LATEST query of the burst is fetched (type-ahead: earlier
   * keystrokes are superseded). Superseded searches settle with the latest
   * query's outcome rather than rejecting with an AbortError, so a caller that
   * doesn't guard against stale responses never surfaces a spurious error
   * (SearchBox already ignores stale results via its own sequence counter).
   */
  private enqueue(
    cacheKey: string,
    query: string,
    limit: number,
    bias?: PhotonSearchBias,
  ): Promise<GeoResult[]> {
    return new Promise((resolve, reject) => {
      this.pending.push({ cacheKey, query, limit, bias, resolve, reject });
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        const batch = this.pending.splice(0);
        this.timer = null;
        const latest = batch[batch.length - 1];
        if (!latest) return;
        const f = this.fetchNow(latest.cacheKey, latest.query, latest.limit, latest.bias);
        for (const p of batch) f.then(p.resolve, p.reject);
      }, this.debounceMs);
    });
  }

  /** Immediate (non-debounced) fetch. */
  private async fetchNow(
    cacheKey: string,
    query: string,
    limit: number,
    bias?: PhotonSearchBias,
  ): Promise<GeoResult[]> {
    let url = `${this.baseUrl}/api?q=${encodeURIComponent(query)}&lang=${this.lang}&limit=${limit}`;
    if (bias) {
      url += `&lat=${bias.lat}&lon=${bias.lng}`;
      if (bias.zoom !== undefined) url += `&zoom=${bias.zoom}`;
      if (bias.locationBiasScale !== undefined) url += `&location_bias_scale=${bias.locationBiasScale}`;
    }
    const headers: Record<string, string> = {};
    // Identifying headers where the environment allows setting them.
    if (this.contactEmail) headers["From"] = this.contactEmail;
    try {
      headers["User-Agent"] = `${this.appName}/0.1 (${this.contactEmail ?? "local app"})`;
    } catch {
      /* browsers ignore UA overrides; servers/CLI honour them */
    }
    const res = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`Photon search failed: ${res.status}`);
    const results = toResults(await res.json());
    this.cache.set(cacheKey, results);
    return results;
  }
}
