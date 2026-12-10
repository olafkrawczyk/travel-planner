import { memo, useEffect, useRef, type CSSProperties } from "react";
import type { Trip } from "@app/domain";
import { dayColor } from "../../store";

/** "YYYY-MM-DD" → "MM/DD" (string-sliced: no timezone drift for a bare date). */
function shortDate(date: string): string {
  const [, m, d] = date.split("-");
  return `${m}/${d}`;
}

/** Horizontal, scrollable day picker for the phone sheet. Each chip's number
 *  badge uses the day's map colour; today's chip says "Today". */
export const DayChips = memo(function DayChips({
  days,
  selectedIndex,
  todayIso,
  onSelect,
}: {
  days: Trip["days"];
  selectedIndex: number;
  todayIso: string;
  onSelect: (dayIndex: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);

  // Keep the selected chip in view (e.g. day 9 of 12 selected on open).
  useEffect(() => {
    const chip = trackRef.current?.children[selectedIndex] as HTMLElement | undefined;
    chip?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedIndex]);

  const selectedIsToday = days[selectedIndex]?.date === todayIso;
  return (
    <div className="day-chips">
      <span className="day-chips-label">
        {selectedIsToday ? "Today · " : ""}Day {selectedIndex + 1}
      </span>
      <div className="day-chips-track" ref={trackRef} role="group" aria-label="Trip days">
        {days.map((day, i) => {
          const isToday = day.date === todayIso;
          return (
            <button
              key={day.id}
              type="button"
              className={"day-chip" + (i === selectedIndex ? " selected" : "")}
              aria-pressed={i === selectedIndex}
              aria-label={`Day ${i + 1}, ${isToday ? "today" : shortDate(day.date)}`}
              onClick={() => onSelect(i)}
            >
              <span className="day-chip-num" style={{ "--chip-color": dayColor(i) } as CSSProperties}>
                {i + 1}
              </span>
              <span className="day-chip-sub">{isToday ? "Today" : shortDate(day.date)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});
