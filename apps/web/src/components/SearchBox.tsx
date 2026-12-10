import { memo, useEffect, useRef, useState } from "react";
import {
  MemoryGeoCache,
  PhotonClient,
  quantizeSearchBias,
  type GeoResult,
  type PhotonSearchBias,
} from "@app/geo";
import { newPlaceId, type Trip } from "@app/domain";
import { useStore, type MapViewport } from "../store";
import { PHOTON_CONTACT } from "../photonContact";

const photon = new PhotonClient({
  cache: new MemoryGeoCache(),
  debounceMs: 0,
  appName: "travel-planner",
  contactEmail: PHOTON_CONTACT,
});

const DEBOUNCE_MS = 300;

/** A superseded/cancelled geocoding request — not a real failure, so it's
 *  ignored silently rather than shown as "Search failed". */
export function isAbortError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "AbortError";
}

const DEFAULT_FALLBACK_ZOOM = 12;

/**
 * Resolve location-bias coordinates for geocoding search:
 * 1. Live map viewport center + zoom when available.
 * 2. Active day's base hotel (start, then end), else Day 1's base hotel.
 * 3. Mean coordinates of the trip's places.
 * 4. Undefined when there is no map viewport and no trip coordinates.
 */
export function resolveSearchBias(
  mapViewport: MapViewport | null,
  trip: Trip | null,
  activeDayId: string | null = null,
): PhotonSearchBias | undefined {
  if (mapViewport && Number.isFinite(mapViewport.lat) && Number.isFinite(mapViewport.lng)) {
    return {
      lat: mapViewport.lat,
      lng: mapViewport.lng,
      ...(Number.isFinite(mapViewport.zoom) ? { zoom: mapViewport.zoom } : {}),
    };
  }
  if (!trip) return undefined;

  const byId = new Map(trip.places.map((p) => [p.id, p]));
  const finitePlace = (id: string | undefined) => {
    if (!id) return undefined;
    const p = byId.get(id);
    return p && Number.isFinite(p.lat) && Number.isFinite(p.lng) ? p : undefined;
  };

  if (activeDayId) {
    const activeDay = trip.days.find((d) => d.id === activeDayId);
    const activeBase = finitePlace(activeDay?.baseStartId) ?? finitePlace(activeDay?.baseEndId);
    if (activeBase) {
      return { lat: activeBase.lat, lng: activeBase.lng, zoom: DEFAULT_FALLBACK_ZOOM };
    }
  }

  const firstDay = trip.days[0];
  const firstBase = finitePlace(firstDay?.baseStartId) ?? finitePlace(firstDay?.baseEndId);
  if (firstBase) {
    return { lat: firstBase.lat, lng: firstBase.lng, zoom: DEFAULT_FALLBACK_ZOOM };
  }

  let sumLat = 0;
  let sumLng = 0;
  let count = 0;
  for (const p of trip.places) {
    if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
      sumLat += p.lat;
      sumLng += p.lng;
      count++;
    }
  }
  if (count > 0) {
    return { lat: sumLat / count, lng: sumLng / count, zoom: DEFAULT_FALLBACK_ZOOM };
  }
  return undefined;
}

/** Stable quantized key so active searches only re-run when bias materially changes. */
export function searchBiasKey(bias?: PhotonSearchBias): string {
  const q = quantizeSearchBias(bias);
  if (!q) return "";
  return `${q.lat.toFixed(2)},${q.lng.toFixed(2)}${q.zoom !== undefined ? `,z${q.zoom}` : ""}${q.locationBiasScale !== undefined ? `,s${q.locationBiasScale}` : ""}`;
}

function SearchIcon() {
  return (
    <svg
      className="search-input-icon"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );
}

/**
 * Debounced, cached geocoding search that adds places (task 7.3).
 * The query itself is debounced here so typing produces a single trailing
 * request per pause; PhotonClient uses `debounceMs: 0` to avoid double delay.
 * `onAdded` fires with the new place's id after a result is added (the phone
 * Add place page uses it to move on to editing the place).
 */
export const SearchBox = memo(function SearchBox({
  autoFocus,
  onAdded,
}: { autoFocus?: boolean; onAdded?(placeId: string): void } = {}) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [results, setResults] = useState<GeoResult[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addPlace = useStore((s) => s.addPlace);
  const mapViewport = useStore((s) => s.mapViewport);
  const currentTripId = useStore((s) => s.currentTrip?.id ?? null);
  const focusDayId = useStore((s) => s.focusDayId);
  const bias = resolveSearchBias(
    mapViewport,
    mapViewport || !currentTripId ? null : useStore.getState().currentTrip,
    focusDayId,
  );
  const biasRef = useRef(bias);
  biasRef.current = bias;
  const activeBiasKey = debounced.length >= 3 ? searchBiasKey(bias) : "";
  const seq = useRef(0);

  // Debounce the raw query: only the final value after the pause proceeds.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    if (debounced.length < 3) {
      // Invalidate any in-flight request so its late response can't
      // repopulate results under a now-short/empty box.
      seq.current++;
      setResults([]);
      setError(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(null);
    const mySeq = ++seq.current;
    photon
      .search(debounced, 10, biasRef.current)
      .then((r) => {
        if (seq.current === mySeq) setResults(r);
      })
      .catch((e: unknown) => {
        if (isAbortError(e)) return;
        if (seq.current === mySeq) {
          setResults([]);
          setError("Search failed — check your connection and try again.");
        }
      })
      .finally(() => {
        if (seq.current === mySeq) setBusy(false);
      });
  }, [debounced, activeBiasKey]);

  // Drop any in-flight response on unmount.
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );

  function add(result: GeoResult) {
    const id = newPlaceId();
    addPlace({
      id,
      name: result.name,
      lat: +result.lat.toFixed(6),
      lng: +result.lng.toFixed(6),
      category: "other",
      dwellMin: 60,
      priority: 2,
      osmId: result.osmId,
      notes: [result.street, result.city, result.country].filter(Boolean).join(", "),
    });
    seq.current++;
    setQuery("");
    // Reset the debounced value too, or "No results found." flashes for
    // the debounce window after the results are cleared.
    setDebounced("");
    setResults([]);
    setError(null);
    setBusy(false);
    onAdded?.(id);
  }

  function clearSearch() {
    seq.current++;
    setBusy(false);
    setQuery("");
    setDebounced("");
    setResults([]);
    setError(null);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape") {
      clearSearch();
    }
  }

  const hasDropdown = Boolean(
    error ||
      results.length > 0 ||
      (debounced.length >= 3 && (busy || results.length === 0)),
  );

  return (
    <div className="search-box">
      <div className="search-input-wrap">
        <SearchIcon />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search a place to add…"
          autoFocus={autoFocus}
          aria-label="Geocoding search"
        />
        {query && (
          <button
            type="button"
            className="search-clear-btn"
            onClick={clearSearch}
            aria-label="Clear search"
          >
            ×
          </button>
        )}
      </div>
      {hasDropdown && (
        <div className="search-dropdown">
          {error && (
            <div className="search-error" role="alert">
              {error}
            </div>
          )}
          {busy && results.length === 0 && (
            <div className="search-feedback">Searching…</div>
          )}
          {results.length > 0 && (
            <ul className="search-results" role="listbox">
              {results.map((r) => (
                <li key={r.id} role="option">
                  <button
                    type="button"
                    className="search-result-item"
                    onClick={() => add(r)}
                  >
                    <span className="search-result-name">{r.name}</span>
                    <span className="search-result-meta">
                      {[r.street, r.city, r.country].filter(Boolean).join(", ")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {debounced.length >= 3 && !busy && !error && results.length === 0 && (
            <div className="search-feedback">No results found.</div>
          )}
        </div>
      )}
    </div>
  );
});
