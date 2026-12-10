import { parseHHMM } from "@app/domain";
import { type Problem } from "./matrix";

export interface SplitResult {
  /** One segment (ordered place ids, possibly empty) per day, in day order. */
  segments: string[][];
  /**
   * Total DP cost of this split: the sum, across all days, of each day's
   * segment cost (travel + dwell + return-to-base, plus the heavy but finite
   * penalties for time-budget overruns and appointment violations). Lower is
   * better; callers compare `cost` across tour rotations/reversals to pick
   * the best split (see `solve.ts`).
   */
  cost: number;
}

const APPT_PENALTY = 1e9;
const OVERRUN_PENALTY = 1e7;

function buildAdjacentEdges(
  tour: string[],
  problem: Problem,
  dayIdx?: number,
): Float64Array {
  const n = tour.length;
  const adj = new Float64Array(n);
  const matrix = problem.matrix;
  for (let i = 1; i < n; i++) {
    adj[i] =
      dayIdx === undefined
        ? matrix.minutes(tour[i - 1]!, tour[i]!)
        : matrix.minutesForDay(tour[i - 1]!, tour[i]!, dayIdx);
  }
  return adj;
}

/**
 * Prins split DP: cut the giant tour into |days| consecutive segments.
 * Segment cost = baseStart -> segment -> baseEnd incl. dwell and travel.
 * Time-budget overruns and appointment violations are heavily penalised (but
 * finite) so the DP always yields a full partition; violations are later
 * reported as unscheduled by day sequencing. Locked days only ever take the
 * empty segment (a fresh split has no previous content to keep for them).
 */
export function split(problem: Problem, tour: string[]): SplitResult {
  const days = problem.dayList;
  const D = days.length;
  const N = tour.length;
  const matrix = problem.matrix;
  const placesById = problem.placesById;

  const tourDwell = new Int32Array(N);
  const tourApptDayId: (string | null)[] = new Array(N);
  const tourApptStartMin = new Int32Array(N);
  for (let i = 0; i < N; i++) {
    const p = placesById.get(tour[i]!)!;
    tourDwell[i] = p.dwellMin;
    if (p.appointment) {
      tourApptDayId[i] = p.appointment.dayId;
      tourApptStartMin[i] = parseHHMM(p.appointment.start);
    } else {
      tourApptDayId[i] = null;
      tourApptStartMin[i] = -1;
    }
  }

  const adjDefault = buildAdjacentEdges(tour, problem);
  let adjCar: Float64Array | null = null;
  const fromStartMin = new Float64Array(N);
  const toEndMin = new Float64Array(N);

  const strideN = N + 1;
  let dpPrev = new Float64Array(strideN);
  let dpNext = new Float64Array(strideN);
  dpPrev.fill(Number.POSITIVE_INFINITY);
  dpPrev[0] = 0;
  const back = new Int32Array((D + 1) * strideN);
  back.fill(-1);

  for (let d = 0; d < D; d++) {
    const day = days[d]!;
    const backRow = (d + 1) * strideN;

    if (day.locked) {
      // A locked day keeps only its existing content, which `split` (fresh
      // construction) does not have: it may only take the empty segment.
      for (let j = 0; j <= N; j++) {
        const v = dpPrev[j]!;
        if (Number.isFinite(v)) {
          dpNext[j] = v;
          back[backRow + j] = j;
        } else {
          dpNext[j] = Number.POSITIVE_INFINITY;
        }
      }
      const tmp = dpPrev;
      dpPrev = dpNext;
      dpNext = tmp;
      continue;
    }

    dpNext.fill(Number.POSITIVE_INFINITY);
    const dayStart = parseHHMM(day.start);
    const dayEnd = parseHHMM(day.end);
    const dayId = day.id;
    const startNode = day.startLocation === "base" ? day.baseStartId : day.startLocation;
    const endNode = day.endLocation === "base" ? day.baseEndId : day.endLocation;

    let adj = adjDefault;
    if (matrix.hasCar(d) && !problem.settings.carOnly) {
      if (!adjCar) adjCar = buildAdjacentEdges(tour, problem, d);
      adj = adjCar;
    }

    for (let p = 0; p < N; p++) {
      const id = tour[p]!;
      fromStartMin[p] = matrix.minutesForDay(startNode, id, d);
      toEndMin[p] = matrix.minutesForDay(id, endNode, d);
    }

    for (let j = 0; j <= N; j++) {
      const baseCost = dpPrev[j]!;
      if (!Number.isFinite(baseCost)) continue;

      // Empty segment (k = j, cost = 0). `<=` favours the largest j (earlier days fill first).
      if (baseCost <= dpNext[j]!) {
        dpNext[j] = baseCost;
        back[backRow + j] = j;
      }

      let travel = 0;
      let dwell = 0;
      let t = dayStart;
      let apptMissed = false;
      let wrongDayAppts = 0;
      for (let k = j + 1; k <= N; k++) {
        const idx = k - 1;
        const m = k === j + 1 ? fromStartMin[idx]! : adj[idx]!;
        travel += m;
        t += m;
        const apptDay = tourApptDayId[idx];
        if (apptDay !== null) {
          if (apptDay !== dayId) {
            wrongDayAppts++;
          } else {
            const appt = tourApptStartMin[idx]!;
            if (t > appt) apptMissed = true; // window violated; later arrivals only worsen
            else if (t < appt) t = appt; // wait until the window
          }
        }
        const pDwell = tourDwell[idx]!;
        dwell += pDwell;
        t += pDwell;
        const backMin = toEndMin[idx]!;
        const endMin = t + backMin;
        const overrun = Math.max(0, endMin - dayEnd);
        const seg =
          travel +
          dwell +
          backMin +
          overrun * OVERRUN_PENALTY +
          (apptMissed ? APPT_PENALTY : 0) +
          wrongDayAppts * APPT_PENALTY;
        if (!Number.isFinite(seg)) continue;
        const total = baseCost + seg;
        if (total <= dpNext[k]!) {
          dpNext[k] = total;
          back[backRow + k] = j;
        }
      }
    }

    const tmp = dpPrev;
    dpPrev = dpNext;
    dpNext = tmp;
  }

  // Every unlocked day's segment costs are finite, so the partition is
  // complete unless every day is locked: then nothing can be placed.
  if (!Number.isFinite(dpPrev[N]!)) {
    return { segments: days.map(() => []), cost: N === 0 ? 0 : Number.POSITIVE_INFINITY };
  }

  // Reconstruct cut points.
  const cuts: number[] = new Array(D + 1);
  let pos = N;
  for (let d = D; d >= 1; d--) {
    cuts[d] = pos;
    pos = back[d * strideN + pos]!;
    if (pos < 0) pos = 0; // defensive; unreachable with finite segCost
  }
  cuts[0] = 0;

  const segments: string[][] = [];
  for (let d = 0; d < D; d++) {
    segments.push(tour.slice(cuts[d]!, cuts[d + 1]!));
  }
  return { segments, cost: dpPrev[N]! };
}
