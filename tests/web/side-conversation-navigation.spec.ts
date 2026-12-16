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
import { afterEach, expect, it, vi } from "vitest";
import type { WorkbarReadingState } from "../../web/ui/src/features/workbar/workbar-reading-state.ts";
import type { WebSubagentDetail } from "../../extensions/shared/web-observer-registry.ts";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import { WorkbarPanel } from "../../web/ui/src/features/workbar/WorkbarPanel.tsx";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import { i18n } from "../../web/ui/src/i18n.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const detail = (id: string): WebSubagentDetail => ({
  kind: "subagents",
  id,
  title: `Conversation ${id}`,
  status: "done",
  origin: "btw",
  createdAt: 1,
  cwd: "/workspace",
  prompt: `Question ${id}`,
  transcript: [],
  liveTools: [],
  finalText: `Response ${id}`,
  truncated: false,
  omittedEntries: 0,
});
const identity = {
  sessionId: "session-a",
  sessionPath: "/workspace/session.jsonl",
};
function panel(
  readingState: WorkbarReadingState = {},
  items = [detail("A"), detail("B")],
) {
  vi.spyOn(WebClient.prototype, "subagentDetail").mockImplementation(
    async (_session, id) => ({
      sessionId: "session-a",
      sessionPath: "/workspace/session.jsonl",
      detail: items.find((item) => item.id === id)!,
    }),
  );
  return render(
    createElement(
      Providers,
      null,
      createElement(WorkbarPanel, {
        readingState,
        onBringIntoChat: vi.fn(),
        visible: true,
        requestedTool: "side-conversation",
        requestRevision: 0,
        sessionId: "session-a",
        sessionPath: "/workspace/session.jsonl",
        cwd: "/workspace",
        capabilities: {
          subagents: {
            items,
            truncated: false,
            omitted: 0,
          },
        },
        review: {
          result: null,
          loading: false,
          error: null,
          refresh: async () => {},
        },
        conversationCollapsed: false,
        onRestoreConversation: () => {},
        onClose: () => {},
      }),
    ),
  );
}
function choose(id: string) {
  fireEvent.click(
    screen.getByRole("button", { name: new RegExp(`Conversation ${id}`) }),
  );
}
function back() {
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("backToSideConversations") }),
  );
}
const input = () =>
  screen.getByPlaceholderText<HTMLTextAreaElement>(
    i18n.t("continueSideConversation"),
  );

it("keeps the user's navigation when an earlier send returns without cancelling the background task", async () => {
  let finish!: (value: {
    sessionId: string;
    sessionPath: string;
    detail: WebSubagentDetail;
  }) => void;
  const send = vi
    .spyOn(WebClient.prototype, "subagentAction")
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  panel();
  choose("B");
  fireEvent.change(input(), { target: { value: "Retained draft B" } });
  back();
  choose("A");
  fireEvent.change(input(), { target: { value: "Follow up A" } });
  fireEvent.click(screen.getByRole("button", { name: i18n.t("send") }));
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  back();
  choose("B");
  expect(send.mock.calls[0]![2]?.aborted).toBe(false);
  await act(async () =>
    finish({
      sessionId: "session-a",
      sessionPath: "/workspace/session.jsonl",
      detail: detail("A"),
    }),
  );
  expect(screen.getByText("Question B")).toBeTruthy();
  expect(screen.queryByText("Question A")).toBeNull();
  expect(input().value).toBe("Retained draft B");
  expect(send).toHaveBeenCalledOnce();
  back();
  choose("A");
  expect(input().value).toBe("");
});

it("keeps unsent drafts attached to their side conversation", async () => {
  panel();
  choose("A");
  fireEvent.change(input(), { target: { value: "Draft A" } });
  back();
  choose("B");
  expect(input().value).toBe("");
  fireEvent.change(input(), { target: { value: "Draft B" } });
  back();
  choose("A");
  expect(input().value).toBe("Draft A");
  back();
  choose("B");
  expect(input().value).toBe("Draft B");
});

const modeInput = () =>
  screen.getByRole<HTMLSelectElement>("combobox", { name: i18n.t("sideMode") });
const topicInput = () =>
  screen.getByPlaceholderText<HTMLTextAreaElement>(
    i18n.t("startSideConversation"),
  );
it.each(["inherit", "2", "3"])(
  "restores the %s authority and draft together across Workbar remounts",
  (mode) => {
    const reading: WorkbarReadingState = {};
    const send = vi
      .spyOn(WebClient.prototype, "subagentAction")
      .mockImplementation(() => new Promise(() => {}));
    const first = panel(reading);
    fireEvent.change(modeInput(), { target: { value: mode } });
    fireEvent.change(topicInput(), { target: { value: "preserved topic" } });
    first.unmount();
    panel(reading);
    expect(modeInput().value).toBe(mode);
    expect(topicInput().value).toBe("preserved topic");
    fireEvent.submit(topicInput().form!);
    expect(send).toHaveBeenCalledWith(
      identity.sessionId,
      expect.objectContaining(
        mode === "inherit"
          ? { action: "spawn-btw", contextual: true }
          : { action: "spawn-explore", count: Number(mode) },
      ),
      expect.any(AbortSignal),
      identity.sessionPath,
    );
  },
);

it("requires an explicit authority choice for an older draft with unknown mode", () => {
  const send = vi.spyOn(WebClient.prototype, "subagentAction");
  panel({ sideConversation: { selectedId: null, drafts: { "": "legacy" } } });
  expect(modeInput().value).toBe("");
  fireEvent.submit(topicInput().form!);
  expect(send).not.toHaveBeenCalled();
});

const path: WebSubagentDetail = {
  ...detail("A"),
  generation: 1,
  explorationGroup: {
    groupId: "abc",
    topic: "topic",
    count: 2,
    index: 0,
    angle: "direct",
  },
};
const bring = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: /Bring into chat/ });
const include = () =>
  screen.getByRole<HTMLInputElement>("checkbox", {
    name: i18n.t("exploreInclude"),
  });
const inspect = () =>
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("exploreInspect") }),
  );

it("keeps Stop available during launch and retains partial receipts across navigation", async () => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<WebClient["subagentAction"]>>>();
  const send = vi
    .spyOn(WebClient.prototype, "subagentAction")
    .mockImplementationOnce(() => pending.promise)
    .mockResolvedValue({ ...identity, detail: path });
  const reading: WorkbarReadingState = {};
  const items = [{ ...path, status: "running" as const }, detail("B")];
  const first = panel(reading, items);
  fireEvent.change(modeInput(), { target: { value: "2" } });
  fireEvent.change(topicInput(), { target: { value: "topic" } });
  fireEvent.submit(topicInput().form!);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("stop") }));
  expect(send.mock.calls[1]?.[1]).toEqual({
    kind: "subagents",
    action: "cancel-btw",
    id: "A",
  });
  expect(send.mock.calls[0]![2].aborted).toBe(false);
  choose("B");
  await act(async () =>
    pending.resolve({
      ...identity,
      detail: {
        kind: "explore",
        id: "abc",
        forkEntryId: "origin",
        inheritedContextTokens: 10,
        started: [{ index: 0, id: "A" }],
        failed: [{ index: 1, error: "Shared slots exhausted" }],
      },
    }),
  );
  expect(screen.getByText(/Shared slots exhausted/)).toBeTruthy();
  expect(input()).toBeTruthy();
  back();
  expect(topicInput().value).toBe("");
  first.unmount();
  panel(reading, items);
  expect(screen.getByText(/Shared slots exhausted/)).toBeTruthy();
});

it("invalidates a selection immediately on accepted follow-up despite unchanged activity", async () => {
  vi.spyOn(WebClient.prototype, "subagentAction").mockResolvedValue({
    ...identity,
    detail: path,
  });
  panel({}, [path]);
  await screen.findByText("Response A");
  fireEvent.click(include());
  expect(bring().disabled).toBe(false);
  inspect();
  fireEvent.change(input(), { target: { value: "continue" } });
  fireEvent.submit(input().form!);
  await waitFor(() => expect(input().value).toBe(""));
  back();
  await screen.findByText("Response A");
  expect(include().checked).toBe(false);
  expect(include().disabled).toBe(true);
  expect(bring().disabled).toBe(true);
});

it.each(["generation", "path", "error"])(
  "requires reverified answers on return after a detail %s mismatch",
  async (failure) => {
    panel({}, [path]);
    await screen.findByText("Response A");
    fireEvent.click(include());
    inspect();
    await screen.findByText("Question A");
    const read = vi.mocked(WebClient.prototype.subagentDetail);
    if (failure === "error") read.mockRejectedValueOnce(new Error("failed"));
    else
      read.mockResolvedValueOnce({
        ...identity,
        sessionPath: failure === "path" ? "/copy" : identity.sessionPath,
        detail: { ...path, generation: failure === "generation" ? 2 : 1 },
      });
    back();
    expect(bring().disabled).toBe(true);
    await screen.findByText(i18n.t("inspectionUnavailable"));
    expect(bring().disabled).toBe(true);
  },
);
