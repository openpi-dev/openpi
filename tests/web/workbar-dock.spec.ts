// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createElement } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WebTurnChanges,
  WebTurnChangesDetail,
} from "../../web/protocol/turn-changes.ts";
import type { WebGitReviewSnapshot } from "../../web/protocol/types.ts";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import {
  Markdown,
  WorkbarLinkContext,
} from "../../web/ui/src/components/Markdown.tsx";
import { ArtifactContext } from "../../web/ui/src/features/artifacts/context.ts";
import { DiffCodePreview } from "../../web/ui/src/features/review/DiffCodePreview.tsx";
import { TurnChangesCard } from "../../web/ui/src/features/transcript/TurnChangesCard.tsx";
import { BrowserPanel } from "../../web/ui/src/features/workbar/BrowserPanel.tsx";
import type { WorkbarExternalOpenRequest } from "../../web/ui/src/features/workbar/types.ts";
import { WorkbarPanel } from "../../web/ui/src/features/workbar/WorkbarPanel.tsx";
import {
  clampDockFloats,
  dockFromTabsState,
  floatTabInDock,
  initialWorkbarTabs,
  makeReviewTabId,
  moveDockFloat,
  parseReviewTabId,
  splitDockPane,
  visiblePaneRatio,
  workbarTabKind,
  workbarTabTool,
} from "../../web/ui/src/features/workbar/workbar-tabs.ts";
import { i18n } from "../../web/ui/src/i18n.ts";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import { installCheckVisibilityFixture } from "./check-visibility-fixture.ts";

installCheckVisibilityFixture();

vi.mock("../../web/ui/src/features/files/FilesPanel.tsx", () => ({
  FilesPanel: ({ filePath }: { filePath?: string }) =>
    createElement(
      "div",
      { "data-testid": `files:${filePath ?? "root"}` },
      filePath ?? "root",
    ),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function mockMatchMedia(matchesMobile: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("767") ? matchesMobile : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

const workspaceSnapshot: WebGitReviewSnapshot = {
  repositoryRoot: "/workspace",
  currentBranch: "main",
  baseBranch: null,
  comparison: "unstaged",
  revision: "ws-rev-1",
  files: [
    {
      path: "src/ws.ts",
      status: "modified",
      additions: 1,
      deletions: 1,
      diffTruncated: false,
      diff: "@@ -1 +1 @@\n-oldWs\n+newWs\n",
    },
  ],
  additions: 1,
  deletions: 1,
  truncated: false,
};

function renderWorkbar(overrides: {
  sessionId?: string;
  sessionPath?: string;
  externalOpenRequest?: WorkbarExternalOpenRequest | null;
  onConsumeExternalRequest?: (revision: number) => void;
  onClose?: () => void;
  requestedTool?: "files" | "review" | "launcher";
  requestRevision?: number;
  onBrowserReady?: (
    open: ((url: string) => string | undefined) | undefined,
  ) => void;
  reviewSnapshot?: WebGitReviewSnapshot;
}) {
  return createElement(
    Providers,
    null,
    createElement(WorkbarPanel, {
      visible: true,
      requestedTool: overrides.requestedTool ?? "files",
      requestRevision: overrides.requestRevision ?? 0,
      sessionId: overrides.sessionId ?? "sess-1",
      sessionPath: overrides.sessionPath ?? "/workspace/sess-1.jsonl",
      cwd: "/workspace",
      capabilities: {},
      review: {
        result: {
          ok: true,
          snapshot: overrides.reviewSnapshot ?? workspaceSnapshot,
        },
        loading: false,
        error: null,
        refresh: async () => {},
      },
      conversationCollapsed: false,
      onRestoreConversation: () => {},
      onClose: overrides.onClose ?? (() => {}),
      externalOpenRequest: overrides.externalOpenRequest,
      onConsumeExternalRequest: overrides.onConsumeExternalRequest,
    }),
  );
}

describe("workbar dock", () => {
  it("supports independent review tab resource IDs in workbar-tabs", () => {
    expect(makeReviewTabId()).toBe("review");
    expect(makeReviewTabId("prompt-1")).toBe("review:prompt-1");
    expect(makeReviewTabId("prompt/with space")).toBe(
      "review:prompt%2Fwith%20space",
    );
    expect(parseReviewTabId("review")).toBeNull();
    expect(parseReviewTabId("review:prompt%2Fwith%20space")).toBe(
      "prompt/with space",
    );
    expect(workbarTabKind("review:prompt-1")).toBe("review");
    expect(workbarTabTool("review:prompt-1")).toBe("review");
  });

  it("consumes sequential external open requests A -> B -> A -> Plan without losing requests and verifies session identity", () => {
    const consumed: number[] = [];
    const sessionId = "sess-seq";
    const sessionPath = "/workspace/sess-seq.jsonl";

    const view = render(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 10,
          sessionId,
          sessionPath,
          kind: "file",
          path: "src/a.ts",
        },
        onConsumeExternalRequest: (rev) => consumed.push(rev),
      }),
    );

    expect(screen.getByTestId("files:src/a.ts")).toBeTruthy();
    expect(consumed).toEqual([10]);

    // Mismatched session must be ignored and not consumed
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 11,
          sessionId: "other-session",
          sessionPath,
          kind: "file",
          path: "src/wrong.ts",
        },
        onConsumeExternalRequest: (rev) => consumed.push(rev),
      }),
    );
    expect(screen.queryByTestId("files:src/wrong.ts")).toBeNull();
    expect(consumed).toEqual([10]);

    // File B
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 12,
          sessionId,
          sessionPath,
          kind: "file",
          path: "src/b.ts",
        },
        onConsumeExternalRequest: (rev) => consumed.push(rev),
      }),
    );
    expect(screen.getByTestId("files:src/b.ts")).toBeTruthy();
    expect(consumed).toEqual([10, 12]);

    // Re-open File A with new revision
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 13,
          sessionId,
          sessionPath,
          kind: "file",
          path: "src/a.ts",
        },
        onConsumeExternalRequest: (rev) => consumed.push(rev),
      }),
    );
    const panelA = screen
      .getByTestId("files:src/a.ts")
      .closest(".workbar-tool-panel")!;
    expect(panelA.hasAttribute("hidden")).toBe(false);
    expect(consumed).toEqual([10, 12, 13]);

    // Open Plan P
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 14,
          sessionId,
          sessionPath,
          kind: "plan",
          id: "plan-p",
          title: "Plan P",
          markdown: "# Plan P\n\nBody",
          ready: true,
        },
        onConsumeExternalRequest: (rev) => consumed.push(rev),
      }),
    );
    expect(screen.getByRole("region", { name: "Plan P" })).toBeTruthy();
    expect(consumed).toEqual([10, 12, 13, 14]);
  });

  it("preserves full-plan hydration, evidence toggle, and scroll across tab switches without refetching", async () => {
    const sessionId = "sess-plan";
    const sessionPath = "/workspace/sess-plan.jsonl";
    const readPlan = vi
      .spyOn(WebClient.prototype, "sessionItem")
      .mockResolvedValue({
        entryId: "entry-plan-1",
        text: "# Full Plan\n\nComplete hydrated content END_MARKER",
        nextCursor: null,
        totalChars: 48,
        planStatus: "ready",
      });

    const view = render(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 20,
          sessionId,
          sessionPath,
          kind: "plan",
          id: "plan-keep",
          title: "Full Plan",
          markdown: "# Full Plan\n\nPreview...",
          entryId: "entry-plan-1",
          truncated: true,
          ready: false,
          rawEvidence: "RAW_PLAN_EVIDENCE",
        },
      }),
    );

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("planCardLoadFull") }),
      ),
    );
    expect(screen.getByText(/END_MARKER/)).toBeTruthy();
    expect(readPlan).toHaveBeenCalledTimes(1);

    const evidence = screen
      .getByText("RAW_PLAN_EVIDENCE")
      .closest("details") as HTMLDetailsElement;
    fireEvent.click(evidence.querySelector("summary")!);
    evidence.open = true;
    fireEvent(evidence, new Event("toggle"));

    const planBody =
      view.container.querySelector<HTMLDivElement>(".workbar-plan-body")!;
    planBody.scrollTop = 140;
    fireEvent.scroll(planBody);

    // Switch to files tab
    const toolbar = screen.getByRole("toolbar", { name: i18n.t("openTools") });
    fireEvent.click(
      within(toolbar).getByRole("button", { name: i18n.t("files") }),
    );
    expect(
      view.container
        .querySelector('section[aria-label="Full Plan"]')
        ?.closest("[hidden]"),
    ).toBeTruthy();

    // Switch back to Plan tab
    fireEvent.click(within(toolbar).getByRole("button", { name: "Full Plan" }));
    expect(screen.getByText(/END_MARKER/)).toBeTruthy();
    expect(readPlan).toHaveBeenCalledTimes(1);
    expect(evidence.open).toBe(true);
    expect(planBody.scrollTop).toBe(140);
  });

  it("keeps artifact tab mounted and preserves artifact reading state across tab switches", async () => {
    const sessionId = "sess-art";
    const sessionPath = "/workspace/sess-art.jsonl";
    const resolveSpy = vi
      .spyOn(WebClient.prototype, "resolveArtifact")
      .mockResolvedValue({ handle: "h-art-1" });
    vi.spyOn(WebClient.prototype, "artifactMetadata").mockResolvedValue({
      identity: "rev-1",
    });
    vi.spyOn(WebClient.prototype, "artifactPreview").mockResolvedValue({
      artifact: {
        sessionId,
        handle: "h-art-1",
        name: "report.md",
        path: "docs/report.md",
        revision: "rev-1",
        bytes: 40,
        preview: "text",
      },
      identity: "rev-1",
      text: "# Report\n\nArtifact body line",
      truncated: false,
    });

    const view = render(
      renderWorkbar({
        sessionId,
        sessionPath,
        externalOpenRequest: {
          revision: 30,
          sessionId,
          sessionPath,
          kind: "artifact",
          path: "docs/report.md",
          title: "report.md",
        },
      }),
    );

    await waitFor(() =>
      expect(screen.getByText("Artifact body line")).toBeTruthy(),
    );
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    const artBody = view.container.querySelector<HTMLDivElement>(
      ".workbar-artifact-preview .artifact-panel-body",
    )!;
    artBody.scrollTop = 95;
    fireEvent.scroll(artBody);

    const toolbar = screen.getByRole("toolbar", { name: i18n.t("openTools") });
    fireEvent.click(
      within(toolbar).getByRole("button", { name: i18n.t("files") }),
    );

    // Switch back to Artifact tab
    fireEvent.click(within(toolbar).getByRole("button", { name: "report.md" }));
    await waitFor(() => expect(artBody.scrollTop).toBe(95));
    expect(screen.getByText("Artifact body line")).toBeTruthy();
  });

  it("keeps Turn 1, Turn 2, and Workspace Git review as independent tabs with separate state", async () => {
    const sessionId = "sess-rev";
    const sessionPath = "/workspace/sess-rev.jsonl";
    const turn1Detail: WebTurnChangesDetail = {
      version: 1,
      sessionId,
      promptEntryId: "turn-1",
      state: "complete",
      fileCount: 2,
      additions: 2,
      deletions: 2,
      files: [
        {
          path: "src/t1-a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          diffTruncated: false,
          diff: "@@ -1 +1 @@\n-old1a\n+new1a\n",
        },
        {
          path: "src/t1-b.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          diffTruncated: false,
          diff: "@@ -1 +1 @@\n-old1b\n+new1b\n",
        },
      ],
    };
    const turn2Detail: WebTurnChangesDetail = {
      version: 1,
      sessionId,
      promptEntryId: "turn-2",
      state: "complete",
      fileCount: 1,
      additions: 1,
      deletions: 1,
      files: [
        {
          path: "src/t2-a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          diffTruncated: false,
          diff: "@@ -1 +1 @@\n-old2a\n+new2a\n",
        },
      ],
    };
    vi.spyOn(WebClient.prototype, "turnChanges").mockImplementation(
      async (_sid, _sp, promptEntryId) =>
        promptEntryId === "turn-1"
          ? { ok: true, changes: turn1Detail }
          : { ok: true, changes: turn2Detail },
    );

    const view = render(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "review",
        requestRevision: 1,
      }),
    );

    // Open Turn 1 Review
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "review",
        requestRevision: 1,
        externalOpenRequest: {
          revision: 40,
          sessionId,
          sessionPath,
          kind: "review",
          promptEntryId: "turn-1",
          turnLabel: "Turn 1",
          filePath: "src/t1-a.ts",
        },
      }),
    );
    await waitFor(() => expect(screen.getByText("new1a")).toBeTruthy());

    // Change Turn 1 selected file to t1-b.ts
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "src/t1-b.ts" },
    });
    await waitFor(() => expect(screen.getByText("new1b")).toBeTruthy());

    // Open Turn 2 Review
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "review",
        requestRevision: 1,
        externalOpenRequest: {
          revision: 41,
          sessionId,
          sessionPath,
          kind: "review",
          promptEntryId: "turn-2",
          turnLabel: "Turn 2",
          filePath: "src/t2-a.ts",
        },
      }),
    );
    await waitFor(() => expect(screen.getByText("new2a")).toBeTruthy());

    const toolbar = screen.getByRole("toolbar", { name: i18n.t("openTools") });
    expect(
      within(toolbar).getByRole("button", { name: i18n.t("changeEvidence") }),
    ).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "Turn 1" }),
    ).toBeTruthy();
    expect(
      within(toolbar).getByRole("button", { name: "Turn 2" }),
    ).toBeTruthy();

    // Switch back to Turn 1 -> keeps src/t1-b.ts selected
    fireEvent.click(within(toolbar).getByRole("button", { name: "Turn 1" }));
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
      "src/t1-b.ts",
    );

    // Switch to Workspace Git Review -> shows workspace diff
    fireEvent.click(
      within(toolbar).getByRole("button", { name: i18n.t("changeEvidence") }),
    );
    expect(screen.getByRole("button", { name: "src/ws.ts" })).toBeTruthy();
  });

  it("shows 500ms historical diff hover preview on TurnChangesCard and cancels cleanly", async () => {
    vi.useFakeTimers();
    const changes: WebTurnChanges = {
      version: 1,
      sessionId: "sess-hover",
      promptEntryId: "prompt-hover",
      state: "complete",
      fileCount: 1,
      files: [
        {
          path: "src/hovered.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
        },
      ],
      additions: 1,
      deletions: 1,
    };
    const spy = vi.spyOn(WebClient.prototype, "turnChanges").mockResolvedValue({
      ok: true,
      changes: {
        ...changes,
        files: [
          {
            path: "src/hovered.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            diffTruncated: false,
            diff: "@@ -1 +1 @@\n-beforeHover\n+afterHover\n",
          },
        ],
      },
    });

    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TurnChangesCard, {
          changes,
          sessionPath: "/workspace/sess-hover.jsonl",
          onReview: () => {},
        }),
      ),
    );

    const row = screen.getByRole("button", { name: /src\/hovered\.ts/u });

    // Leaving before 500ms must not fetch
    fireEvent.mouseEnter(row);
    await act(() => vi.advanceTimersByTimeAsync(300));
    fireEvent.mouseLeave(row);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(spy).not.toHaveBeenCalled();

    // Hovering for 500ms fetches and opens preview
    fireEvent.mouseEnter(row);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(spy).toHaveBeenCalledWith(
      "sess-hover",
      "/workspace/sess-hover.jsonl",
      "prompt-hover",
      expect.any(AbortSignal),
      "src/hovered.ts",
    );
    await act(async () => {});
    expect(
      screen.getByRole("region", { name: i18n.t("changeDiff") }),
    ).toBeTruthy();
    expect(screen.getByText("afterHover")).toBeTruthy();

    // Escape closes popover
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("region", { name: i18n.t("changeDiff") }),
    ).toBeNull();
  });

  it("routes local Markdown links to WorkbarLinkContext without calling artifacts.open when enabled", () => {
    const workbarOpen = vi.fn();
    const artifactOpen = vi.fn();
    const md = "[Spec](docs/spec.md)";

    // Enabled ArtifactContext + WorkbarLinkContext -> routes to Workbar
    const view = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ArtifactContext.Provider,
          {
            value: {
              open: artifactOpen,
              parent: "parent-h",
              sessionId: "s1",
              disabled: false,
            },
          },
          createElement(
            WorkbarLinkContext.Provider,
            { value: workbarOpen },
            createElement(Markdown, null, md),
          ),
        ),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Spec/u }));
    expect(workbarOpen).toHaveBeenCalledWith("docs/spec.md", "parent-h");
    expect(artifactOpen).not.toHaveBeenCalled();

    // Disabled ArtifactContext -> stays disabled even with WorkbarLinkContext
    view.rerender(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ArtifactContext.Provider,
          {
            value: {
              open: artifactOpen,
              disabled: true,
            },
          },
          createElement(
            WorkbarLinkContext.Provider,
            { value: workbarOpen },
            createElement(Markdown, null, md),
          ),
        ),
      ),
    );
    expect(screen.queryByRole("button", { name: /Spec/u })).toBeNull();
  });

  it("enters auto-fullscreen on <768px mobile viewport and closes cleanly on exit/back", () => {
    mockMatchMedia(true);
    const onClose = vi.fn();
    const { container } = render(renderWorkbar({ onClose }));
    const aside = container.querySelector<HTMLElement>(".workbar-panel")!;
    expect(aside.dataset.fullscreen).toBe("true");
    expect(aside.dataset.autoFullscreen).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reserves the new browser page identity synchronously before the frame renders", () => {
    const onReady = vi.fn();
    const { container } = render(
      createElement(
        Providers,
        null,
        createElement(BrowserPanel, {
          tabId: "browser",
          active: true,
          onReady,
        }),
      ),
    );
    const opener = onReady.mock.calls.at(-1)?.[0] as
      | ((url: string) => string | undefined)
      | undefined;
    expect(opener).toBeTypeOf("function");

    let targetPageId: string | undefined;
    act(() => {
      targetPageId = opener?.("https://example.com/docs");
    });
    expect(targetPageId).toBeTruthy();
    const root = container.querySelector<HTMLElement>(
      "[data-openpi-browser-target]",
    );
    expect(root?.dataset.openpiBrowserTarget).toBe(targetPageId);
    expect(root?.getAttribute("aria-busy")).toBe("true");
    expect(root?.dataset.openpiBrowserTarget).toBeTruthy();

    const frame = root?.querySelector("iframe");
    expect(frame?.dataset.openpiBrowserPage).toBe(
      root?.dataset.openpiBrowserTarget,
    );
    expect(screen.getByText(/Loading page/i)).toBeTruthy();
  });

  it("keeps the active document on split and reserves room for a tab in each pane", () => {
    const dock = dockFromTabsState({
      ...initialWorkbarTabs("files"),
      tabs: ["files", "review"],
      active: "review",
    });
    const next = splitDockPane(dock);
    expect(next.panes[0]).toEqual(dock.panes[0]);
    expect(next.panes[1]).toMatchObject({
      active: null,
      tabs: [],
      launcherOpen: true,
    });
    expect(next.focusedPaneId).toBe(next.panes[1]?.id);
    for (const width of [360, 390, 520, 648]) {
      expect(visiblePaneRatio(0.2, width) * width).toBeGreaterThanOrEqual(
        179.99,
      );
      expect((1 - visiblePaneRatio(0.8, width)) * width).toBeGreaterThanOrEqual(
        179.99,
      );
    }
  });

  it("guards split panes below 360px, clamps floating windows, and closes tabs on middle click", async () => {
    const base = dockFromTabsState(initialWorkbarTabs("files"));
    expect(splitDockPane(base, undefined, undefined, 359).panes.length).toBe(1);
    expect(splitDockPane(base, undefined, undefined, 360).panes.length).toBe(2);

    const floated = floatTabInDock(
      dockFromTabsState({
        ...initialWorkbarTabs("files"),
        tabs: ["files", "review"],
        active: "review",
      }),
      "review",
    );
    const moved = moveDockFloat(floated, "review", 9999, 9999, {
      width: 800,
      height: 600,
    });
    const floatWidth = floated.floats[0]!.width;
    const floatHeight = floated.floats[0]!.height;
    expect(moved.floats[0]?.x).toBe(800 - floatWidth - 12);
    expect(moved.floats[0]?.y).toBe(600 - floatHeight - 12);

    const shrunk = clampDockFloats(moved, { width: 400, height: 320 });
    expect(shrunk.floats[0]?.x).toBe(12);
    expect(shrunk.floats[0]?.y).toBe(12);

    const sessionId = "sess-mid";
    const sessionPath = "/workspace/sess-mid.jsonl";
    const onClose = vi.fn();
    render(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "files",
        onClose,
        externalOpenRequest: {
          revision: 1,
          sessionId,
          sessionPath,
          kind: "file",
          path: "src/close-me.ts",
        },
      }),
    );
    const fileTabBtn = screen.getByRole("button", { name: "close-me.ts" });
    fireEvent(
      fileTabBtn,
      new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "close-me.ts" })).toBeNull(),
    );
  });

  it("re-selects initialFilePath on navigationRevision bump without clearing viewed marks and auto-unifies single-side diffs", async () => {
    const sessionId = "sess-nav-rev";
    const sessionPath = "/workspace/sess-nav-rev.jsonl";
    const navSnapshot: WebGitReviewSnapshot = {
      repositoryRoot: "/workspace",
      currentBranch: "main",
      baseBranch: null,
      comparison: "unstaged",
      revision: "ws-rev-nav",
      files: [
        {
          path: "src/a.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          diffTruncated: false,
          diff: "@@ -10,2 +10,2 @@ function fnA()\n-oldA\n+newA\n",
        },
        {
          path: "src/b.ts",
          status: "added",
          additions: 2,
          deletions: 0,
          diffTruncated: false,
          diff: "@@ -0,0 +1,2 @@\n+line1\n+line2\n",
        },
      ],
      additions: 3,
      deletions: 1,
      truncated: false,
    };
    const view = render(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "review",
        requestRevision: 1,
        reviewSnapshot: navSnapshot,
        externalOpenRequest: {
          revision: 1,
          sessionId,
          sessionPath,
          kind: "review",
          filePath: "src/a.ts",
        },
      }),
    );

    await waitFor(() => expect(screen.getByText("newA")).toBeTruthy());
    // Preserves full @@ hunk header
    expect(screen.getByText("@@ -10,2 +10,2 @@ function fnA()")).toBeTruthy();

    // Mark src/a.ts viewed, then manually switch to src/b.ts
    const markViewedCheckbox = screen.getByRole("checkbox", {
      name: i18n.t("gitReviewMarkCurrentViewed", { path: "src/a.ts" }),
    }) as HTMLInputElement;
    fireEvent.click(markViewedCheckbox);
    expect(markViewedCheckbox.checked).toBe(true);

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("gitReviewBackToFiles") }),
    );
    fireEvent.click(screen.getByRole("button", { name: /b\.ts/u }));
    await waitFor(() => expect(screen.getByText("line1")).toBeTruthy());

    // Re-open src/a.ts via a new revision -> switches back to src/a.ts AND preserves viewed state
    view.rerender(
      renderWorkbar({
        sessionId,
        sessionPath,
        requestedTool: "review",
        requestRevision: 1,
        reviewSnapshot: navSnapshot,
        externalOpenRequest: {
          revision: 2,
          sessionId,
          sessionPath,
          kind: "review",
          filePath: "src/a.ts",
        },
      }),
    );
    await waitFor(() => expect(screen.getByText("newA")).toBeTruthy());
    expect(
      (
        screen.getByRole("checkbox", {
          name: i18n.t("gitReviewMarkCurrentViewed", { path: "src/a.ts" }),
        }) as HTMLInputElement
      ).checked,
    ).toBe(true);

    // DiffCodePreview auto-unifies pure-add files and disables split button
    cleanup();
    render(
      createElement(
        Providers,
        null,
        createElement(DiffCodePreview, {
          file: navSnapshot.files[1]!,
        }),
      ),
    );
    const splitBtn = screen.getByRole("button", {
      name: i18n.t("diffSplit"),
    }) as HTMLButtonElement;
    expect(splitBtn.disabled).toBe(true);
    expect(splitBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps TurnChangesCard diff popover open while pointer enters the popover after row mouseleave", async () => {
    vi.useFakeTimers();
    const changes: WebTurnChanges = {
      version: 1,
      sessionId: "s-pop",
      promptEntryId: "p-pop",
      state: "complete",
      fileCount: 1,
      additions: 1,
      deletions: 0,
      files: [
        {
          path: "src/pop.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
        },
      ],
    };
    const onPreviewFileDiff = vi.fn().mockResolvedValue({
      ok: true,
      changes: {
        ...changes,
        files: [
          {
            ...changes.files[0]!,
            diff: "@@ -1 +1 @@\n+popLine\n",
          },
        ],
      },
    });
    render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TurnChangesCard, {
          changes,
          sessionPath: "/ws/s.jsonl",
          onReview: vi.fn(),
          onPreviewFileDiff,
        }),
      ),
    );
    const row = screen.getByRole("button", { name: /src\/pop\.ts/u });
    fireEvent.mouseEnter(row);
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    const popover = screen.getByRole("region", { name: i18n.t("changeDiff") });
    fireEvent.mouseLeave(row);
    fireEvent.mouseEnter(popover);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(
      screen.queryByRole("region", { name: i18n.t("changeDiff") }),
    ).toBeTruthy();

    fireEvent.mouseLeave(popover);
    expect(
      screen.queryByRole("region", { name: i18n.t("changeDiff") }),
    ).toBeNull();
  });

  it("defers Markdown code collapse & local link buttons while streaming, toggles unwrap tooltip, and respects 1s copy cooldown", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const longCode = Array.from(
      { length: 14 },
      (_, i) => `const x${i} = ${i};`,
    ).join("\n");
    const md = `[Plan](docs/plan.md)\n\n\`\`\`ts\n${longCode}\n\`\`\``;
    const onOpen = vi.fn();

    const view = render(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ArtifactContext.Provider,
          { value: { open: vi.fn(), sessionId: "s", disabled: false } },
          createElement(
            Markdown,
            {
              streaming: true,
              onOpenInWorkbar: onOpen,
            },
            md,
          ),
        ),
      ),
    );

    // Streaming: local link is plain text (no button), long code block is NOT collapsible yet
    expect(screen.queryByRole("button", { name: /Plan/u })).toBeNull();
    expect(
      view.container.querySelector(".markdown-code-block[data-collapsible]"),
    ).toBeNull();

    // Settled: local link is clickable button, long code block is collapsible
    view.rerender(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          ArtifactContext.Provider,
          { value: { open: vi.fn(), sessionId: "s", disabled: false } },
          createElement(
            Markdown,
            {
              streaming: false,
              onOpenInWorkbar: onOpen,
            },
            md,
          ),
        ),
      ),
    );
    expect(screen.getByRole("button", { name: /Plan/u })).toBeTruthy();
    expect(
      view.container.querySelector(".markdown-code-block[data-collapsible]"),
    ).toBeTruthy();

    // Wrap tooltip toggles between wrap and unwrap
    const wrapBtn = screen.getByRole("button", { name: i18n.t("wrapCode") });
    fireEvent.click(wrapBtn);
    expect(
      screen
        .getByRole("button", { name: "Unwrap lines" })
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Copy ignores duplicate clicks during 1000ms feedback window
    const copyBtn = screen.getByRole("button", { name: i18n.t("copyCode") });
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedBtn = screen.getByRole("button", {
      name: i18n.t("copiedCode"),
    });
    fireEvent.click(copiedBtn);
    expect(writeText).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(
      screen.getByRole("button", { name: i18n.t("copyCode") }),
    ).toBeTruthy();
  });
});
