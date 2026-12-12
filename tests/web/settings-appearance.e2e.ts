import { expect, type Page, test } from "@playwright/test";
import { DEFAULT_SETUP_CONFIG } from "../../extensions/shared/setup-config.ts";
import { projectWebSetupConfig } from "../../web/runtime/settings-catalog.ts";

// Browser state checks use a controlled HTTP fixture. The separate production
// smoke verifies Pi provenance, real persistence, and restore without mocks.
async function installSettingsFixture(page: Page) {
  const config = structuredClone(DEFAULT_SETUP_CONFIG);
  const posts: Record<string, unknown>[] = [];
  let fail = false;
  let archived = true;
  let failRestore = true;
  const queries: URLSearchParams[] = [];
  // Keep the owned Host's event stream open. A finite SSE response repeatedly
  // reconnects and can supersede the snapshot confirming an archive restore.
  await page.route("**/api/snapshot**", async (route) => {
    const response = await route.fetch({
      url: new URL("/api/snapshot", route.request().url()).href,
    });
    const snapshot = await response.json();
    snapshot.currentSessionId = "settings-fixture";
    snapshot.currentSessionPath = "/fixture/active.jsonl";
    snapshot.sessions = [
      {
        id: "settings-fixture",
        path: "/fixture/active.jsonl",
        cwd: "/fixture",
        name: "Active chat",
        created: "2026-10-01T00:00:00Z",
        modified: "2026-10-02T00:00:00Z",
        messageCount: 0,
        firstMessage: "",
        source: "web-session",
        origin: "web",
        controller: "web",
        readOnly: false,
      },
    ];
    snapshot.selectedSession = {
      id: "settings-fixture",
      path: "/fixture/active.jsonl",
      cwd: "/fixture",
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
    snapshot.workspaces = [{ path: "/fixture", name: "OpenPI", current: true }];
    snapshot.runtime = { status: "idle", capabilities: {} };
    snapshot.models = [];
    snapshot.preferences = {
      theme: config.ui.webTheme,
      appearance: config.ui.webAppearance,
      chatWidth: config.ui.webChatWidth,
      chatFontSize: config.ui.webChatFontSize,
      expandThinking: config.ui.webExpandThinking,
    };
    await route.fulfill({ json: snapshot });
  });
  await page.route("**/api/settings/catalog?**", (route) =>
    route.fulfill({
      json: {
        sessionId: "settings-fixture",
        sessionPath: "/fixture/active.jsonl",
        setup: projectWebSetupConfig(config),
        webSearch: { available: false },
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
  await page.route("**/api/settings/preferences", async (route) => {
    const patch = route.request().postDataJSON();
    posts.push(patch);
    if (fail) {
      fail = false;
      await route.fulfill({
        status: 422,
        json: { error: "fixture write failed" },
      });
      return;
    }
    for (const [key, field] of Object.entries({
      theme: "webTheme",
      chatWidth: "webChatWidth",
      chatFontSize: "webChatFontSize",
      expandThinking: "webExpandThinking",
    })) {
      if (patch[key] !== undefined)
        Object.assign(config.ui, { [field]: patch[key] });
    }
    if (patch.appearance !== undefined)
      Object.assign(config.ui, {
        webAppearance: { ...config.ui.webAppearance, ...patch.appearance },
      });
    await route.fulfill({
      json: { saved: true, setup: projectWebSetupConfig(config) },
    });
  });
  await page.route("**/api/sessions/archived?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    queries.push(params);
    const matches =
      archived &&
      (!params.get("query") ||
        "Archived design".includes(params.get("query")!));
    await route.fulfill({
      json: {
        sessions: matches
          ? [
              {
                id: "archived-design",
                path: "/fixture/archived-design.jsonl",
                cwd: "/fixture",
                name: "Archived design",
                created: "2026-10-01T00:00:00Z",
                modified: "2026-10-03T00:00:00Z",
                messageCount: 3,
                firstMessage: "Review the design",
                archived: true,
              },
            ]
          : [],
        truncation: {
          truncated: false,
          matchesOmitted: 0,
          recordsUnscanned: 0,
          maxPageSize: 50,
          maxScanned: 5000,
        },
      },
    });
  });
  await page.route("**/api/sessions/unarchive?**", async (route) => {
    posts.push({
      path: new URL(route.request().url()).searchParams.get("path"),
    });
    if (failRestore) {
      failRestore = false;
      await route.fulfill({
        status: 422,
        json: { error: "fixture restore failed" },
      });
      return;
    }
    archived = false;
    await route.fulfill({ json: { path: "/fixture/archived-design.jsonl" } });
  });
  return {
    posts,
    queries,
    failNextWrite: () => {
      fail = true;
    },
  };
}

test("settings search reveals the requested control inside a narrow viewport", async ({
  page,
}) => {
  const { posts } = await installSettingsFixture(page);
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto("/?settings=general");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const trigger = dialog.getByRole("button", { name: "搜索设置" });
  await trigger.click();
  const search = dialog.getByRole("searchbox", { name: "搜索设置" });
  const find = async (label: string) => {
    await search.fill(label);
    await search.press("Enter");
    await expect(search).toHaveValue("");
  };
  await find("代码字号");
  await expect(
    dialog.getByRole("spinbutton", { name: "代码字号", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await find("聊天内容宽度");
  await expect(
    dialog.getByRole("slider", { name: "聊天内容宽度", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await find("终端字号");
  await expect(
    dialog.getByRole("spinbutton", { name: "终端字号", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await search.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(dialog).toBeVisible();
  expect(posts).toEqual([]);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开侧边栏" })).toBeFocused();
});

test("closing settings returns focus unless the user already selected another control", async ({
  page,
}) => {
  await installSettingsFixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?settings=general");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const close = dialog.getByRole("button", { name: "关闭", exact: true });
  const trigger = page.getByRole("button", { name: "设置", exact: true });
  await close.click();
  await expect(trigger).toBeFocused();

  await trigger.click();
  // Move focus in the first instant the inert shell becomes interactive again.
  await dialog.evaluate((node) => {
    const observer = new MutationObserver(() => {
      if (node.isConnected) return;
      observer.disconnect();
      document
        .querySelector<HTMLElement>('[data-pane-resizer="left"]')
        ?.focus();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await close.click();
  await expect(dialog).toBeHidden();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
  );
  await expect(page.locator('[data-pane-resizer="left"]')).toBeFocused();
});

test("settings shell, hover/focus, mode previews, menus and disclosure follow the reference state table", async ({
  page,
}, testInfo) => {
  await installSettingsFixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/?settings=appearance");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const modes = dialog.getByRole("group", { name: "模式", exact: true });
  await expect(
    dialog.getByRole("heading", { name: "通用设置", exact: true }),
  ).toBeVisible();
  await expect(modes).toBeVisible();
  await expect(modes.getByRole("button")).toHaveCount(3);
  await expect(modes.getByRole("button", { name: "跟随系统" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(dialog.getByRole("slider")).toHaveCount(0);
  await dialog.getByRole("button", { name: "更多字体设置" }).click();
  const font = dialog.getByRole("button", { name: "正文字体", exact: true });
  await expect(font).toHaveText("默认");
  await font.click();
  await expect(
    page.getByRole("menuitem", { name: "默认", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "系统", exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  const advanced = dialog.getByRole("button", {
    name: "高级外观",
    exact: true,
  });
  await advanced.click();
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(
    dialog.getByRole("textbox", { name: "背景", exact: true }),
  ).toHaveValue("#17191C");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(
    dialog.getByRole("textbox", { name: "背景", exact: true }),
  ).toHaveValue("#FFFFFF");
  const box = await dialog.boundingBox();
  expect(box).toMatchObject({ width: 824, height: 800 });
  const nav = await dialog.getByRole("navigation").boundingBox();
  expect(nav?.width).toBe(212);
  const content = await dialog
    .locator(".dsh-settings-options-cell")
    .boundingBox();
  expect(content?.width).toBe(612);
  const previews = await modes.getByRole("button").evaluateAll((nodes) =>
    nodes.map((node) => {
      const { width, height, x, y } = node.getBoundingClientRect();
      return { width, height, x, y };
    }),
  );
  for (const [index, preview] of previews.entries()) {
    expect(preview.width).toBeCloseTo(previews[0]!.width, 0);
    expect(preview.height).toBe(84);
    expect(preview.y).toBe(previews[0]!.y);
    if (index)
      expect(
        preview.x - previews[index - 1]!.x - previews[index - 1]!.width,
      ).toBeCloseTo(8, 0);
  }
  const models = dialog.getByRole("tab", { name: "模型", exact: true });
  const background = await models.evaluate(
    (node) => getComputedStyle(node).backgroundColor,
  );
  await models.hover();
  expect(
    await models.evaluate((node) => getComputedStyle(node).backgroundColor),
  ).not.toBe(background);
  await models.focus();
  await page.keyboard.press("ArrowDown");
  await expect(
    dialog.getByRole("tab", { name: "通用设置", exact: true }),
  ).toBeFocused();
  const themes = dialog.getByRole("radiogroup", { name: "主题", exact: true });
  await expect(themes.getByRole("radio")).toHaveCount(4);
  const mist = themes.getByRole("radio", { name: "雾青", exact: true });
  await mist.focus();
  await expect(mist).toBeFocused();
  await page.keyboard.press("Space");
  await expect(mist).toBeChecked();
  await expect(
    dialog.getByRole("slider", { name: "聊天内容宽度", exact: true }),
  ).toBeVisible();
  await advanced.click();
  await expect(dialog.getByRole("slider")).toHaveCount(0);
  await dialog.screenshot({
    path: testInfo.outputPath("appearance-desktop.png"),
  });
});

test("palette preview cards save, survive reload, and retain the previous palette on failure", async ({
  page,
}) => {
  const fixture = await installSettingsFixture(page);
  await page.goto("/?settings=appearance");
  await page.getByRole("button", { name: "高级外观", exact: true }).click();
  const themes = page.getByRole("radiogroup", { name: "主题", exact: true });
  const mist = themes.getByRole("radio", { name: "雾青", exact: true });
  await mist.click();
  await expect(mist).toBeChecked();
  expect(fixture.posts.at(-1)).toEqual({ appearance: { palette: "mist" } });
  await page.reload();
  await page.getByRole("button", { name: "高级外观", exact: true }).click();
  await expect(mist).toBeChecked();
  fixture.failNextWrite();
  const rose = themes.getByRole("radio", { name: "蔷薇", exact: true });
  await rose.click();
  await expect(
    page.getByText("无法保存显示设置，请检查配置诊断后重试。", { exact: true }),
  ).toBeVisible();
  await expect(mist).toBeChecked();
  await expect(rose).not.toBeChecked();
});

test("appearance import applies canonical tokens and font, survives reload, and rolls failed writes back", async ({
  page,
}, testInfo) => {
  const fixture = await installSettingsFixture(page);
  await page.goto("/?settings=appearance");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await page.getByRole("button", { name: "高级外观", exact: true }).click();
  await dialog.getByRole("button", { name: "导入主题", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入主题", exact: true });
  await importer.getByRole("textbox").fill(
    JSON.stringify({
      version: 1,
      theme: "dark",
      appearance: {
        palette: "rose",
        accent: "#ABCDEF",
        background: "#17212B",
        foreground: "#F2F5F8",
        font: "serif",
      },
    }),
  );
  await importer.getByRole("button", { name: "导入", exact: true }).click();
  await expect(importer).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(
    dialog.getByRole("button", { name: "深色", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const checkImportedTheme = async () => {
    await expect(page.locator(".conversation-shell")).toHaveCSS(
      "background-color",
      "rgb(23, 33, 43)",
    );
    // DSH renders the dialog on the raised layer. Resolve its six percent
    // foreground tint in the browser so CSS color serialization can vary.
    const { actual, raised } = await dialog.evaluate((node) => {
      const sample = document.createElement("span");
      sample.style.backgroundColor = "color-mix(in srgb, #f2f5f8 6%, #17212b)";
      node.append(sample);
      const raised = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return { actual: getComputedStyle(node).backgroundColor, raised };
    });
    expect(actual).toBe(raised);
    expect(
      await dialog.evaluate((node) => getComputedStyle(node).fontFamily),
    ).toContain("Georgia");
  };
  await checkImportedTheme();
  expect(fixture.posts).toHaveLength(1);
  await page.reload();
  await expect(
    dialog.getByRole("heading", { name: "通用设置", exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "深色", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await checkImportedTheme();
  fixture.failNextWrite();
  await dialog.getByRole("button", { name: "浅色", exact: true }).click();
  await expect(
    dialog.getByText("无法保存显示设置，请检查配置诊断后重试。", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "深色", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await checkImportedTheme();
  await dialog.screenshot({
    path: testInfo.outputPath("appearance-dark-failed-save.png"),
  });
});

test("legacy theme import selects the Codex default and keeps it after reload", async ({
  page,
}) => {
  const fixture = await installSettingsFixture(page);
  await page.goto("/?settings=appearance");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await page.getByRole("button", { name: "高级外观", exact: true }).click();
  await dialog.getByRole("button", { name: "导入主题", exact: true }).click();
  const importer = page.getByRole("dialog", { name: "导入主题", exact: true });
  await importer.getByRole("textbox").fill(
    JSON.stringify({
      version: 1,
      theme: "light",
      appearance: { ...DEFAULT_SETUP_CONFIG.ui.webAppearance, font: "system" },
    }),
  );
  await importer.getByRole("button", { name: "导入", exact: true }).click();
  await expect(importer).toBeHidden();
  expect(fixture.posts[0]).toMatchObject({ appearance: { font: "codex" } });
  await page.reload();
  await dialog.getByRole("button", { name: "更多字体设置" }).click();
  await expect(
    dialog.getByRole("button", { name: "正文字体", exact: true }),
  ).toHaveText("默认");
  expect(
    await dialog.evaluate((node) => getComputedStyle(node).fontFamily),
  ).toMatch(/^-apple-system,/u);
});

test("narrow mouse and touch layouts remain distinct and fit the viewport", async ({
  page,
  browser,
}, testInfo) => {
  await installSettingsFixture(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?settings=appearance");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const tabs = dialog.getByRole("tablist");
  await expect(tabs).toBeVisible();
  await expect(tabs).toHaveAttribute("aria-orientation", "horizontal");
  const sections = tabs.getByRole("tab");
  await expect(sections).toHaveCount(2);
  for (const tab of await sections.all()) {
    await expect(tab).toBeInViewport({ ratio: 1 });
    expect(
      await tab.evaluate((node) => node.clientWidth),
    ).toBeGreaterThanOrEqual(108);
  }
  await dialog.getByRole("button", { name: "高级外观" }).click();
  await dialog.getByRole("button", { name: "更多字体设置" }).click();
  const font = dialog.getByRole("button", { name: "正文字体", exact: true });
  expect(
    await font.evaluate((node) => node.getBoundingClientRect().height),
  ).toBeLessThan(44);
  const themes = dialog.getByRole("radiogroup", { name: "主题", exact: true });
  await expect(themes.getByRole("radio")).toHaveCount(4);
  expect(
    await themes.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  expect(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await dialog.screenshot({
    path: testInfo.outputPath("appearance-narrow-mouse.png"),
  });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    locale: "zh-CN",
  });
  try {
    const touch = await context.newPage();
    const { posts } = await installSettingsFixture(touch);
    await touch.goto(`${new URL(page.url()).origin}/?settings=appearance`);
    const touchDialog = touch.getByRole("dialog", {
      name: "设置",
      exact: true,
    });
    await touchDialog.getByRole("button", { name: "高级外观" }).click();
    const size = touchDialog.getByRole("spinbutton", { name: "聊天字体大小" });
    await size.scrollIntoViewIfNeeded();
    await expect(size).toBeInViewport({ ratio: 1 });
    // A tap on the second digit must not land in either arrow's hit area.
    const digit = await size.evaluate((el) => {
      const { width, height } = el.getBoundingClientRect();
      return { x: width * 0.75, y: height / 2 };
    });
    await size.tap({ position: digit });
    await expect(size).toHaveText("14");
    await touchDialog.getByRole("button", { name: "增大字号" }).tap();
    await expect(size).toHaveText("15");
    await touchDialog.getByRole("button", { name: "减小字号" }).tap();
    await expect(size).toHaveText("14");
    await expect
      .poll(() => posts)
      .toEqual([{ chatFontSize: 15 }, { chatFontSize: 14 }]);
    await touchDialog.getByRole("button", { name: "更多字体设置" }).click();
    const touchFont = touchDialog.getByRole("button", {
      name: "正文字体",
      exact: true,
    });
    await expect(touchFont).toBeVisible();
    await expect
      .poll(() =>
        touchFont.evaluate((node) => node.getBoundingClientRect().height),
      )
      .toBeGreaterThanOrEqual(44);
    const touchThemes = touchDialog.getByRole("radiogroup", {
      name: "主题",
      exact: true,
    });
    await expect(touchThemes.getByRole("radio")).toHaveCount(4);
    expect(
      await touchThemes.evaluate(
        (node) => node.scrollWidth <= node.clientWidth,
      ),
    ).toBe(true);
    expect(
      await touchDialog.evaluate(
        (node) => node.scrollWidth <= node.clientWidth,
      ),
    ).toBe(true);
    await touchDialog.screenshot({
      path: testInfo.outputPath("appearance-touch.png"),
    });
  } finally {
    await context.close();
  }
});

test("archived chats query project/sort before paging and restore without activating the chat", async ({
  page,
}, testInfo) => {
  const fixture = await installSettingsFixture(page);
  await page.goto("/?settings=archived-chats");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(
    dialog.getByText("Archived design", { exact: true }),
  ).toBeInViewport();
  await dialog
    .getByRole("button", { name: "归档聊天排序", exact: true })
    .click();
  await page
    .getByRole("menuitemradio", { name: "创建时间", exact: true })
    .click();
  await dialog.getByRole("button", { name: "按项目筛选", exact: true }).click();
  await page
    .getByRole("menuitemradio", { name: "OpenPI", exact: true })
    .click();
  await expect.poll(() => fixture.queries.at(-1)?.get("cwd")).toBe("/fixture");
  expect(fixture.queries.at(-1)?.get("sort")).toBe("created");
  const group = dialog.getByRole("button", {
    name: "OpenPI · 1 条归档聊天",
    exact: true,
  });
  await group.click();
  await expect(
    dialog.getByText("Archived design", { exact: true }),
  ).toHaveCount(0);
  await group.click();
  await dialog.screenshot({
    path: testInfo.outputPath("archived-chats-desktop.png"),
  });
  const restore = dialog.getByRole("button", {
    name: "恢复 Archived design",
    exact: true,
  });
  await restore.click();
  await expect(
    dialog.getByText("暂时无法确认恢复结果，请刷新后重试。", { exact: true }),
  ).toBeVisible();
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(
    dialog.getByText("Archived design", { exact: true }),
  ).toHaveCount(0);
  expect(fixture.posts.at(-1)).toEqual({
    path: "/fixture/archived-design.jsonl",
  });
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "OpenPI", exact: true })
      .getByText("Active chat", { exact: true }),
  ).toBeVisible();
});
