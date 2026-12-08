import type { StoreState } from "./store";

/** "Generate using clusterFirst": switch the trip's solver strategy to
 *  clusterFirst, then run a full regenerate. Shared by the desktop
 *  Regenerate split-button menu and the phone ⋯ menu. */
export function generateUsingClusterFirst(store: Pick<StoreState, "mutateTrip" | "regenerate">): void {
  store.mutateTrip((draft) => {
    draft.settings.solverStrategy = "clusterFirst";
  }, { type: "full" });
  store.regenerate();
}
