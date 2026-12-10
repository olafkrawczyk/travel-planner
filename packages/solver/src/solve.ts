import {
  type DayPlan,
  type Itinerary,
  type Leg,
  type Stop,
  type Trip,
  type UnscheduledReason,
  parseHHMM,
} from "@app/domain";
import { alns, evaluate, insertPlace, pinIndex, type State } from "./alns";
import { classifyUnscheduled, createExplainCache, explainUnscheduled } from "./explain";
import { clusterFirstSequence } from "./cluster";
import { giantTour } from "./giantTour";
import { buildProblem, type Problem } from "./matrix";
import { split } from "./split";
import { computeTimes, sequenceDay, type DayWindow } from "./sequence";
import { validateTripInput } from "./validate";

export interface SolveOptions {
  trip: Trip;
  /** Seed for the deterministic RNG. */
  seed?: number;
  /** ALNS wall-clock budget in ms (upper bound). */
  budgetMs?: number;
  /** ALNS iteration cap (determinism bound). Default 1000. */
  maxIterations?: number;
  /**
   * Optional prefetched routing-API (OSRM) duration matrix in MINUTES, indexed
   * in `buildProblem`'s node order (places first, then non-place base ids).
   * Pure data — fetched on the main thread; the solver never touches the
   * network. Precedence: override > api > heuristic (api entries are also
   * guarded for plausibility — see `resolveApiOrHeuristic` in matrix.ts).
   */
  apiDurations?: number[][];
  /**
   * The OSRM routing profile that actually produced `apiDurations` (e.g.
   * "foot"). Defaults to `DEFAULT_OSRM_PROFILE` ("foot") — the only profile
   * this app currently requests — and is used to honestly derive each api
   * entry's `mode`/explanation rather than asserting "walk" unconditionally.
   */
  apiProfile?: string;
  onProgress?: (itinerary: Itinerary) => void;
}

/**
 * Number of candidate seam edges tried when opening `giantTour`'s closed
 * cycle into the linear order `split` cuts into day segments — see
 * `bestRotationSplit`'s doc for why a small constant beats the O(N)
 * exhaustive rotation search this replaced.
 */
const ROTATION_CANDIDATES = 8;

/**
 * Pick the best way to linearize `tour` (a closed-cycle giant tour over
 * schedulable places only, no bases) for `split`'s day-segment DP, without
 * the O(N) exhaustive rotation search this replaces (that search, combined
 * with `split`'s own O(D·N²) DP, cost O(D·N³) — the dominant cost of a full
 * solve; see the perf-defect writeup this fixes).
 *
 * Why rotation matters at all: `split` treats its input as a plain linear
 * array and can only cut between two elements that are *consecutive in that
 * array* — it never considers the wraparound pair (tour[N-1], tour[0]) as a
 * candidate boundary, because after linearizing they are the two ends of the
 * array, not neighbours. So whichever cyclic edge of the tour happens to sit
 * at the rotation's seam is the ONE edge from the closed tour that is never
 * paid for and never replaced by a base detour — every other edge is either
 * kept (paid at its real travel cost) or cut (replaced by two base-return
 * legs) by the DP. Removing the tour's most expensive edge for free is
 * therefore the single best lever rotation gives the DP, which is exactly
 * what the old exhaustive search was (expensively) discovering by trial:
 * for N rotations it re-ran the full O(D·N²) DP just to find that the best
 * rotation is overwhelmingly the one that opens the cycle at its longest
 * edge (or very near it — ties and near-ties are common enough that a
 * single candidate risks picking a worse one by a hair).
 *
 * So instead of every rotation, this tries only the `ROTATION_CANDIDATES`
 * rotations that open the cycle at its longest edges (O(N log N) to rank all
 * N edges), each in both directions (`split` is not order-symmetric because
 * of appointments/opening windows) — a constant number of O(D·N²) DP calls,
 * making the whole selection O(N log N + D·N²) instead of O(D·N³). Verified
 * against the Tokyo/Warsaw fixtures to match or beat the old exhaustive
 * search's chosen split cost (see tokyo.test.ts/warsaw.test.ts).
 */
function bestRotationSplit(problem: Problem, tour: string[]): string[][] {
  const n = tour.length;
  if (n <= 1) return [tour];

  const edgeCosts = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    edgeCosts[i] = problem.matrix.minutes(tour[i]!, tour[(i + 1) % n]!);
  }
  const byEdgeCostDesc = Array.from({ length: n }, (_, i) => i).sort((a, b) => edgeCosts[b]! - edgeCosts[a]!);
  const cutStarts: number[] = [];
  for (const i of byEdgeCostDesc) {
    if (cutStarts.length >= Math.min(ROTATION_CANDIDATES, n)) break;
    cutStarts.push((i + 1) % n);
  }

  let bestSplitCost = Number.POSITIVE_INFINITY;
  let bestSegments: string[][] = [];
  for (const i of cutStarts) {
    const rotated = i === 0 ? tour : [...tour.slice(i), ...tour.slice(0, i)];
    const fwd = split(problem, rotated);
    if (fwd.cost < bestSplitCost) {
      bestSplitCost = fwd.cost;
      bestSegments = fwd.segments;
    }
    const rev = split(problem, [...rotated].reverse());
    if (rev.cost < bestSplitCost) {
      bestSplitCost = rev.cost;
      bestSegments = rev.segments;
    }
  }
  return bestSegments;
}

/**
 * Day index a place is anchored to: its appointment's day, else its forced
 * day, else the day whose `pinnedOrder` lists it. `-1` when the named day no
 * longer exists; `undefined` when the place is free to go anywhere.
 */
function anchorDayIdx(problem: Problem, id: string, dayIdxById: Map<string, number>): number | undefined {
  const p = problem.placesById.get(id);
  const named = p?.appointment?.dayId ?? p?.forceDayId;
  if (named) return dayIdxById.get(named) ?? -1;
  return pinIndex(problem).get(id)?.day;
}

/**
 * Full solve: heuristic matrix → giant tour → Prins split → per-day
 * sequencing → ALNS improvement. Emits the initial feasible itinerary via
 * onProgress before improving it (anytime behaviour).
 */
export function solve(opts: SolveOptions): Itinerary {
  validateTripInput(opts.trip);
  const problem = buildProblem(opts.trip, opts.apiDurations, opts.apiProfile);
  let segments: string[][] = [];
  if (problem.settings.solverStrategy === "clusterFirst") {
    segments = clusterFirstSequence(problem);
  } else {
    const tour = giantTour(problem);
    segments = bestRotationSplit(problem, tour);
  }

  const state: State = { days: [], pool: [] };
  const poolSet = new Set<string>();
  const dayIdxById = new Map<string, number>(problem.dayList.map((d, i) => [d.id, i]));
  // Places anchored to a specific day — appointment, Place.forceDayId, or a
  // day.pinnedOrder entry — are constructed on that day regardless of where
  // the tour split put them. A locked day keeps only its existing content;
  // a fresh solve has none, so it takes nothing but the places anchored to it.
  const candidates: string[][] = problem.dayList.map(() => []);
  const candidateSets: Set<string>[] = problem.dayList.map(() => new Set<string>());
  for (let d = 0; d < problem.dayList.length; d++) {
    for (const id of segments[d] ?? []) {
      const anchor = anchorDayIdx(problem, id, dayIdxById);
      if (anchor === undefined) {
        if (problem.dayList[d]!.locked) {
          state.pool.push(id);
          poolSet.add(id);
        } else {
          candidates[d]!.push(id);
          candidateSets[d]!.add(id);
        }
      } else if (anchor >= 0) {
        candidates[anchor]!.push(id);
        candidateSets[anchor]!.add(id);
      } else {
        state.pool.push(id); // anchored to a day that no longer exists
        poolSet.add(id);
      }
    }
  }
  for (const p of problem.places) {
    const anchor = anchorDayIdx(problem, p.id, dayIdxById);
    if (anchor !== undefined && anchor >= 0 && !candidateSets[anchor]!.has(p.id) && !poolSet.has(p.id)) {
      // Not in any segment (e.g. dropped by the clusterFirst sequencer).
      candidates[anchor]!.push(p.id);
      candidateSets[anchor]!.add(p.id);
    }
  }
  for (let d = 0; d < problem.dayList.length; d++) {
    const res = sequenceDay(problem, problem.dayList[d]!, candidates[d]!);
    state.days.push(res.order);
    for (const drop of res.dropped) {
      state.pool.push(drop.placeId);
      poolSet.add(drop.placeId);
    }
  }
  // Anything not scheduled in `state` goes to the pool.
  const scheduled = new Set(state.days.flat());
  for (const p of problem.places) {
    if (!scheduled.has(p.id) && !poolSet.has(p.id)) {
      state.pool.push(p.id);
      poolSet.add(p.id);
    }
  }

  if (opts.onProgress) opts.onProgress(finalize(problem, state, undefined));

  const { best } = alns(problem, state, {
    seed: opts.seed ?? 42,
    budgetMs: opts.budgetMs,
    maxIterations: opts.maxIterations,
    onProgress: opts.onProgress ? (s) => opts.onProgress!(finalize(problem, s, undefined)) : undefined,
  });
  repairPass(problem, best);
  return finalize(problem, best, undefined);
}

/**
 * Final priority-ordered repair pass (runs after ALNS in `solve` and
 * `resolve`): try a strict-feasible insertion for every pooled place, most
 * important first (must before want before nice, larger dwell first). This
 * guarantees no must-visit stays dropped while it would fit, strictly
 * feasible, on an allowed day that also holds lower-priority places.
 *
 * Places with `Place.forceDayId` are treated like a soft appointment: only
 * their forced day is tried, and that day's time budget is relaxed for the
 * forced place's own share only — the day's other places must still fit by
 * `day.end` (see `computeTimes`); hard constraints still apply.
 *
 * When `dayIdxs` is given (incremental resolve), only those days are tried —
 * untouched days stay verbatim — except for places in `anyDayIds` (places an
 * edit's re-sequence just dropped), which may go to any unlocked day: keeping
 * them confined to the edited day would leave them unscheduled while other
 * days have room.
 *
 * clusterFirst region protection (see `alns.ts`'s `regionCompatible`) is
 * bypassed here ONLY for must-priority places: the itinerary-solver spec
 * guarantees a must-priority place is unscheduled only when no feasible slot
 * exists anywhere, and region coherence is a quality preference that must
 * yield to that correctness guarantee. A want/nice-priority place has no
 * such guarantee — for those, this pass still respects region compatibility,
 * so a leftover low-priority place from one district is not dumped onto an
 * unrelated day's district just because it happens to fit in time; it stays
 * pooled (reported unscheduled) instead, same as it would if no day had
 * physical room for it.
 */
export function repairPass(problem: Problem, state: State, dayIdxs?: Set<number>, anyDayIds?: Set<string>): void {
  const clusterFirst = problem.settings?.solverStrategy === "clusterFirst";
  const sorted = state.pool
    .filter((id) => problem.placesById.has(id))
    .sort((a, b) => {
      const pa = problem.placesById.get(a)!;
      const pb = problem.placesById.get(b)!;
      if (pa.priority !== pb.priority) return pa.priority - pb.priority;
      return pb.dwellMin - pa.dwellMin;
    });
  const remaining: string[] = [];
  for (const id of sorted) {
    const p = problem.placesById.get(id)!;
    const respectRegions = clusterFirst && p.priority !== 1;
    let inserted = false;
    for (let d = 0; d < problem.dayList.length; d++) {
      const day = problem.dayList[d]!;
      if (day.locked) continue;
      if (dayIdxs && !dayIdxs.has(d) && !anyDayIds?.has(id)) continue;
      if (p.appointment && p.appointment.dayId !== day.id) continue;
      if (p.forceDayId && p.forceDayId !== day.id) continue;
      if (insertPlace(problem, state, d, id, false, respectRegions)) {
        inserted = true;
        break;
      }
    }
    if (!inserted) remaining.push(id);
  }
  state.pool = remaining;
}

export type Edit =
  | { type: "movePlace"; placeId: string }
  | { type: "dwellChange"; placeId: string }
  | { type: "dragToDay"; placeId: string; dayId: string }
  | { type: "forceInsert"; placeId: string; dayId: string }
  | { type: "full" };

export interface ResolveOptions extends Omit<SolveOptions, "trip"> {
  trip: Trip;
  /** The itinerary before the edit (used as the starting state). */
  previous: Itinerary;
  edit: Edit;
}

/**
 * Incremental re-solve: only affected (non-locked) days are re-optimized;
 * locked days keep their previous stops, order and times verbatim.
 * Drags involving locked days are no-ops.
 */
export function resolve(opts: ResolveOptions): Itinerary {
  const { trip, previous, edit } = opts;
  validateTripInput(trip);
  const problem = buildProblem(trip, opts.apiDurations, opts.apiProfile);

  // Reconstruct state from the previous itinerary.
  const prevByDay = new Map(previous.days.map((d) => [d.dayId, d]));
  const state: State = { days: trip.days.map(() => []), pool: [] };
  const dayIdxOfPlace = new Map<string, number>();
  // Locked days first: they keep their previous content verbatim (minus
  // places deleted from the trip) even when a place's appointment/force-day
  // now names another day — and a place they keep is claimed, so it can
  // never also appear on another day.
  const lockedFirst = trip.days.map((_, i) => i).sort((a, b) => Number(!!trip.days[b]!.locked) - Number(!!trip.days[a]!.locked));
  for (const i of lockedFirst) {
    const day = trip.days[i]!;
    const plan = prevByDay.get(day.id);
    const order = (plan?.stops ?? [])
      .map((s) => s.placeId)
      .filter((id) => {
        const p = problem.placesById.get(id);
        if (!p || problem.baseIdSet.has(id) || dayIdxOfPlace.has(id)) return false;
        if (day.locked) return true;
        // A place with an appointment or a force-day for another day cannot
        // stay on this day.
        return !(
          (p.appointment && p.appointment.dayId !== day.id) ||
          (p.forceDayId && p.forceDayId !== day.id)
        );
      });
    state.days[i] = order;
    for (const id of order) dayIdxOfPlace.set(id, i);
  }
  const scheduledSet = new Set(dayIdxOfPlace.keys());
  const poolSet = new Set<string>();
  for (const u of previous.unscheduled) {
    if (problem.placesById.has(u.placeId) && !scheduledSet.has(u.placeId) && !poolSet.has(u.placeId)) {
      state.pool.push(u.placeId);
      poolSet.add(u.placeId);
    }
  }
  for (const p of problem.places) {
    if (!scheduledSet.has(p.id) && !poolSet.has(p.id)) {
      state.pool.push(p.id);
      poolSet.add(p.id);
    }
  }

  // Matrix row/column refresh for the touched place (incremental update path).
  if (edit.type === "movePlace" || edit.type === "dwellChange") {
    problem.matrix.updateNode(edit.placeId);
  }

  // Determine affected days per edit type.
  const activeDays = new Set<number>();
  const unlocked = (i: number) => !trip.days[i]!.locked;
  const dayIdxById = new Map<string, number>(trip.days.map((d, i) => [d.id, i]));

  if (edit.type === "full") {
    trip.days.forEach((_, i) => {
      if (unlocked(i)) activeDays.add(i);
    });
  } else if (edit.type === "dragToDay") {
    const targetIdx = dayIdxById.get(edit.dayId) ?? -1;
    const sourceIdx = dayIdxOfPlace.get(edit.placeId);
    const inPool = sourceIdx === undefined && poolSet.has(edit.placeId);
    const sourceOk = sourceIdx === undefined ? inPool : unlocked(sourceIdx);
    if (targetIdx >= 0 && unlocked(targetIdx) && sourceOk) {
      if (sourceIdx !== undefined) {
        state.days[sourceIdx] = state.days[sourceIdx]!.filter((id) => id !== edit.placeId);
        activeDays.add(sourceIdx);
      } else {
        state.pool = state.pool.filter((id) => id !== edit.placeId);
        poolSet.delete(edit.placeId);
        // The caller may have already recorded the drag on the place
        // (forceDayId = target), which filtered it off its previous day during
        // reconstruction above. That day still lost a stop, so re-optimize it
        // too (fill the freed time) — unless it's locked.
        const prevDayId = previous.days.find((d) => d.stops.some((s) => s.placeId === edit.placeId))?.dayId;
        const prevIdx = prevDayId === undefined ? -1 : (dayIdxById.get(prevDayId) ?? -1);
        if (prevIdx >= 0 && prevIdx !== targetIdx && unlocked(prevIdx)) activeDays.add(prevIdx);
      }
      state.days[targetIdx] = [...(state.days[targetIdx] ?? []), edit.placeId];
      activeDays.add(targetIdx);
    }
    // Locked day involved (or unknown day): no-op — locked days stay untouched.
  } else if (edit.type === "forceInsert") {
    // Best-effort forced insertion: cheapest HARD-feasible position on the
    // target day, relaxing that day's soft time budget (appointments and
    // opening windows still block). If nothing hard-feasible exists, the
    // place stays unscheduled.
    const targetIdx = dayIdxById.get(edit.dayId) ?? -1;
    const p = problem.placesById.get(edit.placeId);
    const sourceIdx = dayIdxOfPlace.get(edit.placeId);
    const sourceOk = sourceIdx === undefined || unlocked(sourceIdx);
    if (targetIdx >= 0 && p && unlocked(targetIdx) && sourceOk && !(p.appointment && p.appointment.dayId !== edit.dayId)) {
      // Move, never copy: take the place off whichever day holds it now (that
      // day is re-sequenced too) as well as the pool.
      if (sourceIdx !== undefined && sourceIdx !== targetIdx) {
        state.days[sourceIdx] = state.days[sourceIdx]!.filter((id) => id !== edit.placeId);
        activeDays.add(sourceIdx);
      }
      state.days[targetIdx] = (state.days[targetIdx] ?? []).filter((id) => id !== edit.placeId);
      state.pool = state.pool.filter((id) => id !== edit.placeId);
      poolSet.delete(edit.placeId);
      if (!insertPlace(problem, state, targetIdx, edit.placeId, true)) {
        state.pool.push(edit.placeId);
        poolSet.add(edit.placeId);
      }
      activeDays.add(targetIdx);
    }
    // Unknown day, locked target or locked source: no-op.
  } else {
    // movePlace / dwellChange: only the day currently holding the place.
    const sourceIdx = dayIdxOfPlace.get(edit.placeId);
    if (sourceIdx !== undefined && unlocked(sourceIdx)) activeDays.add(sourceIdx);
  }

  // Re-sequence affected days (starting from their current order).
  const droppedByResequence = new Set<string>();
  for (const d of activeDays) {
    const res = sequenceDay(problem, problem.dayList[d]!, state.days[d] ?? []);
    state.days[d] = res.order;
    for (const drop of res.dropped) {
      droppedByResequence.add(drop.placeId);
      if (!poolSet.has(drop.placeId)) {
        state.pool.push(drop.placeId);
        poolSet.add(drop.placeId);
      }
    }
  }
  // Remove now-scheduled places from the pool.
  const sched2 = new Set(state.days.flat());
  state.pool = state.pool.filter((id) => !sched2.has(id));

  const { best } = alns(problem, state, {
    seed: opts.seed ?? 42,
    budgetMs: opts.budgetMs ?? 100,
    maxIterations: opts.maxIterations ?? 300,
    activeDays,
    // A drag is an explicit user placement: the dragged place must stay on the
    // target day through ruin/recreate.
    pinnedToDay: edit.type === "dragToDay" ? new Map([[edit.placeId, trip.days.findIndex((d) => d.id === edit.dayId)]]) : undefined,
    onProgress: opts.onProgress
      ? (s) => opts.onProgress!(finalize(problem, s, previous))
      : undefined,
  });
  repairPass(problem, best, activeDays, droppedByResequence);
  return finalize(problem, best, previous);
}

/**
 * Build the final Itinerary from a State. Locked days are copied verbatim
 * from `previous` (when available and still matching the state — a place
 * deleted from the trip forces a recompute); every other day's stops/legs are computed
 * by forward time propagation over its order — no re-optimization here, so
 * progress callbacks stay cheap.
 */
export function finalize(problem: Problem, rawState: State, previous: Itinerary | undefined): Itinerary {
  const state = uniqueState(problem, rawState);
  const prevByDay = new Map<string, DayPlan>(previous?.days.map((d) => [d.dayId, d]) ?? []);
  const unscheduled: { placeId: string; reason: UnscheduledReason; explanation: string }[] = [];
  let totalTravel = 0;
  let totalWait = 0;
  const explainCache = createExplainCache();

  const days: DayPlan[] = problem.dayList.map((day, d) => {
    const prev = prevByDay.get(day.id);
    const order = state.days[d] ?? [];
    if (day.locked && prev && sameOrder(prev.stops.map((st) => st.placeId), order)) {
      totalTravel += prev.legs.reduce((acc, l) => acc + l.minutes, 0);
      totalWait += prev.stops.reduce((acc, s) => acc + s.waitMin, 0);
      return prev;
    }
    const times = computeTimes(problem, day as DayWindow, order);
    const dayEndMin = parseHHMM(day.end);
    const endForFree = times.feasible ? times.endMin : parseHHMM(day.start);
    explainCache.dayFreeMin.set(d, dayEndMin - endForFree);
    totalTravel += times.travelMin;
    totalWait += times.waitMin;
    if (order.length > 0 && times.stops.length === 0) {
      // Infeasible order (e.g. stale wrong-day appointment): report as unscheduled.
      for (const id of order) {
        const reason = classifyUnscheduled(problem, state, id);
        unscheduled.push({
          placeId: id,
          reason,
          explanation: explainUnscheduled(problem, state, id, reason, explainCache),
        });
      }
    }
    return {
      dayId: day.id,
      stops: times.stops,
      legs: times.legs,
      // Negative slack marks a day forced past its soft end time (the UI
      // flags it); feasible days always have slack ≥ 0.
      slackMin: Number.isFinite(times.endMin) ? Math.round(dayEndMin - times.endMin) : 0,
    };
  });

  for (const id of state.pool) {
    if (!problem.placesById.has(id)) continue;
    const reason = classifyUnscheduled(problem, state, id);
    unscheduled.push({
      placeId: id,
      reason,
      explanation: explainUnscheduled(problem, state, id, reason, explainCache),
    });
  }

  const evalResult = evaluate(problem, state);
  return {
    days,
    unscheduled,
    stats: {
      totalTravelMin: round(totalTravel),
      totalWaitMin: round(totalWait),
      score: round(evalResult.objective),
    },
  };
}

function sameOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Final invariant: every place id appears at most once across all days plus
 * the pool. Locked days win (they are shown verbatim), then earlier days; a
 * scheduled place is dropped from the pool. Returns a copy.
 */
function uniqueState(problem: Problem, state: State): State {
  const seen = new Set<string>();
  const days: string[][] = state.days.map(() => []);
  const order = state.days.map((_, i) => i).sort(
    (a, b) => Number(!!problem.dayList[b]?.locked) - Number(!!problem.dayList[a]?.locked) || a - b,
  );
  for (const d of order) {
    days[d] = state.days[d]!.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
  }
  const pool = state.pool.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
  return { days, pool };
}

function round(x: number): number {
  return Math.round(x * 10) / 10;
}

export type { Stop, Leg };
