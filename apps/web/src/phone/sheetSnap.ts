export type Snap = "peek" | "half" | "full";

const ORDER = ["peek", "half", "full"] as const satisfies readonly Snap[];
const LAST = ORDER.length - 1;
const FLICK_PX_PER_MS = 0.5;

/** Sheet height in px for a snap point, clamped to [peekH, viewportH - topBarH]. */
export function snapHeightPx(snap: Snap, viewportH: number, topBarH: number, peekH: number): number {
  const max = viewportH - topBarH;
  const raw = snap === "peek" ? peekH : snap === "half" ? Math.round(viewportH * 0.5) : max;
  return Math.min(max, Math.max(peekH, raw));
}

/**
 * Snap to settle on at drag release. Velocity sign: positive = sheet growing
 * (finger moving up, i.e. negative clientY delta); negative = shrinking.
 * |v| > 0.5 px/ms moves one snap in that direction from the nearest snap;
 * otherwise the nearest snap wins.
 */
export function releaseSnap(heightPx: number, velocityPxPerMs: number, heights: Record<Snap, number>): Snap {
  let nearest = 0;
  ORDER.forEach((snap, i) => {
    if (Math.abs(heights[snap] - heightPx) < Math.abs(heights[ORDER[nearest] ?? "peek"] - heightPx)) nearest = i;
  });
  if (Math.abs(velocityPxPerMs) > FLICK_PX_PER_MS) {
    nearest = Math.min(LAST, Math.max(0, nearest + (velocityPxPerMs > 0 ? 1 : -1)));
  }
  return ORDER[nearest] ?? "peek";
}

export function tapSnap(current: Snap): Snap {
  return ORDER[(ORDER.indexOf(current) + 1) % ORDER.length] ?? "peek";
}
