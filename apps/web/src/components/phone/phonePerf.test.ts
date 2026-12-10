import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseTrip, type Itinerary, type Place, type Trip } from "@app/domain";

vi.mock("../../store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../store")>();
  const storeHook = ((selector?: (s: ReturnType<typeof actual.useStore.getState>) => unknown) => {
    const state = actual.useStore.getState();
    return selector ? selector(state) : state;
  }) as typeof actual.useStore;
  Object.assign(storeHook, actual.useStore);
  return { ...actual, useStore: storeHook };
});

vi.mock("../../worker/solverClient", () => ({
  solverClient: {
    solve: vi.fn(() => new Promise(() => {})),
    resolve: vi.fn(() => new Promise(() => {})),
    evaluateBaseSuggestions: vi.fn(() => Promise.resolve([])),
    cancelShadowSolves: vi.fn(),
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

import { useStore } from "../../store";
import { DayChips } from "./DayChips";
import { PeekCard } from "./PeekCard";
import { PhoneDayList } from "./PhoneDayList";

const REACT_MEMO_TYPE = Symbol.for("react.memo");

function makeFixture(): { trip: Trip; itinerary: Itinerary; placeById: Map<string, Place> } {
  const places: Place[] = [
    { id: "h1", name: "Grand Hotel", lat: 35.68, lng: 139.76, category: "hotel", dwellMin: 0, priority: 3 },
    { id: "p1", name: "National Museum", lat: 35.71, lng: 139.77, category: "museum", dwellMin: 90, priority: 1 },
    { id: "p2", name: "City Park", lat: 35.69, lng: 139.75, category: "park", dwellMin: 45, priority: 2 },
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
    carRentals: [],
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
    unscheduled: [],
    stats: { totalTravelMin: 55, totalWaitMin: 0, score: 100 },
  };
  return { trip, itinerary, placeById: new Map(places.map((p) => [p.id, p])) };
}

afterEach(() => {
  useStore.setState({ currentTrip: null, itinerary: null, dirty: false, solving: false });
});

describe("phone sheet & mobile UI render contracts", () => {
  it("wraps DayChips, PeekCard, and PhoneDayList in React.memo", () => {
    for (const c of [DayChips, PeekCard, PhoneDayList]) {
      expect((c as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    }
  });

  it("renders PhoneDayList and PeekCard with passed placeById, visitedSet, and nextStopIndex", () => {
    const { trip, itinerary, placeById } = makeFixture();
    const visitedSet = new Set(trip.visitedPlaceIds);
    useStore.setState({ currentTrip: trip, itinerary });

    const listHtml = renderToStaticMarkup(
      createElement(PhoneDayList, {
        dayIndex: 0,
        nextStopIndex: 1,
        placeById,
        visitedSet,
        onOpenDaySettings: () => {},
        onEditPlace: () => {},
      }),
    );
    expect(listHtml).toContain("National Museum");
    expect(listHtml).toContain("City Park");
    expect(listHtml).toContain("phone-stop done");
    expect(listHtml).toContain("phone-stop next");
    // StopDetails is conditionally mounted only when a stop is selected.
    expect(listHtml).not.toContain("stop-details");

    const peekHtml = renderToStaticMarkup(
      createElement(PeekCard, {
        peek: {
          kind: "next",
          stopIndex: 1,
          stop: itinerary.days[0]!.stops[1]!,
          legIn: itinerary.days[0]!.legs[1],
        },
        placeById,
        carOnly: false,
        dayIndex: 0,
        solving: false,
        onRegenerate: () => {},
      }),
    );
    expect(peekHtml).toContain("City Park");
    expect(peekHtml).toContain("Navigate");

    const chipsHtml = renderToStaticMarkup(
      createElement(DayChips, {
        days: trip.days,
        selectedIndex: 0,
        todayIso: "2026-05-01",
        onSelect: () => {},
      }),
    );
    expect(chipsHtml).toContain("Today");
  });
});
