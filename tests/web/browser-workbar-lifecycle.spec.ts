// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createElement, useRef } from "react";
import { BrowserPanel } from "../../web/ui/src/features/workbar/BrowserPanel.tsx";
import { useBrowserControl } from "../../web/ui/src/features/workbar/browser-control.ts";
import { WebClient } from "../../web/ui/src/protocol/client.ts";
import { afterEach, expect, it, vi } from "vitest";
import { Providers } from "../../web/ui/src/app/providers.tsx";
import { WorkbarPanel } from "../../web/ui/src/features/workbar/WorkbarPanel.tsx";
import type { WorkbarTool } from "../../web/ui/src/features/workbar/types.ts";
import { i18n } from "../../web/ui/src/i18n.ts";

vi.mock("../../web/ui/src/features/files/FilesPanel.tsx", () => ({
  FilesPanel: () => createElement("div", null, "Fixture files"),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete document.documentElement.dataset.openpiBrowserExtension;
});

it("acknowledges each navigation only after its own new document connects", async () => {
  vi.useFakeTimers();
  document.documentElement.dataset.openpiBrowserExtension = "ready";
  const replies: unknown[] = [];
  let pending: {
    requestId: string;
    request: { operation: "open"; url: string };
  } | null = null;
  vi.spyOn(WebClient.prototype, "request").mockImplementation(
    async (_, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.requestId) {
        replies.push(body.result);
        pending = null;
      }
      return { pending };
    },
  );
  function Controlled() {
    const open = useRef<((url: string) => string | undefined) | undefined>(
      undefined,
    );
    useBrowserControl("s", "/s.jsonl", (url) => open.current?.(url));
    return createElement(BrowserPanel, {
      initialUrl: "https://example.invalid/a",
      onReady: (opener) => {
        open.current = opener;
      },
    });
  }
  const { container } = render(
    createElement(Providers, null, createElement(Controlled)),
  );
  const frame = () => container.querySelector("iframe")!;
  const connect = (id: string, doc: string) =>
    act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: location.origin,
          source: window,
          data: {
            source: "openpi-browser-extension",
            type: "state",
            id,
            document: doc,
            title: doc,
            url: frame().src,
          },
        }),
      );
    });
  await connect(frame().dataset.openpiBrowserPage!, "DocA");
  expect(frame().dataset.openpiBrowserDocument).toBe("DocA");
  for (const [index, path] of ["b", "c", "c"].entries()) {
    const old = frame().dataset.openpiBrowserPage!;
    pending = {
      requestId: String(index + 1),
      request: { operation: "open", url: "https://example.invalid/" + path },
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    const id = frame().dataset.openpiBrowserPage!;
    expect(id).not.toBe(old);
    await connect(old, "Late document");
    expect(replies).toHaveLength(index);
    await connect(id, "Doc" + index);
    expect(replies).toHaveLength(index + 1);
    expect(replies.at(-1)).toEqual({ root: id });
  }
});

function panel({
  visible = true,
  tool = "browser",
  revision = 0,
  sessionPath = "/workspace/a.jsonl",
  canControl = true,
}: {
  visible?: boolean;
  tool?: WorkbarTool;
  revision?: number;
  sessionPath?: string;
  canControl?: boolean;
} = {}) {
  return createElement(
    Providers,
    null,
    createElement(WorkbarPanel, {
      visible,
      requestedTool: tool,
      requestRevision: revision,
      sessionId: "session-a",
      sessionPath,
      canControl,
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
    }),
  );
}

function navigate() {
  fireEvent.change(
    screen.getByRole("textbox", { name: i18n.t("browserAddress") }),
    { target: { value: "https://example.invalid/retained" } },
  );
  fireEvent.click(screen.getByRole("button", { name: i18n.t("browserGo") }));
}

it("retains an opened iframe across tools, makes it inert, and disposes it on explicit close", () => {
  const view = render(panel());
  navigate();
  const iframe = view.container.querySelector("iframe")!;
  expect(iframe).not.toBeNull();
  view.rerender(panel({ tool: "files", revision: 1 }));
  expect(screen.getByText("Fixture files").closest("[hidden]")).toBeNull();
  expect(view.container.querySelector("iframe")).toBe(iframe);
  const hiddenBrowser = iframe.closest('[data-tool="browser"]')!;
  expect(hiddenBrowser.hasAttribute("hidden")).toBe(true);
  expect(hiddenBrowser.hasAttribute("inert")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: i18n.t("browser") }));
  expect(view.container.querySelector("iframe")).toBe(iframe);
  expect(hiddenBrowser.hasAttribute("hidden")).toBe(false);
  expect(hiddenBrowser.hasAttribute("inert")).toBe(false);
  view.rerender(panel({ visible: false, tool: "files", revision: 2 }));
  expect(view.container.querySelector("iframe")).toBeNull();
  view.rerender(panel({ tool: "files", revision: 2 }));
  // A restored tab list alone cannot reopen a hidden page.
  expect(view.container.querySelector("iframe")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: i18n.t("browser") }));
  const reopened = view.container.querySelector("iframe")!;
  expect(reopened).not.toBe(iframe);
  view.rerender(panel({ tool: "files", revision: 3 }));
  fireEvent.click(
    screen.getByRole("button", {
      name: `${i18n.t("close")} ${i18n.t("browser")}`,
    }),
  );
  expect(view.container.querySelector("iframe")).toBeNull();
  expect(reopened.isConnected).toBe(false);
});

it("releases the old exact Session's browser and never restores it under a changed controller", () => {
  const view = render(panel());
  navigate();
  const iframe = view.container.querySelector("iframe")!;
  view.rerender(panel({ tool: "files", revision: 1 }));
  view.rerender(
    panel({ tool: "files", revision: 1, sessionPath: "/workspace/copy.jsonl" }),
  );
  expect(view.container.querySelector("iframe")).toBeNull();
  expect(iframe.isConnected).toBe(false);
  view.rerender(panel({ tool: "browser", revision: 2, canControl: false }));
  expect(view.container.querySelector("iframe")).toBeNull();
  expect(screen.getByText(i18n.t("toolsRequireCurrentSession"))).not.toBeNull();
});

it("opens an enhanced link in its own browser tab and ignores later popups from the hidden document", () => {
  document.documentElement.dataset.openpiBrowserExtension = "ready";
  const { container } = render(panel());
  navigate();
  const original = container.querySelector("iframe")!;
  const open = (url: string) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: location.origin,
          source: window,
          data: {
            source: "openpi-browser-extension",
            type: "open",
            id: original.dataset.openpiBrowserPage,
            url,
          },
        }),
      );
    });
  open("https://example.invalid/popup");
  expect(original.closest("[inert]")).not.toBeNull();
  open("https://example.invalid/late");
  expect(
    Array.from(container.querySelectorAll("iframe"), (frame) => frame.src),
  ).toEqual([
    "https://example.invalid/retained",
    "https://example.invalid/popup",
  ]);
  const popup = container.querySelector(".workbar-tab[data-active] > button")!;
  fireEvent.keyDown(popup, { key: "Delete" });
  expect(container.querySelectorAll("iframe")).toHaveLength(1);
  expect(container.querySelector("iframe")).toBe(original);
  expect(original.closest("[inert]")).toBeNull();
});

it("keeps the existing eight-page bound when a browser is hidden behind another tool", () => {
  const view = render(panel());
  for (let index = 0; index < 8; index++) {
    navigate();
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("browserAddTab") }),
    );
  }
  const pages = within(
    screen.getByRole("toolbar", { name: i18n.t("openTools") }),
  );
  expect(pages.getAllByRole("button", { pressed: true })).toHaveLength(1);
  expect(
    view.container.querySelectorAll('.workbar-tab[data-kind="browser"]'),
  ).toHaveLength(8);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: i18n.t("browserAddTab"),
    }).disabled,
  ).toBe(true);
  expect(view.container.querySelectorAll("iframe")).toHaveLength(8);
  view.rerender(panel({ tool: "files", revision: 1 }));
  expect(view.container.querySelectorAll("iframe")).toHaveLength(8);
  view.unmount();
  expect(document.querySelectorAll("iframe")).toHaveLength(0);
});
