import { memo, useCallback, useState, type CSSProperties } from "react";
import type { Place } from "@app/domain";
import { useStore, dayColor } from "../../store";
import { gmapsLink } from "../DaySettings";
import { unscheduledCopy } from "../UnscheduledTray";
import { ActionSheet } from "./ActionSheet";
import { StopDetails } from "./StopDetails";

function MoreIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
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

function ChevronDownIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 4h6v6" />
      <path d="M20 4l-9 9" />
      <path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="9" rx="1.5" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

function VisitedCircle({ checked }: { checked: boolean }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9.5" fill={checked ? "currentColor" : "none"} />
      {checked && <path d="M7.5 12.5l3 3 6-6.5" stroke="var(--bg-surface)" strokeWidth="2.25" />}
    </svg>
  );
}

type Selected = { placeId: string; dayIndex: number | null } | null;

/**
 * The phone sheet body for one day: a header with the day ⋯ menu (lock,
 * show/hide on map, day settings), the day's stops with visited circles and
 * leg rows, and a collapsible "Not scheduled" section. Tapping a stop or an
 * unscheduled place opens its details sheet.
 */
export const PhoneDayList = memo(function PhoneDayList({
  dayIndex,
  nextStopIndex,
  placeById,
  visitedSet,
  onOpenDaySettings,
  onEditPlace,
}: {
  dayIndex: number;
  nextStopIndex: number;
  placeById: ReadonlyMap<string, Place>;
  visitedSet: ReadonlySet<string>;
  onOpenDaySettings: (dayIndex: number) => void;
  onEditPlace: (placeId: string) => void;
}) {
  const day = useStore((s) => s.currentTrip?.days[dayIndex]);
  const itinerary = useStore((s) => s.itinerary);
  const hidden = useStore((s) => {
    const d = s.currentTrip?.days[dayIndex];
    return d ? s.hiddenDays.has(d.id) : false;
  });
  const mutateTrip = useStore((s) => s.mutateTrip);
  const toggleVisited = useStore((s) => s.toggleVisited);
  const toggleDayHidden = useStore((s) => s.toggleDayHidden);
  const [menuOpen, setMenuOpen] = useState(false);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const [selected, setSelected] = useState<Selected>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closeSelected = useCallback(() => setSelected(null), []);

  if (!day) return null;
  const plan = itinerary?.days.find((d) => d.dayId === day.id);
  const locked = day.locked ?? false;
  const color = dayColor(dayIndex);
  const unscheduled = (itinerary?.unscheduled ?? []).filter((u) => placeById.has(u.placeId));

  function closeMenuThen(fn: () => void) {
    return () => {
      setMenuOpen(false);
      fn();
    };
  }

  return (
    <div className="phone-daylist" style={{ "--day-color": color } as CSSProperties}>
      <div className="phone-day-header">
        <div className="phone-day-title">
          <span className="phone-day-name">
            Day {dayIndex + 1} <span className="phone-day-date">{day.date}</span>
            {locked && (
              <span className="phone-day-locked" title="Day locked" aria-label="Locked">
                <LockIcon />
              </span>
            )}
          </span>
          <span className="phone-day-times tnum">
            {day.start}–{day.end}
          </span>
        </div>
        <button
          type="button"
          className="phone-icon-btn"
          onClick={() => setMenuOpen(true)}
          aria-label={`Day ${dayIndex + 1} menu`}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
        >
          <MoreIcon />
        </button>
      </div>

      {!plan || plan.stops.length === 0 ? (
        <p className="phone-day-empty hint">{itinerary ? "Nothing scheduled on this day." : "Not planned yet."}</p>
      ) : (
        <ol className="phone-stops">
          {plan.stops.map((stop, i) => {
            const place = placeById.get(stop.placeId);
            // Removed since the last solve: drop the row (numbers stay i + 1,
            // matching the map's markers until the next regenerate).
            if (!place) return null;
            const name = place.name;
            const done = visitedSet.has(stop.placeId);
            const leg = i > 0 ? plan.legs[i] : undefined;
            const legFrom = leg && placeById.get(leg.fromId);
            return (
              <li key={stop.placeId} className="phone-stop-group">
                {leg && legFrom && (
                  <div className="phone-leg">
                    <span className="tnum">
                      {Math.round(leg.minutes)} min {leg.mode}
                    </span>
                    <a
                      className="phone-leg-link"
                      href={gmapsLink(legFrom, place, leg.mode)}
                      target="_blank"
                      rel="noopener"
                      aria-label={`Directions to ${name} in Google Maps`}
                    >
                      <ExternalLinkIcon />
                    </a>
                  </div>
                )}
                <div className={"phone-stop" + (done ? " done" : "") + (i === nextStopIndex ? " next" : "")}>
                  <button
                    type="button"
                    className="phone-stop-check"
                    role="checkbox"
                    aria-checked={done}
                    aria-label={`Mark ${name} visited`}
                    onClick={() => toggleVisited(stop.placeId)}
                  >
                    <VisitedCircle checked={done} />
                  </button>
                  <button
                    type="button"
                    className="phone-stop-main"
                    onClick={() => setSelected({ placeId: stop.placeId, dayIndex })}
                  >
                    <span className="phone-stop-marker" aria-hidden="true">
                      {i + 1}
                    </span>
                    <span className="phone-stop-name">{name}</span>
                    <span className="phone-stop-time tnum">{stop.arrive}</span>
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {unscheduled.length > 0 && (
        <section className="phone-unscheduled">
          <button
            type="button"
            className="phone-unscheduled-toggle"
            aria-expanded={unscheduledOpen}
            onClick={() => setUnscheduledOpen(!unscheduledOpen)}
          >
            Not scheduled ({unscheduled.length})
            {unscheduledOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
          </button>
          {unscheduledOpen && (
            <ul className="phone-unscheduled-list">
              {unscheduled.map((u) => (
                <li key={u.placeId}>
                  <button
                    type="button"
                    className="phone-unscheduled-item"
                    onClick={() => setSelected({ placeId: u.placeId, dayIndex: null })}
                  >
                    <span className="phone-stop-name">{placeById.get(u.placeId)!.name}</span>
                    <span className="phone-unscheduled-why">{unscheduledCopy(u.reason, u.explanation).why}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <ActionSheet open={menuOpen} onClose={closeMenu} title={`Day ${dayIndex + 1} · ${day.date}`}>
        {menuOpen && (
          <>
            <button
              type="button"
              className="action-sheet-item"
              onClick={closeMenuThen(() =>
                mutateTrip((draft) => {
                  draft.days[dayIndex]!.locked = !locked;
                }),
              )}
            >
              {locked ? "Unlock day" : "Lock day"}
            </button>
            <button type="button" className="action-sheet-item" onClick={closeMenuThen(() => toggleDayHidden(day.id))}>
              {hidden ? "Show on map" : "Hide on map"}
            </button>
            <button type="button" className="action-sheet-item" onClick={closeMenuThen(() => onOpenDaySettings(dayIndex))}>
              Day settings
              <ChevronRightIcon />
            </button>
          </>
        )}
      </ActionSheet>

      {selected && (
        <StopDetails
          placeId={selected.placeId}
          dayIndex={selected.dayIndex}
          fallbackDate={day.date}
          onClose={closeSelected}
          onEditPlace={onEditPlace}
        />
      )}
    </div>
  );
});
