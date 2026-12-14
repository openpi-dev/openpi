// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import {
  useMonotonicRevision,
  useWorkbarOpenRequests,
  type WorkbarOpenInput,
  type WorkbarRequestSession,
} from "../../web/ui/src/app/workbar-open-requests.ts";
import { WorkbarPanel } from "../../web/ui/src/features/workbar/WorkbarPanel.tsx";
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

afterEach(() => cleanup());

type Push = (input: WorkbarOpenInput, session?: WorkbarRequestSession) => void;

// Mirrors App.tsx wiring: one page-lifetime counter, Session-switch clearing,
// and a Workbar that may be unmounted (closed) while requests are issued.
function Harness({
  session,
  open,
  expose,
  onConsumed,
}: {
  session: WorkbarRequestSession;
  open: boolean;
  expose: (push: Push) => void;
  onConsumed: (revision: number) => void;
}) {
  const nextRevision = useMonotonicRevision();
  const requests = useWorkbarOpenRequests(nextRevision);
  const { clear } = requests;
  useEffect(() => {
    void session.id;
    void session.path;
    clear();
  }, [session.id, session.path, clear]);
  expose((input, target) => requests.open(input, target ?? session));
  return createElement(
    Providers,
    null,
    open
      ? createElement(WorkbarPanel, {
          key: `${session.id}:${session.path}`,
          visible: true,
          requestedTool: "files",
          requestRevision: 0,
          sessionId: session.id,
          sessionPath: session.path,
          cwd: "/workspace",
          capabilities: {},
          review: {
            result: null,
            loading: false,
            error: null,
            refresh: async () => {},
          },
          conversationCollapsed: false,
          onRestoreConversation: () => {},
          onClose: () => {},
          externalOpenRequest: requests.request,
          onConsumeExternalRequest: (revision: number) => {
            onConsumed(revision);
            requests.consume(revision);
          },
        })
      : null,
  );
}

function activeFile(path: string) {
  const panel = screen
    .getByTestId(`files:${path}`)
    .closest(".workbar-tool-panel");
  return panel !== null && !panel.hasAttribute("hidden");
}

describe("App Workbar external open requests", () => {
  it("delivers every valid request across close/reopen and drops stale-Session requests", () => {
    const consumed: number[] = [];
    let push: Push = () => {};
    const s1 = { id: "app-seq-1", path: "/workspace/app-seq-1.jsonl" };
    const s2 = { id: "app-seq-2", path: "/workspace/app-seq-2.jsonl" };
    const element = (session: WorkbarRequestSession, open: boolean) =>
      createElement(Harness, {
        session,
        open,
        expose: (next) => {
          push = next;
        },
        onConsumed: (revision) => consumed.push(revision),
      });
    const view = render(element(s1, true));

    act(() => push({ kind: "file", path: "a.ts" }));
    expect(activeFile("a.ts")).toBe(true);
    act(() => push({ kind: "file", path: "b.ts" }));
    expect(activeFile("b.ts")).toBe(true);
    // Re-opening A after the previous request was cleared to null must not
    // reuse revision 1 (which the Workbar already consumed).
    act(() => push({ kind: "file", path: "a.ts" }));
    expect(activeFile("a.ts")).toBe(true);
    expect(activeFile("b.ts")).toBe(false);
    act(() =>
      push({
        kind: "plan",
        id: "plan-p",
        title: "Plan P",
        markdown: "# Plan P\n\nBody",
        ready: true,
      }),
    );
    expect(screen.getByRole("region", { name: "Plan P" })).toBeTruthy();
    expect(consumed).toEqual([1, 2, 3, 4]);

    // Close, then an external open arrives together with the reopen.
    view.rerender(element(s1, false));
    act(() => push({ kind: "file", path: "c.ts" }));
    view.rerender(element(s1, true));
    expect(activeFile("c.ts")).toBe(true);
    expect(consumed).toEqual([1, 2, 3, 4, 5]);

    // A request issued for S1 that is still pending at the Session switch
    // is dropped; a request explicitly bound to S1 is ignored by S2.
    view.rerender(element(s1, false));
    act(() => push({ kind: "file", path: "stale-pending.ts" }));
    view.rerender(element(s2, true));
    expect(screen.queryByTestId("files:stale-pending.ts")).toBeNull();
    act(() => push({ kind: "file", path: "stale-bound.ts" }, s1));
    expect(screen.queryByTestId("files:stale-bound.ts")).toBeNull();
    expect(consumed).toEqual([1, 2, 3, 4, 5]);

    act(() => push({ kind: "file", path: "s2.ts" }));
    expect(activeFile("s2.ts")).toBe(true);
    expect(consumed).toEqual([1, 2, 3, 4, 5, 8]);
  });
});
