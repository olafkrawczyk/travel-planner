import { useStore, type Flags } from "../store";
import { setSolverLogEnabled, solverLogEnabled } from "../worker/log";
import { syncWorkerLogging } from "../worker/solverClient";
import { DebouncedInput } from "./DebouncedInput";

/** Parse a numeric dev-panel draft. Empty/non-finite/negative input → null
 *  (ignored — never written to flags as 0); `positive` also rejects 0 (e.g.
 *  a walking speed of 0 would make every walk infinite). */
export function parseFlagNumber(raw: string, positive: boolean): number | null {
  const t = raw.trim();
  if (t === "") return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) return null;
  return n;
}

/** Flags where 0 is a legitimate value; every other numeric flag must be > 0. */
const ZERO_OK: ReadonlySet<keyof Flags> = new Set<keyof Flags>([
  "transitOverheadMin",
  "regionalOverheadMin",
  "osrmMaxNodes",
]);

/**
 * Hidden dev panel (design decision 9, task 10.2): heuristic constants and
 * solver-strategy flags. Open with Ctrl/Cmd+Shift+D.
 */
export function DevPanel() {
  const open = useStore((s) => s.devPanelOpen);
  if (!open) return null;
  return <DevPanelInner />;
}

function DevPanelInner() {
  const flags = useStore((s) => s.flags);
  const updateFlags = useStore((s) => s.updateFlags);
  const toggleDevPanel = useStore((s) => s.toggleDevPanel);

  const num = (key: keyof Flags, label: string, step = 0.1) => (
    <label key={key}>
      {label}
      <DebouncedInput
        type="number"
        step={step}
        value={String(flags[key] as number)}
        onCommit={(raw) => {
          const n = parseFlagNumber(raw, !ZERO_OK.has(key));
          if (n !== null && n !== flags[key]) updateFlags({ [key]: n } as Partial<Flags>);
        }}
      />
    </label>
  );

  return (
    <div className="dev-panel card">
      <h3>
        Dev panel
        <button className="icon-btn" onClick={() => toggleDevPanel(false)} title="Close">
          ✕
        </button>
      </h3>
      <div className="dev-panel-content">
        <label>
          <span className="label-text">Solver Strategy:</span>
          <select
            value={flags.solverStrategy}
            onChange={(e) => updateFlags({ solverStrategy: e.target.value as Flags["solverStrategy"] })}
          >
            <option value="routeFirst">routeFirst</option>
            <option value="clusterFirst">clusterFirst</option>
          </select>
        </label>
      </div>
      <div className="row">
        {num("walkSpeedKmh", "Walk km/h")}
        {num("walkMaxKm", "Walk max km")}
        {num("detourFactor", "Detour factor")}
      </div>
      <div className="row">
        {num("transitSpeedKmh", "Urban transit km/h")}
        {num("transitOverheadMin", "Urban transit overhead min", 1)}
      </div>
      <div className="row">
        {num("regionalSpeedKmh", "Regional rail km/h")}
        {num("regionalOverheadMin", "Regional rail overhead min", 1)}
      </div>
      <div className="row">
        {num("initialBudgetMs", "Solve budget ms", 1000)}
        {num("editBudgetMs", "Edit budget ms", 500)}
      </div>
      <div className="row">
        <label>
          OSRM base URL (empty = disabled — walking times use the heuristic only)
          <DebouncedInput
            type="text"
            value={flags.osrmBaseUrl}
            placeholder="e.g. a self-hosted OSRM URL — NOT the public demo"
            onCommit={(v) => {
              if (v !== flags.osrmBaseUrl) updateFlags({ osrmBaseUrl: v } as Partial<Flags>);
            }}
          />
          <span className="hint">
            Must be a server that actually serves the "foot" profile this app requests. The
            public demo (router.project-osrm.org) only hosts the driving profile and silently
            returns car times for every profile — enabling it would report car durations as
            walking times.
          </span>
        </label>
        {num("osrmMaxNodes", "OSRM max nodes", 10)}
      </div>
      <div className="row">
        <label>
          Overpass base URL
          <DebouncedInput
            type="text"
            value={flags.overpassBaseUrl}
            placeholder="https://overpass-api.de"
            onCommit={(v) => {
              if (v !== flags.overpassBaseUrl) updateFlags({ overpassBaseUrl: v } as Partial<Flags>);
            }}
          />
        </label>
      </div>
      <label>
        <span>
          <input
            type="checkbox"
            checked={flags.autoFetchOpeningHours}
            onChange={(e) =>
              updateFlags({ autoFetchOpeningHours: e.target.checked } as Partial<Flags>)
            }
          />{" "}
          Auto-fetch opening hours from OSM after search-add
        </span>
      </label>
      <label>
        <span>
          <input
            type="checkbox"
            checked={solverLogEnabled()}
            onChange={(e) => {
              setSolverLogEnabled(e.target.checked);
              syncWorkerLogging();
            }}
          />{" "}
          Worker-bridge logging ([solver-bridge] in console)
        </span>
      </label>
      <p className="hint">Changes apply to the current trip and trigger a full re-solve.</p>
    </div>
  );
}
