// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGitReview } from "../../web/ui/src/features/review/use-git-review.ts";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import type {
  WebGitReviewResult,
  WebGitReviewSnapshot,
  WebSessionProjection,
} from "../../web/protocol/types.ts";
import { ReviewCheckpoints } from "../../web/ui/src/features/review/review-checkpoints.ts";
import { ReviewPanel } from "../../web/ui/src/features/review/ReviewPanel.tsx";
import {
  WorkbarReadingContext,
  type WorkbarReadingState,
} from "../../web/ui/src/features/workbar/workbar-reading-state.ts";
import { i18n } from "../../web/ui/src/i18n.ts";

const revision = "a".repeat(64);
const snapshot: WebGitReviewSnapshot = {
  repositoryRoot: "/workspace",
  currentBranch: "feature",
  baseBranch: "refs/heads/release",
  comparison: "unstaged",
  revision,
  additions: 2,
  deletions: 2,
  truncated: false,
  files: ["first.txt", "second.txt"].map((path) => ({
    path,
    status: "modified",
    additions: 1,
    deletions: 1,
    diff: `@@ -1 +1 @@\n-old ${path}\n+new ${path}\n`,
    diffLoaded: true,
    diffTruncated: false,
  })),
};

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        private callback: (
          entries: { contentRect: { width: number } }[],
        ) => void,
      ) {}
      observe(element: Element) {
        if (element.classList.contains("review-panel"))
          this.callback([{ contentRect: { width: 900 } }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function node(
  reading: WorkbarReadingState,
  next = snapshot,
  baseRef?: string,
  checkpoints?: ReviewCheckpoints,
  readFile?: ReturnType<typeof useGitReview>["readFile"],
) {
  return createElement(
    I18nextProvider,
    { i18n },
    createElement(
      WorkbarReadingContext.Provider,
      { value: reading },
      createElement(ReviewPanel, {
        embedded: true,
        initialFilePath: next.files[0]?.path,
        readingScope: `workspace:${next.comparison}`,
        onClose: () => {},
        review: {
          result: { ok: true, snapshot: next },
          source: next.comparison,
          baseRef,
          checkpoints,
          readFile,
          loading: false,
          error: null,
          refresh: async () => {},
        },
      }),
    ),
  );
}

function checkbox(path: string) {
  return screen.getByRole<HTMLInputElement>("checkbox", {
    name: i18n.t("gitReviewMarkViewed", { path }),
  });
}

it("requires an explicit viewed decision and checking a different row does not open it", async () => {
  const reading: WorkbarReadingState = {};
  render(node(reading));
  await screen.findByRole("figure");
  expect(checkbox("first.txt").checked).toBe(false);
  fireEvent.click(checkbox("second.txt"));
  expect(checkbox("second.txt").checked).toBe(true);
  expect(screen.getByRole("figure").textContent).toContain("new first.txt");
  expect(reading.review?.viewed).toEqual({ revision, paths: ["second.txt"] });
  fireEvent.click(screen.getByRole("button", { name: "first.txt" }));
  expect(checkbox("first.txt").checked).toBe(false);
  fireEvent.click(checkbox("second.txt"));
  expect(reading.review?.viewed?.paths).toEqual([]);
});

it("lets the operator mark and undo the current diff in a single-column panel", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(
        private callback: (
          entries: { contentRect: { width: number } }[],
        ) => void,
      ) {}
      observe(element: Element) {
        if (element.classList.contains("review-panel"))
          this.callback([{ contentRect: { width: 480 } }]);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const reading: WorkbarReadingState = {};
  render(node(reading));
  expect(
    screen.queryByRole("checkbox", {
      name: i18n.t("gitReviewMarkViewed", { path: "first.txt" }),
    }),
  ).toBeNull();
  const current = screen.getByRole<HTMLInputElement>("checkbox", {
    name: i18n.t("gitReviewMarkCurrentViewed", { path: "first.txt" }),
  });
  expect(current.checked).toBe(false);
  fireEvent.click(current);
  expect(current.checked).toBe(true);
  expect(reading.review?.viewed?.paths).toEqual(["first.txt"]);
  expect(screen.getByRole("figure").textContent).toContain("new first.txt");
  fireEvent.click(current);
  expect(current.checked).toBe(false);
  expect(reading.review?.viewed?.paths).toEqual([]);
});

it("preserves explicit marks across filters and same-revision refresh but clears after confirming latest", async () => {
  const reading: WorkbarReadingState = {};
  const view = render(node(reading));
  fireEvent.click(checkbox("second.txt"));
  fireEvent.change(screen.getByRole("searchbox"), {
    target: { value: "first" },
  });
  expect(
    screen.queryByRole("checkbox", {
      name: i18n.t("gitReviewMarkViewed", { path: "second.txt" }),
    }),
  ).toBeNull();
  view.rerender(node(reading, { ...snapshot }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  expect(checkbox("second.txt").checked).toBe(true);
  view.rerender(node(reading, { ...snapshot, revision: "b".repeat(64) }));
  expect(checkbox("second.txt").checked).toBe(true);
  expect(reading.review?.viewed?.revision).toBe(revision);
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("gitReviewShowLatest") }),
  );
  await waitFor(() => expect(checkbox("second.txt").checked).toBe(false));
  expect(reading.review?.viewed).toBeUndefined();
});

it("clears viewed marks on source or explicit base change even when a fixture revision is equal", async () => {
  const reading: WorkbarReadingState = {};
  const view = render(node(reading));
  fireEvent.click(checkbox("second.txt"));
  view.rerender(
    node(reading, { ...snapshot, comparison: "branch" }, "refs/heads/release"),
  );
  await waitFor(() => expect(checkbox("second.txt").checked).toBe(false));
  fireEvent.click(checkbox("second.txt"));
  view.rerender(
    node(reading, { ...snapshot, comparison: "branch" }, "refs/heads/main"),
  );
  await waitFor(() => expect(checkbox("second.txt").checked).toBe(false));
  expect(reading.review?.viewed).toBeUndefined();
});

it("restores only the same displayed revision after the Review component is reacquired", async () => {
  const reading: WorkbarReadingState = {};
  const first = render(node(reading));
  fireEvent.click(checkbox("second.txt"));
  first.unmount();
  const restored = render(node(reading));
  expect(checkbox("second.txt").checked).toBe(true);
  restored.unmount();
  render(node(reading, { ...snapshot, revision: "c".repeat(64) }));
  await waitFor(() => expect(checkbox("second.txt").checked).toBe(false));
  expect(reading.review?.viewed).toBeUndefined();
});

it("remembers at most 200 marks and can unmark at the limit to view another loaded file", async () => {
  const files = Array.from({ length: 201 }, (_, index) => ({
    ...snapshot.files[0]!,
    path: `file-${String(index).padStart(3, "0")}.txt`,
  }));
  const reading: WorkbarReadingState = {
    review: {
      scope: "workspace:unstaged:",
      source: "unstaged",
      selected: null,
      query: "",
      collapsedDirectories: [],
      visibleFiles: 300,
      listScroll: 0,
      previewScroll: 0,
      viewed: { revision, paths: files.map((file) => file.path) },
    },
  };
  render(node(reading, { ...snapshot, files }));
  expect(reading.review?.viewed?.paths).toHaveLength(200);
  expect(checkbox(files[200]!.path).disabled).toBe(true);
  expect(checkbox(files[0]!.path).disabled).toBe(false);
  expect(
    screen.getByText(i18n.t("gitReviewViewedLimit", { count: 200 })),
  ).toBeTruthy();
  fireEvent.click(checkbox(files[0]!.path));
  expect(checkbox(files[200]!.path).disabled).toBe(false);
  fireEvent.click(checkbox(files[200]!.path));
  expect(reading.review?.viewed?.paths).toHaveLength(200);
  expect(reading.review?.viewed?.paths).not.toContain(files[0]!.path);
  expect(reading.review?.viewed?.paths).toContain(files[200]!.path);
});

it("only previously viewed files with a confirmed later edit need review", async () => {
  const reading: WorkbarReadingState = {};
  const version = (v: string) => ({
    ...snapshot,
    revision: v,
    verification: {
      leafEntryId: v,
      runs: [],
      files: snapshot.files.map(({ path }, i) => ({
        path,
        status: "stale" as const,
        reason: "edited" as const,
        lastEditEntryId: i ? "unchanged" : v,
      })),
    },
  });
  const view = render(node(reading, version("old")));
  fireEvent.click(checkbox("first.txt"));
  fireEvent.click(checkbox("second.txt"));
  view.unmount();
  const restored = render(node(reading, version("old")));
  expect(checkbox("first.txt").checked).toBe(true);
  restored.rerender(node(reading, version("latest")));
  fireEvent.click(screen.getByRole("button", { name: "Show latest diff" }));
  expect(checkbox("first.txt").checked).toBe(false);
  expect(checkbox("second.txt").checked).toBe(false);
  const tag = await screen.findByRole("button", {
    name: /first.txt .*Review again/u,
  });
  expect(
    screen.queryByRole("button", { name: /second.txt .*Review again/u }),
  ).toBeNull();
  fireEvent.click(tag);
  expect(screen.getByText(/Then edited/u)).toBeTruthy();
});

it("captures only on Viewed and shows a reverted line without changing verification or persisted reading state", () => {
  const reading: WorkbarReadingState = {};
  const store = new ReviewCheckpoints();
  store.reset("index");
  const version = (revision: string, text: string) => ({
    ...snapshot,
    revision,
    comparisonIdentity: "index",
    verification: {
      leafEntryId: "leaf",
      runs: [],
      files: [{ path: "first.txt", status: "fresh" as const }],
    },
    files: [
      {
        ...snapshot.files[0]!,
        diff: "@@ -2 +2 @@\n-old\n+full-only\n",
        reviewText: {
          available: true as const,
          text,
          bytes: text.length,
          contentIdentity: revision,
          gitBase: "oid",
        },
      },
    ],
  });
  const old = version("old", "reviewed-sentinel\nold\n");
  const latest = version("new", "restored\nfull-only\n");
  const view = render(node(reading, old, undefined, store));
  const since = () =>
    screen.getByRole<HTMLButtonElement>("button", {
      name: i18n.t("gitReviewSinceLast"),
    });
  expect(since().disabled).toBe(true);
  fireEvent.click(checkbox("first.txt"));
  expect(JSON.stringify(reading)).not.toContain("reviewed-sentinel");
  view.rerender(node(reading, latest, undefined, store));
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("gitReviewShowLatest") }),
  );
  expect(screen.getByRole("figure").textContent).not.toContain(
    "reviewed-sentinel",
  );
  const tag = screen.getByRole("button", { name: /first.txt .*Review again/u });
  expect(tag.textContent).toContain(i18n.t("reviewStatus_fresh"));
  fireEvent.click(since());
  expect(screen.getByRole("figure").textContent).toContain("reviewed-sentinel");
  expect(screen.getByRole("figure").textContent).toContain("restored");
  expect(tag.textContent).toContain(i18n.t("reviewStatus_fresh"));
  fireEvent.click(checkbox("first.txt"));
  expect(screen.getByText(i18n.t("gitReviewSinceUnchanged"))).toBeTruthy();
  expect(screen.queryByText(/Review again/u)).toBeNull();
  view.unmount();
  const reloaded = new ReviewCheckpoints();
  reloaded.reset("index");
  render(node(reading, latest, undefined, reloaded));
  expect(checkbox("first.txt").checked).toBe(true);
  expect(since().disabled).toBe(true);
  expect(screen.getByRole("figure").textContent).toContain("full-only");
  expect(screen.getByText(/No review baseline in memory/u)).toBeTruthy();
});

it("shows evicted baselines beside the full patch and never infers a reversion from pagination", () => {
  const store = new ReviewCheckpoints();
  store.reset("scope");
  const content = {
    available: true as const,
    gitBase: "oid",
    contentIdentity: "hash",
    bytes: 1,
    text: "a",
  };
  store.mark("scope", "first.txt", true, content);
  for (let i = 0; i < 64; i++)
    store.mark("scope", "missing-" + i, true, content);
  const page = {
    ...snapshot,
    comparisonIdentity: "scope",
    listComplete: true,
    files: [{ ...snapshot.files[0]!, reviewText: content }],
  };
  const reading = {};
  const view = render(
    node(reading, { ...page, nextOffset: 1 }, undefined, store),
  );
  expect(screen.getByText(/evicted.*Showing full diff/u)).toBeTruthy();
  expect(screen.getByRole("figure").textContent).toContain("new first.txt");
  expect(screen.queryByText(i18n.t("gitReviewPreviouslyReviewed"))).toBeNull();
  view.rerender(node(reading, page, undefined, store));
  expect(screen.getByText(i18n.t("gitReviewPreviouslyReviewed"))).toBeTruthy();
  expect(
    screen.getByText(/missing-0 · File was moved, deleted, or is unavailable/u),
  ).toBeTruthy();
});

function mountWorkspace(initialFilePath?: string) {
  vi.useFakeTimers();
  let review!: ReturnType<typeof useGitReview>;
  function Panel({ cwd }: { cwd: string }) {
    const selected: WebSessionProjection = {
      id: "same",
      path: "/sessions/same.jsonl",
      cwd,
      entries: [],
      bytes: 0,
      truncation: {
        truncated: false,
        maxBytes: 1024,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    };
    review = useGitReview(selected, 1);
    return createElement(ReviewPanel, {
      review,
      initialFilePath,
      embedded: true,
      onClose: () => {},
    });
  }
  const panel = (cwd: string) =>
    createElement(I18nextProvider, { i18n }, createElement(Panel, { cwd }));
  const view = render(panel("/a"));
  return { current: () => review, move: () => view.rerender(panel("/b")) };
}

function summary(revision: string) {
  return {
    ok: true as const,
    snapshot: {
      ...snapshot,
      revision,
      comparisonIdentity: "index",
      files: snapshot.files.map((file) => ({
        ...file,
        diff: "",
        diffLoaded: false,
      })),
      verification: {
        leafEntryId: revision,
        runs: [],
        files: [{ path: "first.txt", status: "fresh" as const }],
      },
    },
  };
}

const detail = (revision: string) => ({
  ok: true as const,
  summaryRevision: revision,
  snapshot: {
    ...summary(revision).snapshot,
    files: [
      {
        ...snapshot.files[0]!,
        diff: "@@ -1 +1 @@\n-old\n+" + revision + "\n",
        reviewText: {
          available: true as const,
          text: revision,
          bytes: revision.length,
          contentIdentity: revision,
          gitBase: "oid",
        },
      },
    ],
  },
});

it("drops the mounted pinned detail and Viewed marks when only cwd changes", async () => {
  vi.spyOn(WebClient.prototype, "gitReview")
    .mockResolvedValueOnce(summary("workspace-A"))
    .mockResolvedValueOnce(detail("workspace-A"))
    .mockResolvedValueOnce(summary("workspace-B"))
    .mockResolvedValueOnce(detail("workspace-B"));
  const panel = mountWorkspace("first.txt");
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByRole("figure").textContent).toContain("workspace-A");
  fireEvent.click(checkbox("first.txt"));
  expect(checkbox("first.txt").checked).toBe(true);
  panel.move();
  expect(screen.queryByRole("figure")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByRole("figure").textContent).toContain("workspace-B");
  expect(checkbox("first.txt").checked).toBe(false);
});

it("keeps R2 verification when a delayed R1 Viewed capture reports revision_changed", async () => {
  let finish!: (value: WebGitReviewResult) => void;
  const read = vi
    .spyOn(WebClient.prototype, "gitReview")
    .mockResolvedValueOnce(summary("R1"))
    .mockResolvedValueOnce(detail("R1"))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(summary("R2"))
    .mockResolvedValueOnce(detail("R2"))
    .mockRejectedValue(new Error("unexpected refresh"));
  const panel = mountWorkspace();
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(panel.current().result).toEqual(summary("R1"));
  fireEvent.click(checkbox("second.txt"));
  expect(read.mock.calls[2]?.[3]).toMatchObject({
    file: "second.txt",
    revision: "R1",
  });
  await act(() => panel.current().refresh());
  expect(panel.current().result).toEqual(summary("R2"));
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("gitReviewShowLatest") }),
    );
  });
  expect(screen.getByRole("figure").textContent).toContain("R2");
  await act(async () => finish({ ok: false, reason: "revision_changed" }));
  expect(panel.current().checkpoints.lookup("index", "second.txt").reason).toBe(
    "concurrent_change",
  );
  expect(panel.current().result).toEqual(summary("R2"));
  expect(read).toHaveBeenCalledTimes(5);
});

it.each(["binary", "truncated", "error"])(
  "does not promise a full patch for a %s preview",
  async (kind) => {
    const store = new ReviewCheckpoints();
    store.reset("index");
    const file = {
      ...snapshot.files[0]!,
      diff: "",
      binary: kind === "binary",
      diffLoaded: kind !== "error",
      diffTruncated: kind === "truncated",
    };
    const view = render(
      node(
        {},
        { ...snapshot, comparisonIdentity: "index", files: [file] },
        undefined,
        store,
        async () => {
          throw new Error("detail unavailable");
        },
      ),
    );
    if (kind === "error") await screen.findByRole("alert");
    else
      expect(
        screen.getAllByText(
          i18n.t(
            kind === "binary" ? "gitReviewBinary" : "gitReviewDiffTruncated",
          ),
        ).length,
      ).toBeGreaterThan(0);
    const status = view.container.querySelector(".review-scope [role=status]");
    expect(status?.textContent).toContain(
      i18n.t("gitReviewCheckpointIncomplete"),
    );
    expect(status?.textContent).not.toContain("Showing full diff");
  },
);
