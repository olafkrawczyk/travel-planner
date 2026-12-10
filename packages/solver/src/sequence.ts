import type { Day, Leg, Place, Stop, UnscheduledReason } from "@app/domain";
import { formatHHMM, parseHHMM, windowsForDate } from "@app/domain";
import { type Problem, reasonFor } from "./matrix";

export interface CachedDay {
  dayRef: Day | null;
  dayIdx: number;
  startMin: number;
  endMin: number;
  windowMin: number;
  midnightLimit: number;
  startNodeIdx: number;
  endNodeIdx: number;
  hasCar: boolean;
  hasForcedPlace: boolean;
}

export interface CachedPlace {
  place: Place;
  placeIdx: number;
  nodeIdx: number;
  dwellMin: number;
  apptDayId: string | null;
  apptStartMin: number;
  forceDayId: string | null;
  hasWindows: boolean;
}

export interface SolverCache {
  dayIdxById: Map<string, number>;
  days: CachedDay[];
  placeById: Map<string, CachedPlace>;
  /** Lazily parsed numeric opening windows `[open0, close0, ...]` keyed by `placeIdx * dayCount + dayIdx`. */
  windowsCache: (Int32Array | null | undefined)[];
  dayCount: number;
}

export interface TimesMetrics {
  feasible: boolean;
  hardFeasible: boolean;
  travelMin: number;
  waitMin: number;
  endMin: number;
  budgetEndMin: number;
}

const solverCacheMap = new WeakMap<Problem, SolverCache>();

function buildCachedPlace(problem: Problem, place: Place, placeIdx: number): CachedPlace {
  return {
    place,
    placeIdx,
    nodeIdx: problem.matrix.indexOf.get(place.id) ?? -1,
    dwellMin: place.dwellMin,
    apptDayId: place.appointment ? place.appointment.dayId : null,
    apptStartMin: place.appointment ? parseHHMM(place.appointment.start) : -1,
    forceDayId: place.forceDayId ?? null,
    hasWindows:
      place.openingHoursWeekly !== undefined ||
      (place.openingHoursClosedDates !== undefined && place.openingHoursClosedDates.length > 0) ||
      place.openingHours !== undefined,
  };
}

function buildCachedDay(problem: Problem, day: DayWindow, dayIdx: number, dayRef: Day | null): CachedDay {
  const startMin = parseHHMM(day.start);
  const endMin = parseHHMM(day.end);
  const startNode = day.startLocation === "base" ? day.baseStartId : day.startLocation;
  const endNode = day.endLocation === "base" ? day.baseEndId : day.endLocation;
  return {
    dayRef, dayIdx, startMin, endMin,
    windowMin: Math.max(0, endMin - startMin),
    midnightLimit: Math.max(MIDNIGHT_MIN, endMin) + 1e-9,
    startNodeIdx: problem.matrix.indexOf.get(startNode) ?? -1,
    endNodeIdx: problem.matrix.indexOf.get(endNode) ?? -1,
    hasCar: problem.matrix.hasCar(dayIdx),
    hasForcedPlace: dayRef === null,
  };
}

/** Lazy per-Problem numeric cache (day windows, place metadata, parsed opening hours). */
export function getSolverCache(problem: Problem): SolverCache {
  let cache = solverCacheMap.get(problem);
  if (cache) return cache;

  const dayList = problem.dayList;
  const dayCount = dayList.length;
  const dayIdxById = new Map<string, number>();
  const days: CachedDay[] = new Array(dayCount);
  for (let d = 0; d < dayCount; d++) {
    const day = dayList[d]!;
    dayIdxById.set(day.id, d);
    days[d] = buildCachedDay(problem, day, d, day);
  }

  const placeById = new Map<string, CachedPlace>();
  let placeIdx = 0;
  for (const place of problem.placesById.values()) {
    const cp = buildCachedPlace(problem, place, placeIdx++);
    placeById.set(place.id, cp);
    if (cp.forceDayId !== null) {
      const fIdx = dayIdxById.get(cp.forceDayId);
      if (fIdx !== undefined) days[fIdx]!.hasForcedPlace = true;
    }
  }

  cache = { dayIdxById, days, placeById, windowsCache: new Array(placeIdx * dayCount), dayCount };
  solverCacheMap.set(problem, cache);
  return cache;
}

function resolveDay(cache: SolverCache, problem: Problem, day: DayWindow): CachedDay {
  const dayIdx = cache.dayIdxById.get(day.id) ?? -1;
  const cached = dayIdx >= 0 ? cache.days[dayIdx] : undefined;
  return cached && cached.dayRef === day ? cached : buildCachedDay(problem, day, dayIdx, null);
}

function getCachedPlace(cache: SolverCache, problem: Problem, placeId: string): CachedPlace {
  let cp = cache.placeById.get(placeId);
  if (!cp) {
    cp = buildCachedPlace(problem, problem.placesById.get(placeId)!, -1);
    cache.placeById.set(placeId, cp);
  }
  return cp;
}

function parseWindowsToInt32(place: Place, date: string): Int32Array | null {
  const ws = windowsForDate(place, date);
  if (!ws || ws.length === 0) return null;
  const arr = new Int32Array(ws.length * 2);
  for (let i = 0; i < ws.length; i++) {
    arr[i * 2] = parseHHMM(ws[i]!.start);
    arr[i * 2 + 1] = parseHHMM(ws[i]!.end);
  }
  return arr;
}

function getParsedWindows(cache: SolverCache, cp: CachedPlace, d: CachedDay, dayDate: string): Int32Array | null {
  if (d.dayRef === null || d.dayIdx < 0 || cp.placeIdx < 0) return parseWindowsToInt32(cp.place, dayDate);
  const slot = cp.placeIdx * cache.dayCount + d.dayIdx;
  let parsed = cache.windowsCache[slot];
  if (parsed === undefined) {
    parsed = parseWindowsToInt32(cp.place, dayDate);
    cache.windowsCache[slot] = parsed;
  }
  return parsed;
}

export interface SequenceResult {
  /** Feasible, time-ordered place ids that fit in the day. */
  order: string[];
  dropped: { placeId: string; reason: UnscheduledReason }[];
  stops: Stop[];
  legs: Leg[];
  travelMin: number;
  waitMin: number;
  /**
   * Minutes of headroom before the day's soft end (`day.end - endMin`).
   * Signed: negative means the day runs past its soft end (a force-relaxed
   * day, or an infeasible order past a hard constraint) — never clamped to 0.
   * Matches `DayPlan.slackMin` (see `@app/domain` schema.ts) so the two
   * "slack" fields carry one meaning across the solver.
   */
  slackMin: number;
}

export interface DayWindow {
  id: string;
  /** Concrete date (YYYY-MM-DD) — used to look up opening-hour windows. */
  date?: string;
  start: string;
  end: string;
  startLocation: string | "base";
  endLocation: string | "base";
  baseStartId: string;
  baseEndId: string;
  pinnedOrder?: string[];
}

/**
 * Shared hard-constraint check for a single visit — the single source of truth
 * used by `computeTimes`, which every construction and improvement (insertion,
 * Or-opt, 2-opt, ALNS) path routes through. Appointments are the hardest
 * constraint (zero slack); opening-hour windows apply on the appointment's and
 * every other day. When both exist, the appointment start must fall inside a
 * window that also fits the dwell time.
 *
 * Returns the raw arrival time (physical arrival, pushed to the appointment
 * start where the wait is zero-slack), the effective visit start (raw arrival
 * plus any window wait) and the accumulated wait, or null when the visit
 * cannot fit.
 *
 * `ignoreWindows` is a diagnostic-only relaxation (never used by the
 * construction/improvement paths that mutate a real schedule): it treats the
 * visit as pure dwell-anywhere-on-this-day, dropping both the opening-hours
 * check and the appointment's fixed start time, while still enforcing that
 * an appointment can only ever land on its own `day.id` (that's a structural
 * assignment fact, not a time-of-day window, so relaxing windows must not
 * relax it). It exists so a caller can ask "is there room on this day at
 * all, independent of hours?" — see `explain.ts`'s `classifyUnscheduled`.
 */
export function feasibleVisit(
  place: Place,
  day: { id: string; date?: string },
  earliestArrive: number,
  ignoreWindows = false,
): { rawArrive: number; arrive: number; wait: number } | null {
  let rawArrive = earliestArrive;
  let wait = 0;
  let visitStart = earliestArrive;
  if (place.appointment && place.appointment.dayId !== day.id) return null;
  if (ignoreWindows) return { rawArrive, arrive: visitStart, wait };
  if (place.appointment) {
    const appt = parseHHMM(place.appointment.start);
    if (earliestArrive > appt) return null;
    rawArrive = appt;
    visitStart = appt;
    wait = appt - earliestArrive;
  }
  const windows = day.date ? windowsForDate(place, day.date) : undefined;
  if (windows && windows.length > 0) {
    if (place.appointment) {
      // Appointment start must fall inside a window that fits the dwell.
      const appt = parseHHMM(place.appointment.start);
      const fits = windows.some((w) => {
        const open = parseHHMM(w.start);
        const close = parseHHMM(w.end);
        return appt >= open && appt + place.dwellMin <= close;
      });
      if (!fits) return null;
    } else {
      // First window the visit (dwell included) still fits inside.
      let matched: { arrive: number; wait: number } | null = null;
      for (const w of windows) {
        const open = parseHHMM(w.start);
        const close = parseHHMM(w.end);
        const start = Math.max(rawArrive, open);
        if (start + place.dwellMin <= close) {
          matched = { arrive: start, wait: start - rawArrive };
          break;
        }
      }
      if (!matched) return null;
      visitStart = matched.arrive;
      wait += matched.wait;
    }
  }
  return { rawArrive, arrive: visitStart, wait };
}

/** Latest minute any day may end at: emitted HH:MM times wrap at 24:00. */
export const MIDNIGHT_MIN = 24 * 60;

/** Zero-allocation forward propagation (hard constraints only; no Stop/Leg/formatHHMM allocations). */
function simulateMetrics(
  problem: Problem,
  cache: SolverCache,
  d: CachedDay,
  day: DayWindow,
  order: readonly string[],
  orderLen: number,
  ignoreWindows: boolean,
  skipForcedDayId: string | null,
): { hardFeasible: boolean; travelMin: number; waitMin: number; endMin: number } {
  const matrix = problem.matrix;
  const entries = matrix.entries;
  const useEntriesDirect = !d.hasCar || problem.settings.carOnly;
  const dayId = day.id;
  const dayDate = day.date;
  const startNode = day.startLocation === "base" ? day.baseStartId : day.startLocation;
  const endNode = day.endLocation === "base" ? day.baseEndId : day.endLocation;

  let travelMin = 0;
  let waitMin = 0;
  let t = d.startMin;
  let prevNodeIdx = d.startNodeIdx;
  let prevNodeId = startNode;
  let visitedCount = 0;

  for (let i = 0; i < orderLen; i++) {
    const placeId = order[i]!;
    const cp = getCachedPlace(cache, problem, placeId);
    if (skipForcedDayId !== null && cp.forceDayId === skipForcedDayId) continue;
    visitedCount++;

    const m = useEntriesDirect
      ? prevNodeIdx >= 0 && cp.nodeIdx >= 0
        ? entries[prevNodeIdx]![cp.nodeIdx]!.minutes
        : 0
      : matrix.minutesForDay(prevNodeId, placeId, d.dayIdx);
    const arriveAbs = t + m;
    travelMin += m;

    if (cp.apptDayId !== null && cp.apptDayId !== dayId) {
      return { hardFeasible: false, travelMin, waitMin, endMin: Number.POSITIVE_INFINITY };
    }
    let rawArrive = arriveAbs;
    let visitStart = arriveAbs;
    let wait = 0;
    if (!ignoreWindows) {
      if (cp.apptStartMin >= 0) {
        const appt = cp.apptStartMin;
        if (arriveAbs > appt) {
          return { hardFeasible: false, travelMin, waitMin, endMin: Number.POSITIVE_INFINITY };
        }
        rawArrive = appt;
        visitStart = appt;
        wait = appt - arriveAbs;
      }
      if (cp.hasWindows && dayDate) {
        const windows = getParsedWindows(cache, cp, d, dayDate);
        if (windows !== null) {
          if (cp.apptStartMin >= 0) {
            const appt = cp.apptStartMin;
            let fits = false;
            for (let w = 0; w < windows.length; w += 2) {
              if (appt >= windows[w]! && appt + cp.dwellMin <= windows[w + 1]!) {
                fits = true;
                break;
              }
            }
            if (!fits) return { hardFeasible: false, travelMin, waitMin, endMin: Number.POSITIVE_INFINITY };
          } else {
            let matched = false;
            for (let w = 0; w < windows.length; w += 2) {
              const start = Math.max(rawArrive, windows[w]!);
              if (start + cp.dwellMin <= windows[w + 1]!) {
                visitStart = start;
                wait += start - rawArrive;
                matched = true;
                break;
              }
            }
            if (!matched) return { hardFeasible: false, travelMin, waitMin, endMin: Number.POSITIVE_INFINITY };
          }
        }
      }
    }

    waitMin += wait;
    t = visitStart + cp.dwellMin;
    prevNodeIdx = cp.nodeIdx;
    prevNodeId = placeId;
  }

  if (visitedCount > 0) {
    const m = useEntriesDirect
      ? prevNodeIdx >= 0 && d.endNodeIdx >= 0
        ? entries[prevNodeIdx]![d.endNodeIdx]!.minutes
        : 0
      : matrix.minutesForDay(prevNodeId, endNode, d.dayIdx);
    travelMin += m;
    t += m;
  }

  return { hardFeasible: true, travelMin, waitMin, endMin: t };
}

function hasForcedInOrder(cache: SolverCache, problem: Problem, order: readonly string[], orderLen: number, dayId: string): boolean {
  for (let i = 0; i < orderLen; i++) {
    if (getCachedPlace(cache, problem, order[i]!).forceDayId === dayId) return true;
  }
  return false;
}

function resolveBudgetEnd(
  problem: Problem, cache: SolverCache, d: CachedDay, day: DayWindow,
  order: readonly string[], orderLen: number, endMin: number, ignoreWindows: boolean,
): number {
  if (endMin > d.endMin && d.hasForcedPlace && hasForcedInOrder(cache, problem, order, orderLen, day.id)) {
    const sub = simulateMetrics(problem, cache, d, day, order, orderLen, ignoreWindows, day.id);
    return Math.min(endMin, sub.hardFeasible ? sub.endMin : d.startMin);
  }
  return endMin;
}

function computeTimesMetricsLen(
  problem: Problem, day: DayWindow, order: readonly string[], orderLen: number,
  relaxBudget = false, ignoreWindows = false,
): TimesMetrics {
  const cache = getSolverCache(problem);
  const d = resolveDay(cache, problem, day);
  const sim = simulateMetrics(problem, cache, d, day, order, orderLen, ignoreWindows, null);
  if (!sim.hardFeasible) {
    return { feasible: false, hardFeasible: false, travelMin: sim.travelMin, waitMin: sim.waitMin, endMin: sim.endMin, budgetEndMin: Number.POSITIVE_INFINITY };
  }
  const budgetEndMin = resolveBudgetEnd(problem, cache, d, day, order, orderLen, sim.endMin, ignoreWindows);
  return {
    feasible: sim.endMin <= d.midnightLimit && (relaxBudget || budgetEndMin <= d.endMin),
    hardFeasible: true,
    travelMin: sim.travelMin,
    waitMin: sim.waitMin,
    endMin: sim.endMin,
    budgetEndMin,
  };
}

/**
 * Zero-allocation numeric equivalent of `computeTimes` for inner solver loops:
 * skips building `Stop`/`Leg` objects and `formatHHMM` strings.
 */
export function computeTimesMetrics(
  problem: Problem,
  day: DayWindow,
  order: readonly string[],
  relaxBudget = false,
  ignoreWindows = false,
): TimesMetrics {
  return computeTimesMetricsLen(problem, day, order, order.length, relaxBudget, ignoreWindows);
}

/**
 * Forward time propagation over an order. Appointment windows are hard and
 * only apply on the appointment's own day; an appointment place appearing on
 * any other day makes the order infeasible. Opening-hour windows (per date)
 * are equally hard: early arrivals wait for opening, visits ending after
 * closing make the order infeasible.
 *
 * Soft day budget: the day must end by `day.end`. Places with
 * `forceDayId === day.id` are exempt from that budget, but ONLY for their own
 * share of the day — the non-forced places of the order must still fit by
 * `day.end` on their own (see `budgetEndMin`). Exempting the whole day
 * whenever one forced place was present let every other place pile onto it.
 * `relaxBudget` (explicit force-insert) drops the soft budget entirely.
 * Independently of any relaxation, a day can never run past midnight (times
 * would silently wrap in HH:MM) — that is a hard limit.
 */
export function computeTimes(
  problem: Problem,
  day: DayWindow,
  order: string[],
  relaxBudget = false,
  ignoreWindows = false,
): {
  feasible: boolean;
  stops: Stop[];
  legs: Leg[];
  travelMin: number;
  waitMin: number;
  endMin: number;
  /**
   * End time counted against the soft budget: `endMin`, or — on a day holding
   * forced places that ends past `day.end` — the end of the same order with
   * the forced places removed (their own overrun is opted in). +Infinity for
   * hard-infeasible orders.
   */
  budgetEndMin: number;
} {
  const cache = getSolverCache(problem);
  const d = resolveDay(cache, problem, day);
  const sim = simulate(problem, day, order, ignoreWindows, d.dayIdx, d.startMin);
  if (!sim.hardFeasible) return { ...sim, feasible: false, budgetEndMin: Number.POSITIVE_INFINITY };
  const budgetEndMin = resolveBudgetEnd(problem, cache, d, day, order, order.length, sim.endMin, ignoreWindows);
  return {
    feasible: sim.endMin <= d.midnightLimit && (relaxBudget || budgetEndMin <= d.endMin),
    stops: sim.stops,
    legs: sim.legs,
    travelMin: sim.travelMin,
    waitMin: sim.waitMin,
    endMin: sim.endMin,
    budgetEndMin,
  };
}

/** Minutes a day's order runs past its soft budget (see `computeTimes`'s `budgetEndMin`). */
export function budgetOverrunMin(problem: Problem, day: DayWindow, times: { budgetEndMin: number }): number {
  if (!Number.isFinite(times.budgetEndMin)) return 0;
  return Math.max(0, times.budgetEndMin - resolveDay(getSolverCache(problem), problem, day).endMin);
}

/** Raw forward propagation (hard constraints only; no soft-budget check). */
function simulate(
  problem: Problem,
  day: DayWindow,
  order: string[],
  ignoreWindows: boolean,
  dayIdx: number,
  dayStart: number,
): { hardFeasible: boolean; stops: Stop[]; legs: Leg[]; travelMin: number; waitMin: number; endMin: number } {
  const startNode = day.startLocation === "base" ? day.baseStartId : day.startLocation;
  const endNode = day.endLocation === "base" ? day.baseEndId : day.endLocation;

  const stops: Stop[] = [];
  const legs: Leg[] = [];
  let travelMin = 0;
  let waitMin = 0;
  let t = dayStart;
  let prevNode = startNode;

  for (const placeId of order) {
    const place = problem.placesById.get(placeId)!;
    const m = problem.matrix.getForDay(prevNode, placeId, dayIdx);
    const arriveAbs = t + m.minutes;
    travelMin += m.minutes;
    const fit = feasibleVisit(place, day, arriveAbs, ignoreWindows);
    if (!fit) {
      return { hardFeasible: false, stops: [], legs: [], travelMin, waitMin, endMin: Number.POSITIVE_INFINITY };
    }
    const wait = fit.wait;
    waitMin += wait;
    const depart = fit.arrive + place.dwellMin;
    // Emitted times are rounded to whole minutes (fractional heuristic travel
    // minutes must not leak into the timeline); the internal propagation `t`
    // stays unrounded so feasibility and optimisation are unaffected.
    // `arrive` is the physical arrival (before any window wait) so waits are
    // explicit; the visit itself starts at arrive + wait and ends at depart.
    const arriveRounded = Math.round(fit.rawArrive);
    stops.push({
      placeId,
      arrive: formatHHMM(arriveRounded),
      depart: formatHHMM(Math.round(depart)),
      waitMin: Math.round(wait),
    });
    legs.push({ fromId: prevNode, toId: placeId, minutes: m.minutes, mode: m.mode, source: m.source, explanation: m.explanation });
    t = depart;
    prevNode = placeId;
  }

  if (order.length > 0) {
    const m = problem.matrix.getForDay(prevNode, endNode, dayIdx);
    travelMin += m.minutes;
    legs.push({ fromId: prevNode, toId: endNode, minutes: m.minutes, mode: m.mode, source: m.source, explanation: m.explanation });
    t += m.minutes;
  }

  return { hardFeasible: true, stops, legs, travelMin, waitMin, endMin: t };
}

/** Relative order of pinned ids inside `order` (for pin-preservation checks). */
function pinnedSignature(order: readonly string[], pinnedSet: Set<string>): string[] {
  const sig: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const id = order[i]!;
    if (pinnedSet.has(id)) sig.push(id);
  }
  return sig;
}

/** In-place pin-preservation check avoiding `.filter().join("|")` allocations. */
function matchesPinnedOrder(
  trial: readonly string[],
  len: number,
  pinnedSet: Set<string>,
  expected: readonly string[],
): boolean {
  let k = 0;
  for (let i = 0; i < len; i++) {
    const id = trial[i]!;
    if (pinnedSet.has(id)) {
      if (id !== expected[k]) return false;
      k++;
    }
  }
  return k === expected.length;
}

/**
 * Within-day sequencing: cheapest-feasible insertion with forward time
 * propagation. Insertion order: pinned places (in pinned order, so the pinned
 * relative order is established up front), then appointment places (hardest
 * time windows), then the rest by priority and dwell. Followed by 2-opt /
 * Or-opt improvement that preserves pinned relative order and feasibility.
 */
export function sequenceDay(
  problem: Problem,
  day: DayWindow,
  candidates: string[],
): SequenceResult {
  const cache = getSolverCache(problem);
  const pinned = day.pinnedOrder ?? [];
  const pinnedSet = new Set(pinned);
  const candidateSet = new Set(candidates);
  const wTravel = problem.weights.travel;
  const wWait = problem.weights.wait;

  const dropped: { placeId: string; reason: UnscheduledReason }[] = [];

  const pinnedInDay = pinned.filter((id) => candidateSet.has(id));
  const appointmentPlaces = candidates
    .filter((id) => !pinnedSet.has(id) && problem.placesById.get(id)?.appointment)
    .sort(
      (a, b) =>
        getCachedPlace(cache, problem, a).apptStartMin -
        getCachedPlace(cache, problem, b).apptStartMin,
    );
  // Places forced onto this day (Place.forceDayId) go before the free ones:
  // they are an explicit user placement and must claim their slot first.
  const isForced = (id: string): number => (problem.placesById.get(id)?.forceDayId === day.id ? 0 : 1);
  const rest = candidates
    .filter((id) => !pinnedSet.has(id) && !problem.placesById.get(id)?.appointment)
    .sort((a, b) => {
      const fa = isForced(a);
      const fb = isForced(b);
      if (fa !== fb) return fa - fb;
      const pa = problem.placesById.get(a)!;
      const pb = problem.placesById.get(b)!;
      if (pa.priority !== pb.priority) return pa.priority - pb.priority;
      return pb.dwellMin - pa.dwellMin;
    });

  const order: string[] = [];
  const trialBuf: string[] = [];
  let lastPinnedIdx = -1;

  const tryInsert = (placeId: string, minPosInclusive: number): boolean => {
    const place = problem.placesById.get(placeId);
    if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lng)) {
      dropped.push({ placeId, reason: "unreachable" });
      return false;
    }
    const curLen = order.length;
    const trialLen = curLen + 1;
    const startPos = Math.max(0, minPosInclusive);
    for (let k = 0; k < startPos; k++) trialBuf[k] = order[k]!;
    trialBuf[startPos] = placeId;
    for (let k = startPos; k < curLen; k++) trialBuf[k + 1] = order[k]!;

    let bestPos = -1;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let pos = startPos; pos <= curLen; pos++) {
      if (pos > startPos) {
        trialBuf[pos - 1] = trialBuf[pos]!;
        trialBuf[pos] = placeId;
      }
      const times = computeTimesMetricsLen(problem, day, trialBuf, trialLen);
      if (times.feasible) {
        const cost = wTravel * times.travelMin + wWait * times.waitMin;
        // On ties prefer the later position (stable append semantics).
        if (cost <= bestCost) {
          bestCost = cost;
          bestPos = pos;
        }
      }
    }
    if (bestPos < 0) {
      dropped.push({ placeId, reason: reasonFor(place) });
      return false;
    }
    order.splice(bestPos, 0, placeId);
    return true;
  };

  // 1. Pinned places in their pinned order (each after the previous pinned one).
  for (const id of pinnedInDay) {
    tryInsert(id, lastPinnedIdx + 1);
    const idx = order.indexOf(id);
    if (idx >= 0) lastPinnedIdx = idx;
  }
  // 2. Non-pinned appointment places (hard windows) — may slot between pins;
  //    that does not change the pinned relative order.
  for (const id of appointmentPlaces) {
    tryInsert(id, 0);
  }
  // 3. Everything else, most constrained first.
  for (const id of rest) {
    tryInsert(id, 0);
  }

  // Improvement: Or-opt (relocate 1-3 place segments) + 2-opt (reverse),
  // accepted only when feasible, pin-preserving and cheaper.
  const n = order.length;
  const baseTimes = computeTimesMetricsLen(problem, day, order, n);
  let bestCost = wTravel * baseTimes.travelMin + wWait * baseTimes.waitMin;
  const expectedPinned = pinnedSet.size > 1 ? pinnedSignature(order, pinnedSet) : null;
  const checkPins = expectedPinned !== null && expectedPinned.length > 1;
  const withoutBuf: string[] = n > 1 ? new Array<string>(n) : [];
  const segBuf: [string, string, string] = ["", "", ""];

  let improved = n > 1;
  let guard = 0;
  while (improved && guard++ < 50) {
    improved = false;
    for (let i = 0; i < n; i++) {
      for (let len = 1; len <= 3 && i + len <= n; len++) {
        for (let s = 0; s < len; s++) segBuf[s] = order[i + s]!;
        const m = n - len;
        for (let k = 0; k < i; k++) withoutBuf[k] = order[k]!;
        for (let k = i + len; k < n; k++) withoutBuf[k - len] = order[k]!;
        for (let pos = 0; pos <= m; pos++) {
          if (pos === i || pos === i + len) continue; // identical reinsertion position
          let w = 0;
          for (let k = 0; k < pos; k++) trialBuf[w++] = withoutBuf[k]!;
          for (let s = 0; s < len; s++) trialBuf[w++] = segBuf[s]!;
          for (let k = pos; k < m; k++) trialBuf[w++] = withoutBuf[k]!;
          if (checkPins && !matchesPinnedOrder(trialBuf, n, pinnedSet, expectedPinned!)) continue;
          const times = computeTimesMetricsLen(problem, day, trialBuf, n);
          if (!times.feasible) continue;
          const cost = wTravel * times.travelMin + wWait * times.waitMin;
          if (cost < bestCost - 1e-9) {
            bestCost = cost;
            for (let k = 0; k < n; k++) order[k] = trialBuf[k]!;
            improved = true;
          }
        }
      }
    }
    // 2-opt: reverse a segment.
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        for (let k = 0; k < i; k++) trialBuf[k] = order[k]!;
        for (let k = 0; k <= j - i; k++) trialBuf[i + k] = order[j - k]!;
        for (let k = j + 1; k < n; k++) trialBuf[k] = order[k]!;
        if (checkPins && !matchesPinnedOrder(trialBuf, n, pinnedSet, expectedPinned!)) continue;
        const times = computeTimesMetricsLen(problem, day, trialBuf, n);
        if (!times.feasible) continue;
        const cost = wTravel * times.travelMin + wWait * times.waitMin;
        if (cost < bestCost - 1e-9) {
          bestCost = cost;
          for (let k = 0; k < n; k++) order[k] = trialBuf[k]!;
          improved = true;
        }
      }
    }
  }

  const times = computeTimes(problem, day, order);
  const dayEnd = resolveDay(cache, problem, day).endMin;
  return {
    order,
    dropped,
    stops: times.stops,
    legs: times.legs,
    travelMin: times.travelMin,
    waitMin: times.waitMin,
    // Signed — see the field doc above. Not clamped to 0: a negative value
    // means the day (e.g. force-relaxed) runs past its soft end.
    slackMin: Number.isFinite(times.endMin) ? Math.round(dayEnd - times.endMin) : 0,
  };
}

/** Places actually used in a day plan (ordered). */
export function orderOf(stops: Stop[]): string[] {
  return stops.map((s) => s.placeId);
}

export type { Place };
