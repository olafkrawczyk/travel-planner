import * as Comlink from "comlink";
import type { Itinerary, Trip } from "@app/domain";
import {
  solve as solveTrip,
  resolve as resolveTrip,
  evaluateBaseSuggestions,
  type Edit,
  type SuggestedBase,
} from "@app/solver";
import { bridgeLog } from "./log";

/** Pure data — callbacks are passed as separate top-level (proxied) arguments. */
export interface SolveRequest {
  seed?: number;
  budgetMs?: number;
  maxIterations?: number;
  /**
   * Optional routing-API (OSRM) duration matrix in MINUTES, indexed in
   * `buildProblem`'s node order. Fetched on the MAIN thread (the worker stays
   * network-free and deterministic) and passed in as pure data.
   */
  apiMatrix?: number[][];
  /**
   * The OSRM routing profile that actually produced `apiMatrix` (e.g.
   * "foot" or "driving"). Forwarded verbatim to `solve`/`resolve` as
   * `apiProfile`; optional because a caller with no `apiMatrix` has no
   * profile to report either.
   */
  apiProfile?: string;
}

export interface SolveApi {
  /** Enable/disable bridge logging (workers have no localStorage, so the main thread pushes the flag). */
  setLogging(on: boolean): void;
  solve(
    trip: Trip,
    req: SolveRequest,
    onProgress?: (itinerary: Itinerary) => void,
    onDone?: (itinerary: Itinerary) => void,
  ): Promise<Itinerary>;
  resolve(
    trip: Trip,
    previous: Itinerary,
    edit: Edit,
    req: SolveRequest,
    onProgress?: (itinerary: Itinerary) => void,
    onDone?: (itinerary: Itinerary) => void,
  ): Promise<Itinerary>;
  evaluateBaseSuggestions(
    jobId: number,
    trip: Trip,
    baselineItinerary: Itinerary,
    req: SolveRequest,
  ): Promise<SuggestedBase[]>;
  cancelShadowSolves(jobId?: number): void;
}

/** Worker-side logging flag, pushed from the main thread. */
let logging = false;

/** Active shadow solve job ID for background base evaluation. */
let activeShadowJobId = 0;

/**
 * In dev builds, deeply freeze inputs so accidental solver mutations fail loud.
 * Comlink already structured-clones arguments across `postMessage`, so no extra
 * `structuredClone` is needed; production skips freezing to avoid V8 frozen-
 * property read penalties.
 */
function freezeSnapshot<T>(value: T): T {
  if (!import.meta.env?.DEV) return value;
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value as object)) {
      freezeSnapshot((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

const api: SolveApi = {
  setLogging(on) {
    logging = on;
  },
  async solve(trip, req, onProgress, onDone) {
    if (logging) {
      bridgeLog("worker: solve start", {
        tripId: trip.id,
        places: trip.places.length,
        days: trip.days.length,
        budgetMs: req.budgetMs,
      });
    }
    try {
      const frozen = freezeSnapshot(trip);
      const result = solveTrip({
        trip: frozen,
        seed: req.seed ?? 42,
        budgetMs: req.budgetMs,
        maxIterations: req.maxIterations,
        apiDurations: req.apiMatrix,
        apiProfile: req.apiProfile,
        onProgress: onProgress
          ? (itinerary) => {
              if (logging) bridgeLog("worker→main progress", { stats: itinerary.stats });
              // Itineraries are plain data (no functions), so the proxied
              // callback's structured clone always succeeds.
              onProgress(itinerary);
            }
          : undefined,
      });
      if (logging) bridgeLog("worker→main done", { stats: result.stats });
      onDone?.(result);
      return result;
    } catch (e) {
      bridgeLog("worker: solve error", {
        error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      });
      throw e;
    }
  },
  async resolve(trip, previous, edit, req, onProgress, onDone) {
    if (logging) {
      bridgeLog("worker: resolve start", {
        tripId: trip.id,
        edit: edit.type,
        places: trip.places.length,
        days: trip.days.length,
        budgetMs: req.budgetMs,
      });
    }
    try {
      const frozen = freezeSnapshot(trip);
      const frozenPrev = freezeSnapshot(previous);
      const result = resolveTrip({
        trip: frozen,
        previous: frozenPrev,
        edit,
        seed: req.seed ?? 42,
        budgetMs: req.budgetMs,
        maxIterations: req.maxIterations,
        apiDurations: req.apiMatrix,
        apiProfile: req.apiProfile,
        onProgress: onProgress
          ? (itinerary) => {
              if (logging) bridgeLog("worker→main progress", { stats: itinerary.stats });
              onProgress(itinerary);
            }
          : undefined,
      });
      if (logging) bridgeLog("worker→main done", { stats: result.stats });
      onDone?.(result);
      return result;
    } catch (e) {
      bridgeLog("worker: resolve error", {
        error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      });
      throw e;
    }
  },
  cancelShadowSolves(jobId) {
    if (jobId === undefined || jobId >= activeShadowJobId) {
      if (logging) bridgeLog("worker: cancelShadowSolves", { jobId, activeShadowJobId });
      activeShadowJobId = 0;
    }
  },
  async evaluateBaseSuggestions(jobId, trip, baselineItinerary, req) {
    activeShadowJobId = jobId;
    if (logging) {
      bridgeLog("worker: evaluateBaseSuggestions start", {
        jobId,
        tripId: trip.id,
        places: trip.places.length,
      });
    }
    try {
      const frozenTrip = freezeSnapshot(trip);
      const frozenItin = freezeSnapshot(baselineItinerary);
      const signal = {
        get aborted() {
          return activeShadowJobId !== jobId;
        },
      };
      const suggestions = evaluateBaseSuggestions(frozenTrip, frozenItin, {
        seed: req.seed ?? 42,
        budgetMs: req.budgetMs ?? 100,
        signal,
      });
      if (logging) {
        bridgeLog("worker: evaluateBaseSuggestions done", {
          jobId,
          count: suggestions.length,
        });
      }
      return suggestions;
    } catch (e) {
      bridgeLog("worker: evaluateBaseSuggestions error", {
        error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
      });
      throw e;
    }
  },
};

export type SolveApiType = typeof api;

Comlink.expose(api);
