import { Suspense, lazy, useEffect } from "react";
import { useStore } from "./store";
import { TripList } from "./components/TripList";
import { useIsPhone } from "./phone/layout";
import { LiveRegion } from "./components/LiveRegion";
import { ToastStack } from "./components/ToastStack";
import { ErrorBoundary, CrashFallbackShell, type CrashFallbackProps } from "./components/ErrorBoundary";
import { decodeTrip, downloadJson, FRAGMENT_PREFIX, parseShareHash, ShareError, type ShareErrorCode } from "./share";

const TripScreen = lazy(() =>
  import("./components/TripScreen").then((m) => ({ default: m.TripScreen })),
);
const MobileTripScreen = lazy(() =>
  import("./components/phone/MobileTripScreen").then((m) => ({ default: m.MobileTripScreen })),
);
const DevPanel = lazy(() =>
  import("./components/DevPanel").then((m) => ({ default: m.DevPanel })),
);

/** Plain-language cause for each typed `ShareError` code (P2 #6) — share.ts
 *  already classifies exactly why a share link failed to open; this maps
 *  that classification to something a user (not a developer) can act on,
 *  instead of surfacing the raw `Error.message` string. */
const SHARE_OPEN_ERROR_COPY: Record<ShareErrorCode, string> = {
  unsupported: "This browser can't open shared trip links.",
  oversize: "This share link looks corrupted (unexpectedly large).",
  malformed: "This share link is incomplete or corrupted.",
  inflate: "This share link's data is corrupted.",
  "not-json": "This share link doesn't contain valid trip data.",
  encode: "Something went wrong while opening this link.",
};

/** Full user-facing message for a failed shared-trip open — typed
 *  `ShareError`s get their specific plain-language cause; anything else
 *  (e.g. `importTripJson`'s schema validation, downstream of a successful
 *  decode) gets an honest generic fallback rather than a raw stack/message. */
/** Live-share links (`#share=<uuid>`): open the shared trip and strip the
 *  hash so a refresh doesn't re-run it. Returns whether the hash was one. */
export function openLiveShareFromHash(
  hash: string,
  openSharedLink: (shareId: string) => Promise<void>,
  clearHash: () => void,
): boolean {
  const shareId = parseShareHash(hash);
  if (!shareId) return false;
  clearHash();
  void openSharedLink(shareId);
  return true;
}

export function describeShareOpenError(e: unknown): string {
  if (e instanceof ShareError) return `Could not open shared trip: ${SHARE_OPEN_ERROR_COPY[e.code]}`;
  return "Could not open shared trip — the link may be corrupted or out of date.";
}

/** Input types that don't accept text — global shortcuts still apply there. */
const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "file",
  "image",
]);

/** Whether a keydown target is somewhere the user types text, so global
 *  shortcuts (undo/redo/regenerate) must not hijack native text editing.
 *  Duck-typed (no `instanceof HTMLElement`) so it's testable without a DOM. */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; type?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = typeof el.type === "string" ? el.type.toLowerCase() : "text";
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return false;
}

/**
 * Root crash fallback (release audit BLOCKER #2). Reads/writes the store via
 * `useStore.getState()`/`useStore.setState()` rather than the `useStore(...)`
 * hook throughout — this component renders only once the tree below it has
 * already thrown, so it must not itself depend on any store selector
 * succeeding; the vanilla store object (unlike the crashed React tree) is
 * still perfectly usable.
 */
function AppCrashFallback({ error, errorInfo, retry }: CrashFallbackProps) {
  const trip = useStore.getState().currentTrip;

  /** Export is the user's lifeboat here — safe to wire up because it only
   *  touches storage (packages/storage) and a DOM Blob/anchor download
   *  (share.ts's `downloadJson`), the same path TripList's "Export" button
   *  already uses; neither depends on the crashed component tree at all. */
  async function handleExport() {
    if (!trip) return;
    try {
      const json = await useStore.getState().exportTripJson(trip.id);
      if (json) downloadJson(json, `${trip.name.replace(/[^\w-]+/g, "_")}_recovered.json`);
    } catch {
      /* exportTripJson already records a toast on failure via the store */
    }
  }

  /** The escape hatch: a crash caused by `currentTrip` state would otherwise
   *  re-enter the same crash on every reload. Closing the trip first (via
   *  `setState`, not the `closeTrip` hook action, for the same
   *  don't-touch-a-possibly-broken-store-path reason as above — though
   *  `closeTrip` itself is plain state, this stays consistent with
   *  `handleExport`) then clearing the boundary's own error state returns to
   *  the trip list without a full reload. */
  function handleCloseTrip() {
    useStore.setState({
      currentTrip: null,
      currentTripRev: null,
      itinerary: null,
      past: [],
      future: [],
      dirty: false,
      pendingChanges: 0,
      solving: false,
      editingPlaceId: null,
      pendingCoords: null,
    });
    // Also invalidate any in-flight solve so a late result can't repopulate
    // the closed trip. Best-effort: the store may be the thing that crashed.
    try {
      useStore.getState().closeTrip();
    } catch {
      /* ignore — the plain setState above already cleared the trip */
    }
    retry();
  }

  return (
    <CrashFallbackShell
      title="Something went wrong"
      message={
        <>
          <p>
            The app hit an unexpected error and can't display this screen right now. Your trips are
            saved in this browser's storage and have not been affected.
          </p>
          {trip && <p>You were editing "{trip.name}".</p>}
        </>
      }
      error={error}
      errorInfo={errorInfo}
      actions={
        <>
          <button onClick={() => window.location.reload()}>Reload the app</button>
          {trip && <button onClick={handleCloseTrip}>Close this trip and go to your trip list</button>}
          {trip && <button onClick={() => void handleExport()}>Export this trip as a backup file</button>}
        </>
      }
    />
  );
}

export function App() {
  const init = useStore((s) => s.init);
  const hasCurrentTrip = useStore((s) => s.currentTrip !== null);
  const devPanelOpen = useStore((s) => s.devPanelOpen);
  const setToast = useStore((s) => s.setToast);
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const regenerate = useStore((s) => s.regenerate);
  const toggleDevPanel = useStore((s) => s.toggleDevPanel);
  const importTripJson = useStore((s) => s.importTripJson);
  const openSharedLink = useStore((s) => s.openSharedLink);
  // Phone vs desktop/tablet trip screen; re-evaluated on rotation/resize.
  const isPhone = useIsPhone();

  useEffect(() => {
    void init();
  }, [init]);

  // Share-by-URL (task 2.1): open a trip passed in the #trip= fragment — at
  // boot, and also when the fragment changes later (a share link pasted into
  // a tab that already has the app open only changes the hash, no reload).
  useEffect(() => {
    function openSharedFromHash() {
      const hash = window.location.hash;
      const clearHash = () =>
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      if (openLiveShareFromHash(hash, openSharedLink, clearHash)) return;
      if (!hash.startsWith(FRAGMENT_PREFIX)) return;
      // Strip the fragment immediately so a refresh can never re-import duplicates.
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
      void (async () => {
        try {
          const json = await decodeTrip(hash);
          // importTripJson validates against the schema and unconditionally
          // assigns a fresh local trip id (see LocalRepository.importJson).
          const ok = await importTripJson(json);
          // On success importTripJson already toasts ("Trip imported as a
          // new copy"); every toast write is shown now, so don't add a second.
          if (!ok) setToast("Could not import shared trip — invalid trip data");
        } catch (e) {
          setToast(describeShareOpenError(e));
        }
      })();
    }
    openSharedFromHash();
    window.addEventListener("hashchange", openSharedFromHash);
    return () => window.removeEventListener("hashchange", openSharedFromHash);
  }, [importTripJson, openSharedLink, setToast]);

  // Keyboard shortcuts: undo/redo across all edits + hidden dev panel (task 9.3, 10.2).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const mod = e.ctrlKey || e.metaKey;
      // Dev-panel toggle works everywhere (no native text meaning to clash with).
      if (mod && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        toggleDevPanel();
        return;
      }
      if (!mod) return;
      // Leave native text undo/redo/newline alone while typing.
      if (isEditableTarget(e.target)) return;
      if (e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      } else if (e.key === "Enter") {
        e.preventDefault();
        regenerate();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, regenerate, toggleDevPanel]);

  return (
    <>
      <LiveRegion />
      {/* Root error boundary (release audit BLOCKER #2): LiveRegion/DevPanel/
       *  ToastStack stay outside it deliberately — they're simple, low-risk,
       *  and a save-failure or solve-failure toast should still be visible
       *  even if TripScreen/TripList itself crashes. */}
      <ErrorBoundary fallback={(props) => <AppCrashFallback {...props} />}>
        {hasCurrentTrip ? (
          <Suspense fallback={<div className="trip-loading" role="status" aria-label="Loading trip…" />}>
            {isPhone ? <MobileTripScreen /> : <TripScreen />}
          </Suspense>
        ) : (
          <TripList />
        )}
      </ErrorBoundary>
      {devPanelOpen && (
        <Suspense fallback={null}>
          <DevPanel />
        </Suspense>
      )}
      <ToastStack />
    </>
  );
}
