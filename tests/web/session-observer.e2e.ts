import { expectPrompt } from "./composer-browser.ts";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, test } from "@playwright/test";
import { Type } from "typebox";
import subagents from "../../extensions/subagents/index.ts";
import planMode from "../../extensions/plan-mode/index.ts";
import { sessionChildExecutionAdmission } from "../../extensions/shared/child-execution-admission.ts";
import { WebHost } from "../../web/host/web-host.ts";
import { PiWebRuntime } from "../../web/runtime/pi-runtime.ts";

function gate() {
  let entered!: () => void;
  let release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      entered = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => entered(),
    release: () => release(),
  };
}

async function observerFixture(live = false) {
  const directory = await mkdtemp(join(tmpdir(), "openpi-observer-browser-"));
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  const gates = [gate(), gate(), gate(), gate()];
  const aborts = { A: 0, B: 0 };
  const makeRuntime = async (
    name: "A" | "B",
    sessionManager?: SessionManager,
  ) => {
    const agentDir = join(directory, `agent-${name}`);
    await mkdir(agentDir, { recursive: true });
    const provider = `observer-fixture-${name}`;
    const faux = fauxProvider({
      api: provider,
      provider,
      models: [{ id: "fixture", name: `Fixture ${name}`, reasoning: false }],
    });
    const holding = (phase: number, label: string) =>
      fauxAssistantMessage(
        [
          { type: "text", text: label },
          fauxToolCall(
            "hold_fixture",
            { phase },
            { id: `hold-${name}-${phase}` },
          ),
        ],
        { stopReason: "toolUse" },
      );
    faux.setResponses(
      name === "A"
        ? [
            holding(0, "A entered the first tool"),
            ...(live ? [fauxAssistantMessage("Revoked turn finished")] : []),
            holding(1, "A entered the second tool"),
            fauxAssistantMessage("A finished"),
            fauxAssistantMessage("A first follow-up finished"),
            fauxAssistantMessage("A second follow-up finished"),
          ]
        : [
            holding(2, "B bootstrap tool is running"),
            fauxAssistantMessage("B bootstrap finished"),
            holding(3, "B consumed its own follow-up"),
            fauxAssistantMessage("B follow-up finished"),
          ],
    );
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey(provider, "fixture-key");
    const settingsManager = SettingsManager.inMemory(undefined, {
      projectTrusted: false,
    });
    const loader = new DefaultResourceLoader({
      cwd: workspace,
      agentDir,
      settingsManager,
      noExtensions: true,
      extensionFactories: live && name === "A" ? [planMode, subagents] : [],
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
    });
    await loader.reload();
    const services = {
      cwd: workspace,
      agentDir,
      settingsManager,
      modelRuntime,
      resourceLoader: loader,
      diagnostics: [],
    };
    const create: CreateAgentSessionRuntimeFactory = async (options) => {
      const created = await createAgentSessionFromServices({
        services,
        sessionManager: options.sessionManager,
        model: faux.getModel(),
        tools:
          live && name === "A"
            ? ["agent", "read", "hold_fixture"]
            : ["read", "hold_fixture"],
        customTools: [
          {
            name: "hold_fixture",
            label: "Hold fixture",
            description: "Wait for the explicit browser test gate",
            parameters: Type.Object({ phase: Type.Number() }),
            async execute(_id, args, signal, onUpdate) {
              if (
                !args ||
                typeof args !== "object" ||
                !("phase" in args) ||
                typeof args.phase !== "number"
              )
                throw new Error("Invalid fixture phase");
              const current = gates[args.phase];
              if (!current) throw new Error("Unknown fixture phase");
              current.enter();
              onUpdate?.({
                content: [
                  { type: "text", text: `Phase ${args.phase} entered` },
                ],
                details: {},
              });
              await Promise.race([
                current.released,
                new Promise<void>((resolve) => {
                  if (signal?.aborted) resolve();
                  else
                    signal?.addEventListener("abort", () => resolve(), {
                      once: true,
                    });
                }),
              ]);
              return {
                content: [{ type: "text", text: "Gate released" }],
                details: {},
              };
            },
          },
        ],
      });
      // Match the Web host's native abort boundary before ModelRuntime auth.
      const nativeStream = created.session.agent.streamFunction;
      created.session.agent.streamFunction = (model, context, options) => {
        options?.signal?.throwIfAborted();
        return nativeStream(model, context, options);
      };
      created.session.setSessionName(`Observer ${name}`);
      const abort = created.session.abort.bind(created.session);
      created.session.abort = async () => {
        aborts[name]++;
        await abort();
      };
      return { ...created, services, diagnostics: [] };
    };
    return createAgentSessionRuntime(create, {
      cwd: workspace,
      agentDir,
      sessionManager:
        sessionManager ??
        SessionManager.create(workspace, join(directory, "sessions")),
    });
  };
  const a = await makeRuntime("A");
  const b = await makeRuntime("B");
  const web = Reflect.construct(PiWebRuntime, [
    b,
    join(directory, "sessions"),
    { timeoutMs: 10000, release: async () => {} },
    { release: async () => {} },
    true,
  ]) as PiWebRuntime;
  const internal = web as unknown as {
    startRuntimeSession(): Promise<void>;
    replaceRuntime(runtime: AgentSessionRuntime): Promise<void>;
  };
  // Reach a real retained-B/current-A state before the browser connects. All
  // later switches and cancellation go through the public authenticated API.
  await internal.startRuntimeSession();
  await web.sendPrompt("Start the B fixture", { commandId: "bootstrap-b" });
  await gates[2]!.entered;
  await internal.replaceRuntime(a);
  const host = new WebHost({ runtime: web });
  await host.start();
  // Idle sessions are disposed when control moves away. Reopening the saved
  // fixture must recreate its native fake provider, not load operator models.
  const runtimeConstructor = PiWebRuntime as unknown as {
    createRuntime: (
      cwd: string,
      manager: SessionManager,
    ) => Promise<{ runtime: AgentSessionRuntime }>;
  };
  const originalCreateRuntime = runtimeConstructor.createRuntime;
  runtimeConstructor.createRuntime = async (_cwd, manager) => {
    const name =
      manager.getSessionId() === a.session.sessionManager.getSessionId()
        ? "A"
        : "B";
    return { runtime: await makeRuntime(name, manager) };
  };
  return {
    host,
    web,
    a,
    b,
    gates,
    aborts,
    async close() {
      runtimeConstructor.createRuntime = originalCreateRuntime;
      for (const item of gates) item.release();
      await host.stop();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("an observer keeps its editable draft, pending messages and native progress, then stops only its Session", async ({
  browser,
}, testInfo) => {
  const fixture = await observerFixture();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: "zh-CN",
  });
  const page = await context.newPage();
  const aId = fixture.a.session.sessionManager.getSessionId();
  const aPath = fixture.a.session.sessionManager.getSessionFile()!;
  const bId = fixture.b.session.sessionManager.getSessionId();
  const bPath = fixture.b.session.sessionManager.getSessionFile()!;
  const token = new URLSearchParams(
    new URL(fixture.host.url).hash.slice(1),
  ).get("token")!;
  const headers = { Authorization: `Bearer ${token}` };
  try {
    await page.goto(fixture.host.origin);
    const sidebarA = page
      .locator(".session-sidebar .workspace-tree > .workspace-group .session")
      .filter({ hasText: "Observer A" });
    const sidebarB = page
      .locator(".session-sidebar .workspace-tree > .workspace-group .session")
      .filter({ hasText: "Observer B" });
    await expect(sidebarA).toHaveAttribute(
      "aria-label",
      `Observer A · ${aPath}`,
    );
    await expect(sidebarA.locator(".session-state-running")).toHaveCount(0);
    await expect(sidebarB).toHaveAttribute(
      "aria-label",
      `Observer B · ${bPath} · 执行中`,
    );
    await expect(sidebarB.locator(".session-state-running")).toBeVisible();
    const input = page.getByRole("textbox", { name: "描述任务" });
    await input.fill("Run observer A");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await fixture.gates[0]!.entered;
    await expect(
      page
        .locator(".conversation")
        .getByText("Run observer A", { exact: true }),
    ).toHaveCount(1);
    const original = fixture.web.getActiveTurn()!;
    const pendingText = "shared pending message";
    for (let index = 0; index < 2; index++) {
      await expectPrompt(input, "");
      await input.fill(pendingText);
      if (index === 0) {
        await expect(
          page.getByRole("button", { name: "停止当前轮次", exact: true }),
        ).toBeVisible();
        await page.getByRole("button", { name: "发送", exact: true }).click();
      } else {
        await input.press("Enter");
      }
      await expectPrompt(input, "");
    }
    const conversation = page.locator(".conversation");
    const queue = page.getByRole("region", { name: "2 条消息正在排队" });
    await queue
      .getByRole("button", { name: "2 条消息正在排队", exact: true })
      .click();
    const ownPending = queue
      .getByRole("listitem")
      .filter({ hasText: pendingText });
    await expect(ownPending).toHaveCount(2);
    await expect(sidebarA).toHaveAttribute(
      "aria-label",
      `Observer A · ${aPath} · 执行中 · 2 条消息正在排队`,
    );
    await expect(sidebarA.locator(".session-queue")).toHaveText("2");
    await expect(sidebarB.locator(".session-queue")).toHaveCount(0);
    await expect(
      conversation.getByText(pendingText, { exact: true }),
    ).toHaveCount(0);
    await expect(
      conversation.getByText("2 条消息正在排队", { exact: true }),
    ).toBeVisible();
    const toolbar = page.locator(".composer-toolbar");
    const hint = page.locator(".composer-hint");
    await expect(hint).toHaveAttribute("data-visible", "false");
    await page.reload();
    await queue
      .getByRole("button", { name: "2 条消息正在排队", exact: true })
      .click();
    await expect(ownPending).toHaveCount(2);
    await page.setViewportSize({ width: 390, height: 740 });
    const statusStrip = page.locator(".composer-status-strip");
    await expect(statusStrip).toBeInViewport();
    await expect(
      queue.getByRole("button", { name: "2 条消息正在排队", exact: true }),
    ).toBeInViewport();
    await expect(ownPending.first()).toBeInViewport();
    await expect(ownPending.last()).toBeInViewport();
    const queueBounds = await statusStrip.boundingBox();
    const dockBounds = await page.locator(".composer-dock").boundingBox();
    const composerBounds = await page.locator(".composer").boundingBox();
    expect(
      queueBounds &&
        dockBounds &&
        composerBounds &&
        queueBounds.y >= dockBounds.y &&
        queueBounds.y + queueBounds.height <= composerBounds.y,
    ).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("queued-messages-mobile.png"),
    });
    await page.getByRole("button", { name: "打开侧边栏", exact: true }).click();
    await expect
      .poll(
        async () => (await page.locator(".session-sidebar").boundingBox())?.x,
      )
      .toBe(0);
    await expect(sidebarA.locator(".session-state-running")).toBeVisible();
    await expect(sidebarA.locator(".session-queue")).toBeVisible();
    const titleBounds = await sidebarA.locator(".session-title").boundingBox();
    const statusBounds = await sidebarA
      .locator(".session-status")
      .boundingBox();
    expect(
      titleBounds &&
        statusBounds &&
        titleBounds.x + titleBounds.width <= statusBounds.x,
    ).toBe(true);
    expect(
      await sidebarA.evaluate(
        (button) => button.scrollWidth <= button.clientWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("session-status-mobile-sidebar.png"),
    });
    await page.getByRole("button", { name: "收起侧边栏", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 1000 });
    const timer = conversation.getByRole("timer");
    await expect(timer).toBeVisible();
    const beforeTimer = await timer.innerText();
    const switched = await context.request.post(
      `${fixture.host.origin}/api/sessions/select`,
      { headers, data: { path: bPath } },
    );
    expect(switched.ok()).toBe(true);
    expect(fixture.web.sessionManager.getSessionId()).toBe(bId);
    const activate = page.getByRole("button", {
      name: "切换到此会话",
      exact: true,
    });
    await expect(activate).toBeVisible();
    await expect(input).toBeEnabled();
    await expect(sidebarA).toHaveAttribute(
      "aria-label",
      `Observer A · ${aPath} · 执行中 · 2 条消息正在排队`,
    );
    await expect(sidebarB).toHaveAttribute(
      "aria-label",
      `Observer B · ${bPath} · 执行中`,
    );
    await expect(toolbar).toBeVisible();
    await expect(hint).toHaveAttribute("data-visible", "false");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Observer A",
    );
    const bPrompt = await context.request.post(
      `${fixture.host.origin}/api/prompt`,
      {
        headers,
        data: {
          sessionId: bId,
          sessionPath: bPath,
          commandId: "b-other-client-follow-up",
          content: pendingText,
        },
      },
    );
    expect(bPrompt.status()).toBe(202);
    fixture.gates[2]!.release();
    await fixture.gates[3]!.entered;
    fixture.gates[0]!.release();
    await fixture.gates[1]!.entered;
    await expect(
      conversation.getByText("A entered the second tool", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("B consumed its own follow-up", { exact: true }),
    ).toHaveCount(0);
    await expect(ownPending).toHaveCount(2);
    await expect(
      conversation.getByText("2 条消息正在排队", { exact: true }),
    ).toBeVisible();
    await expect(timer).not.toHaveText(beforeTimer);
    await expect(toolbar).toBeVisible();
    await expect(hint).toHaveAttribute("data-visible", "false");
    expect(
      fixture.web
        .getSessionExecution(aId, aPath)
        .liveTools.map((tool) => tool.call.id),
    ).toContain("hold-A-1");
    expect(fixture.web.getSessionExecution(aId, aPath).pendingFollowUps).toBe(
      2,
    );
    await page.screenshot({
      path: testInfo.outputPath("readonly-session-A-progress.png"),
    });
    await activate.click();
    await expect(activate).toHaveCount(0);
    await expect(input).toBeEnabled();
    await expect(toolbar).toBeVisible();
    await expect(hint).toHaveAttribute("data-visible", "false");
    await expect(queue).toBeVisible();
    expect(fixture.web.getActiveTurn()).toMatchObject({
      sessionId: aId,
      commandId: original.commandId,
      epoch: original.epoch,
    });
    const stopRequest = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/api/turns/cancel" &&
        request.method() === "POST",
    );
    await page
      .getByRole("button", { name: "停止当前轮次", exact: true })
      .click();
    expect((await stopRequest).postDataJSON()).toMatchObject({
      sessionId: aId,
      commandId: original.commandId,
      epoch: original.epoch,
    });
    await expect.poll(() => fixture.a.session.isIdle).toBe(true);
    expect(fixture.web.getSessionExecution(aId, aPath).lastTurn).toMatchObject({
      commandId: original.commandId,
      outcome: "cancelled",
    });
    expect(fixture.aborts.A).toBe(1);
    expect(fixture.aborts.B).toBe(0);
    expect(fixture.b.session.isStreaming).toBe(true);
    await expect(
      page.getByRole("button", { name: "停止当前轮次", exact: true }),
    ).toHaveCount(0);
    await expect(timer).toHaveCount(0);
    // Pi keeps unconsumed follow-ups after abort; stopping must not present
    // those messages as executed or silently discard the user's queue.
    expect(fixture.a.session.getFollowUpMessages()).toEqual([
      pendingText,
      pendingText,
    ]);
    await expect(ownPending).toHaveCount(2);
    await expect(sidebarA.locator(".session-state-running")).toHaveCount(0);
    await expect(sidebarA.locator(".session-queue")).toHaveText("2");
    await expect(sidebarA).toHaveAttribute(
      "aria-label",
      `Observer A · ${aPath} · 2 条消息正在排队`,
    );
    await expect(
      conversation
        .locator(".message-row.user .message-body")
        .filter({ hasText: pendingText }),
    ).toHaveCount(0);
    await queue.getByRole("button", { name: "取消排队", exact: true }).click();
    await expect
      .poll(() => fixture.a.session.getFollowUpMessages().length)
      .toBe(0);
    await expect(queue).toHaveCount(0);
    await expect(sidebarA.locator(".session-status")).toHaveCount(0);
    await expect(sidebarA).toHaveAttribute(
      "aria-label",
      `Observer A · ${aPath}`,
    );
    await expect(sidebarB.locator(".session-state-running")).toBeVisible();
    await expect(
      conversation
        .locator(".message-row.user .message-body")
        .filter({ hasText: pendingText }),
    ).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath("observer-A-stopped-B-still-running.png"),
    });
    const selectedB = await context.request.post(
      `${fixture.host.origin}/api/sessions/select`,
      { headers, data: { path: bPath } },
    );
    expect(selectedB.ok()).toBe(true);
    await expect(activate).toBeVisible();
    await expect(input).toBeEnabled();
    await input.fill("Continue observer A directly");
    const resumedPrompt = page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/api/prompt" &&
        request.method() === "POST",
    );
    await page.getByRole("button", { name: "发送", exact: true }).click();
    expect((await resumedPrompt).postDataJSON()).toMatchObject({
      sessionId: aId,
      sessionPath: aPath,
      content: "Continue observer A directly",
    });
    expect((await (await resumedPrompt).response())?.status()).toBe(202);
    await expectPrompt(input, "");
    await expect(activate).toHaveCount(0);
    await expect(
      conversation.getByText("Continue observer A directly", { exact: true }),
    ).toHaveCount(1);
    expect(fixture.aborts.B).toBe(0);
    expect(fixture.b.session.isStreaming).toBe(true);
    await page.screenshot({
      path: testInfo.outputPath("observer-A-send-reactivates-own-session.png"),
    });
  } finally {
    await context.close();
    await fixture.close();
  }
});

test("live write authority converges across tabs, reload and background-only settlement", async ({
  context,
  page,
}) => {
  const fixture = await observerFixture(true);
  const other = await context.newPage();
  const send = async (text: string) => {
    await page.getByRole("textbox", { name: "描述任务" }).fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
  };
  const pause = page.getByRole("button", { name: "暂停写入", exact: true });
  const resume = other.getByRole("button", { name: "恢复写入", exact: true });
  try {
    await page.goto(fixture.host.origin);
    expect(fixture.web.getExecutionAuthority()).toBeDefined();
    await send("Start a controlled write");
    await fixture.gates[0]!.entered;
    await other.goto(fixture.host.origin);
    await expect(
      other.getByRole("button", { name: "暂停写入", exact: true }),
    ).toBeEnabled();
    const initial = fixture.web.getExecutionAuthority()!;
    expect(initial.counts.running).toBe(1);
    await pause.click();
    await expect(resume).toBeEnabled();
    expect(fixture.aborts.A).toBe(0);
    await other.reload();
    await expect(resume).toBeEnabled();
    await expect.poll(() => fixture.web.isIdle()).toBe(true);
    // Hold a real tab's Resume until another operator has resumed and paused again.
    const held = gate();
    await other.route(
      "**/api/execution-authority",
      async (route) => {
        held.enter();
        await held.released;
        await route.continue();
      },
      { times: 1 },
    );
    const stale = other.waitForResponse((response) =>
      response.url().endsWith("/api/execution-authority"),
    );
    await resume.click();
    await held.entered;
    await page.getByRole("button", { name: "恢复写入", exact: true }).click();
    await expect(page.locator(".composer .execution-control")).toHaveCount(0);
    await send("Fresh turn");
    await fixture.gates[1]!.entered;
    const lease = await sessionChildExecutionAdmission(
      fixture.a.session.sessionManager,
      {},
    ).acquire("direct");
    lease.classify("writer");
    fixture.gates[1]!.release();
    await expect.poll(() => fixture.web.isIdle()).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(pause).toBeInViewport();
    await pause.click();
    await expect(
      page.getByRole("button", { name: "恢复写入", exact: true }),
    ).toBeEnabled();
    held.release();
    expect((await stale).status()).toBe(409);
    await expect(resume).toBeEnabled();
    await page.getByRole("button", { name: "写入权限详情" }).click();
    const receipt = page.locator(".execution-receipt:visible");
    await expect(receipt).toBeInViewport();
    await expect(
      receipt.getByRole("button", { name: "查看工作区更改" }),
    ).toBeInViewport();
    await expect(receipt).toContainText("正在等待受跟踪的执行结束");
    lease.release();
    await expect(receipt).toContainText("受跟踪的写入已结束");
    await page.keyboard.press("Escape");
    await expect(receipt).toHaveCount(0);
    await resume.click();
    await expect(page.locator(".composer .execution-control")).toHaveCount(0);
  } finally {
    await other.close();
    await fixture.close();
  }
});
