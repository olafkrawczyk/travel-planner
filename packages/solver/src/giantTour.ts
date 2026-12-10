import type { Problem } from "./matrix";

/**
 * Giant TSP tour over all schedulable places: nearest-neighbour construction
 * from every start, then 2-opt and Or-opt improvement of the `K_STARTS` best
 * constructions on the symmetric heuristic cost; the cheapest result wins.
 * Deterministic. `stats` (tests only) records the most improvement passes
 * any single local search used.
 */
export function giantTour(problem: Problem, placeIds?: string[], stats?: { passes: number }): string[] {
  const ids = placeIds ?? problem.places.map((p) => p.id);
  const n = ids.length;
  if (n <= 1) return ids;

  // Precompute the flat symmetric heuristic cost grid once over i < j
  // (take the min direction to be robust against asymmetric overrides).
  const matrix = problem.matrix;
  const d = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const idI = ids[i]!;
    const rowI = i * n;
    for (let j = i + 1; j < n; j++) {
      const idJ = ids[j]!;
      const c = Math.min(matrix.minutes(idI, idJ), matrix.minutes(idJ, idI));
      d[rowI + j] = c;
      d[j * n + i] = c;
    }
  }

  // Local search from the K best nearest-neighbour starts (not just the
  // best one): 2-opt/Or-opt converges in a handful of passes, and different
  // starts land in different local optima.
  const starts = Array.from({ length: n }, (_, start) => {
    const t = nearestNeighbour(n, start, d);
    return { t, start, c: tourCost(t, n, d) };
  })
    .sort((x, y) => x.c - y.c || x.start - y.start)
    .slice(0, Math.min(K_STARTS, n));
  let bestTour: Int32Array | null = null;
  let bestTourCost = Number.POSITIVE_INFINITY;
  for (const { t } of starts) {
    const improvedTour = localSearch(t, n, d, stats);
    const c = tourCost(improvedTour, n, d);
    if (c < bestTourCost - 1e-9) {
      bestTourCost = c;
      bestTour = improvedTour;
    }
  }
  const out: string[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = ids[bestTour![i]!]!;
  return out;
}

/**
 * Local-search restarts. Before the 2-opt termination fix the loop always
 * ran its full 100 guard passes (see `localSearch`), whose accidental
 * perturbation happened to reach better tours than one clean descent; a few
 * clean restarts recover that quality (identical Tokyo/Warsaw tours) for far
 * fewer passes in total.
 */
const K_STARTS = 4;

function localSearch(
  initial: Int32Array,
  n: number,
  d: Float64Array,
  stats?: { passes: number },
): Int32Array {
  let tour = initial;
  let nextTour: Int32Array = new Int32Array(n);
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 100) {
    if (stats) stats.passes = Math.max(stats.passes, guard);
    improved = false;
    // 2-opt (tour treated as a cycle). At i = 0 the predecessor of tour[0]
    // is tour[n-1], so j = n-1 would make the "reversal" the whole cycle:
    // a = e and b = f, delta 0 vs. a positive cost → exclude that move.
    for (let i = 0; i < n - 1; i++) {
      const jLimit = i === 0 ? n - 1 : n;
      for (let j = i + 2; j < jLimit; j++) {
        const a = tour[i === 0 ? n - 1 : i - 1]!;
        const b = tour[i]!;
        const e = tour[j]!;
        const f = tour[j + 1 === n ? 0 : j + 1]!;
        if (d[a * n + e]! + d[b * n + f]! < d[a * n + b]! + d[e * n + f]! - 1e-9) {
          let lo = i;
          let hi = j;
          while (lo < hi) {
            const tmp = tour[lo]!;
            tour[lo] = tour[hi]!;
            tour[hi] = tmp;
            lo++;
            hi--;
          }
          improved = true;
        }
      }
    }
    // Or-opt: relocate segments of 1..3 using O(1) edge deltas without
    // allocating `without` arrays — index directly into `tour` and only
    // materialize the relocated tour when an improving move triggers.
    outer: for (let i = 0; i < n; i++) {
      for (let len = 1; len <= 3 && i + len <= n; len++) {
        const m = n - len;
        if (m === 0) continue;
        const segFirst = tour[i]!;
        const segLast = tour[i + len - 1]!;
        const prev = tour[i === 0 ? n - 1 : i - 1]!;
        const next = tour[i + len === n ? 0 : i + len]!;
        const removeDelta =
          d[prev * n + next]! - d[prev * n + segFirst]! - d[segLast * n + next]!;
        const segLastRow = segLast * n;
        for (let pos = 0; pos <= m; pos++) {
          if (pos === i) continue;
          const beforeIdx = pos === 0 ? m - 1 : pos - 1;
          const afterIdx = pos === m ? 0 : pos;
          const before = tour[beforeIdx < i ? beforeIdx : beforeIdx + len]!;
          const after = tour[afterIdx < i ? afterIdx : afterIdx + len]!;
          const insertDelta =
            d[before * n + segFirst]! + d[segLastRow + after]! - d[before * n + after]!;
          if (removeDelta + insertDelta < -1e-9) {
            let w = 0;
            for (let u = 0; u < pos; u++) nextTour[w++] = tour[u < i ? u : u + len]!;
            for (let u = 0; u < len; u++) nextTour[w++] = tour[i + u]!;
            for (let u = pos; u < m; u++) nextTour[w++] = tour[u < i ? u : u + len]!;
            const tmp = tour;
            tour = nextTour;
            nextTour = tmp;
            improved = true;
            break outer;
          }
        }
      }
    }
  }

  return tour;
}

function nearestNeighbour(n: number, start: number, d: Float64Array): Int32Array {
  const visited = new Uint8Array(n);
  const tour = new Int32Array(n);
  tour[0] = start;
  visited[start] = 1;
  let cur = start;
  for (let step = 1; step < n; step++) {
    let bestJ = -1;
    let bestC = Number.POSITIVE_INFINITY;
    const row = cur * n;
    for (let j = 0; j < n; j++) {
      if (!visited[j] && d[row + j]! < bestC) {
        bestC = d[row + j]!;
        bestJ = j;
      }
    }
    visited[bestJ] = 1;
    tour[step] = bestJ;
    cur = bestJ;
  }
  return tour;
}

function tourCost(tour: Int32Array, n: number, d: Float64Array): number {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += d[tour[i]! * n + tour[i + 1 === n ? 0 : i + 1]!]!;
  }
  return sum;
}
