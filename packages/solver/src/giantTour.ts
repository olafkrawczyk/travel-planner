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

  // Precompute the symmetric heuristic cost grid once (the heuristic is
  // symmetric; take the min direction to be robust against overrides). This
  // keeps the improvement loops free of Map lookups.
  const d: number[][] = ids.map((_, i) =>
    ids.map((__, j) =>
      i === j
        ? 0
        : Math.min(problem.matrix.minutes(ids[i]!, ids[j]!), problem.matrix.minutes(ids[j]!, ids[i]!)),
    ),
  );
  const cost = (i: number, j: number): number => d[i]![j]!;

  // Local search from the K best nearest-neighbour starts (not just the
  // best one): 2-opt/Or-opt converges in a handful of passes, and different
  // starts land in different local optima.
  const starts = Array.from({ length: n }, (_, start) => nearestNeighbour(n, start, cost))
    .map((t, start) => ({ t, start, c: tourCost(t, cost) }))
    .sort((x, y) => x.c - y.c || x.start - y.start)
    .slice(0, Math.min(K_STARTS, n));
  let bestTour: number[] | null = null;
  let bestTourCost = Number.POSITIVE_INFINITY;
  for (const { t } of starts) {
    const improvedTour = localSearch(t, n, cost, stats);
    const c = tourCost(improvedTour, cost);
    if (c < bestTourCost - 1e-9) {
      bestTourCost = c;
      bestTour = improvedTour;
    }
  }
  return bestTour!.map((i) => ids[i]!);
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
  initial: number[],
  n: number,
  cost: (i: number, j: number) => number,
  stats?: { passes: number },
): number[] {
  let tour = initial;
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 100) {
    if (stats) stats.passes = Math.max(stats.passes, guard);
    improved = false;
    // 2-opt (tour treated as a cycle). At i = 0 the predecessor of tour[0]
    // is tour[n-1], so j = n-1 would make the "reversal" the whole cycle:
    // a = e and b = f, delta 0 vs. a positive cost → it was always accepted
    // and kept `improved` true for every guard pass. Exclude that move.
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 2; j < (i === 0 ? n - 1 : n); j++) {
        const a = tour[i - 1 < 0 ? n - 1 : i - 1]!;
        const b = tour[i]!;
        const e = tour[j]!;
        const f = tour[(j + 1) % n]!;
        if (cost(a, e) + cost(b, f) < cost(a, b) + cost(e, f) - 1e-9) {
          const seg = tour.slice(i, j + 1).reverse();
          tour = [...tour.slice(0, i), ...seg, ...tour.slice(j + 1)];
          improved = true;
        }
      }
    }
    // Or-opt: relocate segments of 1..3. Each trial's cost change is computed
    // as an O(1) edge delta (only the <=3 edges touched by removing the
    // segment and re-splicing it in change) instead of rebuilding the array
    // and calling `tourCost` (O(n)) on it — that recompute made this loop
    // O(n) trials x O(n) per trial = O(n^2) per (i, len), times O(n) values
    // of i, i.e. O(n^3) per guard pass, which measured as the dominant cost
    // of `giantTour` (~2s of a ~2.85s total at N=100 — see the perf-defect
    // writeup this fixes; `perf.test.ts`/`giantTour.test.ts` cover the
    // regression). The delta below is mathematically identical to
    // `tourCost(trial) - tourCost(tour)` (same edges, same arithmetic, just
    // without re-summing the O(n) unaffected edges), so the accept/reject
    // decision — and therefore the tour this converges to — is unchanged;
    // the full trial array is only ever built once an improving move is
    // actually found and applied, not for every candidate.
    outer: for (let i = 0; i < n; i++) {
      for (let len = 1; len <= 3 && i + len <= n; len++) {
        const segFirst = tour[i]!;
        const segLast = tour[i + len - 1]!;
        const prev = tour[(i - 1 + n) % n]!;
        const next = tour[(i + len) % n]!;
        // Cost of closing the gap left by removing [i, i+len) from the cycle.
        const removeDelta = cost(prev, next) - cost(prev, segFirst) - cost(segLast, next);
        const without = [...tour.slice(0, i), ...tour.slice(i + len)];
        const m = without.length;
        for (let pos = 0; pos <= m; pos++) {
          if (pos === i) continue;
          const before = without[(pos - 1 + m) % m]!;
          const after = without[pos % m]!;
          const insertDelta = cost(before, segFirst) + cost(segLast, after) - cost(before, after);
          if (removeDelta + insertDelta < -1e-9) {
            const seg = tour.slice(i, i + len);
            tour = [...without.slice(0, pos), ...seg, ...without.slice(pos)];
            improved = true;
            break outer;
          }
        }
      }
    }
  }

  return tour;
}

function nearestNeighbour(
  n: number,
  start: number,
  cost: (i: number, j: number) => number,
): number[] {
  const visited = new Array<boolean>(n).fill(false);
  const tour: number[] = [start];
  visited[start] = true;
  let cur = start;
  for (let step = 1; step < n; step++) {
    let bestJ = -1;
    let bestC = Number.POSITIVE_INFINITY;
    for (let j = 0; j < n; j++) {
      if (!visited[j] && cost(cur, j) < bestC) {
        bestC = cost(cur, j);
        bestJ = j;
      }
    }
    visited[bestJ] = true;
    tour.push(bestJ);
    cur = bestJ;
  }
  return tour;
}

function tourCost(tour: number[], cost: (i: number, j: number) => number): number {
  let sum = 0;
  for (let i = 0; i < tour.length; i++) {
    sum += cost(tour[i]!, tour[(i + 1) % tour.length]!);
  }
  return sum;
}
