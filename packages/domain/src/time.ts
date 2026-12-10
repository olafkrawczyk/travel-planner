/**
 * Time representation: the solver works in integer minutes-since-midnight.
 * "HH:mm" strings exist only at the UI/persistence boundary. No `Date`
 * anywhere in solver-facing types.
 */

export type Minutes = number; // minutes since midnight, 0..1439 (may exceed for dwell math)

const TWO_DIGIT: readonly string[] = Array.from({ length: 60 }, (_, i) =>
  i < 10 ? `0${i}` : `${i}`,
);

/** Allocation-free ASCII parser matching `/^(\d{1,2}):(\d{2})$/` (00:00–23:59),
 *  returning `NaN` on any invalid input. */
function parseHHMMOrNaN(s: string): number {
  if (typeof s !== "string") return Number.NaN;
  const len = s.length;
  let h: number;
  let mIdx: number;
  if (len === 5) {
    if (s.charCodeAt(2) !== 58) return Number.NaN;
    const h0 = s.charCodeAt(0) - 48;
    const h1 = s.charCodeAt(1) - 48;
    if (h0 < 0 || h0 > 9 || h1 < 0 || h1 > 9) return Number.NaN;
    h = h0 * 10 + h1;
    mIdx = 3;
  } else if (len === 4) {
    if (s.charCodeAt(1) !== 58) return Number.NaN;
    const h0 = s.charCodeAt(0) - 48;
    if (h0 < 0 || h0 > 9) return Number.NaN;
    h = h0;
    mIdx = 2;
  } else {
    return Number.NaN;
  }
  const m0 = s.charCodeAt(mIdx) - 48;
  const m1 = s.charCodeAt(mIdx + 1) - 48;
  if (m0 < 0 || m0 > 9 || m1 < 0 || m1 > 9) return Number.NaN;
  const min = m0 * 10 + m1;
  if (h > 23 || min > 59) return Number.NaN;
  return h * 60 + min;
}

/** "09:30" -> 570. Throws on malformed input. */
export function parseHHMM(s: string): Minutes {
  const mins = parseHHMMOrNaN(s);
  if (Number.isNaN(mins)) throw new Error(`Invalid time string: ${JSON.stringify(s)}`);
  return mins;
}

/** 570 -> "09:30". Float input is rounded to the nearest whole minute first
 *  (14:10.999… -> "14:11"), so fractional travel arithmetic can never leak
 *  into displayed times. Values >= 24h wrap via modulo of the hour part. */
export function formatHHMM(mins: Minutes): string {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${TWO_DIGIT[h]!}:${TWO_DIGIT[mm]!}`;
}

/** Parse with fallback instead of throwing (UI convenience). */
export function tryParseHHMM(s: string, fallback: Minutes = 0): Minutes {
  const mins = parseHHMMOrNaN(s);
  return Number.isNaN(mins) ? fallback : mins;
}
