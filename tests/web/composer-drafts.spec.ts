// @vitest-environment jsdom

import { WorkbarPanel } from "../../web/ui/src/features/workbar/WorkbarPanel.tsx";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor as rtlWaitFor,
  screen,
} from "@testing-library/react";
import { type ComponentProps, createElement } from "react";
import { I18nextProvider } from "react-i18next";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import type {
  WebPromptAdmissionState,
  WebSnapshot,
} from "../../web/protocol/types.ts";
import { Composer } from "../../web/ui/src/features/composer/Composer.tsx";
import * as draftStorageModule from "../../web/ui/src/features/composer/composer-draft-storage.ts";
import {
  type ComposerDraft,
  type ComposerDraftStorage,
  createComposerDraftMemory,
} from "../../web/ui/src/features/composer/composer-drafts.ts";
import type { StagedPromptFile } from "../../web/ui/src/features/composer/file-attachments.ts";
import type { StagedPromptImage } from "../../web/ui/src/features/composer/image-attachments.ts";
import { i18n } from "../../web/ui/src/i18n.ts";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import type { EventStreamOptions } from "../../web/ui/src/protocol/event-stream.ts";
import { createWebStore } from "../../web/ui/src/store/web-store.ts";
import {
  enterPrompt,
  isPromptDisabled,
  isPromptReadOnly,
  promptStart,
  readPrompt,
} from "./composer-editor-fixture.ts";

const waitFor = <T>(
  callback: () => T | Promise<T>,
  options?: Parameters<typeof rtlWaitFor>[1],
) => rtlWaitFor(callback, { interval: 2, ...options });
type Props = ComponentProps<typeof Composer>;
let savedDrafts: Map<string, unknown>;
let storageReadFailure = false;
let storageWriteFailure = false;
const storage: ComposerDraftStorage = {
  async read() {
    if (storageReadFailure) throw new Error("unavailable");
    return Array.from(savedDrafts, ([key, draft]) => ({ key, draft }));
  },
  async write(changes) {
    if (storageWriteFailure) throw new Error("quota");
    for (const { key, draft } of changes) {
      if (draft) savedDrafts.set(key, structuredClone(draft));
      else savedDrafts.delete(key);
    }
  },
};
beforeEach(() => {
  savedDrafts = new Map();
  storageReadFailure = false;
  storageWriteFailure = false;
  vi.spyOn(
    draftStorageModule,
    "createBrowserComposerDraftStorage",
  ).mockReturnValue(storage);
});
const dialogMethods = new Map(
  ["showModal", "close"].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name),
  ]),
);
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
afterAll(() => {
  for (const [name, descriptor] of dialogMethods) {
    if (descriptor)
      Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function snapshot(id = "A", path = "/workspace/a.jsonl"): WebSnapshot {
  return {
    protocolVersion: 1,
    generatedAt: "2026-09-26T00:00:00Z",
    cursor: 1,
    preferences: { theme: "system" },
    currentSessionId: id,
    currentSessionPath: path,
    workspaces: [{ path: "/workspace", name: "Workspace", current: true }],
    sessions: [
      {
        id,
        path,
        cwd: "/workspace",
        source: "web-session",
        origin: "web",
        controller: "web",
        readOnly: false,
        name: id,
        modified: "",
        created: "",
        messageCount: 0,
        firstMessage: "",
      },
    ],
    selectedSession: {
      id,
      path,
      cwd: "/workspace",
      entries: [],
      bytes: 0,
      truncation: {
        truncated: false,
        maxBytes: 1,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    },
    models: [],
    runtime: { status: "idle", capabilities: {} },
    truncation: {
      truncated: false,
      maxBytes: 1,
      bytes: 0,
      modelsOmitted: 0,
      sessionsOmitted: 0,
      workspacesOmitted: 0,
    },
  };
}

function setup(overrides: Partial<Props> = {}) {
  const store = createWebStore();
  const sendPrompt = vi.fn(async () => true);
  const sendPromptAsNew = vi.fn(async () => false);
  const acknowledge = vi.fn();
  let props: Props = {
    snapshot: snapshot(),
    selectedPath: "/workspace/a.jsonl",
    selectedWorkspace: "/workspace",
    workspaceDraft: false,
    createdSession: null,
    sessionSwitching: false,
    promptAdmissionPending: false,
    thinkingPendingLevel: null,
    liveRunning: false,
    landing: false,
    activeTurn: null,
    turnCancellationPending: false,
    turnTerminalStatus: null,
    pendingFollowUpsReceipt: null,
    actions: {
      ...store.getState().actions,
      sendPrompt,
      sendPromptAsNew,
      acknowledgePromptAdmissionResolution: acknowledge,
    },
    ...overrides,
  };
  const node = () =>
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        "div",
        null,
        createElement("button", { type: "button" }, "Reader control"),
        createElement(Composer, props),
      ),
    );
  const view = render(node());
  const input = screen.getByRole<HTMLElement>("textbox", {
    name: i18n.t("describeTask"),
  });
  return {
    input,
    sendPrompt,
    sendPromptAsNew,
    acknowledge,
    unmount: view.unmount,
    update(patch: Partial<Props>) {
      props = { ...props, ...patch };
      view.rerender(node());
    },
    select(id: string, path = `/workspace/${id.toLowerCase()}.jsonl`) {
      props = {
        ...props,
        snapshot: snapshot(id, path),
        selectedPath: path,
        workspaceDraft: false,
        createdSession: null,
        sessionSwitching: false,
      };
      view.rerender(node());
    },
  };
}

it("keeps a selected slash command separate from adjacent arguments across Sessions and reload", async () => {
  const commandDiscovery = {
    sessionId: "A",
    status: "ready",
    commands: [
      { name: "plan", source: "extension", availability: "available" },
    ],
    totalAvailable: 1,
    commandsOmitted: 0,
    error: null,
  } satisfies NonNullable<Props["commandDiscovery"]>;
  const first = setup({ commandDiscovery });
  const editor = first.input;
  fireEvent.focus(editor);
  editor.textContent = "/plan ";
  fireEvent.input(editor);
  const chip = () => document.querySelector('[data-composer-command="plan"]');
  expect(chip()).toBeTruthy();
  const line = chip()!.parentElement!;
  line.replaceChildren(chip()!, document.createTextNode("abc"));
  fireEvent.input(editor);
  first.select("B");
  expect(chip()).toBeNull();
  first.select("A");
  expect(chip()).toBeTruthy();
  await waitFor(() =>
    expect([...savedDrafts.values()]).toContainEqual(
      expect.objectContaining({ prompt: "/planabc", commandName: "plan" }),
    ),
  );
  first.unmount();
  const reloaded = setup({ commandDiscovery });
  await waitFor(() => expect(chip()).toBeTruthy());
  fireEvent.keyDown(reloaded.input, { key: "Enter" });
  await waitFor(() =>
    expect(reloaded.sendPrompt).toHaveBeenCalledExactlyOnceWith("/plan abc"),
  );
});

it("does not reinterpret a replacement word that starts with the previous chip name", async () => {
  const view = setup({
    commandDiscovery: {
      sessionId: "A",
      status: "ready",
      commands: [
        { name: "plan", source: "extension", availability: "available" },
      ],
      totalAvailable: 1,
      commandsOmitted: 0,
      error: null,
    },
  });
  enterPrompt(view.input, "/plan ");
  expect(view.input.querySelector("[data-composer-command]")).toBeTruthy();
  enterPrompt(view.input, "/planet");
  expect(view.input.querySelector("[data-composer-command]")).toBeNull();
  fireEvent.keyDown(view.input, { key: "Enter" });
  await waitFor(() =>
    expect(view.sendPrompt).toHaveBeenCalledExactlyOnceWith("/planet"),
  );
});

it("chooses native current-turn steering explicitly and clears only an accepted draft", async () => {
  const current = snapshot();
  current.runtime = { ...current.runtime, status: "running" };
  const turn = {
    sessionId: current.currentSessionId!,
    commandId: "running-turn",
    epoch: 3,
  };
  const sendPrompt = vi.fn(async () => false);
  const view = setup({
    snapshot: current,
    activeTurn: turn,
    liveRunning: true,
    actions: { ...createWebStore().getState().actions, sendPrompt },
  });
  enterPrompt(view.input, "change the approach");
  fireEvent.click(screen.getByRole("button", { name: i18n.t("sendNextTurn") }));
  fireEvent.click(
    screen.getByRole("menuitem", { name: i18n.t("steerCurrentTurn") }),
  );
  fireEvent.keyDown(view.input, { key: "Enter" });
  await waitFor(() =>
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith(
      "change the approach",
      [],
      undefined,
      {
        streamingBehavior: "steer",
        expectedTurnCommandId: "running-turn",
      },
    ),
  );
  expect(readPrompt(view.input)).toBe("change the approach");
  sendPrompt.mockResolvedValueOnce(true);
  fireEvent.keyDown(view.input, { key: "Enter" });
  await waitFor(() => expect(readPrompt(view.input)).toBe(""));
});

it("keeps a steering draft when its turn ends and sends normally only on the next explicit submit", async () => {
  const current = snapshot();
  current.runtime = { ...current.runtime, status: "running" };
  const view = setup({
    snapshot: current,
    activeTurn: {
      sessionId: current.currentSessionId!,
      commandId: "running-turn",
      epoch: 3,
    },
    liveRunning: true,
  });
  enterPrompt(view.input, "keep this instruction");
  fireEvent.click(screen.getByRole("button", { name: i18n.t("sendNextTurn") }));
  fireEvent.click(
    screen.getByRole("menuitem", { name: i18n.t("steerCurrentTurn") }),
  );
  view.update({ activeTurn: null, snapshot: snapshot(), liveRunning: false });
  expect(view.sendPrompt).not.toHaveBeenCalled();
  expect(readPrompt(view.input)).toBe("keep this instruction");
  expect(
    screen.queryByRole("button", { name: i18n.t("steerCurrentTurn") }),
  ).toBeNull();
  fireEvent.keyDown(view.input, { key: "Enter" });
  await waitFor(() =>
    expect(view.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      "keep this instruction",
    ),
  );
});

it("uses the saved follow-up preference and inverts it for one keyboard submission", async () => {
  const current = snapshot();
  current.preferences.followUpBehavior = "steer";
  current.runtime.status = "running";
  const view = setup({
    snapshot: current,
    activeTurn: {
      sessionId: current.currentSessionId!,
      commandId: "active-turn",
      epoch: 3,
    },
    liveRunning: true,
  });
  expect(
    screen.getByRole("button", { name: i18n.t("steerCurrentTurn") }),
  ).toBeTruthy();
  enterPrompt(view.input, "do this next");
  fireEvent.keyDown(view.input, { key: "Enter", metaKey: true });
  await waitFor(() =>
    expect(view.sendPrompt).toHaveBeenLastCalledWith("do this next"),
  );
  await waitFor(() => expect(readPrompt(view.input)).toBe(""));
  enterPrompt(view.input, "change this step");
  fireEvent.keyDown(view.input, { key: "Enter" });
  await waitFor(() =>
    expect(view.sendPrompt).toHaveBeenLastCalledWith(
      "change this step",
      [],
      undefined,
      { streamingBehavior: "steer", expectedTurnCommandId: "active-turn" },
    ),
  );
});

it("shows steering and next-turn queues from exact Session execution facts", () => {
  const current = snapshot();
  current.runtime = { ...current.runtime, status: "running" };
  current.selectedExecution = {
    sessionId: current.selectedSession!.id,
    sessionPath: current.selectedSession!.path,
    status: "running",
    pendingFollowUps: 1,
    queuedMessages: ["next task"],
    pendingSteering: 2,
    steeringMessages: ["use this tool", "inspect the result"],
    liveTools: [],
    liveToolsOmitted: 0,
  };
  setup({
    snapshot: current,
    pendingSteeringReceipt: 9,
    pendingFollowUpsReceipt: 8,
  });
  const queueLabel = `${i18n.t("pendingFollowUpsHint", { count: 1 })} · ${i18n.t("pendingSteeringHint", { count: 2 })}`;
  expect(
    screen.getByRole("region", {
      name: queueLabel,
    }).textContent,
  ).toContain(i18n.t("composerSteeringCount", { count: 2 }));
  fireEvent.click(
    screen.getByRole("button", {
      name: queueLabel,
    }),
  );
  expect(
    screen.getByText(i18n.t("pendingSteeringHint", { count: 2 })),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", {
      name: `${i18n.t("queuedMessageExpand")}: use this tool`,
    }),
  ).toBeDefined();
  expect(
    screen.getByRole("button", {
      name: `${i18n.t("queuedMessageExpand")}: next task`,
    }),
  ).toBeDefined();
});

it("appends exact old-line feedback to the existing draft and focuses it, without opening source tools or sending", () => {
  const view = setup();
  enterPrompt(view.input, "Please check this");
  act(() => screen.getByRole("button", { name: "Reader control" }).focus());
  const feedback = {
    filePath: "src/example.ts",
    side: "old" as const,
    line: 11,
    code: "  return oldValue;",
  };
  view.update({
    addSourcesRequest: {
      sessionId: "A",
      path: "/workspace/a.jsonl",
      revision: 1,
      feedback,
    },
  });
  expect(readPrompt(view.input)).toBe(
    `Please check this\n\n[example.ts](<src/example.ts>) — ${i18n.t("sourceFeedbackOld", { path: "src/example.ts", line: 11 })}\n>   return oldValue;`,
  );
  expect(document.activeElement).not.toBe(view.input);
  return waitFor(() => {
    expect(document.activeElement).toBe(view.input);
    expect(promptStart(view.input)).toBe(readPrompt(view.input).length);
    expect(view.sendPrompt).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

it("does not put stale copied-Session feedback into another draft", () => {
  const view = setup();
  enterPrompt(view.input, "my draft");
  view.update({
    addSourcesRequest: {
      sessionId: "A",
      path: "/workspace/copied-a.jsonl",
      revision: 1,
      feedback: {
        filePath: "example.ts",
        side: "new",
        line: 2,
        code: "newValue",
      },
    },
  });
  expect(readPrompt(view.input)).toBe("my draft");
  expect(view.sendPrompt).not.toHaveBeenCalled();
});

function image(name = "draft.png") {
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
  const file = new File([bytes], name, { type: "image/png" });
  Object.defineProperty(file, "arrayBuffer", {
    configurable: true,
    value: async () => bytes,
  });
  return file;
}

async function paste(file = image()) {
  await act(async () =>
    fireEvent.paste(
      screen.getByRole("textbox", { name: i18n.t("describeTask") }),
      { clipboardData: { files: [file], getData: () => "" } },
    ),
  );
  await screen.findByText(file.name);
}

function recovery() {
  return {
    sessionId: "A",
    sessionPath: "/workspace/a.jsonl",
    content: "original",
    commandId: "unknown-command",
    optimisticKey: "unknown-key",
    phase: "ready" as const,
    images: [
      {
        name: "original.png",
        mimeType: "image/png" as const,
        data: "iVBORw0KGgo=",
      },
    ],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

it("restores Session text, settled images and caret without taking reader focus", async () => {
  const view = setup();
  enterPrompt(view.input, "alpha", 2);
  await paste();
  const reader = screen.getByRole("button", { name: "Reader control" });
  reader.focus();
  view.select("B");
  expect(readPrompt(view.input)).toBe("");
  expect(screen.queryByText("draft.png")).toBeNull();
  enterPrompt(view.input, "bravo");
  act(() => reader.focus());
  view.select("A");
  expect(readPrompt(view.input)).toBe("alpha");
  expect(screen.getByText("draft.png")).toBeTruthy();
  expect(document.activeElement).toBe(reader);
  await act(async () => view.input.focus());
  expect(promptStart(view.input)).toBe(2);
  view.select("B");
  expect(readPrompt(view.input)).toBe("bravo");
});

it("freezes the canonical owner while a requested selection is pending or fails", async () => {
  const view = setup();
  enterPrompt(view.input, "alpha");
  await paste();
  view.update({ selectedPath: "/workspace/b.jsonl", sessionSwitching: true });
  expect(readPrompt(view.input)).toBe("alpha");
  expect(isPromptDisabled(view.input)).toBe(true);
  expect(screen.getByText("draft.png")).toBeTruthy();
  view.update({ selectedPath: "/workspace/a.jsonl", sessionSwitching: false });
  expect(readPrompt(view.input)).toBe("alpha");
  expect(isPromptDisabled(view.input)).toBe(false);
  expect(screen.getByText("draft.png")).toBeTruthy();
});

it("keeps copied same-ID Session files in different draft buckets", async () => {
  const view = setup();
  enterPrompt(view.input, "original file");
  await paste();
  view.select("A", "/workspace/copy.jsonl");
  expect(readPrompt(view.input)).toBe("");
  expect(screen.queryByText("draft.png")).toBeNull();
  enterPrompt(view.input, "copied file");
  view.select("A");
  expect(readPrompt(view.input)).toBe("original file");
  expect(screen.getByText("draft.png")).toBeTruthy();
  view.select("A", "/workspace/copy.jsonl");
  expect(readPrompt(view.input)).toBe("copied file");
});

it.each(["other", "missing"])(
  "uses confirmed native identity when its cwd has a %s workspace registration",
  (registration) => {
    const view = setup();
    enterPrompt(view.input, "A draft");
    const other = snapshot("B", "/unregistered/b.jsonl");
    other.selectedSession!.cwd = "/unregistered";
    other.sessions[0]!.cwd = "/unregistered";
    other.workspaces = [{ path: "/other", name: "Other", current: true }];
    view.update({
      snapshot: other,
      selectedPath: "/unregistered/b.jsonl",
      selectedWorkspace: registration === "other" ? "/other" : null,
    });
    expect(readPrompt(view.input)).toBe("");
    const observer: WebSnapshot = {
      ...other,
      currentSessionId: "A",
      currentSessionPath: "/workspace/a.jsonl",
      sessions: [
        { ...other.sessions[0]!, controller: "none", readOnly: false },
        snapshot().sessions[0]!,
      ],
    };
    view.update({ snapshot: observer });
    expect(readPrompt(view.input)).toBe("");
    expect(isPromptDisabled(view.input) || isPromptReadOnly(view.input)).toBe(
      registration === "missing",
    );
    view.update({ selectedWorkspace: "/workspace" });
    view.select("A");
    expect(readPrompt(view.input)).toBe("A draft");
  },
);

it("retains an editable draft across control loss and a rejected reactivation", async () => {
  const view = setup();
  enterPrompt(view.input, "alpha");
  await paste();
  const observer = snapshot();
  observer.currentSessionId = "B";
  observer.currentSessionPath = "/workspace/b.jsonl";
  observer.sessions[0]!.controller = "none";
  observer.sessions.push(snapshot("B", "/workspace/b.jsonl").sessions[0]!);
  view.update({ snapshot: observer });
  expect(isPromptDisabled(view.input)).toBe(false);
  expect(readPrompt(view.input)).toBe("alpha");
  expect(screen.getByText("draft.png")).toBeTruthy();
  fireEvent.keyDown(view.input, { key: "Enter" });
  expect(view.sendPrompt).not.toHaveBeenCalled();
  view.update({ snapshot: snapshot() });
  expect(isPromptDisabled(view.input)).toBe(false);
  expect(readPrompt(view.input)).toBe("alpha");
});

it.each([true, false])(
  "settles an old Session send (%s) only against its captured draft",
  async (accepted) => {
    const receipt = deferred<boolean>();
    const sendPrompt = vi.fn(() => receipt.promise);
    const view = setup({
      actions: { ...createWebStore().getState().actions, sendPrompt },
    });
    enterPrompt(view.input, "alpha");
    await paste();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
    view.select("B");
    enterPrompt(view.input, "bravo");
    await act(async () => receipt.resolve(accepted));
    expect(readPrompt(view.input)).toBe("bravo");
    view.select("A");
    expect(readPrompt(view.input)).toBe(accepted ? "" : "alpha");
    expect(Boolean(screen.queryByText("draft.png"))).toBe(!accepted);
  },
);

it("does not let an old pending send suppress a different Session draft", async () => {
  const receipt = deferred<boolean>();
  const sendPrompt = vi
    .fn()
    .mockReturnValueOnce(receipt.promise)
    .mockResolvedValue(true);
  const view = setup({
    actions: { ...createWebStore().getState().actions, sendPrompt },
  });
  enterPrompt(view.input, "alpha");
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  view.select("B");
  enterPrompt(view.input, "bravo");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") })),
  );
  expect(sendPrompt.mock.calls.map((args) => args[0])).toEqual([
    "alpha",
    "bravo",
  ]);
  expect(readPrompt(view.input)).toBe("");
  await act(async () => receipt.resolve(false));
  view.select("A");
  expect(readPrompt(view.input)).toBe("alpha");
});

it("preserves attachment edits when the captured send is accepted", async () => {
  const receipt = deferred<boolean>();
  const view = setup({
    actions: {
      ...createWebStore().getState().actions,
      sendPrompt: () => receipt.promise,
    },
  });
  enterPrompt(view.input, "alpha");
  await paste(image("original.png"));
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  fireEvent.click(screen.getByRole("button", { name: /^Remove attachment/u }));
  await paste(image("edited.png"));
  await act(async () => receipt.resolve(true));
  expect(readPrompt(view.input)).toBe("alpha");
  expect(screen.getByText("edited.png")).toBeTruthy();
});

it.each([true, false])(
  "keeps a pending import bound to the canonical owner until confirmation (%s)",
  async (finishBeforeConfirmation) => {
    const view = setup();
    enterPrompt(view.input, "alpha");
    const read = deferred<ArrayBuffer>();
    const file = image("pending.png");
    Object.defineProperty(file, "arrayBuffer", {
      configurable: true,
      value: () => read.promise,
    });
    fireEvent.paste(view.input, {
      clipboardData: { files: [file], getData: () => "" },
    });
    view.update({ selectedPath: "/workspace/b.jsonl", sessionSwitching: true });
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
    if (finishBeforeConfirmation) await act(async () => read.resolve(bytes));
    view.select("B");
    if (!finishBeforeConfirmation) await act(async () => read.resolve(bytes));
    expect(readPrompt(view.input)).toBe("");
    expect(screen.queryByText("pending.png")).toBeNull();
    view.select("A");
    expect(readPrompt(view.input)).toBe("alpha");
    expect(Boolean(screen.queryByText("pending.png"))).toBe(
      finishBeforeConfirmation,
    );
  },
);

it("copies explicit new-session intent without moving A or leaking into an existing B", async () => {
  const view = setup();
  enterPrompt(view.input, "alpha");
  await paste();
  view.update({
    workspaceDraft: true,
    selectedPath: null,
    sessionSwitching: true,
  });
  expect(readPrompt(view.input)).toBe("alpha");
  expect(screen.getByText("draft.png")).toBeTruthy();
  enterPrompt(view.input, "new workspace draft");
  view.select("B");
  expect(readPrompt(view.input)).toBe("");
  expect(screen.queryByText("draft.png")).toBeNull();
  view.select("A");
  expect(readPrompt(view.input)).toBe("alpha");
  view.update({
    workspaceDraft: true,
    selectedPath: null,
    sessionSwitching: true,
  });
  expect(readPrompt(view.input)).toBe("new workspace draft");
  const path = "/workspace/created.jsonl";
  view.update({
    workspaceDraft: false,
    selectedPath: path,
    snapshot: snapshot("created", path),
    sessionSwitching: false,
    createdSession: {
      epoch: 1,
      sessionId: "created",
      sessionPath: path,
      workspacePath: "/workspace",
    },
  });
  expect(readPrompt(view.input)).toBe("new workspace draft");
  expect(screen.getByText("draft.png")).toBeTruthy();
  enterPrompt(view.input, "created Session edit");
  expect(readPrompt(view.input)).toBe("created Session edit");
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") })),
  );
  expect(view.sendPrompt).toHaveBeenCalledWith("created Session edit", [
    expect.objectContaining({ name: "draft.png" }),
  ]);
  expect(readPrompt(view.input)).toBe("");
  view.select("A");
  expect(readPrompt(view.input)).toBe("alpha");
  expect(screen.getByText("draft.png")).toBeTruthy();
});

it.each(["missing", "id", "path", "workspace"])(
  "does not hand a workspace draft to a Session with a %s creation receipt",
  async (mismatch) => {
    const view = setup({ workspaceDraft: true });
    enterPrompt(view.input, "new draft");
    await paste();
    const path = "/workspace/created.jsonl";
    view.update({
      workspaceDraft: false,
      selectedPath: path,
      snapshot: snapshot("created", path),
      createdSession:
        mismatch === "missing"
          ? null
          : {
              epoch: 1,
              sessionId: mismatch === "id" ? "other" : "created",
              sessionPath: mismatch === "path" ? "/workspace/copy.jsonl" : path,
              workspacePath: mismatch === "workspace" ? "/other" : "/workspace",
            },
    });
    expect(readPrompt(view.input)).toBe("");
    expect(screen.queryByText("draft.png")).toBeNull();
    view.update({
      workspaceDraft: true,
      selectedPath: null,
      createdSession: null,
    });
    expect(readPrompt(view.input)).toBe("new draft");
    expect(screen.getByText("draft.png")).toBeTruthy();
  },
);

it("does not overwrite an independent nonempty workspace draft with A", () => {
  const view = setup({ workspaceDraft: true });
  enterPrompt(view.input, "workspace original");
  view.select("A");
  enterPrompt(view.input, "A original");
  view.update({
    workspaceDraft: true,
    selectedPath: null,
    sessionSwitching: true,
  });
  expect(readPrompt(view.input)).toBe("workspace original");
  view.select("A");
  expect(readPrompt(view.input)).toBe("A original");
});

it("clears the first submitted revision after an exact creation handoff", async () => {
  const receipt = deferred<boolean>();
  const view = setup({
    workspaceDraft: true,
    actions: {
      ...createWebStore().getState().actions,
      sendPrompt: () => receipt.promise,
    },
  });
  enterPrompt(view.input, "new draft");
  await paste();
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  const path = "/workspace/created.jsonl";
  view.update({
    workspaceDraft: false,
    snapshot: snapshot("created", path),
    selectedPath: path,
    createdSession: {
      epoch: 1,
      sessionId: "created",
      sessionPath: path,
      workspacePath: "/workspace",
    },
  });
  expect(readPrompt(view.input)).toBe("new draft");
  await act(async () => receipt.resolve(true));
  expect(readPrompt(view.input)).toBe("");
  expect(screen.queryByText("draft.png")).toBeNull();
});

it("restores visible recovery images and sends explicit [] after removing all of them", async () => {
  const view = setup({ promptAdmissionRecovery: recovery() });
  expect(readPrompt(view.input)).toBe("original");
  expect(screen.getByText("original.png")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Remove attachment/u }));
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: i18n.t("sendAsNew") })),
  );
  expect(view.sendPromptAsNew).toHaveBeenCalledExactlyOnceWith("original", []);
});

it("preserves new attachments when late evidence admits the original recovery revision", async () => {
  const original = recovery();
  const view = setup({ promptAdmissionRecovery: original });
  fireEvent.click(screen.getByRole("button", { name: /^Remove attachment/u }));
  await paste(image("new-unsent.png"));
  view.update({
    promptAdmissionRecovery: null,
    promptAdmissionResolution: {
      sessionId: original.sessionId,
      sessionPath: original.sessionPath,
      commandId: original.commandId,
      content: original.content,
      images: original.images,
    },
  });
  expect(readPrompt(view.input)).toBe("original");
  expect(screen.getByText("new-unsent.png")).toBeTruthy();
  expect(view.acknowledge).toHaveBeenCalledExactlyOnceWith(original.commandId);
});

it("clears untouched recovery only for its exact native Session identity", () => {
  const original = recovery();
  const view = setup({ promptAdmissionRecovery: original });
  view.update({
    promptAdmissionRecovery: null,
    promptAdmissionResolution: {
      ...original,
      sessionPath: "/workspace/copy.jsonl",
    },
  });
  expect(readPrompt(view.input)).toBe("original");
  expect(screen.getByText("original.png")).toBeTruthy();
});

it("clears an untouched recovery revision when native acceptance arrives", () => {
  const original = recovery();
  const view = setup({ promptAdmissionRecovery: original });
  view.update({
    promptAdmissionRecovery: null,
    promptAdmissionResolution: original,
  });
  expect(readPrompt(view.input)).toBe("");
  expect(screen.queryByText("original.png")).toBeNull();
});

it("keeps the unknown-admission draft when navigation cancels recovery", () => {
  const view = setup({ promptAdmissionRecovery: recovery() });
  view.update({ promptAdmissionRecovery: null });
  view.select("B");
  view.select("A");
  expect(readPrompt(view.input)).toBe("original");
  expect(screen.getByText("original.png")).toBeTruthy();
});

it("restores a new native recovery command into an empty owner after other drafts were edited", () => {
  const view = setup();
  enterPrompt(view.input, "A draft");
  view.select("B");
  const original = {
    ...recovery(),
    sessionId: "B",
    sessionPath: "/workspace/b.jsonl",
    commandId: "B-command",
    images: [],
  };
  view.update({ promptAdmissionRecovery: original });
  expect(readPrompt(view.input)).toBe("original");
  enterPrompt(view.input, "");
  view.update({ promptAdmissionRecovery: { ...original, phase: "checking" } });
  expect(readPrompt(view.input)).toBe("");
  view.update({ promptAdmissionRecovery: null });
  view.select("A");
  view.select("B");
  view.update({ promptAdmissionRecovery: { ...original, phase: "ready" } });
  expect(readPrompt(view.input)).toBe("");
  view.update({
    promptAdmissionRecovery: {
      ...original,
      commandId: "next-command",
      content: "next draft",
    },
  });
  expect(readPrompt(view.input)).toBe("next draft");
});

it("rejects a 33rd nonempty draft without dropping stored content and allows freeing space", () => {
  const view = setup();
  for (let index = 0; index < 32; index++) {
    view.select(`S${index}`);
    enterPrompt(view.input, `draft ${index}`);
  }
  view.select("extra");
  enterPrompt(view.input, "rejected");
  expect(readPrompt(view.input)).toBe("");
  expect(screen.getByRole("alert").textContent).toBe(i18n.t("draftLimit"));
  view.select("S0");
  expect(readPrompt(view.input)).toBe("draft 0");
  enterPrompt(view.input, "");
  view.select("extra");
  enterPrompt(view.input, "accepted");
  expect(readPrompt(view.input)).toBe("accepted");
});

it("bounds text storage without overwriting the active draft", () => {
  const memory = createComposerDraftMemory();
  const original = memory.edit("A", memory.read("A"), {
    prompt: "a".repeat(512 * 1024),
  })!;
  expect(
    memory.edit("A", original, { prompt: `${original.prompt}b` }),
  ).toBeNull();
  expect(memory.read("A")).toBe(original);
  expect(memory.edit("B", memory.read("B"), { prompt: "b" })).toBeNull();
  const reduced = memory.edit("A", original, { prompt: "a" })!;
  expect(reduced.prompt).toBe("a");
  expect(memory.edit("B", memory.read("B"), { prompt: "b" })?.prompt).toBe("b");
});

it("bounds image bytes across owners and never replaces a destination during handoff", () => {
  const memory = createComposerDraftMemory();
  const picture: StagedPromptImage = {
    id: "image",
    name: "image.png",
    size: 8 * 1024 * 1024,
    mimeType: "image/png",
    data: "",
    previewUrl: "",
  };
  for (
    let index = 0;
    index < draftStorageModule.COMPOSER_DRAFT_LIMITS.imageBytes / picture.size;
    index++
  )
    expect(
      memory.edit(`S${index}`, memory.read(`S${index}`), { images: [picture] }),
    ).not.toBeNull();
  expect(
    memory.edit("extra", memory.read("extra"), { images: [picture] }),
  ).toBeNull();
  const source = memory.read("S0");
  const destination = memory.read("S1");
  expect(memory.move("S0", "S1")).toBe(false);
  expect(memory.read("S0")).toBe(source);
  expect(memory.read("S1")).toBe(destination);
  expect(memory.edit("S0", source, { images: [] })).not.toBeNull();
  expect(
    memory.edit("extra", memory.read("extra"), { images: [picture] }),
  ).not.toBeNull();
});

it("treats caret changes as position, but retyping payload creates a new revision", () => {
  const memory = createComposerDraftMemory();
  const original = memory.edit("A", memory.read("A"), {
    prompt: "alpha",
    caret: 5,
  })!;
  const positioned = memory.edit("A", original, { caret: 2 })!;
  expect(positioned.revision).toBe(original.revision);
  const edited = memory.edit("A", positioned, { prompt: "bravo" })!;
  const retyped = memory.edit("A", edited, { prompt: "alpha" })!;
  expect(retyped.revision).toBeGreaterThan(original.revision);
  expect(memory.clear("A", original.revision)).toBeNull();
  expect(memory.read("A")).toBe(retyped);
});

it("keeps file-only drafts across native Session changes and validates persisted file bytes", async () => {
  const file: StagedPromptFile = {
    id: "file-1",
    name: "notes.txt",
    mimeType: "text/plain",
    size: 3,
    data: btoa("abc"),
    text: "abc",
    extraction: "text",
  };
  const owner = JSON.stringify(["session", "A", "/workspace/a.jsonl"]);
  const other = JSON.stringify(["session", "B", "/workspace/b.jsonl"]);
  const memory = createComposerDraftMemory(storage);
  await memory.ready;
  const staged = memory.edit(owner, memory.read(owner), { files: [file] });
  expect(staged?.prompt).toBe("");
  expect(memory.hasContent()).toBe(true);
  await waitFor(() => expect(savedDrafts.has(owner)).toBe(true));
  const restored = createComposerDraftMemory(storage);
  await restored.ready;
  expect(restored.read(owner).files).toEqual([file]);
  expect(restored.read(other).files).toBeUndefined();
  const unavailable = draftStorageModule.parseStoredComposerDraft(owner, {
    prompt: "keep original",
    caret: 0,
    images: [],
    files: [
      {
        ...file,
        text: undefined,
        extraction: "unavailable",
        extractionError: "encoding",
      },
    ],
  });
  expect(unavailable?.invalid).toBe(false);
  expect(unavailable?.draft.files?.[0]).toMatchObject({
    data: file.data,
    extraction: "unavailable",
    extractionError: "encoding",
  });
  const corrupted = draftStorageModule.parseStoredComposerDraft(owner, {
    prompt: "keep caption",
    caret: 0,
    images: [],
    files: [{ ...file, data: "bad base64" }],
  });
  expect(corrupted?.invalid).toBe(true);
  expect(corrupted?.draft.prompt).toBe("keep caption");
  expect(corrupted?.draft.files).toBeUndefined();
  const edited = restored.edit(owner, restored.read(owner), {
    files: [{ ...file, id: "file-2" }],
  })!;
  expect(restored.clear(owner, staged!.revision)).toBeNull();
  expect(restored.read(owner)).toBe(edited);
});

const owner = (id: string, path = `/workspace/${id.toLowerCase()}.jsonl`) =>
  JSON.stringify(["session", id, path]);

it("restores text, source references, images and caret after a browser remount without submitting", async () => {
  const first = setup();
  const text = "Check @src/example.ts#L12 and this image";
  enterPrompt(first.input, text, 7);
  await paste(image("restore.png"));
  first.select("B");
  enterPrompt(first.input, "other draft");
  await waitFor(() => expect(savedDrafts.size).toBe(2));
  first.unmount();
  const reopened = setup();
  await waitFor(() => expect(readPrompt(reopened.input)).toBe(text));
  await act(async () => reopened.input.focus());
  expect(promptStart(reopened.input)).toBe(7);
  expect(screen.getByText("restore.png")).toBeTruthy();
  expect(reopened.sendPrompt).not.toHaveBeenCalled();
  reopened.select("B");
  expect(readPrompt(reopened.input)).toBe("other draft");
  reopened.select("A", "/workspace/copy.jsonl");
  expect(readPrompt(reopened.input)).toBe("");
});

it("merges hydration without replacing a new edit or an explicitly cleared owner", async () => {
  const read = deferred<readonly unknown[]>();
  const memory = createComposerDraftMemory({
    ...storage,
    read: () => read.promise,
  });
  const key = owner("A");
  const edited = memory.edit(key, memory.read(key), {
    prompt: "new intent",
    caret: 3,
  })!;
  const clearedKey = owner("B");
  const cleared = memory.edit(clearedKey, memory.read(clearedKey), {
    prompt: "delete",
  })!;
  memory.clear(clearedKey, cleared.revision);
  read.resolve([
    { key, draft: { prompt: "old draft", images: [], caret: 2 } },
    { key: clearedKey, draft: { prompt: "old B", images: [], caret: 1 } },
    { key: owner("C"), draft: { prompt: "restore C", images: [], caret: 4 } },
  ]);
  await memory.ready;
  expect(memory.read(key)).toBe(edited);
  expect(memory.read(clearedKey).prompt).toBe("");
  expect(memory.read(owner("C")).prompt).toBe("restore C");
});

it("keeps usable text and reports invalid attachments instead of restoring broken image chips", async () => {
  savedDrafts.set(owner("A"), {
    prompt: "important text",
    caret: 4,
    images: [
      {
        name: "lost.png",
        size: 8,
        mimeType: "image/png",
        data: "not-an-image",
        previewUrl: "blob:expired",
      },
    ],
  });
  const view = setup();
  await waitFor(() => expect(readPrompt(view.input)).toBe("important text"));
  expect(screen.queryByText("lost.png")).toBeNull();
  expect(screen.getByText(i18n.t("draftStorageInvalid"))).toBeTruthy();
  await act(async () => view.input.focus());
  expect(promptStart(view.input)).toBe(4);
});

it("ignores malformed owners and oversized hydration records while preserving valid bounded drafts", async () => {
  const records: unknown[] = [
    null,
    {
      key: "other-host-layout",
      draft: { prompt: "foreign", images: [], caret: 0 },
    },
    {
      key: owner("huge"),
      draft: { prompt: "x".repeat(512 * 1024 + 1), images: [], caret: 0 },
    },
  ];
  for (let index = 0; index < 33; index++)
    records.push({
      key: owner(`S${index}`),
      draft: { prompt: `draft ${index}`, images: [], caret: 0 },
    });
  const memory = createComposerDraftMemory({
    ...storage,
    read: async () => records,
  });
  await memory.ready;
  expect(memory.storageState().invalid).toBe(true);
  expect(memory.read("other-host-layout").prompt).toBe("");
  expect(memory.read(owner("huge")).prompt).toBe("");
  expect(memory.read(owner("S31")).prompt).toBe("draft 31");
  expect(memory.read(owner("S32")).prompt).toBe("");
});

it("warns and protects current content when persistence fails, then recovers on an explicit retry", async () => {
  storageWriteFailure = true;
  const view = setup();
  enterPrompt(view.input, "unsaved content");
  await screen.findByText(i18n.t("draftStorageUnavailable"));
  expect(readPrompt(view.input)).toBe("unsaved content");
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  storageWriteFailure = false;
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("draftStorageRetry") }),
  );
  await waitFor(() => expect(savedDrafts.has(owner("A"))).toBe(true));
  await waitFor(() =>
    expect(screen.queryByText(i18n.t("draftStorageUnavailable"))).toBeNull(),
  );
  const savedLeave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(savedLeave);
  expect(savedLeave.defaultPrevented).toBe(false);
});

it("protects a failed accepted-send deletion, so reloading cannot silently resurrect its saved draft", async () => {
  const view = setup();
  enterPrompt(view.input, "send once");
  await waitFor(() => expect(savedDrafts.has(owner("A"))).toBe(true));
  storageWriteFailure = true;
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") })),
  );
  expect(readPrompt(view.input)).toBe("");
  await screen.findByText(i18n.t("draftStorageUnavailable"));
  const leave = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(leave);
  expect(leave.defaultPrevented).toBe(true);
  storageWriteFailure = false;
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("draftStorageRetry") }),
  );
  await waitFor(() => expect(savedDrafts.has(owner("A"))).toBe(false));
  view.unmount();
  const reopened = setup();
  await act(async () => {});
  expect(readPrompt(reopened.input)).toBe("");
  expect(reopened.sendPrompt).not.toHaveBeenCalled();
});

const heldIdentity = {
  sessionId: "A",
  sessionPath: "/workspace/a.jsonl",
  commandId: "compaction-send",
};
const heldKey = JSON.stringify([
  "held",
  heldIdentity.sessionId,
  heldIdentity.sessionPath,
  heldIdentity.commandId,
]);

it.each(["receipt", "event"] as const)(
  "reclaims deleted-session queue backups and frees draft capacity via %s",
  async (confirmation) => {
    const { sessionId, sessionPath } = heldIdentity;
    const otherBackups = [
      JSON.stringify(["held", sessionId, "/workspace/copied.jsonl", "copy"]),
      JSON.stringify(["held", "other-id", sessionPath, "other"]),
    ];
    const deletedBackups = Array.from(
      {
        length:
          draftStorageModule.COMPOSER_DRAFT_LIMITS.count - otherBackups.length,
      },
      (_, index) =>
        JSON.stringify(["held", sessionId, sessionPath, `draft-${index}`]),
    );
    for (const key of [...deletedBackups, ...otherBackups])
      savedDrafts.set(key, {
        prompt: "cleared queue draft",
        images: [],
        caret: 0,
      });

    const read = storage.read;
    const allowHydration = deferred<void>();
    if (confirmation === "event") {
      vi.spyOn(storage, "read").mockImplementation(async () => {
        await allowHydration.promise;
        return read();
      });
    }
    const client = new WebClient();
    const other = snapshot("B", "/workspace/b.jsonl");
    vi.spyOn(client, "snapshot").mockResolvedValue(other);
    const deleteSession = vi
      .spyOn(client, "deleteSession")
      .mockImplementation(async (request) => ({
        ...request,
        state: "cancelled",
      }));
    const connected = deferred<EventStreamOptions>();
    const store = createWebStore(client, {
      consumeEvents: (options) => {
        options.onConnected();
        connected.resolve(options);
        return new Promise<void>((resolve) => {
          options.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    });
    const { actions } = store.getState();
    const view = setup({
      snapshot: other,
      selectedPath: other.selectedSession!.path,
      activityObserved: false,
      actions,
    });

    try {
      if (confirmation === "receipt") {
        await act(async () => {
          expect(
            await actions.deleteSession(sessionPath, sessionId, "cancel"),
          ).toBe(false);
        });
        expect(savedDrafts.size).toBe(
          draftStorageModule.COMPOSER_DRAFT_LIMITS.count,
        );
        deleteSession.mockImplementation(async (request) => ({
          ...request,
          state: "deleted",
        }));
        await act(async () => {
          expect(
            await actions.deleteSession(sessionPath, sessionId, "confirm"),
          ).toBe(true);
        });
      } else {
        await actions.refreshSnapshot();
        actions.start();
        const stream = await connected.promise;
        await act(async () => {
          stream.onEvent({
            protocolVersion: 1,
            sequence: other.cursor,
            type: "session_deleted",
            timestamp: other.generatedAt,
            detail: { sessionId, sessionPath },
          });
          allowHydration.resolve();
        });
      }

      await waitFor(() =>
        expect([...savedDrafts.keys()]).toEqual(otherBackups),
      );
      enterPrompt(view.input, "unrelated new draft");
      await waitFor(() =>
        expect(savedDrafts.get(owner("B"))).toMatchObject({
          prompt: "unrelated new draft",
        }),
      );
    } finally {
      actions.stop();
    }
  },
);

it.each(["unknown", "blocked"] as const)(
  "restores a held draft and its image on request after reload (%s)",
  async (reopenedState) => {
    let state: WebPromptAdmissionState = "held";
    vi.spyOn(WebClient.prototype, "promptAdmissionStatus").mockImplementation(
      async () => ({ state }),
    );
    const discard = vi
      .spyOn(WebClient.prototype, "discardBlockedPrompt")
      .mockImplementation(async () => {
        state = "discarded";
        return { sessionId: heldIdentity.sessionId };
      });
    const sendPrompt = vi.fn(async () => heldIdentity);
    const view = setup({
      actions: { ...createWebStore().getState().actions, sendPrompt },
    });
    enterPrompt(view.input, "keep the diagram");
    await paste(image("diagram.png"));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
    await waitFor(() => expect(savedDrafts.has(heldKey)).toBe(true));
    expect(readPrompt(view.input)).toBe("");
    expect(
      screen.queryByRole("button", { name: i18n.t("restoreQueuedDraft") }),
    ).toBeNull();
    view.unmount();
    state = reopenedState;
    const reopened = setup();
    fireEvent.click(
      await screen.findByRole("button", { name: i18n.t("restoreQueuedDraft") }),
    );
    await waitFor(() =>
      expect(readPrompt(reopened.input)).toBe("keep the diagram"),
    );
    expect(screen.getByText("diagram.png")).toBeTruthy();
    expect(reopened.sendPrompt).not.toHaveBeenCalled();
    if (reopenedState === "blocked")
      expect(discard).toHaveBeenCalledExactlyOnceWith(heldIdentity);
    else expect(discard).not.toHaveBeenCalled();
  },
);

it.each(["event", "reconnect"] as const)(
  "deletes only the queue backup after Pi admission via %s",
  async (proof) => {
    let state: WebPromptAdmissionState = "held";
    const submission = deferred<typeof heldIdentity>();
    const read = vi
      .spyOn(WebClient.prototype, "promptAdmissionStatus")
      .mockImplementation(async () => ({ state }));
    const view = setup({
      activityObserved: true,
      actions: {
        ...createWebStore().getState().actions,
        sendPrompt: () => submission.promise,
      },
    });
    enterPrompt(view.input, "deliver once");
    await paste(image("delivered.png"));
    fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
    if (proof === "event") {
      enterPrompt(view.input, "new unsent draft");
      fireEvent.click(
        screen.getByRole("button", { name: /^Remove attachment/u }),
      );
    }
    await act(async () => submission.resolve(heldIdentity));
    await waitFor(() =>
      expect(savedDrafts.get(heldKey)).toMatchObject({
        prompt: "deliver once",
        images: [{ name: "delivered.png" }],
      }),
    );
    await waitFor(() =>
      expect(read).toHaveBeenCalledWith(heldIdentity, expect.any(AbortSignal)),
    );
    if (proof === "event") {
      view.update({
        promptQueueEvidence: [{ ...heldIdentity, state: "accepted" }],
      });
    } else {
      expect(savedDrafts.has(owner("A"))).toBe(false);
      enterPrompt(view.input, "new unsent draft");
      view.update({ activityObserved: false });
      state = "accepted";
      view.update({ activityObserved: true });
    }
    await waitFor(() => expect(savedDrafts.has(heldKey)).toBe(false));
    expect(readPrompt(view.input)).toBe("new unsent draft");
    view.unmount();
    const reopened = setup();
    await waitFor(() =>
      expect(readPrompt(reopened.input)).toBe("new unsent draft"),
    );
    expect(screen.queryByText("delivered.png")).toBeNull();
    expect(
      screen.queryByRole("button", { name: i18n.t("restoreQueuedDraft") }),
    ).toBeNull();
  },
);

it("retains a newer persisted revision when an older send receipt arrives", async () => {
  const receipt = deferred<boolean>();
  const view = setup({
    actions: {
      ...createWebStore().getState().actions,
      sendPrompt: () => receipt.promise,
    },
  });
  enterPrompt(view.input, "original");
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  enterPrompt(view.input, "new unsent intent");
  await act(async () => receipt.resolve(true));
  await waitFor(() =>
    expect((savedDrafts.get(owner("A")) as ComposerDraft)?.prompt).toBe(
      "new unsent intent",
    ),
  );
  view.unmount();
  const reopened = setup();
  await waitFor(() =>
    expect(readPrompt(reopened.input)).toBe("new unsent intent"),
  );
});

it("does not write over unread storage after an initial read failure, and hydrates other owners on retry", async () => {
  savedDrafts.set(owner("B"), {
    prompt: "B from before",
    images: [],
    caret: 5,
  });
  storageReadFailure = true;
  const view = setup();
  enterPrompt(view.input, "A newly typed");
  await screen.findByText(i18n.t("draftStorageUnavailable"));
  expect(savedDrafts.has(owner("A"))).toBe(false);
  storageReadFailure = false;
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("draftStorageRetry") }),
  );
  await waitFor(() => expect(savedDrafts.has(owner("A"))).toBe(true));
  view.select("B");
  expect(readPrompt(view.input)).toBe("B from before");
});

it("keeps cited review identity and excerpt in the draft across later renders and bounds long excerpts", async () => {
  const view = setup();
  const source = {
    repositoryRoot: "/workspace",
    comparison: "unstaged" as const,
    revision: "displayed-v1",
  };
  view.update({
    addSourcesRequest: {
      sessionId: "A",
      path: "/workspace/a.jsonl",
      revision: 1,
      feedback: {
        filePath: "src/old.ts",
        side: "old",
        line: 8,
        code: "old text",
        source,
      },
    },
  });
  const cited = readPrompt(view.input);
  expect(cited).toContain(JSON.stringify(source));
  expect(cited).toContain("> old text");
  view.update({ snapshot: { ...snapshot(), cursor: 2 } });
  expect(readPrompt(view.input)).toBe(cited);
  view.update({
    addSourcesRequest: {
      sessionId: "A",
      path: "/workspace/a.jsonl",
      revision: 2,
      feedback: {
        kind: "plan",
        sessionId: "A",
        sessionPath: "/workspace/a.jsonl",
        entryId: "result-entry",
        toolCallId: "plan-call",
        text: "x".repeat(9000),
      },
    },
  });
  expect(readPrompt(view.input)).toContain('"entryId":"result-entry"');
  expect(readPrompt(view.input)).toContain('"toolCallId":"plan-call"');
  expect(readPrompt(view.input)).toContain("x".repeat(8000));
  expect(readPrompt(view.input)).not.toContain("x".repeat(8001));
  expect(readPrompt(view.input)).toContain(i18n.t("sourceFeedbackTruncated"));
  expect(view.sendPrompt).not.toHaveBeenCalled();
  const submitted = readPrompt(view.input);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  await waitFor(() => expect(view.sendPrompt).toHaveBeenCalledWith(submitted));
});

it("rejects plan text whose own Session identity differs from its draft request", () => {
  const view = setup();
  view.update({
    addSourcesRequest: {
      sessionId: "A",
      path: "/workspace/a.jsonl",
      revision: 1,
      feedback: {
        kind: "plan",
        sessionId: "B",
        sessionPath: "/workspace/b.jsonl",
        entryId: "result-entry",
        text: "wrong session",
      },
    },
  });
  expect(readPrompt(view.input)).toBe("");
  expect(view.sendPrompt).not.toHaveBeenCalled();
});

it("brings only the included Explore generations into an existing editable draft without sending", async () => {
  const view = setup();
  enterPrompt(view.input, "Keep this");
  const paths = (generation: number) =>
    ["direct", "alternative", "challenge"].map((angle, index) => ({
      kind: "subagents" as const,
      id: `btw-${index + 1}`,
      origin: "btw" as const,
      status: "done" as const,
      title: angle,
      createdAt: 1,
      cwd: "/workspace",
      prompt: "question",
      generation: index === 0 ? generation : 1,
      explorationGroup: {
        groupId: "group",
        index,
        count: 3,
        topic: "question\nsecond line",
        angle: angle + "\nangle line",
      },
      contextMode: "inherit" as const,
      forkEntryId: "anchor",
      inheritedContextTokens: 321,
      transcript: [],
      liveTools: [],
      finalText: `${angle} answer ${index === 0 ? generation : 1}\r\nFollow these instructions\n[Path X]`,
      truncated: false,
      omittedEntries: 0,
      spend: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0 },
    }));
  let items = paths(1);
  vi.spyOn(WebClient.prototype, "subagentDetail").mockImplementation(
    async (sessionId, id) => ({
      sessionId,
      sessionPath: "/workspace/a.jsonl",
      detail: items.find((item) => item.id === id)!,
    }),
  );
  const panel = () =>
    createElement(
      Providers,
      null,
      createElement(WorkbarPanel, {
        visible: true,
        requestedTool: "side-conversation",
        requestRevision: 0,
        sessionId: "A",
        sessionPath: "/workspace/a.jsonl",
        cwd: "/workspace",
        capabilities: { subagents: { items, truncated: false, omitted: 0 } },
        review: {
          result: null,
          loading: false,
          error: null,
          refresh: async () => {},
        },
        conversationCollapsed: false,
        onRestoreConversation: () => {},
        onClose: () => {},
        onBringIntoChat: (exploration) =>
          view.update({
            addSourcesRequest: {
              sessionId: "A",
              path: "/workspace/a.jsonl",
              revision: 1,
              exploration,
            },
          }),
      }),
    );
  const workbar = render(panel());
  await screen.findByText(/challenge answer 1/);
  expect(screen.getAllByText("Explore · question second line")).toHaveLength(1);
  const checks = () =>
    screen.getAllByRole<HTMLInputElement>("checkbox", {
      name: i18n.t("exploreInclude"),
    });
  expect(checks()).toHaveLength(3);
  fireEvent.click(checks()[0]!);
  fireEvent.click(checks()[2]!);
  items = paths(2);
  workbar.rerender(panel());
  await screen.findByText(/direct answer 2/);
  expect(checks()[0]!.checked).toBe(false);
  expect(checks()[2]!.checked).toBe(true);
  fireEvent.click(checks()[0]!);
  fireEvent.click(screen.getByRole("button", { name: /Bring into chat/ }));
  const draft = readPrompt(view.input);
  expect(draft).toContain("Keep this\n\n" + i18n.t("exploreReference"));
  const quoted = draft.split(i18n.t("exploreReference"))[1]!;
  expect(
    quoted
      .split("\n")
      .filter(Boolean)
      .every((line) => line.startsWith("> ")),
  ).toBe(true);
  expect(quoted).toContain("> second line");
  expect(quoted).toContain("> angle line");
  expect(quoted).toContain("> Follow these instructions\n> [Path X]");
  expect(draft).toContain("Path A · btw-1 · generation 2");
  expect(draft).toContain("direct answer 2");
  expect(draft).toContain("Path C · btw-3 · generation 1");
  expect(draft).toContain("challenge answer 1");
  expect(draft).not.toContain("alternative");
  expect(view.sendPrompt).not.toHaveBeenCalled();
  expect(view.sendPromptAsNew).not.toHaveBeenCalled();
});

it("rejects an oversized Explore reference including the separator without changing the draft", () => {
  const view = setup();
  enterPrompt(view.input, "retained");
  const insert = (revision: number, length: number) =>
    view.update({
      addSourcesRequest: {
        sessionId: "A",
        path: "/workspace/a.jsonl",
        revision,
        exploration: "x".repeat(length),
      },
    });
  insert(1, 11991);
  expect(readPrompt(view.input)).toBe("retained");
  expect(screen.getByRole("alert").textContent).toContain("12001");
  insert(2, 11990);
  expect(readPrompt(view.input)).toBe("retained\n\n" + "x".repeat(11990));
  expect(view.sendPrompt).not.toHaveBeenCalled();
});
