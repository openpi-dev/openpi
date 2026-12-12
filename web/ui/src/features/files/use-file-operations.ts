import { useState } from "react";
import type { WorkspaceTrashEntry } from "../../../../protocol/artifacts.ts";

// Owned by the session's Workbar so closing a deleted file cannot hide the
// result or strand its undo action. The server owns the actual trash entries.
export function useFileOperations() {
  const [organizationResults, setOrganizationResults] = useState<
    { path: string; error?: string }[]
  >([]);
  const [recentTrash, setRecentTrash] = useState<WorkspaceTrashEntry[]>([]);
  const [refresh, setRefresh] = useState(0);
  return {
    organizationResults,
    setOrganizationResults,
    recentTrash,
    setRecentTrash,
    refresh,
    setRefresh,
  };
}
