import { memo, type CSSProperties } from "react";
import type { Mode, Place } from "@app/domain";
import { dayColor } from "../../store";
import { navigateUrl, type PeekState } from "../../phone/peek";

function NavigateIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="3 11 22 2 13 21 11 13 3 11" />
    </svg>
  );
}

/** "Day 3 · starts 09:00 at Senso-ji" (or "· nothing planned"). */
function dayStartLine(dayIndex: number, start: string, firstPlace: Place | undefined): string {
  return `Day ${dayIndex + 1} · starts ${start}` + (firstPlace ? ` at ${firstPlace.name}` : " · nothing planned");
}

/**
 * The sheet's always-visible "what's next" card. Renders one `PeekState`
 * (see `computePeek`): the next not-yet-visited stop of today with a
 * Navigate link, the selected day's start, "all done", or a prompt to plan.
 */
export const PeekCard = memo(function PeekCard({
  peek,
  placeById,
  carOnly,
  dayIndex,
  solving,
  onRegenerate,
}: {
  peek: PeekState;
  placeById: ReadonlyMap<string, Place>;
  carOnly: boolean;
  dayIndex: number;
  solving: boolean;
  onRegenerate: () => void;
}) {
  const placeOf = (id: string | null) => (id ? placeById.get(id) : undefined);

  switch (peek.kind) {
    case "needsPlan":
      return (
        <div className="peek-card peek-needs-plan">
          <span className="peek-text">{solving ? "Planning your days…" : "Regenerate to plan this trip"}</span>
          <button type="button" className="peek-action" onClick={onRegenerate} disabled={solving}>
            Regenerate
          </button>
        </div>
      );
    case "notToday":
      return (
        <div className="peek-card">
          <span className="peek-text">{dayStartLine(peek.dayIndex, peek.start, placeOf(peek.firstPlaceId))}</span>
        </div>
      );
    case "allDone": {
      const t = peek.tomorrow;
      return (
        <div className="peek-card peek-all-done">
          <span className="peek-title">All done for today</span>
          {t && (
            <span className="peek-text">Tomorrow: {dayStartLine(t.dayIndex, t.start, placeOf(t.firstPlaceId))}</span>
          )}
        </div>
      );
    }
    case "next": {
      const place = placeOf(peek.stop.placeId);
      const mode: Mode = peek.legIn?.mode ?? (carOnly ? "car" : "transit");
      return (
        <div className="peek-card peek-next">
          <span className="peek-eyebrow">Next up</span>
          <div className="peek-next-row">
            <span className="peek-marker" style={{ "--peek-color": dayColor(dayIndex) } as CSSProperties} aria-hidden="true">
              <span>{peek.stopIndex + 1}</span>
            </span>
            <div className="peek-next-text">
              <span className="peek-title">{place?.name ?? "Unknown place"}</span>
              <span className="peek-text tnum">
                Arrive {peek.stop.arrive}
                {peek.legIn && ` · ${Math.round(peek.legIn.minutes)} min ${peek.legIn.mode}`}
              </span>
            </div>
            {place && (
              <a
                className="peek-action peek-navigate"
                href={navigateUrl(place, mode)}
                target="_blank"
                rel="noopener"
              >
                <NavigateIcon />
                Navigate
              </a>
            )}
          </div>
        </div>
      );
    }
  }
});
