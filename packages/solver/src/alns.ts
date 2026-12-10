import type { UnscheduledReason } from "@app/domain";
import { parseHHMM } from "@app/domain";
import { mulberry32, pick, randInt, shuffle, type Rng } from "./rng";
import { type Problem, reasonFor } from "./matrix";
import { budgetOverrunMin, computeTimes, sequenceDay } from "./sequence";

/** Solver state: ordered place ids per day index, plus the unscheduled pool. */
export interface State {
  days: string[][];
  pool: string[];
}

export interface Evaluation {
  objective: number;
  travelMin: number;
  waitMin: number;
  mustDropped: number;
  niceDropped: number;
  /**
   * Total absolute deviation of per-day utilisation from the trip's mean
   * utilisation, scaled to minutes by the mean day-window length — see
   * `dayUtilisation` below. This is the term `w.dayImbalance` weights in the
   * objective.
   */
  imbalance: number;
  /**
   * Diagnostic only (not weighted into the objective): the raw max-min
   * spread of per-day utilisation, 0..1+. Useful for reporting "how uneven is
   * this trip" without the smoothing `imbalance` applies.
   */
  utilisationSpread: number;
  /** Total minutes days run past their soft end (forced places' own share excluded). */
  overBudgetMin: number;
}

const BIG_PENALTY = 1e9;

/**
 * A day's committed-time utilisation: the fraction of its start-to-end
 * window actually consumed by travel + dwell + wait (`endMin - dayStart`
 * over `dayEnd - dayStart`). Working in utilisation rather than raw minutes
 * makes days with different `start`/`end` windows comparable — a day with a
 * short window that is completely full is exactly as "loaded" as a long
 * window that is completely full, whereas a raw-minutes comparison would
 * call the long day emptier. Force-relaxed / over-budget days can push this
 * above 1; that is intentional (see `mostLoadedDay`). Returns `null` for a
 * hard-infeasible order (`endMin` is `+Infinity`) so callers can exclude it
 * instead of propagating `Infinity`/`NaN` into the objective — infeasible
 * days are already charged `BIG_PENALTY` in `evaluate`.
 */
function utilisationOf(dayStart: number, dayEnd: number, endMin: number): number {
  const windowMin = Math.max(1, dayEnd - dayStart);
  return (endMin - dayStart) / windowMin;
}

/**
 * Per-day contribution to `evaluate`'s objective, cheap to cache: everything
 * `evaluate` needs from one day's `computeTimes` call. See `EvalCache` for
 * why this is split out — a day whose order is untouched for the lifetime of
 * an `alns` run never needs this recomputed.
 */
export interface DayStat {
  travelMin: number;
  waitMin: number;
  overBudgetMin: number;
  infeasible: boolean;
  /** null when the day is hard-infeasible (endMin is +Infinity) — see `evaluate`'s matching comment. */
  util: number | null;
  window: number;
}

export function dayStatFromTimes(
  problem: Problem,
  dayIdx: number,
  times: ReturnType<typeof computeTimes>,
): DayStat {
  const day = problem.dayList[dayIdx]!;
  // Forced places (forceDayId === day.id) opted into ending past `day.end`,
  // but only for their own share: `budgetEndMin` is the end of the day's
  // non-forced content, so any overrun by non-forced places is still charged
  // (same rule as `computeTimes`' feasibility check).
  const dayStart = parseHHMM(day.start);
  const dayEnd = parseHHMM(day.end);
  const overBudgetMin = budgetOverrunMin(problem, day, times);
  // An infeasible day's endMin is +Infinity (sequence.ts); excluding it here
  // keeps the imbalance term finite so BIG_PENALTY alone (below) grades
  // infeasibility — one infinite endMin must not make every infeasible
  // state compare equal, nor poison the objective into Infinity/NaN (which
  // would silently disable simulated annealing in `alns` below).
  const util = Number.isFinite(times.endMin) ? utilisationOf(dayStart, dayEnd, times.endMin) : null;
  return {
    travelMin: times.travelMin,
    waitMin: times.waitMin,
    overBudgetMin,
    infeasible: !times.feasible,
    util,
    window: Math.max(1, dayEnd - dayStart),
  };
}

export function computeDayStat(problem: Problem, dayIdx: number, order: string[]): DayStat {
  const day = problem.dayList[dayIdx]!;
  return dayStatFromTimes(problem, dayIdx, computeTimes(problem, day, order));
}

function countPoolDropped(problem: Problem, pool: readonly string[]): { mustDropped: number; niceDropped: number } {
  let mustDropped = 0;
  let niceDropped = 0;
  for (let i = 0; i < pool.length; i++) {
    const p = problem.placesById.get(pool[i]!);
    if (!p) continue;
    if (p.priority === 1) mustDropped++;
    else niceDropped++;
  }
  return { mustDropped, niceDropped };
}

function buildDayStats(problem: Problem, state: State, cache?: EvalCache): DayStat[] {
  const len = problem.dayList.length;
  const stats = new Array<DayStat>(len);
  for (let d = 0; d < len; d++) {
    stats[d] = cache?.staticStats.get(d) ?? computeDayStat(problem, d, state.days[d] ?? []);
  }
  return stats;
}

function stayGroupImbalance(problem: Problem, dayStats: readonly DayStat[]): number {
  let imbalance = 0;
  const groups = problem.stayGroups;
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!;
    let count = 0;
    let utilSum = 0;
    let windowSum = 0;
    for (let i = 0; i < group.length; i++) {
      const s = dayStats[group[i]!];
      if (s && s.util !== null) {
        count++;
        utilSum += s.util;
        windowSum += s.window;
      }
    }
    if (count > 1) {
      const mean = utilSum / count;
      let totalAbsDev = 0;
      for (let i = 0; i < group.length; i++) {
        const s = dayStats[group[i]!];
        if (s && s.util !== null) totalAbsDev += Math.abs(s.util - mean);
      }
      imbalance += totalAbsDev * (windowSum / count);
    }
  }
  return imbalance;
}

/**
 * Scalar objective computed directly from precomputed per-day stats and pool
 * drop counts — zero allocations, used inside incremental balance operators,
 * the `alns` loop, and `finalize`.
 */
export function objectiveFromDayStats(
  problem: Problem,
  dayStats: readonly DayStat[],
  poolMustDropped: number,
  poolNiceDropped: number,
): number {
  let travelMin = 0;
  let waitMin = 0;
  let infeasibleDays = 0;
  let overBudgetMin = 0;
  for (let d = 0; d < dayStats.length; d++) {
    const stat = dayStats[d]!;
    travelMin += stat.travelMin;
    waitMin += stat.waitMin;
    if (stat.infeasible) infeasibleDays++;
    overBudgetMin += stat.overBudgetMin;
  }
  const w = problem.weights;
  const dayImbalanceWeight = problem.settings?.solverStrategy === "clusterFirst" ? 0 : w.dayImbalance;
  const imbalance = dayImbalanceWeight !== 0 ? stayGroupImbalance(problem, dayStats) : 0;
  return (
    w.travel * travelMin +
    w.wait * waitMin +
    w.mustDropped * poolMustDropped +
    w.niceDropped * poolNiceDropped +
    dayImbalanceWeight * imbalance +
    w.overBudget * overBudgetMin +
    infeasibleDays * BIG_PENALTY
  );
}

/**
 * Cache of `DayStat`s for days that are guaranteed not to change for the
 * lifetime of one `alns` run: everything outside that run's `activeDays`.
 * `ruin`/`recreate`/`relocateDay`/`swapDays` only ever mutate `state.days[d]`
 * for `d` in `activeDays` (locked days and days excluded from an incremental
 * resolve's blast radius are never touched) — so those days' `computeTimes`
 * result is invariant across every iteration of the run, and recomputing it
 * on every `evaluate` call (this cache's whole reason to exist) was pure
 * waste: an `evaluate` call inside `relocateDay`/`swapDays`'s nested
 * candidate loops recomputed EVERY day, including untouched ones, so one
 * balance-operator attempt cost O(n²·D) full-objective evaluations — see the
 * perf-defect writeup this fixes. `evaluate`'s own default behaviour
 * (`cache` omitted) is unchanged: a fresh `DayStat` for every day, so every
 * existing caller that evaluates a one-off state (tests, `finalize`) is
 * unaffected.
 */
export interface EvalCache {
  readonly staticStats: ReadonlyMap<number, DayStat>;
}

/** Build an `EvalCache` for an `alns` run over `activeDays` — see `EvalCache`'s doc. */
export function buildEvalCache(problem: Problem, state: State, activeDays: readonly number[]): EvalCache {
  const activeSet = new Set(activeDays);
  const staticStats = new Map<number, DayStat>();
  for (let d = 0; d < problem.dayList.length; d++) {
    if (!activeSet.has(d)) staticStats.set(d, computeDayStat(problem, d, state.days[d] ?? []));
  }
  return { staticStats };
}

export function evaluate(problem: Problem, state: State, cache?: EvalCache): Evaluation {
  let travelMin = 0;
  let waitMin = 0;
  let infeasibleDays = 0;
  let overBudgetMin = 0;
  const dayStats = buildDayStats(problem, state, cache);
  for (let d = 0; d < dayStats.length; d++) {
    const stat = dayStats[d]!;
    travelMin += stat.travelMin;
    waitMin += stat.waitMin;
    if (stat.infeasible) infeasibleDays++;
    overBudgetMin += stat.overBudgetMin;
  }
  const { mustDropped, niceDropped } = countPoolDropped(problem, state.pool);
  const imbalance = stayGroupImbalance(problem, dayStats);
  let utilisationSpread = 0;
  for (let g = 0; g < problem.stayGroups.length; g++) {
    const group = problem.stayGroups[g]!;
    let count = 0;
    let minUtil = Number.POSITIVE_INFINITY;
    let maxUtil = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < group.length; i++) {
      const s = dayStats[group[i]!];
      if (s && s.util !== null) {
        count++;
        if (s.util < minUtil) minUtil = s.util;
        if (s.util > maxUtil) maxUtil = s.util;
      }
    }
    if (count > 1 && maxUtil - minUtil > utilisationSpread) utilisationSpread = maxUtil - minUtil;
  }
  const w = problem.weights;
  const dayImbalanceWeight = problem.settings?.solverStrategy === "clusterFirst" ? 0 : w.dayImbalance;
  const objective =
    w.travel * travelMin +
    w.wait * waitMin +
    w.mustDropped * mustDropped +
    w.niceDropped * niceDropped +
    dayImbalanceWeight * imbalance +
    w.overBudget * overBudgetMin +
    infeasibleDays * BIG_PENALTY;
  return { objective, travelMin, waitMin, mustDropped, niceDropped, imbalance, utilisationSpread, overBudgetMin };
}

/**
 * Clone `s`. With `activeDays` given, only those days' arrays are copied —
 * every other day is shared by reference with the source state. That is
 * only safe because a day outside `activeDays` is, by construction, never
 * mutated for the lifetime of one `alns` run (see `EvalCache`'s doc for the
 * same invariant on the evaluation side) — every mutator here (`ruin`,
 * `recreate`, `relocateDay`, `swapDays`) restricts itself to `activeDays`.
 * Without `activeDays` (the default — every existing caller outside the
 * `alns` hot loop), behaviour is unchanged: a full deep copy.
 */
export function cloneState(s: State, activeDays?: readonly number[]): State {
  const days = s.days.slice();
  if (!activeDays) {
    for (let i = 0; i < days.length; i++) days[i] = days[i]!.slice();
  } else {
    for (let i = 0; i < activeDays.length; i++) {
      const d = activeDays[i]!;
      if (d >= 0 && d < days.length) days[d] = days[d]!.slice();
    }
  }
  return { days, pool: s.pool.slice() };
}

/**
 * Where each `day.pinnedOrder` member is pinned: its day index and its rank
 * in that day's pinned order. A place listed on several days is pinned to
 * the first; a pin that contradicts the place's appointment or forced day is
 * ignored (those are harder constraints). Cached per problem.
 */
const pinCache = new WeakMap<Problem, Map<string, { day: number; rank: number }>>();
export function pinIndex(problem: Problem): Map<string, { day: number; rank: number }> {
  let idx = pinCache.get(problem);
  if (idx) return idx;
  idx = new Map();
  const schedulable = new Map(problem.places.map((p) => [p.id, p]));
  problem.dayList.forEach((day, d) => {
    (day.pinnedOrder ?? []).forEach((id, rank) => {
      if (idx!.has(id)) return;
      const p = schedulable.get(id);
      if (!p) return;
      if (p.appointment && p.appointment.dayId !== day.id) return;
      if (p.forceDayId && p.forceDayId !== day.id) return;
      idx!.set(id, { day: d, rank });
    });
  });
  pinCache.set(problem, idx);
  return idx;
}

/** Whether `order` keeps day `dayIdx`'s pinned places in their pinned relative order. */
export function respectsPinnedOrder(problem: Problem, dayIdx: number, order: string[]): boolean {
  if (!(problem.dayList[dayIdx]?.pinnedOrder?.length)) return true;
  const pins = pinIndex(problem);
  let last = -1;
  for (const id of order) {
    const pin = pins.get(id);
    if (!pin || pin.day !== dayIdx) continue;
    if (pin.rank < last) return false;
    last = pin.rank;
  }
  return true;
}

/**
 * Remove `q` places from active, unlocked days using the chosen strategy.
 * Places in `pinnedToDay`, and `day.pinnedOrder` members on their pinned
 * day, are never removed. Returns the removed place ids
 * (day lists modified in place).
 */
function ruin(
  problem: Problem,
  state: State,
  rng: Rng,
  activeDays: number[],
  pinnedToDay?: Map<string, number>,
  changedDays?: Uint8Array,
): string[] {
  const scheduled: { dayIdx: number; pos: number; id: string }[] = [];
  for (let ai = 0; ai < activeDays.length; ai++) {
    const d = activeDays[ai]!;
    const list = state.days[d] ?? [];
    for (let pos = 0; pos < list.length; pos++) {
      scheduled.push({ dayIdx: d, pos, id: list[pos]! });
    }
  }
  if (scheduled.length === 0) return [];

  const q = Math.max(1, Math.round(scheduled.length * (0.1 + rng() * 0.1)));
  const removed: string[] = [];

  // day.pinnedOrder members sitting on their pinned day are as immovable as
  // drag pins (same rule as `isProtected` for the balance operators).
  const pins = pinIndex(problem);
  const onPinnedDay: string[] = [];
  for (let i = 0; i < scheduled.length; i++) {
    const s = scheduled[i]!;
    if (pins.get(s.id)?.day === s.dayIdx) onPinnedDay.push(s.id);
  }

  let victims: Set<string>;
  const strategy = randInt(rng, 3);
  if (strategy === 0) {
    // Random ruin
    const shuffled = shuffle(rng, scheduled.map((s) => s.id));
    victims = new Set(shuffled.slice(0, q));
  } else if (strategy === 1) {
    // Geographic ruin: a random place plus its nearest neighbours.
    const seedEntry = pick(rng, scheduled);
    const distances = scheduled
      .map((s) => ({
        id: s.id,
        dist: problem.matrix.minutes(seedEntry.id, s.id),
      }))
      .sort((a, b) => a.dist - b.dist);
    victims = new Set<string>();
    const lim = Math.min(q, distances.length);
    for (let i = 0; i < lim; i++) victims.add(distances[i]!.id);
  } else {
    // Worst-detour ruin: places whose removal saves the most travel.
    const scored = scheduled
      .map((s) => {
        const list = state.days[s.dayIdx]!;
        const prev = s.pos > 0 ? list[s.pos - 1]! : entryNode(problem, s.dayIdx);
        const next = s.pos < list.length - 1 ? list[s.pos + 1]! : exitNode(problem, s.dayIdx);
        const withIt =
          problem.matrix.minutesForDay(prev, s.id, s.dayIdx) + problem.matrix.minutesForDay(s.id, next, s.dayIdx);
        const withoutIt = problem.matrix.minutesForDay(prev, next, s.dayIdx);
        return { id: s.id, saving: withIt - withoutIt };
      })
      .sort((a, b) => b.saving - a.saving);
    victims = new Set<string>();
    const lim = Math.min(q, scored.length);
    for (let i = 0; i < lim; i++) victims.add(scored[i]!.id);
  }

  if (pinnedToDay) for (const id of pinnedToDay.keys()) victims.delete(id);
  for (let i = 0; i < onPinnedDay.length; i++) victims.delete(onPinnedDay[i]!);

  // Single-pass partition: skip allocating a new array for days with no victims.
  for (let ai = 0; ai < activeDays.length; ai++) {
    const d = activeDays[ai]!;
    const before = state.days[d];
    if (!before || before.length === 0) continue;
    let kept: string[] | null = null;
    for (let i = 0; i < before.length; i++) {
      const id = before[i]!;
      if (victims.has(id)) {
        if (kept === null) kept = before.slice(0, i);
        removed.push(id);
      } else if (kept !== null) {
        kept.push(id);
      }
    }
    if (kept !== null) {
      state.days[d] = kept;
      if (changedDays) changedDays[d] = 1;
    }
  }
  return removed;
}

export function entryNode(problem: Problem, dayIdx: number): string {
  const day = problem.dayList[dayIdx]!;
  return day.startLocation === "base" ? day.baseStartId : day.startLocation;
}

export function exitNode(problem: Problem, dayIdx: number): string {
  const day = problem.dayList[dayIdx]!;
  return day.endLocation === "base" ? day.baseEndId : day.endLocation;
}

/** Cheapest-feasible insertion of `placeId` across the given days; mutates state. */
export const DEFAULT_UNDER_LOAD_THRESHOLD = 0.65;

/**
 * Whether `placeId` may join day `dayIdx` under clusterFirst region
 * protection (per `design.md` Decisions 2 & 3 in the refine-cluster-first
 * change).
 *
 * A place with no `region` is a free agent: it never blocks, and is never
 * blocked. A day with no established region yet (empty, or every current
 * occupant is unregioned) accepts anything.
 *
 * Otherwise, the day already contains one or more established regions. The
 * candidate place may join if:
 * 1. Its `region` is already present on the day (resolves the mixed-day
 *    lockout bug where days initialized with >1 region locked out subsequent
 *    places from both regions).
 * 2. Or, its `region` is geographically adjacent (via centroid distance in
 *    `problem.regionAdjacency`) to ANY of the regions currently established
 *    on the day.
 * 3. Or, the day's current utilization (sum of occupants' dwell time over day
 *    window duration) is below `utilizationThreshold` (default 0.65) and the
 *    candidate place is low-priority (priority !== 1).
 */
function regionCompatibleList(
  problem: Problem,
  dayIdx: number,
  list: readonly string[],
  placeId: string,
  utilizationThreshold: number = DEFAULT_UNDER_LOAD_THRESHOLD,
): boolean {
  const candidate = problem.placesById.get(placeId);
  const region = candidate?.region;
  if (!region) return true;
  if (list.length === 0) return true;

  const adj = problem.regionAdjacency;
  const candAdj = adj?.get(region);
  let hasAnyRegion = false;
  let dwellSum = 0;

  for (let i = 0; i < list.length; i++) {
    const p = problem.placesById.get(list[i]!);
    if (!p) continue;
    dwellSum += p.dwellMin;
    const r = p.region;
    if (!r) continue;
    hasAnyRegion = true;
    if (r === region) return true;
    if (candAdj?.has(r) || adj?.get(r)?.has(region)) return true;
  }

  // A day with only unregioned places accepts any region.
  if (!hasAnyRegion) return true;

  // Under-utilized day bypass: allow low-priority places on days loaded below threshold.
  if (utilizationThreshold > 0 && (candidate.priority ?? 2) !== 1) {
    const day = problem.dayList[dayIdx];
    if (day) {
      const dayWindowMin = Math.max(1, parseHHMM(day.end) - parseHHMM(day.start));
      if (dwellSum / dayWindowMin < utilizationThreshold) {
        return true;
      }
    }
  }

  return false;
}

export function regionCompatible(
  problem: Problem,
  state: State,
  dayIdx: number,
  placeId: string,
  utilizationThreshold: number = DEFAULT_UNDER_LOAD_THRESHOLD,
): boolean {
  return regionCompatibleList(problem, dayIdx, state.days[dayIdx] ?? [], placeId, utilizationThreshold);
}

function insertAt(list: readonly string[], pos: number, id: string): string[] {
  const out = new Array<string>(list.length + 1);
  for (let i = 0; i < pos; i++) out[i] = list[i]!;
  out[pos] = id;
  for (let i = pos; i < list.length; i++) out[i + 1] = list[i]!;
  return out;
}

function removeItem(list: readonly string[], id: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const x = list[i]!;
    if (x !== id) out.push(x);
  }
  return out;
}

/**
 * Find the cheapest feasible insertion position of `placeId` into `list` on
 * `dayIdx`, returning both the winning index and its already-computed `DayStat`.
 * Computes the valid pin bracket `[minPos, maxPos]` once in O(L) and reuses a
 * single scratch array across positions.
 */
function bestInsertion(
  problem: Problem,
  dayIdx: number,
  list: readonly string[],
  placeId: string,
  relaxBudget = false,
  respectRegions = false,
): { pos: number; stat: DayStat } | null {
  const day = problem.dayList[dayIdx]!;
  // Locked days are never modified by insertion.
  if (day.locked) return null;
  // A day.pinnedOrder member may only ever sit on its pinned day.
  const pin = pinIndex(problem).get(placeId);
  if (pin && pin.day !== dayIdx) return null;
  if (respectRegions && !regionCompatibleList(problem, dayIdx, list, placeId)) return null;

  const len = list.length;
  let minPos = 0;
  let maxPos = len;
  if (pin !== undefined) {
    const pins = pinIndex(problem);
    let lastRank = -1;
    for (let i = 0; i < len; i++) {
      const p = pins.get(list[i]!);
      if (!p || p.day !== dayIdx) continue;
      if (p.rank < lastRank) return null;
      lastRank = p.rank;
      if (p.rank < pin.rank) {
        minPos = i + 1;
      } else if (p.rank > pin.rank && maxPos === len) {
        maxPos = i;
      }
    }
    if (minPos > maxPos) return null;
  }

  const trial = new Array<string>(len + 1);
  for (let i = 0; i < minPos; i++) trial[i] = list[i]!;
  trial[minPos] = placeId;
  for (let i = minPos; i < len; i++) trial[i + 1] = list[i]!;

  const wTravel = problem.weights.travel;
  const wWait = problem.weights.wait;
  let bestPos = -1;
  let bestCost = Number.POSITIVE_INFINITY;
  let bestTimes: ReturnType<typeof computeTimes> | null = null;
  for (let pos = minPos; pos <= maxPos; pos++) {
    if (pos > minPos) {
      trial[pos - 1] = list[pos - 1]!;
      trial[pos] = placeId;
    }
    const times = computeTimes(problem, day, trial, relaxBudget);
    if (!times.feasible) continue;
    const cost = wTravel * times.travelMin + wWait * times.waitMin;
    if (cost < bestCost) {
      bestCost = cost;
      bestPos = pos;
      bestTimes = times;
    }
  }
  if (bestPos < 0 || !bestTimes) return null;
  return { pos: bestPos, stat: dayStatFromTimes(problem, dayIdx, bestTimes) };
}

/**
 * Cheapest-feasible insertion of `placeId` across the given day; mutates
 * state. `respectRegions` (clusterFirst only — see `regionCompatible`)
 * refuses the day outright when the place's region would newly mix with an
 * already-established, different region there; callers that must never be
 * blocked by region coherence (the final repair pass, explicit force-insert)
 * leave it at the default `false`. Never inserts into a locked day, never puts
 * a `day.pinnedOrder` member on another day, and never picks a position that
 * changes the pinned relative order.
 */
export function insertPlace(
  problem: Problem,
  state: State,
  dayIdx: number,
  placeId: string,
  relaxBudget = false,
  respectRegions = false,
): boolean {
  const list = state.days[dayIdx] ?? [];
  const res = bestInsertion(problem, dayIdx, list, placeId, relaxBudget, respectRegions);
  if (!res) return false;
  state.days[dayIdx] = insertAt(list, res.pos, placeId);
  return true;
}

/**
 * Overrun minutes past the day's soft end for the given order, not counting
 * forced places' own share (they opted in — see `computeTimes`) — 0 for
 * hard-infeasible orders (already charged `BIG_PENALTY`).
 */
export function overMinutes(problem: Problem, dayIdx: number, order: string[]): number {
  const day = problem.dayList[dayIdx]!;
  return budgetOverrunMin(problem, day, computeTimes(problem, day, order));
}

/**
 * A place that must never be relocated by the balance operators: pinned
 * (day.pinnedOrder), appointment-bound, force-inserted, or explicitly pinned
 * to its day through a drag (`pinnedToDay`).
 */
function isProtected(
  problem: Problem,
  dayIdx: number,
  id: string,
  pinnedToDay?: Map<string, number>,
): boolean {
  const day = problem.dayList[dayIdx]!;
  const p = problem.placesById.get(id);
  return (
    (day.pinnedOrder?.includes(id) ?? false) ||
    !!p?.appointment ||
    !!p?.forceDayId ||
    (pinnedToDay?.has(id) ?? false)
  );
}

const MIN_LOAD_GAP = 0.15;

interface DonorInfo {
  dayIdx: number;
  overBudget: boolean;
  utilisation: number;
}

/**
 * The active, unlocked day to draw work from, computed directly from cached
 * per-day stats (0 `computeTimes` calls). Over-budget days take priority over
 * ordinary utilisation imbalance.
 */
function mostLoadedDayFromStats(
  problem: Problem,
  dayStats: readonly DayStat[],
  activeDays: readonly number[],
): DonorInfo | null {
  let worst = -1;
  let worstOver = 0;
  for (let i = 0; i < activeDays.length; i++) {
    const d = activeDays[i]!;
    if (problem.dayList[d]!.locked) continue;
    const over = dayStats[d]!.overBudgetMin;
    if (over > worstOver) {
      worstOver = over;
      worst = d;
    }
  }
  if (worst >= 0) {
    const util = dayStats[worst]!.util ?? Number.POSITIVE_INFINITY;
    return { dayIdx: worst, overBudget: true, utilisation: util };
  }
  let best = -1;
  let bestUtil = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < activeDays.length; i++) {
    const d = activeDays[i]!;
    if (problem.dayList[d]!.locked) continue;
    const util = dayStats[d]!.util;
    if (util === null) continue;
    if (util > bestUtil) {
      bestUtil = util;
      best = d;
    }
  }
  return best >= 0 ? { dayIdx: best, overBudget: false, utilisation: bestUtil } : null;
}

/**
 * Whether `target` is a legitimate balance-operator recipient for `donor`,
 * using cached per-day stats (0 `computeTimes` calls).
 */
function candidateRecipientFromStats(
  problem: Problem,
  dayStats: readonly DayStat[],
  target: number,
  donor: DonorInfo,
): boolean {
  if (target === donor.dayIdx) return false;
  if (problem.dayList[target]!.locked) return false;
  const stat = dayStats[target]!;
  if (stat.overBudgetMin > 0) return false;
  if (donor.overBudget) return true;
  if (stat.util === null) return false;
  return donor.utilisation - stat.util >= MIN_LOAD_GAP;
}

interface BalanceResult {
  stats: DayStat[];
  obj: number;
}

function relocateDayWithStats(
  problem: Problem,
  state: State,
  rng: Rng,
  activeDays: number[],
  baseDayStats: readonly DayStat[],
  donor: DonorInfo,
  pinnedToDay?: Map<string, number>,
): BalanceResult | null {
  const worst = donor.dayIdx;
  const respectRegions = problem.settings?.solverStrategy === "clusterFirst";
  const worstList = state.days[worst] ?? [];
  const candidates = worstList.filter((id) => !isProtected(problem, worst, id, pinnedToDay));
  if (candidates.length === 0) return null;
  // Preserve exact RNG draw order: shuffle before checking validTargets.
  shuffle(rng, candidates);

  const validTargets = activeDays.filter((t) => candidateRecipientFromStats(problem, baseDayStats, t, donor));
  if (validTargets.length === 0) return null;

  const { mustDropped, niceDropped } = countPoolDropped(problem, state.pool);
  const dayStats = baseDayStats.slice();
  const origWorstStat = dayStats[worst]!;
  let bestObj = objectiveFromDayStats(problem, dayStats, mustDropped, niceDropped);
  let best: { id: string; target: number; pos: number; worstList: string[]; worstStat: DayStat; targetStat: DayStat } | null = null;

  for (const id of candidates) {
    const worstWithoutId = removeItem(worstList, id);
    const worstWithoutStat = computeDayStat(problem, worst, worstWithoutId);
    dayStats[worst] = worstWithoutStat;
    for (const target of validTargets) {
      const ins = bestInsertion(problem, target, state.days[target] ?? [], id, false, respectRegions);
      if (!ins) continue;
      const origTargetStat = dayStats[target]!;
      dayStats[target] = ins.stat;
      const obj = objectiveFromDayStats(problem, dayStats, mustDropped, niceDropped);
      dayStats[target] = origTargetStat;
      if (obj < bestObj - 1e-9) {
        bestObj = obj;
        best = { id, target, pos: ins.pos, worstList: worstWithoutId, worstStat: worstWithoutStat, targetStat: ins.stat };
      }
    }
    dayStats[worst] = origWorstStat;
  }

  if (!best) return null;
  state.days[worst] = best.worstList;
  state.days[best.target] = insertAt(state.days[best.target] ?? [], best.pos, best.id);
  dayStats[worst] = best.worstStat;
  dayStats[best.target] = best.targetStat;
  return { stats: dayStats, obj: bestObj };
}

/**
 * relocate-day balance operator: move a non-pinned/non-forced/non-appointment
 * place from the most-loaded day (over-budget days take priority; otherwise
 * the highest-utilisation active day) to the cheapest hard-feasible position
 * on a meaningfully-less-loaded, unlocked, under-budget day. Applied only
 * when the objective strictly improves; selection is deterministic via the
 * seeded RNG. Mutates `state`.
 */
export function relocateDay(
  problem: Problem,
  state: State,
  rng: Rng,
  activeDays: number[],
  pinnedToDay?: Map<string, number>,
  cache?: EvalCache,
): boolean {
  const dayStats = buildDayStats(problem, state, cache);
  const donor = mostLoadedDayFromStats(problem, dayStats, activeDays);
  if (!donor) return false;
  return relocateDayWithStats(problem, state, rng, activeDays, dayStats, donor, pinnedToDay) !== null;
}

function swapDaysWithStats(
  problem: Problem,
  state: State,
  rng: Rng,
  activeDays: number[],
  baseDayStats: readonly DayStat[],
  donor: DonorInfo,
  pinnedToDay?: Map<string, number>,
): BalanceResult | null {
  const worst = donor.dayIdx;
  const respectRegions = problem.settings?.solverStrategy === "clusterFirst";
  const worstList = state.days[worst] ?? [];
  const aCandidates = worstList.filter((id) => !isProtected(problem, worst, id, pinnedToDay));
  if (aCandidates.length === 0) return null;

  const bCandidates: { id: string; day: number; withoutB: string[] }[] = [];
  for (const d of activeDays) {
    if (!candidateRecipientFromStats(problem, baseDayStats, d, donor)) continue;
    const dList = state.days[d] ?? [];
    for (const id of dList) {
      if (!isProtected(problem, d, id, pinnedToDay)) bCandidates.push({ id, day: d, withoutB: removeItem(dList, id) });
    }
  }
  if (bCandidates.length === 0) return null;
  shuffle(rng, aCandidates);
  shuffle(rng, bCandidates);

  const { mustDropped, niceDropped } = countPoolDropped(problem, state.pool);
  const dayStats = baseDayStats.slice();
  const origWorstStat = dayStats[worst]!;
  const baseObj = objectiveFromDayStats(problem, dayStats, mustDropped, niceDropped);
  let best: {
    a: string; b: string; bDay: number; aPos: number; bPos: number;
    worstWithoutA: string[]; bDayWithoutB: string[]; worstStat: DayStat; bDayStat: DayStat; obj: number;
  } | null = null;

  for (const a of aCandidates) {
    const worstWithoutA = removeItem(worstList, a);
    for (const bc of bCandidates) {
      const insA = bestInsertion(problem, bc.day, bc.withoutB, a, false, respectRegions);
      if (!insA) continue;
      const insB = bestInsertion(problem, worst, worstWithoutA, bc.id, false, respectRegions);
      if (!insB) continue;
      const origBDayStat = dayStats[bc.day]!;
      dayStats[bc.day] = insA.stat;
      dayStats[worst] = insB.stat;
      const obj = objectiveFromDayStats(problem, dayStats, mustDropped, niceDropped);
      dayStats[bc.day] = origBDayStat;
      dayStats[worst] = origWorstStat;
      if (obj < baseObj - 1e-9 && (best === null || obj < best.obj)) {
        best = {
          a, b: bc.id, bDay: bc.day, aPos: insA.pos, bPos: insB.pos,
          worstWithoutA, bDayWithoutB: bc.withoutB, worstStat: insB.stat, bDayStat: insA.stat, obj,
        };
      }
    }
  }

  if (!best) return null;
  state.days[best.bDay] = insertAt(best.bDayWithoutB, best.aPos, best.a);
  state.days[worst] = insertAt(best.worstWithoutA, best.bPos, best.b);
  dayStats[best.bDay] = best.bDayStat;
  dayStats[worst] = best.worstStat;
  return { stats: dayStats, obj: best.obj };
}

/**
 * swap-days balance operator for the relocation-alone-insufficient case:
 * exchange a place from the most-loaded day (see `relocateDay`'s doc) with a
 * place on a meaningfully-less-loaded, unlocked, under-budget day (same
 * protection rules), re-sequencing both days via the insertion helper.
 * Applied only when the objective strictly improves; deterministic via the
 * seeded RNG. Mutates `state`.
 */
export function swapDays(
  problem: Problem,
  state: State,
  rng: Rng,
  activeDays: number[],
  pinnedToDay?: Map<string, number>,
  cache?: EvalCache,
): boolean {
  const dayStats = buildDayStats(problem, state, cache);
  const donor = mostLoadedDayFromStats(problem, dayStats, activeDays);
  if (!donor) return false;
  return swapDaysWithStats(problem, state, rng, activeDays, dayStats, donor, pinnedToDay) !== null;
}

/** Re-insert removed places (priority/appointment first) across active days. */
function recreate(
  problem: Problem,
  state: State,
  toInsert: string[],
  activeDays: number[],
  pinnedToDay?: Map<string, number>,
  candStats?: DayStat[],
  changedDays?: Uint8Array,
): void {
  // clusterFirst-only: see `relocateDay`'s matching comment. A place pinned
  // to a specific day (an explicit drag) always bypasses the check for that
  // day, same as `forceInsert` and `repairPass` — an explicit user placement
  // outranks region coherence.
  const clusterFirst = problem.settings?.solverStrategy === "clusterFirst";
  const sorted = [...toInsert].sort((a, b) => {
    const pa = problem.placesById.get(a);
    const pb = problem.placesById.get(b);
    // Appointments first, then forced places (explicit user placements claim
    // their day before free places fill it), then priority and dwell.
    const aa = pa?.appointment ? 0 : pa?.forceDayId ? 1 : 2;
    const ab = pb?.appointment ? 0 : pb?.forceDayId ? 1 : 2;
    if (aa !== ab) return aa - ab;
    if ((pa?.priority ?? 3) !== (pb?.priority ?? 3)) {
      return (pa?.priority ?? 3) - (pb?.priority ?? 3);
    }
    return (pb?.dwellMin ?? 0) - (pa?.dwellMin ?? 0);
  });
  for (const id of sorted) {
    const p = problem.placesById.get(id);
    const forcedDay = pinnedToDay?.get(id);
    const respectRegions = clusterFirst && forcedDay === undefined;
    let inserted = false;
    for (const d of activeDays) {
      const day = problem.dayList[d]!;
      if (forcedDay !== undefined && d !== forcedDay) continue;
      if (p?.appointment && p.appointment.dayId !== day.id) continue;
      // A force-inserted place stays on its forced day through ruin/recreate.
      if (p?.forceDayId && p.forceDayId !== day.id) continue;
      const list = state.days[d] ?? [];
      const ins = bestInsertion(problem, d, list, id, false, respectRegions);
      if (ins) {
        state.days[d] = insertAt(list, ins.pos, id);
        if (candStats) candStats[d] = ins.stat;
        if (changedDays) changedDays[d] = 0;
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      state.pool.push(id);
    }
  }
}

/**
 * Max-min utilisation gap among unlocked active days (locked/infeasible days
 * excluded), computed directly from cached per-day stats (0 `computeTimes` calls).
 */
function loadSpreadFromStats(
  problem: Problem,
  dayStats: readonly DayStat[],
  activeDays: readonly number[],
): number {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < activeDays.length; i++) {
    const d = activeDays[i]!;
    if (problem.dayList[d]!.locked) continue;
    const util = dayStats[d]!.util;
    if (util === null) continue;
    if (util < min) min = util;
    if (util > max) max = util;
  }
  return Number.isFinite(min) && Number.isFinite(max) ? max - min : 0;
}

/**
 * Ordinary (non-over-budget) load imbalance wins a seeded coin flip before an
 * iteration spends itself on the balance operators instead of
 * ruin-and-recreate — but the odds are a *continuous* function of
 * `loadSpread`, not a step function. Once relocateDay/swapDays fire on
 * ordinary imbalance (not just genuine overruns), they find *some* improving
 * move almost every iteration for as long as any two active days differ at
 * all — unthrottled, `balanced || ruin/recreate` would pick the balance
 * operators nearly every time and starve the generic search that does the
 * rest of the quality work (an earlier, ungated version of this measurably
 * worsened the Tokyo/Warsaw fixture scores). Throttling is still required;
 * a *hard* spread threshold is not, and was actively harmful: gating on the
 * very quantity being optimised makes the threshold a resting point — below
 * it the operators never fire at all, so the search has no way to improve
 * balance past the cutoff, and the cutoff becomes the best balance it will
 * ever bother to reach (measured: the Warsaw fixture's spread settled to
 * exactly the old 0.2 threshold after a travel-cost model change nudged it
 * there, see warsaw.test.ts's header comment). `balanceAttemptProbability`
 * ramps linearly from 0 at spread 0 to `BALANCE_ATTEMPT_PROBABILITY` at
 * spread `IMBALANCE_RAMP_SPAN` (and saturates beyond it): pressure to
 * rebalance fades smoothly as the trip gets more even instead of switching
 * off at a cliff, so there is no spread value where the gate itself creates
 * an attractor — wherever the search settles is a genuine local optimum of
 * the objective, not an artifact of this gate. `IMBALANCE_RAMP_SPAN` keeps
 * the same value the old hard threshold used (0.2) — that number was already
 * validated as "the spread at which the fixtures want balancing at full
 * strength"; only its role changed, from a cutoff to the top of a ramp. A
 * genuine over-budget day always attempts balancing regardless of either
 * knob (see `mostLoadedDay`/`candidateRecipient`) — that case is rare enough,
 * and important enough, not to throttle.
 *
 * Note `MIN_LOAD_GAP` (above) is a second, independent floor: even at
 * probability 1, `relocateDay`/`swapDays` can only move work onto a day
 * trailing the donor by >= 0.15 utilisation, so spread cannot be driven
 * below ~0.15 by these operators no matter how this probability is shaped.
 * That floor was left alone here — lowering it was tried directly (0.15 ->
 * 0.08) and measured against both fixtures: Warsaw's spread improved further
 * but Tokyo's got *worse* (0.008 -> 0.041), because a looser recipient gate
 * changes which candidate moves are available mid-search and so which local
 * optimum the run settles into overall — not a strict win, so the value was
 * left at 0.15. In practice both fixtures land under 0.15 anyway (0.107 and
 * 0.008) because an over-budget donor bypasses this gate entirely during the
 * search even though the final state is under budget everywhere, so
 * "meaningfully below 0.2" is not the ceiling it looks like on paper.
 */
const IMBALANCE_RAMP_SPAN = 0.2;
const BALANCE_ATTEMPT_PROBABILITY = 0.3;

/**
 * Probability of attempting the balance operators this iteration, for a
 * given (non-over-budget) `loadSpread`. Linear ramp from 0 up to
 * `BALANCE_ATTEMPT_PROBABILITY` at `IMBALANCE_RAMP_SPAN`, clamped beyond it —
 * see `IMBALANCE_RAMP_SPAN`'s doc for why this replaced a hard threshold.
 */
function balanceAttemptProbability(spread: number): number {
  if (spread <= 0) return 0;
  return BALANCE_ATTEMPT_PROBABILITY * Math.min(1, spread / IMBALANCE_RAMP_SPAN);
}

export interface AlnsOptions {
  seed: number;
  /**
   * Wall-clock budget in ms. Deterministically converted to an iteration
   * cap up front (see `calibratedIterationCap`) — NOT a live `Date.now()`
   * check inside the search loop, which is what made "deterministic seeded
   * runs" false at the budgets this app actually ships (see the
   * determinism-defect writeup this fixes). Combined with `maxIterations`
   * (whichever is smaller binds).
   */
  budgetMs?: number;
  /** Iteration cap (determinism bound). Default 1000. */
  maxIterations?: number;
  activeDays?: Set<number>;
  /** Places that must stay on the given day index (e.g. after a drag). */
  pinnedToDay?: Map<string, number>;
  onProgress?: (state: State, iteration: number) => void;
}

export interface AlnsResult {
  best: State;
  iterations: number;
}

/**
 * Places across `activeDays` plus the unscheduled pool — the working set
 * `ruin`/`recreate`/`evaluate` actually touch each iteration. Used only to
 * size `calibratedIterationCap`'s conservative per-iteration cost estimate.
 */
function activeWorkSize(state: State, activeDays: readonly number[]): number {
  let n = state.pool.length;
  for (const d of activeDays) n += (state.days[d] ?? []).length;
  return n;
}

/**
 * Conservative (deliberately generous) estimate of one `alns` iteration's
 * cost, in ms, on ordinary hardware — benchmarked against `perf.test.ts`
 * post the `EvalCache`/scoped-`cloneState` fix above (the cost this formula
 * models is exactly what that fix reduced: `activeN` for
 * ruin/recreate/evaluate, times `activeDays.length` for the balance
 * operators' nested day loop — see `relocateDay`/`swapDays`). Deliberately
 * on the pessimistic side: `calibratedIterationCap`'s whole job is picking
 * an iteration count that comfortably fits inside a wall-clock budget
 * WITHOUT ever consulting the wall clock while doing so, so overestimating
 * cost (running fewer iterations than the machine could truly do) is the
 * safe direction — underestimating would let the wall-clock safety valve in
 * `alns` actually engage, which is the non-determinism this is meant to
 * prevent.
 */
const MS_PER_UNIT = 0.01;

/**
 * Deterministic conversion from a wall-clock budget to an iteration cap —
 * see `AlnsOptions.budgetMs`'s doc and `MS_PER_UNIT`'s doc for why this
 * replaces a live timing check. A pure function of problem size and
 * `budgetMs`: the same seed + input + budget always yields the same cap,
 * on any machine, at any time — that determinism is the entire point.
 */
function calibratedIterationCap(activeN: number, activeDayCount: number, budgetMs: number): number {
  const unitsPerIteration = Math.max(1, activeN * Math.max(1, activeDayCount));
  return Math.max(1, Math.floor(budgetMs / (unitsPerIteration * MS_PER_UNIT)));
}

/**
 * Wall-clock safety valve for `alns`'s search loop: NOT part of the
 * deterministic trajectory (see `AlnsOptions.budgetMs`'s doc) — a last
 * resort in case `calibratedIterationCap` badly under-costs an iteration on
 * some pathological input or machine. `SAFETY_MARGIN` makes it deliberately
 * unlikely to ever engage in practice (that's the point: a safety cap that
 * is never reached needs no determinism story of its own — see the
 * determinism-defect writeup's preferred fix). Checked only every
 * `SAFETY_CHECK_INTERVAL` iterations (not every one) so it costs nothing
 * once calibration is doing its job; when it does engage, the loop always
 * breaks at an iteration BOUNDARY (never mid-iteration — `current`/`best`
 * are only ever updated after a full ruin+recreate/balance+evaluate cycle
 * completes), so the returned state is always the last fully-completed
 * iteration's best-so-far: feasible, never a partially-applied operator.
 */
const SAFETY_MARGIN = 20;
const SAFETY_CHECK_INTERVAL = 32;

/**
 * Improvement-stall early exit: `alns` stops once `best` has gone this many
 * consecutive iterations without improving, instead of always spending every
 * iteration `maxIterations`/`budgetMs` would otherwise allow — the loop
 * previously had no way to notice it had converged and would keep spinning
 * (re-evaluating ruin/recreate/balance candidates that never beat `best`)
 * for the rest of its budget even after the search had genuinely settled
 * (see the perf-defect writeup this fixes; measured on the Tokyo/Warsaw
 * fixtures and the N=100 synthetic case in perf.test.ts — both settle within
 * a small fraction of their 1000-iteration cap).
 *
 * `stallPatience` is a fraction of THIS run's own iteration cap
 * (`STALL_PATIENCE_FRACTION`), floored at `STALL_PATIENCE_FLOOR`: scaling
 * with the cap matters because simulated annealing's whole mechanism is to
 * wander through non-improving states for a while (especially early, while
 * `T` is still high) before re-improving on `best` — a fixed small patience
 * would cut that off prematurely on a long run. The floor exists so a short
 * run (an incremental resolve's few hundred iterations) isn't tripped by a
 * handful of unlucky non-improving iterations right at the start; in
 * practice `resolve()`'s default 300-iteration cap rarely reaches
 * `STALL_PATIENCE_FLOOR` iterations without at least one improvement, so
 * this exit mostly changes behaviour on the LONGER runs (an initial full
 * `solve()`) where converging early actually saves meaningful wall time.
 *
 * This does not change WHICH state a run converges to relative to a version
 * without the exit — the loop only ever breaks immediately after checking
 * whether `best` improved this iteration, so what is returned is always
 * `best` as of the last iteration that improved it (or the initial state, if
 * none did) plus `stallPatience` iterations of confirmation that nothing
 * better turned up — never a mid-improvement or partially-applied state.
 * That is an empirical bet, not a proof (a later iteration could in
 * principle still find something after a long enough stall), so
 * `STALL_PATIENCE_FRACTION`/`STALL_PATIENCE_FLOOR` are deliberately generous
 * and were checked against the Tokyo/Warsaw fixture baselines
 * (tokyo.test.ts/warsaw.test.ts), which are bit-for-bit unchanged by this —
 * i.e. on those two representative trips, nothing was ever found in the tail
 * this exit skips.
 */
const STALL_PATIENCE_FRACTION = 0.5;
const STALL_PATIENCE_FLOOR = 200;

/**
 * Adaptive large neighbourhood search (ruin & recreate) with simulated
 * annealing acceptance. Deterministic for a given seed + input: `budgetMs`
 * is converted up front into an iteration cap (see `calibratedIterationCap`)
 * that is itself a pure function of problem size and the budget, never of
 * wall-clock timing — so the same seed + input + options always run the
 * same number of iterations, drawing the same RNG sequence, and therefore
 * produce the same result, regardless of machine speed or GC pauses. A
 * wall-clock deadline still exists as a safety valve (see its doc above)
 * but is sized to never engage in practice; if it ever does, that run's
 * result is best-effort/anytime rather than covered by the guarantee above,
 * but is always feasible (see the safety-valve doc for why).
 */
export function alns(problem: Problem, initial: State, opts: AlnsOptions): AlnsResult {
  const rng = mulberry32(opts.seed);
  const allDays = problem.dayList.map((_, i) => i);
  const activeDays = (opts.activeDays ?? null)
    ? allDays.filter((d) => opts.activeDays!.has(d) && !problem.dayList[d]!.locked)
    : allDays.filter((d) => !problem.dayList[d]!.locked);

  const explicitCap = opts.maxIterations ?? 1000;
  const budgetCap =
    opts.budgetMs !== undefined
      ? calibratedIterationCap(activeWorkSize(initial, activeDays), activeDays.length, opts.budgetMs)
      : Number.POSITIVE_INFINITY;
  const maxIterations = Math.min(explicitCap, budgetCap);
  const deadline =
    opts.budgetMs !== undefined ? Date.now() + opts.budgetMs * SAFETY_MARGIN : Number.POSITIVE_INFINITY;
  const stallPatience = Math.max(STALL_PATIENCE_FLOOR, Math.floor(maxIterations * STALL_PATIENCE_FRACTION));

  // Days outside `activeDays` never change for the life of this run (every
  // mutator below restricts itself to `activeDays`) — cache their stats once
  // instead of recomputing them on every `evaluate` call, and share their
  // array references instead of deep-copying them on every `cloneState`
  // call. See `EvalCache`/`cloneState`'s docs — this is what makes an
  // incremental `resolve()` (a handful of `activeDays`) actually scale down
  // with the edit's blast radius instead of paying full-trip cost per
  // iteration regardless.
  const cache = buildEvalCache(problem, initial, activeDays);

  let current = initial;
  let curStats = buildDayStats(problem, initial, cache);
  const initPool = countPoolDropped(problem, initial.pool);
  let best = cloneState(initial, activeDays);
  let bestObj = objectiveFromDayStats(problem, curStats, initPool.mustDropped, initPool.niceDropped);
  let curObj = bestObj;
  const changedDays = new Uint8Array(problem.dayList.length);

  // bestObj is finite in practice now that `evaluate` keeps the imbalance term
  // finite, but this guard stays regardless: a non-finite bestObj would make
  // T0 non-finite, and T0 * Math.pow(TEnd / T0, iter / maxIterations) then
  // evaluates to NaN, so every acceptance test `rng() < Math.exp(-delta / T)`
  // silently becomes `false` forever — annealing degrades to hill-climbing
  // with no error anywhere. Falling back to a fixed, finite scale keeps the
  // schedule well-defined even if a future objective term goes infinite.
  const T0 = Number.isFinite(bestObj) ? Math.max(1e-3, Math.abs(bestObj) * 0.02) : BIG_PENALTY * 0.02;
  const TEnd = 1e-3;

  let lastProgress = Date.now();
  let stallCount = 0;
  let iter = 0;
  for (; iter < maxIterations; iter++) {
    if (iter % SAFETY_CHECK_INTERVAL === 0 && Date.now() >= deadline) break;
    const candidate = cloneState(current, activeDays);
    // Day-rebalancing runs when there's something worth rebalancing: always
    // for a genuine over-budget day (top priority), and for ordinary load
    // imbalance with odds that scale continuously with how uneven the trip
    // currently is, so it doesn't starve ruin-and-recreate (see
    // `balanceAttemptProbability`'s doc). relocate-day tries first, then
    // swap-days when relocation alone finds no improving move. Both are
    // strict-improvement local search over the split, so an applied move
    // replaces ruin/recreate for this iteration.
    const donor = mostLoadedDayFromStats(problem, curStats, activeDays);
    const attemptBalance =
      donor !== null &&
      (donor.overBudget ||
        rng() < balanceAttemptProbability(loadSpreadFromStats(problem, curStats, activeDays)));
    let balanceRes: BalanceResult | null = null;
    if (attemptBalance) {
      balanceRes =
        relocateDayWithStats(problem, candidate, rng, activeDays, curStats, donor, opts.pinnedToDay) ??
        swapDaysWithStats(problem, candidate, rng, activeDays, curStats, donor, opts.pinnedToDay);
    }
    let candStats: DayStat[];
    let candObj: number;
    if (balanceRes) {
      candStats = balanceRes.stats;
      candObj = balanceRes.obj;
    } else {
      candStats = curStats.slice();
      const removed = ruin(problem, candidate, rng, activeDays, opts.pinnedToDay, changedDays);
      // The unscheduled pool participates in recreate.
      const poolAttempt = candidate.pool.splice(0);
      recreate(
        problem,
        candidate,
        [...removed, ...poolAttempt],
        activeDays,
        opts.pinnedToDay,
        candStats,
        changedDays,
      );
      for (let ai = 0; ai < activeDays.length; ai++) {
        const d = activeDays[ai]!;
        if (changedDays[d]) {
          candStats[d] = computeDayStat(problem, d, candidate.days[d] ?? []);
          changedDays[d] = 0;
        }
      }
      const poolCounts = countPoolDropped(problem, candidate.pool);
      candObj = objectiveFromDayStats(problem, candStats, poolCounts.mustDropped, poolCounts.niceDropped);
    }

    if (candObj < curObj) {
      current = candidate;
      curStats = candStats;
      curObj = candObj;
    } else {
      const T = Math.max(TEnd, T0 * Math.pow(TEnd / T0, iter / maxIterations));
      const delta = candObj - curObj;
      if (delta > 0 && rng() < Math.exp(-delta / T)) {
        current = candidate;
        curStats = candStats;
        curObj = candObj;
      }
    }
    if (curObj < bestObj) {
      best = cloneState(current, activeDays);
      bestObj = curObj;
      stallCount = 0;
    } else {
      stallCount++;
    }
    if (opts.onProgress && Date.now() - lastProgress >= 100) {
      lastProgress = Date.now();
      opts.onProgress(cloneState(best), iter);
    }
    if (stallCount >= stallPatience) {
      // See `STALL_PATIENCE_FRACTION`'s doc: nothing has beaten `best` for a
      // full patience window, so the rest of the budget is spent the same
      // way this tail was — return the same `best` a full-length run would,
      // just without paying for the remainder of the confirmed-flat tail.
      iter++;
      break;
    }
  }
  if (opts.onProgress) opts.onProgress(cloneState(best), iter);
  return { best, iterations: iter };
}

/** Convenience: reason to attach to a pooled place. */
export function poolReason(problem: Problem, placeId: string): UnscheduledReason {
  const p = problem.placesById.get(placeId);
  return p ? reasonFor(p) : "no_time";
}

export { sequenceDay };
