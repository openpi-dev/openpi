import type { WorkbarTool } from "./types.ts";

export type WorkbarContentTool = Exclude<WorkbarTool, "launcher">;

export type WorkbarResourceKind =
  | WorkbarContentTool
  | "file"
  | "plan"
  | "artifact";

export type WorkbarTabId =
  | WorkbarContentTool
  | `terminal:${string}`
  | `browser:${string}`
  | `file:${string}`
  | `plan:${string}`
  | `artifact:${string}`
  | `review:${string}`;

export const MAX_DOCK_PANES = 2;
export const MAX_BROWSER_TABS = 8;
export const MIN_PANE_RATIO = 0.2;
// A 100px tab, three 24px actions with 1px gaps, a 2px strip gap and 4px padding.
const MIN_PANE_WIDTH = 100 + 3 * 24 + 2 + 2 + 4;
export const MIN_SPLIT_PANE_CONTAINER_WIDTH = 2 * MIN_PANE_WIDTH;

export function visiblePaneRatio(ratio: number, width?: number) {
  const minimum = width
    ? Math.min(0.5, Math.max(MIN_PANE_RATIO, MIN_PANE_WIDTH / width))
    : MIN_PANE_RATIO;
  return Math.max(minimum, Math.min(1 - minimum, ratio));
}

export function canSplitDockWidth(width?: number | null) {
  if (width === undefined || width === null) return true;
  return width >= MIN_SPLIT_PANE_CONTAINER_WIDTH;
}

export function workbarTabKind(id: WorkbarTabId): WorkbarResourceKind {
  if (id.startsWith("terminal:")) return "terminal";
  if (id.startsWith("browser:")) return "browser";
  if (id.startsWith("file:")) return "file";
  if (id.startsWith("plan:")) return "plan";
  if (id.startsWith("artifact:")) return "artifact";
  if (id.startsWith("review:")) return "review";
  return id as WorkbarContentTool;
}

export function workbarTabTool(id: WorkbarTabId): WorkbarContentTool {
  const kind = workbarTabKind(id);
  if (kind === "file" || kind === "plan" || kind === "artifact") return "files";
  return kind;
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function makeFileTabId(filePath: string): WorkbarTabId {
  return `file:${encodeURIComponent(filePath)}`;
}

export function parseFileTabId(id: WorkbarTabId): string | null {
  return id.startsWith("file:") ? safeDecode(id.slice("file:".length)) : null;
}

export function makePlanTabId(planId: string): WorkbarTabId {
  return `plan:${encodeURIComponent(planId)}`;
}

export function parsePlanTabId(id: WorkbarTabId): string | null {
  return id.startsWith("plan:") ? safeDecode(id.slice("plan:".length)) : null;
}

export function makeArtifactTabId(pathOrId: string): WorkbarTabId {
  return `artifact:${encodeURIComponent(pathOrId)}`;
}

export function parseArtifactTabId(id: WorkbarTabId): string | null {
  return id.startsWith("artifact:")
    ? safeDecode(id.slice("artifact:".length))
    : null;
}

export function makeReviewTabId(promptEntryId?: string): WorkbarTabId {
  return promptEntryId
    ? `review:${encodeURIComponent(promptEntryId)}`
    : "review";
}

export function parseReviewTabId(id: WorkbarTabId): string | null {
  return id.startsWith("review:")
    ? safeDecode(id.slice("review:".length))
    : null;
}

export function nextBrowserTab(tabs: WorkbarTabId[]): WorkbarTabId | undefined {
  for (let i = 0; i < MAX_BROWSER_TABS; i++) {
    const id: WorkbarTabId = i === 0 ? "browser" : `browser:${i}`;
    if (!tabs.includes(id)) return id;
  }
  return undefined;
}

export function browserReadingIdForTab(tabId?: string) {
  return !tabId || tabId === "browser"
    ? 0
    : Number(tabId.slice("browser:".length));
}

/** Decode labels for display only. Markdown references retain their URI
 * escaping until the artifact resolver interprets them. */
export function artifactDisplayPath(reference: string) {
  return safeDecode(reference);
}

export function fileTabBasename(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/u, "");
  return normalized.split(/[\\/]/u).at(-1) || filePath;
}

export interface WorkbarTabsState {
  tabs: WorkbarTabId[];
  active: WorkbarTabId | null;
  launcherOpen: boolean;
  activationHistory: WorkbarTabId[];
}

export function initialWorkbarTabs(tool: WorkbarTool): WorkbarTabsState {
  if (tool === "launcher") {
    return {
      tabs: [],
      active: null,
      launcherOpen: true,
      activationHistory: [],
    };
  }
  return {
    tabs: [tool],
    active: tool,
    launcherOpen: false,
    activationHistory: [tool],
  };
}

export function openWorkbarTool(
  state: WorkbarTabsState,
  tool: WorkbarTool | WorkbarTabId,
): WorkbarTabsState {
  if (tool === "launcher") {
    return { ...state, launcherOpen: true };
  }
  return {
    tabs: state.tabs.includes(tool) ? state.tabs : [...state.tabs, tool],
    active: tool,
    launcherOpen: false,
    activationHistory: [
      ...state.activationHistory.filter((item) => item !== tool),
      tool,
    ],
  };
}

export function activateWorkbarTool(
  state: WorkbarTabsState,
  tool: WorkbarTabId,
): WorkbarTabsState {
  if (!state.tabs.includes(tool)) return state;
  return openWorkbarTool(state, tool);
}

export function closeWorkbarTool(
  state: WorkbarTabsState,
  tool: WorkbarTabId,
): WorkbarTabsState {
  if (!state.tabs.includes(tool)) return state;
  const tabs = state.tabs.filter((item) => item !== tool);
  const activationHistory = state.activationHistory.filter(
    (item) => item !== tool,
  );
  if (state.active !== tool) {
    return { ...state, tabs, activationHistory };
  }
  const historicalFallback = activationHistory.at(-1);
  const closedIndex = state.tabs.indexOf(tool);
  const adjacentFallback = tabs[Math.min(closedIndex, tabs.length - 1)];
  const active = historicalFallback ?? adjacentFallback ?? null;
  return {
    tabs,
    active,
    launcherOpen: state.launcherOpen || active === null,
    activationHistory,
  };
}

export function dismissWorkbarLauncher(
  state: WorkbarTabsState,
): WorkbarTabsState {
  return {
    ...state,
    launcherOpen: state.active === null,
  };
}

export interface DockPaneState {
  id: string;
  tabs: WorkbarTabId[];
  active: WorkbarTabId | null;
  launcherOpen: boolean;
  activationHistory: WorkbarTabId[];
}

export interface DockFloatState {
  tabId: WorkbarTabId;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkbarDockState {
  panes: DockPaneState[];
  focusedPaneId: string;
  splitRatio: number;
  floats: DockFloatState[];
}

const DEFAULT_PANE_ID = "pane-1";
const SECOND_PANE_ID = "pane-2";

export function clampPaneRatio(ratio: number) {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(Math.max(ratio, MIN_PANE_RATIO), 1 - MIN_PANE_RATIO);
}

export function dockFromTabsState(state: WorkbarTabsState): WorkbarDockState {
  return {
    panes: [
      {
        id: DEFAULT_PANE_ID,
        tabs: [...state.tabs],
        active: state.active,
        launcherOpen: state.launcherOpen,
        activationHistory: [...state.activationHistory],
      },
    ],
    focusedPaneId: DEFAULT_PANE_ID,
    splitRatio: 0.5,
    floats: [],
  };
}

export function tabsStateFromDock(dock: WorkbarDockState): WorkbarTabsState {
  const focused =
    dock.panes.find((pane) => pane.id === dock.focusedPaneId) ?? dock.panes[0];
  const allTabs = dock.panes.flatMap((pane) => pane.tabs);
  const allHistory = dock.panes.flatMap((pane) => pane.activationHistory);
  const active = focused?.active ?? dock.panes[0]?.active ?? null;
  return {
    tabs: allTabs,
    active,
    launcherOpen: focused ? focused.launcherOpen : allTabs.length === 0,
    activationHistory: allHistory,
  };
}

export function allDockTabIds(dock: WorkbarDockState): WorkbarTabId[] {
  return [
    ...dock.panes.flatMap((pane) => pane.tabs),
    ...dock.floats.map((item) => item.tabId),
  ];
}

export function findTabPane(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
): DockPaneState | undefined {
  return dock.panes.find((pane) => pane.tabs.includes(tabId));
}

function nextPaneId(panes: DockPaneState[]) {
  return panes.some((pane) => pane.id === DEFAULT_PANE_ID)
    ? SECOND_PANE_ID
    : DEFAULT_PANE_ID;
}

function paneToTabsState(pane: DockPaneState): WorkbarTabsState {
  return {
    tabs: pane.tabs,
    active: pane.active,
    launcherOpen: pane.launcherOpen,
    activationHistory: pane.activationHistory,
  };
}

function applyTabsStateToPane(
  pane: DockPaneState,
  next: WorkbarTabsState,
): DockPaneState {
  return {
    id: pane.id,
    tabs: next.tabs,
    active: next.active,
    launcherOpen: next.launcherOpen,
    activationHistory: next.activationHistory,
  };
}

function normalizePanes(
  panes: DockPaneState[],
  focusedPaneId: string,
): { panes: DockPaneState[]; focusedPaneId: string } {
  if (panes.length <= 1) {
    const first = panes[0] ?? {
      id: DEFAULT_PANE_ID,
      tabs: [],
      active: null,
      launcherOpen: true,
      activationHistory: [],
    };
    return { panes: [first], focusedPaneId: first.id };
  }
  const nonEmpty = panes.filter(
    (pane) => pane.tabs.length > 0 || pane.launcherOpen,
  );
  const kept = nonEmpty.slice(0, MAX_DOCK_PANES);
  if (kept.length === 0) {
    const first = {
      id: DEFAULT_PANE_ID,
      tabs: [],
      active: null,
      launcherOpen: true,
      activationHistory: [],
    };
    return { panes: [first], focusedPaneId: first.id };
  }
  const validFocus = kept.some((pane) => pane.id === focusedPaneId)
    ? focusedPaneId
    : kept[0]!.id;
  return { panes: kept, focusedPaneId: validFocus };
}

export function focusDockPane(
  dock: WorkbarDockState,
  paneId: string,
): WorkbarDockState {
  if (
    dock.focusedPaneId === paneId ||
    !dock.panes.some((pane) => pane.id === paneId)
  )
    return dock;
  return { ...dock, focusedPaneId: paneId };
}

export function openTabInDock(
  dock: WorkbarDockState,
  target: WorkbarTool | WorkbarTabId,
  options?: { paneId?: string; split?: boolean },
): WorkbarDockState {
  if (target === "launcher") {
    const targetPaneId = options?.paneId ?? dock.focusedPaneId;
    const panes = dock.panes.map((pane) =>
      pane.id === targetPaneId
        ? applyTabsStateToPane(
            pane,
            openWorkbarTool(paneToTabsState(pane), "launcher"),
          )
        : pane,
    );
    return { ...dock, panes, focusedPaneId: targetPaneId };
  }

  const floated = dock.floats.find((item) => item.tabId === target);
  if (floated && !options?.split) {
    return {
      ...dock,
      floats: [...dock.floats.filter((item) => item.tabId !== target), floated],
    };
  }

  let working = dock;
  if (floated && options?.split) {
    working = {
      ...dock,
      floats: dock.floats.filter((item) => item.tabId !== target),
    };
  }

  const existingPane = findTabPane(working, target);
  if (existingPane && !options?.split) {
    const panes = working.panes.map((pane) =>
      pane.id === existingPane.id
        ? applyTabsStateToPane(
            pane,
            openWorkbarTool(paneToTabsState(pane), target),
          )
        : pane,
    );
    return { ...working, panes, focusedPaneId: existingPane.id };
  }

  if (options?.split && working.panes.length < MAX_DOCK_PANES) {
    const basePane = working.panes[0];
    if (existingPane && existingPane.tabs.length > 1) {
      return splitDockPane(working, existingPane.id, target);
    }
    if (!existingPane && basePane && basePane.tabs.length > 0) {
      const rightId = nextPaneId(working.panes);
      const rightPane: DockPaneState = {
        id: rightId,
        tabs: [target],
        active: target,
        launcherOpen: false,
        activationHistory: [target],
      };
      return {
        ...working,
        panes: [basePane, rightPane],
        focusedPaneId: rightId,
        splitRatio: clampPaneRatio(working.splitRatio),
      };
    }
  }

  const targetPaneId =
    options?.paneId && working.panes.some((pane) => pane.id === options.paneId)
      ? options.paneId
      : options?.split && working.panes.length === 2
        ? working.panes[1]!.id
        : working.focusedPaneId;

  if (existingPane && existingPane.id !== targetPaneId) {
    return moveTabToPane(working, target, targetPaneId);
  }

  const panes = working.panes.map((pane) =>
    pane.id === targetPaneId
      ? applyTabsStateToPane(
          pane,
          openWorkbarTool(paneToTabsState(pane), target),
        )
      : pane,
  );
  return { ...working, panes, focusedPaneId: targetPaneId };
}

export function activateTabInDock(
  dock: WorkbarDockState,
  paneId: string,
  tabId: WorkbarTabId,
): WorkbarDockState {
  const pane = dock.panes.find((item) => item.id === paneId);
  if (!pane || !pane.tabs.includes(tabId)) return dock;
  const panes = dock.panes.map((item) =>
    item.id === paneId
      ? applyTabsStateToPane(
          item,
          activateWorkbarTool(paneToTabsState(item), tabId),
        )
      : item,
  );
  return { ...dock, panes, focusedPaneId: paneId };
}

export function closeTabInDock(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
): WorkbarDockState {
  if (dock.floats.some((item) => item.tabId === tabId)) {
    return {
      ...dock,
      floats: dock.floats.filter((item) => item.tabId !== tabId),
    };
  }
  const owner = findTabPane(dock, tabId);
  if (!owner) return dock;

  const updatedPanes = dock.panes.map((pane) => {
    if (pane.id !== owner.id) return pane;
    const closed = closeWorkbarTool(paneToTabsState(pane), tabId);
    // If a second pane loses its last tab, collapse it instead of leaving an orphan launcher.
    if (dock.panes.length > 1 && closed.tabs.length === 0) {
      return {
        ...pane,
        tabs: [],
        active: null,
        launcherOpen: false,
        activationHistory: [],
      };
    }
    return applyTabsStateToPane(pane, closed);
  });
  const normalized = normalizePanes(updatedPanes, dock.focusedPaneId);
  return { ...dock, ...normalized };
}

export function dismissDockLauncher(
  dock: WorkbarDockState,
  paneId?: string,
): WorkbarDockState {
  const targetId = paneId ?? dock.focusedPaneId;
  const updated = dock.panes.map((pane) => {
    if (pane.id !== targetId) return pane;
    if (dock.panes.length > 1 && pane.tabs.length === 0) {
      return { ...pane, launcherOpen: false };
    }
    return applyTabsStateToPane(
      pane,
      dismissWorkbarLauncher(paneToTabsState(pane)),
    );
  });
  const normalized = normalizePanes(updated, dock.focusedPaneId);
  return { ...dock, ...normalized };
}

export function splitDockPane(
  dock: WorkbarDockState,
  paneId?: string,
  tabId?: WorkbarTabId,
  containerWidth?: number | null,
): WorkbarDockState {
  if (dock.panes.length >= MAX_DOCK_PANES) return dock;
  if (!canSplitDockWidth(containerWidth)) return dock;
  const sourcePane =
    (paneId ? dock.panes.find((pane) => pane.id === paneId) : undefined) ??
    dock.panes[0];
  if (!sourcePane) return dock;

  const rightId = nextPaneId(dock.panes);
  // Only an explicit move transfers an existing resource. The split button
  // opens a fresh launcher and leaves the original pane's history intact.
  const candidate =
    tabId && sourcePane.tabs.includes(tabId) ? tabId : undefined;

  if (candidate && sourcePane.tabs.length >= 2) {
    const leftNext = closeWorkbarTool(paneToTabsState(sourcePane), candidate);
    const leftPane = applyTabsStateToPane(sourcePane, {
      ...leftNext,
      launcherOpen: false,
    });
    const rightPane: DockPaneState = {
      id: rightId,
      tabs: [candidate],
      active: candidate,
      launcherOpen: false,
      activationHistory: [candidate],
    };
    return {
      ...dock,
      panes: [leftPane, rightPane],
      focusedPaneId: rightId,
      splitRatio: clampPaneRatio(dock.splitRatio),
    };
  }

  const rightPane: DockPaneState = {
    id: rightId,
    tabs: [],
    active: null,
    launcherOpen: true,
    activationHistory: [],
  };
  return {
    ...dock,
    panes: [sourcePane, rightPane],
    focusedPaneId: rightId,
    splitRatio: clampPaneRatio(dock.splitRatio),
  };
}

export function unsplitDock(dock: WorkbarDockState): WorkbarDockState {
  if (dock.panes.length <= 1) return dock;
  const [left, right] = dock.panes;
  if (!left || !right) return dock;
  const mergedTabs = [...new Set([...left.tabs, ...right.tabs])];
  const focusedPane =
    dock.panes.find((pane) => pane.id === dock.focusedPaneId) ?? right;
  const active =
    focusedPane.active && mergedTabs.includes(focusedPane.active)
      ? focusedPane.active
      : (left.active ?? right.active ?? mergedTabs[0] ?? null);
  const history = [
    ...new Set([
      ...left.activationHistory,
      ...right.activationHistory,
      ...(active ? [active] : []),
    ]),
  ].filter((item) => mergedTabs.includes(item));
  return {
    ...dock,
    panes: [
      {
        id: left.id,
        tabs: mergedTabs,
        active,
        launcherOpen: mergedTabs.length === 0,
        activationHistory: history,
      },
    ],
    focusedPaneId: left.id,
  };
}

export function moveTabToPane(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
  targetPaneId: string,
): WorkbarDockState {
  const sourcePane = findTabPane(dock, tabId);
  const targetPane = dock.panes.find((pane) => pane.id === targetPaneId);
  if (!sourcePane || !targetPane || sourcePane.id === targetPane.id) {
    return dock;
  }
  const sourceClosed = closeWorkbarTool(paneToTabsState(sourcePane), tabId);
  const updatedPanes = dock.panes.map((pane) => {
    if (pane.id === sourcePane.id) {
      if (dock.panes.length > 1 && sourceClosed.tabs.length === 0) {
        return {
          ...pane,
          tabs: [],
          active: null,
          launcherOpen: false,
          activationHistory: [],
        };
      }
      return applyTabsStateToPane(pane, sourceClosed);
    }
    if (pane.id === targetPane.id) {
      return applyTabsStateToPane(
        pane,
        openWorkbarTool(paneToTabsState(pane), tabId),
      );
    }
    return pane;
  });
  const normalized = normalizePanes(updatedPanes, targetPane.id);
  return { ...dock, ...normalized };
}

export function floatTabInDock(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
  rect?: Partial<Omit<DockFloatState, "tabId">>,
): WorkbarDockState {
  if (dock.floats.some((item) => item.tabId === tabId)) return dock;
  const owner = findTabPane(dock, tabId);
  if (!owner) return dock;

  const offset = dock.floats.length * 24;
  const floatItem: DockFloatState = {
    tabId,
    x: rect?.x ?? 120 + offset,
    y: rect?.y ?? 84 + offset,
    width: rect?.width ?? 520,
    height: rect?.height ?? 480,
  };

  const updatedPanes = dock.panes.map((pane) => {
    if (pane.id !== owner.id) return pane;
    const closed = closeWorkbarTool(paneToTabsState(pane), tabId);
    if (dock.panes.length > 1 && closed.tabs.length === 0) {
      return {
        ...pane,
        tabs: [],
        active: null,
        launcherOpen: false,
        activationHistory: [],
      };
    }
    return applyTabsStateToPane(pane, closed);
  });
  const normalized = normalizePanes(updatedPanes, dock.focusedPaneId);
  return {
    ...dock,
    ...normalized,
    floats: [...dock.floats, floatItem],
  };
}

export function unfloatTabInDock(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
  targetPaneId?: string,
): WorkbarDockState {
  if (!dock.floats.some((item) => item.tabId === tabId)) return dock;
  const withoutFloat: WorkbarDockState = {
    ...dock,
    floats: dock.floats.filter((item) => item.tabId !== tabId),
  };
  return openTabInDock(withoutFloat, tabId, { paneId: targetPaneId });
}

export function resizeDockSplit(
  dock: WorkbarDockState,
  ratio: number,
): WorkbarDockState {
  const clamped = clampPaneRatio(ratio);
  if (Math.abs(clamped - dock.splitRatio) < 0.0001) return dock;
  return { ...dock, splitRatio: clamped };
}

export function clampDockFloatRect(
  item: { x: number; y: number; width: number; height: number },
  viewport?: { width: number; height: number },
) {
  const vw =
    viewport?.width ??
    (typeof window !== "undefined" ? window.innerWidth : 1280);
  const vh =
    viewport?.height ??
    (typeof window !== "undefined" ? window.innerHeight : 800);
  const margin = 12;
  const effectiveWidth = Math.min(item.width, Math.max(0, vw - margin * 2));
  const effectiveHeight = Math.min(item.height, Math.max(0, vh - margin * 2));
  const maxX = Math.max(margin, vw - effectiveWidth - margin);
  const maxY = Math.max(margin, vh - effectiveHeight - margin);
  return {
    x: Math.min(Math.max(margin, item.x), maxX),
    y: Math.min(Math.max(margin, item.y), maxY),
  };
}

export function clampDockFloats(
  dock: WorkbarDockState,
  viewport?: { width: number; height: number },
): WorkbarDockState {
  if (dock.floats.length === 0) return dock;
  let changed = false;
  const floats = dock.floats.map((item) => {
    const clamped = clampDockFloatRect(item, viewport);
    if (clamped.x === item.x && clamped.y === item.y) return item;
    changed = true;
    return { ...item, ...clamped };
  });
  return changed ? { ...dock, floats } : dock;
}

export function moveDockFloat(
  dock: WorkbarDockState,
  tabId: WorkbarTabId,
  x: number,
  y: number,
  viewport?: { width: number; height: number },
): WorkbarDockState {
  return {
    ...dock,
    floats: dock.floats.map((item) => {
      if (item.tabId !== tabId) return item;
      const clamped = clampDockFloatRect({ ...item, x, y }, viewport);
      return { ...item, ...clamped };
    }),
  };
}
