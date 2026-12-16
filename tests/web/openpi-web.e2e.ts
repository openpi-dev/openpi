import { expectPrompt } from "./composer-browser.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  chromium,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { DEFAULT_SETUP_CONFIG } from "../../extensions/shared/setup-config.ts";
import type { WebSnapshot } from "../../web/protocol/types.ts";
import { projectWebSetupConfig } from "../../web/runtime/settings-catalog.ts";
import type { WebProviderAuthProjection } from "../../web/runtime/types.ts";
import {
  installThinkingFixture,
  MOCK_SESSION_ID,
  MOCK_SESSION_PATH,
} from "./thinking-e2e-support.ts";
import {
  includeConversationEntry,
  installConversationEntry,
} from "./workbench-chrome-e2e-support.ts";

const token = process.env.OPENPI_WEB_E2E_TOKEN;
if (!token) throw new Error("OPENPI_WEB_E2E_TOKEN is required");

const authenticatedPath = "/";

// route.fetch() keeps the upstream body on the per-test request context.
// Closing that context ("Test ended") drops the body, so a snapshot refresh
// still between fetch() and json() rejects a finished test with
// "Response has been disposed". Drain handlers before fixture teardown.
// A handler that fails for any other reason still fails the test. Tests that
// already closed the fixture page have finished their own handlers.
test.afterEach(async ({ page }) => {
  if (page.isClosed()) return;
  await page.unrouteAll({ behavior: "wait" });
});

for (const firstControl of ["settings", "thinking"] as const) {
  test(`first-use ${firstControl} works before sending a message and preserves the draft`, async ({
    page,
  }) => {
    const sessionId = "first-use-session";
    const path = "/first-use/session.jsonl";
    let created = false;
    let level = "high";
    let revision = 10_000;
    let creations = 0;
    const prompts: unknown[] = [];
    await page.route("**/events?**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: ": heartbeat\n\n",
      }),
    );
    await page.route("**/api/snapshot**", async (route) => {
      const response = await route.fetch();
      const snapshot = await response.json();
      snapshot.cursor = revision;
      snapshot.workspaces = [
        { path: "/first-use", name: "First use", current: created },
      ];
      snapshot.sessions = [];
      snapshot.models = [
        {
          provider: "test",
          id: "reasoner",
          name: "Reasoner",
          label: "Reasoner",
          current: true,
        },
      ];
      snapshot.thinking = {
        supported: created,
        available: created ? ["low", "high"] : ["off"],
        level: created ? level : "off",
        revision,
      };
      snapshot.runtime = { status: "idle", capabilities: {} };
      if (created) {
        snapshot.currentSessionId = sessionId;
        snapshot.currentSessionPath = path;
        snapshot.sessions = [
          {
            id: sessionId,
            path,
            cwd: "/first-use",
            source: "web-session",
            origin: "web",
            controller: "web",
            readOnly: false,
            name: "New session",
            created: "2026-09-20T00:00:00Z",
            modified: "2026-09-20T00:00:00Z",
            messageCount: 0,
            firstMessage: "",
          },
        ];
        snapshot.selectedSession = {
          id: sessionId,
          path,
          cwd: "/first-use",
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
      } else {
        delete snapshot.currentSessionId;
        delete snapshot.currentSessionPath;
        delete snapshot.selectedSession;
      }
      await route.fulfill({ response, json: snapshot });
    });
    await page.route("**/api/sessions", async (route) => {
      const body = route.request().postDataJSON();
      expect(body.workspacePath).toBe("/first-use");
      created = true;
      creations++;
      revision++;
      await route.fulfill({
        status: 201,
        json: { commandId: body.commandId, sessionId, sessionPath: path },
      });
    });
    await page.route("**/api/thinking", async (route) => {
      const body = route.request().postDataJSON();
      expect(body.sessionId).toBe(sessionId);
      level = body.level;
      revision++;
      await route.fulfill({
        json: {
          sessionId,
          supported: true,
          available: ["low", "high"],
          level,
          revision,
        },
      });
    });
    await page.route("**/api/settings/catalog?**", (route) =>
      route.fulfill({
        json: {
          sessionId,
          setup: projectWebSetupConfig(DEFAULT_SETUP_CONFIG),
          resources: {
            skills: [],
            plugins: [],
            totals: { extensions: 0, skills: 0, prompts: 0, themes: 0 },
            diagnostics: { extensionErrors: 0, skillErrors: 0 },
            truncation: {
              truncated: false,
              skillsOmitted: 0,
              pluginsOmitted: 0,
              resourcesOmitted: 0,
            },
          },
        },
      }),
    );
    await page.route("**/api/prompts", (route) => {
      prompts.push(route.request().postDataJSON());
      return route.fulfill({
        status: 500,
        json: { error: "No prompt expected" },
      });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorkbench(page);
    const settings = page.getByRole("button", { name: "设置", exact: true });
    const thinking = page.locator(".model-picker > button");
    await expect(settings).toBeEnabled();
    await expect(thinking).toBeEnabled();
    await page.locator(".workspace-picker:not(.hero-mode-picker)").click();
    await page
      .getByRole("menuitem", { name: "First use", exact: true })
      .click();
    const input = page.getByRole("textbox", { name: "描述任务" });
    await input.fill("Keep my first message");
    const openSettings = async () => {
      await settings.click();
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByRole("heading", { name: "通用设置", exact: true }),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    };
    const chooseThinking = async () => {
      await thinking.click();
      await page.getByRole("menuitem", { name: /^推理等级/ }).click();
      const high = page.getByRole("menuitemradio", {
        name: "High",
        exact: true,
      });
      await expect(high).toBeFocused();
      await high.press("ArrowUp");
      const low = page.getByRole("menuitemradio", { name: "Low", exact: true });
      await expect(low).toBeFocused();
      await low.press("Enter");
      await expect(thinking).toHaveAccessibleName(/推理等级: low/);
    };
    if (firstControl === "settings") {
      await openSettings();
      await chooseThinking();
    } else {
      await chooseThinking();
      await openSettings();
    }
    expect(creations).toBe(1);
    expect(prompts).toEqual([]);
    await expectPrompt(input, "Keep my first message");
    await page.unrouteAll({ behavior: "wait" });
  });
}

function alignControlledSessionFixture(snapshot: WebSnapshot) {
  const session = snapshot.selectedSession;
  if (!session || session.id !== snapshot.currentSessionId) {
    throw new Error("A controlled fixture must select its current Session");
  }
  snapshot.currentSessionPath = session.path;
  snapshot.sessions = [
    {
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: "Browser fixture",
      source: "web-session",
      origin: "web",
      controller: "web",
      readOnly: false,
      created: "2026-09-07T00:00:00Z",
      modified: "2026-09-07T00:00:00Z",
      messageCount: session.entries.length,
      firstMessage: "",
    },
  ];
  snapshot.workspaces = [
    { path: session.cwd, name: "Fixture workspace", current: true },
  ];
}

for (const width of [1280, 390]) {
  test(`message editing and composer resizing preserve readable layout at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.route("**/events?**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: ": heartbeat\n\n",
      }),
    );
    await page.route("**/api/snapshot**", async (route) => {
      const response = await route.fetch();
      const snapshot = (await response.json()) as WebSnapshot;
      const session = snapshot.selectedSession ?? {
        id: "layout-source",
        path: "/layout/source.jsonl",
        cwd: "/layout",
        entries: [],
        bytes: 0,
        truncation: {
          truncated: false,
          entriesOmitted: 0,
          messagesTruncated: 0,
          messagePartsOmitted: 0,
          maxBytes: 2 * 1024 * 1024,
        },
        history: { leafEntryId: "layout-assistant", beforeEntryId: null },
      };
      snapshot.selectedSession = session;
      session.id = "layout-source";
      session.path = "/layout/source.jsonl";
      snapshot.currentSessionId = session.id;
      snapshot.runtime.status = "idle";
      delete snapshot.runtime.activeTurn;
      delete snapshot.selectedExecution;
      session.entries = [
        {
          id: "layout-user",
          type: "message",
          timestamp: "2026-09-18T00:00:00Z",
          message: { role: "user", content: "Original message ".repeat(30) },
        },
        {
          id: "layout-assistant",
          type: "message",
          timestamp: "2026-09-18T00:00:01Z",
          message: {
            role: "assistant",
            content: Array.from(
              { length: 50 },
              (_, index) => `Paragraph ${index + 1}`,
            ).join("\n\n"),
          },
        },
      ];
      session.history = {
        leafEntryId: "layout-assistant",
        beforeEntryId: null,
      };
      alignControlledSessionFixture(snapshot);
      await route.fulfill({ response, json: snapshot });
    });
    await openWorkbench(page);
    const conversation = page.getByRole("log", { name: "Conversation" });
    const input = page.getByRole("textbox", { name: "描述任务" });
    const bottomGap = () =>
      conversation.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
    await expect.poll(bottomGap).toBeLessThan(2);
    await input.fill(
      Array.from({ length: 14 }, (_, index) => `Draft line ${index}`).join(
        "\n",
      ),
    );
    await expect.poll(bottomGap).toBeLessThan(2);
    await input.fill("");
    await expect.poll(bottomGap).toBeLessThan(2);
    await conversation.evaluate((el) => {
      // Establish a reading position, rather than starting the stylesheet's
      // smooth-scroll animation while a resize notification is still pending.
      el.scrollTo({ top: 120, behavior: "instant" });
    });
    await expect
      .poll(() => conversation.evaluate((el) => el.scrollTop))
      .toBe(120);
    await input.fill("Reading history\n".repeat(12));
    await expect
      .poll(() => conversation.evaluate((el) => el.scrollTop))
      .toBe(120);
    await input.fill("");
    await page
      .getByRole("button", { name: "修改并从这里重跑", exact: true })
      .click();
    const editor = page.getByRole("textbox", {
      name: "修改并从这里重跑",
      exact: true,
    });
    await expect(editor).toBeVisible();
    await expect(page.locator(".message-row.user .message-body")).toBeHidden();
    const dimensions = await page.locator(".message-editor").evaluate((el) => ({
      width: el.getBoundingClientRect().width,
      rowWidth: el.parentElement!.getBoundingClientRect().width,
      right: el.getBoundingClientRect().right,
      viewport: document.documentElement.clientWidth,
    }));
    expect(dimensions.width).toBeGreaterThan(
      Math.min(600, dimensions.rowWidth - 2),
    );
    expect(dimensions.right).toBeLessThanOrEqual(dimensions.viewport);
    await editor.fill("Cancelled edit");
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page
      .getByRole("button", { name: "修改并从这里重跑", exact: true })
      .click();
    await expect(editor).toHaveValue("Original message ".repeat(30));
    // Finish active snapshot handlers before Playwright disposes their context.
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const width of [1280, 390]) {
  test(`long code blocks copy cleanly without widening the page at ${width}px`, async ({
    page,
  }, testInfo) => {
    const source = [
      'const messages = ["开始处理", "处理中", "处理完成"];',
      'const greeting = "你好，OpenPI";',
      'const longLine = "' + "long-code-value-".repeat(20) + '\";',
      "console.log(messages, greeting, longLine);",
    ].join("\n");
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript((simulateDenial) => {
      let denyNext = simulateDenial;
      if (simulateDenial) document.execCommand = () => false;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText(text: string) {
            if (denyNext) {
              denyNext = false;
              return Promise.reject(
                new DOMException("Denied", "NotAllowedError"),
              );
            }
            (
              window as Window & {
                __openPiCopiedCode?: string;
              }
            ).__openPiCopiedCode = text;
            return Promise.resolve();
          },
        },
      });
    }, width === 390);
    await page.route("**/events?**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: ": heartbeat\n\n",
      }),
    );
    await page.route("**/api/snapshot**", async (route) => {
      const response = await route.fetch();
      const snapshot = await response.json();
      snapshot.selectedSession.entries = [
        {
          id: "code-assistant",
          type: "message",
          timestamp: "2026-09-19T00:00:00Z",
          message: {
            role: "assistant",
            content: `Use \`inlineCode\` here.\n\n\`\`\`ts\n${source}\n\`\`\``,
          },
        },
      ];
      await route.fulfill({ response, json: snapshot });
    });
    await openWorkbench(page);

    const block = page.locator(".markdown-code-block");
    const copy = page.getByRole("button", { name: "复制代码", exact: true });
    await expect(block).toHaveCount(1);
    await expect(copy).toBeVisible();
    await expect
      .poll(() =>
        block.evaluate((element) => {
          const scroll = element.querySelector(".markdown-code-scroll");
          return scroll ? scroll.scrollWidth - scroll.clientWidth : 0;
        }),
      )
      .toBeGreaterThan(0);
    const dimensions = await block.evaluate((element) => {
      const scroll = element.querySelector(".markdown-code-scroll");
      const button = element.querySelector("button");
      const bounds = element.getBoundingClientRect();
      const buttonBounds = button?.getBoundingClientRect();
      return {
        pageWidth: document.documentElement.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
        blockRight: bounds.right,
        buttonRight: buttonBounds?.right ?? Number.POSITIVE_INFINITY,
        preClientWidth: scroll?.clientWidth ?? 0,
        preScrollWidth: scroll?.scrollWidth ?? 0,
      };
    });
    expect(dimensions.pageWidth).toBeLessThanOrEqual(width);
    expect(dimensions.blockRight).toBeLessThanOrEqual(width);
    expect(dimensions.buttonRight).toBeLessThanOrEqual(width);
    expect(dimensions.preScrollWidth).toBeGreaterThan(
      dimensions.preClientWidth,
    );

    const scroll = page.locator(".markdown-code-scroll");
    await scroll.focus();
    await expect(scroll).toHaveCSS("outline-style", "solid");
    await expect(scroll).toHaveCSS("outline-width", "2px");
    for (let index = 0; index < 8; index++) await scroll.press("ArrowRight");
    await expect
      .poll(() => scroll.evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);

    if (width === 390) {
      await copy.click();
      await expect(block.getByRole("status")).toHaveText(
        "无法复制代码，请选中后手动复制。",
      );
      await expect(copy).toBeEnabled();
      await expect(copy).toBeFocused();
      expect(
        await block.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
    }
    await copy.click();
    await expect(block.getByRole("status")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "代码已复制", exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () =>
          (
            window as Window & {
              __openPiCopiedCode?: string;
            }
          ).__openPiCopiedCode,
      ),
    ).toBe(`${source}\n`);
    expect(
      (await new AxeBuilder({ page }).include(".markdown-code-block").analyze())
        .violations,
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`code-block-${width}.png`),
    });
  });
}

for (const viewport of [
  { width: 768, height: 1024, label: "tablet" },
  { width: 640, height: 500, label: "effective 200% of 1280x1000" },
] as const) {
  test(`composer remains reachable at ${viewport.width}px (${viewport.label})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    let admissions = 0;
    await page.route("**/api/prompt", (route) => {
      admissions++;
      return route.abort();
    });
    await openWorkbench(page);
    const input = page.getByRole("textbox", { name: "描述任务" });
    await input.fill("组合输入");
    await input.evaluate((element) => {
      element.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      element.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          isComposing: true,
          bubbles: true,
        }),
      );
    });
    expect(admissions).toBe(0);
    await expectPrompt(input, "组合输入");
    await input.evaluate((element) =>
      element.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true }),
      ),
    );
    await input.press("Shift+Enter");
    await expectPrompt(input, "组合输入\n");
    await input.fill("多行草稿\n".repeat(12));
    const send = page.getByRole("button", { name: "发送", exact: true });
    await expect(send).toBeVisible();
    const bounds = await send.boundingBox();
    expect(bounds?.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`composer-${viewport.width}.png`),
    });
    expect(admissions).toBe(0);
  });
}

test("provider failures remain visible after refresh without discarding partial text", async ({
  page,
}, testInfo) => {
  let content = "";
  let stopReason: "error" | "aborted" = "error";
  const retried: { content: string; retryEntryId?: string }[] = [];
  await page.route("**/events?**", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: ": heartbeat\n\n",
    }),
  );
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.selectedSession.entries = [
      {
        id: "failed-user",
        type: "message",
        timestamp: "2026-09-18T00:00:00Z",
        message: { role: "user", content: "Question" },
      },
      {
        id: "failed-assistant",
        type: "message",
        timestamp: "2026-09-18T00:00:01Z",
        message: {
          role: "assistant",
          content,
          stopReason,
          ...(stopReason === "error"
            ? { errorMessage: "gateway_concurrency_limit (429)" }
            : {}),
        },
      },
    ];
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/api/prompt", async (route) => {
    const body = route.request().postDataJSON() as {
      content: string;
      retryEntryId?: string;
    };
    retried.push({ content: body.content, retryEntryId: body.retryEntryId });
    await route.fulfill({ json: { id: "provider-retry", accepted: true } });
  });
  await openWorkbench(page);
  const notice = page.getByRole("alert");
  await expect(
    notice.locator(":scope > .execution-error-content > p"),
  ).toHaveText("模型服务的并发请求已达上限，请等待正在进行的请求结束后重试。");
  await expect(notice.locator("details")).not.toHaveAttribute("open", "");
  await expect(notice.locator("details pre")).toBeHidden();
  await notice.getByText("错误详情", { exact: true }).click();
  await expect(notice.locator("details pre")).toBeVisible();
  await expect(notice.locator("details pre")).toHaveText(
    "gateway_concurrency_limit (429)",
  );
  await notice.getByText("错误详情", { exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "gateway_concurrency_limit (429)",
  );
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.getByRole("button", { name: "重试消息" })).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`provider-retry-${width}.png`),
      fullPage: true,
    });
  }
  await page.getByRole("button", { name: "重试消息" }).click();
  await expect
    .poll(() => retried)
    .toEqual([{ content: "", retryEntryId: "failed-assistant" }]);
  await expect(page.locator(".message-row.user")).toHaveCount(1);
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    "gateway_concurrency_limit (429)",
  );
  content = "Partial answer";
  await page.reload();
  await expect(page.getByText("Partial answer")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "gateway_concurrency_limit (429)",
  );
  stopReason = "aborted";
  await page.reload();
  await expect(page.getByText("Partial answer")).toBeVisible();
  await expect(page.getByText("模型请求已停止")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Drain snapshot handlers before the per-test request context is disposed.
  await page.unrouteAll({ behavior: "wait" });
});

async function showTaskChrome(page: Page) {
  await installConversationEntry(page);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".task-header")).toBeVisible();
}

async function openWorkbench(page: Page) {
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.protocol.startsWith("http") &&
      url.origin !== "http://127.0.0.1:57109"
    ) {
      externalRequests.push(request.url());
    }
  });
  await page.goto(authenticatedPath, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("textbox", { name: /^(描述任务|选择工作区)$/ }),
  ).toBeVisible();
  const landingDock = page.locator(".landing .composer-dock");
  if (await landingDock.isVisible())
    await expect(landingDock).toHaveCSS("opacity", "1");
  return externalRequests;
}

async function dragPane(page: Page, side: "left" | "right", deltaX: number) {
  const handle = page.locator(`[data-pane-resizer="${side}"]`);
  const bounds = await handle.boundingBox();
  expect(bounds).not.toBeNull();
  const startX = bounds!.x + bounds!.width / 2;
  const y = bounds!.y + Math.min(120, bounds!.height / 2);
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, y, { steps: 8 });
  await page.mouse.up();
}

async function openWorkbarTool(page: Page, name: string) {
  const trigger = page.locator(
    'button.task-tools-trigger[aria-label="打开工具"]',
  );
  const workbar = page.locator(".workbar-panel");
  if (!(await workbar.isVisible())) {
    if (!(await trigger.isVisible())) await showTaskChrome(page);
    await trigger.click();
  }
  await expect(workbar).toBeVisible();
  const existingTab = workbar
    .locator(".workbar-tab > button:first-child")
    .filter({ hasText: name });
  if (await existingTab.isVisible().catch(() => false)) {
    await existingTab.click();
  } else {
    await workbar.locator(".workbar-add-tab").click();
    const label =
      name === "终端" ? /^(?:新建)?终端/u : new RegExp(`^${name}`, "u");
    await page.getByRole("menuitem", { name: label }).click();
  }
  return workbar;
}

test("desktop panes resize by pointer and collapse beyond their thresholds", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  const sidebar = page.locator(".session-sidebar");
  const conversation = page.locator(".conversation-shell");
  const sidebarHandle = page.getByRole("separator", { name: "调整侧边栏宽度" });
  await sidebarHandle.press("Enter");
  await expect(sidebar).toHaveCSS("width", "280px");
  await expect(sidebarHandle).toHaveAttribute("aria-valuemin", "264");
  await expect(sidebarHandle).toHaveAttribute("aria-valuemax", "420");
  await sidebarHandle.press("Home");
  await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "264");
  await expect(sidebar).toHaveCSS("width", "264px");
  await sidebarHandle.press("Enter");
  await expect(sidebar).toHaveCSS("width", "280px");
  const initialSidebar = await sidebar.boundingBox();
  const initialConversation = await conversation.boundingBox();
  expect(initialSidebar).not.toBeNull();
  expect(initialConversation).not.toBeNull();

  await sidebarHandle.press("ArrowRight");
  await expect(sidebarHandle).toHaveAttribute("aria-valuenow", "296");
  await expect(sidebar).toHaveCSS("width", "296px");
  await sidebarHandle.press("Enter");
  await expect(sidebar).toHaveCSS("width", "280px");

  await dragPane(page, "left", 80);
  await expect
    .poll(async () => (await sidebar.boundingBox())?.width ?? 0)
    .toBeGreaterThan(initialSidebar!.width + 60);
  await expect
    .poll(async () => (await conversation.boundingBox())?.width ?? 0)
    .toBeLessThan(initialConversation!.width - 60);

  await dragPane(page, "left", -240);
  await expect(sidebar).toHaveCSS("width", "56px");
  await expect(page.locator('[data-pane-resizer="left"]')).toHaveCount(0);
  await page.getByRole("button", { name: "展开侧边栏", exact: true }).click();

  const workbar = await openWorkbarTool(page, "文件");
  const workbarHandle = page.getByRole("separator", { name: "调整工具栏宽度" });
  await workbarHandle.press("Enter");
  await expect(workbarHandle).toHaveAttribute("aria-valuenow", "648");
  await workbarHandle.press("ArrowLeft");
  await expect(workbarHandle).toHaveAttribute("aria-valuenow", "664");
  await workbarHandle.press("Enter");
  await expect(workbarHandle).toHaveAttribute("aria-valuenow", "648");
  const centerBeforeRightDrag = await conversation.boundingBox();
  await dragPane(page, "right", -70);
  await expect
    .poll(async () => (await conversation.boundingBox())?.width ?? 0)
    .toBeLessThan(centerBeforeRightDrag!.width - 50);

  await dragPane(page, "right", -360);
  await expect(conversation).toBeVisible();
  await expect(page.locator(".composer")).toHaveCount(1);
  await expect(page.locator(".composer")).toBeVisible();
  await expect(page.locator(".task-header")).toBeHidden();
  await expect(workbar).toBeVisible();
  await expect(page.locator('[data-pane-resizer="right"]')).toHaveCount(0);
  await workbar.getByRole("button", { name: "返回聊天", exact: true }).click();
  await expect(conversation).toBeVisible();
  await expect(page.locator('[data-pane-resizer="right"]')).toHaveCount(1);

  await dragPane(page, "right", 540);
  await expect(workbar).toBeHidden();
  await expect(page.locator('[data-pane-resizer="right"]')).toHaveCount(0);
});

test("left divider follows visible sidebar between desktop breakpoints", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await openWorkbench(page);
  const sidebar = page.locator(".session-sidebar");
  const left = page.locator('[data-pane-resizer="left"]');
  await expect(sidebar).toHaveCSS("width", "56px");
  await expect(left).toHaveCount(0);
  await sidebar.getByRole("button", { name: "展开侧边栏" }).click();
  await expect(left).toBeVisible();
  await left.press("Enter");
  await expect(sidebar).toHaveCSS("width", "280px");
  await dragPane(page, "left", 80);
  await expect(sidebar).toHaveCSS("width", "360px");
  await dragPane(page, "left", -60);
  await expect(sidebar).toHaveCSS("width", "300px");
  await page.setViewportSize({ width: 760, height: 900 });
  await expect(sidebar).toBeHidden();
  await expect(left).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 900 });
  await sidebar.getByRole("button", { name: "展开侧边栏" }).click();
  await expect(left).toBeVisible();
  const panel = await openWorkbarTool(page, "文件");
  await expect(panel).toBeVisible();
  await expect(sidebar).toHaveCSS("width", "300px");
  await expect(left).toHaveCount(0);
});

test("left divider still expands after the workbar takes the main view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  const sidebar = page.locator(".session-sidebar");
  const left = page.locator('[data-pane-resizer="left"]');
  await left.press("Enter");
  await expect(sidebar).toHaveCSS("width", "280px");
  const workbar = await openWorkbarTool(page, "文件");
  const right = page.locator('[data-pane-resizer="right"]');
  await right.press("Enter");
  await expect(right).toHaveAttribute("aria-valuenow", "648");
  await right.press("End");
  await expect(right).toHaveAttribute("aria-valuenow", "760");
  await dragPane(page, "right", -100);
  await expect(right).toHaveCount(0);
  await expect(page.locator(".app-shell")).toHaveClass(/center-collapsed/);
  await expect(left).toHaveAttribute("aria-valuemax", "420");
  const composer = page.getByRole("textbox", { name: "描述任务" });
  await composer.fill("keep drafting while resizing");
  const originalEditor = await composer.elementHandle();

  const bounds = await left.boundingBox();
  expect(bounds).not.toBeNull();
  expect(
    await page.evaluate(
      ({ x, y }) =>
        document.elementFromPoint(x, y)?.getAttribute("data-pane-resizer"),
      { x: bounds!.x + bounds!.width / 2, y: 440 },
    ),
  ).toBe("left");
  await dragPane(page, "left", 80);
  await expect(sidebar).toHaveCSS("width", "360px");
  await expectPrompt(composer, "keep drafting while resizing");
  expect(
    await composer.evaluate(
      (element, initial) => element === initial,
      originalEditor,
    ),
  ).toBe(true);
  const save = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/settings/preferences") &&
      response.request().method() === "POST" &&
      response.request().postDataJSON().sidebarWidth === 300,
  );
  await dragPane(page, "left", -60);
  await expect(sidebar).toHaveCSS("width", "300px");
  await save;
  await workbar.getByRole("button", { name: "返回聊天", exact: true }).click();
  await expect(right).toHaveCount(1);
  await workbar
    .getByRole("button", { name: "收起工具栏", exact: true })
    .click();
  await expect(sidebar).toHaveCSS("width", "300px");
  await page.reload();
  await expect(sidebar).toHaveCSS("width", "300px");
  await expectPrompt(composer, "keep drafting while resizing");
});

test("refreshing an open diff preserves the draft and composer focus", async ({
  page,
}) => {
  let refreshed = false;
  await page.route("**/api/git-review?**", (route) =>
    route.fulfill({
      json: {
        ok: true,
        snapshot: {
          repositoryRoot: "/workspace",
          currentBranch: "main",
          baseBranch: null,
          comparison: "unstaged",
          revision: refreshed ? "new" : "old",
          additions: 1,
          deletions: 0,
          truncated: false,
          files: [
            {
              path: "focus-note.txt",
              status: "untracked",
              additions: 1,
              deletions: 0,
              diff: `@@ -0,0 +1 @@\n+${refreshed ? "refreshed" : "original"}`,
              diffTruncated: false,
            },
          ],
        },
      },
    }),
  );
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  const workbar = await openWorkbarTool(page, "变更");
  await workbar
    .getByRole("button", { name: "focus-note.txt", exact: true })
    .click();
  const input = page.getByRole("textbox", { name: "描述任务" });
  await input.fill("Keep editing this draft");
  refreshed = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    workbar.getByRole("button", { name: "查看最新差异" }),
  ).toBeVisible();
  await expect(workbar.getByRole("figure")).toContainText("original");
  await expect(input).toBeFocused();
  await workbar.getByRole("button", { name: "查看最新差异" }).click();
  await expect(workbar.getByRole("figure")).toContainText("refreshed");
  await input.focus();
  await input.press("End");
  await input.pressSequentially(" safely");
  await expectPrompt(input, "Keep editing this draft safely");
});

test("file reference validation can be cancelled without changing the draft", async ({
  page,
}) => {
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  await page.route("**/api/artifacts/resolve", async (route) => {
    started();
    await pending;
    await route
      .fulfill({ status: 503, json: { error: "fixture unavailable" } })
      .catch(() => {});
  });
  try {
    await openWorkbench(page);
    const input = page.getByRole("textbox", { name: "描述任务" });
    await input.fill("Keep this draft");
    await page.getByRole("button", { name: "添加上下文", exact: true }).click();
    await page
      .getByRole("menuitem", { name: "文件 file", exact: true })
      .click();
    await page.getByRole("menuitem", { name: /引用工作区文件/u }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox").fill("README.md");
    await dialog.getByRole("button", { name: "插入引用" }).click();
    await requested;
    const cancel = dialog.getByRole("button", { name: "取消", exact: true });
    await expect(cancel).toBeEnabled();
    await cancel.click();
    await expect(dialog).toBeHidden();
    await expectPrompt(input, "Keep this draft");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("side conversation shows one editor in narrow layouts and preserves both drafts", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  const mainInput = page.getByRole("textbox", { name: "描述任务" });
  await mainInput.fill("Keep the main conversation draft");
  const workbar = await openWorkbarTool(page, "侧边对话");
  const sideInput = workbar.getByPlaceholder("提出一个侧边问题…");
  await sideInput.fill("Keep the side conversation draft");
  const mainForm = page.locator("form").filter({ has: mainInput });
  const sideForm = workbar.locator(".side-conversation-composer");
  await page.addStyleTag({
    content: ".composer { transition: none !important; }",
  });
  const surfaceStyle = (form: typeof sideForm) =>
    form.evaluate((element) => {
      const style = getComputedStyle(element);
      return Object.fromEntries(
        [
          "borderRadius",
          "borderWidth",
          "borderColor",
          "backgroundColor",
          "boxShadow",
          "paddingTop",
          "paddingRight",
          "paddingBottom",
          "paddingLeft",
          "minHeight",
        ].map((property) => [
          property,
          style[property as keyof CSSStyleDeclaration],
        ]),
      );
    });
  await mainInput.click();
  const mainFocus = await surfaceStyle(mainForm);
  await sideInput.click();
  expect(await surfaceStyle(sideForm)).toEqual(mainFocus);
  await workbar
    .locator(".workbar-tab > button:first-child")
    .filter({ hasText: "侧边对话" })
    .click();
  expect(await surfaceStyle(sideForm)).toEqual(await surfaceStyle(mainForm));
  await sideForm
    .getByRole("button", { name: "添加上下文", exact: true })
    .click();
  const fileReference = page.getByRole("dialog", { name: "引用工作区文件" });
  await expect(fileReference).toBeVisible();
  await fileReference
    .getByRole("button", { name: "取消", exact: true })
    .click();
  await expect(sideInput).toHaveValue("Keep the side conversation draft");

  // At 783px the rail leaves enough room for both editors. At the phone
  // breakpoint the workbar owns the viewport, including when tabs change.
  await page.setViewportSize({ width: 783, height: 900 });
  await expect(mainInput).toBeVisible();
  await expect(sideInput).toBeVisible();
  await expectPrompt(mainInput, "Keep the main conversation draft");
  for (const width of [767, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(mainInput).toBeHidden();
    await expect(sideInput).toBeVisible();
    await expect(page.locator(".composer").getByRole("textbox")).toHaveCount(1);
    await expect(sideInput).toHaveValue("Keep the side conversation draft");
    await sideInput.click();
    await expect(sideInput).toBeFocused();
    await expect(sideInput).toHaveCSS("outline-style", "none");
    expect(
      await sideForm.evaluate((element) => {
        const toolbar = element.querySelector(".composer-toolbar")!;
        return (
          toolbar.getBoundingClientRect().right <=
          element.getBoundingClientRect().right
        );
      }),
    ).toBe(true);
  }

  await workbar.getByRole("button", { name: "打开工具", exact: true }).click();
  await page.getByRole("menuitem", { name: /^浏览器/u }).click();
  await expect(mainInput).toBeHidden();
  await expect(sideInput).toBeHidden();
  await expect(
    workbar.locator('[data-kind="browser"][data-active]'),
  ).toBeVisible();
  await workbar
    .locator(".workbar-tab > button:first-child")
    .filter({ hasText: "侧边对话" })
    .click();
  await expect(mainInput).toBeHidden();
  await expect(sideInput).toHaveValue("Keep the side conversation draft");

  await workbar.getByRole("button", { name: "退出全屏" }).click();
  await expect(mainInput).toBeVisible();
  await expectPrompt(mainInput, "Keep the main conversation draft");
  await expect(page.locator(".composer").getByRole("textbox")).toHaveCount(1);

  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbarTool(page, "侧边对话");
  await expect(mainInput).toBeVisible();
  await expect(sideInput).toBeVisible();
  await expect(sideInput).toHaveValue("Keep the side conversation draft");
  await expectPrompt(mainInput, "Keep the main conversation draft");
});

test("workbar exposes its tools and completes a side conversation lifecycle", async ({
  page,
}) => {
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = (await response.json()) as WebSnapshot;
    includeConversationEntry(snapshot);
    snapshot.runtime.status = "running";
    snapshot.runtime.activeTurn = {
      sessionId: snapshot.selectedSession!.id,
      commandId: "busy-parent",
      epoch: 1,
    };
    await route.fulfill({ response, json: snapshot });
  });
  type SideAction = {
    sessionPath: string;
    sessionId: string;
    kind: "subagents";
    action: "spawn-btw" | "send-btw" | "cancel-btw";
    prompt?: string;
    id?: string;
    text?: string;
  };
  const actions: SideAction[] = [];
  const turns: Array<{ question: string; answer: string }> = [];
  let status: "running" | "done" = "running";
  const detail = () => ({
    kind: "subagents" as const,
    id: "btw-e2e",
    title: "Focused side question",
    origin: "btw" as const,
    status,
    ...(status === "done"
      ? { outcome: "interrupted" as const, settledAt: 2 }
      : {}),
    createdAt: 1,
    cwd: "/workspace",
    model: "fixture/model",
    prompt: turns[0]?.question ?? "",
    transcript: turns.flatMap((turn) => [
      { kind: "user" as const, text: turn.question },
      {
        kind: "assistant" as const,
        parts: [{ type: "text" as const, text: turn.answer }],
      },
    ]),
    liveTools: [],
    finalText: turns.at(-1)?.answer ?? "",
    truncated: false,
    omittedEntries: 0,
  });
  await page.route("**/api/capabilities/action", async (route) => {
    const action = route.request().postDataJSON() as SideAction;
    actions.push(action);
    if (action.action === "spawn-btw") {
      turns.push({
        question: action.prompt ?? "",
        answer: "Side response",
      });
    } else if (action.action === "send-btw") {
      turns.push({
        question: action.text ?? "",
        answer: "Follow-up response",
      });
    } else {
      status = "done";
    }
    await route.fulfill({
      json: {
        sessionId: action.sessionId,
        sessionPath: action.sessionPath,
        detail: detail(),
      },
    });
  });
  await page.route("**/api/capabilities/detail?**", async (route) => {
    const sessionId = new URL(route.request().url()).searchParams.get(
      "sessionId",
    );
    await route.fulfill({
      json: {
        sessionId,
        sessionPath: new URL(route.request().url()).searchParams.get(
          "sessionPath",
        ),
        detail: detail(),
      },
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  await page
    .locator('button.task-tools-trigger[aria-label="打开工具"]')
    .click();
  const start = page.getByRole("region", { name: "打开工具" });
  await expect(
    start.getByRole("button", { name: /^工作区文件/u }),
  ).toBeVisible();
  await expect(start.getByRole("button", { name: /^新建终端/u })).toBeVisible();
  await start.getByRole("button", { name: "更多工具" }).click();
  const toolsMenu = page.getByRole("menu", { name: "更多工具" });
  await expect(toolsMenu.getByRole("menuitem")).toHaveCount(4);
  for (const name of ["侧边对话", "变更", "浏览器", "来源"]) {
    await expect(
      toolsMenu.getByRole("menuitem", { name: new RegExp(`^${name}`, "u") }),
    ).toBeVisible();
  }
  await toolsMenu.getByRole("menuitem", { name: /^变更/u }).click();
  const launcher = page.locator(".workbar-panel");
  const review = launcher.locator(".review-panel");
  await expect(review).toBeVisible();
  await launcher
    .getByRole("button", { name: "关闭 变更", exact: true })
    .click();
  await expect(launcher.locator(".workbar-launcher-list")).toBeVisible();

  const workbar = await openWorkbarTool(page, "侧边对话");
  const question = workbar.getByPlaceholder("提出一个侧边问题…");
  await question.fill("Inspect this in isolation");
  await question.press("Enter");
  await expect(workbar.getByText("Side response")).toBeVisible();
  await expect(workbar.locator(".model-picker-label")).toHaveText(
    "fixture/model",
  );
  await workbar.getByRole("button", { name: "模型: fixture/model" }).click();
  await expect(
    page.getByText("这是当前侧边对话使用的模型。", { exact: true }),
  ).toBeVisible();
  await workbar.getByRole("button", { name: "模型: fixture/model" }).click();
  await expect(
    page.getByRole("button", { name: "停止当前轮次", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => actions.map((action) => action.action))
    .toEqual(["spawn-btw"]);

  const followUp = workbar.getByPlaceholder("继续追问…");
  await followUp.fill("Check one more detail");
  await followUp.press("Enter");
  await expect(workbar.getByText("Follow-up response")).toBeVisible();
  await expect
    .poll(() => actions.map((action) => action.action))
    .toEqual(["spawn-btw", "send-btw"]);
  await workbar.getByRole("button", { name: "停止", exact: true }).click();
  await expect
    .poll(() => actions.map((action) => action.action))
    .toEqual(["spawn-btw", "send-btw", "cancel-btw"]);
  await expect(workbar.getByRole("button", { name: "停止" })).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath("side-chat-interrupted.png"),
  });
  expect(
    (await new AxeBuilder({ page }).include(".workbar-panel").analyze())
      .violations,
  ).toEqual([]);
});

test("terminal launcher creates independent real workspace shells and closes only the selected tab", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  await openWorkbarTool(page, "终端");
  const workbar = page.locator(".workbar-panel");
  const terminal = workbar.locator(
    '[data-tab="terminal"] .interactive-terminal',
  );
  await expect(terminal.locator(".terminal-status-dot.ready")).toBeVisible();
  const input = terminal.locator(".xterm-helper-textarea");
  await input.focus();
  await page.keyboard.type(
    "export OPENPI_TERMINAL_INSTANCE=first; printf 'OPENPI_WEB_TERMINAL_OK\\n'",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(() => terminal.locator(".xterm-rows").textContent())
    .toContain("OPENPI_WEB_TERMINAL_OK");
  await workbar.locator(".workbar-add-tab").click();
  const launcher = page.getByRole("menu");
  await expect(launcher).toBeVisible();
  await expect(
    launcher.getByRole("menuitem", { name: /^新建终端/u }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("multi-terminal-launcher.png"),
  });
  await launcher.getByRole("menuitem", { name: /^新建终端/u }).click();
  const second = workbar.locator(
    '[data-tab^="terminal:"] .interactive-terminal',
  );
  await expect(second.locator(".terminal-status-dot.ready")).toBeVisible();
  await expect(workbar.locator('[data-tool="terminal"]')).toHaveCount(2);
  await second.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(
    "printf 'SECOND_SHELL_%s\\n' \"${OPENPI_TERMINAL_INSTANCE-unset}\"",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(() => second.locator(".xterm-rows").textContent())
    .toContain("SECOND_SHELL_unset");
  const firstTab = workbar
    .getByRole("toolbar")
    .getByRole("button", { name: "终端", exact: true });
  await firstTab.click();
  await input.focus();
  await page.keyboard.type(
    "printf 'FIRST_SHELL_%s\\n' \"$OPENPI_TERMINAL_INSTANCE\"",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(() => terminal.locator(".xterm-rows").textContent())
    .toContain("FIRST_SHELL_first");
  await firstTab.dblclick();
  const rename = page.getByRole("dialog", { name: "重命名终端" });
  await rename.getByRole("textbox", { name: "终端名称" }).fill("开发服务");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    workbar
      .getByRole("toolbar")
      .getByRole("button", { name: "开发服务", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(workbar.locator('[data-tool="terminal"]')).toHaveCount(2);
  await expect(
    workbar
      .getByRole("toolbar")
      .getByRole("button", { name: "开发服务", exact: true }),
  ).toBeVisible();
  await expect(terminal.locator(".terminal-status-dot.ready")).toBeVisible();
  await input.focus();
  await page.keyboard.type(
    "printf 'RELOADED_FIRST_%s\\n' \"$OPENPI_TERMINAL_INSTANCE\"",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(() => terminal.locator(".xterm-rows").textContent())
    .toContain("RELOADED_FIRST_first");
  await page.screenshot({
    path: testInfo.outputPath("multi-terminal-refreshed.png"),
  });
  await workbar
    .getByRole("toolbar")
    .getByRole("button", { name: "关闭 开发服务 并结束进程", exact: true })
    .click();
  await expect(workbar.locator('[data-tool="terminal"]')).toHaveCount(1);
  await expect(second).toBeVisible();
  await expect(
    workbar
      .getByRole("toolbar")
      .getByRole("button", { name: "终端 2", exact: true }),
  ).toBeFocused();
  await second.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("printf 'SECOND_SURVIVED\\n'");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => second.locator(".xterm-rows").textContent())
    .toContain("SECOND_SURVIVED");
  await page.screenshot({
    path: testInfo.outputPath("multi-terminal-native.png"),
  });
});

test("model configuration drafts survive switching settings tabs", async ({
  page,
}) => {
  await page.route("**/api/models/configuration?**", (route) =>
    route.fulfill({ json: { revision: "draft-test", models: [] } }),
  );
  await openWorkbench(page);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "设置" });
  const generalTab = dialog.getByRole("tab", { name: "通用设置", exact: true });
  await generalTab.focus();
  await page.keyboard.press("ArrowDown");
  await expect(
    dialog.getByRole("tab", { name: "模型", exact: true }),
  ).toBeFocused();
  await dialog.getByRole("tab", { name: "模型", exact: true }).click();
  await dialog
    .getByRole("button", { name: "添加模型提供商", exact: true })
    .click();
  await dialog
    .getByRole("button", { name: "自定义模型 API", exact: true })
    .click();
  await dialog
    .getByRole("textbox", { name: "API 地址", exact: true })
    .fill("http://localhost:12345/v1");
  await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
  await dialog
    .getByRole("textbox", { name: "模型 1 名称", exact: true })
    .fill("Unfinished model");
  await generalTab.click();
  await page.keyboard.press("End");
  await expect(
    dialog.getByRole("tab", { name: "模型", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await expect(generalTab).toBeFocused();
  await dialog.getByRole("tab", { name: "模型", exact: true }).click();
  await expect(
    dialog.getByRole("textbox", { name: "API 地址", exact: true }),
  ).toHaveValue("http://localhost:12345/v1");
  await expect(
    dialog.getByRole("textbox", { name: "模型 1 名称", exact: true }),
  ).toHaveValue("Unfinished model");
});

test("native iframe browser supports input, selection, scrolling and independent tabs", async ({
  page,
}) => {
  const fixture = createServer((request, response) => {
    if (request.url === "/blocked")
      response.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      `<!doctype html><title>Native fixture</title><input aria-label="Editor" value="original"><p id="selection">Selectable</p><a href="/next">Navigate</a><a href="/popup" target="_blank">Popup</a><div style="height:2500px">Native scrolling</div>`,
    );
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const address = fixture.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture port");
  const origin = `http://127.0.0.1:${address.port}`;
  const browserRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/browser/"))
      browserRequests.push(request.url());
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorkbench(page);
    const workbar = await openWorkbarTool(page, "浏览器");
    const active = workbar.locator(
      ".workbar-tool-panel:not([hidden]) .browser-workspace",
    );
    const tabs = workbar.locator(
      '.workbar-tab[data-kind="browser"] > button:first-child',
    );
    const navigate = async (url: string) => {
      await active.getByRole("textbox", { name: "浏览器地址" }).fill(url);
      await active
        .getByRole("button", { name: "打开地址", exact: true })
        .click();
    };
    await navigate(page.url());
    await expect(active.getByRole("alert")).toContainText("OpenPI 自身地址");
    await expect(workbar.locator("iframe")).toHaveCount(0);
    await navigate(`127.0.0.1:${address.port}`);
    const frame = active.frameLocator("iframe");
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "original",
    );
    await frame.getByRole("textbox", { name: "Editor" }).fill("原生中文输入");
    await frame.locator("#selection").dblclick({ position: { x: 30, y: 8 } });
    await expect
      .poll(() =>
        frame
          .locator("body")
          .evaluate((element) =>
            element.ownerDocument.getSelection()?.toString(),
          ),
      )
      .toBe("Selectable");
    await frame.locator("#selection").hover();
    await page.mouse.wheel(0, 500);
    await expect
      .poll(() =>
        frame
          .locator("body")
          .evaluate(
            (element) => element.ownerDocument.defaultView?.scrollY ?? 0,
          ),
      )
      .toBeGreaterThan(0);
    await workbar
      .getByRole("button", { name: "新建网页标签页", exact: true })
      .click();
    await navigate(`${origin}/second`);
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "original",
    );
    await expect(tabs).toHaveCount(2);
    await tabs.first().click();
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "原生中文输入",
    );
    const browserScroll = await frame
      .locator("body")
      .evaluate((body) => body.ownerDocument.defaultView?.scrollY);
    await openWorkbarTool(page, "文件");
    await expect(
      workbar.locator('div[data-tool="browser"][inert]'),
    ).toHaveCount(2);
    await expect(workbar.locator("iframe")).toHaveCount(2);
    await workbar
      .locator('.workbar-tab[data-kind="files"] .workbar-tab-close')
      .click();
    await expect(tabs.first()).toHaveAttribute("aria-pressed", "true");
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "原生中文输入",
    );
    expect(
      await frame
        .locator("body")
        .evaluate((body) => body.ownerDocument.defaultView?.scrollY),
    ).toBe(browserScroll);
    const popupPromise = page.waitForEvent("popup");
    await frame.getByRole("link", { name: "Popup", exact: true }).click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(`${origin}/popup`);
    await popup.close();
    await frame.getByRole("link", { name: "Navigate", exact: true }).click();
    await expect(active.getByRole("status")).toContainText("网页已跳转");
    await expect(
      active.getByRole("button", { name: "后退", exact: true }),
    ).toBeDisabled();
    await active.getByRole("button", { name: "重新加载", exact: true }).click();
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "original",
    );
    await expect(active.getByRole("status")).toHaveCount(0);
    await navigate(`${origin}/toolbar`);
    await active.getByRole("button", { name: "后退", exact: true }).click();
    await expect(active.locator("iframe")).toHaveAttribute("src", `${origin}/`);
    await active.getByRole("button", { name: "前进", exact: true }).click();
    await expect(active.locator("iframe")).toHaveAttribute(
      "src",
      `${origin}/toolbar`,
    );
    await workbar
      .getByRole("button", { name: "收起工具栏", exact: true })
      .click();
    await expect(page.locator(".workbar-panel iframe")).toHaveCount(0);
    await page
      .locator('button.task-tools-trigger[aria-label="打开工具"]')
      .click();
    await expect(workbar.locator("iframe")).toHaveCount(2);
    await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
      "original",
    );
    await workbar
      .getByRole("button", { name: "收起工具栏", exact: true })
      .hover();
    await expect(
      workbar.getByRole("tooltip").filter({ hasText: "收起工具栏" }),
    ).toBeVisible();
    await navigate(`${origin}/blocked`);
    await expect(active.locator("iframe")).toHaveAttribute(
      "src",
      `${origin}/blocked`,
    );
    const external = active.getByRole("button", { name: "在外部浏览器打开" });
    await expect(external).toBeEnabled();
    await external.hover();
    await expect(page.getByText(/遇到空白页/).first()).toBeVisible();
    await tabs.first().focus();
    await page.keyboard.press("End");
    await expect(tabs.last()).toBeFocused();
    await page.keyboard.press("Delete");
    await expect(workbar.locator("iframe")).toHaveCount(1);
    await expect(tabs).toBeFocused();
    await page.keyboard.press("Delete");
    await expect(workbar.locator("iframe")).toHaveCount(0);
    await expect(workbar.locator(".workbar-launcher")).toBeVisible();
    await expect(workbar.locator(".workbar-add-tab")).toBeFocused();
    await expect(workbar.locator("video, .browser-viewport")).toHaveCount(0);
    expect(browserRequests).toEqual([]);
  } finally {
    fixture.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      fixture.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test.describe("installed browser enhancement", () => {
  test("defaults on only in OpenPI and bridges native navigation and popup tabs", async ({
    baseURL,
  }) => {
    const profile = await mkdtemp(join(tmpdir(), "openpi-browser-extension-"));
    const context = await chromium.launchPersistentContext(profile, {
      baseURL,
      locale: "zh-CN",
      // Extensions require full Chromium, including in headless CI.
      channel: "chromium",
      executablePath: process.env.OPENPI_WEB_BROWSER_EXECUTABLE,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging"],
    });
    const page = context.pages()[0]!;
    const loads = new Map<string, number>();
    let origin = "";
    const fixture = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://localhost").pathname;
      if (path === "/script.js") {
        response.setHeader("Content-Type", "text/javascript");
        response.end(
          "document.querySelector('#script-popup').onclick=()=>window.open('/script-target','_blank');document.querySelector('#spa').onclick=()=>{history.pushState({},'', '/spa');document.title='SPA title';};document.querySelector('#empty-popup').onclick=()=>window.open('','_blank');",
        );
        return;
      }
      if (path === "/redirect") {
        response.writeHead(302, {
          Location: origin.replace("127.0.0.1", "localhost") + "/final",
        });
        response.end();
        return;
      }
      loads.set(path, (loads.get(path) ?? 0) + 1);
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.setHeader("X-Frame-Options", "DENY");
      response.setHeader(
        "Content-Security-Policy",
        `script-src 'self'; object-src 'none'${path === "/csp" ? "; frame-ancestors 'none'" : ""}`,
      );
      if (path === "/outsider") {
        response.end(
          `<title>Other local app</title><iframe src="${origin}/denied"></iframe>`,
        );
        return;
      }
      response.end(
        `<title>Native ${path}</title><input aria-label="Editor" value="original"><a href="/next">Next</a><a href="/popup" target="_blank">New link</a><a href="/redirect">Cross origin</a><button id="script-popup">Script popup</button><button id="empty-popup">Empty popup</button><button id="spa">SPA</button><script>window.inlineExecuted=true</script><script src="/script.js"></script>`,
      );
    });
    await new Promise<void>((resolve) =>
      fixture.listen(0, "127.0.0.1", resolve),
    );
    const address = fixture.address();
    if (!address || typeof address === "string")
      throw new Error("Missing fixture port");
    origin = `http://127.0.0.1:${address.port}`;
    try {
      const cdp = await context.browser()!.newBrowserCDPSession();
      await cdp.send("Extensions.loadUnpacked", {
        path: join(process.cwd(), "web/browser-extension"),
      });
      const worker =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent("serviceworker"));
      await worker.evaluate(() => true);
      await page.setViewportSize({ width: 1440, height: 900 });
      await openWorkbench(page);
      const workbar = await openWorkbarTool(page, "浏览器");
      const active = workbar.locator(
        ".workbar-tool-panel:not([hidden]) .browser-workspace",
      );
      const tabs = workbar.locator(
        '.workbar-tab[data-kind="browser"] > button:first-child',
      );
      const addressBar = active.getByRole("textbox", { name: "浏览器地址" });
      const frame = active.frameLocator("iframe");
      const clickInFrame = async (target: Locator) => {
        // Fresh cross-origin frame DOM can be visible before native pointer
        // events reach it. Position the pointer before clicking once.
        await target.hover();
        await target.click();
      };
      await expect(active.getByText(/浏览增强已开启/)).toBeVisible();
      await addressBar.fill(`${origin}/start`);
      await active
        .getByRole("button", { name: "打开地址", exact: true })
        .click();
      await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
        "original",
      );
      await expect(tabs.first()).toHaveAttribute("title", /Native \/start$/u);
      expect(
        await frame
          .locator("body")
          .evaluate(() => Reflect.get(window, "inlineExecuted")),
      ).toBeUndefined();
      await frame.locator("body").evaluate(
        (_, id) => {
          parent.postMessage(
            {
              source: "openpi-browser-extension",
              type: "open",
              id,
              url: `${location.origin}/forged`,
            },
            "*",
          );
        },
        await active.locator("iframe").getAttribute("data-openpi-browser-page"),
      );
      await clickInFrame(
        frame.getByRole("link", { name: "Next", exact: true }),
      );
      await expect(addressBar).toHaveValue(`${origin}/next`);
      await expect(
        active.getByRole("button", { name: "后退", exact: true }),
      ).toBeEnabled();
      await active.getByRole("button", { name: "后退", exact: true }).click();
      await expect(addressBar).toHaveValue(`${origin}/start`);
      await active.getByRole("button", { name: "前进", exact: true }).click();
      await expect(addressBar).toHaveValue(`${origin}/next`);
      await frame
        .getByRole("textbox", { name: "Editor" })
        .fill("keep current URL");
      const beforeReload = loads.get("/next") ?? 0;
      await active
        .getByRole("button", { name: "重新加载", exact: true })
        .click();
      await expect
        .poll(() => loads.get("/next") ?? 0)
        .toBeGreaterThan(beforeReload);
      await expect(frame.getByRole("textbox", { name: "Editor" })).toHaveValue(
        "original",
      );
      await expect(addressBar).toHaveValue(`${origin}/next`);
      await clickInFrame(
        frame.getByRole("button", { name: "SPA", exact: true }),
      );
      await expect(addressBar).toHaveValue(`${origin}/spa`);
      await expect(tabs.first()).toHaveAttribute("title", /SPA title$/u);
      await clickInFrame(
        frame.getByRole("link", { name: "New link", exact: true }),
      );
      await expect(tabs).toHaveCount(2);
      await expect(addressBar).toHaveValue(`${origin}/popup`);
      await expect(tabs.last()).toHaveText("Native /popup");
      // Both short titles must fit when the strip has space. Inline-size
      // containment used to reduce each one to a single visible character.
      await expect(tabs.locator("span")).toHaveCount(2);
      for (const label of await tabs.locator("span").all()) {
        expect(
          await label.evaluate((el) => el.scrollWidth <= el.clientWidth),
        ).toBe(true);
      }
      expect(context.pages()).toHaveLength(1);
      await clickInFrame(
        frame.getByRole("button", { name: "Script popup", exact: true }),
      );
      await expect(tabs).toHaveCount(3);
      await expect(addressBar).toHaveValue(`${origin}/script-target`);
      await expect(tabs.last()).toHaveText("Native /script-target");
      expect(context.pages()).toHaveLength(1);
      await clickInFrame(
        frame.getByRole("link", { name: "Cross origin", exact: true }),
      );
      await expect(addressBar).toHaveValue(
        origin.replace("127.0.0.1", "localhost") + "/final",
      );
      await expect(tabs.last()).toHaveText("Native /final");
      // The title can arrive before the external script attaches its click handler.
      await expect
        .poll(() => frame.locator("body").evaluate(() => document.readyState))
        .toBe("complete");
      const popupPromise = context.waitForEvent("page");
      await clickInFrame(
        frame.getByRole("button", { name: "Empty popup", exact: true }),
      );
      await (await popupPromise).close();

      for (let count = 4; count <= 8; count++) {
        await clickInFrame(
          frame.getByRole("link", { name: "New link", exact: true }),
        );
        await expect(tabs).toHaveCount(count);
        await expect(
          frame.getByRole("textbox", { name: "Editor" }),
        ).toBeVisible();
      }
      await clickInFrame(
        frame.getByRole("link", { name: "New link", exact: true }),
      );
      await expect(workbar.getByRole("alert")).toContainText("8");
      expect(context.pages()).toHaveLength(1);

      const cspErrors: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") cspErrors.push(message.text());
      });
      await addressBar.fill(`${origin}/csp`);
      await active
        .getByRole("button", { name: "打开地址", exact: true })
        .click();
      await expect
        .poll(() =>
          cspErrors.some((error) => error.includes("frame-ancestors")),
        )
        .toBe(true);

      const outsider = await context.newPage();
      const blocked: string[] = [];
      outsider.on("console", (message) => blocked.push(message.text()));
      const response = await outsider.goto(`${origin}/outsider`);
      expect(response?.headers()["x-frame-options"]).toBe("DENY");
      await expect
        .poll(() => blocked.some((error) => /X-Frame-Options/i.test(error)))
        .toBe(true);
      await outsider.close();
      const closeBrowser = workbar.locator(
        '.workbar-tab[data-kind="browser"] .workbar-tab-close',
      );
      for (let count = 8; count > 0; count--) {
        await expect(tabs).toHaveCount(count);
        await closeBrowser.last().click();
      }
      await expect(tabs).toHaveCount(0);
      await expect
        .poll(() =>
          worker.evaluate("chrome.declarativeNetRequest.getSessionRules()"),
        )
        .toEqual([]);
      await openWorkbarTool(page, "浏览器");
      await expect(active.getByText(/浏览增强已开启/)).toBeVisible();
      const retired: string[] = [];
      page.on("console", (message) => retired.push(message.text()));
      await page.goto(`${origin}/outsider`);
      await expect
        .poll(() =>
          worker.evaluate("chrome.declarativeNetRequest.getSessionRules()"),
        )
        .toEqual([]);
      // Rule deletion is asynchronous; verify requests made after its completion.
      await page.reload();
      await expect
        .poll(() => retired.some((error) => /X-Frame-Options/i.test(error)))
        .toBe(true);
    } finally {
      await context.close();
      await rm(profile, { recursive: true, force: true });
      fixture.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        fixture.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});

test("composer sends staged image data with the prompt", async ({ page }) => {
  let admission:
    | {
        content: string;
        images?: Array<{ data: string; mimeType: string }>;
      }
    | undefined;
  await page.route("**/api/prompt", async (route) => {
    admission = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      json: { id: "image-prompt", accepted: true },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  await page.locator(".composer input[type=file]").setInputFiles({
    name: "sample.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nGQAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(page.locator(".composer-attachment")).toContainText(
    "sample.png",
  );
  await page.getByRole("textbox", { name: "描述任务" }).fill("Inspect this");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => admission).toBeTruthy();
  expect(admission?.content).toBe("Inspect this");
  expect(admission?.images).toHaveLength(1);
  expect(admission?.images?.[0]?.mimeType).toBe("image/png");
  expect(admission?.images?.[0]?.data).toMatch(/^iVBOR/u);
});

test("sidebar settings stays open after an OpenPI configuration request", async ({
  page,
}) => {
  let request = "";
  await page.route("**/api/prompt", async (route) => {
    request = (route.request().postDataJSON() as { content: string }).content;
    await route.fulfill({
      status: 202,
      json: { id: "settings-request", accepted: true },
    });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openWorkbench(page);
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await expect(settings).toBeVisible();
  await settings
    .getByRole("button", { name: "配置 OpenPI", exact: true })
    .click();
  await expect(settings).toBeVisible();
  await expect(settings.getByText("配置请求已接收。")).toBeVisible();
  expect(request).toBe("/openpi-setup 和我一起检查全部 OpenPI 配置项");
});

test("production workbench is local, keyboard-operable, and accessible", async ({
  page,
}) => {
  const externalRequests = await openWorkbench(page);

  await expect(
    page.getByRole("heading", { level: 1, name: "新会话" }),
  ).toBeAttached();
  await expect(page.locator('script[src*="@vite/client"]')).toHaveCount(0);
  await expect.poll(() => externalRequests).toEqual([]);

  const logo = page.locator(".dsh-hero-title");
  await expect(logo.locator(".dsh-hero-name")).toHaveText("OpenPI");
  await expect(logo.locator(".pixel-mark i")).toHaveCount(10);
  await expect(logo.locator(".pixel-mark i").first()).toBeVisible();

  const modelControl = page.locator(".composer-toolbar .model-picker > button");
  await expect(modelControl).toHaveCount(1);
  await expect(modelControl).toBeVisible();
  await expect(page.locator(".thinking-picker")).toHaveCount(0);

  const workspaceMenu = page.getByRole("button", {
    name: "工作区选项",
  });
  await workspaceMenu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu", { name: "工作区选项" })).toBeVisible();
  await page.keyboard.press("Escape");

  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(accessibility.violations).toEqual([]);
  const width = await page.evaluate(() => ({
    client: document.body.clientWidth,
    scroll: document.body.scrollWidth,
  }));
  expect(width.scroll).toBe(width.client);
});

for (const theme of ["light", "dark"] as const) {
  test(`compact navigation preserves controls and drawer layout in ${theme} theme`, async ({
    page,
  }, testInfo) => {
    await page.route("**/api/snapshot**", async (route) => {
      const response = await route.fetch();
      const snapshot = (await response.json()) as WebSnapshot;
      includeConversationEntry(snapshot);
      snapshot.preferences = { ...snapshot.preferences, theme };
      await route.fulfill({ json: snapshot });
    });
    await openWorkbench(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const sidebar = page.locator(".session-sidebar");
    const settings = sidebar.getByRole("button", {
      name: "设置",
      exact: true,
    });
    const create = sidebar.getByRole("button", {
      name: "新建会话",
      exact: true,
    });
    await sidebar.getByRole("button", { name: "收起侧边栏" }).click();
    const expand = page.getByRole("button", { name: "展开侧边栏" });
    await expect(expand).toBeVisible();
    await expect(create).toBeVisible();
    await expect(create).toHaveAccessibleName("新建会话");
    await expect(settings).toBeVisible();
    await expect(sidebar.locator(".workspace-tree")).toBeHidden();
    await expect(sidebar).toHaveCSS("width", "56px");
    const createBox = await create.boundingBox();
    const expandBox = await expand.boundingBox();
    if (!createBox || !expandBox) throw new Error("rail actions are missing");
    expect(createBox.width).toBe(36);
    expect(createBox.height).toBe(36);
    expect(createBox.y - expandBox.y - expandBox.height).toBe(12);
    expect(Math.abs(createBox.x - expandBox.x)).toBeLessThanOrEqual(1);
    await create.focus();
    await expect(create).toBeFocused();
    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(accessibility.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`rail-${theme}.png`),
      animations: "disabled",
    });

    await expand.click();
    await expect(settings).toBeVisible();
    await sidebar.getByRole("button", { name: "收起侧边栏" }).click();
    await expect(sidebar.locator(".workspace-tree")).toBeHidden();

    // Carry the desktop collapsed state across the responsive boundary.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "打开侧边栏" }).click();
    await expect(create).toBeVisible();
    await expect(sidebar.locator(".sidebar-brand")).toBeVisible();
    await expect.poll(async () => (await sidebar.boundingBox())?.x).toBe(0);
    const brand = await sidebar.locator(".sidebar-brand-title").boundingBox();
    const drawer = await sidebar.boundingBox();
    if (!brand || !drawer) throw new Error("drawer brand is missing");
    expect(brand.x).toBeGreaterThanOrEqual(drawer.x);
    expect(brand.x + brand.width).toBeLessThanOrEqual(drawer.x + drawer.width);
    await page.screenshot({ path: testInfo.outputPath(`drawer-${theme}.png`) });
    await sidebar.getByRole("button", { name: "收起侧边栏" }).click();

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("tab", { name: "轨迹", exact: true }).click();
    const switcher = page.locator(".conversation-view-switch");
    const switchBox = await switcher.boundingBox();
    const buttons = await switcher.locator("button").all();
    const buttonBoxes = await Promise.all(
      buttons.map((button) => button.boundingBox()),
    );
    const contentWidth = buttonBoxes.reduce(
      (sum, box) => sum + (box?.width ?? 0),
      0,
    );
    expect(switchBox?.width).toBeLessThanOrEqual(contentWidth + 16);
    await page.screenshot({
      path: testInfo.outputPath(`navigation-${theme}.png`),
    });
  });
}

test("discovers and completes Pi commands without submitting unsupported commands", async ({
  page,
}) => {
  let commandReads = 0;
  const prompts: unknown[] = [];
  await page.route("**/api/commands?**", async (route) => {
    commandReads++;
    expect(
      new URL(route.request().url()).searchParams.get("sessionId"),
    ).toBeTruthy();
    await route.fulfill({
      status: 200,
      json: {
        commands: [
          {
            name: "extension:setup",
            description: "Configure the package",
            source: "extension",
            availability: "unsupported",
          },
          {
            name: "review",
            description: "Review the current change",
            source: "prompt",
            availability: "available",
            argumentHint: "[arguments]",
          },
          {
            name: "release",
            description: "Prepare a release",
            source: "skill",
            availability: "available",
            argumentHint: "[arguments]",
          },
          {
            name: "analyze",
            description: "Analyze the current change",
            source: "prompt",
            availability: "available",
          },
          {
            name: "deploy",
            description: "Prepare a deployment",
            source: "skill",
            availability: "available",
          },
          {
            name: "inspect",
            description: "Inspect the workspace",
            source: "prompt",
            availability: "available",
          },
          {
            name: "optimize",
            description: "Optimize the implementation",
            source: "skill",
            availability: "available",
          },
        ],
        totalAvailable: 7,
        truncation: {
          truncated: false,
          commandsOmitted: 0,
          maxCommands: 250,
          maxBytes: 65_536,
          bytes: 512,
        },
      },
    });
  });
  await page.route("**/api/prompt", async (route) => {
    prompts.push(route.request().postDataJSON());
    await route.fulfill({
      status: 202,
      json: { id: "unexpected-prompt", accepted: true },
    });
  });
  await openWorkbench(page);

  const input = page.getByRole("textbox", { name: "描述任务" });
  await input.fill("/");
  const listbox = page.getByRole("listbox", { name: "斜杠命令" });
  await expect(listbox).toBeVisible();
  await expect(page.locator(".conversation-shell")).toHaveClass(/\blanding\b/u);
  await expect(listbox.getByRole("option")).toHaveText([
    /\/review/u,
    /\/release/u,
    /\/analyze/u,
    /\/deploy/u,
    /\/inspect/u,
    /\/optimize/u,
    /\/extension:setup/u,
  ]);
  const unavailableOption = listbox.getByRole("option", {
    name: /\/extension:setup/u,
  });
  await expect(unavailableOption).toBeDisabled();
  await expect(unavailableOption).toContainText("此扩展命令尚未接入 Web");
  const menu = page.locator(".slash-command-menu:visible");
  // Force a short, narrow list so the keyboard selection must scroll.
  await page.setViewportSize({ width: 320, height: 540 });
  await expect
    .poll(() => menu.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);
  await expect(menu).toHaveAttribute("data-overflow-below", "");
  expect(
    await listbox
      .locator("strong")
      .evaluateAll((names) =>
        names.every(
          (el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1,
        ),
      ),
  ).toBe(true);
  // The entry transition moves the menu; measure its settled placement.
  await expect
    .poll(() =>
      menu.evaluate((element) =>
        element
          .getAnimations()
          .some(
            (animation) =>
              animation.pending || animation.playState === "running",
          ),
      ),
    )
    .toBe(false);
  const menuBox = await menu.boundingBox();
  const composerBox = await page.locator(".composer").boundingBox();
  expect(menuBox).not.toBeNull();
  expect(composerBox).not.toBeNull();
  expect(menuBox!.height).toBeLessThanOrEqual(400);
  if ((await menu.getAttribute("data-placement")) === "above") {
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(
      composerBox!.y - 4 + 1, // Allow one device pixel of subpixel rounding.
    );
  } else {
    expect(menuBox!.y).toBeGreaterThanOrEqual(
      composerBox!.y + composerBox!.height + 4 - 1,
    );
  }
  expect(menuBox!.y).toBeGreaterThanOrEqual(0);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(
    page.viewportSize()!.height,
  );

  for (let index = 0; index < 5; index++) await input.press("ArrowDown");
  const selectedOption = listbox.getByRole("option", { selected: true });
  await expect(selectedOption).toContainText("/optimize");
  await expect
    .poll(() => menu.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const selectedBox = await selectedOption.boundingBox();
  const scrolledMenuBox = await menu.boundingBox();
  expect(selectedBox).not.toBeNull();
  expect(scrolledMenuBox).not.toBeNull();
  expect(selectedBox!.y).toBeGreaterThanOrEqual(scrolledMenuBox!.y);
  expect(selectedBox!.y + selectedBox!.height).toBeLessThanOrEqual(
    scrolledMenuBox!.y + scrolledMenuBox!.height,
  );

  await page.locator(".composer-dock").evaluate((element) => {
    element.style.top = "calc(100% - 160px)";
    window.dispatchEvent(new Event("resize"));
  });
  await expect(menu).toHaveAttribute("data-placement", "above");
  const flippedMenuBox = await menu.boundingBox();
  const shiftedComposerBox = await page.locator(".composer").boundingBox();
  expect(flippedMenuBox).not.toBeNull();
  expect(shiftedComposerBox).not.toBeNull();
  expect(flippedMenuBox!.y + flippedMenuBox!.height).toBeLessThanOrEqual(
    shiftedComposerBox!.y - 4 + 1, // Allow one device pixel of subpixel rounding.
  );
  await input.fill("/extension");
  const extension = page.getByRole("option", { name: /\/extension:setup/u });
  await expect(extension).toBeDisabled();
  await expect(extension).toContainText("尚未适配 · 手动命令仍交给 Pi");

  await input.fill("/rev");
  await expect(page.getByRole("option", { name: /\/review/u })).toBeVisible();
  await input.press("Enter");
  const expectCommand = async (name: string) => {
    await expect(input.locator("[data-composer-command]")).toHaveAttribute(
      "data-composer-command",
      name,
    );
    await expect
      .poll(() =>
        input.evaluate((el) => el.textContent?.replace(/\u200b/gu, "")),
      )
      .toBe(`/${name} `);
  };
  await expectCommand("review");
  expect(prompts).toEqual([]);
  expect(commandReads).toBe(1);

  await input.fill("/");
  await page.getByRole("option", { name: /\/release/u }).click();
  await expectCommand("release");
  expect(prompts).toEqual([]);
  expect(commandReads).toBe(1);
  await expect(page.locator("body")).not.toContainText("/private/project");
});

test.describe("touch viewport", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("narrow drafts open file references without sending and keep the selected tab in reach", async ({
    page,
  }) => {
    const prompts: string[] = [];
    await page.route("**/api/prompt", (route) => {
      prompts.push(route.request().method());
      return route.abort();
    });
    await installConversationEntry(page);
    await openWorkbench(page);
    await page.setViewportSize({ width: 320, height: 844 });
    const editor = page.getByRole("textbox", { name: "描述任务" });
    const draft =
      "Check [README.md](<README.md>) and [package.json](<package.json>)";
    await editor.focus();
    await editor.pressSequentially(draft);
    const workspace = page.getByRole("button", { name: /^打开工作区文件/u });
    await expect(workspace).toBeVisible();
    const toolbar = page.locator(".composer-toolbar");
    await expect
      .poll(() =>
        toolbar.evaluate((row) => {
          const actions = [
            ".composer-context-trigger",
            ".composer-workspace-label",
            ".model-selector > button",
            ".composer-send-group",
          ].map((selector) =>
            row.querySelector(selector)?.getBoundingClientRect(),
          );
          const first = actions[0];
          return Boolean(
            first &&
              actions.every(
                (box, index) =>
                  box &&
                  box.width > 0 &&
                  Math.abs(
                    box.y + box.height / 2 - first.y - first.height / 2,
                  ) < 2 &&
                  (!index || actions[index - 1]!.right <= box.left),
              ),
          );
        }),
      )
      .toBe(true);
    const panel = page.locator(".workbar-panel");
    const active = panel.locator(".workbar-tab[data-active]");
    const close = panel.getByRole("button", {
      name: "收起工具栏",
      exact: true,
    });
    const readme = page.getByRole("button", { name: "预览文件 README.md" });
    await readme.focus();
    await readme.press("Enter");
    await expect(active).toContainText("README.md");
    await close.tap();
    await page.getByRole("button", { name: "预览文件 package.json" }).tap();
    await expect(active).toContainText("package.json");
    await active.locator("button").first().press("ArrowLeft");
    await expect(active).toContainText("README.md");
    await expect
      .poll(() =>
        active.evaluate((tab) => {
          const rect = tab.getBoundingClientRect();
          const strip = tab.closest(".workbar-tabs")!.getBoundingClientRect();
          return rect.left > strip.left && rect.right < strip.right;
        }),
      )
      .toBe(true);
    await close.tap();
    await workspace.tap();
    await expect(active).toContainText("文件");
    await close.tap();
    await expect(readme).toBeVisible();
    await expect(editor).toContainText("Check README.md and package.json");
    expect(prompts).toEqual([]);
  });

  test("touch split panes keep short titles and close buttons visible alongside the tool menu", async ({
    page,
  }) => {
    await installConversationEntry(page);
    await openWorkbench(page);
    const workbar = await openWorkbarTool(page, "文件");
    await workbar.getByRole("button", { name: "向右分屏" }).tap();
    const right = workbar.locator(".workbar-pane").nth(1);
    await right.getByRole("button", { name: "更多工具" }).tap();
    await page.getByRole("menuitem", { name: /^浏览器/u }).tap();
    const selected = workbar.locator(".workbar-tab[data-active]");
    await expect(selected).toHaveCount(2);
    for (const width of [1200, 390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      await expect
        .poll(() =>
          selected.evaluateAll((tabs) =>
            tabs.map((tab) => {
              const strip = tab
                .closest(".workbar-tabs")!
                .getBoundingClientRect();
              const rect = tab.getBoundingClientRect();
              const label = tab.querySelector("span")!;
              const close = tab
                .querySelector(".workbar-tab-close")!
                .getBoundingClientRect();
              return (
                rect.width >= 100 &&
                rect.left >= strip.left - 1 &&
                rect.right <= strip.right + 1 &&
                label.clientWidth >= label.scrollWidth &&
                label.getBoundingClientRect().right <= close.left + 1
              );
            }),
          ),
        )
        .toEqual([true, true]);
    }
    await right.getByRole("button", { name: "分区选项" }).tap();
    await expect(
      page.getByRole("menuitem", { name: "收起工具栏" }),
    ).toBeVisible();
    await page.getByRole("menuitem", { name: "合并分区" }).tap();
    await expect(workbar.locator(".workbar-pane")).toHaveCount(1);
    await expect(
      workbar.getByRole("button", { name: "收起工具栏" }),
    ).toBeVisible();
  });

  test("keeps navigation and dialogs inside the mobile viewport", async ({
    page,
  }) => {
    await openWorkbench(page);
    await page.getByRole("button", { name: "打开侧边栏" }).click();

    const sidebar = page.locator(".session-sidebar");
    await expect(sidebar).toHaveCSS("backdrop-filter", "none");
    await expect
      .poll(async () => (await sidebar.boundingBox())?.x, { timeout: 1_500 })
      .toBe(0);
    const sidebarBox = await sidebar.boundingBox();
    expect(sidebarBox?.width).toBeLessThanOrEqual(300);

    const sessionMenu = sidebar
      .getByRole("button", { name: "会话选项" })
      .first();
    await expect(sessionMenu).toBeVisible();
    await sessionMenu.click();
    const menu = page.getByRole("menu", { name: "会话选项" });
    await expect(menu).toBeVisible();
    // Keyboard dismissal belongs to the menu after its focus handoff, not to
    // the drawer trigger while the menu is still opening.
    await expect(menu).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(sidebar).toBeVisible();

    await page.getByRole("button", { name: "工作区选项" }).click();
    await page.getByRole("menuitem", { name: "重命名工作区" }).click();
    const dialog = page.getByRole("dialog", { name: "重命名工作区" });
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox).not.toBeNull();
    expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(390);
    await page.getByRole("button", { name: "取消" }).click();
    // Native close removes [open] before the discrete exit transition ends.
    await expect(page.locator("dialog:visible")).toHaveCount(0);

    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(accessibility.violations).toEqual([]);
    const width = await page.evaluate(() => ({
      client: document.body.clientWidth,
      scroll: document.body.scrollWidth,
    }));
    expect(width.scroll).toBe(width.client);
  });
});

for (const width of [1440, 390]) {
  test(`plugin details return to the same row without shifting the list at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 500 });
    const requests = await openWorkbench(page);
    if (width === 390)
      await page.getByRole("button", { name: "打开侧边栏" }).click();
    await page.getByRole("button", { name: "插件", exact: true }).click();
    const list = page.locator(".dsh-plugin-page");
    const help = list.getByRole("button", { name: "插件说明" });
    const skill = list.locator('[data-plugin-view="skills"]');
    await expect(help).toBeVisible();
    await expect(skill).toBeVisible();
    await expect(list.getByRole("button", { name: "刷新状态" })).toBeEnabled();

    const rowY = () => skill.evaluate((row) => row.getBoundingClientRect().top);
    const initial = await rowY();
    const offset = 100;
    await list.evaluate((element, top) => element.scrollTo({ top }), offset);
    await expect(help).toBeHidden();
    await expect.poll(rowY).toBe(initial - offset);
    await skill.click();
    await list.getByRole("button", { name: "返回插件概览" }).click();
    await expect(skill).toBeFocused();
    await expect(help).toBeHidden();
    await expect.poll(rowY).toBe(initial - offset);

    await list.evaluate((element) => element.scrollTo({ top: 0 }));
    await expect(help).toBeVisible();
    await expect.poll(rowY).toBe(initial);
    expect(requests).toEqual([]);
  });
}

for (const width of [320, 390]) {
  test(`mobile sidebar contains keyboard focus at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const requests = await openWorkbench(page);
    const trigger = page.getByRole("button", { name: "打开侧边栏" });
    const sidebar = page.locator(".session-sidebar");
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    await expect(sidebar).not.toBeVisible();
    await page.keyboard.press("Enter");
    await expect(sidebar).toHaveAttribute("role", "dialog");
    await expect(sidebar).toHaveAttribute("aria-modal", "true");
    await expect(page.locator("main")).toHaveAttribute("inert", "");
    const close = sidebar.getByRole("button", { name: "收起侧边栏" });
    await expect(close).toBeFocused();
    await expect.poll(async () => (await sidebar.boundingBox())?.x).toBe(0);

    const first = sidebar.getByRole("button", {
      name: "OpenPI · 新建会话",
      exact: true,
    });
    const projectOptions = sidebar.getByRole("button", {
      name: "项目侧栏选项",
      exact: true,
    });
    const settings = sidebar.getByRole("button", {
      name: "设置",
      exact: true,
    });
    const last = settings;
    const sessionOptions = sidebar
      .getByRole("button", { name: "会话选项" })
      .last();
    for (const source of ["options", "search"] as const) {
      for (const key of ["Tab", "Shift+Tab", "Escape"]) {
        if (source === "options") {
          await projectOptions.focus();
          await page.keyboard.press("Enter");
          await expect(
            page.getByRole("menu", { name: "项目侧栏选项", exact: true }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(projectOptions).toBeFocused();
        } else {
          const search = sidebar.getByRole("button", { name: "搜索会话" });
          await search.click();
          await expect(
            sidebar.getByRole("searchbox", { name: "搜索会话", exact: true }),
          ).toBeFocused();
          await page.keyboard.press("Escape");
          await expect(search).toBeFocused();
        }
        await page.keyboard.press(key);
        if (key === "Escape") {
          await expect(sidebar).not.toBeVisible();
          await expect(trigger).toBeFocused();
          await trigger.click();
        } else {
          expect(
            await sidebar.evaluate((element) =>
              element.contains(document.activeElement),
            ),
          ).toBe(true);
        }
      }
    }
    await expect(close).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(first).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(last).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    await sessionOptions.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "重命名", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(settings).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    for (let step = 0; step < 15; step++) {
      await page.keyboard.press("Tab");
      expect(
        await sidebar.evaluate((element) =>
          element.contains(document.activeElement),
        ),
      ).toBe(true);
    }

    const menu = sidebar.getByRole("button", { name: "工作区选项" });
    const workspace = sidebar.locator(".workspace-label");
    await workspace.focus();
    await page.keyboard.press("Tab");
    await expect(menu).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(workspace).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "置顶项目" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(sidebar).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("menuitem", { name: "置顶项目" }),
    ).toBeFocused();
    await page.getByRole("menuitem", { name: "重命名工作区" }).click();
    const dialog = page.getByRole("dialog", { name: "重命名工作区" });
    await expect(
      dialog.getByRole("textbox", { name: "工作区名称" }),
    ).toBeFocused();
    const dialogBox = await dialog.boundingBox();
    expect(dialogBox?.x).toBeGreaterThanOrEqual(0);
    expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    // Closing resets the dialog label before its discrete exit finishes.
    await expect(page.locator("dialog:visible")).toHaveCount(0);
    await expect(menu).toBeFocused();
    await expect(sidebar).toBeVisible();
    await expect(menu).toHaveCSS("outline-style", "solid");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`sidebar-keyboard-${width}.png`),
      fullPage: true,
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect
      .poll(() =>
        sidebar
          .locator(".new-session-button")
          .evaluate((element) =>
            element
              .getAnimations()
              .every(
                (animation) =>
                  animation.playState === "finished" ||
                  animation.playState === "idle",
              ),
          ),
      )
      .toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

    await page.keyboard.press("Escape");
    await expect(sidebar).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("main")).not.toHaveAttribute("inert", "");
    await page.keyboard.press("Tab");
    expect(
      await sidebar.evaluate((element) =>
        element.contains(document.activeElement),
      ),
    ).toBe(false);
    expect(requests).toEqual([]);
  });
}

test("mobile sidebar releases focus isolation when resized to desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page);
  await showTaskChrome(page);
  const trigger = page.getByRole("button", { name: "打开侧边栏" });
  await trigger.click();
  await page.setViewportSize({ width: 1280, height: 844 });
  await expect(page.locator("main")).not.toHaveAttribute("inert", "");
  await expect(page.locator(".session-sidebar")).not.toHaveAttribute(
    "role",
    "dialog",
  );
  await page.getByRole("textbox", { name: "描述任务" }).focus();
  await expect(page.getByRole("textbox", { name: "描述任务" })).toBeFocused();
  const sidebar = page.locator(".session-sidebar");
  await sidebar.getByRole("button", { name: "收起侧边栏" }).click();
  await expect(
    sidebar.getByRole("button", { name: "展开侧边栏" }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".session-sidebar")).not.toBeVisible();
  await trigger.click();
  await page.getByRole("button", { name: "收起侧边栏" }).click();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await page.locator(".sidebar-scrim").click({ position: { x: 380, y: 400 } });
  await expect(sidebar).not.toBeVisible();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 844 });
  const expand = sidebar.getByRole("button", { name: "展开侧边栏" });
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(
    sidebar.getByRole("button", { name: "收起侧边栏" }),
  ).toBeVisible();
});

test("mobile sidebar keeps keyboard focus inside when an archived row disappears", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page);
  const snapshot = await (
    await page.request.get("/api/snapshot", {
      headers: { Authorization: `Bearer ${token}` },
    })
  ).json();
  // Pi does not persist empty new Sessions; use a header-only fixture, not a model response.
  const fixture = SessionManager.inMemory(snapshot.selectedSession.cwd);
  const path = join(
    dirname(snapshot.selectedSession.path),
    `${fixture.getSessionId()}.jsonl`,
  );
  await writeFile(path, `${JSON.stringify(fixture.getHeader())}\n`, {
    flag: "wx",
  });
  try {
    await page.reload();
    const trigger = page.getByRole("button", { name: "打开侧边栏" });
    const sidebar = page.locator(".session-sidebar");
    await trigger.click();
    for (const action of ["归档"] as const) {
      const rows = sidebar.locator(".workspace-sessions .session-row");
      await expect(rows.first()).toBeVisible();
      const count = await rows.count();
      await rows
        .filter({ hasNot: page.locator('[aria-current="page"]') })
        .first()
        .getByRole("button", { name: "会话选项" })
        .focus();
      await page.keyboard.press("Enter");
      await page.getByRole("menuitem", { name: action }).click();
      await expect(rows).toHaveCount(count - 1);
      // The shared conversation menu returns focus to a surviving neighbor.
      // Removal must not strand focus on body or outside the mobile drawer.
      const focusInside = () =>
        sidebar.evaluate(
          (element) =>
            element.contains(document.activeElement) &&
            document.activeElement !== element,
        );
      await expect.poll(focusInside).toBe(true);
      await page.keyboard.press("Tab");
      await expect.poll(focusInside).toBe(true);
      await page.keyboard.press("Escape");
      await expect(sidebar).not.toBeVisible();
      await expect(trigger).toBeFocused();
    }
  } finally {
    await rm(path, { force: true });
  }
});

test.describe("reduced motion", () => {
  test.use({
    contextOptions: { locale: "zh-CN", reducedMotion: "reduce" },
  });

  test("renders the logo in its final static state", async ({ page }) => {
    await openWorkbench(page);
    const logo = page.locator(".dsh-hero-title");
    const state = await logo.evaluate((element) => {
      const word = element.querySelector<HTMLElement>(".dsh-hero-name");
      const pixel = element.querySelector<HTMLElement>(".pixel-mark i");
      return {
        pixelAnimation: pixel ? getComputedStyle(pixel).animationName : "",
        wordAnimation: word ? getComputedStyle(word).animationName : "",
        wordOpacity: word ? getComputedStyle(word).opacity : "",
      };
    });
    expect(state).toEqual({
      pixelAnimation: "none",
      wordAnimation: "none",
      wordOpacity: "1",
    });
  });
});

test("restores a running turn and canonical dark theme without losing cancellation", async ({
  page,
}, testInfo) => {
  const turn = {
    sessionId: "browser-parity-session",
    commandId: "browser-parity-turn",
    epoch: 7,
  };
  const cancelRequests: unknown[] = [];
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.preferences = { theme: "dark" };
    snapshot.currentSessionId = turn.sessionId;
    snapshot.selectedSession = {
      id: turn.sessionId,
      path: "/browser-parity/session.jsonl",
      cwd: "/browser-parity",
      entries: [
        {
          id: "user",
          type: "message",
          timestamp: "2026-09-07T00:00:00Z",
          message: { role: "user", content: "Inspect the current task" },
        },
        {
          id: "assistant",
          type: "message",
          timestamp: "2026-09-07T00:00:01Z",
          message: {
            role: "assistant",
            content:
              "Working on the current task.\nStreaming output stays readable.",
          },
        },
      ],
      bytes: 200,
      truncation: {
        truncated: false,
        maxBytes: 2097152,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    };
    snapshot.runtime = {
      status: "running",
      activeTurn: turn,
      capabilities: {},
    };
    alignControlledSessionFixture(snapshot);
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/events?**", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: ": heartbeat\n\n",
    }),
  );
  await page.route("**/api/turns/cancel", async (route) => {
    cancelRequests.push(route.request().postDataJSON());
    await route.fulfill({
      status: 202,
      json: { ...turn, state: "accepted", accepted: true, cursor: 0 },
    });
  });
  await openWorkbench(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator(".message-row.assistant")).toContainText(
    "Streaming output stays readable.",
  );
  await page.screenshot({
    path: testInfo.outputPath("running-dark.png"),
    fullPage: true,
  });
  const stop = page.getByRole("button", { name: "停止当前轮次", exact: true });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect.poll(() => cancelRequests).toEqual([turn]);
  const accessibility = await new AxeBuilder({ page }).analyze();
  expect(accessibility.violations).toEqual([]);
  // Cancel triggers a snapshot reconcile. Finish its route handler before
  // Playwright disposes the response's request context during teardown.
  await page.unrouteAll({ behavior: "wait" });
});

test("recovers an unknown prompt admission only after an explicit user decision", async ({
  page,
}, testInfo) => {
  const sessionId = "unknown-admission-session";
  const promptRequests: Array<{
    commandId: string;
    content: string;
    retry: boolean;
  }> = [];
  // Keep the Host's event stream open: reconnect snapshots can supersede
  // the explicit admission check after the first request fails.
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    snapshot.currentSessionId = sessionId;
    snapshot.currentSessionPath = "/unknown-admission/session.jsonl";
    snapshot.workspaces = [
      { path: "/unknown-admission", name: "Recovery", current: true },
    ];
    snapshot.sessions = [
      {
        id: sessionId,
        path: "/unknown-admission/session.jsonl",
        cwd: "/unknown-admission",
        name: "Recovery",
        modified: "2026-09-08T00:00:00Z",
        created: "2026-09-08T00:00:00Z",
        source: "web-session",
        origin: "web",
        controller: "web",
        readOnly: false,
        messageCount: 0,
      },
    ];
    snapshot.selectedSession = {
      id: sessionId,
      path: "/unknown-admission/session.jsonl",
      cwd: "/unknown-admission",
      entries: [],
      bytes: 0,
      truncation: {
        truncated: false,
        maxBytes: 2097152,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    };
    snapshot.runtime = { status: "idle", capabilities: {} };
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/api/prompt", async (route) => {
    const body = route.request().postDataJSON() as {
      commandId: string;
      content: string;
      retry: boolean;
    };
    promptRequests.push(body);
    if (promptRequests.length === 1) {
      await route.abort("failed");
      return;
    }
    if (promptRequests.length === 2) {
      await route.fulfill({
        status: 409,
        json: {
          code: "COMMAND_ADMISSION_UNKNOWN",
          error: "previous prompt admission is unknown",
        },
      });
      return;
    }
    await route.fulfill({
      status: 202,
      json: { id: body.commandId, accepted: true },
    });
  });

  await openWorkbench(page);
  const draft = page.getByRole("textbox", { name: "描述任务" });
  await draft.fill("可能产生副作用的请求");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => promptRequests.length).toBe(1);
  await page.getByRole("button", { name: "重试原消息", exact: true }).click();

  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "无法确认上次发送的消息是否已被接收" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "刷新状态" })).toHaveCount(0);
  await expectPrompt(draft, "可能产生副作用的请求");
  await expect(page.getByText("正在准备任务...", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "发送", exact: true }),
  ).toBeDisabled();
  await page.screenshot({
    path: testInfo.outputPath("unknown-admission-recovery.png"),
    fullPage: true,
  });
  expect(promptRequests[1]?.commandId).toBe(promptRequests[0]?.commandId);
  expect(promptRequests[1]?.retry).toBe(true);

  await page.getByRole("button", { name: "作为新消息发送" }).click();
  await expect.poll(() => promptRequests.length).toBe(3);
  expect(promptRequests[2]?.commandId).not.toBe(promptRequests[0]?.commandId);
  expect(promptRequests[2]?.retry).toBe(false);
  await expectPrompt(draft, "");
  await expect(
    page.getByText("无法确认上次发送的消息是否已被接收。", {
      exact: true,
    }),
  ).toHaveCount(0);
});

test("inspects session-scoped runtime and subagent details on desktop and mobile", async ({
  page,
}, testInfo) => {
  const sessionId = "inspection-browser-session";
  const reads: string[] = [];
  let baselineSnapshot: Promise<string> | undefined;
  await page.route("**/api/snapshot**", async (route) => {
    baselineSnapshot ??= route.fetch().then((response) => response.text());
    const snapshot = JSON.parse(await baselineSnapshot);
    snapshot.currentSessionId = sessionId;
    snapshot.workspaces = [
      { path: "/inspection", name: "Inspection", current: true },
    ];
    snapshot.sessions = [
      {
        id: sessionId,
        path: "/inspection/session.jsonl",
        cwd: "/inspection",
        source: "web-session",
        origin: "web",
        controller: "web",
        readOnly: false,
        created: "2026-09-20T00:00:00Z",
        modified: "2026-09-20T00:00:00Z",
        messageCount: 0,
        firstMessage: "",
      },
    ];
    snapshot.selectedSession = {
      id: sessionId,
      path: "/inspection/session.jsonl",
      cwd: "/inspection",
      entries: [],
      bytes: 0,
      truncation: {
        truncated: false,
        maxBytes: 2097152,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    };
    snapshot.runtime = {
      status: "idle",
      capabilities: {
        subagents: {
          items: [
            {
              id: "sa-1",
              title: "Build logs",
              status: "done",
              createdAt: 1,
              settledAt: 2,
            },
          ],
          omitted: 0,
          truncated: false,
        },
      },
    };
    snapshot.models = [
      {
        provider: "example",
        id: "example-model",
        name: "Inspection Model",
        label: "Inspection Model",
        current: true,
      },
    ];
    alignControlledSessionFixture(snapshot);
    await route.fulfill({ json: snapshot });
  });
  await page.route("**/events?**", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: ": heartbeat\n\n",
    }),
  );
  for (const endpoint of [
    "thinking",
    "trust",
    "providers/auth-status",
    "capabilities/detail",
  ]) {
    await page.route(`**/api/${endpoint}?**`, async (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get("sessionId")).toBe(sessionId);
      reads.push(endpoint);
      const body =
        endpoint === "thinking"
          ? { sessionId, level: "medium", available: ["low", "medium", "high"] }
          : endpoint === "trust"
            ? {
                workspace: "/inspection",
                state: "restricted",
                refreshRequired: false,
              }
            : endpoint === "providers/auth-status"
              ? ({
                  providers: [
                    {
                      id: "example",
                      name: "Example",
                      configured: true,
                      authMethods: ["api_key"],
                      subscription: false,
                      nameTruncated: false,
                    },
                  ],
                  truncation: {
                    truncated: false,
                    providersOmitted: 0,
                    namesTruncated: 0,
                    maxProviders: 200,
                  },
                } satisfies WebProviderAuthProjection)
              : {
                  sessionId,
                  detail: {
                    kind: "subagents",
                    id: "sa-1",
                    title: "Build logs",
                    cwd: "/inspection",
                    status: "done",
                    createdAt: 1,
                    prompt:
                      '<script>alert("literal output")</script>\n' +
                      "long output ".repeat(100),
                    transcript: [],
                    liveTools: [],
                    finalText: "",
                    truncated: false,
                    omittedEntries: 0,
                  },
                };
      await route.fulfill({ json: body });
    });
  }
  await page.route("**/api/models/configuration?**", (route) =>
    route.fulfill({
      json: { revision: "inspection", providers: [], models: [] },
    }),
  );
  await openWorkbench(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const openSettings = async () => {
      if (width <= 640)
        await page
          .getByRole("button", { name: "打开侧边栏", exact: true })
          .click();
      await page.getByRole("button", { name: "设置", exact: true }).click();
    };
    await openSettings();
    await page
      .getByRole("button", { name: "打开运行详情", exact: true })
      .click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCSS("opacity", "1");
    await expect(dialog).toContainText("medium");
    await expect(dialog).not.toContainText("Example");
    await expect
      .poll(() => reads.filter((x) => x === "thinking").length)
      .toBe(width === 1280 ? 1 : 2);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`status-${width}.png`),
      fullPage: true,
    });
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await openSettings();
    const providerSettings = page.getByRole("dialog", { name: "设置" });
    await expect(providerSettings).toHaveCSS("opacity", "1");
    const settingsNavigation = providerSettings.getByRole("tablist", {
      name: "设置导航",
    });
    const selectSettings = async (label: string) => {
      await settingsNavigation
        .getByRole("tab", { name: label, exact: true })
        .click();
    };
    await expect(
      providerSettings.getByRole("heading", { name: "常规" }),
    ).toBeVisible();
    await expect(
      providerSettings.getByRole("button", { name: "打开运行详情" }),
    ).toBeVisible();
    await selectSettings("模型");
    await expect(
      providerSettings.getByRole("button", {
        name: "编辑 Example",
        exact: true,
      }),
    ).toBeVisible();
    await expect(providerSettings).toContainText("Example");
    await expect
      .poll(() => reads.filter((x) => x === "providers/auth-status").length)
      .toBe(width === 1280 ? 1 : 2);
    await selectSettings("通用设置");
    await expect(
      providerSettings.getByRole("heading", { name: "常规" }),
    ).toBeVisible();
    await expect(
      providerSettings.getByRole("button", { name: "打开运行详情" }),
    ).toBeVisible();
    await selectSettings("模型");
    await expect(
      providerSettings.getByRole("button", {
        name: "编辑 Example",
        exact: true,
      }),
    ).toBeVisible();
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`providers-${width}.png`),
      fullPage: true,
    });
    await page.keyboard.press("Escape");
    await expect(providerSettings).not.toBeVisible();
    const activities = page.locator(".activity-summary");
    if (
      !(await activities.evaluate(
        (element) => (element as HTMLDetailsElement).open,
      ))
    )
      await activities.locator(":scope > summary").click();
    await page.getByRole("button", { name: /子代理/ }).click();
    const subagentPanel = page.getByRole(
      width <= 640 ? "main" : "complementary",
      {
        name: "子代理",
        exact: true,
      },
    );
    await subagentPanel.getByText("Build logs").click();
    await subagentPanel.getByText("分配的任务").click();
    await expect(subagentPanel.locator("pre").first()).toContainText(
      '<script>alert("literal output")</script>',
    );
    await expect(subagentPanel.locator("script")).toHaveCount(0);
    await expect(subagentPanel).toContainText("已完成");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`subagent-${width}.png`),
      fullPage: true,
    });
    await subagentPanel
      .getByRole("button", { name: "关闭", exact: true })
      .click();
    await expect(subagentPanel).not.toBeVisible();
  }
});

test("adds validated file references without hiding the prompt contract", async ({
  page,
}, testInfo) => {
  const sessionId = "file-reference-browser-session";
  const references: string[] = [];
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const selected = snapshot.selectedSession;
    expect(selected).toBeTruthy();
    snapshot.currentSessionId = sessionId;
    snapshot.selectedSession = {
      ...selected,
      id: sessionId,
      entries: [],
      bytes: 0,
      truncation: {
        truncated: false,
        maxBytes: 2097152,
        entriesOmitted: 0,
        messagesTruncated: 0,
        messagePartsOmitted: 0,
      },
    };
    snapshot.sessions = snapshot.sessions.map(
      (session: { path: string; id: string }) =>
        session.path === selected.path
          ? { ...session, id: sessionId }
          : session,
    );
    snapshot.runtime = { status: "idle", capabilities: {} };
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/events?**", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: ": heartbeat\n\n",
    }),
  );
  await page.route("**/api/artifacts/resolve", async (route) => {
    const body = route.request().postDataJSON() as { reference: string };
    references.push(body.reference);
    if (body.reference.startsWith("..")) {
      await route.fulfill({
        status: 403,
        json: { error: "Host English", code: "ARTIFACT_DENIED" },
      });
      return;
    }
    await route.fulfill({ json: { handle: "file-reference-handle" } });
  });
  await page.route("**/api/artifacts/content?**", async (route) => {
    if (route.request().method() === "DELETE") {
      await route.fulfill({ json: { released: true } });
      return;
    }
    await route.fulfill({ json: { identity: "stable" } });
  });

  await openWorkbench(page);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const draft = page.getByRole("textbox", { name: "描述任务" });
    await page.getByRole("button", { name: "添加上下文" }).click();
    await page
      .getByRole("menuitem", { name: "文件 file", exact: true })
      .click();
    await page.getByRole("menuitem", { name: /引用工作区文件/u }).click();
    const dialog = page.getByRole("dialog", { name: "引用工作区文件" });
    await dialog
      .getByRole("textbox", { name: "工作区文件路径" })
      .fill("README.md");
    await dialog.getByRole("button", { name: "插入引用" }).click();
    await expectPrompt(draft, "[README.md](<README.md>)");
    await expect(draft).toBeFocused();

    await page.getByRole("button", { name: "添加上下文" }).click();
    await expect(
      page.getByRole("menuitem", { name: "压缩 compact", exact: true }),
    ).toBeEnabled();
    await page
      .getByRole("menuitem", { name: "文件 file", exact: true })
      .click();
    await page.getByRole("menuitem", { name: /引用工作区文件/u }).click();
    await dialog
      .getByRole("textbox", { name: "工作区文件路径" })
      .fill("../outside.txt");
    await dialog.getByRole("button", { name: "插入引用" }).click();
    await expect(dialog).toContainText("请选择当前会话工作区内的文件。");
    await expectPrompt(draft, "[README.md](<README.md>)");
    await expect(dialog).toHaveCSS("opacity", "1");
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`file-reference-${width}.png`),
      fullPage: true,
    });
    await dialog.getByRole("button", { name: "取消" }).click();
    await draft.fill("");
  }
  expect(references).toEqual([
    "README.md",
    "../outside.txt",
    "README.md",
    "../outside.txt",
  ]);
});

test("trajectory inspects bounded prompt and tool evidence on desktop and mobile", async ({
  page,
}, testInfo) => {
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    const entries = Array.from({ length: 155 }, (_, index) => ({
      id: `user-${index}`,
      type: "message",
      timestamp: "2026-09-07T00:00:00Z",
      message: { role: "user", content: "Repeated prompt" },
    }));
    snapshot.sessions = [];
    snapshot.workspaces = [];
    snapshot.currentSessionId = "trajectory-fixture";
    snapshot.selectedSession = {
      id: "trajectory-fixture",
      path: "/trajectory/a.jsonl",
      cwd: "/trajectory",
      bytes: 1000,
      truncation: {
        truncated: true,
        entriesOmitted: 4,
        messagePartsOmitted: 0,
        messagesTruncated: 1,
        maxBytes: 2097152,
      },
      entries: [
        ...entries,
        {
          id: "call",
          type: "message",
          timestamp: "2026-09-07T00:00:01Z",
          message: {
            role: "assistant",
            content: "",
            parts: [
              {
                type: "toolCall",
                id: "call-1",
                name: "bash",
                arguments: '{"command":"printf hello"}',
              },
            ],
          },
        },
        {
          id: "result",
          type: "message",
          timestamp: "2026-09-07T00:00:02Z",
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "bash",
            content: '<script>alert("evidence")</script>',
            isError: false,
          },
        },
        {
          id: "custom-tail",
          type: "custom",
          timestamp: "2026-09-07T00:00:03Z",
        },
      ],
    };
    alignControlledSessionFixture(snapshot);
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/events?**", (route) =>
    route.fulfill({
      contentType: "text/event-stream",
      body: ": heartbeat\n\n",
    }),
  );
  await openWorkbench(page);
  await page.getByRole("tab", { name: "轨迹", exact: true }).click();
  const view = page.getByRole("region", { name: "轨迹", exact: true });
  const ledger = view.locator(".trajectory-ledger");
  const table = ledger.getByRole("table");
  await expect(table).toHaveAttribute("data-total-rows", "158");
  await expect(table).toHaveAttribute("data-virtualized", "true");
  await expect(view.getByText(/省略 4 条记录/)).toBeVisible();
  await ledger.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(table.locator('[data-record-key="user-0"]')).toBeInViewport();
  const call = table.getByRole("row").filter({ hasText: "printf hello" });
  await expect(call).toHaveCount(0);
  await ledger.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(call).toBeInViewport();
  await call.press("Enter");
  await expect(view.locator(".trajectory-inspector")).toContainText(
    "printf hello",
  );
  await expect(view.locator(".trajectory-inspector")).toContainText(
    "工具已返回结果。",
  );
  await expect(view.locator(".trajectory-inspector")).toContainText(
    '<script>alert("evidence")</script>',
  );
  await expect(view.locator("script")).toHaveCount(0);
  await view.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(view.locator(".trajectory-inspector")).toHaveCount(0);
  await expect(call).toBeFocused();
  await call.click();
  await expect(view.locator(".trajectory-inspector")).toBeVisible();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(view.locator(".trajectory-inspector")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      (await new AxeBuilder({ page }).include(".conversation-shell").analyze())
        .violations,
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`trajectory-${width}.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.getByRole("tab", { name: "对话", exact: true }).click();
  await expect(view).toHaveCount(0);
});

for (const theme of ["light", "dark"] as const) {
  test(`trajectory keeps native evidence searchable and adapts to panel width in ${theme}`, async ({
    page,
  }, testInfo) => {
    await page.route("**/events?**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: ": heartbeat\n\n",
      }),
    );
    await page.route("**/api/snapshot**", async (route) => {
      const response = await route.fetch();
      const snapshot = (await response.json()) as WebSnapshot;
      snapshot.preferences = {
        ...snapshot.preferences,
        theme,
        sidebarWidth: 420,
      };
      snapshot.runtime = { status: "idle", capabilities: {} };
      snapshot.currentSessionId = "trajectory-reading";
      snapshot.selectedSession = {
        id: "trajectory-reading",
        path: "/trajectory/reading.jsonl",
        cwd: "/trajectory",
        bytes: 1000,
        truncation: {
          truncated: false,
          entriesOmitted: 0,
          messagesTruncated: 0,
          messagePartsOmitted: 0,
          maxBytes: 2097152,
        },
        entries: [
          {
            id: "model",
            type: "model_change",
            timestamp: "2026-10-12T08:00:00Z",
          },
          {
            id: "effort",
            type: "thinking_level_change",
            timestamp: "2026-10-12T08:00:00Z",
          },
          {
            id: "question",
            type: "message",
            timestamp: "2026-10-12T08:00:01Z",
            message: { role: "user", content: "检查项目配置，再运行检查。" },
          },
          {
            id: "inspect",
            type: "message",
            timestamp: "2026-10-12T08:00:02Z",
            message: {
              role: "assistant",
              content: "",
              provider: "fixture",
              model: "fixture-model",
              usage: { input: 120, cacheRead: 900, cacheWrite: 0, output: 50 },
              parts: [
                { type: "thinking", text: "先读取配置，再核对检查结果。" },
                {
                  type: "toolCall",
                  id: "read-config",
                  name: "read",
                  arguments: '{"path":"package.json"}',
                },
              ],
            },
          },
          {
            id: "config",
            type: "message",
            timestamp: "2026-10-12T08:00:03Z",
            message: {
              role: "toolResult",
              toolCallId: "read-config",
              toolName: "read",
              content: "项目使用 bun run check 校验配置。",
              isError: false,
              details: { lines: 42 },
            },
          },
          {
            id: "verify",
            type: "message",
            timestamp: "2026-10-12T08:00:04Z",
            message: {
              role: "assistant",
              content: "",
              parts: [
                {
                  type: "toolCall",
                  id: "run-checks",
                  name: "codemode",
                  arguments:
                    '{"code":"text(await tools.bash({command: \'bun run check\'}));"}',
                },
              ],
            },
          },
          {
            id: "verified",
            type: "message",
            timestamp: "2026-10-12T08:00:05Z",
            message: {
              role: "toolResult",
              toolCallId: "run-checks",
              toolName: "codemode",
              content: "配置与类型检查通过。",
              isError: false,
              details: { exitCode: 0 },
              nestedCalls: {
                complete: true,
                calls: [
                  {
                    call: {
                      type: "toolCall",
                      id: "run-checks/1",
                      name: "bash",
                      arguments: '{"command":"bun run check"}',
                    },
                    status: "ok",
                    durationMs: 1234,
                  },
                ],
              },
            },
          },
          {
            id: "answer",
            type: "message",
            timestamp: "2026-10-12T08:00:06Z",
            message: {
              role: "assistant",
              content: "已核对项目配置，检查通过。",
              stopReason: "stop",
            },
          },
        ],
      };
      alignControlledSessionFixture(snapshot);
      snapshot.sessions[0]!.name = "核对项目配置";
      snapshot.workspaces[0]!.name = "openpi";
      await route.fulfill({ response, json: snapshot });
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openWorkbench(page);
    await page.getByRole("tab", { name: "轨迹", exact: true }).click();
    const view = page.getByRole("region", { name: "轨迹", exact: true });
    const ledger = view.locator(".trajectory-ledger");
    const inspector = view.getByRole("complementary", {
      name: "记录详情",
      exact: true,
    });
    await ledger.locator('tr[data-record-key="inspect"]').click();
    await inspector.getByRole("tab", { name: "用量", exact: true }).click();
    await expect(inspector.getByRole("tabpanel")).toContainText("900");
    await expect(inspector.getByRole("tabpanel")).toContainText(
      "fixture-model",
    );
    await ledger.locator('tr[data-nested="true"]').click();
    await expect(inspector.getByRole("tabpanel")).toContainText(
      "未保存其结果正文",
    );
    await inspector.getByRole("tab", { name: "时间", exact: true }).click();
    await expect(inspector.getByRole("tabpanel")).toContainText("1.23 s");
    await expect(inspector.getByRole("tabpanel")).toContainText("未记录");
    const overview = view.getByRole("application", { name: "总览" });
    const bounds = (await overview.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width * 0.35,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      bounds.x + bounds.width * 0.7,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.up();
    await expect(ledger).toHaveAttribute("data-range", "true");
    const question = ledger.locator('tr[data-record-key="question"]');
    await expect(question).toHaveAttribute("data-timeline-focus", "outside");
    const search = view.getByRole("searchbox", { name: "搜索已加载记录" });
    await search.fill("read");
    await expect(question).toHaveCount(0);
    await expect(ledger).toHaveAttribute("data-range", "true");
    await search.fill("");
    await expect(question).toHaveAttribute("data-timeline-focus", "outside");
    await question.click();
    await expect(ledger).not.toHaveAttribute("data-range", "true");
    await ledger.getByRole("cell", { name: "切换模型", exact: true }).click();
    await inspector.getByRole("tab", { name: "来源", exact: true }).click();
    await expect(inspector.getByRole("tabpanel")).toContainText("model_change");
    const read = ledger.getByRole("row").filter({ hasText: "package.json" });
    await view.getByRole("button", { name: "收起所有调用" }).click();
    await expect(read).toHaveCount(0);
    await view.getByRole("button", { name: "展开所有调用" }).click();
    await read.click();
    await inspector.getByRole("tab", { name: "输入", exact: true }).click();
    await expect(inspector.getByRole("tabpanel")).toContainText("package.json");
    await expect(inspector.getByRole("tabpanel")).not.toContainText("项目使用");
    await inspector
      .getByRole("tab", { name: "输入", exact: true })
      .press("ArrowRight");
    await expect(
      inspector.getByRole("tab", { name: "结果", exact: true }),
    ).toBeFocused();
    await expect(inspector.getByRole("tabpanel")).toContainText("项目使用");
    await expect(inspector.getByRole("tabpanel")).not.toContainText(
      "package.json",
    );
    await search.fill("配置与类型检查通过");
    const result = ledger.getByRole("row");
    await expect(result).toHaveCount(1);
    await expect(result).toContainText("配置与类型检查通过");
    await result.click();
    await inspector.getByRole("tab", { name: "输入", exact: true }).click();
    await expect(inspector).toContainText("bun run check");
    await search.fill("");
    for (const width of [1440, 900, 390]) {
      await inspector
        .getByRole("button", { name: "关闭", exact: true })
        .click();
      await page.setViewportSize({ width, height: 1000 });
      await read.click();
      await expect(inspector).toBeVisible();
      const frame = (await view.locator(".trajectory-body").boundingBox())!;
      const left = (await ledger.boundingBox())!;
      const right = (await inspector.boundingBox())!;
      expect(right.y).toBeCloseTo(left.y, 0);
      expect(right.x + right.width).toBeCloseTo(frame.x + frame.width, 0);
      if (width === 390) {
        expect(right.x).toBeGreaterThan(left.x);
        expect(right.x).toBeLessThan(left.x + left.width);
        expect(right.width).toBeLessThanOrEqual(frame.width * 0.92 + 1);
      } else {
        expect(right.x).toBeGreaterThanOrEqual(left.x + left.width - 1);
        expect(left.width).toBeGreaterThan(right.width);
      }
      expect(
        await view.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      expect(
        (
          await new AxeBuilder({ page })
            .include(".conversation-shell")
            .analyze()
        ).violations,
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`trajectory-${theme}-${width}.png`),
        animations: "disabled",
      });
    }
  });
}

test("fresh browser contexts open the bare address and can request workspace selection", async ({
  browser,
}) => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.addInitScript(() => {
        sessionStorage.setItem("openpi.web.token", "stale-host-token");
        Object.defineProperty(Storage.prototype, "setItem", {
          value() {
            throw new Error("storage disabled");
          },
        });
      });
      let selections = 0;
      await page.route("**/api/workspaces/select", async (route) => {
        expect(route.request().headers().authorization).toBe(`Bearer ${token}`);
        selections++;
        await route.fulfill({ json: { cancelled: true } });
      });
      const snapshot = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/snapshot" &&
          response.status() === 200,
      );
      await page.goto("http://127.0.0.1:57109/");
      await snapshot;
      await expect(page.locator(".notice")).toHaveCount(0);
      const addWorkspace = page.getByRole("button", {
        name: /添加工作区|Add workspace/u,
        exact: true,
      });
      await addWorkspace.focus();
      await addWorkspace.click();
      await expect.poll(() => selections).toBe(1);
      await page.reload();
      await expect(page.locator(".notice")).toHaveCount(0);
      expect(new URL(page.url()).hash).toBe("");
    } finally {
      await context.close();
    }
  }
});

test("model picker distinguishes same-named models before choosing a directory", async ({
  page,
}) => {
  let modelWrites = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/model") modelWrites++;
  });
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    delete snapshot.currentSessionId;
    delete snapshot.selectedSession;
    snapshot.sessions = [];
    snapshot.workspaces = [];
    snapshot.runtime.status = "idle";
    snapshot.models = [
      {
        provider: "provider-alpha",
        id: "one",
        name: "Shared model",
        label: "Shared model",
        current: true,
      },
      {
        provider: "provider-beta",
        id: "two",
        name: "Shared model",
        label: "Shared model",
        current: false,
      },
    ];
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/events?**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: ": idle\n\n",
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await openWorkbench(page);
  const modelPicker = page.getByRole("button", {
    name: "Shared model (provider-alpha/one)",
  });
  await expect(modelPicker).toHaveText("Shared model");
  await expect(modelPicker).toHaveAccessibleName(
    "Shared model (provider-alpha/one)",
  );
  expect(
    await modelPicker.evaluate((element) => {
      const label = element.querySelector(".model-picker-label");
      return (
        label instanceof HTMLElement &&
        getComputedStyle(label).whiteSpace === "nowrap" &&
        getComputedStyle(label).textOverflow === "ellipsis" &&
        label.getBoundingClientRect().right <=
          document.documentElement.clientWidth
      );
    }),
  ).toBe(true);
  await modelPicker.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("option", {
      name: "Shared model (provider-alpha/one)",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("option", {
      name: "Shared model (provider-beta/two)",
    }),
  ).toBeVisible();
  // Short model lists start at the selected model without a search field.
  await expect(
    page.getByRole("textbox", { name: "搜索可用模型", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("option", {
      name: "Shared model (provider-alpha/one)",
    }),
  ).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    page.getByRole("option", {
      name: "Shared model (provider-beta/two)",
    }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", {
      name: "Shared model (provider-beta/two)",
    }),
  ).toBeEnabled();
  await expect(
    page.getByRole("textbox", { name: "选择工作区", exact: true }),
  ).not.toBeEditable();
  expect(modelWrites).toBe(0);
});

test("same-named model selection sends the exact identity for an active Session", async ({
  page,
}) => {
  let selectedIdentity = "provider-alpha/one";
  let selectedSessionPath = "";
  const writes: Array<{
    provider: string;
    modelId: string;
    sessionId: string;
  }> = [];
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    selectedSessionPath = snapshot.selectedSession.path;
    snapshot.runtime.status = "idle";
    // Model-selection fixtures must not inherit the Host's thinking capability.
    snapshot.thinking = {
      ...snapshot.thinking,
      level: "off",
      available: [],
      supported: false,
    };
    snapshot.models = [
      {
        provider: "provider-alpha",
        id: "one",
        name: "Shared model",
        label: "Shared model",
        current: selectedIdentity === "provider-alpha/one",
      },
      {
        provider: "provider-beta",
        id: "two",
        name: "Shared model",
        label: "Shared model",
        current: selectedIdentity === "provider-beta/two",
      },
    ];
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/api/model", async (route) => {
    const body = route.request().postDataJSON();
    writes.push(body);
    selectedIdentity = `${body.provider}/${body.modelId}`;
    await route.fulfill({
      status: 200,
      json: {
        provider: body.provider,
        id: body.modelId,
        name: "Shared model",
        label: "Shared model",
        current: true,
      },
    });
  });
  await openWorkbench(page);

  await page
    .getByRole("button", { name: "Shared model (provider-alpha/one)" })
    .click();
  await page
    .getByRole("option", { name: "Shared model (provider-beta/two)" })
    .click();

  await expect(
    page.getByRole("button", { name: "Shared model (provider-beta/two)" }),
  ).toBeEnabled();
  expect(writes).toEqual([
    {
      provider: "provider-beta",
      modelId: "two",
      sessionId: expect.any(String),
      sessionPath: selectedSessionPath,
    },
  ]);
});

test("finds and selects a model omitted from the bounded snapshot", async ({
  page,
}) => {
  const visibleModels = Array.from({ length: 250 }, (_, index) => ({
    provider: "fixture",
    id: `visible-${index}`,
    name: `Visible ${index}`,
    label: `Visible ${index}`,
    current: index === 0,
  }));
  const hiddenModel = {
    provider: "provider-hidden",
    id: "needle-251",
    name: "Needle 251",
    label: "Needle 251",
    current: false,
  };
  const searchRequests: URL[] = [];
  const modelWrites: Array<{
    provider: string;
    modelId: string;
    sessionId: string;
    sessionPath: string;
  }> = [];
  let activeSessionId: string | undefined;
  let activeSessionPath: string | undefined;
  let selectedIdentity = "fixture/visible-0";

  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json();
    activeSessionId = snapshot.currentSessionId;
    activeSessionPath = snapshot.selectedSession.path;
    snapshot.runtime.status = "idle";
    // Model-selection fixtures must not inherit the Host's thinking capability.
    snapshot.thinking = {
      ...snapshot.thinking,
      level: "off",
      available: [],
      supported: false,
    };
    snapshot.models =
      selectedIdentity === "provider-hidden/needle-251"
        ? [
            { ...hiddenModel, current: true },
            ...visibleModels.slice(0, 249).map((model) => ({
              ...model,
              current: false,
            })),
          ]
        : visibleModels;
    snapshot.truncation.modelsOmitted = 1;
    snapshot.truncation.truncated = true;
    await route.fulfill({ response, json: snapshot });
  });
  await page.route("**/api/models?**", async (route) => {
    searchRequests.push(new URL(route.request().url()));
    await route.fulfill({
      status: 200,
      json: {
        models: [hiddenModel],
        totalAvailable: 251,
        totalMatches: 1,
        truncation: {
          truncated: false,
          matchesOmitted: 0,
          maxResults: 50,
          maxBytes: 64 * 1024,
          bytes: 128,
        },
      },
    });
  });
  await page.route("**/api/model", async (route) => {
    const body = route.request().postDataJSON();
    modelWrites.push(body);
    selectedIdentity = `${body.provider}/${body.modelId}`;
    await route.fulfill({
      status: 200,
      json: { ...hiddenModel, current: true },
    });
  });
  await openWorkbench(page);

  expect(activeSessionId).toBeTruthy();
  await page
    .getByRole("button", { name: "Visible 0 (fixture/visible-0)" })
    .click();
  await expect(
    page.getByText("当前显示 250 个模型，还有 1 个可用；搜索即可查找。"),
  ).toBeVisible();
  const hiddenOption = page.getByRole("option", {
    name: "Needle 251 (provider-hidden/needle-251)",
  });
  await expect(hiddenOption).toHaveCount(0);

  await page
    .getByPlaceholder("搜索服务商、模型名称或 ID...")
    .fill("needle-251");
  await expect(hiddenOption).toBeVisible();

  expect(searchRequests).toHaveLength(1);
  expect(searchRequests[0]?.searchParams.get("query")).toBe("needle-251");
  expect(searchRequests[0]?.searchParams.get("limit")).toBe("50");
  expect(searchRequests[0]?.searchParams.get("sessionId")).toBe(
    activeSessionId,
  );

  await hiddenOption.click();
  expect(modelWrites).toEqual([
    {
      provider: "provider-hidden",
      modelId: "needle-251",
      sessionId: activeSessionId,
      sessionPath: activeSessionPath,
    },
  ]);
  await expect(
    page.getByRole("button", {
      name: "Needle 251 (provider-hidden/needle-251)",
    }),
  ).toBeEnabled();
});

test("workspace selection survives refresh and creates the exact native Session before sending", async ({
  page,
}, testInfo) => {
  const workspace = await mkdtemp(join(tmpdir(), "openpi-issue-467-"));
  const headers = {
    Authorization: `Bearer ${token}`,
    Origin: "http://127.0.0.1:57109",
  };
  try {
    const imported = await page.request.post("/api/workspaces", {
      headers,
      data: { path: workspace },
    });
    expect(imported.status()).toBe(201);
    const { path: canonicalWorkspace } = await imported.json();
    const before = await page.request.get("/api/snapshot", { headers });
    const initial = await before.json();
    const workspaceName = canonicalWorkspace.split(/[\\/]/u).at(-1);
    const prompts: Array<{ sessionId: string; content: string }> = [];
    // Only intercept model admission. Workspace import, snapshots and native
    // Session creation use the isolated real Host and Pi runtime.
    await page.route("**/api/prompt", async (route) => {
      const body = route.request().postDataJSON();
      prompts.push({ sessionId: body.sessionId, content: body.content });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await route.fulfill({
        status: 202,
        json: { id: body.commandId, accepted: true },
      });
    });
    await openWorkbench(page);
    const picker = page.locator(".workspace-picker:not(.hero-mode-picker)");
    await picker.click();
    await page
      .getByRole("menuitem", { name: workspaceName, exact: true })
      .click();
    await expect(picker).toHaveText(workspaceName);
    await expect(page.locator(".model-picker")).toBeEnabled();
    // Importing the same directory again triggers a real workspace event and
    // refresh while the canonical Session still belongs to the original cwd.
    const refresh = page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/api/snapshot",
    );
    await page.request.post("/api/workspaces", {
      headers,
      data: { path: workspace },
    });
    await refresh;
    await expect(picker).toHaveText(workspaceName);
    const input = page.getByRole("textbox", { name: "描述任务" });
    await input.fill("Only work in the selected repository");
    await Promise.all([input.press("Enter"), input.press("Enter")]);
    await expect.poll(() => prompts.length).toBe(1);
    await expectPrompt(input, "");
    const after = await page.request.get("/api/snapshot", { headers });
    const current = await after.json();
    expect(current.selectedSession.cwd).toBe(canonicalWorkspace);
    expect(current.currentSessionId).not.toBe(initial.currentSessionId);
    expect(prompts).toEqual([
      {
        sessionId: current.currentSessionId,
        content: "Only work in the selected repository",
      },
    ]);
    await page.screenshot({
      path: testInfo.outputPath("workspace-selection.png"),
      fullPage: true,
    });
  } finally {
    await page.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("a delayed creation receipt never retargets the first prompt to another tab's Session", async ({
  page,
}) => {
  const workspaceA = await mkdtemp(join(tmpdir(), "openpi-issue-466-a-"));
  const workspaceB = await mkdtemp(join(tmpdir(), "openpi-issue-466-b-"));
  const headers = {
    Authorization: `Bearer ${token}`,
    Origin: "http://127.0.0.1:57109",
  };
  const promptRequests: unknown[] = [];
  let createdSessionId: string | undefined;
  let externalSessionId: string | undefined;
  try {
    const importedA = await page.request.post("/api/workspaces", {
      headers,
      data: { path: workspaceA },
    });
    const importedB = await page.request.post("/api/workspaces", {
      headers,
      data: { path: workspaceB },
    });
    expect(importedA.status()).toBe(201);
    expect(importedB.status()).toBe(201);
    const { path: canonicalA } = await importedA.json();
    const { path: canonicalB } = await importedB.json();
    const workspaceNameA = canonicalA.split(/[\\/]/u).at(-1);

    await page.route("**/events?**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: ": heartbeat\n\n",
      }),
    );
    await page.route("**/api/prompt", async (route) => {
      promptRequests.push(route.request().postDataJSON());
      await route.fulfill({
        status: 202,
        json: {
          id: route.request().postDataJSON().commandId,
          accepted: true,
        },
      });
    });
    await page.route("**/api/sessions", async (route) => {
      const createdResponse = await route.fetch();
      const created = await createdResponse.json();
      createdSessionId = created.sessionId;
      const external = await page.request.post("/api/sessions", {
        headers,
        data: {
          workspacePath: canonicalB,
          commandId: "external-tab-switch",
        },
      });
      expect(external.status()).toBe(201);
      externalSessionId = (await external.json()).sessionId;
      await route.fulfill({ response: createdResponse, json: created });
    });

    await openWorkbench(page);
    const picker = page.locator(".workspace-picker:not(.hero-mode-picker)");
    await picker.click();
    await page
      .getByRole("menuitem", { name: workspaceNameA, exact: true })
      .click();
    const composer = page.getByRole("textbox", { name: "描述任务" });
    await composer.fill("Only edit repository A");
    await page.getByRole("button", { name: "发送", exact: true }).click();

    await expect(page.locator(".notice")).toContainText("no longer active");
    await expectPrompt(composer, "Only edit repository A");
    expect(promptRequests).toEqual([]);
    expect(createdSessionId).toEqual(expect.any(String));
    expect(externalSessionId).toEqual(expect.any(String));
    expect(createdSessionId).not.toBe(externalSessionId);
    const snapshot = await page.request.get("/api/snapshot", { headers });
    expect((await snapshot.json()).currentSessionId).toBe(externalSessionId);
  } finally {
    await page.close();
    await Promise.all(
      [workspaceA, workspaceB].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  }
});

async function openThinkingOptions(page: Page) {
  await page.locator(".model-picker > button").click();
  await page.getByRole("menuitem", { name: /^推理等级/ }).click();
  const menu = page.getByRole("menu", { name: "推理等级", exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

async function clickThinkingLevel(page: Page, name: string) {
  const menu = await openThinkingOptions(page);
  await menu.getByRole("menuitemradio", { name, exact: true }).click();
  await expect(menu).toBeHidden();
}

test.describe("thinking picker", () => {
  test("shows the capability setting when the runtime reports thinking unsupported", async ({
    page,
  }) => {
    await installThinkingFixture(page, { supported: false, available: [] });
    await openWorkbench(page);
    const thinkingPicker = page.locator(".model-picker > button");
    await expect(thinkingPicker).toBeEnabled();
    await expect(page.locator(".model-picker-thinking")).toHaveCount(0);
    await thinkingPicker.click();
    await expect(
      page.getByText(
        "此模型未启用思考。如提供商支持，可在模型设置中开启「支持推理」。",
      ),
    ).toBeVisible();
  });

  test("opens with the confirmed level and only the native supported choices", async ({
    page,
  }) => {
    await installThinkingFixture(page);
    await openWorkbench(page);
    const menu = await openThinkingOptions(page);
    await expect(menu.getByRole("menuitemradio")).toHaveText([
      "Off",
      "Low",
      "High",
      "Max",
    ]);
    await expect(menu.getByRole("menuitemradio", { checked: true })).toHaveText(
      "Off",
    );
    await expect(
      menu.getByRole("menuitemradio", { name: "Off" }),
    ).toBeFocused();
  });

  test("selecting the confirmed level issues no write", async ({ page }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    await clickThinkingLevel(page, "Off");
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "off",
    );
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "false",
    );
    expect(fixture.posts).toEqual([]);
  });

  test("selecting another level issues exactly one write and confirms it", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    await clickThinkingLevel(page, "High");
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "high",
    );
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "false",
    );
    expect(fixture.posts).toEqual([
      {
        sessionId: MOCK_SESSION_ID,
        sessionPath: MOCK_SESSION_PATH,
        level: "high",
      },
    ]);
  });

  test("keyboard navigation writes only on activation and Escape restores both focus levels", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    const picker = page.locator(".model-picker > button");
    const effort = page.getByRole("menuitem", { name: /^推理等级/ });
    await picker.press("Enter");
    await expect(page.getByRole("menuitem", { name: /^模型/ })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(effort).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(
      page.getByRole("menuitemradio", { name: "Off" }),
    ).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("menuitemradio", { name: "Low" }),
    ).toBeFocused();
    expect(fixture.posts).toEqual([]);
    await page.keyboard.press("Enter");
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "low",
    );
    await expect(picker).toBeFocused();
    expect(fixture.posts).toEqual([
      {
        sessionId: MOCK_SESSION_ID,
        sessionPath: MOCK_SESSION_PATH,
        level: "low",
      },
    ]);
    await openThinkingOptions(page);
    await expect(
      page.getByRole("menuitemradio", { name: "Low" }),
    ).toBeFocused();
    await page.keyboard.press("End");
    await expect(
      page.getByRole("menuitemradio", { name: "Max" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(effort).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await expect(picker).toHaveAttribute("aria-expanded", "false");
    expect(fixture.posts).toHaveLength(1);
  });

  test("keeps the last intent when the first write is in flight", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    fixture.holdNextPost();
    await clickThinkingLevel(page, "Low");
    await expect.poll(() => fixture.posts.length, { timeout: 5_000 }).toBe(1);

    await clickThinkingLevel(page, "High");
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "true",
    );
    fixture.releaseHeldPost();
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "high",
    );
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "false",
    );
    expect(fixture.posts).toEqual([
      {
        sessionId: MOCK_SESSION_ID,
        sessionPath: MOCK_SESSION_PATH,
        level: "low",
      },
      {
        sessionId: MOCK_SESSION_ID,
        sessionPath: MOCK_SESSION_PATH,
        level: "high",
      },
    ]);
  });

  test("surfaces a notice and reconciles after a failed write", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    fixture.failNextPost(500, { error: "Mock thinking failure" });
    await openWorkbench(page);
    await clickThinkingLevel(page, "High");
    await expect(page.getByRole("alert")).toContainText(
      "Mock thinking failure",
    );
    await expect.poll(() => fixture.getCount()).toBe(1);
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "off",
    );
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "false",
    );
  });

  test("surfaces a notice when thinking control is unavailable", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    fixture.failNextPost(501, {
      code: "THINKING_CONTROL_UNAVAILABLE",
      error: "thinking control is unavailable",
    });
    await openWorkbench(page);
    await clickThinkingLevel(page, "Low");
    await expect(page.getByRole("alert")).toContainText(
      "thinking control is unavailable",
    );
  });

  test("warns when the confirmed level is outside the supported set", async ({
    page,
  }) => {
    await installThinkingFixture(page, {
      level: "medium",
      available: ["off", "low", "high"],
    });
    await openWorkbench(page);
    await page.locator(".model-picker > button").click();
    await expect(
      page.locator('.model-picker-wrap[data-warning="true"]'),
    ).toBeVisible();
    await expect(page.locator(".thinking-control-notice")).toBeVisible();
  });

  test("locks the picker while a turn is running", async ({ page }) => {
    await installThinkingFixture(page, { runtimeStatus: "running" });
    await openWorkbench(page);
    await expect(page.locator(".model-picker > button")).toBeDisabled();
  });

  test("keeps the toolbar inside a narrow viewport", async ({ page }) => {
    await installThinkingFixture(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await openWorkbench(page);
    await expect(page.locator(".model-picker > button")).toBeVisible();
    await openThinkingOptions(page);
    const popup = await page
      .locator('[role="dialog"]:has(.thinking-menu)')
      .boundingBox();
    expect(popup!.x).toBeGreaterThanOrEqual(0);
    expect(popup!.x + popup!.width).toBeLessThanOrEqual(390);
    const width = await page.evaluate(() => ({
      client: document.body.clientWidth,
      scroll: document.body.scrollWidth,
    }));
    expect(width.scroll).toBeLessThanOrEqual(width.client);
  });

  test("has an accessible trigger and an accessible list of reasoning levels", async ({
    page,
  }) => {
    await installThinkingFixture(page);
    await openWorkbench(page);
    const picker = page.locator(".model-picker > button");
    await expect(picker).toHaveAccessibleName(/推理等级.*off/);
    await openThinkingOptions(page);
    // Core animates the outer Layer wrapper, above the dialog node. Axe must
    // inspect the settled foreground rather than a partially transparent frame.
    await expect
      .poll(() =>
        page
          .locator('.model-picker-wrap [role="dialog"]')
          .evaluate((dialog) => {
            for (
              let element: Element | null = dialog;
              element;
              element = element.parentElement
            ) {
              if (
                getComputedStyle(element).opacity !== "1" ||
                element
                  .getAnimations()
                  .some(
                    (animation) =>
                      animation.pending || animation.playState === "running",
                  )
              )
                return false;
            }
            return true;
          }),
      )
      .toBe(true);
    const accessibility = await new AxeBuilder({ page }).analyze();
    expect(accessibility.violations).toEqual([]);
  });

  test("pointer exploration and dismissal do not commit a level before a click", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    const menu = await openThinkingOptions(page);
    const max = menu.getByRole("menuitemradio", { name: "Max", exact: true });
    await max.hover();
    await expect(
      menu.getByRole("menuitemradio", { name: "Off", exact: true }),
    ).toBeChecked();
    await page.mouse.down();
    await page.mouse.move(8, 8, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    expect(fixture.posts).toEqual([]);
    await page.keyboard.press("Escape");
    await clickThinkingLevel(page, "Max");
    await expect
      .poll(() => fixture.posts.map((post) => post.level))
      .toEqual(["max"]);
  });

  test("reopening preserves the confirmed choice and allows returning to the original level", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page, { level: "low" });
    await openWorkbench(page);
    await clickThinkingLevel(page, "Max");
    await expect
      .poll(() => fixture.posts.map((post) => post.level))
      .toEqual(["max"]);
    const menu = await openThinkingOptions(page);
    await expect(
      menu.getByRole("menuitemradio", { name: "Max" }),
    ).toBeChecked();
    await menu.getByRole("menuitemradio", { name: "Low" }).click();
    await expect
      .poll(() => fixture.posts.map((post) => post.level))
      .toEqual(["max", "low"]);
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-level",
      "low",
    );
    await expect(page.locator(".model-picker-wrap")).toHaveAttribute(
      "data-pending",
      "false",
    );
    await openThinkingOptions(page);
    await expect(
      menu.getByRole("menuitemradio", { name: "Low" }),
    ).toBeChecked();
  });

  test("toggles closed and preserves the clicked composer focus on light dismissal", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    const trigger = page.locator(".model-picker > button");
    const popup = page.locator('[role="dialog"]:has(.model-picker-root)');
    await trigger.click();
    await expect(popup).toBeVisible();
    await trigger.click();
    await expect(popup).toBeHidden();
    await trigger.click();
    await expect(popup).toBeVisible();
    const composer = page.getByRole("textbox", { name: "描述任务" });
    await composer.click({ position: { x: 24, y: 24 } });
    await expect(popup).toBeHidden();
    await expect(composer).toBeFocused();
    await page.keyboard.type("Keep composing");
    await expectPrompt(composer, "Keep composing");
    expect(fixture.posts).toEqual([]);
  });

  test("model link opens the grouped model picker without changing thinking", async ({
    page,
  }) => {
    const fixture = await installThinkingFixture(page);
    await openWorkbench(page);
    await openThinkingOptions(page);
    await page.getByRole("button", { name: "推理等级", exact: true }).click();
    await page.getByRole("menuitem", { name: /^模型/ }).click();
    await expect(
      page.locator('[role="dialog"]:has(.thinking-menu)'),
    ).toHaveCount(0);
    await expect(page.getByRole("listbox", { name: "选择模型" })).toBeVisible();
    await expect(page.locator(".model-provider-heading")).toHaveText("mock");
    await expect(page.getByRole("option", { selected: true })).toContainText(
      "Mock Reasoner",
    );
    expect(fixture.posts).toEqual([]);
  });

  test("reference popover fits light, dark and narrow layouts", async ({
    page,
  }, testInfo) => {
    await installThinkingFixture(page, {
      level: "max",
      available: ["low", "medium", "high", "xhigh", "max", "ultra"],
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorkbench(page);
    await openThinkingOptions(page);
    const popup = page.locator('[role="dialog"]:has(.thinking-menu)');
    await expect(popup).toBeVisible();
    await popup.screenshot({
      path: testInfo.outputPath("thinking-popover-light.png"),
    });
    await page.screenshot({
      path: testInfo.outputPath("thinking-composer-light.png"),
    });
    await page.emulateMedia({ colorScheme: "dark" });
    await popup.screenshot({
      path: testInfo.outputPath("thinking-popover-dark.png"),
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    // During the slide-out, a child with its own visibility can leak through
    // the hidden drawer even after the sidebar becomes inert.
    const drawer = page.locator(".session-sidebar");
    await expect(drawer).toHaveAttribute("inert", "");
    await expect(
      drawer.locator(".workspace-heading > .workspace-heading-label"),
    ).toBeHidden();
    await expect(drawer.locator(".workspace-actions")).toBeHidden();
    await page.screenshot({
      path: testInfo.outputPath("thinking-composer-mobile.png"),
    });
    const bounds = (await popup.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  });
});
