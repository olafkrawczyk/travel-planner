import { useEffect, useState } from "react";
import { openingHoursState, windowsForDate, type Mode, type Place } from "@app/domain";
import { useStore } from "../../store";
import { navigateUrl } from "../../phone/peek";
import { isVisited } from "../../visited";
import { baseUsage, removePlaceFromTrip } from "../../places";
import { togglePinnedOrder } from "../DaySettings";
import { unscheduledCopy } from "../UnscheduledTray";
import { ActionSheet } from "./ActionSheet";

/** One-line opening-hours summary for a place on a given date (the stop's
 *  day). With no date (e.g. an unscheduled place on an unplanned day) it
 *  falls back to what is on record. */
export function hoursSummary(place: Place, date: string | undefined): string {
  const state = openingHoursState(place);
  if (!date) return state === "has_hours" ? "Hours vary by day" : state === "always_open" ? "Open all day" : "Hours not set";
  const windows = windowsForDate(place, date);
  if (!windows) return state === "always_open" ? "Open all day" : "Hours not set";
  // A closed day is encoded as a window that ends before it starts (stored
  // windows never do — TimeWindowSchema clamps them to 23:59).
  if (windows.every((w) => w.end < w.start)) return "Closed that day";
  return "Open " + windows.map((w) => `${w.start}–${w.end}`).join(", ");
}

function categoryLabel(category: string): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

function ChevronRightIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

function NavigateIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="3 11 22 2 13 21 11 13 3 11" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 12l5 5L20 6" />
    </svg>
  );
}

/**
 * Stop details sheet (phone): name, time, category, opening hours, notes and
 * the per-stop actions — Navigate, Done/Undo done, Move to day, Pin/unpin,
 * Edit place, Remove from trip. All go through the same store actions the
 * desktop timeline uses. `dayIndex` is the day the stop is scheduled on, or
 * null for an unscheduled place (`fallbackDate` then dates the hours line).
 */
export function StopDetails({
  placeId,
  dayIndex,
  fallbackDate,
  onClose,
  onEditPlace,
}: {
  placeId: string | null;
  dayIndex: number | null;
  fallbackDate?: string;
  onClose: () => void;
  onEditPlace: (placeId: string) => void;
}) {
  const trip = useStore((s) => s.currentTrip);
  const itinerary = useStore((s) => s.itinerary);
  const mutateTrip = useStore((s) => s.mutateTrip);
  const toggleVisited = useStore((s) => s.toggleVisited);
  const setToast = useStore((s) => s.setToast);
  const [moveOpen, setMoveOpen] = useState(false);

  useEffect(() => setMoveOpen(false), [placeId]);

  const place = placeId && trip ? trip.places.find((p) => p.id === placeId) : undefined;
  if (!trip || !place) return null;

  const day = dayIndex !== null ? trip.days[dayIndex] : undefined;
  const plan = day ? itinerary?.days.find((d) => d.dayId === day.id) : undefined;
  const stopIndex = plan ? plan.stops.findIndex((s) => s.placeId === place.id) : -1;
  const stop = stopIndex >= 0 ? plan!.stops[stopIndex] : undefined;
  const legIn = stopIndex >= 0 ? plan!.legs[stopIndex] : undefined;
  const unscheduled = itinerary?.unscheduled.find((u) => u.placeId === place.id);
  const mode: Mode = legIn?.mode ?? (trip.settings.carOnly ? "car" : "transit");
  const visited = isVisited(trip, place.id);
  const pinned = day?.pinnedOrder?.includes(place.id) ?? false;
  const id = place.id;

  function moveTo(dayId: string) {
    mutateTrip(() => {}, { type: "dragToDay", placeId: id, dayId });
    onClose();
  }

  function remove() {
    // Same guard + copy as PlaceEditor's delete: never remove a day's base.
    const usage = baseUsage(trip!, id);
    if (usage) {
      setToast(
        `Can't delete "${place!.name}" — it's the hotel for day ${usage.dayIndex + 1}. ` +
          "Assign a different hotel in the Stays panel first.",
      );
      return;
    }
    mutateTrip((draft) => removePlaceFromTrip(draft, id));
    onClose();
  }

  return (
    <ActionSheet open onClose={onClose} title={place.name}>
      <div className="stop-details">
        <div className="stop-details-meta">
          {stop && day && (
            <span className="tnum">
              Day {dayIndex! + 1} · {stop.arrive}–{stop.depart}
            </span>
          )}
          {!stop && unscheduled && (
            <span className="stop-details-unscheduled">
              Not scheduled: {unscheduledCopy(unscheduled.reason, unscheduled.explanation).why}
            </span>
          )}
          <span>{categoryLabel(place.category)}</span>
          <span className="tnum">{hoursSummary(place, day?.date ?? fallbackDate)}</span>
          {place.notes && <p className="stop-details-notes">{place.notes}</p>}
        </div>
        <div className="stop-details-actions">
          <a className="stop-details-btn primary" href={navigateUrl(place, mode)} target="_blank" rel="noopener">
            <NavigateIcon />
            Navigate
          </a>
          <button
            type="button"
            className={"stop-details-btn" + (visited ? " done" : "")}
            aria-pressed={visited}
            onClick={() => toggleVisited(id)}
          >
            <CheckIcon />
            {visited ? "Undo done" : "Done"}
          </button>
        </div>
      </div>
      <button type="button" className="action-sheet-item" aria-expanded={moveOpen} onClick={() => setMoveOpen(!moveOpen)}>
        Move to day
        <ChevronRightIcon />
      </button>
      {moveOpen && (
        <div className="stop-details-days" role="group" aria-label="Move to day">
          {trip.days.map((d, i) =>
            i === dayIndex ? null : (
              <button
                key={d.id}
                type="button"
                className="action-sheet-item"
                disabled={d.locked ?? false}
                onClick={() => moveTo(d.id)}
              >
                <span>
                  Day {i + 1} <span className="stop-details-date">{d.date}</span>
                </span>
                {d.locked && <span className="stop-details-date">Locked</span>}
              </button>
            ),
          )}
        </div>
      )}
      {stop && day && (
        <button
          type="button"
          className="action-sheet-item"
          aria-pressed={pinned}
          onClick={() =>
            mutateTrip((draft) => {
              togglePinnedOrder(draft.days[dayIndex!]!, id);
            })
          }
        >
          {pinned ? "Unpin position" : "Pin position"}
        </button>
      )}
      <button
        type="button"
        className="action-sheet-item"
        onClick={() => {
          onClose();
          onEditPlace(id);
        }}
      >
        Edit place
        <ChevronRightIcon />
      </button>
      <button type="button" className="action-sheet-item danger" onClick={remove}>
        Remove from trip
      </button>
    </ActionSheet>
  );
}
