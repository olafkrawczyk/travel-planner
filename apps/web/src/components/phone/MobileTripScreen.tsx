import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useStore } from "../../store";
import { MapView } from "../MapView";
import { PlaceEditor } from "../PlaceEditor";
import { SearchBox } from "../SearchBox";
import { StaysPanel } from "../StaysPanel";
import { DaySettings } from "../DaySettings";
import { SyncBadge } from "../SyncBadge";
import { formatDuration } from "../../format";
import { downloadJson } from "../../share";
import { generateUsingClusterFirst } from "../../generateClusterFirst";
import { useIsLandscapePhone } from "../../phone/layout";
import { releaseSnap, snapHeightPx, tapSnap, type Snap } from "../../phone/sheetSnap";
import { computePeek, defaultDayIndex, localTodayIso } from "../../phone/peek";
import { ActionSheet, ActionSheetRoot } from "./ActionSheet";
import { DayChips } from "./DayChips";
import { PeekCard } from "./PeekCard";
import { PhoneDayList } from "./PhoneDayList";
import { PhonePage } from "./PhonePage";

/** Full-screen editing page opened from the FAB, the trip menu or a day menu. */
type OpenPage = null | "addPlace" | "stays" | { daySettings: number };

const SNAP_ORDER: Snap[] = ["peek", "half", "full"];
/** Movement below this is a tap on the handle (cycles snaps), not a drag. */
const TAP_SLOP_PX = 6;
/** Peek height before the peek block has been measured. */
const FALLBACK_PEEK_PX = 200;

function BackIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 18 9 12 15 6" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden="true">
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

/** Phone trip screen: top bar, full-bleed map, and a snapping bottom sheet
 *  (portrait) or left side panel (landscape) with day chips, the "Next up"
 *  peek card and the selected day's stops. */
export function MobileTripScreen() {
  const trip = useStore((s) => s.currentTrip);
  const itinerary = useStore((s) => s.itinerary);
  const solving = useStore((s) => s.solving);
  const dirty = useStore((s) => s.dirty);
  const pendingChanges = useStore((s) => s.pendingChanges);
  const saveError = useStore((s) => (s.saveState === "error" ? (s.saveError ?? "unknown") : null));
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const mutateTrip = useStore((s) => s.mutateTrip);
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const regenerate = useStore((s) => s.regenerate);
  const closeTrip = useStore((s) => s.closeTrip);
  const focusDay = useStore((s) => s.focusDay);
  const shareTripLive = useStore((s) => s.shareTripLive);
  const exportTripJson = useStore((s) => s.exportTripJson);
  const importTripJson = useStore((s) => s.importTripJson);
  const setToast = useStore((s) => s.setToast);
  const openPlaceEditor = useStore((s) => s.openPlaceEditor);
  const setMapBottomInset = useStore((s) => s.setMapBottomInset);
  const setMapLeftInset = useStore((s) => s.setMapLeftInset);

  const isLandscape = useIsLandscapePhone();
  const todayIso = localTodayIso();

  const [selectedDayIndex, setSelectedDayIndex] = useState(() =>
    trip ? defaultDayIndex(trip, localTodayIso()) : 0,
  );
  const [snap, setSnap] = useState<Snap>("peek");
  const [menuOpen, setMenuOpen] = useState(false);
  const [page, setPage] = useState<OpenPage>(null);

  // Layout measurements driving the snap heights.
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Where action sheets portal to: above the top bar, sheet and FAB, but
  // still inside this screen's stacking context (under toasts and pages).
  const [sheetRoot, setSheetRoot] = useState<HTMLDivElement | null>(null);
  const setRoot = useCallback((el: HTMLDivElement | null) => {
    rootRef.current = el;
    setSheetRoot(el);
  }, []);
  const topBarRef = useRef<HTMLElement>(null);
  const sheetRef = useRef<HTMLElement>(null);
  const fabRef = useRef<HTMLButtonElement>(null);
  const peekRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [layout, setLayout] = useState({ viewportH: 0, topBarH: 0, peekH: FALLBACK_PEEK_PX, sheetW: 0 });

  useLayoutEffect(() => {
    const measure = () => {
      const root = rootRef.current;
      const sheet = sheetRef.current;
      if (!root || !sheet) return;
      const padBottom = parseFloat(getComputedStyle(sheet).paddingBottom) || 0;
      const next = {
        viewportH: root.clientHeight,
        topBarH: topBarRef.current?.offsetHeight ?? 0,
        peekH: (peekRef.current?.offsetHeight ?? FALLBACK_PEEK_PX) + padBottom,
        sheetW: sheet.offsetWidth,
      };
      setLayout((prev) =>
        prev.viewportH === next.viewportH &&
        prev.topBarH === next.topBarH &&
        prev.peekH === next.peekH &&
        prev.sheetW === next.sheetW
          ? prev
          : next,
      );
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    for (const el of [rootRef.current, topBarRef.current, peekRef.current]) if (el) ro?.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [isLandscape]);

  const heights: Record<Snap, number> = {
    peek: snapHeightPx("peek", layout.viewportH, layout.topBarH, layout.peekH),
    half: snapHeightPx("half", layout.viewportH, layout.topBarH, layout.peekH),
    full: snapHeightPx("full", layout.viewportH, layout.topBarH, layout.peekH),
  };

  // Live drag height lives in a ref and updates GPU-composited transforms via
  // rAF so dragging produces zero React re-renders; React commits on pointerup.
  const dragHeightRef = useRef<number | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const dragRef = useRef<{ startY: number; startH: number; lastY: number; lastT: number; v: number; moved: boolean } | null>(null);
  const sheetHeight = heights[snap];

  useEffect(
    () => () => {
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
    },
    [],
  );

  // Tell the map how much of it the sheet/panel covers, so fitted days stay
  // visible. At "full" the map is hidden anyway — keep the half inset (a full
  // inset would leave fitBounds no room at all).
  const insetPx = snap === "full" ? heights.half : heights[snap];
  useEffect(() => {
    if (isLandscape) {
      setMapBottomInset(null);
      setMapLeftInset(layout.sheetW);
    } else {
      setMapLeftInset(null);
      setMapBottomInset(insetPx);
    }
  }, [isLandscape, insetPx, layout.sheetW, setMapBottomInset, setMapLeftInset]);
  useEffect(
    () => () => {
      setMapBottomInset(null);
      setMapLeftInset(null);
    },
    [setMapBottomInset, setMapLeftInset],
  );

  // Default day (today, else day 1) on open; frame it on the map.
  const tripId = trip?.id;
  useEffect(() => {
    const t = useStore.getState().currentTrip;
    if (!t) return;
    const i = defaultDayIndex(t, localTodayIso());
    setSelectedDayIndex(i);
    const day = t.days[i];
    if (day) focusDay(day.id);
  }, [tripId, focusDay]);

  // Rotation moves the covered area (bottom sheet ↔ left panel): re-frame the day.
  const selectedDayId = trip?.days[selectedDayIndex]?.id;
  const prevLandscapeRef = useRef(isLandscape);
  useEffect(() => {
    if (prevLandscapeRef.current === isLandscape) return;
    prevLandscapeRef.current = isLandscape;
    if (!selectedDayId) return;
    // Wait a frame: the new orientation's sheet width/height is measured and
    // published as the map inset in the commits that follow this one.
    const raf = requestAnimationFrame(() => focusDay(selectedDayId));
    return () => cancelAnimationFrame(raf);
  }, [isLandscape, selectedDayId, focusDay]);

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closePage = useCallback(() => setPage(null), []);
  const openDaySettings = useCallback((i: number) => setPage({ daySettings: i }), []);
  const selectDay = useCallback(
    (i: number) => {
      setSelectedDayIndex(i);
      const day = useStore.getState().currentTrip?.days[i];
      if (day) focusDay(day.id);
    },
    [focusDay],
  );
  const applyDragTransform = useCallback((h: number, fullH: number) => {
    if (sheetRef.current) sheetRef.current.style.transform = `translateY(${fullH - h}px)`;
    if (fabRef.current) fabRef.current.style.transform = `translateY(${-h}px)`;
  }, []);

  const dayIndex = trip ? Math.min(selectedDayIndex, Math.max(0, trip.days.length - 1)) : 0;
  const placeById = useMemo(() => new Map((trip?.places ?? []).map((p) => [p.id, p])), [trip?.places]);
  const visitedSet = useMemo(() => new Set(trip?.visitedPlaceIds ?? []), [trip?.visitedPlaceIds]);
  const peek = useMemo(
    () => (trip ? computePeek({ trip, itinerary, dayIndex, todayIso, dirty }) : null),
    [trip, itinerary, dayIndex, todayIso, dirty],
  );

  if (!trip || !peek) return null;
  const nextStopIndex = peek.kind === "next" ? peek.stopIndex : -1;
  const stats = itinerary?.stats;
  const carOnly = trip.settings.carOnly ?? false;

  function setCarOnly(value: boolean) {
    mutateTrip((draft) => {
      draft.settings.carOnly = value;
    });
  }

  async function handleShare() {
    setToast(await shareTripLive(trip!.id));
  }

  async function handleExport() {
    const json = await exportTripJson(trip!.id);
    if (json) downloadJson(json, `${trip!.name.replace(/[^\w-]+/g, "_")}.json`);
  }

  async function handleImportFile(file: File) {
    await importTripJson(await file.text());
  }

  /** Run a menu action and close the menu. */
  function act(fn: () => void) {
    return () => {
      setMenuOpen(false);
      fn();
    };
  }

  // ---- Sheet handle: tap cycles snaps, drag + release snaps by velocity ----
  function finishDrag(nextSnap: Snap) {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    sheetRef.current?.classList.remove("dragging");
    dragHeightRef.current = null;
    applyDragTransform(heights[nextSnap], heights.full);
  }
  function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    const now = e.timeStamp;
    dragRef.current = { startY: e.clientY, startH: heights[snap], lastY: e.clientY, lastT: now, v: 0, moved: false };
  }
  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d) return;
    if (!d.moved && Math.abs(e.clientY - d.startY) < TAP_SLOP_PX) return;
    if (!d.moved) {
      d.moved = true;
      sheetRef.current?.classList.add("dragging");
    }
    const dt = e.timeStamp - d.lastT;
    // Positive velocity = sheet growing = finger moving up.
    if (dt > 0) d.v = (d.lastY - e.clientY) / dt;
    d.lastY = e.clientY;
    d.lastT = e.timeStamp;
    const h = Math.min(heights.full, Math.max(heights.peek, d.startH + (d.startY - e.clientY)));
    dragHeightRef.current = h;
    if (dragRafRef.current === null) {
      const fullH = heights.full;
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        if (dragHeightRef.current !== null) applyDragTransform(dragHeightRef.current, fullH);
      });
    }
  }
  function handlePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d) return;
    let nextSnap: Snap;
    if (!d.moved) {
      nextSnap = tapSnap(snap);
    } else {
      // A pause before lifting the finger is not a flick.
      const v = e.timeStamp - d.lastT > 100 ? 0 : d.v;
      nextSnap = releaseSnap(dragHeightRef.current ?? d.startH, v, heights);
    }
    finishDrag(nextSnap);
    setSnap(nextSnap);
  }
  function handlePointerCancel() {
    dragRef.current = null;
    finishDrag(snap);
  }
  function handleHandleKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const i = SNAP_ORDER.indexOf(snap);
    let next: Snap | undefined;
    if (e.key === "ArrowUp") next = SNAP_ORDER[Math.min(SNAP_ORDER.length - 1, i + 1)];
    else if (e.key === "ArrowDown") next = SNAP_ORDER[Math.max(0, i - 1)];
    else if (e.key === "Home") next = "peek";
    else if (e.key === "End") next = "full";
    else if (e.key === "Enter" || e.key === " ") next = tapSnap(snap);
    if (!next) return;
    e.preventDefault();
    setSnap(next);
  }

  return (
    <ActionSheetRoot.Provider value={sheetRoot}>
      <div className={"phone-trip" + (isLandscape ? " landscape" : "")} ref={setRoot}>
        <header className="phone-topbar" ref={topBarRef}>
          <button type="button" className="phone-icon-btn" onClick={closeTrip} aria-label="Back to trips">
            <BackIcon />
          </button>
          <h1 className="phone-trip-name" title={trip.name}>{trip.name}</h1>
          {solving && <span className="spinner" role="status" aria-label="Planning…" title="Solver running" />}
          <SyncBadge />
          {saveError !== null && (
            <span className="phone-save-error" role="img" aria-label={`Not saved: ${saveError}`} title={`Not saved: ${saveError}`} />
          )}
          <button
            type="button"
            className="phone-icon-btn"
            onClick={() => setMenuOpen(true)}
            aria-label="Trip menu"
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
          >
            <MoreIcon />
          </button>
        </header>

        <div className="phone-trip-body">
          <div className="phone-map">
            <MapView />
          </div>

          {(isLandscape || snap !== "full") && (
            <button
              ref={fabRef}
              type="button"
              className="phone-fab"
              style={isLandscape ? undefined : { bottom: 12, transform: `translateY(${-sheetHeight}px)` }}
              onClick={() => setPage("addPlace")}
              aria-label="Add place"
            >
              <PlusIcon />
            </button>
          )}

          <section
            ref={sheetRef}
            className={"phone-sheet" + (snap === "full" ? " full" : "")}
            style={
              isLandscape
                ? undefined
                : { height: heights.full, transform: `translateY(${heights.full - sheetHeight}px)` }
            }
            aria-label="Itinerary"
          >
            <div className="phone-sheet-peek" ref={peekRef}>
              {!isLandscape && (
                <div
                  className="phone-sheet-handle"
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label="Resize itinerary sheet"
                  aria-valuemin={0}
                  aria-valuemax={2}
                  aria-valuenow={SNAP_ORDER.indexOf(snap)}
                  aria-valuetext={snap}
                  tabIndex={0}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerCancel}
                  onKeyDown={handleHandleKeyDown}
                />
              )}
              {dirty && (
                <div className="phone-regen-banner">
                  <span>
                    {pendingChanges} change{pendingChanges === 1 ? "" : "s"} not planned yet
                  </span>
                  <button type="button" onClick={regenerate} disabled={solving}>
                    Regenerate
                  </button>
                </div>
              )}
              <DayChips days={trip.days} selectedIndex={dayIndex} todayIso={todayIso} onSelect={selectDay} />
              <PeekCard peek={peek} placeById={placeById} carOnly={carOnly} dayIndex={dayIndex} solving={solving} onRegenerate={regenerate} />
            </div>
            <div className="phone-sheet-body">
              <PhoneDayList
                dayIndex={dayIndex}
                nextStopIndex={nextStopIndex}
                placeById={placeById}
                visitedSet={visitedSet}
                onOpenDaySettings={openDaySettings}
                onEditPlace={openPlaceEditor}
              />
            </div>
          </section>
        </div>

        <ActionSheet open={menuOpen} onClose={closeMenu} title="Trip menu">
          {menuOpen && (
            <>
              <div className="action-sheet-info tnum">
                {stats ? (
                  <>
                    <span>
                      <strong>{formatDuration(stats.totalTravelMin)}</strong> travel
                    </span>
                    <span>
                      <strong>{formatDuration(stats.totalWaitMin)}</strong> wait
                    </span>
                  </>
                ) : (
                  <span>Planning…</span>
                )}
              </div>
              <div className="action-sheet-item mode-toggle" role="radiogroup" aria-label="Travel mode">
                <button
                  type="button"
                  role="radio"
                  aria-checked={!carOnly}
                  className={"mode-toggle-option" + (!carOnly ? " active" : "")}
                  onClick={() => setCarOnly(false)}
                >
                  Walk
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={carOnly}
                  className={"mode-toggle-option" + (carOnly ? " active" : "")}
                  onClick={() => setCarOnly(true)}
                >
                  Car
                </button>
              </div>
              <button type="button" className="action-sheet-item" onClick={undo} disabled={!canUndo}>
                Undo
              </button>
              <button type="button" className="action-sheet-item" onClick={redo} disabled={!canRedo}>
                Redo
              </button>
              <button type="button" className="action-sheet-item" onClick={act(regenerate)} disabled={solving}>
                Regenerate
              </button>
              <button
                type="button"
                className="action-sheet-item"
                onClick={act(() => generateUsingClusterFirst({ mutateTrip, regenerate }))}
                disabled={solving}
              >
                Generate using clusterFirst
              </button>
              <button type="button" className="action-sheet-item" onClick={act(() => setPage("stays"))}>
                Stays &amp; rentals
                <ChevronRightIcon />
              </button>
              <button type="button" className="action-sheet-item" onClick={act(() => void handleShare())}>
                Share
              </button>
              <button type="button" className="action-sheet-item" onClick={act(() => void handleExport())}>
                Export JSON
              </button>
              <button type="button" className="action-sheet-item" onClick={act(() => fileRef.current?.click())}>
                Import…
              </button>
            </>
          )}
        </ActionSheet>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImportFile(f);
            e.target.value = "";
          }}
        />

        {page === "addPlace" && (
          <PhonePage title="Add place" onBack={closePage}>
            <SearchBox
              autoFocus
              onAdded={(id) => {
                setPage(null);
                openPlaceEditor(id);
              }}
            />
          </PhonePage>
        )}
        {page === "stays" && (
          <PhonePage title="Stays & rentals" onBack={closePage}>
            <StaysPanel />
          </PhonePage>
        )}
        {page !== null && typeof page === "object" && trip.days[page.daySettings] && (
          <PhonePage title={`Day ${page.daySettings + 1} settings`} onBack={closePage}>
            {/* DaySettings already includes DayLocationFields (wake-up/sleep locations). */}
            <DaySettings dayIndex={page.daySettings} />
          </PhonePage>
        )}

        <PlaceEditor />
      </div>
    </ActionSheetRoot.Provider>
  );
}
