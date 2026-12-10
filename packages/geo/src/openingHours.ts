/**
 * Adapter around the `opening_hours` npm library: expands an OSM
 * `opening_hours` expression into concrete per-date TimeWindows for a
 * trip's date range. Pure computation (no network, no solver changes);
 * every failure mode degrades to null (= leave the place without
 * windows, i.e. always open) so callers can inform the user.
 *
 * Known limitation: OSM hours are local to the POI; this MVP assumes
 * they are local to the trip (a single trip timezone). Location-dependent
 * selectors (sunrise/sunset/PH) are treated as unusable rather than
 * silently wrong.
 */

import opening_hours from "opening_hours";
import type { TimeWindow, WeeklyPattern, Weekday, DayPattern } from "@app/domain";
import { weekdayOf } from "@app/domain";

/** Per-date windows keyed by YYYY-MM-DD, or null when the tag is
 *  unusable (missing/unparseable/location-dependent) or means 24/7
 *  (= always open, no windows needed). */
export type OpeningHoursExpansion = Record<string, TimeWindow[]> | null;

/** Selectors the parser can only resolve with a position/country context,
 *  which the adapter does not receive → treat as unusable for the MVP. */
const LOCATION_DEPENDENT = /\b(sunrise|sunset|dawn|dusk)\b/i;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local-time HH:mm of a Date (the parser works in machine-local time,
 *  so trip-local dates map onto it consistently). */
function hhmm(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Local midnight of a YYYY-MM-DD string. */
function startOfDay(date: string): Date {
  const parts = date.split("-").map(Number);
  return new Date(parts[0] ?? 1970, (parts[1] ?? 1) - 1, parts[2] ?? 1, 0, 0, 0, 0);
}

/** Local midnight of the day after `day` (a local-midnight Date). Uses
 *  calendar arithmetic rather than `+ 24h`, which is wrong on DST
 *  transition days (23 or 25 hours long). */
function nextMidnight(day: Date): Date {
  const d = new Date(day.getTime());
  d.setDate(d.getDate() + 1);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Expand an OSM opening_hours expression into per-date TimeWindows.
 * Intervals are clipped to each day's bounds (overnight windows split),
 * merged per date, and formatted as HH:mm (end-of-day caps at 23:59).
 * Returns null when the expression cannot be used; an empty record means
 * "parsed fine but closed on every given date".
 */
export function expandOpeningHours(expr: string, dates: string[]): OpeningHoursExpansion {
  const value = expr.trim();
  // "24/7" (and nothing at all) = always open → no windows.
  if (!value || /^24\/7$/i.test(value)) return null;
  if (LOCATION_DEPENDENT.test(value)) return null;

  let oh: InstanceType<typeof opening_hours>;
  try {
    oh = new opening_hours(value);
  } catch {
    return null; // unparseable
  }

  if (dates.length === 0) return {};

  const dayBounds: { date: string; lo: number; hi: number }[] = new Array(dates.length);
  let datesSorted = true;
  let minLo = Infinity;
  let maxHi = -Infinity;
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]!;
    const dayStart = startOfDay(date);
    const lo = dayStart.getTime();
    const hi = nextMidnight(dayStart).getTime();
    dayBounds[i] = { date, lo, hi };
    if (i > 0 && lo < dayBounds[i - 1]!.lo) datesSorted = false;
    if (lo < minLo) minLo = lo;
    if (hi > maxHi) maxHi = hi;
  }

  let allIntervals: [Date, Date, boolean, string | undefined][];
  try {
    allIntervals = oh.getOpenIntervals(new Date(minLo), new Date(maxHi));
  } catch {
    // e.g. "PH off" without a country/position context.
    return null;
  }

  // `unknown === true` intervals (e.g. "Mo-Su unknown", "Sa off \"call\"")
  // say nothing about being open — never treat them as open windows.
  const spans: [number, number][] = [];
  let spansSorted = true;
  let prevStart = -Infinity;
  for (let i = 0; i < allIntervals.length; i++) {
    const [start, end, unknown] = allIntervals[i]!;
    if (unknown) continue;
    const s = start.getTime();
    const e = end.getTime();
    if (s < prevStart) spansSorted = false;
    prevStart = s;
    spans.push([s, e]);
  }
  // Only unknown state on every date: there is nothing usable to propose,
  // and an empty record would wrongly claim "closed on every date".
  if (spans.length === 0 && allIntervals.length > 0) return null;
  if (!spansSorted) spans.sort((a, b) => a[0] - b[0]);
  if (!datesSorted) dayBounds.sort((a, b) => a.lo - b.lo);

  const result: Record<string, TimeWindow[]> = {};
  let cursor = 0;
  for (let i = 0; i < dayBounds.length; i++) {
    const { date, lo, hi } = dayBounds[i]!;
    // Advance past intervals that ended on or before this day started.
    while (cursor < spans.length && spans[cursor]![1] <= lo) cursor++;
    // Clip & merge overlapping/adjacent intervals in one pass (spans are sorted by start).
    const cap = hi - 60_000;
    const merged: [number, number][] = [];
    for (let j = cursor; j < spans.length; j++) {
      const span = spans[j]!;
      if (span[0] >= hi) break;
      const s = span[0] > lo ? span[0] : lo;
      const e = span[1] < hi ? span[1] : hi;
      if (e <= s) continue;
      // Cap at one minute before midnight: stored times are HH:mm ≤ 23:59.
      const cappedE = e < cap ? e : cap;
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) {
        if (cappedE > last[1]) last[1] = cappedE;
      } else {
        merged.push([s, cappedE]);
      }
    }
    if (merged.length === 0) continue;
    result[date] = merged.map(([s, e]) => ({
      start: hhmm(new Date(s)),
      end: hhmm(new Date(e)),
    }));
  }
  return result;
}

/** A single date's resolved state: closed, or open with these windows
 *  (deep-equal on start/end pairs, order-sensitive — `expandOpeningHours`
 *  already returns sorted/merged windows so this is safe). */
type DateState = "closed" | TimeWindow[];

const WEEKDAYS: readonly Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

function stateKey(state: DateState): string {
  if (state === "closed") return "closed";
  if (state.length === 1) {
    const w = state[0]!;
    return `${w.start}-${w.end}`;
  }
  let key = "";
  for (let i = 0; i < state.length; i++) {
    const w = state[i]!;
    if (i > 0) key += ",";
    key += `${w.start}-${w.end}`;
  }
  return key;
}

function toDayPattern(state: DateState): DayPattern {
  return state === "closed" ? { kind: "closed" } : { kind: "open", windows: state };
}

/** The shape `deriveWeeklyProposal` returns: a full weekly pattern plus the
 *  per-date exceptions that diverge from it. */
export interface WeeklyProposal {
  weekly: WeeklyPattern;
  exceptions: Record<string, "closed" | TimeWindow[]>;
}

/**
 * Turns `expandOpeningHours`'s flat per-date expansion into the
 * weekly-pattern-plus-exceptions shape the PlaceEditor's OSM-review UI
 * diffs against a place's current stored pattern before the user applies
 * or discards it. Pure computation; never touches `expandOpeningHours`
 * itself or any stored data.
 *
 * - `expansion === null` (tag absent/unparseable/24-7/location-dependent,
 *   see `expandOpeningHours`'s doc comment) means there is nothing to
 *   propose → returns `null`.
 * - Otherwise every date in `dates` gets an actual state: `expansion[date]`
 *   if present and non-empty, else "closed" (per `expandOpeningHours`'s
 *   contract that a date missing from a non-null expansion parsed fine but
 *   is closed that day).
 * - Dates are grouped by weekday. Each of the 7 weekdays that has at least
 *   one date in `dates` gets the state shared by the STRICT MAJORITY of
 *   its dates as the weekly pattern; every date whose actual state differs
 *   from its weekday's chosen pattern is reported in `exceptions`, keyed
 *   by date. On a count tie, "open" is preferred over "closed", and a
 *   further tie between two different open window-sets is broken by
 *   whichever occurs earliest among that weekday's dates — both are
 *   deterministic but otherwise-arbitrary choices, per the task brief.
 * - A weekday with no dates at all in `dates` (e.g. a trip that never
 *   spans a Sunday) still gets an entry in `weekly` (it's a full 7-key
 *   type): it defaults to `{kind:"closed"}` since there is no evidence to
 *   support any other claim, and "closed" is the safer default than
 *   guessing "open" for a day the user never actually visited.
 */
export function deriveWeeklyProposal(
  expansion: OpeningHoursExpansion,
  dates: string[],
): WeeklyProposal | null {
  if (expansion === null) return null;

  interface DateInfo {
    date: string;
    wd: Weekday;
    state: DateState;
    key: string;
  }
  interface Tally {
    key: string;
    state: DateState;
    count: number;
    firstIndex: number;
  }

  const perDate: DateInfo[] = new Array(dates.length);
  const countsByWeekday = new Map<Weekday, Map<string, Tally>>();

  // Single pass over dates: cache (weekday, key, state) and tally counts per weekday.
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i]!;
    const wd = weekdayOf(date);
    const windows = expansion[date];
    const state: DateState = windows && windows.length > 0 ? windows : "closed";
    const key = stateKey(state);
    perDate[i] = { date, wd, state, key };

    let counts = countsByWeekday.get(wd);
    if (!counts) {
      counts = new Map();
      countsByWeekday.set(wd, counts);
    }
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { key, state, count: 1, firstIndex: i });
  }

  const weekly = {} as WeeklyPattern;
  const chosenKeyByWeekday = new Map<Weekday, string>();

  for (const wd of WEEKDAYS) {
    const counts = countsByWeekday.get(wd);
    if (!counts || counts.size === 0) {
      weekly[wd] = { kind: "closed" };
      continue;
    }

    // Single-pass argmax: count desc; tie-break prefers "open" over "closed", then earliest firstIndex.
    let best: Tally | undefined;
    for (const candidate of counts.values()) {
      if (
        !best ||
        candidate.count > best.count ||
        (candidate.count === best.count &&
          ((candidate.state !== "closed" && best.state === "closed") ||
            ((candidate.state === "closed") === (best.state === "closed") &&
              candidate.firstIndex < best.firstIndex)))
      ) {
        best = candidate;
      }
    }

    weekly[wd] = toDayPattern(best!.state);
    chosenKeyByWeekday.set(wd, best!.key);
  }

  const exceptions: Record<string, "closed" | TimeWindow[]> = {};
  for (let i = 0; i < perDate.length; i++) {
    const info = perDate[i]!;
    const chosenKey = chosenKeyByWeekday.get(info.wd);
    if (chosenKey !== undefined && info.key !== chosenKey) {
      exceptions[info.date] = info.state;
    }
  }

  return { weekly, exceptions };
}
