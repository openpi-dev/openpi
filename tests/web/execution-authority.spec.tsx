// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ExecutionAuthorityControl } from "../../web/ui/src/features/composer/ExecutionAuthorityControl.tsx";
import { i18n } from "../../web/ui/src/i18n.ts";
import type {
  WebExecutionAuthorityState,
  WebSessionProjection,
} from "../../web/protocol/types.ts";

afterEach(cleanup);
const session: WebSessionProjection = {
  id: "session",
  path: "/session",
  cwd: "/",
  bytes: 0,
  entries: [],
  truncation: {
    maxBytes: 1024,
    entriesOmitted: 0,
    messagesTruncated: 0,
    messagePartsOmitted: 0,
    truncated: false,
  },
};
const authority: WebExecutionAuthorityState = {
  sessionId: session.id,
  sessionPath: session.path,
  authorityId: "owner",
  generation: 8,
  revision: 9,
  planning: true,
  paused: true,
  mode: "read-only",
  quiescence: "unknown",
  counts: {
    running: 0,
    completed: 3,
    failed: 0,
    cancelled: 1,
    blocked: 2,
    unknown: 0,
  },
  children: { writers: 1, readOnly: 2, queued: 0, unknown: 1 },
};
const props = {
  session,
  authority,
  connected: true,
  pending: false,
  onChange: vi.fn(),
  onReview: vi.fn(),
  onRefresh: vi.fn(),
};
it.each(["en", "zh"])(
  "keeps uncertainty and Plan overlap visible and reviews only evidenced turns (%s)",
  async (language) => {
    await i18n.changeLanguage(language);
    const turn = {
      sessionId: session.id,
      sessionPath: session.path,
      commandId: "cmd",
      epoch: 1,
      promptEntryId: "p",
    };
    const view = render(<ExecutionAuthorityControl {...props} turn={turn} />);
    const details = screen.getByRole("button", {
      name: i18n.t("writesDetails"),
    });
    fireEvent.click(details);
    expect(screen.getByText(i18n.t("writesOverlap"))).toBeTruthy();
    expect(screen.getByText(i18n.t("writesBoundary"))).toBeTruthy();
    expect(
      screen.getByText(i18n.t("writesUnclassified")).nextSibling?.textContent,
    ).toBe("1");
    expect(screen.queryByText(i18n.t("writesReviewTurn"))).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(details);
    fireEvent.click(details);
    fireEvent.click(screen.getByText(i18n.t("writesReview")));
    expect(props.onReview).toHaveBeenLastCalledWith();
    const evidence: WebSessionProjection = {
      ...session,
      entries: [
        {
          type: "custom",
          id: "changes",
          timestamp: "2026-09-01T00:00:00Z",
          turnChanges: {
            sessionId: session.id,
            promptEntryId: "p",
            version: 1,
            state: "complete",
            files: [],
            fileCount: 0,
            additions: 0,
            deletions: 0,
          },
        },
      ],
    };
    view.rerender(
      <ExecutionAuthorityControl {...props} session={evidence} turn={turn} />,
    );
    fireEvent.click(details);
    fireEvent.click(screen.getByText(i18n.t("writesReviewTurn")));
    expect(props.onReview).toHaveBeenLastCalledWith("p");
    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("writesResume") }),
    );
    expect(props.onChange).toHaveBeenLastCalledWith(authority);
  },
);
it("disables mutation when disconnected or missing an exact owner", () => {
  const view = render(
    <ExecutionAuthorityControl {...props} connected={false} />,
  );
  expect(
    screen
      .getByRole("button", { name: i18n.t("writesResume") })
      .hasAttribute("disabled"),
  ).toBe(true);
  view.rerender(<ExecutionAuthorityControl {...props} authority={undefined} />);
  expect(
    screen
      .getByRole("button", { name: i18n.t("writesPause") })
      .hasAttribute("disabled"),
  ).toBe(true);
});
