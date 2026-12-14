// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />

import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor as rtlWaitFor,
  screen,
  within,
} from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  WebGitReviewFile,
  WebSnapshot,
} from "../../web/protocol/types.ts";
import { App } from "../../web/ui/src/app/App.tsx";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import {
  loadWorkbarPositions,
  saveWorkbarPositions,
  WORKBAR_POSITION_STORAGE_KEY,
} from "../../web/ui/src/features/workbar/workbar-position-storage.ts";
import { i18n } from "../../web/ui/src/i18n.ts";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import { createWebStore, webStore } from "../../web/ui/src/store/web-store.ts";
import { installCheckVisibilityFixture } from "./check-visibility-fixture.ts";
import {
  enterPrompt,
  promptStart,
  readPrompt,
} from "./composer-editor-fixture.ts";

installCheckVisibilityFixture();
const waitFor = <T>(callback: () => T | Promise<T>) =>
  rtlWaitFor(callback, { interval: 2 });
const truncation = {
  bytes: 0,
  maxBytes: 4 * 1024 * 1024,
  messagesTruncated: 0,
  messagePartsOmitted: 0,
  entriesOmitted: 0,
  modelsOmitted: 0,
  sessionsOmitted: 0,
  workspacesOmitted: 0,
  truncated: false,
};
const original = webStore.getState();
const originalViewportWidth = window.innerWidth;

function snapshot(path = "/workspace/a.jsonl", id = "session-a"): WebSnapshot {
  return {
    protocolVersion: 1,
    preferences: { theme: "system" },
    generatedAt: "2026-09-30T12:00:00Z",
    cursor: 1,
    currentSessionId: id,
    currentSessionPath: path,
    workspaces: [{ path: "/workspace", name: "Workspace", current: true }],
    sessions: [],
    models: [],
    runtime: { status: "idle", capabilities: {} },
    truncation,
    selectedSession: {
      id,
      path,
      cwd: "/workspace",
      bytes: 1,
      truncation,
      entries: [
        {
          id: "prompt",
          type: "message",
          timestamp: "2026-09-30T12:00:00Z",
          message: { role: "user", content: "Hello" },
        },
      ],
    },
  };
}

beforeEach(() => {
  // Node 26 defines its own global localStorage; the app must use jsdom's.
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  // Each test starts without positions remembered by an earlier test.
  localStorage.removeItem(WORKBAR_POSITION_STORAGE_KEY);
  vi.spyOn(original.actions, "start").mockImplementation(() => {});
  vi.spyOn(original.actions, "stop").mockImplementation(() => {});
  vi.spyOn(WebClient.prototype, "pendingQuestions").mockResolvedValue({
    pending: null,
  });
  vi.spyOn(WebClient.prototype, "gitReview").mockResolvedValue({
    ok: false,
    reason: "not_git_repository",
  });
  vi.spyOn(WebClient.prototype, "workspaceFiles").mockResolvedValue({
    path: ".",
    entries: [{ name: "README.md", path: "README.md", kind: "file" }],
    truncated: false,
  });
  vi.spyOn(WebClient.prototype, "releaseFileListing").mockResolvedValue({});
  vi.spyOn(WebClient.prototype, "resolveArtifact").mockImplementation(
    async (_session, reference) => ({ handle: reference }),
  );
  vi.spyOn(WebClient.prototype, "releaseArtifact").mockResolvedValue({});
  vi.spyOn(WebClient.prototype, "artifactMetadata").mockResolvedValue({
    identity: "v1",
  });
  vi.spyOn(WebClient.prototype, "artifactPreview").mockImplementation(
    async (sessionId, handle) => ({
      artifact: {
        sessionId,
        handle,
        name: "README.md",
        path: "/workspace/README.md",
        revision: "a".repeat(64),
        bytes: 20,
        preview: "text",
        editable: true,
      },
      identity: "v1",
      text: "# Read me\n\nWorkspace content",
      truncated: false,
    }),
  );
  const current = snapshot();
  webStore.setState(
    {
      ...createWebStore().getState(),
      actions: original.actions,
      snapshot: current,
      connection: "connected",
      selectedWorkspace: "/workspace",
      selectedPath: current.selectedSession!.path,
    },
    true,
  );
});

afterEach(() => {
  cleanup();
  webStore.setState(original, true);
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: originalViewportWidth,
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function select(path: string, id = "session-a") {
  await act(async () =>
    webStore.setState({
      snapshot: snapshot(path, id),
      selectedPath: path,
      sessionSwitching: false,
    }),
  );
}

async function open(tool: "files" | "browser" | "review") {
  const workbar = document.querySelector<HTMLElement>(".workbar-panel");
  const trigger =
    workbar && !workbar.hidden
      ? within(workbar).getByRole("button", {
          name: i18n.t("openTools"),
        })
      : screen.getAllByRole("button", {
          name: i18n.t("openTools"),
        })[0]!;
  const menu = trigger.getAttribute("aria-haspopup") === "menu";
  fireEvent.click(trigger);
  const picker = await screen.findByRole(menu ? "menu" : "region", {
    name: i18n.t("openTools"),
  });
  if (!menu && tool === "files") {
    fireEvent.click(
      within(picker).getByRole("button", {
        name: new RegExp(`^${i18n.t("workbarWorkspaceFiles")}`),
      }),
    );
    return;
  }
  if (!menu)
    fireEvent.click(
      within(picker).getByRole("button", { name: i18n.t("workbarMoreTools") }),
    );
  const options = menu
    ? picker
    : await screen.findByRole("menu", { name: i18n.t("workbarMoreTools") });
  fireEvent.click(
    within(options).getByRole("menuitem", {
      name: new RegExp(
        `^${i18n.t(tool === "review" ? "changeEvidence" : tool)}`,
      ),
    }),
  );
}

// File listings and git review both publish through a timer, then React commits
// on a later task. waitFor/findByRole arm their deadline on that same timer
// phase. After a Windows runner stalls past the deadline, the timeout callback
// is already queued behind the read and rejects before the commit. A check-phase
// turn plus act() sees a result that landed in that batch. Absence still fails
// at the same 1s budget; this does not extend it.
async function paintFrame() {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await act(async () => {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  });
}

async function paintedRole(
  container: {
    getByRole: typeof screen.getByRole;
    queryByRole: typeof screen.queryByRole;
  },
  role: Parameters<typeof screen.getByRole>[0],
  name?: string | RegExp,
) {
  const options = name === undefined ? undefined : { name };
  const deadline = Date.now() + 1_000;
  for (;;) {
    await paintFrame();
    const found = container.queryByRole(role, options);
    if (found) return found;
    if (Date.now() >= deadline) return container.getByRole(role, options);
  }
}

async function painted(assert: () => void) {
  const deadline = Date.now() + 1_000;
  let failure: unknown;
  for (;;) {
    await paintFrame();
    try {
      assert();
      return;
    } catch (error) {
      failure = error;
      if (Date.now() >= deadline) throw failure;
    }
  }
}

it("uses the transcript viewport for docking and leaves the full height to trajectory", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const widths = { shell: 1075, viewport: 1067 };
  const clientWidth = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "clientWidth",
  )!.get!;
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
    function (this: Element) {
      if (this.matches(".conversation-shell")) return widths.shell;
      if (this.matches(".transcript-surface > .conversation"))
        return widths.viewport;
      return clientWidth.call(this);
    },
  );
  const view = render(createElement(Providers, null, createElement(App)));
  const shell = view.container.querySelector<HTMLElement>(
    ".conversation-shell",
  )!;
  const panel = () => shell.querySelector('[data-session-panel="docked"]');
  expect(panel()).toBeNull();
  widths.viewport = 1068;
  await act(async () => {
    shell.classList.add("resized");
  });
  await waitFor(() => expect(panel()).toBeTruthy());
  expect(shell.style.getPropertyValue("--session-panel-shift")).toBe("316px");
  fireEvent.click(screen.getByRole("tab", { name: i18n.t("trajectory") }));
  expect(panel()).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("sessionOverview") }),
  );
  expect(document.querySelector('[data-session-panel="overlay"]')).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: i18n.t("chatView") }));
  expect(panel()).toBeTruthy();
  expect(document.querySelector('[data-session-panel="overlay"]')).toBeNull();
});

it("dismisses only the focused Files tooltip before its preview and Workbar, leaving outside Settings Escape alone", async () => {
  const current = snapshot("/workspace/tooltip-escape.jsonl", "tooltip-escape");
  webStore.setState({
    snapshot: current,
    selectedPath: current.selectedSession!.path,
  });
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selector: string,
  ) {
    // jsdom has no native Popover API; expose Astryx's visible fallback.
    if (selector === ":popover-open")
      return this instanceof HTMLElement && this.style.display === "block";
    return matches.call(this, selector);
  });
  const view = render(
    createElement(
      Providers,
      null,
      createElement("input", { "aria-label": "Settings input" }),
      createElement(App),
    ),
  );
  await open("files");
  fireEvent.click(await paintedRole(screen, "button", "README.md"));
  await paintedRole(screen, "heading", "Read me");
  const workbar = view.container.querySelector<HTMLElement>(".workbar-panel")!;
  const preview = view.container.querySelector<HTMLElement>(".artifact-panel")!;
  const copy = within(preview).getByRole("button", {
    name: i18n.t("copyFilePath"),
  });
  fireEvent.keyDown(document.activeElement!, { key: "Tab" });
  act(() => copy.focus());
  expect(document.activeElement).toBe(copy);
  fireEvent.mouseEnter(copy);
  const tooltip = (await screen.findByText(i18n.t("copyFilePath"))).closest(
    '[role="tooltip"]',
  )!;
  await painted(() => expect(tooltip.matches(":popover-open")).toBe(true));
  expect(fireEvent.keyDown(copy, { key: "Escape" })).toBe(false);
  expect(tooltip.isConnected && tooltip.matches(":popover-open")).toBe(false);
  expect(view.container.querySelector(".artifact-panel")).toBe(preview);
  expect(workbar.hidden).toBe(false);
  const settings = screen.getByRole("textbox", { name: "Settings input" });
  act(() => settings.focus());
  fireEvent.keyDown(settings, { key: "Escape" });
  expect(document.activeElement).toBe(settings);
  expect(view.container.querySelector(".artifact-panel")).toBe(preview);
  expect(workbar.hidden).toBe(false);
  act(() => copy.focus());
  fireEvent.pointerDown(copy, { pointerType: "mouse" });
  expect(fireEvent.keyDown(copy, { key: "Escape" })).toBe(false);
  expect(view.container.querySelector(".artifact-panel")).toBeNull();
  expect(workbar.hidden).toBe(false);
  const search = screen.getByRole("button", { name: i18n.t("filesSearch") });
  fireEvent.click(search);
  const input = screen.getByRole("textbox", { name: i18n.t("filesSearch") });
  act(() => input.focus());
  expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
  expect(
    screen.queryByRole("textbox", { name: i18n.t("filesSearch") }),
  ).toBeNull();
  expect(view.container.querySelector(".workbar-panel")).not.toBeNull();
  act(() => search.focus());
  expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(false);
  expect(view.container.querySelector(".workbar-panel")).toBeNull();
});

it("restores a comparison source, filter and reading position after reloading the selected diff for the exact Session", async () => {
  const file: WebGitReviewFile = {
    path: "src/example.ts",
    status: "modified",
    additions: 1,
    deletions: 1,
    diffTruncated: false,
    diffLoaded: true,
    diff: "@@ -1 +1 @@\n-old\n+new\n",
  };
  let resolveRestoredFile!: (file: WebGitReviewFile) => void;
  let restoring = false;
  vi.mocked(WebClient.prototype.gitReview).mockImplementation(
    async (_session, path, _signal, options) => {
      const files =
        options?.file && restoring
          ? [
              await new Promise<WebGitReviewFile>((resolve) => {
                resolveRestoredFile = resolve;
              }),
            ]
          : [
              restoring && path === "/workspace/a.jsonl"
                ? { ...file, diffLoaded: false, diff: "" }
                : file,
            ];
      return {
        ok: true,
        ...(options?.file ? { summaryRevision: options.revision } : {}),
        snapshot: {
          repositoryRoot: "/workspace",
          currentBranch: "main",
          baseBranch: null,
          comparison: options?.source ?? "unstaged",
          revision: "a".repeat(64),
          additions: 1,
          deletions: 1,
          truncated: false,
          files,
        },
      };
    },
  );
  const view = render(createElement(Providers, null, createElement(App)));
  await open("review");
  const scope = () =>
    within(view.container.querySelector<HTMLElement>(".workbar-panel")!);
  fireEvent.change(scope().getByRole("combobox"), {
    target: { value: "staged" },
  });
  await painted(() =>
    expect(
      vi.mocked(WebClient.prototype.gitReview).mock.calls.at(-1)?.[3]?.source,
    ).toBe("staged"),
  );
  fireEvent.change(scope().getByRole("searchbox"), {
    target: { value: "example" },
  });
  fireEvent.click(await paintedRole(scope(), "button", /example\.ts/u));
  await paintedRole(scope(), "figure");
  const preview = view.container.querySelector<HTMLElement>(
    ".review-file-preview",
  )!;
  preview.scrollTop = 135;
  fireEvent.scroll(preview);
  await select("/workspace/b.jsonl", "session-b");
  await open("review");
  fireEvent.change(scope().getByRole("combobox"), {
    target: { value: "branch" },
  });
  await painted(() =>
    expect(
      vi.mocked(WebClient.prototype.gitReview).mock.calls.at(-1)?.[3]?.source,
    ).toBe("branch"),
  );
  restoring = true;
  await select("/workspace/a.jsonl");
  await painted(() => expect(resolveRestoredFile).toBeTypeOf("function"));
  expect(scope().queryByRole("figure")).toBeNull();
  await act(async () => resolveRestoredFile(file));
  await paintedRole(scope(), "figure");
  expect(scope().getByRole<HTMLSelectElement>("combobox").value).toBe("staged");
  expect(
    view.container.querySelector<HTMLElement>(".review-file-preview")!
      .scrollTop,
  ).toBe(135);
  fireEvent.click(
    scope().getByRole("button", { name: i18n.t("gitReviewBackToFiles") }),
  );
  expect(scope().getByRole<HTMLInputElement>("searchbox").value).toBe(
    "example",
  );
});

it("quotes an exact deleted line through the workbar into the existing chat draft without sending it", async () => {
  const current = snapshot("/workspace/feedback.jsonl", "session-feedback");
  webStore.setState({
    snapshot: current,
    selectedPath: current.selectedSession!.path,
  });
  const send = vi
    .spyOn(original.actions, "sendPrompt")
    .mockResolvedValue(false);
  vi.mocked(WebClient.prototype.gitReview).mockResolvedValue({
    ok: true,
    snapshot: {
      repositoryRoot: "/workspace",
      currentBranch: "main",
      baseBranch: null,
      comparison: "unstaged",
      revision: "a".repeat(64),
      additions: 1,
      deletions: 1,
      truncated: false,
      files: [
        {
          path: "src/example.ts",
          status: "modified",
          additions: 1,
          deletions: 1,
          diffTruncated: false,
          diff: "@@ -10 +10 @@\n-old exact text\n+new text\n",
        },
      ],
    },
  });
  const view = render(createElement(Providers, null, createElement(App)));
  const composer = view.container.querySelector<HTMLElement>(
    ".composer [data-composer-input]",
  )!;
  enterPrompt(composer, "Please reconsider this.");
  await open("review");
  fireEvent.click(await paintedRole(screen, "button", /example\.ts/u));
  fireEvent.click(
    screen.getByRole("button", {
      name: i18n.t("reviewSelectOldLine", { line: 10 }),
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("reviewQuoteLine") }),
  );
  await waitFor(() => expect(document.activeElement).toBe(composer));
  expect(view.container.querySelector(".composer [data-composer-input]")).toBe(
    composer,
  );
  expect(readPrompt(composer)).toContain("Please reconsider this.\n\n");
  expect(readPrompt(composer)).toContain(
    i18n.t("sourceFeedbackOld", {
      path: "src/example.ts",
      line: 10,
    }),
  );
  expect(readPrompt(composer)).toContain("> old exact text");
  expect(promptStart(composer)).toBe(readPrompt(composer).length);
  expect(send).not.toHaveBeenCalled();
});

it("keeps one composer and its draft through focused tools and Back to chat", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot("/workspace/focused.jsonl", "session-focused");
  webStore.setState({
    snapshot: current,
    selectedPath: current.selectedSession!.path,
  });
  vi.mocked(WebClient.prototype.gitReview).mockResolvedValue({
    ok: true,
    snapshot: {
      repositoryRoot: "/workspace",
      currentBranch: "main",
      baseBranch: null,
      comparison: "unstaged",
      revision: "a".repeat(64),
      additions: 0,
      deletions: 0,
      truncated: false,
      files: [],
    },
  });
  const view = render(createElement(Providers, null, createElement(App)));
  const composer = view.container.querySelector<HTMLElement>(
    ".composer [data-composer-input]",
  )!;
  enterPrompt(composer, "Draft beside my work");
  await open("review");
  fireEvent.click(screen.getByRole("button", { name: "Fullscreen" }));
  expect(
    view.container
      .querySelector(".app-shell")
      ?.classList.contains("workbar-fullscreen"),
  ).toBe(true);
  expect(view.container.querySelector(".composer [data-composer-input]")).toBe(
    composer,
  );
  fireEvent.click(screen.getByRole("button", { name: "Exit fullscreen" }));
  await waitFor(() => expect(document.activeElement).toBe(composer));
  expect(
    view.container
      .querySelector(".app-shell")
      ?.classList.contains("workbar-fullscreen"),
  ).toBe(false);
  expect(readPrompt(composer)).toBe("Draft beside my work");
  expect(view.container.querySelectorAll(".composer")).toHaveLength(1);
});

it("hydrates saved widths, clamps small windows without saving, and saves explicit keyboard resizing once", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot();
  current.preferences = {
    theme: "system",
    sidebarWidth: 400,
    auxiliaryWidth: 620,
  };
  webStore.setState({ snapshot: current });
  const save = vi
    .spyOn(original.actions, "savePreferences")
    .mockImplementation(async (patch) => {
      webStore.setState({
        snapshot: {
          ...current,
          preferences: {
            ...current.preferences,
            sidebarWidth:
              patch.sidebarWidth ?? current.preferences.sidebarWidth,
            auxiliaryWidth:
              patch.auxiliaryWidth === "auto"
                ? 520
                : (patch.auxiliaryWidth ?? current.preferences.auxiliaryWidth),
          },
        },
      });
    });
  const view = render(createElement(Providers, null, createElement(App)));
  const shell = view.container.querySelector<HTMLElement>(".app-shell")!;
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("400px");
  expect(shell.style.getPropertyValue("--auxiliary-width")).toBe("620px");
  await act(async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 900,
    });
    window.dispatchEvent(new Event("resize"));
  });
  expect(save).not.toHaveBeenCalled();
  await act(async () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1600,
    });
    window.dispatchEvent(new Event("resize"));
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("400px");
  await open("browser");
  fireEvent.keyDown(
    screen.getByRole("separator", { name: i18n.t("resizeSidebar") }),
    { key: "ArrowLeft" },
  );
  fireEvent.keyDown(
    screen.getByRole("separator", { name: i18n.t("resizeWorkbar") }),
    { key: "ArrowRight" },
  );
  await waitFor(() =>
    expect(save).toHaveBeenCalledExactlyOnceWith({
      sidebarWidth: 384,
      auxiliaryWidth: 604,
    }),
  );
  view.unmount();
  const reloaded = render(createElement(Providers, null, createElement(App)));
  const reloadedShell =
    reloaded.container.querySelector<HTMLElement>(".app-shell")!;
  expect(reloadedShell.style.getPropertyValue("--sidebar-width")).toBe("384px");
  expect(reloadedShell.style.getPropertyValue("--auxiliary-width")).toBe(
    "604px",
  );
  expect(save).toHaveBeenCalledOnce();
});

// More than 32 full-App selections already take ~19 seconds on Windows CI.
// Budget for that workload without changing the default for ordinary UI cases.
it("bounds remembered tools to 32 exact Session identities while keeping a recently revisited position", async () => {
  const view = render(createElement(Providers, null, createElement(App)));
  await open("browser");
  fireEvent.change(
    screen.getByRole("textbox", { name: i18n.t("browserAddress") }),
    {
      target: { value: "https://example.com/remembered" },
    },
  );
  // Fill the remaining 31 slots through the persisted position store rather
  // than 31 full UI round-trips, so the bound is not limited by render speed.
  view.unmount();
  saveWorkbarPositions([
    ...loadWorkbarPositions(),
    ...Array.from({ length: 31 }, (_, offset) => ({
      sessionId: `cache-${offset + 1}`,
      sessionPath: `/workspace/cache-${offset + 1}.jsonl`,
      tool: "browser" as const,
      requestRevision: 1,
      open: true,
      reading: {},
    })),
  ]);
  expect(loadWorkbarPositions().map((position) => position.sessionId)).toEqual([
    "session-a",
    ...Array.from({ length: 31 }, (_, offset) => `cache-${offset + 1}`),
  ]);
  webStore.setState({
    snapshot: snapshot("/workspace/cache-31.jsonl", "cache-31"),
    selectedPath: "/workspace/cache-31.jsonl",
  });
  const reloaded = render(createElement(Providers, null, createElement(App)));
  await select("/workspace/a.jsonl");
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: i18n.t("browserAddress"),
    }).value,
  ).toBe("https://example.com/remembered");
  await select("/workspace/cache-32.jsonl", "cache-32");
  await open("browser");
  await select("/workspace/cache-1.jsonl", "cache-1");
  expect(reloaded.container.querySelector(".workbar-panel")).toBeNull();
  await select("/workspace/cache-2.jsonl", "cache-2");
  expect(reloaded.container.querySelector(".workbar-panel")).not.toBeNull();
  await select("/workspace/a.jsonl");
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: i18n.t("browserAddress"),
    }).value,
  ).toBe("https://example.com/remembered");
  await select("/workspace/a.jsonl", "replacement-session");
  expect(reloaded.container.querySelector(".workbar-panel")).toBeNull();
}, 20_000);

it("restores the reading position of the same file after inspecting subagents", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot();
  current.runtime.capabilities = {
    subagents: {
      items: [
        {
          id: "child",
          title: "Inspect files",
          status: "running",
          createdAt: 1,
        },
      ],
      omitted: 0,
      truncated: false,
    },
  };
  webStore.setState({ snapshot: current });
  const view = render(createElement(Providers, null, createElement(App)));
  await open("files");
  fireEvent.click(await paintedRole(screen, "button", "README.md"));
  await paintedRole(screen, "heading", "Read me");
  const reading = () =>
    view.container.querySelector<HTMLElement>(".artifact-panel-body");
  reading()!.scrollTop = 175;
  fireEvent.scroll(reading()!);
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("sessionOverview") }),
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: new RegExp("^" + i18n.t("subagentDetails")),
    }),
  );
  const panel = await screen.findByRole("complementary", {
    name: i18n.t("subagentDetails"),
  });
  expect(view.container.querySelector(".workbar-panel")).toBeNull();
  fireEvent.click(within(panel).getByRole("button", { name: i18n.t("close") }));
  await paintedRole(screen, "heading", "Read me");
  expect(reading()?.scrollTop).toBe(175);
  expect(
    view.container.querySelector(".workbar-tab[data-active=true]")?.textContent,
  ).toContain("README.md");
});

it("reattaches a Session's file position after a copied same-ID Session, releasing the old preview", async () => {
  const view = render(createElement(Providers, null, createElement(App)));
  await open("files");
  fireEvent.click(await paintedRole(screen, "button", "README.md"));
  await paintedRole(screen, "heading", "Read me");
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("filesShowTree") }),
  );
  const tree = screen.getByRole("region", { name: i18n.t("filesExplorer") });
  const preview = view.container.querySelector<HTMLElement>(
    ".artifact-panel-body",
  )!;
  tree.scrollTop = 84;
  preview.scrollTop = 175;
  fireEvent.scroll(tree);
  fireEvent.scroll(preview);
  fireEvent.change(
    screen.getByRole("textbox", { name: i18n.t("filesSearch") }),
    { target: { value: "README" } },
  );
  await select("/workspace/copy.jsonl");
  expect(view.container.querySelector(".workbar-panel")).toBeNull();
  expect(vi.mocked(WebClient.prototype.releaseArtifact)).toHaveBeenCalledWith(
    "session-a",
    "README.md",
  );
  await open("browser");
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: i18n.t("browserAddress"),
    }).value,
  ).toBe("");
  await select("/workspace/a.jsonl");
  await paintedRole(screen, "heading", "Read me");
  expect(view.container.querySelectorAll(".workbar-panel")).toHaveLength(1);
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: i18n.t("filesSearch"),
    }).value,
  ).toBe("README");
  await painted(() =>
    expect(
      screen.getByRole("region", { name: i18n.t("filesExplorer") }).scrollTop,
    ).toBe(84),
  );
  expect(
    view.container.querySelector<HTMLElement>(".artifact-panel-body")!
      .scrollTop,
  ).toBe(175);
  expect(
    vi.mocked(WebClient.prototype.resolveArtifact),
  ).toHaveBeenLastCalledWith(
    "session-a",
    "README.md",
    undefined,
    expect.any(AbortSignal),
  );
});

it("preserves browser address and tabs through detachment without retaining live iframe DOM", async () => {
  const view = render(createElement(Providers, null, createElement(App)));
  await open("browser");
  const address = screen.getByRole<HTMLInputElement>("textbox", {
    name: i18n.t("browserAddress"),
  });
  fireEvent.change(address, { target: { value: "https://example.com/first" } });
  fireEvent.submit(address.closest("form")!);
  const frame = view.container.querySelector("iframe")!;
  const pageDocument = frame.contentDocument!;
  const html =
    pageDocument.documentElement ??
    pageDocument.appendChild(pageDocument.createElement("html"));
  const pageInput = pageDocument.createElement("input");
  html.appendChild(pageInput);
  pageInput.value = "Unsubmitted page form";
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("browserAddTab") }),
  );
  fireEvent.change(
    screen.getByRole("textbox", { name: i18n.t("browserAddress") }),
    { target: { value: "https://example.com/unsent" } },
  );
  expect(frame.isConnected).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("browser") }));
  expect(
    view.container.querySelector("[data-tool=browser]:not([hidden]) iframe"),
  ).toBe(frame);
  expect(frame.contentDocument?.querySelector("input")?.value).toBe(
    "Unsubmitted page form",
  );
  fireEvent.click(
    screen.getByRole("button", { name: `${i18n.t("browser")} 2` }),
  );
  await select("/workspace/b.jsonl", "session-b");
  expect(frame.isConnected).toBe(false);
  expect(view.container.querySelector("iframe")).toBeNull();
  await select("/workspace/a.jsonl");
  expect(
    view.container.querySelectorAll('.workbar-tab[data-kind="browser"]'),
  ).toHaveLength(2);
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: i18n.t("browserAddress"),
    }).value,
  ).toBe("https://example.com/unsent");
  expect(
    view.container.querySelector("[data-tool=browser]:not([hidden]) iframe"),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: i18n.t("browser") }));
  expect(view.container.querySelector("iframe")?.getAttribute("src")).toBe(
    "https://example.com/first",
  );
});

it.each([true, false])(
  "restores the last acknowledged width and mode after a failed drag (auto=%s)",
  async (auto) => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1600,
    });
    const current = snapshot();
    current.preferences = {
      theme: "system",
      sidebarWidth: 296,
      auxiliaryWidth: 520,
      auxiliaryWidthAuto: auto,
      chatWidth: 820,
      chatWidthAuto: auto,
    };
    webStore.setState({ snapshot: current });
    const save = vi
      .spyOn(original.actions, "savePreferences")
      .mockRejectedValue(new Error("offline"));
    const view = render(createElement(Providers, null, createElement(App)));
    await open("browser");
    const shell = view.container.querySelector<HTMLElement>(".app-shell")!;
    const width = () => shell.style.getPropertyValue("--auxiliary-width");
    expect(width()).toBe(auto ? "720px" : "520px");
    expect(
      document.documentElement.style.getPropertyValue(
        "--conversation-content-width",
      ),
    ).toBe(auto ? "clamp(680px, 64cqi, 880px)" : "820px");
    const handle = screen.getByRole("separator", {
      name: i18n.t("resizeWorkbar"),
    });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(width()).toBe(auto ? "704px" : "504px");
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({
        auxiliaryWidth: auto ? 704 : 504,
      }),
    );
    await waitFor(() => expect(width()).toBe(auto ? "720px" : "520px"));
  },
);

it("restores adaptive sizing on reset and preserves it when a new drag is cancelled", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot();
  current.preferences = {
    theme: "system",
    auxiliaryWidth: 520,
    auxiliaryWidthAuto: false,
  };
  webStore.setState({ snapshot: current });
  const save = vi
    .spyOn(original.actions, "savePreferences")
    .mockResolvedValue(undefined);
  const view = render(createElement(Providers, null, createElement(App)));
  await open("browser");
  const width = () =>
    view.container
      .querySelector<HTMLElement>(".app-shell")!
      .style.getPropertyValue("--auxiliary-width");
  expect(width()).toBe("520px");
  const handle = screen.getByRole("separator", {
    name: i18n.t("resizeWorkbar"),
  });
  fireEvent.doubleClick(handle);
  await waitFor(() =>
    expect(save).toHaveBeenCalledExactlyOnceWith({ auxiliaryWidth: "auto" }),
  );
  expect(width()).toBe("720px");
  Object.assign(handle, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => false,
  });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 4, clientX: 880 });
  fireEvent.pointerMove(handle, { pointerId: 4, clientX: 1000 });
  expect(width()).toBe("600px");
  fireEvent.keyDown(handle, { key: "Escape" });
  expect(width()).toBe("720px");
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1440,
  });
  fireEvent(window, new Event("resize"));
  await waitFor(() => expect(width()).toBe("648px"));
  expect(save).toHaveBeenCalledOnce();
});
it("keeps a resized width when save completes with a stale refreshed snapshot", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot();
  current.preferences = {
    theme: "system",
    sidebarWidth: 296,
    auxiliaryWidth: 520,
  };
  webStore.setState({ snapshot: current });
  const save = vi
    .spyOn(original.actions, "savePreferences")
    .mockImplementation(async () => {
      // A refresh already in flight can still return the earlier saved width.
      webStore.setState({ snapshot: { ...current } });
    });
  const view = render(createElement(Providers, null, createElement(App)));
  const shell = view.container.querySelector<HTMLElement>(".app-shell")!;
  fireEvent.keyDown(
    screen.getByRole("separator", { name: i18n.t("resizeSidebar") }),
    { key: "Enter" },
  );
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("280px");
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("280px");
});

it("keeps the latest operator width when later snapshots contain an older saved choice", async () => {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1600,
  });
  const current = snapshot();
  current.preferences = {
    theme: "system",
    sidebarWidth: 280,
    auxiliaryWidth: 520,
  };
  webStore.setState({ snapshot: current });
  const save = vi
    .spyOn(original.actions, "savePreferences")
    .mockImplementation(async (patch) => {
      webStore.setState({
        snapshot: {
          ...current,
          preferences: {
            ...current.preferences,
            sidebarWidth:
              patch.sidebarWidth ?? current.preferences.sidebarWidth,
            auxiliaryWidth:
              patch.auxiliaryWidth === "auto"
                ? 520
                : (patch.auxiliaryWidth ?? current.preferences.auxiliaryWidth),
          },
        },
      });
    });
  const view = render(createElement(Providers, null, createElement(App)));
  const shell = view.container.querySelector<HTMLElement>(".app-shell")!;
  const handle = screen.getByRole("separator", {
    name: i18n.t("resizeSidebar"),
  });
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  await waitFor(() =>
    // 520 is the untouched host default, so the auto (45%) width is not saved.
    expect(save).toHaveBeenCalledExactlyOnceWith({ sidebarWidth: 296 }),
  );
  fireEvent.keyDown(handle, { key: "Enter" });
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith({ sidebarWidth: 280 }),
  );
  await act(async () => {
    webStore.setState({
      snapshot: {
        ...current,
        cursor: 3,
        preferences: { ...current.preferences, sidebarWidth: 296 },
      },
    });
  });
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("280px");
  expect(save).toHaveBeenCalledTimes(2);
});

it.each([264, 300])(
  "renders the canonical saved sidebar width %i and supports keyboard minimum 264",
  async (width) => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1600,
    });
    const current = snapshot();
    current.preferences = {
      theme: "system",
      sidebarWidth: width,
      auxiliaryWidth: 520,
    };
    webStore.setState({ snapshot: current });
    const save = vi
      .spyOn(original.actions, "savePreferences")
      .mockResolvedValue(undefined);
    const view = render(createElement(Providers, null, createElement(App)));
    const shell = view.container.querySelector<HTMLElement>(".app-shell")!;
    const handle = screen.getByRole("separator", {
      name: i18n.t("resizeSidebar"),
    });
    expect(shell.style.getPropertyValue("--sidebar-width")).toBe(`${width}px`);
    expect(handle.getAttribute("aria-valuemin")).toBe("264");
    fireEvent.keyDown(handle, { key: "Home" });
    expect(shell.style.getPropertyValue("--sidebar-width")).toBe("264px");
    if (width !== 264)
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith({ sidebarWidth: 264 }),
      );
  },
);
