import { useCallback, useId, useMemo, useState, type FormEvent } from "react";
import type { Category, Place, TimeWindow, WeeklyPattern } from "@app/domain";
import { newPlaceId } from "@app/domain";
import { appointmentStart, useStore } from "../store";
import { baseUsage, clearDanglingDayLocations, normalizePlace, removePlaceFromTrip } from "../places";
import {
  OpeningHoursEditor,
  buildOpeningHoursFields,
  deriveOpeningHoursLocalState,
  type OpeningHoursFields,
  type OpeningHoursLocalState,
} from "./OpeningHoursEditor";
import { OpeningHoursOsmReview } from "./OpeningHoursOsmReview";
import { PhonePage } from "./phone/PhonePage";
import { useIsPhone } from "../phone/layout";

const CATEGORIES: Category[] = [
  "museum",
  "viewpoint",
  "cafe",
  "restaurant",
  "shop",
  "park",
  "temple",
  "hotel",
  "other",
];

/**
 * Sorted, de-duplicated region names to offer in the "existing regions"
 * picker (task 4.3): `existing` is every non-empty `Place.region` already
 * present in the trip, `current` is folded in too so the place being edited
 * never loses its own value from the list (e.g. a region nobody else has
 * used yet). Matching an *existing* string exactly is what makes places
 * group together in the solver (see `packages/solver/src/cluster.ts`), so a
 * picker over what's already there beats a free-text box that's one typo
 * away from silently creating a new, unshared region.
 */
export function collectRegionOptions(existing: readonly string[], current?: string): string[] {
  const set = new Set(existing.filter((r) => r.length > 0));
  if (current) set.add(current);
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

/**
 * Best-effort "does this look auto-assigned?" signal for the UI, purely
 * cosmetic. `Place` carries no persisted provenance flag distinguishing an
 * auto-derived region from a user-typed one, and adding one is out of scope
 * here (would touch the domain schema and `clustering.ts`, which task 4.3
 * doesn't own) — so this instead recognizes the exact naming convention
 * `applyAutoCluster` uses for freshly-clustered districts ("District 1",
 * "District 2", ...; see `apps/web/src/clustering.ts`). It degrades safely:
 * editing the text at all makes it read as custom immediately, which is the
 * right direction to be wrong in. The only false positive is a user
 * deliberately naming their own region "District N" in that exact form —
 * cosmetic only, since auto-clustering's real "already set?" check is just
 * "does this place have a non-empty region", not this heuristic.
 */
export function isAutoRegionName(region: string): boolean {
  return /^District \d+$/.test(region);
}

export { clearDanglingDayLocations };

/**
 * Parse a lat/lng text draft on Save. Lat/lng inputs keep the raw string
 * while editing (so "" and "-" are typeable); anything non-numeric, empty,
 * or outside [-limit, limit] falls back to the original coordinate rather
 * than silently becoming 0 (which used to drop the place at 0,0).
 */
export function parseCoordDraft(draft: string, limit: number, fallback: number): number {
  const t = draft.trim();
  if (t === "") return fallback;
  const n = Number(t);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : fallback;
}

/** Parse the dwell-minutes text draft on Save: a finite number is rounded
 *  and clamped to [0, 1440]; empty/invalid input keeps `fallback`. */
export function parseDwellDraft(draft: string, fallback: number): number {
  const t = draft.trim();
  const n = t === "" ? NaN : Number(t);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1440, Math.round(n)));
}

/**
 * Opening-hours fields to persist on Save. `edited` is the editor's local
 * opening-hours state, or null if the user never touched it — in which case
 * the place's *current* (store) fields are kept verbatim. That matters
 * because `addPlace` prefills hours from OSM in the background: an editor
 * opened right after a search add snapshots "unknown", and saving that
 * snapshot would wipe the hours that landed meanwhile.
 */
export function openingHoursOnSave(
  edited: OpeningHoursLocalState | null,
  current: Place | undefined,
): OpeningHoursFields {
  if (edited) return buildOpeningHoursFields(edited);
  if (!current) return {};
  const fields: OpeningHoursFields = {};
  if (current.openingHoursWeekly !== undefined) fields.openingHoursWeekly = current.openingHoursWeekly;
  if (current.openingHoursClosedDates !== undefined) fields.openingHoursClosedDates = current.openingHoursClosedDates;
  if (current.openingHours !== undefined) fields.openingHours = current.openingHours;
  if (current.openingHoursAlwaysOpen !== undefined) fields.openingHoursAlwaysOpen = current.openingHoursAlwaysOpen;
  return fields;
}

/** Place editor: create (from map click) or edit (task 7.4). A modal on
 *  desktop/iPad, a full-screen page on phones. Gated on `editingPlaceId` so a
 *  closed editor never subscribes to `currentTrip`. */
export function PlaceEditor() {
  const editingPlaceId = useStore((s) => s.editingPlaceId);
  if (editingPlaceId === null) return null;
  return <PlaceEditorModal editingPlaceId={editingPlaceId} />;
}

function PlaceEditorModal({ editingPlaceId }: { editingPlaceId: string }) {
  const trip = useStore((s) => s.currentTrip);
  const pendingCoords = useStore((s) => s.pendingCoords);
  const openPlaceEditor = useStore((s) => s.openPlaceEditor);
  const mutateTrip = useStore((s) => s.mutateTrip);
  const setToast = useStore((s) => s.setToast);
  const isPhone = useIsPhone();

  const existingRegions = useMemo(
    () => collectRegionOptions((trip?.places ?? []).map((p) => p.region ?? "")),
    [trip?.places],
  );

  const existing = trip?.places.find((p) => p.id === editingPlaceId);
  const isNew = !existing && editingPlaceId === "new" && pendingCoords !== null;
  if (!trip || (!existing && !isNew)) return null;

  return (
    <PlaceEditorInner
      key={existing?.id ?? "new"}
      variant={isPhone ? "page" : "modal"}
      place={existing}
      coords={existing ? { lat: existing.lat, lng: existing.lng } : pendingCoords!}
      days={trip.days}
      timezone={trip.timezone}
      existingRegions={existingRegions}
      onClose={() => openPlaceEditor(null)}
      onSave={(p) => {
        const normalized = normalizePlace(p);
        if (existing) {
          mutateTrip((draft) => {
            const idx = draft.places.findIndex((x) => x.id === normalized.id);
            if (idx >= 0) draft.places[idx] = normalized;
          }, { type: "dwellChange", placeId: normalized.id });
        } else {
          mutateTrip((draft) => {
            draft.places.push(normalized);
          });
        }
        openPlaceEditor(null);
      }}
      onDelete={
        existing
          ? () => {
              const id = existing.id;
              // Check BEFORE mutating anything: a place still serving as a
              // day's base must never be deleted (see places.ts's baseUsage
              // doc for the cascading corruption a dangling base causes).
              const usage = baseUsage(trip, id);
              if (usage) {
                setToast(
                  `Can't delete "${existing.name}" — it's the hotel for day ${usage.dayIndex + 1}. ` +
                    "Assign a different hotel in the Stays panel first.",
                );
                return;
              }
              mutateTrip((draft) => removePlaceFromTrip(draft, id));
              openPlaceEditor(null);
            }
          : undefined
      }
    />
  );
}

function PlaceEditorInner(props: {
  variant: "modal" | "page";
  place?: Place;
  coords: { lat: number; lng: number };
  days: { id: string; date: string }[];
  timezone: string;
  existingRegions: string[];
  onClose(): void;
  onSave(place: Place): void;
  onDelete?(): void;
}) {
  const { variant, place, coords, days, timezone, existingRegions, onClose, onSave, onDelete } = props;
  const [name, setName] = useState(place?.name ?? "");
  const [category, setCategory] = useState<Category>(place?.category ?? "other");
  const [dwell, setDwell] = useState(String(place?.dwellMin ?? 60));
  const [priority, setPriority] = useState<1 | 2 | 3>(place?.priority ?? 2);
  const [appointmentDay, setAppointmentDay] = useState(place?.appointment?.dayId ?? "");
  const [appointmentTime, setAppointmentTime] = useState(place?.appointment?.start ?? "14:00");
  // null until the user edits opening hours: until then the editor shows
  // (and Save keeps) the place's live fields, so a background OSM prefill
  // landing while the editor is open is displayed and not overwritten.
  const [ohEdit, setOhState] = useState<OpeningHoursLocalState | null>(null);
  const derivedOhState = useMemo(() => deriveOpeningHoursLocalState(place), [place]);
  const ohState = ohEdit ?? derivedOhState;
  const currentForDiff = useMemo(
    () => ({ weekly: ohState.weekly, closedDates: ohState.closedDates, openingHours: ohState.openingHours }),
    [ohState.weekly, ohState.closedDates, ohState.openingHours],
  );
  const handleApplyOsm = useCallback(
    ({ weekly, closedDates, openingHours }: { weekly: WeeklyPattern; closedDates: string[]; openingHours: Record<string, TimeWindow[]> }) =>
      setOhState({ mode: "has_hours", weekly, closedDates, openingHours }),
    [],
  );
  const [region, setRegion] = useState(place?.region ?? "");
  // Whether the region control is in "type a brand-new name" mode (picked
  // "＋ New region…") rather than picking an existing one. See the Region
  // field below for the auto-vs-manual legibility this whole block exists
  // for (task 4.3).
  const [addingRegion, setAddingRegion] = useState(false);
  const regionOptions = useMemo(
    () => collectRegionOptions(existingRegions, addingRegion ? undefined : region),
    [existingRegions, addingRegion, region],
  );
  const [notes, setNotes] = useState(place?.notes ?? "");
  // Text drafts (not numbers) so a cleared field or a lone "-" survive
  // while typing; parsed and validated in save().
  const [lat, setLat] = useState(String(coords.lat));
  const [lng, setLng] = useState(String(coords.lng));
  const flags = useStore((s) => s.flags);
  // Hotels are sleep bases the solver never schedules as a stop — dwell,
  // priority, appointment and opening-hours controls are meaningless for
  // one (see places.ts's normalizePlace), so hide them the moment the
  // checkbox is toggled, not just after save.
  const isHotel = category === "hotel";
  const formId = useId();

  function save() {
    if (!name.trim()) return;
    // Cleared/invalid/out-of-range drafts fall back to the original
    // coordinates so invalid numbers never reach the solver.
    const safeLat = parseCoordDraft(lat, 90, coords.lat);
    const safeLng = parseCoordDraft(lng, 180, coords.lng);
    onSave(
      normalizePlace({
        id: place?.id ?? newPlaceId(),
        name: name.trim(),
        lat: safeLat,
        lng: safeLng,
        category,
        dwellMin: parseDwellDraft(dwell, place?.dwellMin ?? 60),
        priority,
        appointment:
          appointmentDay && appointmentTime
            ? { dayId: appointmentDay, start: appointmentStart(appointmentTime) }
            : undefined,
        ...openingHoursOnSave(ohEdit, place),
        region: region || undefined,
        notes: notes || undefined,
        osmId: place?.osmId,
      }),
    );
  }

  const nameField = (
    <label>
      Name
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        required
        autoFocus={variant === "modal" || !place}
      />
    </label>
  );
  const categorySelect = (
    <label>
      Category
      <select value={category} onChange={(e) => setCategory(e.target.value as Category)}>
        {CATEGORIES.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
      </select>
    </label>
  );
  const dwellField = !isHotel && (
    <label>
      Dwell (min)
      <input type="number" min={0} max={1440} value={dwell} onChange={(e) => setDwell(e.target.value)} />
    </label>
  );
  const hotelHint = isHotel && (
    <p className="hint" role="note">
      A hotel is a sleep base assigned in the Stays panel, not a stop the planner
      schedules — dwell time, priority, appointments and opening hours don't apply.
    </p>
  );
  const priorityField = (
    <label>
      Priority
      <select value={priority} onChange={(e) => setPriority(Number(e.target.value) as 1 | 2 | 3)}>
        <option value={1}>Must</option>
        <option value={2}>Want</option>
        <option value={3}>Nice to have</option>
      </select>
    </label>
  );
  const appointmentFields = (
    <>
      <label>
        Appointment
        <select value={appointmentDay} onChange={(e) => setAppointmentDay(e.target.value)}>
          <option value="">(none)</option>
          {days.map((d, i) => (
            <option key={d.id} value={d.id}>
              Day {i + 1} ({d.date})
            </option>
          ))}
        </select>
      </label>
      <label>
        At
        <input
          type="time"
          value={appointmentTime}
          onChange={(e) => setAppointmentTime(e.target.value)}
          disabled={!appointmentDay}
        />
      </label>
    </>
  );
  const openingHoursFields = !isHotel && (
    <>
      <OpeningHoursEditor state={ohState} onChange={setOhState} days={days} timezone={timezone} />
      {place?.osmId && (
        <OpeningHoursOsmReview
          osmId={place.osmId}
          days={days}
          timezone={timezone}
          overpassBaseUrl={flags.overpassBaseUrl}
          current={currentForDiff}
          onApply={handleApplyOsm}
        />
      )}
    </>
  );
  const latLngRow = (
    <div className="row">
      <label>
        Lat
        <input type="number" step="0.000001" value={lat} onChange={(e) => setLat(e.target.value)} />
      </label>
      <label>
        Lng
        <input type="number" step="0.000001" value={lng} onChange={(e) => setLng(e.target.value)} />
      </label>
    </div>
  );
  /* Visibility decision: keep this control visible under `routeFirst`
     (nearly every user, since `solverStrategy` only lives in the
     hidden DevPanel behind Ctrl/Cmd+Shift+D) rather than hiding it.
     Region data a user enters under routeFirst is not lost or wasted
     — it's exactly what clusterFirst reads the moment someone flips
     the DevPanel switch — so hiding the field would make that data
     invisible and effectively unrecoverable to set up in advance.
     Instead the "only affects grouping under Cluster-first" hint
     below (rendered whenever solverStrategy !== "clusterFirst")
     explains why setting it appears to do nothing today, which is
     what actually addresses the "control that does nothing" risk. */
  const regionField = !isHotel && (
    <label>
      Region
      {addingRegion ? (
        <div className="row">
          <input
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            placeholder="e.g. Shinjuku"
            autoFocus
          />
          <button
            type="button"
            onClick={() => {
              setAddingRegion(false);
              setRegion(place?.region ?? "");
            }}
          >
            Choose existing
          </button>
        </div>
      ) : (
        <select
          value={region}
          onChange={(e) => {
            if (e.target.value === "__new__") {
              setAddingRegion(true);
              setRegion("");
            } else {
              setRegion(e.target.value);
            }
          }}
        >
          <option value="">(none — auto-assign)</option>
          {regionOptions.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
          <option value="__new__">＋ New region…</option>
        </select>
      )}
      {region ? (
        <span
          className={"badge" + (isAutoRegionName(region) ? " badge-info" : "")}
          title={
            isAutoRegionName(region)
              ? "Named by auto-clustering. Pick a different region, or clear it back to “(none)” so auto-clustering can redo it."
              : "Set manually — auto-clustering will never overwrite this."
          }
        >
          {isAutoRegionName(region) ? "Auto-assigned" : "Custom"}
        </span>
      ) : (
        <p className="hint" role="note">
          Empty — the next Cluster-first solve will assign this to a district automatically.
        </p>
      )}
      {flags.solverStrategy !== "clusterFirst" && (
        <p className="hint" role="note">
          Region only affects itinerary grouping when the Cluster-first solver strategy is
          enabled (dev panel, Ctrl/Cmd+Shift+D) — with routeFirst it's kept but has no effect.
        </p>
      )}
    </label>
  );
  const notesField = (
    <label>
      Notes
      <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
    </label>
  );
  const hotelCheckboxRow = (
    <div className="row">
      <label>
        <input
          type="checkbox"
          checked={isHotel}
          onChange={(e) => setCategory(e.target.checked ? "hotel" : "other")}
        />
        This is a hotel
      </label>
      <small className="hint">Hotels can be assigned in the Stays panel.</small>
    </div>
  );
  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    save();
  }

  if (variant === "page") {
    return (
      <PhonePage
        title={place ? "Edit place" : "New place"}
        onBack={onClose}
        action={{ label: "Save", form: formId }}
      >
        <form id={formId} className="place-page-form" onSubmit={handleSubmit}>
          {nameField}
          <div className="row">
            {categorySelect}
            {dwellField}
          </div>
          {hotelHint}
          {!isHotel && (
            <>
              {priorityField}
              <div className="row">{appointmentFields}</div>
            </>
          )}
          {openingHoursFields}
          {notesField}
          {hotelCheckboxRow}
          <details className="place-page-advanced">
            <summary>Advanced</summary>
            {latLngRow}
            {regionField}
          </details>
          {onDelete && (
            <button type="button" className="danger place-page-delete" onClick={onDelete}>
              Delete place
            </button>
          )}
        </form>
      </PhonePage>
    );
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="modal card" onSubmit={handleSubmit}>
        <h2>{place ? "Edit place" : "New place"}</h2>
        {nameField}
        <div className="row">
          {categorySelect}
          {dwellField}
        </div>
        {hotelHint}
        {!isHotel && (
          <div className="row">
            {priorityField}
            {appointmentFields}
          </div>
        )}
        {openingHoursFields}
        {latLngRow}
        {regionField}
        {notesField}
        {hotelCheckboxRow}
        <div className="row end">
          {onDelete && (
            <button type="button" className="danger" onClick={onDelete}>
              Delete
            </button>
          )}
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit">Save</button>
        </div>
      </form>
    </div>
  );
}
