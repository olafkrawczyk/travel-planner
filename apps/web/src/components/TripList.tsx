import { memo, useEffect, useRef, useState } from "react";
import { MAX_TRIP_DAYS, useStore } from "../store";
import { localToday, type AnySampleData } from "../tripFactory";
import { downloadJson } from "../share";


/** Latest end date the creation form will accept for a given start date,
 *  keeping the picker itself from offering a range longer than MAX_TRIP_DAYS
 *  (the store enforces the same cap server-side — this just surfaces it
 *  cleanly to the user). */
function maxEndDate(startDate: string): string | undefined {
  const s = new Date(`${startDate}T00:00:00Z`);
  if (Number.isNaN(s.getTime())) return undefined;
  return new Date(s.getTime() + (MAX_TRIP_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
}

/** One entry drives the sample section (first-run hero + compact "Load
 *  sample" buttons once trips exist) — a single source of copy for both
 *  presentations. The first two entries are the ones featured prominently
 *  in the first-run hero (see `FEATURED_SAMPLE_COUNT`); the rest are near
 *  variations of the same Tokyo trip and are listed compactly instead. */
interface SampleDescriptor {
  label: string;
  load: () => Promise<AnySampleData>;
  blurb: string;
  title: string;
}

const SAMPLES: SampleDescriptor[] = [
  {
    label: "Tokyo & Fuji (5D)",
    load: () => import("../samples/tokyo-kawaguchi").then((m) => m.tokyoKawaguchiSample),
    blurb: "5 days, 32 places, Shinjuku hotel.",
    title: "Create a 5-day Tokyo & Lake Kawaguchi trip (32 places, Shinjuku hotel)",
  },
  {
    label: "Iceland Ring (12D)",
    load: () => import("../samples/iceland-ring").then((m) => m.icelandRingSample),
    blurb: "12 days, 71 places, a new hotel every night.",
    title: "Create a 12-day Iceland Ring Road trip (71 places, new hotel every night)",
  },
  {
    label: "Tokyo",
    load: () => import("../samples/tokyo").then((m) => m.tokyoSample),
    blurb: "5 days, 24 places, Shinjuku hotel.",
    title: "Create a curated 5-day Tokyo trip (24 places, Shinjuku hotel)",
  },
  {
    label: "Warsaw",
    load: () => import("../samples/warsaw").then((m) => m.warsawSample),
    blurb: "4 days, 22 places, Hotel Bristol.",
    title: "Create a curated 4-day Warsaw trip (22 places, Hotel Bristol)",
  },
  {
    label: "Tokyo & Hakone",
    load: () => import("../samples/tokyo-hakone").then((m) => m.tokyoHakoneSample),
    blurb: "5 days, hotel changes to Hakone on day 3.",
    title: "Create a curated 5-day Tokyo → Hakone trip with a mid-trip hotel change (day 3 sleeps in Hakone)",
  },
  {
    label: "Tokyo (100 places)",
    load: () => import("../samples/tokyo-grand").then((m) => m.tokyoGrandSample),
    blurb: "12 days, 100 places, two hotels.",
    title: "Create a curated 12-day Tokyo trip with 100 places and two hotels (Shinjuku, then Asakusa)",
  },
  {
    label: "Tokyo (custom)",
    load: () => import("../samples/tokyo-custom").then((m) => m.tokyoCustomSample),
    blurb: "5 days, 20 places, pre-clustered districts.",
    title: "Create a curated 5-day Tokyo trip with pre-defined geographical districts",
  },
];

/** The first N samples are shown as the large, featured tiles in the
 *  first-run hero; the rest are near-duplicates of the same Tokyo trip and
 *  read better as a compact list (issue: ragged 7-card grid). */
const FEATURED_SAMPLE_COUNT = 2;
const FEATURED_SAMPLES = SAMPLES.slice(0, FEATURED_SAMPLE_COUNT);
const MORE_SAMPLES = SAMPLES.slice(FEATURED_SAMPLE_COUNT);

/** Delete confirms twice removed automatically. */
const DELETE_CONFIRM_TIMEOUT_MS = 4000;

/** Small inline "x" used for dismiss controls — an SVG rather than a glyph
 *  so it renders at a consistent weight across platforms/fonts. */
function DismissIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
      <path d="M1 1L9 9M9 1L1 9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Delete is destructive and irreversible (the store's `deleteTrip` has no
 * undo path) — this makes it a deliberate two-step action instead of a
 * single click, without leaving the list markup for a native `confirm()`
 * dialog (P0 #1). `aria-live="polite"` on the button itself means the label
 * change ("Delete" → "Really delete?") gets announced to screen readers.
 */
function DeleteTripButton({ name, onConfirm }: { name: string; onConfirm: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => clearTimeout(timerRef.current), []);

  function handleClick() {
    if (!confirming) {
      setConfirming(true);
      timerRef.current = setTimeout(() => setConfirming(false), DELETE_CONFIRM_TIMEOUT_MS);
      return;
    }
    clearTimeout(timerRef.current);
    setConfirming(false);
    onConfirm();
  }

  return (
    <button
      className={"danger" + (confirming ? " confirming" : "")}
      onClick={handleClick}
      onBlur={() => setConfirming(false)}
      aria-live="polite"
      title={confirming ? `Click again to permanently delete "${name}"` : "Delete trip"}
    >
      {confirming ? "Really delete?" : "Delete"}
    </button>
  );
}

const ROUTE_HERO_ROWS: { label: string; color: string; y: number; stops: number[] }[] = [
  { label: "Day 1", color: "var(--day-1)", y: 52, stops: [80, 213, 360, 520, 680, 800] },
  { label: "Day 2", color: "var(--day-2)", y: 100, stops: [80, 240, 400, 560, 720, 850] },
  { label: "Day 3", color: "var(--day-3)", y: 148, stops: [80, 220, 380, 510, 670, 790] },
  { label: "Day 4", color: "var(--day-4)", y: 196, stops: [80, 250, 420, 590, 730, 880] },
];

const ROUTE_HERO_TICKS = [
  { x: 80, time: "09:00" },
  { x: 280, time: "12:00" },
  { x: 480, time: "15:00" },
  { x: 680, time: "18:00" },
  { x: 880, time: "21:00" },
];

/** A schematic route diagram built only from the day-identity palette: this
 *  is the product's actual subject matter (a multi-day route solved onto a
 *  map, each day in a distinct colour, stops timed leg by leg) rendered as a
 *  static "timetable" strip — the first thing a first-time visitor sees,
 *  before any copy. Purely decorative, so it's hidden from assistive tech. */
const RouteHero = memo(function RouteHero() {
  return (
    <svg
      className="route-hero"
      viewBox="0 0 920 224"
      role="img"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="xMidYMid meet"
    >
      {/* Tabular time ticks and vertical hairline guidelines */}
      {ROUTE_HERO_TICKS.map((t) => (
        <g key={t.time}>
          <line
            x1={t.x}
            y1={24}
            x2={t.x}
            y2={212}
            stroke="var(--border)"
            strokeWidth={1}
            strokeDasharray="2 4"
          />
          <text
            x={t.x}
            y={16}
            textAnchor="middle"
            className="route-hero-time tnum"
            fill="var(--text-muted)"
            fontSize={11}
          >
            {t.time}
          </text>
        </g>
      ))}

      {ROUTE_HERO_ROWS.map((row, i) => {
        const next = ROUTE_HERO_ROWS[i + 1];
        return (
          <g key={row.color}>
            <text
              x={14}
              y={row.y + 4}
              fill={row.color}
              fontSize={11}
              fontFamily="var(--font-mono)"
              fontWeight={600}
            >
              {row.label}
            </text>
            {next && (
              <line
                x1={row.stops[row.stops.length - 1]}
                y1={row.y}
                x2={next.stops[0]}
                y2={next.y}
                stroke="var(--border-strong)"
                strokeWidth={1.5}
                strokeDasharray="2 4"
              />
            )}
            <polyline
              points={row.stops.map((x) => `${x},${row.y}`).join(" ")}
              fill="none"
              stroke={row.color}
              strokeWidth={3.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {row.stops.map((x, si) =>
              si === 0 ? (
                <rect key={x} x={x - 5} y={row.y - 5} width={10} height={10} fill={row.color} />
              ) : (
                <circle
                  key={x}
                  cx={x}
                  cy={row.y}
                  r={5}
                  fill="var(--bg-surface)"
                  stroke={row.color}
                  strokeWidth={3}
                />
              ),
            )}
          </g>
        );
      })}
    </svg>
  );
});

/** Default 5-day date window seeded from local "today" (toISOString() is UTC,
 *  which can be off by one near local midnight outside UTC); the +4 day
 *  arithmetic stays UTC-based. */
function defaultTripDates(): { start: string; end: string } {
  const start = localToday();
  const end = new Date(Date.parse(`${start}T00:00:00Z`) + 4 * 86_400_000).toISOString().slice(0, 10);
  return { start, end };
}

/** Isolated creation form so typing into its inputs does not re-render the
 *  existing trip list or `RouteHero`. */
function NewTripForm() {
  const createTrip = useStore((s) => s.createTrip);
  const [name, setName] = useState("");
  const [city, setCity] = useState("");
  const [dates, setDates] = useState(defaultTripDates);

  return (
    <form
      className="trip-form"
      onSubmit={(e) => {
        e.preventDefault();
        void createTrip(name, city, dates.start, dates.end);
        setName("");
        setCity("");
      }}
    >
      <h2>New trip</h2>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Tokyo 2026" required />
      </label>
      <label>
        Starting city
        <input
          value={city}
          onChange={(e) => setCity(e.target.value)}
          placeholder="e.g. Tokyo — seeds the home base location"
          required
        />
      </label>
      <div className="row">
        <label>
          From
          <input
            type="date"
            value={dates.start}
            onChange={(e) => setDates((d) => ({ ...d, start: e.target.value }))}
            required
          />
        </label>
        <label>
          To
          <input
            type="date"
            value={dates.end}
            onChange={(e) => setDates((d) => ({ ...d, end: e.target.value }))}
            max={maxEndDate(dates.start)}
            title={`Trips are capped at ${MAX_TRIP_DAYS} days`}
            required
          />
        </label>
      </div>
      <button type="submit" className="btn-primary">
        Create trip
      </button>
      <p className="hint">
        One day is generated per date with default 09:00–21:00 hours; the starting city becomes the
        home base location. Trips are capped at {MAX_TRIP_DAYS} days.
      </p>
    </form>
  );
}

/** Trip list + creation form + JSON export/import (tasks 7.1 creation, 7.5). */
export function TripList() {
  const trips = useStore((s) => s.trips);
  const importError = useStore((s) => s.importError);
  const openTrip = useStore((s) => s.openTrip);
  const deleteTrip = useStore((s) => s.deleteTrip);
  const exportTripJson = useStore((s) => s.exportTripJson);
  const shareTripLive = useStore((s) => s.shareTripLive);
  const importTripJson = useStore((s) => s.importTripJson);
  const setToast = useStore((s) => s.setToast);
  const loadSampleTrip = useStore((s) => s.loadSampleTrip);

  const [loadingSample, setLoadingSample] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const isFirstRun = trips.length === 0;

  // P2 #6: `importError` only ever cleared on a later *successful* import
  // (see store.ts), so a failed import used to leave a permanent red banner
  // with no way to dismiss it. `importTripJson` isn't in this component's
  // editable surface, so the fix lives here: track dismissal locally, and
  // un-dismiss automatically whenever the store reports a *new* error (a
  // second, different failure must not be hidden by an earlier dismissal).
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const showImportError = importError !== null && importError !== dismissedError;

  async function handleLoadSample(sample: SampleDescriptor) {
    if (loadingSample !== null) return;
    setLoadingSample(sample.label);
    try {
      const data = await sample.load();
      await loadSampleTrip(data);
    } catch {
      setToast(`Could not load sample "${sample.label}" — check your connection and try again.`);
    } finally {
      setLoadingSample(null);
    }
  }

  async function handleExport(id: string, tripName: string) {
    const json = await exportTripJson(id);
    if (!json) return;
    downloadJson(json, `${tripName.replace(/[^\w-]+/g, "_")}.json`);
  }

  /** Share live (server copy + link); falls back to the snapshot link. */
  async function handleShare(id: string, _tripName: string) {
    setToast(await shareTripLive(id));
  }

  async function handleImportFile(file: File) {
    const json = await file.text();
    await importTripJson(json);
  }

  return (
    <div className="trip-home">
      {isFirstRun ? (
        <section className="hero">
          <RouteHero />
          <div className="hero-copy">
            <h1>Every day its own colour. Every stop timed to fit.</h1>
            <p className="hero-sub">
              Add the places you want to see. Travel Planner routes and times them into a day-by-day
              itinerary you can drag, pin, and edit.
            </p>
          </div>
        </section>
      ) : (
        <h1 className="brandmark">Travel Planner</h1>
      )}

      <div className="workspace">
        <NewTripForm />

        {isFirstRun ? (
          <section className="samples">
            <h2>Start from a sample</h2>
            <div className="samples-featured">
              {FEATURED_SAMPLES.map((s) => (
                <button
                  key={s.label}
                  className="sample-tile"
                  disabled={loadingSample !== null}
                  aria-busy={loadingSample === s.label}
                  onClick={() => void handleLoadSample(s)}
                  title={s.title}
                >
                  <strong>{s.label}</strong>
                  <span className="hint">{s.blurb}</span>
                </button>
              ))}
            </div>
            <ul className="samples-more">
              {MORE_SAMPLES.map((s) => (
                <li key={s.label}>
                  <button
                    className="sample-row"
                    disabled={loadingSample !== null}
                    aria-busy={loadingSample === s.label}
                    onClick={() => void handleLoadSample(s)}
                    title={s.title}
                  >
                    <strong>{s.label}</strong>
                    <span className="hint">{s.blurb}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <section className="trips-panel">
            <h2>Your trips</h2>
            <ul className="trip-rows">
              {trips.map((t) => (
                <li key={t.id} className="trip-row">
                  <button className="trip-row-open" onClick={() => void openTrip(t.id)}>
                    <strong>{t.name}</strong>
                    <span className="hint">
                      {t.days.length} day{t.days.length === 1 ? "" : "s"}, {t.places.length} places, updated{" "}
                      {new Date(t.updatedAt).toLocaleDateString()}
                    </span>
                  </button>
                  <div className="trip-row-actions">
                    <button onClick={() => void handleShare(t.id, t.name)} title="Copy a share link for this trip">
                      Share
                    </button>
                    <button onClick={() => void handleExport(t.id, t.name)} title="Export as JSON">
                      Export
                    </button>
                    <DeleteTripButton name={t.name} onConfirm={() => void deleteTrip(t.id)} />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {showImportError && (
        <div className="error-banner" role="alert">
          <span className="error-banner-message">{importError}</span>
          <button
            type="button"
            className="error-banner-dismiss"
            onClick={() => setDismissedError(importError)}
            aria-label="Dismiss this error"
          >
            <DismissIcon />
          </button>
        </div>
      )}

      <div className="import-row">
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
        <button onClick={() => fileRef.current?.click()}>Import trip JSON…</button>
        {/* Once a first trip exists, the first-run hero above is gone — these
         *  compact buttons are the samples' only remaining home, so no one
         *  loses the ability to pull in another sample later. */}
        {trips.length > 0 &&
          SAMPLES.map((s) => (
            <button
              key={s.label}
              disabled={loadingSample !== null}
              aria-busy={loadingSample === s.label}
              onClick={() => void handleLoadSample(s)}
              title={s.title}
            >
              Load sample: {s.label}
            </button>
          ))}
      </div>
    </div>
  );
}
