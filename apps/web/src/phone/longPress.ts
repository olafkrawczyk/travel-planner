type Point = { x: number; y: number };

export const LONG_PRESS_MS = 500;
export const LONG_PRESS_SLOP_PX = 10;

/**
 * Touch long-press detector: fires `onFire(payload)` once the finger has
 * stayed down for 500ms and moved less than 10px. `end()` returns whether
 * the press fired, so the caller can swallow the trailing click.
 */
export function createLongPress<T>(onFire: (payload: T) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let origin: Point | null = null;
  let fired = false;

  function cancel(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    origin = null;
  }

  return {
    start(at: Point, payload: T): void {
      cancel();
      fired = false;
      origin = at;
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        onFire(payload);
      }, LONG_PRESS_MS);
    },
    move(at: Point): void {
      if (!origin || timer === null) return;
      if (Math.hypot(at.x - origin.x, at.y - origin.y) >= LONG_PRESS_SLOP_PX) cancel();
    },
    end(): boolean {
      const didFire = fired;
      cancel();
      fired = false;
      return didFire;
    },
    cancel,
  };
}
