import { produce } from "immer";
import { create } from "zustand";
import {
  type Appointment,
  type Category,
  type Itinerary,
  type Place,
  type Trip,
  type CarRental,
  newPlaceId,
  newRentalId,
  newTripId,
  parseTrip,
  schemaVersion,
  tryParseHHMM,
} from "@app/domain";
import { LocalRepository, DexieMatrixCache, matrixCacheKey, type MatrixCache } from "@app/storage";
import { MemoryGeoCache, PhotonClient, OsrmClient, OverpassClient } from "@app/geo";
import { apiMatrixCoords, type Edit, type SuggestedBase } from "@app/solver";
import { applyAutoCluster } from "./clustering";
import { solverClient, type SolveRequest } from "./worker/solverClient";
import { bridgeLog } from "./worker/log";
import {
  dateRange,
  emptyTrip,
  MAX_TRIP_DAYS,
  multiHotelSampleTrip,
  sampleTrip,
  validateTripLength,
  type AnySampleData,
} from "./tripFactory";
import { staysFor, validateStays, withHotel, type Stay } from "./stays";
import { validateRental } from "./rentals";
import { onlyVisitedChanged } from "./visited";
import { shareTrip, shareUrl } from "./share";
import { ApiError, NetworkError, createShareApi } from "./sync/api";
import { SYNC_NOTICES, TripSync, type SyncStatus } from "./sync/tripSync";
import { PHOTON_CONTACT } from "./photonContact";

export { dateRange, MAX_TRIP_DAYS };
export { staysFor, validateStays } from "./stays";
export type { Stay } from "./stays";


/** Home-base marker colour — visually distinct from every day colour. */
export const BASE_MARKER_COLOR = "var(--marker-base)";

/** Day-identity colour for the map (markers + route lines) and any other
 *  per-day accent, e.g. the stays coverage bar. Wraps at 12 so trips longer
 *  than the palette still get a (repeating) colour rather than falling back
 *  to grey. `dayIndex` is 0-based, matching `Itinerary.days` indices. */
export function dayColor(dayIndex: number): string {
  const n = (((dayIndex % 12) + 12) % 12) + 1;
  return `var(--day-${n})`;
}

/** Hidden dev-panel feature flags (design decision 9). */
export interface Flags {
  solverStrategy: "routeFirst" | "clusterFirst";
  walkSpeedKmh: number;
  walkMaxKm: number;
  transitSpeedKmh: number;
  transitOverheadMin: number;
  regionalSpeedKmh: number;
  regionalOverheadMin: number;
  detourFactor: number;
  initialBudgetMs: number;
  editBudgetMs: number;
  /**
   * OSRM base URL for the routing-API travel matrix; empty = disabled (the
   * heuristic is then the sole source of truth for every leg).
   *
   * Defaults to disabled. The public demo server
   * (https://router.project-osrm.org) only actually hosts the car/driving
   * profile and silently ignores the profile segment of the request URL —
   * it returns identical durations for `/table/v1/foot/...`,
   * `/table/v1/driving/...` and `/table/v1/walking/...`. This app always
   * requests "foot", so pointing at that demo server means every "walking"
   * time it reports is secretly a driving time — measured live against a
   * ~78 km real-world leg that came back as a 91-minute "walk" (car-accurate,
   * ~21 hours wrong for a pedestrian). Point this at a server you control
   * that genuinely serves the foot profile before enabling it; a plausibility
   * guard in `@app/solver`'s matrix builder rejects individual legs an
   * enabled server reports at an impossible walking speed, but that is a
   * safety net for a misconfigured/partially-honest server, not a reason to
   * default to one already known not to serve the requested profile.
   */
  osrmBaseUrl: string;
  /** Max nodes per OSRM /table request (public demo limit). */
  osrmMaxNodes: number;
  /** Overpass API base URL for OSM tag lookups (opening-hours prefill). */
  overpassBaseUrl: string;
  /** Auto-fetch opening hours from OSM after adding a place via search. */
  autoFetchOpeningHours: boolean;
}

const defaultFlags: Flags = {
  solverStrategy: "routeFirst",
  walkSpeedKmh: 4.5,
  walkMaxKm: 1.5,
  transitSpeedKmh: 18,
  transitOverheadMin: 12,
  regionalSpeedKmh: 80,
  regionalOverheadMin: 30,
  detourFactor: 1.3,
  initialBudgetMs: 10000,
  editBudgetMs: 5000,
  // Disabled by default — see the `osrmBaseUrl` doc comment above: the
  // public demo server does not actually serve the "foot" profile this app
  // requests, so it is not a safe default source of truth for a pedestrian
  // planner. The heuristic is the documented default; the API is opt-in.
  osrmBaseUrl: "",
  osrmMaxNodes: 100,
  overpassBaseUrl: "https://overpass-api.de",
  autoFetchOpeningHours: true,
};

/** One queued toast (P1 #5, additive). See `StoreState.toasts`. */
export interface ToastEntry {
  id: number;
  message: string;
  kind: "info" | "error";
}

/** Live map viewport center and zoom (UI-only, published on map load / moveend). */
export interface MapViewport {
  lat: number;
  lng: number;
  zoom: number;
}

export interface StoreState {
  repo: LocalRepository;
  trips: Trip[];
  currentTrip: Trip | null;
  /** Storage-row revision `currentTrip` was last loaded/saved at (release
   *  audit item 3, cross-tab write conflicts) — null when there is no
   *  current trip, or it hasn't round-tripped through storage yet. A
   *  storage-level bookkeeping concern, deliberately not part of the `Trip`
   *  domain object; see `packages/storage`'s `TripRepository.put`. */
  currentTripRev: number | null;
  itinerary: Itinerary | null;
  solving: boolean;
  past: Trip[];
  future: Trip[];
  hoveredPlaceId: string | null;
  /** Place id whose editor is open, or "new" for map-click creation. */
  editingPlaceId: string | null;
  pendingCoords: { lat: number; lng: number } | null;
  /** Day ids hidden on the map via the timeline eye toggle (UI-only). */
  hiddenDays: Set<string>;
  /** Whether hotel (base) markers are shown on the map (UI-only, default true). */
  showBases: boolean;
  /** Day whose route the map should focus/fit next (UI-only, cleared after use). */
  focusDayId: string | null;
  /** Autosave indicator state; `savedAt` is the ISO timestamp of the last save.
   *  `"error"` means the most recent write to storage failed — the trip in
   *  memory is NOT persisted and stays that way until a later save succeeds
   *  (it does not time out back to `"idle"` on its own, unlike `"saved"`). */
  saveState: "idle" | "saving" | "saved" | "error";
  savedAt: string | null;
  /** Underlying error message from the last failed save, or null. Shown in
   *  the save-status indicator's `title` — see `saveState`. */
  saveError: string | null;
  flags: Flags;
  devPanelOpen: boolean;
  importError: string | null;
  toast: string | null;
  /** Queued toast entries surfaced to the UI (P1 #5, additive): every write to
   *  `toast` above — from any existing call site, unchanged — is drained into
   *  this stack by a module-level subscription below, so no call site needed
   *  to change. `kind: "error"` entries persist until dismissed; `"info"`
   *  entries auto-dismiss. See ToastStack / LiveRegion components. */
  toasts: ToastEntry[];
  /** True once the trip has edits the current itinerary does not reflect
   *  (a deferred edit landed since the last solve started). Cleared whenever
   *  a solve starts, since that solve covers the trip as it stands then. */
  dirty: boolean;
  /** Count of deferred edits piled up since the itinerary went stale — purely
   *  informational, for the Regenerate button's label/title. */
  pendingChanges: number;
  /** Live-share sync state of the open trip; null when it isn't shared. */
  syncStatus: SyncStatus | null;
  /** Share id of the open trip, or null when it isn't shared. */
  currentShareId: string | null;
  /** Phone portrait: px of the map's bottom covered by the trip sheet, so
   *  fitted markers stay visible (UI-only; null = MapView's own padding). */
  mapBottomInsetPx: number | null;
  /** Phone landscape: px of the map's left covered by the side panel. */
  mapLeftInsetPx: number | null;
  /** Live map viewport center/zoom for location-biased geocoding search (UI-only). */
  mapViewport: MapViewport | null;
  setMapBottomInset(px: number | null): void;
  setMapLeftInset(px: number | null): void;
  setMapViewport(vp: MapViewport | null): void;

  init(): Promise<void>;
  createTrip(name: string, city: string, startDate: string, endDate: string): Promise<void>;
  /** Create + open a curated sample trip (persisted, solves on open). */
  loadSampleTrip(sample: AnySampleData): Promise<void>;
  openTrip(id: string): Promise<void>;
  closeTrip(): void;
  deleteTrip(id: string): Promise<void>;
  exportTripJson(id: string): Promise<string | null>;
  importTripJson(json: string): Promise<boolean>;
  /** Share a trip live (creates the server copy once, then reuses it) and
   *  copy its link. Falls back to the snapshot `#trip=` link when the server
   *  can't take it. Returns the toast text. */
  shareTripLive(id: string): Promise<string>;
  /** Open a `#share=<uuid>` link: the existing local copy, or import it. */
  openSharedLink(shareId: string): Promise<void>;
  /** Immer-mutate the current trip and persist. Live edits (see `LIVE_EDITS`)
   *  solve immediately, same as always; every other edit only marks the trip
   *  `dirty` — the user regenerates explicitly via `regenerate()`. */
  mutateTrip(recipe: (draft: Trip) => void, edit?: Partial<Edit> & { type: Edit["type"] }): void;
  /** Mark/unmark a place visited — undoable, persisted, but never dirties the itinerary. */
  toggleVisited(placeId: string): void;
  undo(): void;
  redo(): void;
  /** Run a full solve for the current trip and clear the dirty state.
   *  No-op with no current trip; safe to call while a solve is already in
   *  flight (`resolveCounter` supersedes it, as with any other solve). */
  regenerate(): void;
  setHovered(placeId: string | null): void;
  openPlaceEditor(placeId: string | null, coords?: { lat: number; lng: number }): void;
  toggleDayHidden(dayId: string): void;
  isolateDay(dayId: string): void;
  toggleShowBases(): void;
  focusDay(dayId: string): void;
  addPlace(place: Place): void;
  /** Force an unscheduled place into a day: persists Place.forceDayId and
   *  re-solves with the forceInsert edit (soft day budget relaxed; hard
   *  constraints still apply). */
  forceInsert(placeId: string, dayId: string): void;
  /** Raise an unscheduled place's priority to must; marks the trip dirty for
   *  the next full solve rather than solving immediately. */
  raisePriority(placeId: string): void;
  /** Rewrite the trip's stays: validates contiguous coverage from day 0, then
   *  writes each day's baseStartId/baseEndId per the stay semantics and marks
   *  the trip dirty. On a check-in day the wake-up base is the previous hotel
   *  and the sleep base the new one (travel day). Undo/redo via snapshots. */
  setStays(stays: Stay[]): void;
  /** Create a hotel place and assign it to stay `idx`, and write the stays
   *  back — one undoable mutation. Returns the new place id, or null when
   *  there is no current trip. When `location` is omitted, the hotel is
   *  created at the trip's current base location and stamped with the
   *  placeholder-location sentinel notes (`AUTO_HOTEL_NOTES` in
   *  StaysPanel.tsx / `hotelNeedsLocation`). When `location` is given (e.g.
   *  accepting a hotel-area recommendation — see `add-hotel-area-recommendation`),
   *  the hotel is created at that deliberate location instead and is NOT
   *  flagged as needing a location. */
  addHotelForStay(idx: number, name?: string, location?: { lat: number; lng: number }): string | null;
  /** Book a car rental for a date range within the trip. Validates against
   *  trip dates and existing rentals (no overlaps); on success the rental is
   *  stored on the trip and a FULL re-solve runs immediately (car
   *  availability changes the feasible solution space across all days — see
   *  design.md decision 4 in the mixed-commute-car-rental change). Returns
   *  the human-readable validation error, or null on success. */
  addCarRental(startDate: string, endDate: string): string | null;
  /** Change an existing rental's date range; same validation, persistence and
   *  full re-solve contract as `addCarRental`. */
  updateCarRental(id: string, startDate: string, endDate: string): string | null;
  /** Remove a car rental by id; triggers a full re-solve like the other
   *  rental edits. */
  deleteCarRental(id: string): void;
  /** Suggested bases verified via background shadow solves. */
  suggestedBases: SuggestedBase[];
  /** Dismiss one suggested base. */
  dismissSuggestedBase(id: string): void;
  /** Apply a suggested base to the trip. */
  applySuggestedBase(suggestion: SuggestedBase): void;
  updateFlags(partial: Partial<Flags>): void;
  toggleDevPanel(open?: boolean): void;
  setToast(message: string | null): void;
  /** Dismiss one queued toast (P1 #5, additive — see `toasts`). */
  dismissToast(id: number): void;
}

let resolveCounter = 0;

/** Persistent cache for OSRM travel matrices (main thread only — never the worker). */
const matrixCache: MatrixCache = new DexieMatrixCache();

/** Shared OverpassClient instances per base URL so repeated lookups hit its cache. */
const overpassClients = new Map<string, OverpassClient>();
function getOverpassClient(baseUrl: string): OverpassClient {
  const key = baseUrl.trim().replace(/\/+$/, "");
  let client = overpassClients.get(key);
  if (!client) {
    client = new OverpassClient({ baseUrl: key });
    overpassClients.set(key, client);
  }
  return client;
}

/** Non-debounced geocoder for one-shot lookups (trip creation). */
const creationGeo = new PhotonClient({
  cache: new MemoryGeoCache(),
  debounceMs: 0,
  appName: "travel-planner",
  contactEmail: PHOTON_CONTACT,
});

/**
 * Write `stays` onto `draft.days`' baseStartId/baseEndId/stayStart — the
 * per-day semantics shared by `setStays` and `addHotelForStay`. On a
 * check-in day the wake-up base is the previous hotel and the sleep base the
 * new one (travel day); `stayStart` is set explicitly on check-in days so two
 * consecutive stays sharing a hotel don't get merged back by `staysFor`.
 */
function applyStaysToDays(draft: Trip, stays: Stay[]): void {
  const nights = new Array<string>(draft.days.length);
  const checkIns = new Set(stays.map((s) => s.checkInDayIdx));
  for (const s of stays) {
    for (let k = 0; k < s.nights; k++) nights[s.checkInDayIdx + k] = s.hotelId;
  }
  for (let d = 0; d < draft.days.length; d++) {
    const day = draft.days[d]!;
    day.baseEndId = nights[d]!;
    day.baseStartId = d === 0 ? nights[0]! : nights[d - 1]!;
    if (checkIns.has(d)) day.stayStart = true;
    else delete day.stayStart;
  }
}

function applyFlagsToSettings(trip: Trip, flags: Flags): void {
  trip.settings.solverStrategy = flags.solverStrategy;
  trip.settings.walkSpeedKmh = flags.walkSpeedKmh;
  trip.settings.walkMaxKm = flags.walkMaxKm;
  trip.settings.transitSpeedKmh = flags.transitSpeedKmh;
  trip.settings.transitOverheadMin = flags.transitOverheadMin;
  trip.settings.regionalSpeedKmh = flags.regionalSpeedKmh;
  trip.settings.regionalOverheadMin = flags.regionalOverheadMin;
  trip.settings.detourFactor = flags.detourFactor;
}

/** The trip-settings-backed subset of `Flags`, read back from a trip — used
 *  to keep the dev panel's `flags` in sync when undo/redo restores a trip
 *  whose settings differ (bug #2). */
function flagsFromSettings(trip: Trip): Partial<Flags> {
  const s = trip.settings;
  return {
    solverStrategy: s.solverStrategy,
    walkSpeedKmh: s.walkSpeedKmh,
    walkMaxKm: s.walkMaxKm,
    transitSpeedKmh: s.transitSpeedKmh,
    transitOverheadMin: s.transitOverheadMin,
    regionalSpeedKmh: s.regionalSpeedKmh,
    regionalOverheadMin: s.regionalOverheadMin,
    detourFactor: s.detourFactor,
  };
}

/**
 * Record a drag (`dragToDay` edit) on the trip itself as `Place.forceDayId`,
 * so the drag is real trip state: undo/redo revert/restore it, it persists,
 * and later full solves keep the place on the chosen day (the same mechanism
 * the "couldn't fit" tray's force-insert uses). Skipped — leaving the recipe
 * a no-op — whenever the solver's own `resolve` would treat the drag as a
 * no-op anyway (locked source/target day, unknown day/place) or the place
 * can't legally live on that day (a hotel, or an appointment on another day).
 */
function recordDrag(draft: Trip, placeId: string, dayId: string, itinerary: Itinerary | null): void {
  const targetDay = draft.days.find((d) => d.id === dayId);
  if (!targetDay || targetDay.locked) return;
  const place = draft.places.find((p) => p.id === placeId);
  if (!place || place.category === "hotel") return;
  if (place.appointment && place.appointment.dayId !== dayId) return;
  const sourceDayId = itinerary?.days.find((d) => d.stops.some((st) => st.placeId === placeId))?.dayId;
  if (sourceDayId && draft.days.find((d) => d.id === sourceDayId)?.locked) return;
  if (place.forceDayId !== dayId) place.forceDayId = dayId;
}

/**
 * Toast queueing (P1 #5, reworked for bug #3): every state write that
 * carries a non-null `toast` — `setToast`, any internal `set({ toast })`, or
 * an external `useStore.setState({ toast })` — also appends a `ToastEntry`
 * to `toasts`, *in the same write*. This used to be a subscription that only
 * fired when `toast` changed value; since nothing ever resets `toast`, an
 * identical repeat message (a second "Link copied", the same validation
 * error twice) was silently dropped. `toast` itself still holds the last
 * message, exactly as before, for any reader/test that inspects it. Errors
 * are classified by message content and persist until dismissed; everything
 * else is "info" and auto-dismisses (see ToastStack).
 */
let toastSeq = 0;

/** Live-share copy fixed by the design spec. */
const SHARE_COPY = {
  created: "Link copied — anyone with it can edit",
  copied: "Link copied",
  remoteApplied: "Trip updated by a collaborator",
  expired: "This shared trip has expired or doesn't exist",
  unreachable: "Couldn't reach the server",
  fallbackPrefix: "Live sharing is unavailable right now — ",
} as const;

const shareApi = createShareApi();
/** Per-tab id so this tab ignores the server's echo of its own saves. */
const syncClientId = crypto.randomUUID();

async function copyLink(url: string, okMessage: string): Promise<string> {
  try {
    await navigator.clipboard.writeText(url);
    return okMessage;
  } catch {
    return `Could not copy the link — clipboard access was blocked. Link: ${url}`;
  }
}
function classifyToast(message: string): "info" | "error" {
  // "another tab" (release audit item 3): a cross-tab write-conflict notice
  // is important enough to persist until dismissed, same as any other error
  // here — a user mid-edit is unlikely to be staring at the toast stack
  // during its 4s auto-dismiss window.
  // Live-share notices that need action (expired link, reload, conflict,
  // unreachable server) persist too.
  return /\b(fail(ed)?|error|could not|couldn't|invalid|unavailable|another tab|expired|reload|someone else|too large)\b/i.test(message)
    ? "error"
    : "info";
}

export const useStore = create<StoreState>((rawSet, get, api) => {
  const set = ((partial: unknown, replace?: boolean) => {
    const resolved = (typeof partial === "function" ? (partial as (s: StoreState) => unknown)(get()) : partial) as
      | Partial<StoreState>
      | undefined;
    if (resolved && typeof resolved.toast === "string" && resolved.toast) {
      const entry: ToastEntry = { id: ++toastSeq, message: resolved.toast, kind: classifyToast(resolved.toast) };
      const base = resolved.toasts ?? get().toasts;
      (rawSet as (p: unknown, r?: boolean) => void)({ ...resolved, toasts: [...base, entry] }, replace);
      return;
    }
    (rawSet as (p: unknown, r?: boolean) => void)(resolved, replace);
  }) as typeof rawSet;
  // Route external `useStore.setState(...)` through the same queueing.
  api.setState = set;

  /**
   * Live edits (`LIVE_EDITS`) that arrived while a worker solve for the
   * current `resolveCounter` call was still running (bug #4). Running them
   * immediately would resolve against the stale `itinerary` (the in-flight
   * result hasn't landed) AND supersede that in-flight solve — losing the
   * earlier edit. Instead they wait here and are applied one at a time, each
   * against the latest result, as soon as the worker is free.
   */
  let liveQueue: Edit[] = [];

  /** Bookkeeping for the current solve call (bug #4/#5). */
  interface ActiveSolve {
    call: number;
    trip: Trip;
    edit: Edit;
    /** Whether this solve should trigger base suggestions on its final result. */
    suggest: boolean;
    /** A worker solve/resolve for this call is running right now. */
    workerBusy: boolean;
    /** The background OSRM fetch → re-solve may still replace the result. */
    apiPending: boolean;
    /** The initial (estimate) solve has landed. */
    estimateDone: boolean;
  }
  let active: ActiveSolve | null = null;

  /** Last OSRM matrix resolved on the main thread, for instant reuse across solves/drags. */
  let lastMatrix: { key: string; durations: number[][]; profile: string } | null = null;

  /** Debounce timer before launching background base-suggestion shadow solves. */
  const SUGGESTION_DEBOUNCE_MS = 200;
  let suggestionTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelSuggestionTimer(): void {
    if (suggestionTimer !== undefined) {
      clearTimeout(suggestionTimer);
      suggestionTimer = undefined;
    }
  }

  /** Invalidate every in-flight solve and drop queued live edits. */
  function invalidateSolves(): void {
    resolveCounter++;
    cancelSuggestionTimer();
    liveQueue = [];
    active = null;
  }

  /** Start the next queued live edit, if any. Returns whether one started. */
  function drainLiveQueue(): boolean {
    const next = liveQueue.shift();
    if (!next) return false;
    // A deferred edit landed meanwhile → an incremental resolve would be
    // based on an itinerary that predates it; a full solve covers it all
    // (and clears the rest of the queue, since the trip already records
    // every queued drag/force-insert).
    requestSolve(get().dirty ? { type: "full" } : next);
    return true;
  }

  /** The current call's FINAL result is in: clear `solving`, debounce suggestions once. */
  function finishSolve(a: ActiveSolve, final: Itinerary): void {
    set({ solving: false });
    if (!a.suggest) return;
    cancelSuggestionTimer();
    suggestionTimer = setTimeout(() => {
      suggestionTimer = undefined;
      if (a.call !== resolveCounter) return;
      solverClient
        .evaluateBaseSuggestions(a.call, a.trip, final, { seed: 42, budgetMs: 100 })
        .then((suggestions) => {
          if (a.call === resolveCounter) set({ suggestedBases: suggestions });
        })
        .catch((e) => {
          bridgeLog("main: evaluateBaseSuggestions error", { error: String(e) });
        });
    }, SUGGESTION_DEBOUNCE_MS);
  }

  /** The OSRM phase for `call` ended without a re-solve (disabled, bailed, failed). */
  function apiPhaseEnded(call: number): void {
    const a = active;
    if (!a || a.call !== call || call !== resolveCounter) return;
    a.apiPending = false;
    if (a.estimateDone && !a.workerBusy) {
      const it = get().itinerary;
      if (it) finishSolve(a, it);
      else set({ solving: false });
    }
  }
  /** A failed solve invocation must clear the indicator and surface an error — never hang. */
  function failSolve(call: number, e: unknown): void {
    if (call !== resolveCounter) return; // superseded by a newer solve
    const message = e instanceof Error ? e.message : String(e);
    bridgeLog("main: solve failed", { error: message });
    // Queued live edits never got solved: they're recorded on the trip, so
    // flag it stale for the next Regenerate rather than dropping them.
    const dropped = liveQueue.length;
    liveQueue = [];
    if (active?.call === call) active = null;
    set((s) => ({
      solving: false,
      toast: `Solve failed: ${message}`,
      ...(dropped > 0 ? { dirty: true, pendingChanges: s.pendingChanges + dropped } : {}),
    }));
  }

  /**
   * Background OSRM /table fetch after a cache miss, then exactly one
   * follow-up solve with the API matrix. Failures degrade to the heuristic
   * times with a toast — the initial heuristic itinerary is never blocked.
   */
  async function fetchApiMatrixThenReSolve(
    call: number,
    trip: Trip,
    coords: { lat: number; lng: number }[],
    profile: string,
    baseUrl: string,
    key: string,
  ): Promise<void> {
    try {
      const client = new OsrmClient({ baseUrl, maxNodes: get().flags.osrmMaxNodes, profile });
      const durations = await client.fetchTable(coords.map((c) => ({ lat: c.lat, lng: c.lng })));
      lastMatrix = { key, durations, profile };
      void matrixCache.put({ key, durations, fetchedAt: new Date().toISOString() });
      if (call !== resolveCounter) return; // superseded by a newer solve/edit
      const a = active;
      if (!a || a.call !== call) return;
      // The re-solve runs on the worker: queue live edits behind it (bug #4).
      a.workerBusy = true;
      set({ solving: true });
      const onProgress = (partial: Itinerary) => {
        if (call === resolveCounter) set({ itinerary: partial });
      };
      const onDone = (final: Itinerary) => {
        if (call !== resolveCounter) return;
        a.workerBusy = false;
        a.apiPending = false;
        set({ itinerary: final });
        if (drainLiveQueue()) return;
        finishSolve(a, final);
      };
      await solverClient
        .solve(trip, { seed: 42, budgetMs: get().flags.initialBudgetMs, apiMatrix: durations, apiProfile: profile }, onProgress)
        .then(onDone, (e) => failSolve(call, e));
    } catch (e) {
      bridgeLog("main: OSRM matrix unavailable", { error: String(e) });
      if (call === resolveCounter) set({ toast: "Routing API unavailable — times are estimates" });
      apiPhaseEnded(call);
    }
  }

  /**
   * Edits that ARE the solver rather than merely inputs to it, and so must
   * solve immediately instead of just marking the trip dirty:
   *  - `dragToDay`'s recipe is a deliberate no-op — the place only actually
   *    moves because the incremental resolve applies the edit. Deferring it
   *    would make drag-and-drop and the "Move to day…" menu do nothing.
   *  - `forceInsert` is the "couldn't fit" tray's mechanism for placing an
   *    unscheduled place; the relaxed-budget resolve has to run right away
   *    for the tray action to do anything visible.
   */
  const LIVE_EDITS = new Set<Edit["type"]>(["dragToDay", "forceInsert"]);

  /** Kick off a solve for the current trip in the worker. */
  function requestSolve(edit: Edit): void {
    if (!get().currentTrip) return;

    // Bug #4: a live (incremental) edit while a worker solve for the current
    // call is still running waits for that result instead of resolving
    // against the stale itinerary and superseding it. A full solve covers
    // the trip as it stands (queued drags are already recorded on it via
    // `forceDayId`), so it supersedes immediately and clears the queue.
    if (edit.type !== "full" && active && active.call === resolveCounter && active.workerBusy && get().itinerary) {
      liveQueue.push(edit);
      return;
    }
    if (edit.type === "full") liveQueue = [];

    // Auto-derive missing `Place.region` values only for clusterFirst trips
    // — routeFirst never reads `region`, so running this unconditionally
    // relabelled unrelated places on every solve (including every drag) for
    // no visible effect. Routed through `mutateTrip` (default "full" edit,
    // not a LIVE_EDIT) so this is a normal undoable step — pushed onto the
    // undo stack and persisted like any other edit. `mutateTrip` no-ops (no
    // undo entry, no persist, redo kept) when `applyAutoCluster` doesn't
    // actually change anything.
    if (get().currentTrip!.settings.solverStrategy === "clusterFirst") {
      get().mutateTrip(applyAutoCluster);
    }
    const { currentTrip, itinerary, flags } = get();
    if (!currentTrip) return;

    const call = ++resolveCounter;
    cancelSuggestionTimer();
    solverClient.cancelShadowSolves(call);
    const isFull = edit.type === "full" || !itinerary;
    const baseUrl = flags.osrmBaseUrl.trim();
    const coords = baseUrl ? apiMatrixCoords(currentTrip) : null;
    const profile = currentTrip.settings.carOnly ? "driving" : "foot";
    const tooManyNodes = Boolean(baseUrl && coords && coords.length > flags.osrmMaxNodes);
    const canUseOsrm = Boolean(baseUrl && coords && !tooManyNodes);
    const cacheKey = canUseOsrm ? matrixCacheKey(coords!, profile, baseUrl) : null;
    const memHit = cacheKey && lastMatrix?.key === cacheKey ? lastMatrix : null;

    const a: ActiveSolve = {
      call,
      trip: currentTrip,
      edit,
      // Background shadow solves for base recommendations on full solves only.
      suggest: isFull,
      workerBusy: true,
      // Bug #5: an OSRM follow-up is only pending when full + OSRM enabled + no in-memory hit.
      apiPending: isFull && canUseOsrm && !memHit,
      estimateDone: false,
    };
    active = a;
    // This solve covers the trip as it stands right now, so any edits
    // pending before it are no longer "not yet planned".
    set({
      solving: true,
      dirty: false,
      pendingChanges: 0,
      suggestedBases: [],
      ...(isFull && tooManyNodes ? { toast: "Routing API unavailable — times are estimates" } : {}),
    });
    bridgeLog("main: requestSolve", { tripId: currentTrip.id, edit: edit.type });
    const onProgress = (partial: Itinerary) => {
      if (call === resolveCounter) set({ itinerary: partial });
    };
    const onDone = (final: Itinerary) => {
      if (call !== resolveCounter) return;
      a.workerBusy = false;
      a.estimateDone = true;
      set({ itinerary: final });
      // Queued live edits go next (they supersede a pending OSRM re-solve,
      // exactly as a fresh edit would).
      if (drainLiveQueue()) return;
      // Bug #5: an OSRM re-solve is still coming — this is only the
      // estimate, so keep `solving` and hold suggestions for the final one.
      if (a.apiPending) return;
      finishSolve(a, final);
    };
    if (!isFull) {
      const req: SolveRequest = {
        seed: 42,
        budgetMs: flags.editBudgetMs,
        ...(memHit ? { apiMatrix: memHit.durations, apiProfile: memHit.profile } : {}),
      };
      solverClient.resolve(currentTrip, itinerary, edit, req, onProgress).then(onDone, (e) => failSolve(call, e));
      return;
    }
    if (memHit || !canUseOsrm) {
      const req: SolveRequest = {
        seed: 42,
        budgetMs: flags.initialBudgetMs,
        ...(memHit ? { apiMatrix: memHit.durations, apiProfile: memHit.profile } : {}),
      };
      solverClient.solve(currentTrip, req, onProgress).then(onDone, (e) => failSolve(call, e));
      return;
    }
    // In-memory miss with OSRM enabled: check IndexedDB (~1–3 ms) before launching
    // a heuristic solve so a warm cache runs one OSRM solve instead of 2× back-to-back.
    void (async () => {
      let cached: { durations: number[][] } | undefined;
      try {
        cached = await matrixCache.get(cacheKey!);
      } catch {
        cached = undefined;
      }
      if (call !== resolveCounter || active !== a) return;
      if (cached) {
        lastMatrix = { key: cacheKey!, durations: cached.durations, profile };
        a.apiPending = false;
        solverClient
          .solve(
            currentTrip,
            { seed: 42, budgetMs: get().flags.initialBudgetMs, apiMatrix: cached.durations, apiProfile: profile },
            onProgress,
          )
          .then(onDone, (e) => failSolve(call, e));
        return;
      }
      solverClient
        .solve(currentTrip, { seed: 42, budgetMs: get().flags.initialBudgetMs }, onProgress)
        .then(onDone, (e) => failSolve(call, e));
      void fetchApiMatrixThenReSolve(call, currentTrip, coords!, profile, baseUrl, cacheKey!);
    })();
  }

  let saveIdleTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Persist the trip and surface save status (saving → saved, then idle).
   *
   * NEVER rejects: a failed write (quota exhausted, private browsing, a
   * blocked IndexedDB upgrade, ...) is recorded in `saveState`/`saveError`
   * and surfaced via a toast instead of being thrown. Every call site here
   * either fires this with `void` or `await`s it without a `.catch` — a
   * rejection would either become an unhandled promise rejection (the `void`
   * sites) or would need to be handled at each `await` site to keep the trip
   * open after a failed save. Recording the failure in state does both jobs
   * at once and is the only signal a caller needs: check `saveState` (or let
   * the header's indicator do it) rather than the promise's outcome.
   *
   * Cross-tab write conflicts (release audit item 3): passes the last known
   * `currentTripRev` as `expectedRev` whenever `trip` is still the open
   * trip, so a stale base (another tab having saved this same trip since we
   * last read/wrote it) comes back flagged in `repo.put`'s result. The write
   * still happens — see `TripRepository.put`'s doc comment for why refusing
   * to save isn't actually safer here — but the user is told via the
   * existing toast stack rather than the clobber staying silent. Returns the
   * put result (or undefined on a failed save) so call sites that set
   * `currentTrip` *after* awaiting persist (createTrip/loadSampleTrip) can
   * seed `currentTripRev` themselves instead of relying on the id-match
   * check below, which can't succeed for them (currentTrip isn't the new
   * trip yet at the time this runs).
   */
  let persistPromise = Promise.resolve();
  /** Live share: saves of the synced trip still running, and a counter of
   *  every such save started — a remote update must never land over them. */
  let syncedPersistsInFlight = 0;
  let syncedEditSeq = 0;
  interface PendingPersist {
    trip: Trip;
    resolvers: Array<(res: { rev: number; conflict: boolean } | undefined) => void>;
    countsForSync: boolean;
  }
  const pendingPersists = new Map<string, PendingPersist>();

  function persist(trip: Trip): Promise<{ rev: number; conflict: boolean } | undefined> {
    const countsForSync = syncTripId !== null && trip.id === syncTripId;
    if (countsForSync) syncedEditSeq++;
    const existing = pendingPersists.get(trip.id);
    if (existing) {
      existing.trip = trip;
      if (countsForSync && !existing.countsForSync) {
        existing.countsForSync = true;
        syncedPersistsInFlight++;
      }
      return new Promise((resolve) => existing.resolvers.push(resolve));
    }
    if (countsForSync) syncedPersistsInFlight++;
    let entry!: PendingPersist;
    const promise = new Promise<{ rev: number; conflict: boolean } | undefined>((resolve) => {
      entry = { trip, resolvers: [resolve], countsForSync };
    });
    pendingPersists.set(trip.id, entry);

    const p = persistPromise.then(async () => {
      pendingPersists.delete(trip.id);
      const latestTrip = entry.trip;
      set({ saveState: "saving" });
      try {
      const isCurrent = get().currentTrip?.id === latestTrip.id;
      const expectedRev = isCurrent ? (get().currentTripRev ?? undefined) : undefined;
      const result = await get().repo.put(latestTrip, expectedRev);
      set((s) => ({
        saveState: "saved",
        savedAt: new Date().toISOString(),
        saveError: null,
        currentTripRev: s.currentTrip?.id === latestTrip.id ? result.rev : s.currentTripRev,
      }));
      if (result.conflict) {
        set({
          toast:
            "This trip was changed in another tab since you last opened it here — your latest edit was saved on top of that change. Check nothing important got overwritten.",
        });
      }
      clearTimeout(saveIdleTimer);
      saveIdleTimer = setTimeout(() => set({ saveState: "idle" }), 2000);
      // Live share: every saved edit of the open shared trip goes to the server.
      if (sync && syncTripId === latestTrip.id) sync.localSaved(latestTrip);
      return result;
    } catch (e) {
      clearTimeout(saveIdleTimer); // stay in "error" — do not time out back to "idle"
      const message = e instanceof Error ? e.message : String(e);
      bridgeLog("main: persist failed", { error: message });
      set({
        saveState: "error",
        saveError: message,
        toast: `Save failed — your changes are not being saved (${message}).`,
      });
      return undefined;
    }
  });
    persistPromise = p.then((res) => {
      if (entry.countsForSync) syncedPersistsInFlight--;
      for (const resolve of entry.resolvers) resolve(res);
    }, () => {});
    return promise;
  }

  // ---- live share sync ----------------------------------------------------

  let sync: TripSync | null = null;
  /** Local id of the trip `sync` is running for. */
  let syncTripId: string | null = null;
  /** In-flight `openSharedLink` per share id (boot + hashchange can race). */
  const openingShares = new Map<string, Promise<void>>();

  function stopSync(): void {
    sync?.stop();
    sync = null;
    syncTripId = null;
    if (get().syncStatus !== null || get().currentShareId !== null) set({ syncStatus: null, currentShareId: null });
  }

  function startSync(localId: string, shareId: string): void {
    stopSync();
    const engine = new TripSync({
      api: shareApi,
      repo: get().repo,
      clientId: syncClientId,
      openEvents: (url) => new EventSource(url),
      onRemoteTrip: (trip, rev) => applyRemoteTrip(localId, trip, rev),
      onStatus: (status) => {
        if (sync === engine) set({ syncStatus: status });
      },
      onNotice: (message) => set({ toast: message }),
      onUnlinked: () => {
        if (sync !== engine) return;
        sync = null;
        syncTripId = null;
        set({ syncStatus: null, currentShareId: null, toast: SHARE_COPY.expired });
      },
    });
    sync = engine;
    syncTripId = localId;
    set({ currentShareId: shareId });
    engine.start(localId, shareId);
  }

  /**
   * A collaborator's saved trip: store it locally, show it and re-plan it.
   * Resolves false (declined) when a local edit of this trip is being saved
   * or lands meanwhile — that edit is pushed afterwards and wins.
   */
  function applyRemoteTrip(localId: string, remote: Trip, remoteRev: number): Promise<boolean> {
    const busyAtRequest = syncedPersistsInFlight > 0;
    const seqAtRequest = syncedEditSeq;
    const p = persistPromise.then(async () => {
      if (get().currentTrip?.id !== localId) return false;
      if (busyAtRequest || syncedEditSeq !== seqAtRequest) return false;
      const incoming: Trip = { ...remote, id: localId };
      const localRev = await get().repo.applyRemote(incoming, remoteRev);
      if (get().currentTrip?.id !== localId) return false;
      if (syncedEditSeq !== seqAtRequest) {
        // The user edited while we stored it: their queued save follows,
        // overwrites it and is pushed. Keep the revision in step so that
        // save doesn't raise a false cross-tab conflict.
        if (localRev !== null) set({ currentTripRev: localRev });
        return false;
      }
      let trip = incoming;
      let rev: number | null = localRev;
      if (localRev === null) {
        // Skipped: another tab here has a newer unpushed edit, or already
        // stored this revision — show what storage holds.
        const row = await get().repo.getWithRevision(localId);
        if (!row || get().currentTrip?.id !== localId) return false;
        trip = row.trip;
        rev = row.rev;
      }
      // A collaborator only ticked places visited: show it without
      // re-planning, a toast or a dirty flag.
      const prev = get().currentTrip;
      if (prev && onlyVisitedChanged(prev, trip)) {
        set((s) => ({
          currentTrip: trip,
          currentTripRev: rev,
          trips: s.trips.map((t) => (t.id === localId ? trip : t)),
          past: [],
          future: [],
        }));
        return true;
      }
      // Any solve in flight was planning the previous version — drop it.
      invalidateSolves();
      set((s) => ({
        currentTrip: trip,
        currentTripRev: rev,
        trips: s.trips.map((t) => (t.id === localId ? trip : t)),
        // Undoing past a collaborator's change would silently revert it.
        past: [],
        future: [],
        dirty: true,
        pendingChanges: s.pendingChanges + 1,
        solving: false,
        suggestedBases: [],
        toast: SHARE_COPY.remoteApplied,
      }));
      // Re-plan the collaborator's version, as if Regenerate were pressed.
      requestSolve({ type: "full" });
      return true;
    });
    persistPromise = p.catch(() => {}) as any;
    return p;
  }

  return {
    repo: new LocalRepository(),
    trips: [],
    currentTrip: null,
    currentTripRev: null,
    itinerary: null,
    solving: false,
    past: [],
    future: [],
    hoveredPlaceId: null,
    editingPlaceId: null,
    pendingCoords: null,
    hiddenDays: new Set<string>(),
    showBases: true,
    focusDayId: null,
    saveState: "idle",
    savedAt: null,
    saveError: null,
    flags: defaultFlags,
    devPanelOpen: false,
    importError: null,
    toast: null,
    toasts: [],
    dirty: false,
    pendingChanges: 0,
    suggestedBases: [],
    syncStatus: null,
    currentShareId: null,
    mapBottomInsetPx: null,
    mapLeftInsetPx: null,
    mapViewport: null,

    async init() {
      try {
        const { trips, failedCount } = await get().repo.list();
        set({ trips });
        if (failedCount > 0) {
          set({
            toast: `${failedCount} saved trip${failedCount === 1 ? "" : "s"} could not be loaded (possibly corrupted, or saved by a newer version of the app) and ${failedCount === 1 ? "was" : "were"} skipped — your other trips are unaffected.`,
          });
        }
      } catch (e) {
        // Never let this reject: App.tsx calls `void init()`, so a rejection
        // here becomes an unhandled promise rejection and the user just sees
        // an empty trip list — indistinguishable from a fresh install, even
        // though nothing was actually lost. Surface it instead.
        const message = e instanceof Error ? e.message : String(e);
        bridgeLog("main: init failed", { error: message });
        set({
          toast: `Could not load your saved trips (${message}). Your trips have not been deleted — try reloading, or check that this browser allows local storage (e.g. not private/incognito mode).`,
        });
      }
    },

    async createTrip(name, city, startDate, endDate) {
      const dates = dateRange(startDate, endDate);
      if (dates.length === 0) {
        set({ toast: "Invalid date range" });
        return;
      }
      const lengthError = validateTripLength(dates);
      if (lengthError) {
        set({ toast: lengthError });
        return;
      }
      // Geocode the starting city (one non-debounced lookup per trip creation).
      let baseCoords: { lat: number; lng: number } | undefined;
      const cityQuery = city.trim();
      if (cityQuery) {
        try {
          const [hit] = await creationGeo.search(cityQuery, 1);
          if (hit) baseCoords = { lat: +hit.lat.toFixed(6), lng: +hit.lng.toFixed(6) };
        } catch {
          /* geocoding failure: fall back to the default base and tell the user */
        }
      }
      const trip = emptyTrip(name.trim() || "Untitled trip", dates, baseCoords);
      stopSync();
      // persist() can't seed `currentTripRev` itself here — `currentTrip` is
      // still whatever was open before (or null), not yet `trip` — so take
      // its returned revision explicitly instead (see persist's doc comment).
      const result = await persist(trip);
      set((s) => ({
        trips: [trip, ...s.trips],
        currentTrip: trip,
        currentTripRev: result?.rev ?? null,
        itinerary: null,
        past: [],
        future: [],
        dirty: false,
        pendingChanges: 0,
        mapViewport: null,
        // Only write `toast` when there's something new to say: every write
        // of a non-null toast queues a visible entry (bug #3), so re-writing
        // the previous message here would re-show it.
        ...(baseCoords
          ? {}
          : { toast: "Could not geocode the starting city — please set the base location manually." }),
      }));
      requestSolve({ type: "full" });
    },

    async loadSampleTrip(sample) {
      const trip = "hotels" in sample ? multiHotelSampleTrip(sample) : sampleTrip(sample);
      stopSync();
      const result = await persist(trip); // see createTrip's comment on why the rev comes from here
      set((s) => ({
        trips: [trip, ...s.trips],
        currentTrip: trip,
        currentTripRev: result?.rev ?? null,
        itinerary: null,
        past: [],
        future: [],
        dirty: false,
        pendingChanges: 0,
        mapViewport: null,
      }));
      requestSolve({ type: "full" });
    },

    async openTrip(id) {
      // Always consult storage for the row's current revision (release audit
      // item 3) — even when a copy is already sitting in the in-memory
      // `trips` list, its revision could be behind whatever another tab has
      // since written. The in-memory trip object is still preferred for the
      // actual content, since it may hold edits this tab made that are
      // persisting but haven't round-tripped back through `get` yet.
      const memTrip = get().trips.find((t) => t.id === id);
      const row = await get().repo.getWithRevision(id);
      const trip = memTrip ?? row?.trip;
      if (!trip) {
        // P2 #7: this used to leave the user on the current screen with no
        // explanation at all. The app has a toast stack now — use it, same
        // as every other "couldn't do that" path in this file. Phrased as
        // "Could not" (not "Couldn't") so `classifyToast`'s regex below
        // actually matches it and treats this as the error it is (persists
        // until dismissed, rather than auto-dismissing like routine info).
        set({ toast: "Could not open that trip — it may have been deleted." });
        return;
      }
      const switchingTrip = get().currentTrip?.id !== trip.id;
      set({
        currentTrip: trip,
        currentTripRev: row?.rev ?? null,
        itinerary: null,
        past: [],
        future: [],
        importError: null,
        dirty: false,
        pendingChanges: 0,
        ...(switchingTrip ? { mapViewport: null } : {}),
      });
      requestSolve({ type: "full" });
      // Live share: sync this trip if it is shared (stops any previous engine).
      if (syncTripId !== id) stopSync();
      const meta = await get().repo.getSyncMeta(id);
      if (get().currentTrip?.id !== id) return;
      if (meta && syncTripId !== id) startSync(id, meta.shareId);
    },

    closeTrip() {
      stopSync();
      invalidateSolves(); // invalidate in-flight solves + queued live edits
      solverClient.cancelShadowSolves();
      set({
        currentTrip: null,
        currentTripRev: null,
        itinerary: null,
        past: [],
        future: [],
        dirty: false,
        pendingChanges: 0,
        solving: false,
        suggestedBases: [],
        mapViewport: null,
      });
    },

    async deleteTrip(id) {
      try {
        await get().repo.delete(id);
      } catch (e) {
        // Never drop the trip from `trips` on a failed delete — that would
        // make it look gone while it's still sitting in storage.
        const message = e instanceof Error ? e.message : String(e);
        bridgeLog("main: delete failed", { error: message });
        set({ toast: `Delete failed — the trip has not been removed (${message}).` });
        return;
      }
      // Deleting the open trip is closing it too: same reset as closeTrip()
      // (invalidates in-flight solves, clears undo/redo, solving, suggestions).
      if (get().currentTrip?.id === id) get().closeTrip();
      set((s) => ({ trips: s.trips.filter((t) => t.id !== id) }));
    },

    async shareTripLive(id) {
      const repo = get().repo;
      const meta = await repo.getSyncMeta(id);
      if (meta) return copyLink(shareUrl(meta.shareId), SHARE_COPY.copied);
      const trip = get().currentTrip?.id === id ? get().currentTrip : (get().trips.find((t) => t.id === id) ?? (await repo.get(id)));
      if (!trip) return "Could not share — that trip no longer exists.";
      const shareId = crypto.randomUUID();
      try {
        const { rev } = await shareApi.create(shareId, trip);
        await repo.linkShare(id, shareId, rev);
      } catch (e) {
        const serverCantTakeIt =
          e instanceof NetworkError ||
          (e instanceof ApiError && (e.status === 503 || e.status === 413 || e.status === 429 || e.status >= 500));
        if (!serverCantTakeIt) {
          return `Could not share the trip (${e instanceof Error ? e.message : String(e)}).`;
        }
        // Existing one-time snapshot link (or JSON download when too large).
        const json = await get().exportTripJson(id);
        if (!json) return `${SHARE_COPY.fallbackPrefix}and the trip could not be exported.`;
        return `${SHARE_COPY.fallbackPrefix}${await shareTrip(json, trip.name)}`;
      }
      if (get().currentTrip?.id === id) startSync(id, shareId);
      return copyLink(shareUrl(shareId), SHARE_COPY.created);
    },

    openSharedLink(shareId) {
      const running = openingShares.get(shareId);
      if (running) return running;
      const p = (async () => {
        const repo = get().repo;
        const existing = await repo.findByShareId(shareId);
        if (existing) {
          await get().openTrip(existing.id);
          return;
        }
        let got: { trip: unknown; rev: number };
        try {
          got = await shareApi.get(shareId);
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) set({ toast: SHARE_COPY.expired });
          else if (e instanceof NetworkError) set({ toast: SHARE_COPY.unreachable });
          else set({ toast: `Could not open the shared trip (${e instanceof Error ? e.message : String(e)}).` });
          return;
        }
        const rawVersion = Number((got.trip as { schemaVersion?: unknown } | null)?.schemaVersion ?? 0);
        if (rawVersion > schemaVersion) {
          set({ toast: SYNC_NOTICES.outdated });
          return;
        }
        let trip: Trip;
        try {
          if (!got.trip || typeof got.trip !== "object" || Array.isArray(got.trip)) {
            throw new Error("invalid trip data");
          }
          trip = parseTrip({ ...(got.trip as Record<string, unknown>), id: newTripId() });
          await repo.put(trip);
          await repo.linkShare(trip.id, shareId, got.rev);
        } catch (e) {
          set({ toast: `Could not open the shared trip — invalid trip data (${e instanceof Error ? e.message : String(e)}).` });
          return;
        }
        set((s) => ({ trips: [trip, ...s.trips.filter((t) => t.id !== trip.id)] }));
        await get().openTrip(trip.id);
      })().finally(() => openingShares.delete(shareId));
      openingShares.set(shareId, p);
      return p;
    },

    async exportTripJson(id) {
      try {
        return await get().repo.exportJson(id);
      } catch (e) {
        set({ toast: `Export failed: ${String(e)}` });
        return null;
      }
    },

    async importTripJson(json) {
      try {
        const trip = await get().repo.importJson(json);
        set((s) => ({
          // repo.importJson always assigns a fresh id (never trusts/keeps
          // the file's own id — see localRepository.ts's importJson), so
          // this should always be a brand-new trip, never one already in
          // `trips`. Dedupe the same way `mutateTrip` does anyway: two
          // in-memory list entries backed by a single Dexie row is exactly
          // how `deleteTrip` can end up removing the wrong (or both) entries.
          trips: s.trips.some((t) => t.id === trip.id)
            ? s.trips.map((t) => (t.id === trip.id ? trip : t))
            : [trip, ...s.trips],
          importError: null,
          // Always a copy now (fresh id) — say so, since a re-import of a
          // file you previously exported would otherwise look like nothing
          // happened.
          toast: "Trip imported as a new copy",
        }));
        return true;
      } catch (e) {
        set({ importError: `Invalid trip file: ${e instanceof Error ? e.message : String(e)}` });
        return false;
      }
    },

    mutateTrip(recipe, edit = { type: "full" }) {
      const { currentTrip } = get();
      if (!currentTrip) return;
      const e = edit as Edit;
      // A drag's own recipe is empty (see Timeline) — record the drag on the
      // trip (`forceDayId`) so it's real, undoable, persisted state.
      const fullRecipe =
        e.type === "dragToDay"
          ? (draft: Trip) => {
              recipe(draft);
              recordDrag(draft, e.placeId, e.dayId, get().itinerary);
            }
          : recipe;
      // Bug #1: detect a no-op BEFORE stamping `updatedAt` — stamping inside
      // the recipe meant every call "changed" the trip, so no-ops (e.g.
      // `applyAutoCluster` on every clusterFirst solve) pushed undo entries
      // and wiped redo.
      const changed = produce(currentTrip, fullRecipe);
      if (changed === currentTrip) {
        // Nothing to record/persist; a live edit still gets its solve (the
        // solver decides what, if anything, it does — e.g. a re-try of a
        // force-insert that's already recorded).
        if (LIVE_EDITS.has(e.type)) requestSolve(get().dirty ? { type: "full" } : e);
        return;
      }
      cancelSuggestionTimer();
      const next: Trip = { ...changed, updatedAt: new Date().toISOString() };
      const isLive = LIVE_EDITS.has(e.type);
      set((s) => ({
        past: [...s.past.slice(-49), currentTrip],
        future: [],
        currentTrip: next,
        trips: s.trips.some((t) => t.id === next.id)
          ? s.trips.map((t) => (t.id === next.id ? next : t))
          : [next, ...s.trips],
        ...(isLive ? {} : { dirty: true, pendingChanges: s.pendingChanges + 1 }),
      }));
      void persist(next);
      if (isLive) {
        // The itinerary already reflects everything up to this point unless
        // the trip is dirty — in which case an incremental resolve would run
        // against an itinerary that predates the pending edits, so fall back
        // to a full solve (which also clears the dirty state).
        requestSolve(get().dirty ? { type: "full" } : e);
      }
    },

    toggleVisited(placeId) {
      const { currentTrip } = get();
      if (!currentTrip) return;
      const next = produce(currentTrip, (draft) => {
        const i = draft.visitedPlaceIds.indexOf(placeId);
        if (i >= 0) draft.visitedPlaceIds.splice(i, 1);
        else draft.visitedPlaceIds.push(placeId);
        draft.updatedAt = new Date().toISOString();
      });
      set((s) => ({
        past: [...s.past.slice(-49), currentTrip],
        future: [],
        currentTrip: next,
        trips: s.trips.map((t) => (t.id === next.id ? next : t)),
      }));
      void persist(next);
    },

    undo() {
      const { past, currentTrip } = get();
      if (past.length === 0 || !currentTrip) return;
      const previous = past[past.length - 1]!;
      if (onlyVisitedChanged(currentTrip, previous)) {
        set((s) => ({
          past: s.past.slice(0, -1),
          future: [...s.future, currentTrip],
          currentTrip: previous,
          trips: s.trips.map((t) => (t.id === previous.id ? previous : t)),
        }));
        void persist(previous);
        return;
      }
      invalidateSolves(); // invalidate any in-flight solve for the state we're leaving
      set((s) => ({
        flags: { ...s.flags, ...flagsFromSettings(previous) },
        past: s.past.slice(0, -1),
        future: [...s.future, currentTrip],
        currentTrip: previous,
        trips: s.trips.map((t) => (t.id === previous.id ? previous : t)),
        dirty: true,
        pendingChanges: s.pendingChanges + 1,
        // The invalidated solve's onDone will never land now (its `call` no
        // longer matches resolveCounter) — clear the indicator ourselves or
        // it spins forever and permanently disables Regenerate.
        solving: false,
      }));
      void persist(previous);
    },

    redo() {
      const { future, currentTrip } = get();
      if (future.length === 0 || !currentTrip) return;
      const next = future[future.length - 1]!;
      if (onlyVisitedChanged(currentTrip, next)) {
        set((s) => ({
          future: s.future.slice(0, -1),
          past: [...s.past, currentTrip],
          currentTrip: next,
          trips: s.trips.map((t) => (t.id === next.id ? next : t)),
        }));
        void persist(next);
        return;
      }
      invalidateSolves(); // invalidate any in-flight solve for the state we're leaving
      set((s) => ({
        flags: { ...s.flags, ...flagsFromSettings(next) },
        future: s.future.slice(0, -1),
        past: [...s.past, currentTrip],
        currentTrip: next,
        trips: s.trips.map((t) => (t.id === next.id ? next : t)),
        dirty: true,
        pendingChanges: s.pendingChanges + 1,
        // Same as undo(): the invalidated solve's onDone will never fire.
        solving: false,
      }));
      void persist(next);
    },

    regenerate() {
      if (!get().currentTrip) return;
      requestSolve({ type: "full" });
    },

    setHovered(placeId) {
      set({ hoveredPlaceId: placeId });
    },

    openPlaceEditor(placeId, coords) {
      // A null placeId WITH coords means "create at these coordinates" → "new";
      // a null placeId without coords means "close the editor".
      const resolved = placeId === null && coords ? "new" : placeId;
      set({ editingPlaceId: resolved, pendingCoords: coords ?? null });
    },

    toggleDayHidden(dayId) {
      set((s) => {
        const hiddenDays = new Set(s.hiddenDays);
        if (hiddenDays.has(dayId)) hiddenDays.delete(dayId);
        else hiddenDays.add(dayId);
        return { hiddenDays };
      });
    },

    isolateDay(dayId) {
      set((s) => {
        const trip = s.currentTrip;
        if (!trip) return {};
        // If it's ALREADY the only visible day, unhide everything.
        // Otherwise, hide all OTHER days.
        const allOtherDays = trip.days.map((d) => d.id).filter((id) => id !== dayId);
        const isOnlyVisible = s.hiddenDays.size === allOtherDays.length && !s.hiddenDays.has(dayId);
        if (isOnlyVisible) {
          return { hiddenDays: new Set() };
        } else {
          return { hiddenDays: new Set(allOtherDays) };
        }
      });
    },

    toggleShowBases() {
      set((s) => ({ showBases: !s.showBases }));
    },

    setMapBottomInset(px) {
      set({ mapBottomInsetPx: px });
    },

    setMapLeftInset(px) {
      set({ mapLeftInsetPx: px });
    },

    setMapViewport(vp) {
      const cur = get().mapViewport;
      if (vp === null && cur === null) return;
      if (
        vp !== null &&
        cur !== null &&
        Math.abs(vp.lat - cur.lat) < 0.005 &&
        Math.abs(vp.lng - cur.lng) < 0.005 &&
        Math.abs(vp.zoom - cur.zoom) < 0.25
      ) {
        return;
      }
      set({ mapViewport: vp });
    },

    focusDay(dayId) {
      set({ focusDayId: dayId });
    },

    addPlace(place) {
      get().mutateTrip((draft) => {
        draft.places.push(place);
      });
      // Auto-prefill from OSM (fire-and-forget, silent failure): only for
      // places with an osmId and no existing windows; one small Overpass
      // request per added place.
      const { flags, currentTrip } = get();
      if (!flags.autoFetchOpeningHours || !place.osmId || place.openingHours) return;
      if (!currentTrip) return;
      const dates = currentTrip.days.map((d) => d.date);
      const tripId = currentTrip.id;
      void (async () => {
        try {
          const client = getOverpassClient(flags.overpassBaseUrl);
          const tags = await client.fetchOsmTags(place.osmId!);
          const expr = tags?.opening_hours;
          if (!expr) return; // no tag / missing element → leave as always open
          const current = get().currentTrip;
          if (!current || current.id !== tripId) return; // trip switched meanwhile
          const { expandOpeningHours } = await import("@app/geo/opening-hours");
          const windows = expandOpeningHours(expr, dates);
          if (!windows || Object.keys(windows).length === 0) return;
          get().mutateTrip((draft) => {
            const p = draft.places.find((pl) => pl.id === place.id);
            if (p && !p.openingHours) p.openingHours = windows;
          });
        } catch {
          /* silent failure: manual entry remains the source of truth */
        }
      })();
    },

    forceInsert(placeId, dayId) {
      get().mutateTrip(
        (draft) => {
          const p = draft.places.find((pl) => pl.id === placeId);
          if (p) p.forceDayId = dayId;
        },
        { type: "forceInsert", placeId, dayId },
      );
    },

    raisePriority(placeId) {
      get().mutateTrip(
        (draft) => {
          const p = draft.places.find((pl) => pl.id === placeId);
          if (p) p.priority = 1;
        },
        { type: "full" },
      );
    },

    setStays(stays) {
      const { currentTrip } = get();
      if (!currentTrip) return;
      const error = validateStays(stays, currentTrip);
      if (error) {
        set({ toast: error });
        return;
      }
      get().mutateTrip((draft) => {
        applyStaysToDays(draft, stays);
      });
    },

    addHotelForStay(idx, name, location) {
      const { currentTrip } = get();
      if (!currentTrip) return null;
      const id = newPlaceId();
      get().mutateTrip((draft) => {
        // No explicit location: copy the current base, as before, and stamp
        // the placeholder-location sentinel (`AUTO_HOTEL_NOTES` in
        // StaysPanel.tsx) so `hotelNeedsLocation` flags it. An explicit
        // location (e.g. from a hotel-area recommendation) is deliberate, so
        // it's used as-is and left unflagged — see design.md decision 11 of
        // `add-hotel-area-recommendation`.
        const base = draft.places.find((p) => p.id === draft.days[0]?.baseStartId) ?? draft.places[0];
        const hotel: Place = {
          id,
          name: name?.trim() || "New hotel (edit me)",
          lat: location?.lat ?? base?.lat ?? 0,
          lng: location?.lng ?? base?.lng ?? 0,
          category: "hotel",
          dwellMin: 0,
          priority: 3,
          notes: location
            ? "Located from a hotel-area recommendation."
            : "Created from the stays panel — edit to set name and location.",
        };
        draft.places.push(hotel);
        applyStaysToDays(draft, withHotel(staysFor(draft), idx, id));
      });
      return id;
    },

    addCarRental(startDate, endDate) {
      const { currentTrip } = get();
      if (!currentTrip) return "No active trip.";
      const error = validateRental({ startDate, endDate }, currentTrip.carRentals ?? [], undefined, currentTrip.days);
      if (error) {
        set({ toast: error });
        return error;
      }
      const id = newRentalId();
      get().mutateTrip((draft) => {
        if (!draft.carRentals) draft.carRentals = [];
        draft.carRentals.push({ id, startDate, endDate });
      });
      requestSolve({ type: "full" });
      return null;
    },

    updateCarRental(id, startDate, endDate) {
      const { currentTrip } = get();
      if (!currentTrip) return "No active trip.";
      const error = validateRental({ startDate, endDate }, currentTrip.carRentals ?? [], id, currentTrip.days);
      if (error) {
        set({ toast: error });
        return error;
      }
      get().mutateTrip((draft) => {
        if (!draft.carRentals) draft.carRentals = [];
        const idx = draft.carRentals.findIndex((r) => r.id === id);
        if (idx >= 0) {
          draft.carRentals[idx] = { id, startDate, endDate };
        }
      });
      requestSolve({ type: "full" });
      return null;
    },

    deleteCarRental(id) {
      const { currentTrip } = get();
      if (!currentTrip) return;
      get().mutateTrip((draft) => {
        if (!draft.carRentals) draft.carRentals = [];
        draft.carRentals = draft.carRentals.filter((r) => r.id !== id);
      });
      requestSolve({ type: "full" });
    },

    dismissSuggestedBase(id) {
      set((s) => ({
        suggestedBases: s.suggestedBases.filter((b) => b.id !== id),
      }));
    },

    applySuggestedBase(suggestion) {
      const { currentTrip } = get();
      if (!currentTrip) return;
      const id = newPlaceId();
      get().mutateTrip((draft) => {
        const hotel: Place = {
          id,
          name: suggestion.candidateHotel.name,
          lat: suggestion.center.lat,
          lng: suggestion.center.lng,
          category: "hotel",
          dwellMin: 0,
          priority: 3,
          notes: "Located from a hotel-area recommendation.",
        };
        draft.places.push(hotel);
        const updatedStays = suggestion.suggestedStays.map((s) => ({
          hotelId: s.hotelId === suggestion.candidateHotel.id ? id : s.hotelId,
          checkInDayIdx: s.checkInDayIdx,
          nights: s.nights,
        }));
        applyStaysToDays(draft, updatedStays);
      });
      set((s) => ({
        suggestedBases: s.suggestedBases.filter((b) => b.id !== suggestion.id),
      }));
      requestSolve({ type: "full" });
    },

    updateFlags(partial) {
      const flags = { ...get().flags, ...partial };
      set({ flags });
      // Heuristic constants live in trip settings — apply to the current trip
      // as a normal undoable edit (bug #2): clears redo, updates `trips`,
      // persists, marks dirty — and is a no-op when no setting changed.
      get().mutateTrip((draft) => applyFlagsToSettings(draft, flags));
    },

    toggleDevPanel(open) {
      set((s) => ({ devPanelOpen: open ?? !s.devPanelOpen }));
    },

    setToast(message) {
      set({ toast: message });
    },

    dismissToast(id) {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    },
  };
});

/** Convenience: parse an appointment time field, clamping to a default. */
export function appointmentStart(start: string): string {
  const mins = tryParseHHMM(start, 14 * 60);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export type { Appointment, Category, Place };
