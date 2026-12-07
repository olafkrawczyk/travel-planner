# iPhone Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A phone-specific trip screen (full map, snapping itinerary sheet, "Next up" card, full-screen editing pages) plus a synced "visited" check-off available on every layout.

**Architecture:** New `MobileTripScreen` rendered from `App.tsx` when `PHONE_QUERY` matches; it reuses the zustand store, `MapView`, `SearchBox`, `StaysPanel`, `PlaceEditor` internals and existing store actions. All non-visual logic (peek state, snap maths, visited diffing, place removal) lives in small pure modules with Vitest tests (the test env is `node`; there are no React render tests in this repo — UI is verified with Playwright at the end of each UI task).

**Tech Stack:** React 18, zustand + immer, MapLibre GL 4, zod (`@app/domain`), Vitest, plain CSS in `apps/web/src/styles/`.

**Spec:** `docs/superpowers/specs/2026-12-07-iphone-layout-design.md`

## Global Constraints

- Phone = `(max-width: 600px), (pointer: coarse) and (max-height: 500px)`. Everything else keeps the current `TripScreen`.
- Desktop and iPad layouts must not regress (only additions there: visited checkbox/greying, sheet max-height clamp).
- Inputs/selects/textareas ≥16px on phone and coarse-pointer viewports (no iOS focus zoom).
- Touch targets ≥44px in phone UI.
- Safe areas: `viewport-fit=cover`; use `env(safe-area-inset-*)` on the phone top bar, sheet bottom, side panel and full-screen pages.
- Visited is stored as `Trip.visitedPlaceIds: string[]`, schema v5. Toggling it is undoable, persisted, live-shared, and never marks the trip dirty or triggers a solve.
- Navigate (Next up card + stop details) = Google Maps directions with **no `origin`** param. Leg-row ↗ keeps the existing previous-stop origin.
- The phone sheet's full snap stops below the top bar; the map can never be fully covered with no grabbable handle.
- No new runtime dependencies.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Visited id of a deleted place** — deleting a place (editor Delete or stop-details Remove) must drop it from `visitedPlaceIds`; a stale id must never break "next" computation. Test in Task 2.
2. **Undo of a visited toggle** — undo/redo of a visited-only change must not mark the trip dirty or show the Regenerate banner. Test in Task 2.
3. **Collaborator tick vs. real edit** — a remote update that changes visited *and* something else must still regenerate + toast; only visited-only diffs are silent. Test in Task 3.
4. **Trip spanning midnight / no day matching today** — `defaultDayIndex` falls back to 0; peek shows the not-today state, never crashes on empty days or a missing itinerary day plan. Test in Task 5.
5. **Rotation mid-drag / viewport resize** — snap heights are recomputed from the current viewport; a stored snap name (not a pixel height) is what persists, so rotating never leaves the sheet above the top bar. Test in Task 6 (`snapHeightPx` with landscape-sized inputs).

---

### Task 1: Schema v5 — `visitedPlaceIds`

**Files:**
- Modify: `packages/domain/src/schema.ts` (`schemaVersion`, `TripSchema`, `migrations`)
- Test: `packages/domain/src/schema.test.ts`

**Interfaces:**
- Produces: `Trip.visitedPlaceIds: string[]` (zod `z.array(IdSchema).max(MAX_TRIP_PLACES).default([])`), `schemaVersion === 5`, `migrations[5]`.

- [ ] **Step 1: Write failing tests** in `schema.test.ts`:

```ts
describe("visitedPlaceIds (v5)", () => {
  it("migrates a v4 trip to v5 with an empty visited list", () => {
    const t = parseTrip({ ...baseTrip(), schemaVersion: 4 });
    expect(t.schemaVersion).toBe(5);
    expect(t.visitedPlaceIds).toEqual([]);
  });
  it("round-trips visited ids", () => {
    const base = baseTrip();
    const id = base.places[0]!.id;
    expect(parseTrip({ ...base, visitedPlaceIds: [id] }).visitedPlaceIds).toEqual([id]);
  });
});
```
(If `baseTrip()` has no places, push one built the way other tests in the file do.)

- [ ] **Step 2:** `pnpm vitest run packages/domain/src/schema.test.ts` → FAIL (`schemaVersion` 4 / field missing).
- [ ] **Step 3:** Bump `schemaVersion` to 5; add the field to `TripSchema` after `carRentals` with a doc comment ("place ids the travellers have checked off; display-only, not a solver input"); add `5: (t) => ({ ...t, visitedPlaceIds: Array.isArray(t.visitedPlaceIds) ? t.visitedPlaceIds : [] })` with a comment in the style of v4. Add `visitedPlaceIds: []` wherever trips are constructed (`apps/web/src/tripFactory.ts`, samples loader if it builds `Trip` literals — let `pnpm typecheck` find them).
- [ ] **Step 4:** `pnpm vitest run packages/domain` and `pnpm typecheck` → PASS.
- [ ] **Step 5:** Commit `feat(domain): visitedPlaceIds (schema v5)`.

---

### Task 2: Store — toggle visited, shared place removal, undo without dirty

**Files:**
- Create: `apps/web/src/visited.ts`, `apps/web/src/visited.test.ts`
- Modify: `apps/web/src/places.ts` (add `removePlaceFromTrip`), `apps/web/src/components/PlaceEditor.tsx` (use it), `apps/web/src/store.ts` (`toggleVisited`, undo/redo)
- Test: `apps/web/src/places.test.ts`, `apps/web/src/store.test.ts`

**Interfaces:**
- Produces (visited.ts):
  - `isVisited(trip: Trip, placeId: string): boolean`
  - `onlyVisitedChanged(a: Trip, b: Trip): boolean` — true iff the trips differ and are equal after ignoring `visitedPlaceIds` and `updatedAt` (compare with a stable `JSON.stringify` of both with those two keys removed).
- Produces (places.ts): `removePlaceFromTrip(draft: Trip, placeId: string): void` — the body of PlaceEditor's current delete recipe (places, every day's `pinnedOrder`, `clearDanglingDayLocations`, `travelOverrides`) **plus** removing the id from `visitedPlaceIds`. Move `clearDanglingDayLocations` into places.ts (re-export from PlaceEditor to keep its existing test import working).
- Produces (store): `toggleVisited(placeId: string): void` on the store interface.

- [ ] **Step 1: Failing tests.**
  - `visited.test.ts`: `onlyVisitedChanged` true when only `visitedPlaceIds`/`updatedAt` differ; false when identical; false when a place name also changed.
  - `places.test.ts`: `removePlaceFromTrip` removes the id from `visitedPlaceIds` and from a day's `pinnedOrder`.
  - `store.test.ts` (follow the file's existing store setup):
    - `toggleVisited(id)` adds then removes the id; `past.length` grows by 1 each time; `dirty` stays `false`; the solver mock is not called.
    - after `toggleVisited(id)` then `undo()`, `visitedPlaceIds` is `[]` and `dirty` is still `false`; `redo()` restores it, still not dirty.
- [ ] **Step 2:** `pnpm vitest run apps/web/src/visited.test.ts apps/web/src/places.test.ts apps/web/src/store.test.ts` → FAIL.
- [ ] **Step 3:** Implement. `toggleVisited` does its own `produce` (toggle id, stamp `updatedAt`), pushes `past` (cap 49 like `mutateTrip`), clears `future`, updates `trips`, calls `persist(next)` — and does **not** touch `dirty`/`pendingChanges` or call `requestSolve`. In `undo`/`redo`, skip `dirty: true` / `pendingChanges + 1` / `invalidateSolves()` when `onlyVisitedChanged(currentTrip, target)`. PlaceEditor's `onDelete` calls `mutateTrip((d) => removePlaceFromTrip(d, id))`.
- [ ] **Step 4:** Same command → PASS; `pnpm test` → all PASS.
- [ ] **Step 5:** Commit `feat(web): toggleVisited store action`.

---

### Task 3: Live share — silent visited-only remote updates

**Files:**
- Modify: `apps/web/src/store.ts` (`applyRemoteTrip`)
- Test: `apps/web/src/store.share.test.ts`

**Interfaces:**
- Consumes: `onlyVisitedChanged` (Task 2).

- [ ] **Step 1: Failing tests** in `store.share.test.ts` using its existing remote-apply harness:
  - remote trip equal to local except `visitedPlaceIds` → applied (`currentTrip.visitedPlaceIds` updated), `toasts`/`toast` unchanged, solver `h.solve` not called, `dirty` unchanged.
  - remote trip with a visited change **and** a renamed place → toast `"Trip updated by a collaborator"` and a full solve requested (existing behaviour).
- [ ] **Step 2:** `pnpm vitest run apps/web/src/store.share.test.ts` → FAIL on the first test.
- [ ] **Step 3:** In `applyRemoteTrip`, compute `const silent = prev !== null && onlyVisitedChanged(prev, trip)` where `prev` is `get().currentTrip` just before the final `set`. When `silent`: set `currentTrip`, `currentTripRev`, `trips`, `past: []`, `future: []` only — no `dirty`, `pendingChanges`, `solving`, `suggestedBases`, `toast`, no `invalidateSolves()`, no `requestSolve`.
- [ ] **Step 4:** Same command → PASS; `pnpm test` → PASS.
- [ ] **Step 5:** Commit `feat(web): apply collaborators' visited ticks silently`.

---

### Task 4: Visited on desktop/iPad + sheet clamp bug fix

**Files:**
- Modify: `apps/web/src/components/Timeline.tsx` (stop row), `apps/web/src/components/MapView.tsx` (marker class), `apps/web/src/components/TripScreen.tsx` (sheet clamp), `apps/web/src/styles/timeline.css`, `apps/web/src/styles/map.css`
- Create: `apps/web/src/sheetClamp.ts`, `apps/web/src/sheetClamp.test.ts`

**Interfaces:**
- Consumes: `toggleVisited`, `isVisited` (Task 2).
- Produces: `maxSheetVh(viewportHeightPx: number, sheetTopLimitPx: number): number` — the largest sheet height (in vh, ≤85) whose top edge stays at or below `sheetTopLimitPx`.

- [ ] **Step 1: Failing test** `sheetClamp.test.ts`: `maxSheetVh(844, 200)` → `(844-200)/844*100` rounded down to an integer (76); `maxSheetVh(1194, 120)` → `85` (cap); `maxSheetVh(400, 380)` → `20` (floor = `SHEET_MIN_VH`).
- [ ] **Step 2:** `pnpm vitest run apps/web/src/sheetClamp.test.ts` → FAIL.
- [ ] **Step 3:** Implement `maxSheetVh`. In `TripScreen`, measure the bottom of `.day-strip` (ref + `ResizeObserver`/`resize` listener) and clamp `sheetVh` and the separator's `aria-valuemax` to `maxSheetVh(innerHeight, dayStripBottom)`.
  Timeline stop row: add a visited checkbox button (`role="checkbox"`, `aria-checked`, `aria-label="Mark <name> visited"`) before `.stop-name`, calling `toggleVisited`; add class `visited` to `.track-stop` when `isVisited`. CSS: `.track-stop.visited .stop-name { color: var(--text-muted); text-decoration: line-through; }`, marker at 45% opacity. MapView: add class `marker-visited` to visited stop markers (include `trip.visitedPlaceIds` in the markers effect deps); CSS `opacity: .45; filter: grayscale(1)`.
- [ ] **Step 4:** `pnpm vitest run apps/web/src/sheetClamp.test.ts` → PASS. Playwright at 1440×900 (desktop) and 834×1194 (iPad portrait): tick a stop → greyed in timeline and on map, Regenerate not marked dirty; on iPad drag the sheet handle to the top → it stops below the day strip.
- [ ] **Step 5:** Commit `feat(web): visited check-off in timeline/map; clamp sheet below day strip`.

---

### Task 5: Peek state and Navigate link (pure logic)

**Files:**
- Create: `apps/web/src/phone/peek.ts`, `apps/web/src/phone/peek.test.ts`

**Interfaces:**
- Produces:
  - `defaultDayIndex(trip: Trip, todayIso: string): number` — index of the day whose `date === todayIso`, else 0.
  - `localTodayIso(now?: Date): string` — `YYYY-MM-DD` in local time.
  - `navigateUrl(to: { lat: number; lng: number }, mode: Mode): string` — `https://www.google.com/maps/dir/?api=1&destination=<lat>,<lng>&travelmode=<walking|driving|transit>`; no `origin`.
  - `type PeekState =
      | { kind: "needsPlan" }
      | { kind: "next"; stopIndex: number; stop: Stop; legIn: Leg | undefined }
      | { kind: "notToday"; dayIndex: number; start: string; firstPlaceId: string | null }
      | { kind: "allDone"; tomorrow: { dayIndex: number; start: string; firstPlaceId: string | null } | null }`
  - `computePeek(args: { trip: Trip; itinerary: Itinerary | null; dayIndex: number; todayIso: string; dirty: boolean }): PeekState` — order of checks: `needsPlan` if `!itinerary || dirty || no DayPlan for that day`; `notToday` if the day's date ≠ today; first stop not in `visitedPlaceIds` → `next` (`legIn = plan.legs[stopIndex]`); else `allDone` with the next day's first stop (or `null` on the last day).

- [ ] **Step 1: Failing tests** covering: each `PeekState` kind; `next` skips visited stops and returns `legIn` = `plan.legs[i]`; a stale visited id not in the plan is ignored; empty day plan on today → `allDone`; `defaultDayIndex` match and fallback; `navigateUrl` has no `origin` param and maps `walk→walking`, `car→driving`, other→`transit`.
- [ ] **Step 2:** `pnpm vitest run apps/web/src/phone/peek.test.ts` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat(web): phone peek state and navigate link`.

---

### Task 6: Phone detection, iOS globals, sheet snap maths

**Files:**
- Create: `apps/web/src/phone/layout.ts`, `apps/web/src/phone/sheetSnap.ts`, `apps/web/src/phone/sheetSnap.test.ts`, `apps/web/src/styles/phone.css`
- Modify: `apps/web/index.html` (viewport meta), `apps/web/src/index.css` (import phone.css), `apps/web/src/styles/base.css` (16px inputs)

**Interfaces:**
- Produces (layout.ts): `PHONE_QUERY` (exact string from Global Constraints), `useIsPhone(): boolean` (`matchMedia` + change listener), `useIsLandscapePhone(): boolean` (`PHONE_QUERY` and `(orientation: landscape)`).
- Produces (sheetSnap.ts):
  - `type Snap = "peek" | "half" | "full"`
  - `snapHeightPx(snap: Snap, viewportH: number, topBarH: number, peekH: number): number` — peek → `peekH`; half → `round(viewportH * 0.5)`; full → `viewportH - topBarH`; each clamped to `[peekH, viewportH - topBarH]`.
  - `releaseSnap(heightPx: number, velocityPxPerMs: number, heights: Record<Snap, number>): Snap` — `|v| > 0.5` (upward negative clientY delta = positive grow velocity) moves one snap in that direction from the nearest; otherwise nearest.
  - `tapSnap(current: Snap): Snap` — peek→half→full→peek.

- [ ] **Step 1: Failing tests** `sheetSnap.test.ts`: `snapHeightPx` for 390×844 (`topBarH 52`, `peekH 200`) → peek 200 / half 422 / full 792; landscape 844×390 with the same inputs → half clamped to ≥200, full 338 (never above the top bar); `releaseSnap` nearest without velocity, one step up on fast upward flick from peek, one step down on fast downward flick from full; `tapSnap` cycle.
- [ ] **Step 2:** `pnpm vitest run apps/web/src/phone/sheetSnap.test.ts` → FAIL.
- [ ] **Step 3:** Implement. Viewport meta → `width=device-width, initial-scale=1.0, viewport-fit=cover`. base.css: `@media (pointer: coarse), (max-width: 600px) { input, select, textarea { font-size: max(16px, 1em); } }`. phone.css starts with tokens: `--safe-top: env(safe-area-inset-top, 0px)` etc. and `--touch: 44px`.
- [ ] **Step 4:** → PASS; `pnpm typecheck` → PASS.
- [ ] **Step 5:** Commit `feat(web): phone media query, iOS input/safe-area globals, sheet snap maths`.

---

### Task 7: `MobileTripScreen` shell — top bar, ⋯ menu, map, snapping sheet, peek card

**Files:**
- Create: `apps/web/src/components/phone/MobileTripScreen.tsx`, `apps/web/src/components/phone/ActionSheet.tsx`, `apps/web/src/components/phone/PeekCard.tsx`, `apps/web/src/components/phone/DayChips.tsx`
- Modify: `apps/web/src/App.tsx` (switch on `useIsPhone()`), `apps/web/src/components/MapView.tsx`, `apps/web/src/store.ts` (`mapBottomInsetPx`), `apps/web/src/styles/phone.css`

**Interfaces:**
- Consumes: `useIsPhone`, `useIsLandscapePhone`, `snapHeightPx`, `releaseSnap`, `tapSnap` (Task 6); `computePeek`, `defaultDayIndex`, `localTodayIso`, `navigateUrl` (Task 5); store `regenerate`, `undo`, `redo`, `mutateTrip`, `shareTripLive`, `exportTripJson`, `importTripJson`, `focusDay`, `closeTrip`.
- Produces:
  - store field `mapBottomInsetPx: number | null` + `setMapBottomInset(px: number | null): void`. `fitBoundsPadding` uses `{ top: 70, bottom: inset + 16, left: 40, right: 40 }` when non-null (MobileTripScreen sets it on snap change, `null` on unmount; landscape sets `null` and passes `left` = panel width instead — add `mapLeftInsetPx` the same way).
  - `ActionSheet({ open, onClose, title?, children })` — bottom-anchored modal list, backdrop tap closes, safe-area bottom padding. Reused by Tasks 8–9.
  - `MobileTripScreen` holds `selectedDayIndex` (init `defaultDayIndex(trip, localTodayIso())`) and `snap: Snap` (init `"peek"`), and renders `<PhoneDayList dayIndex={…} />` from Task 8 in the sheet body (render a placeholder until Task 8 lands).
  - ⋯ menu contents, in order: travel/wait totals (read-only), Walk/Car toggle, Undo, Redo, Regenerate, Generate using clusterFirst (same recipe as `TripScreen`), Stays & rentals ›, Share, Export JSON, Import… — Stays opens the page from Task 9 (placeholder until then).
- MapView changes (phone only, via `useIsPhone`): a plain tap on empty map does nothing (no editor); a touch long-press (≥500ms, <10px movement) opens `openPlaceEditor(null, coords)`; hide `NavigationControl`; attribution control renders collapsed behind an "ⓘ" toggle button (`aria-expanded`), expanded on tap. Desktop/iPad behaviour is unchanged.

- [ ] **Step 1:** Implement the shell. Layout: top bar (back, name with ellipsis, spinner when `solving`, `SyncBadge`, save-error dot, ⋯ button — all ≥44px), map fills the rest, `+` FAB bottom-right above the sheet (opens Add place, Task 9 — placeholder until then). Sheet = handle (tap → `tapSnap`, pointer drag → `releaseSnap` on release, `touch-action: none`), then Regenerate banner when `dirty` ("N changes not planned yet · Regenerate"), `DayChips` (horizontal scroll, coloured like the day markers, "Today" label on today's chip, selecting calls `focusDay`), `PeekCard` (renders each `PeekState`; `next` shows marker number, name, arrive time, leg minutes + mode, `Navigate` link from `navigateUrl` with `target="_blank" rel="noopener"`), then the day list body (`overflow-y: auto` only when `snap === "full"`). Landscape (`useIsLandscapePhone`): sheet becomes a left panel `width: 45vw`, full height below the top bar, always scrollable, no handle.
- [ ] **Step 2:** `pnpm typecheck && pnpm test` → PASS.
- [ ] **Step 3:** Playwright, Tokyo & Fuji sample with the system clock set into the trip (`page.clock.setFixedTime` to day 2 at 11:00), viewport 390×844: peek shows "Next up" with Navigate; tap handle cycles snaps; drag to top stops below the top bar and handle stays grabbable; ⋯ actions work (Undo after a Walk/Car change, Regenerate); tap on empty map does nothing; long-press opens the new-place editor. Viewport 844×390: left panel + map, nothing under the notch area. Viewport 1440×900 and 834×1194: unchanged from before this task (compare screenshots).
- [ ] **Step 4:** Commit `feat(web): MobileTripScreen shell with snapping sheet and peek card`.

---

### Task 8: Phone day list, stop details, day menu

**Files:**
- Create: `apps/web/src/components/phone/PhoneDayList.tsx`, `apps/web/src/components/phone/StopDetails.tsx`
- Modify: `apps/web/src/components/Timeline.tsx` (export `gmapsLink`, `DaySettings`, `DayLocationFields`, the move-to-day logic as `moveToDay(placeId, dayId)` helper or reuse `mutateTrip(() => {}, { type: "dragToDay", placeId, dayId })`), `apps/web/src/components/phone/MobileTripScreen.tsx`, `apps/web/src/styles/phone.css`

**Interfaces:**
- Consumes: `ActionSheet` (Task 7), `toggleVisited`, `isVisited`, `removePlaceFromTrip` (Task 2), `navigateUrl` (Task 5), `baseUsage` (places.ts, same guard + toast copy as PlaceEditor's delete).
- Produces: `PhoneDayList({ dayIndex: number; onOpenDaySettings(dayIndex: number): void; onEditPlace(placeId: string): void })`.

- [ ] **Step 1:** Implement `PhoneDayList`: day header (date, start–end, ⋯ day menu → `ActionSheet` with Lock/Unlock day, Show/Hide on map (`toggleDayHidden`), Day settings ›). Rows: 44px visited circle (`role="checkbox"`), marker number in day colour, full place name (2-line clamp), arrive time; done rows greyed; the `next` stop (from `computePeek`) highlighted. Leg rows between stops: minutes, mode, ↗ `gmapsLink` (previous-stop origin). Collapsible "Not scheduled (N)" section listing `itinerary.unscheduled` with their explanation. Tapping a row or unscheduled item opens `StopDetails`.
  `StopDetails` (`ActionSheet`): name, arrive–depart, category, opening hours summary, notes; buttons Navigate, ✓ Done/Undo done; Move to day › (sub-list of other days, disabled for locked days, calls the `dragToDay` edit); Pin/Unpin position (same recipe as `PinToggle`); Edit place › (`onEditPlace`); Remove from trip (danger; `baseUsage` guard then `mutateTrip(d => removePlaceFromTrip(d, id))`).
- [ ] **Step 2:** `pnpm typecheck && pnpm test` → PASS.
- [ ] **Step 3:** Playwright 390×844: tick stop 1 → greyed, peek advances to stop 2, no Regenerate banner; Move stop to day 3 → it appears on day 3 after the re-solve; Pin toggles; Remove a non-hotel place → gone and removed from visited; Remove the hotel → blocked with toast; Lock day via day menu.
- [ ] **Step 4:** Commit `feat(web): phone day list, stop details and day menu`.

---

### Task 9: Full-screen phone pages — add place, edit place, day settings, stays; trip list form

**Files:**
- Create: `apps/web/src/components/phone/PhonePage.tsx`
- Modify: `apps/web/src/components/PlaceEditor.tsx`, `apps/web/src/components/phone/MobileTripScreen.tsx`, `apps/web/src/components/TripList.tsx` (only if CSS alone can't make the form full-width), `apps/web/src/styles/phone.css`, `apps/web/src/styles/components.css`

**Interfaces:**
- Consumes: `useIsPhone` (Task 6), `DaySettings`, `DayLocationFields` (Task 8 exports), `SearchBox`, `StaysPanel`.
- Produces: `PhonePage({ title: string; onBack(): void; action?: { label: string; onClick?(): void; form?: string }; children })` — fixed full-screen, sticky top bar (`‹ Back`/`Cancel` · title · action) with `padding-top: var(--safe-top)`, scrolling body with safe-area bottom padding.

- [ ] **Step 1:** Implement:
  - `PlaceEditorInner` gets `variant: "modal" | "page"`; `PlaceEditor` picks `"page"` when `useIsPhone()`. Page variant renders inside `PhonePage` (title "Edit place"/"New place", Cancel = `onClose`, Save submits the form via `form` id), field order Name; Category + Dwell; Priority; Appointment + At; Opening hours; Notes; hotel checkbox; then a `<details>` "Advanced" containing Lat/Lng and Region; Delete as a full-width danger button at the bottom. Modal variant unchanged.
  - Add place page (FAB `+`): `PhonePage` "Add place" containing `SearchBox`, autofocused; selecting a result follows `SearchBox`'s existing flow and closes the page when the place editor opens.
  - Day settings page (from day menu): `PhonePage` "Day N settings" with `DaySettings` + `DayLocationFields`.
  - Stays & rentals page (from ⋯): `PhonePage` "Stays & rentals" with `StaysPanel` expanded, single column.
  - Trip list / New trip modal: full-width on phone, inputs already 16px from Task 6.
- [ ] **Step 2:** `pnpm typecheck && pnpm test` → PASS.
- [ ] **Step 3:** Playwright 390×844 (and spot-check 844×390): create a new trip from the list; add a place by search; edit a place's dwell and Save (Save reachable without scrolling); Advanced collapsed by default; change a day's start time; open Stays and change nights. Check every input's computed font-size ≥16px (`browser_evaluate`). Desktop 1440×900: place editor still the modal.
- [ ] **Step 4:** Commit `feat(web): full-screen phone pages for adding/editing places, day settings and stays`.

---

### Task 10: End-to-end verification

- [ ] **Step 1:** `pnpm typecheck && pnpm test && pnpm build` → all PASS.
- [ ] **Step 2:** Playwright pass over the spec's goals at 390×844, 844×390, 834×1194, 1440×900: map never unreachable; peek fallback states (set clock before trip → not-today; tick every stop of today → all done with tomorrow; make an edit → Regenerate to plan); visited sync between two tabs on a `#share=` link with `pnpm dev:server` running (tick in tab A → tab B greys silently, no toast); real-edit in tab A still toasts in tab B.
- [ ] **Step 3:** Fix anything found (each fix its own commit), then report.
