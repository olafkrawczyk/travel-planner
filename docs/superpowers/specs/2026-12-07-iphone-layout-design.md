# iPhone layout — design

Date: 2026-12-07
Status: draft, awaiting approval

## Intent

The trip screen is unusable on an iPhone. It is the desktop UI squeezed into
390px: ~200px of header + stats + day strip before any content, a ~200px map
strip covered by the search box and attribution, a bottom sheet that opens on
the Stays editor (the itinerary starts ~1000px down a 4200px scroll), stop
cards whose names truncate to "Arak…" because of inline pin + "Move to…"
controls, and form inputs at 12–13px that make iOS Safari zoom on every focus.

**Priority on the phone: checking the plan while out on the trip** — what's
next, when, how to get there. **Creating and editing trips on the phone must
also be fully usable** — not a read-only view.

## Goals

- A phone-specific trip screen: full-screen map, one slim top bar, a bottom
  sheet with three snap heights (peek / half / full) showing the selected
  day's itinerary.
- Peek height = "Next up" card: next not-done stop, its time, the leg to it,
  and a **Navigate** button (existing Google Maps deep link).
- **Mark places visited** (new feature, all layouts): tap a circle to toggle;
  done stops render greyed; "next" = first not-done stop of the day. Synced
  via live share; covered by undo/redo.
- Every editing capability the desktop has stays reachable on the phone:
  create trip, add place (search or map), edit place, move to day, pin, lock
  day, day settings, stays/rentals, regenerate (incl. clusterFirst option),
  undo/redo, walk/car, share, import/export.
- iOS basics: inputs ≥16px (no focus zoom), safe-area insets respected
  (home indicator, notch), `dvh`-based heights.
- **Bug fix:** the sheet can be dragged up under the day picker, hiding the
  map and the handle. On the phone the full snap stops below the top bar; the
  existing iPad-portrait sheet gets its max height clamped the same way.

## Non-goals

- Re-planning when stops are checked off (re-time the rest of the day from
  "now"). Explicitly deferred; the visited data model should not preclude it.
- Changing the desktop layout or the iPad-portrait sheet beyond the bug fix
  and the visited checkbox.
- Drag-and-drop reordering on the phone — replaced by tap actions.
- Native app / offline map tiles.

## Anti-goals

- The map can never become unreachable (no state where the sheet covers it
  with no grabbable handle).
- No editing feature silently missing on the phone.
- Desktop/iPad behaviour must not regress.

## Approaches considered

1. **Separate phone trip screen (chosen).** New `MobileTripScreen` rendered
   instead of `TripScreen` below 600px width; reuses the store, `MapView`,
   solver and existing store actions. Desktop/iPad untouched. Cost: two
   trip-screen layouts to keep in step.
2. One `TripScreen` adapted with CSS + conditionals. Less duplication, but it
   is the current approach and the reason the phone is broken — desktop
   structure keeps leaking through.
3. Option 1 + a bottom-sheet library (e.g. `vaul`). Free iOS-like physics,
   but a dependency and fiddly coexistence with MapLibre's touch handling.
   Three fixed snap points don't need it; revisit if the hand-rolled drag
   feels wrong on a real device.

Chosen: **1**, sheet snapping built on the existing pointer-drag code in
`TripScreen.tsx`.

## Design

### Breakpoint

- **Phone** → `MobileTripScreen` (new). Phone =
  `(max-width: 600px), (pointer: coarse) and (max-height: 500px)` — the
  second clause catches iPhones in landscape (844–932 × ~390), which would
  otherwise fall through to the desktop layout. iPads (height ≥744 in any
  orientation) never match.
- Everything else → current `TripScreen` (incl. its existing sheet layout for
  600–820px and iPad portrait, `SHEET_LAYOUT_QUERY` in `MapView.tsx`).
- Chosen in `App.tsx` via a `matchMedia` hook that re-renders on change
  (rotation). Store state is shared, so switching layouts loses nothing.
- **Landscape phone** (user decision): same `MobileTripScreen`, but the sheet
  becomes a left side panel (~45% width, full height below the top bar,
  scrollable, no snap points); map fills the rest. Everything else
  identical. Safe-area left/right insets apply (notch side).

### Trip screen (phone)

```
┌───────────────────────────┐
│ ←  Tokyo & Kawaguchi   ⋯  │  top bar: back, name (ellipsis), sync/save dot, ⋯
├───────────────────────────┤
│        [ map, full ]  [+] │  + = add place
├────────── ═══ ────────────┤  sheet (peek)
│ Today · Day 2 ‹1 2 3 4 5› │  day chips, coloured like the map
│ NEXT  ③ Churei Pagoda     │
│ 12:09 · 26 min transit    │
│              [ Navigate ] │
└───────────────────────────┘
```

- **Top bar** (one row): back, trip name, compact save/sync indicator
  (existing `SyncBadge` + save state), `⋯` menu.
- **`⋯` menu** (action sheet): Walk/Car toggle, Undo, Redo, Regenerate,
  Generate using clusterFirst, Stays & rentals, Share, Export JSON, Import.
  Travel/wait totals shown at the top of the menu.
- **Regenerate banner**: when `dirty`, a banner at the top of the sheet:
  "N changes not planned yet · Regenerate". Otherwise Regenerate lives in `⋯`.
  Solver-running state shown as a small spinner in the top bar.
- **Map**: full screen behind the sheet; attribution collapsed to the
  MapLibre compact (ⓘ) control; zoom buttons hidden on touch (pinch).
  Map padding follows the sheet height so fitted markers aren't hidden.
- **Sheet snap points**: peek (day chips + Next up card, ~200px + safe-area),
  half (~50dvh), full (top edge just below the top bar). Drag with flick
  velocity snaps to nearest; tapping the handle cycles peek → half → full →
  peek. Keyboard: existing separator semantics, arrow keys step snap points.
- **Day chips**: horizontal, scrollable inside the sheet. Default day on
  open: the trip day whose date is today (local date), else day 1. "Today"
  label shown when applicable. Selecting a day focuses the map on it
  (existing `focusDayId`).
- **Navigate** (Next up card, stop details): Google Maps directions to the
  stop with **no origin**, so it routes from the user's current location
  (decided call). The ↗ on leg rows keeps the existing previous-stop origin
  (`gmapsLink`, `Timeline.tsx`). For the first stop of a day the Next up leg
  is the one from the wake-up base, as the timeline already shows.
- **Peek fallback states** (decided call). "Next" is computed for the
  selected day:
  - selected day is today, has a not-done stop → Next up card;
  - selected day is not today (or trip not started / over) → "Day 3 ·
    starts 09:00 at <first stop>";
  - every stop of the day done → "All done for today" (+ tomorrow's first
    stop if there is a next day);
  - no itinerary yet, or `dirty` → "Regenerate to plan" with the button.
- **Day header** (in the sheet, half/full): date, start–end times, and a
  `⋯` day menu: Lock/unlock day, Show/hide on map, Day settings ›.

### Stop rows

```
│ ✓ ① Arakurayama      09:30 │  done → greyed
│ ○ ③ Mt. Fuji Ropeway 13:20 │  next → highlighted
│     14 min walk         ↗  │  leg row; ↗ = Google Maps
```

- Full-width name (wraps to two lines before truncating), time, marker
  number/colour. Leg row between stops: minutes, mode, map link.
- Circle on the left toggles visited (44px hit target).
- Tap row → **Stop details** sheet: name, time, category, opening hours,
  notes, `[Navigate]` `[✓ Done]`, Move to day ›, Pin/unpin position,
  Edit place ›, Remove from trip. All call the same store actions the
  desktop timeline uses.
- Unscheduled places: a collapsible "Not scheduled (N)" section at the end of
  the day list, with the reason, tapping opens the same details sheet.

### Editing pages (full-screen)

Full-screen pages pushed over the trip screen, each with a sticky top bar
(`Cancel · Title · Save` or `‹ Back · Title`):

- **Add place**: `+` → full-screen search (existing `SearchBox` logic,
  Photon). Long-press on the map also adds at that point (existing
  `pendingCoords` flow) and opens Edit place.
- **Edit place**: existing `PlaceEditor` fields, reordered for the phone:
  Name, Category + Dwell, Priority, Appointment + At, Opening hours ›,
  Notes; **Advanced** (collapsed): Lat/Lng, Region. Save/Cancel pinned top.
- **Day settings**: start/end times, wake-up/sleep bases.
- **Stays & rentals**: the `StaysPanel` content (suggested bases, stays,
  car rentals) as its own page, single-column.
- **Trip list / New trip**: already mostly fine; gets the global input fixes
  and a full-width form.

### Visited (all layouts)

- Data: `Trip.visitedPlaceIds: string[]` in `TripSchema`
  (`packages/domain/src/schema.ts`), `.default([])`; schema version 4 → 5 with
  a migration seeding `[]`, following the v4 `carRentals` pattern.
- Toggling goes through `mutateTrip` → persisted, undoable, live-shared.
  It must **not** mark the itinerary dirty or trigger a re-solve (it is not a
  solver input).
- Rendering: done stops greyed (text + marker) in the phone sheet, the
  desktop/iPad timeline (checkbox added to stop cards) and the map.
- Deleting a place removes its id from `visitedPlaceIds`.
- **Live share** (decided call): since ae38d3b every remote update triggers
  a full regenerate and a "Trip updated by a collaborator" toast. A remote
  update whose only difference from the local trip is `visitedPlaceIds`
  (and `updatedAt`) must apply silently — no regenerate, no toast. Concurrent
  ticks on two devices stay last-write-wins (a tick can be lost); accepted
  because travellers are usually together and one person ticks.

### Global iOS fixes

- `input, select, textarea { font-size: max(16px, …) }` on touch/narrow
  viewports.
- `viewport-fit=cover` + `env(safe-area-inset-*)` padding on the top bar,
  sheet bottom and full-screen pages.
- Touch targets ≥44px in phone UI.

## Constraints

- Live share: an older client parsing a v5 trip would strip
  `visitedPlaceIds` and push it back without it. Acceptable (same exposure as
  the v4 bump); the newer-version guard in `parseTrip` already rejects
  higher schema versions on load.
- Map is MapLibre GL; sheet gestures must not fight map pan (handle area
  has `touch-action: none`; sheet content scrolls only at full height).

## Left to the builder

- Exact snap heights and flick-velocity threshold (tune on a real iPhone).
- Component split for `MobileTripScreen` and how much of `Timeline.tsx` /
  `PlaceEditor.tsx` is shared vs. wrapped.
- Page transition style for full-screen editing pages.
- Whether the action sheets are one generic component.
