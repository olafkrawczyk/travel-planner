import { useState } from "react";
import type { Place, TravelOverride } from "@app/domain";
import { useStore } from "../store";
import { upsertTravelOverride } from "../travelOverrides";
import { DebouncedInput } from "./DebouncedInput";

/** Validate a committed day start/end time draft: returns the new "HH:MM"
 *  value, or null when it's empty/malformed or unchanged (no mutation, so no
 *  undo entry and no re-solve). */
export function nextDayTime(raw: string, current: string): string | null {
  if (!/^\d{2}:\d{2}$/.test(raw)) return null;
  return raw === current ? null : raw;
}

/** Build a Google Maps directions link between two places. */
export function gmapsLink(from: Place | undefined, to: Place | undefined, mode: string): string {
  if (!from || !to) return "#";
  const url = new URL("https://www.google.com/maps/dir/");
  url.searchParams.set("api", "1");
  url.searchParams.set("origin", `${from.lat},${from.lng}`);
  url.searchParams.set("destination", `${to.lat},${to.lng}`);

  let gmode = "transit";
  if (mode === "walk") gmode = "walking";
  if (mode === "car") gmode = "driving";

  url.searchParams.set("travelmode", gmode);
  return url.toString();
}

/** Pin/unpin a place's relative position on a day (mutates the draft day):
 *  shared by the desktop PinToggle and the phone stop details sheet. */
export function togglePinnedOrder(day: { pinnedOrder?: string[] }, placeId: string): void {
  const list = new Set(day.pinnedOrder ?? []);
  if (list.has(placeId)) list.delete(placeId);
  else list.add(placeId);
  day.pinnedOrder = list.size > 0 ? [...list] : undefined;
}

/** Day settings: start/end times, fixed start/end locations (intercity
 *  transfer days), and manual travel overrides; bases are read-only info
 *  (stays panel is the source of truth). */
export function DaySettings({ dayIndex }: { dayIndex: number }) {
  const trip = useStore((s) => s.currentTrip)!;
  const mutateTrip = useStore((s) => s.mutateTrip);
  const day = trip.days[dayIndex]!;
  const baseStart = trip.places.find((p) => p.id === day.baseStartId);
  const baseEnd = trip.places.find((p) => p.id === day.baseEndId);
  return (
    <div className="day-settings">
      <label>
        Start
        <DebouncedInput
          type="time"
          value={day.start}
          onCommit={(v) => {
            const next = nextDayTime(v, day.start);
            if (next !== null)
              mutateTrip((draft) => {
                draft.days[dayIndex]!.start = next;
              });
          }}
        />
      </label>
      <label>
        End
        <DebouncedInput
          type="time"
          value={day.end}
          onCommit={(v) => {
            const next = nextDayTime(v, day.end);
            if (next !== null)
              mutateTrip((draft) => {
                draft.days[dayIndex]!.end = next;
              });
          }}
        />
      </label>
      <DayLocationFields dayIndex={dayIndex} />
      <TravelOverrideForm />
      <p className="hint day-bases-info">
        Base: {baseStart?.name ?? "?"}
        {baseEnd && baseEnd.id !== baseStart?.id ? ` → ${baseEnd.name}` : ""}
        {" · edit in Stays"}
      </p>
    </div>
  );
}

/**
 * Per-day fixed start/end location pickers (intercity transfer days): a day
 * defaults to starting/ending at its base hotel, but either bound can be
 * pinned to any place — e.g. an airport, a rail terminus, or the previous
 * city's hotel — so a long-haul travel day can be declared explicitly
 * instead of left to the solver's distance heuristic.
 */
export function DayLocationFields({ dayIndex }: { dayIndex: number }) {
  const trip = useStore((s) => s.currentTrip)!;
  const mutateTrip = useStore((s) => s.mutateTrip);
  const day = trip.days[dayIndex]!;
  const options: { value: string; label: string }[] = [
    { value: "base", label: "Base" },
    ...trip.places.map((p) => ({ value: p.id, label: p.name })),
  ];
  return (
    <>
      <label>
        Starts from
        <select
          value={day.startLocation}
          aria-label="Start location"
          title="Where this day starts: the base hotel, or a fixed place (e.g. an airport or station) for an intercity transfer day"
          onChange={(e) =>
            mutateTrip((draft) => {
              draft.days[dayIndex]!.startLocation = e.target.value;
            })
          }
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Ends at
        <select
          value={day.endLocation}
          aria-label="End location"
          title="Where this day ends: the base hotel, or a fixed place (e.g. an airport or station) for an intercity transfer day"
          onChange={(e) =>
            mutateTrip((draft) => {
              draft.days[dayIndex]!.endLocation = e.target.value;
            })
          }
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

/**
 * Affordance to add a manual travel-time override between any two places
 * in the trip (intercity transfers): allows declaring explicit duration for
 * long-haul connections (e.g. airport to airport, or hotel to hotel) so the
 * solver respects them without heuristic breakdown.
 */
function TravelOverrideForm() {
  const trip = useStore((s) => s.currentTrip)!;
  const mutateTrip = useStore((s) => s.mutateTrip);
  const places = trip.places;

  const [fromId, setFromId] = useState(places[0]?.id ?? "");
  const [toId, setToId] = useState(places[1]?.id ?? places[0]?.id ?? "");
  const [minutes, setMinutes] = useState("120");
  const [symmetric, setSymmetric] = useState(true);

  if (places.length < 2) return null;

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!fromId || !toId || fromId === toId) return;
    const mins = Math.max(0, Math.round(Number(minutes)) || 0);
    mutateTrip(
      (draft) => {
        const ov: TravelOverride = {
          fromId,
          toId,
          minutes: mins,
          symmetric,
        };
        draft.travelOverrides = upsertTravelOverride(draft.travelOverrides, ov);
      },
      { type: "full" },
    );
  }

  return (
    <form className="day-override-form" onSubmit={handleSubmit}>
      <span className="override-form-title hint">Add travel override:</span>
      <label>
        From
        <select
          value={fromId}
          aria-label="Override from place"
          onChange={(e) => setFromId(e.target.value)}
        >
          {places.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        To
        <select
          value={toId}
          aria-label="Override to place"
          onChange={(e) => setToId(e.target.value)}
        >
          {places.map((p) => (
            <option key={p.id} value={p.id} disabled={p.id === fromId}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Minutes
        <input
          type="number"
          min={0}
          max={1440}
          value={minutes}
          aria-label="Override duration in minutes"
          onChange={(e) => setMinutes(e.target.value)}
        />
      </label>
      <label className="override-symmetric-label">
        <input
          type="checkbox"
          checked={symmetric}
          aria-label="Symmetric override"
          onChange={(e) => setSymmetric(e.target.checked)}
        />
        Both directions
      </label>
      <button
        type="submit"
        className="btn-add-override"
        disabled={!fromId || !toId || fromId === toId}
      >
        Set override
      </button>
    </form>
  );
}
