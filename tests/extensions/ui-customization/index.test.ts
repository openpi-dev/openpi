import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  SessionManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import uiCustomization from "../../../extensions/ui-customization/index.ts";
import {
  GIT_INFO_CHANNEL,
  MODEL_INFO_CHANNEL,
} from "../../../extensions/shared/dashboard-state.ts";
import { SETUP_APPLY_CHANNEL } from "../../../extensions/shared/setup-apply.ts";

// The default layout omits cost. Exercise the opt-in segment in isolation.
const agentDir = mkdtempSync(join(tmpdir(), "openpi-footer-"));
const previousDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => {
  if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousDir;
  rmSync(agentDir, { recursive: true, force: true });
});
writeFileSync(
  join(agentDir, "my-pi-setup.json"),
  JSON.stringify({
    ui: {
      footerLines: [["model", "context", "cost", "flex", "git", "pr", "cwd"]],
    },
  }),
);

const identityTheme = {
  fg: (_name: string, text: string) => text,
};

function createHarness(sessionManager?: SessionManager) {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const hooks = new Map<string, (event: unknown, ctx: unknown) => void>();
  let footerFactory:
    | ((
        tui: unknown,
        theme: typeof identityTheme,
        data: unknown,
      ) => {
        render(width: number): string[];
      })
    | undefined;
  let setFooterCount = 0;

  const emit = (channel: string, value: unknown) => {
    for (const listener of listeners.get(channel) ?? []) listener(value);
  };
  const api = {
    events: {
      on: (channel: string, listener: (value: unknown) => void) => {
        const channelListeners = listeners.get(channel) ?? new Set();
        channelListeners.add(listener);
        listeners.set(channel, channelListeners);
        return () => channelListeners.delete(listener);
      },
      emit,
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
      hooks.set(event, handler);
    },
  } as unknown as ExtensionAPI;
  uiCustomization(api);

  const ctx = {
    mode: "tui",
    sessionManager,
    cwd: "/tmp/project",
    ui: {
      setHeader: () => undefined,
      setFooter: (factory: typeof footerFactory) => {
        setFooterCount += 1;
        footerFactory = factory;
      },
      setTitle: () => undefined,
    },
  };
  hooks.get("session_start")?.({}, ctx);

  return {
    emit,
    hooks,
    ctx,
    listenerCount: (channel: string) => listeners.get(channel)?.size ?? 0,
    setFooterCount: () => setFooterCount,
    render: (statuses: ReadonlyMap<string, string> = new Map()) => {
      assert.ok(footerFactory);
      return footerFactory({ requestRender: () => undefined }, identityTheme, {
        getExtensionStatuses: () => statuses,
      }).render(120);
    },
  };
}

test("idle usage refreshes footer spend without another model turn", () => {
  const manager = SessionManager.inMemory();
  const harness = createHarness(manager);
  assert.match(harness.render().join(" "), /\$0\.00/);
  manager.appendUsage("subagent", "fixture", "bad", { input: 1 } as Parameters<
    SessionManager["appendUsage"]
  >[3]);
  assert.match(harness.render().join(" "), /\$0\.00/);
  manager.appendUsage("cache_warm", "fixture", "warm", {
    input: 100,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 101,
    cost: { input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.2 },
  });
  assert.match(harness.render().join(" "), /\$0\.20/);
});

test("marks context occupancy unknown instead of guessing a percentage", () => {
  const harness = createHarness();
  harness.emit(MODEL_INFO_CHANNEL, {
    provider: "seal",
    modelId: "gpt-5.6-sol",
    modelName: "GPT-5.6 Sol",
    thinking: "high",
    contextTokens: null,
    contextWindow: 1_000_000,
    contextPercent: null,
    cachePercent: 82.4,
    cost: 4.03,
    tokensPerSecond: null,
    generating: false,
  });

  const footer = harness.render().join("\n");
  assert.match(footer, /\?%\/1\.0M/);
});

test("always renders operational activity while custom footer is enabled", () => {
  const footer = createHarness()
    .render(new Map([["subagents", "1 running"]]))
    .join("\n");
  assert.match(footer, /1 running/);
});

test("shows the branch but omits changed-file counts", () => {
  const harness = createHarness();
  harness.emit(GIT_INFO_CHANNEL, {
    isRepository: true,
    branch: "main",
    changedFiles: 7,
    pullRequest: null,
  });

  const footer = harness.render().join("\n");
  assert.match(footer, /main/);
  assert.doesNotMatch(footer, /files? changed|7 files/);
});

test("config change event reinstalls footer for the active session", () => {
  const harness = createHarness();
  const before = harness.setFooterCount();
  harness.emit(SETUP_APPLY_CHANNEL, { tasks: [] });
  assert.ok(harness.setFooterCount() > before);
});

test("session_shutdown clears active session so config events do not reinstall", () => {
  const harness = createHarness();
  harness.hooks.get("session_shutdown")?.({}, harness.ctx);
  const before = harness.setFooterCount();
  harness.emit(SETUP_APPLY_CHANNEL, { tasks: [] });
  assert.equal(harness.setFooterCount(), before);
});

test("model and Git subscriptions recover across session lifecycles without duplicates", () => {
  const harness = createHarness();
  assert.equal(harness.listenerCount(MODEL_INFO_CHANNEL), 1);
  assert.equal(harness.listenerCount(GIT_INFO_CHANNEL), 1);

  harness.hooks.get("session_shutdown")?.({}, harness.ctx);
  assert.equal(harness.listenerCount(MODEL_INFO_CHANNEL), 0);
  assert.equal(harness.listenerCount(GIT_INFO_CHANNEL), 0);

  harness.hooks.get("session_start")?.({}, harness.ctx);
  harness.hooks.get("session_start")?.({}, harness.ctx);
  assert.equal(harness.listenerCount(MODEL_INFO_CHANNEL), 1);
  assert.equal(harness.listenerCount(GIT_INFO_CHANNEL), 1);

  harness.emit(MODEL_INFO_CHANNEL, {
    provider: "seal",
    modelId: "gpt-5.6-sol",
    modelName: "GPT-5.6 Sol",
    thinking: "high",
    contextTokens: 250_000,
    contextWindow: 1_000_000,
    contextPercent: 25,
    cachePercent: 82.4,
    cost: 4.03,
    tokensPerSecond: 41,
    generating: false,
  });
  harness.emit(GIT_INFO_CHANNEL, {
    isRepository: true,
    branch: "after-restart",
    changedFiles: 0,
    pullRequest: null,
  });

  const footer = harness.render().join("\n");
  assert.match(footer, /seal\/gpt-5\.6-sol/);
  assert.match(footer, /after-restart/);
});
