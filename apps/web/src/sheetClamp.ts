export const SHEET_MIN_VH = 20;
export const SHEET_MAX_VH = 85;

/** Largest sheet height (vh, within [SHEET_MIN_VH, SHEET_MAX_VH]) whose top
 *  edge stays at or below `sheetTopLimitPx` (the bottom of the day strip). */
export function maxSheetVh(viewportHeightPx: number, sheetTopLimitPx: number): number {
  const vh = Math.floor(((viewportHeightPx - sheetTopLimitPx) / viewportHeightPx) * 100);
  return Math.min(SHEET_MAX_VH, Math.max(SHEET_MIN_VH, vh));
}
