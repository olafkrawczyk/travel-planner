import { describe, expect, it } from "vitest";
import { parseHHMM, type Itinerary, type Place } from "@app/domain";
import { solve, resolve } from "./solve";
import { alns, evaluate, insertPlace, type State } from "./alns";
import { classifyUnscheduled, explainUnscheduled } from "./explain";
import { giantTour } from "./giantTour";
import { buildProblem } from "./matrix";
import { computeTimes, sequenceDay } from "./sequence";
import { split } from "./split";
import { DEG_PER_KM, place, trip } from "./testUtils";

const base = (): Place => place({ id: "baseA", lat: 35.66, lng: 139.68, dwellMin: 0, category: "hotel" });

/** n places on a 5-wide grid with 1.5 km spacing around the base. */
function grid(n: number, dwell = 90): Place[] {
  const ps = [base()];
  for (let i = 0; i < n; i++) {
    ps.push(
      place({
        id: "p" + i,
        lat: 35.66 + (i % 5) * 1.5 * DEG_PER_KM,
        lng: 139.68 + Math.floor(i / 5) * 1.5 * DEG_PER_KM,
        dwellMin: dwell,
      }),
    );
  }
  return ps;
}

/** n places on a line north of the base, `km` apart. */
function line(n: number, dwell: number, km = 1): Place[] {
  const ps = [base()];
  for (let i = 0; i < n; i++) ps.push(place({ id: "p" + i, lat: 35.66 + i * km * DEG_PER_KM, lng: 139.68, dwellMin: dwell }));
  return ps;
}

/** Every place id appears at most once across days + unscheduled. */
function expectUnique(it: Itinerary): void {
  const ids = [...it.days.flatMap((d) => d.stops.map((s) => s.placeId)), ...it.unscheduled.map((u) => u.placeId)];
  expect(ids.length).toBe(new Set(ids).size);
}

function dayOf(it: Itinerary, id: string): string | undefined {
  return it.days.find((d) => d.stops.some((s) => s.placeId === id))?.dayId;
}

describe("bug 1: locked days in solve()", () => {
  it("does not put places on a locked day when solving from scratch", () => {
    const t = trip({ places: line(6, 90), days: [{ id: "d1", locked: true }, { id: "d2" }] });
    const it = solve({ trip: t, seed: 1, maxIterations: 50 });
    expect(it.days[0]!.stops).toEqual([]);
    expect(it.days[1]!.stops.length).toBeGreaterThan(0);
    expectUnique(it);
  });

  it("does not put places on a locked day with clusterFirst either", () => {
    const t = trip({
      places: line(6, 90),
      days: [{ id: "d1", locked: true }, { id: "d2" }],
      settings: { solverStrategy: "clusterFirst" },
    });
    const it = solve({ trip: t, seed: 1, maxIterations: 50 });
    expect(it.days[0]!.stops).toEqual([]);
    expectUnique(it);
  });

  it("a locked day still keeps places whose appointment names it", () => {
    const t = trip({ places: line(4, 60), days: [{ id: "d1", locked: true }, { id: "d2" }] });
    t.places.find((p) => p.id === "p2")!.appointment = { dayId: "d1", start: "11:00" };
    const it = solve({ trip: t, seed: 1, maxIterations: 50 });
    expect(it.days[0]!.stops.map((s) => s.placeId)).toEqual(["p2"]);
    expectUnique(it);
  });

  it("split never assigns a non-empty segment to a locked day", () => {
    const t = trip({ places: line(6, 60), days: [{ id: "d1", locked: true }, { id: "d2" }, { id: "d3" }] });
    const problem = buildProblem(t);
    const res = split(problem, ["p0", "p1", "p2", "p3", "p4", "p5"]);
    expect(res.segments[0]).toEqual([]);
    expect(res.segments.flat().sort()).toEqual(["p0", "p1", "p2", "p3", "p4", "p5"]);
  });

  it("split with every day locked yields empty segments, not a crash", () => {
    const t = trip({ places: line(3, 60), days: [{ id: "d1", locked: true }] });
    const res = split(buildProblem(t), ["p0", "p1", "p2"]);
    expect(res.segments).toEqual([[]]);
  });

  it("insertPlace refuses a locked day", () => {
    const t = trip({ places: line(2, 60), days: [{ id: "d1", locked: true }] });
    const problem = buildProblem(t);
    const state: State = { days: [[]], pool: ["p0"] };
    expect(insertPlace(problem, state, 0, "p0")).toBe(false);
    expect(state.days[0]).toEqual([]);
  });
});

describe("bug 2: forceDayId only relaxes the forced places' own overrun", () => {
  it("does not pile non-forced places onto a forced day past midnight", () => {
    const t = trip({ places: grid(20), days: [{ id: "d1" }, { id: "d2", end: "12:00" }] });
    t.places.find((p) => p.id === "p3")!.forceDayId = "d1";
    for (const maxIterations of [0, 500]) {
      const it = solve({ trip: t, seed: 1, maxIterations });
      const d1 = it.days[0]!;
      expect(d1.stops.map((s) => s.placeId)).toContain("p3");
      // Non-forced content must fit within the day's soft end; only the
      // forced place's own time may run over (90 min dwell + travel).
      expect(d1.slackMin).toBeGreaterThan(-150);
      // Times are monotonic — never wrap past midnight.
      let prev = -1;
      for (const s of d1.stops) {
        const a = parseHHMM(s.arrive);
        expect(a).toBeGreaterThanOrEqual(prev);
        prev = parseHHMM(s.depart);
        expect(prev).toBeGreaterThanOrEqual(a);
      }
      expectUnique(it);
    }
  });

  it("computeTimes rejects non-forced overrun on a forced day", () => {
    const t = trip({ places: line(4, 200, 0.5), days: [{ id: "d1", end: "15:00" }] });
    t.places.find((p) => p.id === "p0")!.forceDayId = "d1";
    const problem = buildProblem(t);
    const day = problem.dayList[0]!;
    // p1 + p2 alone (non-forced) overrun 15:00 → infeasible even with p0 forced.
    expect(computeTimes(problem, day, ["p0", "p1", "p2"]).feasible).toBe(false);
    // p1 alone fits; the forced p0 may push the day past its end.
    const ok = computeTimes(problem, day, ["p1", "p0"]);
    expect(ok.feasible).toBe(true);
    expect(ok.endMin).toBeGreaterThan(parseHHMM("15:00"));
  });

  it("never lets a day run past 24:00, even when force-relaxed", () => {
    const t = trip({ places: line(3, 400, 0.5), days: [{ id: "d1", start: "09:00", end: "21:00" }] });
    for (const p of t.places) if (p.id !== "baseA") p.forceDayId = "d1";
    const problem = buildProblem(t);
    const day = problem.dayList[0]!;
    expect(computeTimes(problem, day, ["p0", "p1", "p2"]).feasible).toBe(false);
    expect(computeTimes(problem, day, ["p0", "p1", "p2"], true).feasible).toBe(false);
    expect(computeTimes(problem, day, ["p0", "p1"]).feasible).toBe(true);
  });

  it("charges the over-budget penalty for non-forced overrun on a forced day", () => {
    const t = trip({ places: line(3, 200, 0.5), days: [{ id: "d1", end: "13:00" }] });
    t.places.find((p) => p.id === "p0")!.forceDayId = "d1";
    const problem = buildProblem(t);
    // p1+p2 alone end ~16:30 → overrun counted even though p0 is forced.
    expect(evaluate(problem, { days: [["p0", "p1", "p2"]], pool: [] }).overBudgetMin).toBeGreaterThan(0);
    // Only the forced place overruns → exempt.
    expect(evaluate(problem, { days: [["p0", "p1"]], pool: [] }).overBudgetMin).toBe(0);
  });
});

describe("bug 3: day.pinnedOrder is respected", () => {
  it("solve keeps pinned places on their day in pinned order", () => {
    const t = trip({ places: grid(12), days: [{ id: "d1", pinnedOrder: ["p9", "p0", "p11"] }, { id: "d2" }] });
    for (const maxIterations of [0, 300]) {
      const it = solve({ trip: t, seed: 1, maxIterations });
      const order = it.days[0]!.stops.map((s) => s.placeId).filter((id) => ["p9", "p0", "p11"].includes(id));
      expect(order).toEqual(["p9", "p0", "p11"]);
      expectUnique(it);
    }
  });

  it("ALNS never moves a pinned place off its day or breaks the pinned order", () => {
    const ps = line(6, 60, 2);
    ps[1]!.openingHours = { "2026-04-01": [{ start: "14:00", end: "20:00" }] };
    const t = trip({ places: ps, days: [{ id: "d1", pinnedOrder: ["p0", "p3"] }, { id: "d2" }] });
    const problem = buildProblem(t);
    const s1 = sequenceDay(problem, problem.dayList[0]!, ["p0", "p1", "p2", "p3"]);
    const s2 = sequenceDay(problem, problem.dayList[1]!, ["p4", "p5"]);
    for (const seed of [1, 2, 3]) {
      const { best } = alns(problem, { days: [s1.order, s2.order], pool: [] }, { seed, maxIterations: 1000 });
      const pins = best.days[0]!.filter((id) => id === "p0" || id === "p3");
      expect(pins).toEqual(["p0", "p3"]);
      expect(best.days[1]).not.toContain("p0");
      expect(best.days[1]).not.toContain("p3");
    }
  });

  it("insertPlace keeps pinned ids on their day and in relative order", () => {
    const t = trip({ places: line(4, 30), days: [{ id: "d1", pinnedOrder: ["p3", "p0"] }, { id: "d2" }] });
    const problem = buildProblem(t);
    const other: State = { days: [[], []], pool: [] };
    expect(insertPlace(problem, other, 1, "p3")).toBe(false);
    const st: State = { days: [["p3"], []], pool: [] };
    expect(insertPlace(problem, st, 0, "p0")).toBe(true);
    expect(st.days[0]).toEqual(["p3", "p0"]);
  });
});

describe("bug 4: locked day + appointment moved elsewhere", () => {
  it("never shows a place on two days", () => {
    const t = trip({ places: grid(6), days: [{ id: "d1" }, { id: "d2" }] });
    const first = solve({ trip: t, seed: 1, maxIterations: 200 });
    const victim = first.days[0]!.stops[0]!.placeId;
    t.days[0]!.locked = true;
    t.places.find((p) => p.id === victim)!.appointment = { dayId: "d2", start: "15:00" };
    const second = resolve({ trip: t, previous: first, edit: { type: "full" }, seed: 1 });
    expectUnique(second);
    // Locked day stays verbatim.
    expect(second.days[0]).toEqual(first.days[0]);
  });
});

describe("bug 5: places dropped by a re-sequence may go to any unlocked day", () => {
  it("dwell change re-homes a dropped place on another day", () => {
    const t = trip({ places: line(6, 100), days: [{ id: "d1", end: "15:00" }, { id: "d2" }] });
    const first = solve({ trip: t, seed: 1 });
    expect(first.unscheduled).toEqual([]);
    const victim = first.days[0]!.stops[0]!.placeId;
    const t2 = structuredClone(t);
    t2.places.find((p) => p.id === victim)!.dwellMin = 250;
    const r = resolve({ trip: t2, previous: first, edit: { type: "dwellChange", placeId: victim }, seed: 1 });
    expectUnique(r);
    expect(r.unscheduled).toEqual([]);
  });

  it("classifyUnscheduled never says window_conflict for a place with no windows/appointment", () => {
    const t = trip({ places: line(3, 100), days: [{ id: "d1" }] });
    const problem = buildProblem(t);
    // p0 would fit on d1 — but it has no windows, so the only honest reason is no_time.
    expect(classifyUnscheduled(problem, { days: [["p1"]], pool: ["p0"] }, "p0")).toBe("no_time");
  });

  it("explains an appointment on a locked day specifically", () => {
    const t = trip({ places: line(2, 60), days: [{ id: "d1", locked: true }, { id: "d2" }] });
    t.places.find((p) => p.id === "p0")!.appointment = { dayId: "d1", start: "10:00" };
    const problem = buildProblem(t);
    const state: State = { days: [[], []], pool: ["p0"] };
    const reason = classifyUnscheduled(problem, state, "p0");
    expect(explainUnscheduled(problem, state, "p0", reason)).toMatch(/locked/i);
  });

  it("explains a forced day that no longer exists specifically", () => {
    const t = trip({ places: line(2, 60), days: [{ id: "d1" }] });
    t.places.find((p) => p.id === "p0")!.forceDayId = "gone";
    const problem = buildProblem(t);
    const state: State = { days: [[]], pool: ["p0"] };
    const reason = classifyUnscheduled(problem, state, "p0");
    expect(explainUnscheduled(problem, state, "p0", reason)).toMatch(/no longer/i);
  });
});

describe("bug 6: forceInsert moves the place instead of duplicating it", () => {
  it("removes the place from its previous day", () => {
    const t = trip({ places: line(6, 60), days: [{ id: "d1" }, { id: "d2" }] });
    const first = solve({ trip: t, seed: 1, maxIterations: 100 });
    const victim = first.days[0]!.stops[0]!.placeId;
    // Direct API use: forceInsert without a persisted forceDayId.
    const r = resolve({ trip: t, previous: first, edit: { type: "forceInsert", placeId: victim, dayId: "d2" }, seed: 1 });
    expectUnique(r);
    expect(dayOf(r, victim)).toBe("d2");
  });
});

describe("bug 7: giantTour 2-opt terminates", () => {
  it("does not burn all 100 guard passes reversing the whole tour", () => {
    const t = trip({ places: line(5, 60), days: [{ id: "d1" }] });
    const stats = { passes: 0 };
    giantTour(buildProblem(t), undefined, stats);
    expect(stats.passes).toBeGreaterThan(0);
    expect(stats.passes).toBeLessThan(10);
  });
});
