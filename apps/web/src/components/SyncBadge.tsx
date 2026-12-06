import { useStore } from "../store";
import type { SyncStatus } from "../sync/tripSync";

const LABEL: Record<SyncStatus, string> = {
  synced: "Shared · synced",
  syncing: "Syncing…",
  offline: "Offline — not synced",
  outdated: "Update available — reload",
};

const TITLE: Record<SyncStatus, string> = {
  synced: "Live shared trip — everyone with the link sees your saved changes",
  syncing: "Sending your latest change to collaborators…",
  offline: "Your changes are saved on this device and will sync when the server is reachable",
  outdated: "A newer version of the app is available — click to reload and keep syncing",
};

/** Live-share sync indicator next to the save status; hidden for unshared trips. */
export function SyncBadge() {
  const status = useStore((s) => s.syncStatus);
  if (!status) return null;
  const className = `sync-badge hint sync-${status}`;
  if (status === "outdated") {
    return (
      <button type="button" className={className} title={TITLE[status]} onClick={() => window.location.reload()}>
        {LABEL[status]}
      </button>
    );
  }
  return (
    <span className={className} title={TITLE[status]}>
      {LABEL[status]}
    </span>
  );
}
