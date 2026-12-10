import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseTrip, type Itinerary, type Place, type Trip } from "@app/domain";

vi.mock("../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../store")>();
  // In Node SSR (renderToStaticMarkup), Zustand's useSyncExternalStore reads
  // `getInitialState()` instead of live `getState()`. Reading `getState()`
  // directly lets us render components against any test state snapshot.
  const storeHook = ((selector?: (s: ReturnType<typeof actual.useStore.getState>) => unknown) => {
    const state = actual.useStore.getState();
    return selector ? selector(state) : state;
  }) as typeof actual.useStore;
  Object.assign(storeHook, actual.useStore);
  return { ...actual, useStore: storeHook };
});

vi.mock("../worker/solverClient", () => ({
  solverClient: {
    solve: vi.fn(() => new Promise(() => {})),
    resolve: vi.fn(() => new Promise(() => {})),
    evaluateBaseSuggestions: vi.fn(() => Promise.resolve([])),
    cancelShadowSolves: vi.fn(),
    syncWorkerLogging: vi.fn(),
  },
  syncWorkerLogging: vi.fn(),
}));

vi.mock("@app/storage", () => ({
  DexieMatrixCache: class {
    async get(): Promise<undefined> {
      return undefined;
    }
    async set(): Promise<void> {}
    async clear(): Promise<void> {}
  },
  LocalRepository: class {
    async put(): Promise<{ rev: number; conflict: boolean }> {
      return { rev: 1, conflict: false };
    }
    async get(): Promise<undefined> {
      return undefined;
    }
    async getWithRevision(): Promise<undefined> {
      return undefined;
    }
    async list(): Promise<{ trips: never[]; failedCount: number }> {
      return { trips: [], failedCount: 0 };
    }
    async delete(): Promise<void> {}
    async getSyncMeta(): Promise<undefined> {
      return undefined;
    }
    async putSyncMeta(): Promise<void> {}
    async deleteSyncMeta(): Promise<void> {}
  },
}));

import { useStore } from "../store";
import { Timeline } from "./Timeline";
import { UnscheduledTray } from "./UnscheduledTray";
import { DayStrip } from "./DayStrip";
import { StaysPanel } from "./StaysPanel";
import { PlaceEditor } from "./PlaceEditor";
import { OpeningHoursEditor } from "./OpeningHoursEditor";
import { OpeningHoursOsmReview } from "./OpeningHoursOsmReview";
import { DevPanel } from "./DevPanel";
import { SearchBox } from "./SearchBox";

const REACT_MEMO_TYPE = Symbol.for("react.memo");

function makeFixture(): { trip: Trip; itinerary: Itinerary; placeById: Map<string, Place> } {
  const places: Place[] = [
    { id: "h1", name: "Grand Hotel", lat: 35.68, lng: 139.76, category: "hotel", dwellMin: 0, priority: 3 },
    { id: "p1", name: "National Museum", lat: 35.71, lng: 139.77, category: "museum", dwellMin: 90, priority: 1 },
    { id: "p2", name: "City Park", lat: 35.69, lng: 139.75, category: "park", dwellMin: 45, priority: 2 },
    { id: "p3", name: "Distant Shrine", lat: 35.9, lng: 139.9, category: "temple", dwellMin: 60, priority: 3 },
  ];
  const trip: Trip = parseTrip({
    id: "t1",
    name: "Tokyo",
    schemaVersion: 2,
    timezone: "Asia/Tokyo",
    days: [
      {
        id: "d1",
        date: "2026-05-01",
        start: "09:00",
        end: "18:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "h1",
        baseEndId: "h1",
        pinnedOrder: ["p1"],
      },
      {
        id: "d2",
        date: "2026-05-02",
        start: "09:00",
        end: "18:00",
        startLocation: "base",
        endLocation: "base",
        baseStartId: "h1",
        baseEndId: "h1",
      },
    ],
    places,
    travelOverrides: [],
    carRentals: [{ id: "r1", startDate: "2026-05-01", endDate: "2026-05-02" }],
    visitedPlaceIds: ["p1"],
    settings: { carOnly: false },
    createdAt: "2026-05-01T00:00:00.000Z",
    updatedAt: "2026-05-01T00:00:00.000Z",
  });
  const itinerary: Itinerary = {
    days: [
      {
        dayId: "d1",
        stops: [
          { placeId: "p1", arrive: "09:20", depart: "10:50", waitMin: 0 },
          { placeId: "p2", arrive: "11:10", depart: "11:55", waitMin: 0 },
        ],
        legs: [
          { fromId: "h1", toId: "p1", minutes: 20, mode: "transit", source: "heuristic" },
          { fromId: "p1", toId: "p2", minutes: 20, mode: "walk", source: "heuristic" },
          { fromId: "p2", toId: "h1", minutes: 15, mode: "transit", source: "heuristic" },
        ],
        slackMin: 365,
      },
      { dayId: "d2", stops: [], legs: [], slackMin: 540 },
    ],
    unscheduled: [{ placeId: "p3", reason: "no_time", explanation: "Not enough time on any day." }],
    stats: { totalTravelMin: 55, totalWaitMin: 0, score: 100 },
  };
  return { trip, itinerary, placeById: new Map(places.map((p) => [p.id, p])) };
}

function renderWithState(state: Parameters<typeof useStore.setState>[0], element: ReturnType<typeof createElement>): string {
  useStore.setState(state);
  return renderToStaticMarkup(element);
}

afterEach(() => {
  useStore.setState({
    currentTrip: null,
    itinerary: null,
    hoveredPlaceId: null,
    editingPlaceId: null,
    devPanelOpen: false,
    dirty: false,
    solving: false,
  });
});

describe("desktop UI render isolation & memoization contracts", () => {
  it("wraps memoized UI components in React.memo", () => {
    const components = [
      Timeline,
      UnscheduledTray,
      DayStrip,
      StaysPanel,
      OpeningHoursEditor,
      OpeningHoursOsmReview,
      SearchBox,
    ];
    for (const c of components) {
      expect((c as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    }
  });

  it("gates closed PlaceEditor and DevPanel before mounting inner content", () => {
    expect(renderWithState({ editingPlaceId: null, devPanelOpen: false }, createElement(PlaceEditor))).toBe("");
    expect(renderWithState({ editingPlaceId: null, devPanelOpen: false }, createElement(DevPanel))).toBe("");

    const devHtml = renderWithState({ devPanelOpen: true }, createElement(DevPanel));
    expect(devHtml).toContain("OSRM base URL");
    expect(devHtml).toContain("Overpass base URL");
  });

  it("renders Timeline with isolated hovered stop, visited state, pin state, move options, and unscheduled tray", () => {
    const { trip, itinerary } = makeFixture();
    const html = renderWithState({ currentTrip: trip, itinerary, hoveredPlaceId: "p2" }, createElement(Timeline));

    expect(html).toContain("National Museum");
    expect(html).toContain("City Park");
    expect(html).toContain("Distant Shrine");
    // Only p2 carries the hovered class, only p1 carries visited + aria-checked="true".
    expect(html).toMatch(/track-row track-stop visited"[^>]*>.*?National Museum/);
    expect(html).toMatch(/track-row track-stop hovered"[^>]*>.*?City Park/);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Move to…");
  });

  it("renders StaysPanel and DayStrip using memoized lookups", () => {
    const { trip, itinerary } = makeFixture();

    const staysHtml = renderWithState({ currentTrip: trip, itinerary }, createElement(StaysPanel));
    expect(staysHtml).toContain("Grand Hotel");
    expect(staysHtml).toContain("stays-coverage-seg");
    expect(staysHtml).toContain("rental-row");

    const stripHtml = renderWithState({ currentTrip: trip, itinerary }, createElement(DayStrip));
    expect(stripHtml).toContain("Day 1");
    expect(stripHtml).toContain("Day 2");
  });
});
