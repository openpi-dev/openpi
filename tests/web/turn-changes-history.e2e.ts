import { image } from "./turn-undo-fixture.ts";
import { createExecutionAuthority } from "../../extensions/shared/execution-authority.ts";
import { registerExecutionControl } from "../../extensions/shared/execution-control.ts";
import { createTurnUndo } from "../../web/runtime/turn-undo.ts";
import { UndoJournal } from "../../web/runtime/turn-undo-journal.ts";
import {
  fileStamp,
  workspaceObserver,
  workspaceUndoPublisher,
} from "../../web/runtime/turn-undo-fs.ts";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "@playwright/test";
import { WebHost } from "../../web/host/web-host.ts";
import {
  WEB_TURN_CHANGES_ENTRY,
  type WebTurnChangesDetail,
} from "../../web/protocol/turn-changes.ts";
import { projectWebModelSearch } from "../../web/runtime/model-discovery.ts";
import type { WebRuntimeController } from "../../web/runtime/types.ts";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("saved per-turn review and full native message load at desktop and mobile widths", async ({
  browser,
}, testInfo) => {
  const cwd = await mkdtemp(join(tmpdir(), "openpi-turn-ui-"));
  const manager = SessionManager.inMemory(cwd);
  const first = manager.appendMessage({
    role: "user",
    content: "Update the report",
    timestamp: 1,
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "The report is updated." }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage,
    stopReason: "stop",
    timestamp: 2,
  });
  const changes: WebTurnChangesDetail = {
    version: 2,
    source: "file-tools",
    sessionId: manager.getSessionId(),
    promptEntryId: first,
    state: "partial",
    fileCount: 5,
    additions: 10,
    deletions: 4,
    files: Array.from({ length: 5 }, (_, index) => ({
      path: `src/report-${index + 1}.ts`,
      status: "modified" as const,
      additions: index + 1,
      deletions: 1,
      diff: `@@ -1 +1 @@\n-old-${index}\n+saved-turn-${index}`,
      diffLoaded: true,
      diffTruncated: false,
      ...(index === 4
        ? {
            additions: 0,
            deletions: 0,
            diff: "",
            diffTruncated: true,
            statsUnavailable: "before_unavailable" as const,
          }
        : {}),
    })),
  };
  manager.appendCustomEntry(WEB_TURN_CHANGES_ENTRY, changes);
  const longMessage = `Initial question: ${"long message content ".repeat(800)}END_OF_NATIVE_MESSAGE`;
  const second = manager.appendMessage({
    role: "user",
    content: longMessage,
    timestamp: 3,
  });
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "A separate, later answer." }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    usage,
    stopReason: "stop",
    timestamp: 4,
  });
  manager.appendCustomEntry(WEB_TURN_CHANGES_ENTRY, {
    ...changes,
    promptEntryId: second,
    state: "complete",
    fileCount: 1,
    additions: 1,
    deletions: 1,
    files: [{ ...changes.files[0]!, path: "src/long-report-file-name-1.ts" }],
  } satisfies WebTurnChangesDetail);
  const dispose = registerExecutionControl(manager, createExecutionAuthority());
  const journal = new UndoJournal();
  const undoDisk = createTurnUndo(
    journal,
    workspaceObserver(cwd),
    workspaceUndoPublisher(cwd),
  );
  await mkdir(join(cwd, "src"));
  const scope = {
    sessionId: changes.sessionId,
    sessionPath: `current:${changes.sessionId}`,
    promptEntryId: first,
  };
  for (const [i, file] of changes.files.entries()) {
    const path = join(cwd, file.path);
    const toolCallId = String(i);
    await writeFile(path, "old-" + i);
    const before = {
      ...image("old-" + i),
      stamp: fileStamp(await stat(path, { bigint: true })),
    };
    await writeFile(path, "saved-turn-" + i);
    journal.record(
      { turn: scope, path: file.path, toolCallId, mutationSeq: i + 1 },
      before,
      {
        ...image("saved-turn-" + i),
        stamp: fileStamp(await stat(path, { bigint: true })),
      },
    );
    journal.terminal(scope, toolCallId, "completed");
    if (i === 1) await writeFile(path, "human");
  }
  const runtime: WebRuntimeController = {
    cwd,
    workspaceSelected: true,
    sessionDirectory: cwd,
    sessionManager: manager,
    turnUndo: (request) =>
      undoDisk.run(
        request,
        manager,
        second,
        () => undefined,
        () => {},
      ),
    isIdle: () => true,
    getActiveTurn: () => undefined,
    listModels: () => [],
    searchModels: (query, limit) => projectWebModelSearch([], query, limit),
    setModel: async () => {
      throw new Error("unused");
    },
    newSession: async () => ({
      cancelled: true,
      sessionId: manager.getSessionId(),
    }),
    switchSession: async () => ({ cancelled: true }),
    cancelTurn: async (options) => ({ ...options, state: "stale-turn" }),
    subscribe: () => () => {},
    dispose: async () => {},
    sendPrompt: async () => {
      throw new Error("Fixture is read only");
    },
  };
  const host = new WebHost({ runtime });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  const page = await context.newPage();
  try {
    await host.start();
    await page.goto(host.origin);
    const card = page
      .locator(".conversation-turn")
      .first()
      .locator(".turn-changes");
    await expect(card).toContainText("已编辑 5 个文件");
    await card.getByRole("button", { name: "撤销本轮变更" }).click();
    const undo = page.getByRole("dialog", { name: "撤销本轮变更" });
    await expect(undo).toContainText("检测到冲突变更");
    await expect(undo.getByRole("button", { name: "确认撤销" })).toBeDisabled();
    await undo.getByRole("button", { name: "取消" }).click();
    const summary = card.getByRole("button", { name: "展开 (1)" });
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await expect(
      card.locator(".turn-changes-list .turn-changes-file"),
    ).toHaveCount(4);
    await summary.click();
    await expect(
      card.getByRole("button", { name: "收起", exact: true }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(
      card.locator(".turn-changes-list .turn-changes-file"),
    ).toHaveCount(5);
    await expect(card).toContainText("行数未知");
    await card.getByRole("button", { name: "审阅本轮变更" }).click();
    await expect(
      page.locator(".workbar-panel").getByRole("figure", { name: "变更差异" }),
    ).toContainText("saved-turn-0");
    await expect(page.locator(".session-changes-trigger")).toHaveCount(0);
    await page
      .locator(".workbar-panel")
      .getByRole("button", { name: "撤销本轮对此文件的修改" })
      .click();
    const fileUndo = page.getByRole("dialog", {
      name: "撤销本轮对此文件的修改",
    });
    await expect(fileUndo).toContainText("恢复原始内容");
    expect(await readFile(join(cwd, "src/report-1.ts"), "utf8")).toBe(
      "saved-turn-0",
    );
    await fileUndo.getByRole("button", { name: "确认撤销" }).click();
    await expect(fileUndo).toContainText("已撤销");
    expect(await readFile(join(cwd, "src/report-1.ts"), "utf8")).toBe("old-0");
    expect(await readFile(join(cwd, "src/report-2.ts"), "utf8")).toBe("human");
    await fileUndo.getByRole("button", { name: "关闭" }).click();
    await expect(page.locator(".workbar-panel")).toContainText("saved-turn-0");
    await page.screenshot({
      path: testInfo.outputPath("turn-review-desktop.png"),
    });
    await page.getByRole("button", { name: "返回变更文件" }).click();
    await expect(page.locator(".session-review-file")).toHaveCount(5);
    await page
      .locator(".workbar-panel")
      .getByRole("button", { name: "src/report-5.ts", exact: true })
      .click();
    await expect(page.locator(".workbar-panel")).toContainText(
      "该操作未授权读取旧内容",
    );
    await expect(page.locator(".workbar-panel")).not.toContainText(
      "没有文本差异",
    );
    await page.getByRole("button", { name: "返回变更文件" }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".workbar-panel")).toBeHidden();

    const full = page.getByRole("button", { name: "加载完整消息" });
    await expect(full).toHaveCount(1);
    await expect(page.getByText("END_OF_NATIVE_MESSAGE")).toHaveCount(0);
    await full.click();
    await expect(page.getByText("END_OF_NATIVE_MESSAGE")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 844 });
    const single = page.locator(
      ".turn-changes-single-row:has(.turn-changes-single)",
    );
    await single.scrollIntoViewIfNeeded();
    const filename = single.locator(".turn-changes-path strong");
    const review = single.getByText("查看变更", { exact: true });
    const current = single.getByRole("button", { name: /^打开当前文件/u });
    await expect(current).toBeVisible();
    const nameRect = (await filename.boundingBox())!;
    const reviewRect = (await review.boundingBox())!;
    const currentRect = (await current.boundingBox())!;
    expect(nameRect.width).toBeGreaterThan(40);
    expect(nameRect.x + nameRect.width).toBeLessThanOrEqual(reviewRect.x);
    expect(reviewRect.x + reviewRect.width).toBeLessThanOrEqual(currentRect.x);
    expect(currentRect.x + currentRect.width).toBeLessThanOrEqual(320);
    await page.setViewportSize({ width: 390, height: 844 });
    await card.scrollIntoViewIfNeeded();
    await expect(card).toBeVisible();
    expect(
      await card.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    ).toBe(true);
    const jump = page.getByRole("button", { name: "跳至最新" });
    await expect(jump).toBeVisible();
    const jumpBox = await jump.boundingBox();
    const composerBox = await page.locator(".composer").boundingBox();
    expect(
      jumpBox && composerBox && jumpBox.y + jumpBox.height < composerBox.y,
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("turn-review-mobile.png"),
    });
    await card.locator(".turn-changes-file").nth(1).click();
    await expect(
      page.locator(".workbar-panel").getByRole("figure"),
    ).toContainText("saved-turn-1");
    await expect(page.locator(".composer")).toHaveCount(1);
    await expect(page.locator(".workbar-panel")).toHaveAttribute(
      "data-auto-fullscreen",
      "true",
    );
    await expect(page.locator(".composer")).toBeHidden();
    await expect(page.locator(".task-header")).toBeHidden();
    await expect(page.locator(".review-file-preview:visible")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator(".session-review-file")).toHaveCount(5);
    await page.keyboard.press("Escape");
    await expect(card).toBeVisible();
    await expect(card.locator(".turn-changes-file").nth(1)).toBeFocused();
    await expect(page.locator(".composer")).toBeVisible();
  } finally {
    dispose();
    await context.close();
    await host.stop();
    await rm(cwd, { recursive: true, force: true });
  }
});
