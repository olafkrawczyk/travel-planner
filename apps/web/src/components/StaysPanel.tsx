import { useState, type CSSProperties } from "react";
import type { CarRental, Place } from "@app/domain";
import { staysFor, useStore, type Stay } from "../store";
import { nightsRange, withCheckIn, withHotel, withNights, withoutStay, withSplitAt } from "../stays";
import {
  formatRentalDates,
  isDateCoveredByRental,
  isRentalOutOfRange,
  validateRental,
} from "../rentals";

/**
 * The exact `notes` text the store's `addHotelForStay` stamps on a hotel it
 * creates at a default (copied-from-base) location — see store.ts. There is
 * no dedicated schema field for "this hotel's location is still a
 * placeholder" (adding one is a schema change out of scope here), so this
 * string is the only signal available that a hotel has never had its real
 * coordinates set. It's cleared the moment the user edits the notes field in
 * the place editor — which is exactly what they're being nudged to do
 * together with fixing the location, so in practice it clears itself as
 * part of the normal fix-up flow.
 */
const AUTO_HOTEL_NOTES = "Created from the stays panel — edit to set name and location.";

/** P1 #5: a toast alone (auto-dismissing, easy to miss) was the only signal
 *  that a freshly-created hotel sits at a placeholder location — this makes
 *  that state persistent and visible on the hotel itself, in every place its
 *  identity shows up (this panel's stay rows, and the map marker in
 *  MapView.tsx), until the user actually repositions it. */
export function hotelNeedsLocation(place: Place | undefined): boolean {
  return !!place && place.category === "hotel" && place.notes === AUTO_HOTEL_NOTES;
}

/** `"~0.8 km radius"` — one decimal, consistent with the candidate's already
 *  one-decimal-rounded `radiusKm`. */
export function formatRadiusKm(radiusKm: number): string {
  return `~${radiusKm.toFixed(1)} km radius`;
}

/** `"~14 min avg one-way"` — rounded to the nearest minute; the candidate's
 *  own `rationale` string carries the fuller sentence, this is the compact
 *  at-a-glance figure shown alongside it. */
export function formatAvgOneWayMin(avgOneWayMin: number): string {
  return `~${Math.round(avgOneWayMin)} min avg one-way`;
}

/** `"Save ~45 min"` — rounded to nearest minute. */
export function formatSavingsMin(savingsMin: number): string {
  return `Save ~${Math.round(savingsMin)} min`;
}

/**
 * The compact badge text for a suggested base. A capacity-expander suggestion
 * must never render `savingsMin` (it is typically negative for that kind —
 * visiting rescued places adds travel), so it gets a rescued-places badge
 * instead. Route-aware transit-saver suggestions may also land slightly
 * negative (within the permissive 60-minute regression allowance — see
 * `route-aware-base-suggestions` design.md Decision 4) while still easing
 * commutes, so those get a commute-relief badge rather than a nonsensical
 * negative "Save ~-40 min"; genuine savers keep the savings figure.
 */
export function suggestedBaseBadgeText(base: { kind: "transit-saver" | "capacity-expander"; savingsMin: number; rescuedCount: number }): string {
  if (base.kind === "capacity-expander") {
    const n = base.rescuedCount;
    return `Visit ${n} more place${n === 1 ? "" : "s"}`;
  }
  if (base.savingsMin <= 0) {
    return "Commute relief";
  }
  return formatSavingsMin(base.savingsMin);
}

/**
 * A plain Google Maps search centered on a candidate's coordinates — same
 * URL-building approach as Timeline.tsx's `gmapsLink` (a `google.com/maps`
 * URL via the Maps URLs API), but for an open-ended "search hotels here"
 * rather than a specific origin/destination route. Embedding the
 * coordinates directly in the query text is the simplest way to bias a
 * text search toward a location without a routing/place-details call.
 */
export function gmapsHotelSearchLink(lat: number, lng: number): string {
  const url = new URL("https://www.google.com/maps/search/");
  url.searchParams.set("api", "1");
  url.searchParams.set("query", `hotels near ${lat},${lng}`);
  return url.toString();
}

/**
 * Whether a stay row's hotel-area recommendation should start expanded.
 * Per design.md decision 10, the recommendation is most useful before a
 * real hotel location exists for the stay — once a hotel is there and
 * deliberately located, the suggestion is kept out of the way (collapsed,
 * still reachable) rather than cluttering a panel that no longer needs it.
 */
export function defaultRecommendationOpen(hotel: Place | undefined): boolean {
  return hotelNeedsLocation(hotel) || !hotel;
}

/** Car glyph for rental indicators and car leg badges — inline SVG. */
export function CarIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M2.5 9.5L4 4.5h8l1.5 5M2 9.5h12v4a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H4v1a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-4z"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="4.5" cy="11.5" r="1" fill="currentColor" />
      <circle cx="11.5" cy="11.5" r="1" fill="currentColor" />
    </svg>
  );
}

/** Bed glyph for a stay row's hotel field — inline SVG (currentColor,
 *  stroke-width 1.5, 16px) in place of the bed emoji. */
function BedIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 13V5.75a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1V9"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M1.5 13v-2.25a1 1 0 0 1 1-1h11a1 1 0 0 1 1 1V13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M9 9h5.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="4.25" cy="7.25" r="0.9" fill="currentColor" />
      <path d="M1.5 14.5V13M14.5 14.5V13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/** Close glyph for removing a stay row — inline SVG (currentColor,
 *  stroke-width 1.75, 12px) in place of unicode cross. */
function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  );
}

function shortDate(dateStr?: string): string {
  if (!dateStr) return "";
  const parts = dateStr.split("-");
  return parts.length >= 3 ? `${parts[1]}/${parts[2]}` : dateStr;
}

/** Chevron used for every disclosure control in this panel (the "Stays"
 *  section collapse and each row's "Hotel area suggestions" detail) — a
 *  single inline SVG that rotates via the `open` class, replacing the
 *  browser's native (inconsistent, uncolourable) disclosure triangle and
 *  the old "▾"/"▸" text glyphs. */
function ChevronIcon({ open, className }: { open: boolean; className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={"chevron-icon" + (open ? " open" : "") + (className ? ` ${className}` : "")}
    >
      <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Stays panel: the stays-based view over the trip's bases, shown at the top of
 * the timeline sidebar (collapsible). Rows are hotel / check-in day / nights;
 * a coverage bar shows each stay's span across the trip days with check-in
 * days marked. Every edit goes through the `with*` helpers in `../stays` (which
 * always return a valid, fully-covering stay list) and then the store's
 * `setStays` (one undoable mutation + re-solve). Nights are editable on any
 * stay that has room to change (bounded by `nightsRange`), not just the last
 * one. Adding a stay splits coverage at a chosen day; removing one lets the
 * previous stay absorb its nights.
 */
export function StaysPanel() {
  const trip = useStore((s) => s.currentTrip);
  const setStays = useStore((s) => s.setStays);
  const addHotelForStay = useStore((s) => s.addHotelForStay);
  const setToast = useStore((s) => s.setToast);
  const suggestedBases = useStore((s) => s.suggestedBases);
  const applySuggestedBase = useStore((s) => s.applySuggestedBase);
  const dismissSuggestedBase = useStore((s) => s.dismissSuggestedBase);
  const [open, setOpen] = useState(true);
  const [hotelChangeDay, setHotelChangeDay] = useState<string>("");
  if (!trip) return null;

  const hotels = trip.places.filter((p) => p.category === "hotel");
  const stays = staysFor(trip);
  const days = trip.days.length;
  const dateOf = (idx: number) => trip.days[idx]?.date;

  /** Create a new hotel place and assign it to stay `idx` in one undoable
   *  mutation. The user repositions it via the place editor. */
  function addNewHotel(idx: number) {
    const id = addHotelForStay(idx);
    if (!id) return;
    const name = useStore.getState().currentTrip?.places.find((p) => p.id === id)?.name ?? "Hotel";
    // The toast alone used to be the only signal (auto-dismisses, easy to
    // miss) — a "needs location" badge on this row (and on its map marker)
    // now stays up until the hotel is actually repositioned (P1 #5).
    setToast(`Hotel "${name}" added at a placeholder location — open it on the map to set the real one.`);
  }

  return (
    <section className="stays-panel">
      <button className="stays-header" onClick={() => setOpen(!open)} aria-expanded={open}>
        <h3>Stays</h3>
        <span className="spacer" />
        <ChevronIcon open={open} />
      </button>
      {open && (
        <>
          {suggestedBases.length > 0 && (
            <div className="suggested-bases-section" data-testid="suggested-bases">
              <div className="suggested-bases-header">
                <h4>Suggested Bases</h4>
                <span className="hint">Verified suggestions</span>
              </div>
              <ul className="suggested-bases-list">
                {suggestedBases.map((base) => (
                  <li key={base.id} className="suggested-base-card" data-testid={`suggested-base-${base.id}`}>
                    <div className="suggested-base-main">
                      <div className="suggested-base-title-row">
                        <strong>{base.label}</strong>
                        <span className="badge badge-success">
                          {suggestedBaseBadgeText(base)}
                        </span>
                      </div>
                      <div className="suggested-base-meta hint">
                        <span>{base.suggestedNights} night{base.suggestedNights === 1 ? "" : "s"} recommended</span>
                        <span>{formatRadiusKm(base.radiusKm)}</span>
                      </div>
                      <p className="suggested-base-rationale">{base.rationale}</p>
                    </div>
                    <div className="suggested-base-actions">
                      <button
                        type="button"
                        className="btn-apply-base"
                        onClick={() => applySuggestedBase(base)}
                        aria-label={`Apply ${base.label} as a new base`}
                      >
                        Apply base
                      </button>
                      <button
                        type="button"
                        className="btn-dismiss-base"
                        onClick={() => dismissSuggestedBase(base.id)}
                        aria-label={`Dismiss recommendation for ${base.label}`}
                      >
                        Dismiss
                      </button>
                      <a
                        className="gmaps-link"
                        href={gmapsHotelSearchLink(base.center.lat, base.center.lng)}
                        target="_blank"
                        rel="noopener noreferrer"
                        title="Search hotels near here on Google Maps (opens in a new tab)"
                      >
                        Search hotels here
                      </a>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {hotels.length === 0 && (
            <p className="hint">
              No hotels yet — use “+ New hotel” in a stay row below, or mark any place as “This is a hotel” in its editor.
            </p>
          )}
          <CoverageBar stays={stays} places={trip.places} days={days} />
          <ul className="stays-list">
            {stays.map((stay, i) => {
              const hotel = trip.places.find((p) => p.id === stay.hotelId);
              const minCheckIn = i === 0 ? 0 : stays[i - 1]!.checkInDayIdx + 1;
              // Mirror withCheckIn's own clamp bound exactly: a day at or past
              // the next stay's check-in is not honoured verbatim, it gets
              // silently clamped back. Only offer days withCheckIn will keep.
              const maxCheckIn = stays[i + 1] ? stays[i + 1]!.checkInDayIdx - 1 : days - 1;
              const checkInFixed = i > 0 && minCheckIn > maxCheckIn;
              const { min: minNights, max: maxNights } = nightsRange(stays, i, days);
              const nightsFixed = minNights >= maxNights;
              return (
                <li key={`stay-${i}`} className="stay-row">
                  <span className="stay-hotel-icon" aria-hidden="true">
                    <BedIcon />
                  </span>
                  <div className="stay-field stay-hotel-field">
                    <div className="stay-field-header">
                      <span className="stay-field-label">Hotel</span>
                      {hotelNeedsLocation(hotel) && (
                        <span
                          className="badge badge-warning"
                          title={`"${hotel!.name}" was created at a default location — open it on the map or edit it to set its real address.`}
                        >
                          needs location
                        </span>
                      )}
                    </div>
                    <select
                      value={stay.hotelId}
                      aria-label={`Hotel of stay ${i + 1}`}
                      onChange={(e) => {
                        if (e.target.value === "__new__") addNewHotel(i);
                        else setStays(withHotel(stays, i, e.target.value));
                      }}
                    >
                      {[...(hotel && hotel.category === "hotel" ? [] : hotel ? [hotel] : []), ...hotels].map(
                        (h) => (
                          <option key={h.id} value={h.id}>
                            {h.name}
                          </option>
                        ),
                      )}
                      <option value="__new__">+ New hotel…</option>
                    </select>
                  </div>
                  <div className="stay-field stay-checkin-field">
                    <div className="stay-field-header">
                      <span className="stay-field-label">Check-in</span>
                    </div>
                    {i === 0 ? (
                      <span
                        className="stay-fixed clock"
                        title={`The first stay always starts on Day 1 (${dateOf(0)})`}
                      >
                        Day 1 ({shortDate(dateOf(0))})
                      </span>
                    ) : checkInFixed ? (
                      <span
                        className="stay-fixed clock"
                        title={`No room to move — neighbouring stays leave no day free to check in on (${dateOf(stay.checkInDayIdx)})`}
                      >
                        Day {stay.checkInDayIdx + 1} ({shortDate(dateOf(stay.checkInDayIdx))})
                      </span>
                    ) : (
                      <select
                        className="clock"
                        value={stay.checkInDayIdx}
                        aria-label={`Check-in day of stay ${i + 1}`}
                        onChange={(e) => setStays(withCheckIn(stays, i, Number(e.target.value), days))}
                      >
                        {Array.from({ length: maxCheckIn - minCheckIn + 1 }, (_, k) => minCheckIn + k).map(
                          (d) => (
                            <option key={d} value={d}>
                              Day {d + 1} ({shortDate(dateOf(d))})
                            </option>
                          ),
                        )}
                      </select>
                    )}
                  </div>
                  <div className="stay-field stay-nights-field">
                    <div className="stay-field-header">
                      <span className="stay-field-label">Nights</span>
                    </div>
                    <NightsInput
                      key={`${stay.checkInDayIdx}-${stay.nights}`}
                      nights={stay.nights}
                      min={minNights}
                      max={maxNights}
                      disabled={nightsFixed}
                      title={
                        nightsFixed
                          ? stays.length === 1
                            ? "The only stay always covers the whole trip"
                            : "No room to change — neighbouring check-in days leave no nights to move"
                          : undefined
                      }
                      ariaLabel={`Nights of stay ${i + 1}`}
                      onCommit={(n) => setStays(withNights(stays, i, n, days))}
                    />
                  </div>
                  {i > 0 ? (
                    <button
                      type="button"
                      className="icon-btn stay-remove-btn"
                      title="Remove this stay (the previous stay covers its nights)"
                      aria-label={`Remove stay ${i + 1}`}
                      onClick={() => setStays(withoutStay(stays, i))}
                    >
                      <CloseIcon />
                    </button>
                  ) : (
                    <span className="stay-remove-placeholder" aria-hidden="true" />
                  )}
                </li>
              );
            })}
          </ul>
          {stays.length > 0 && days > 1 && (
            <div className="stays-actions">
              <label className="stay-field">
                <span className="stay-field-label">Change hotel starting</span>
                <select
                  className="clock"
                  value={hotelChangeDay}
                  onChange={(e) => setHotelChangeDay(e.target.value)}
                >
                  <option value="">Day…</option>
                  {Array.from({ length: days - 1 }, (_, k) => k + 1)
                    .filter((d) => {
                      // Only days strictly inside a stay are valid split points:
                      // choosing an existing check-in day is a no-op that
                      // `withSplitAt` would silently ignore (looks broken).
                      const s = stays.find((x) => d > x.checkInDayIdx && d < x.checkInDayIdx + x.nights);
                      return s !== undefined;
                    })
                    .map((d) => (
                      <option key={d} value={d}>
                        Day {d + 1} ({shortDate(dateOf(d))})
                      </option>
                    ))}
                </select>
              </label>
              <button
                type="button"
                className="btn-add-change"
                disabled={!hotelChangeDay}
                title="This trip changes hotel from that day onward — pick the new hotel in the row that appears"
                onClick={() => {
                  if (hotelChangeDay) {
                    const dayIdx = Number(hotelChangeDay);
                    setStays(withSplitAt(stays, dayIdx, days));
                    setToast(`Hotel change added at day ${dayIdx + 1} — pick a different hotel in the new row (or + New hotel).`);
                  }
                  setHotelChangeDay("");
                }}
              >
                Add hotel change
              </button>
            </div>
          )}
          <RentalsSection trip={trip} />
        </>
      )}
    </section>
  );
}

/**
 * Car rental editor: a date-range picker restricted to trip dates, a
 * rental-coverage bar (distinct styling from the stays coverage bar), and
 * an out-of-range flag when trip dates no longer cover a rental. Every edit
 * goes through the store's `addCarRental`/`updateCarRental`/`deleteCarRental`
 * (each a single undoable mutation that triggers a full re-solve — see
 * design.md decision 4 in the mixed-commute-car-rental change).
 */
function RentalsSection({ trip }: { trip: NonNullable<ReturnType<typeof useStore.getState>["currentTrip"]> }) {
  const addCarRental = useStore((s) => s.addCarRental);
  const updateCarRental = useStore((s) => s.updateCarRental);
  const deleteCarRental = useStore((s) => s.deleteCarRental);
  const [newStart, setNewStart] = useState("");
  const [newEnd, setNewEnd] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const rentals = trip.carRentals ?? [];
  const days = trip.days;
  const minDate = days[0]?.date ?? "";
  const maxDate = days[days.length - 1]?.date ?? "";

  // Days already covered by another rental — disabled in the date pickers,
  // per the calendar-style-range-picker requirement.
  const coveredDates = new Set<string>();
  for (const r of rentals) {
    for (const d of days) {
      if (r.startDate <= d.date && d.date <= r.endDate) coveredDates.add(d.date);
    }
  }

  function handleAdd() {
    setFormError(null);
    const err = addCarRental(newStart, newEnd);
    if (err) {
      setFormError(err);
    } else {
      setNewStart("");
      setNewEnd("");
    }
  }

  return (
    <div className="rentals-section">
      <div className="rentals-header">
        <h4>
          <CarIcon /> Car rentals
        </h4>
      </div>
      {rentals.length > 0 && <RentalCoverageBar rentals={rentals} days={days} />}
      {rentals.length > 0 && (
        <ul className="rentals-list">
          {rentals.map((r) => {
            const outOfRange = isRentalOutOfRange(r, days);
            return (
              <li key={r.id} className="rental-row">
                <span className="rental-icon" aria-hidden="true">
                  <CarIcon />
                </span>
                <span className="rental-dates">{formatRentalDates(r, days)}</span>
                {outOfRange && (
                  <span
                    className="badge badge-warning"
                    title="This rental's dates fall outside the current trip dates — edit or remove it."
                  >
                    out of range
                  </span>
                )}
                <button
                  type="button"
                  className="icon-btn rental-remove-btn"
                  title="Remove this rental"
                  aria-label={`Remove rental ${formatRentalDates(r, days)}`}
                  onClick={() => deleteCarRental(r.id)}
                >
                  <CloseIcon />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="rental-add-row">
        <label className="stay-field">
          <span className="stay-field-label">Start</span>
          <input
            type="date"
            className="clock"
            value={newStart}
            min={minDate}
            max={maxDate}
            aria-label="Rental start date"
            onChange={(e) => setNewStart(e.target.value)}
          />
        </label>
        <label className="stay-field">
          <span className="stay-field-label">End</span>
          <input
            type="date"
            className="clock"
            value={newEnd}
            min={newStart || minDate}
            max={maxDate}
            aria-label="Rental end date"
            onChange={(e) => setNewEnd(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn-add-change"
          disabled={!newStart || !newEnd}
          title="Book a car rental for this date range"
          onClick={handleAdd}
        >
          Add rental
        </button>
      </div>
      {formError && (
        <p className="hint rental-error" role="alert">
          {formError}
        </p>
      )}
    </div>
  );
}

/** Horizontal rental-coverage row: distinct styling from the stays coverage
 *  bar (see `.rentals-coverage` in stays.css) so the two are never confused
 *  at a glance, in the style of the existing stays coverage bar. */
function RentalCoverageBar({ rentals, days }: { rentals: CarRental[]; days: { date: string }[] }) {
  return (
    <div className="rentals-coverage" role="img" aria-label="Car rental coverage across the trip days">
      {days.map((d, i) => {
        const covered = isDateCoveredByRental(d.date, rentals);
        return (
          <div
            key={`${d.date}-${i}`}
            className={"rentals-coverage-seg" + (covered ? " covered" : "")}
            title={`Day ${i + 1} (${d.date}): ${covered ? "car available" : "no rental"}`}
          />
        );
      })}
    </div>
  );
}

/** Parse a nights draft: only a whole integer within [min, max] is
 *  accepted ("2.5", "", "abc", out-of-range → null, i.e. revert). */
export function parseNightsDraft(draft: string, min: number, max: number): number | null {
  const t = draft.trim();
  if (!/^-?\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** Nights number input, held in local draft state so keystrokes don't push
 *  intermediate values (e.g. the "1" while typing "10") through the store.
 *  Commits on blur and on Enter; Escape reverts to the derived value. The
 *  parent keys this component on the derived stay so an externally-changed
 *  value (undo, another edit shifting this stay) is picked up fresh. */
function NightsInput({
  nights,
  min,
  max,
  disabled,
  title,
  ariaLabel,
  onCommit,
}: {
  nights: number;
  min: number;
  max: number;
  disabled: boolean;
  title: string | undefined;
  ariaLabel: string;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(nights));

  function commit() {
    const n = parseNightsDraft(draft, min, max);
    if (n !== null && n !== nights) onCommit(n);
    else setDraft(String(nights));
  }

  return (
    <input
      type="number"
      className="tnum"
      min={min}
      max={max}
      disabled={disabled}
      value={draft}
      aria-label={ariaLabel}
      title={title}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setDraft(String(nights));
          e.currentTarget.blur();
        }
      }}
    />
  );
}

/** Horizontal coverage row: one entry per stay, sized by nights, with
 *  ink-on-surface and hairline rules matching the timetable theme.
 *  Neutral styling ensures the hotel bar is never mistaken for an error. */
function CoverageBar({ stays, places, days }: { stays: Stay[]; places: Place[]; days: number }) {
  const nameOf = (id: string) => places.find((p) => p.id === id)?.name ?? id;
  return (
    <div className="stays-coverage" role="img" aria-label="Stays coverage across the trip days">
      {stays.map((s, i) => (
        <div
          key={`${s.checkInDayIdx}-${s.hotelId}`}
          className="stays-coverage-seg"
          style={{ flexGrow: s.nights } as CSSProperties}
          title={`Day ${s.checkInDayIdx + 1}: check in at ${nameOf(s.hotelId)} for ${s.nights} night${s.nights === 1 ? "" : "s"}`}
        >
          {i > 0 && <span className="checkin-mark" title={`Check-in: day ${s.checkInDayIdx + 1}`} />}
          <span className="seg-label">{nameOf(s.hotelId)}</span>
          <span className="seg-nights tnum">{s.nights}n</span>
        </div>
      ))}
      {days === 0 && <span className="hint">No days</span>}
    </div>
  );
}
