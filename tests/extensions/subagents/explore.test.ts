import planMode from "../../../extensions/plan-mode/index.ts";
import {
  AUTHORITY_CHANNEL,
  sessionAuthority,
} from "../../../extensions/shared/execution-authority.ts";
import { sessionChildExecutionAdmission } from "../../../extensions/shared/child-execution-admission.ts";
import { PLAN_MODE_CHANNEL } from "../../../extensions/shared/plan-mode-state.ts";
import { OPENPI_SETUP_EPISODE_CHANNEL } from "../../../extensions/shared/setup-episode-state.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { Effect } from "effect";
import {
  observeDelegatedUsage,
  type DelegatedCharge,
} from "../../../extensions/shared/delegated-usage.ts";
import {
  type AgentSession,
  SessionManager,
  createSyntheticSourceInfo,
} from "@earendil-works/pi-coding-agent";
import {
  runWebCapabilityAction,
  webCapabilitySnapshot,
} from "../../../extensions/shared/web-observer-registry.ts";
import subagents from "../../../extensions/subagents/index.ts";
import type { SpawnTask } from "../../../extensions/subagents/src/domain.ts";
import { parseExplore } from "../../../extensions/subagents/src/explore.ts";
import { __setSubagentTestBackends } from "../../../extensions/subagents/src/runtime.ts";
import { parseSideAction } from "../../../web/protocol/side-conversation.ts";
import { fixture } from "../../support/context-inherit.ts";
import { makeStubBackend } from "../../support/subagents-stub.ts";

test("Explore parses explicit separators and rejects missing or inconsistent paths", () => {
  assert.equal(parseExplore("why").angles.length, 3);
  assert.equal(parseExplore("2 why").count, 2);
  assert.equal(parseExplore("3 why").count, 3);
  assert.deepEqual(parseExplore("why | a | b"), {
    topic: "why",
    count: 2,
    angles: ["a", "b"],
  });
  assert.deepEqual(parseExplore("3 why\n| A | B | C").angles, ["A", "B", "C"]);
  for (const args of [
    "",
    "2",
    "0 x",
    "1 x",
    "4 x",
    "99 x",
    "2 x | a | b | c",
    "x | a",
    "x | a |",
    " | a | b",
  ])
    assert.throws(() => parseExplore(args), /Usage: \/explore/);
});

test("Web accepts only bounded typed side conversation requests", () => {
  const base = { sessionId: "parent", kind: "subagents" };
  const btw = { ...base, action: "spawn-btw", prompt: "why" };
  const explore = { ...base, action: "spawn-explore", topic: "why" };
  assert.deepEqual(parseSideAction({ ...btw, contextual: true }), {
    kind: "subagents",
    action: "spawn-btw",
    prompt: "why",
    contextual: true,
  });
  assert.equal(
    parseSideAction({ ...explore, angles: ["a", "b"] })?.action,
    "spawn-explore",
  );
  for (const body of [
    { ...btw, contextual: "true" },
    { ...btw, contextual: null },
    { ...btw, tools: [] },
    ...[
      { topic: 42 },
      { topic: " " },
      { topic: "x".repeat(12001) },
      { count: "2" },
      { count: 4 },
      { count: 3, angles: ["a", "b"] },
      { angles: ["a", 1] },
      { angles: ["a", " "] },
      { angles: ["a", "x".repeat(1001)] },
      { angles: "ab" },
      { contextual: false },
    ].map((fields) => ({ ...explore, ...fields })),
  ])
    assert.equal(parseSideAction(body), undefined);
});

async function setup(t: test.TestContext, order?: "first" | "last") {
  const f = fixture();
  const tasks: SpawnTask[] = [];
  const stub = makeStubBackend({
    backend: "pi",
    defaultModelLabel: "fixture",
    contextWindow: 32000,
    toolName: "read",
    cadenceMs: 0,
  });
  __setSubagentTestBackends([
    {
      ...stub,
      spawn(task) {
        tasks.push(task);
        return stub.spawn(task);
      },
    },
  ]);
  t.after(async () => {
    await f.emit("session_shutdown");
    __setSubagentTestBackends(undefined);
  });
  if (order) {
    f.pi.events.emit = (channel, data) => f.channels.get(channel)?.(data);
    f.pi.setActiveTools = (names) => {
      f.active.splice(0, f.active.length, ...names);
    };
  }
  if (order === "first") planMode(f.pi);
  subagents(f.pi);
  if (order === "last") planMode(f.pi);
  await f.emit("session_start");
  return {
    ...f,
    tasks,
    command: (args: string) => f.commands.get("explore")!.handler(args, f.ctx),
  };
}

test("CLI refuses absent context and foreign inspection tools, then launches independent copies of one read-only fork", async (t) => {
  const { command, capture, tasks, sources, notices, sessionManager, sent } =
    await setup(t);
  await command("HANG: why");
  assert.match(notices.at(-1)!, /stable/);
  await capture();
  const original = sources[0]!.sourceInfo;
  sources[0]!.sourceInfo = createSyntheticSourceInfo("/foreign.ts", {
    source: "local",
  });
  await command("HANG: why");
  assert.match(notices.at(-1)!, /canonical read-only/);
  assert.equal(tasks.length, 0);
  sources[0]!.sourceInfo = original;
  await command("HANG: why");
  assert.equal(tasks.length, 3, notices.join("\n"));
  const first = tasks[0]!.fork!;
  assert.match(notices.at(-1)!, /started 3\/3.*500 tokens/);
  assert.ok(notices.at(-1)!.includes(first.anchor));
  for (const task of tasks) {
    assert.deepEqual(task.fork, first);
    assert.equal(task.origin, "btw");
    assert.deepEqual(task.tools, ["read"]);
    assert.equal(task.inheritedTools, false);
  }
  first.entries.length = 0;
  assert.ok(tasks[1]!.fork!.entries.length && tasks[2]!.fork!.entries.length);
  const paths = webCapabilitySnapshot(sessionManager).subagents!.items;
  assert.equal(
    new Set(paths.map((path) => path.explorationGroup?.groupId)).size,
    1,
  );
  assert.deepEqual(
    paths.map((path) => path.explorationGroup!.index).sort(),
    [0, 1, 2],
  );
  for (const path of paths) assert.ok(notices.at(-1)!.includes(path.id));
  assert.deepEqual(sent, []);
});

test("Web inherited BTW shares the three slots with Explore and reports each rejected path", async (t) => {
  const { sessionManager, capture, tasks, state } = await setup(t);
  const run = (action: "spawn-btw" | "spawn-explore") =>
    runWebCapabilityAction(
      sessionManager,
      action === "spawn-btw"
        ? { kind: "subagents", action, contextual: true, prompt: "HANG: aside" }
        : { kind: "subagents", action, topic: "HANG: paths" },
    );
  await capture();
  state.trusted = false;
  await assert.rejects(run("spawn-btw"), /untrusted/);
  await assert.rejects(run("spawn-explore"), /untrusted/);
  assert.equal(tasks.length, 0);
  state.trusted = true;
  await run("spawn-btw");
  assert.ok(tasks[0]!.fork);
  assert.deepEqual(tasks[0]!.tools, ["read"]);
  const result = await run("spawn-explore");
  assert.ok(result?.kind === "explore");
  assert.equal(result.started.length, 2);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0]!.error, /Max 3 by-the-way/);
  assert.equal(result.forkEntryId, tasks[0]!.fork!.anchor);
  assert.equal(result.inheritedContextTokens, 500);
});

test("Explore separates options from numeric topics and literal pipes", () => {
  assert.equal(
    parseExplore("-- 2026 migration strategy").topic,
    "2026 migration strategy",
  );
  assert.equal(
    parseExplore("2 -- 2 factor authentication").topic,
    "2 factor authentication",
  );
  assert.deepEqual(parseExplore("compare A \\| B | a \\| b | c"), {
    topic: "compare A | B",
    count: 2,
    angles: ["a | b", "c"],
  });
  assert.throws(() => parseExplore("--count 4 topic"), /Unknown option/);
  assert.throws(() => parseExplore("x".repeat(12001)), /12,000/);
  assert.throws(() => parseExplore("3 a | b | c"), /exactly 3/);
  assert.throws(() => parseExplore("a | b | "), /Angle 2 is empty/);
  assert.throws(
    () => parseExplore("a | b | " + "c".repeat(1001)),
    /Angle 2 exceeds/,
  );
});

test("one shared slot starts one hanging path and rejects the rest immediately, leaving Stop usable", {
  timeout: 5000,
}, async (t) => {
  const f = await setup(t);
  const admission = sessionChildExecutionAdmission(f.sessionManager, {});
  admission.configure({ maxActive: 1 });
  await f.capture();
  const result = await runWebCapabilityAction(f.sessionManager, {
    kind: "subagents",
    action: "spawn-explore",
    topic: "HANG: explore",
  });
  assert.ok(result?.kind === "explore");
  assert.equal(result.started.length, 1);
  assert.equal(result.failed.length, 2);
  for (const failure of result.failed)
    assert.match(failure.error, /shared child execution slot/);
  assert.equal(admission.snapshot().queued, 0);
  assert.equal(admission.snapshot().held, 1);
  await runWebCapabilityAction(f.sessionManager, {
    kind: "subagents",
    action: "cancel-btw",
    id: result.started[0]!.id,
  });
  assert.equal(admission.snapshot().held, 0);
  assert.equal(f.tasks.length, 1);
});

for (const change of [
  "trust",
  "tools",
  "plan",
  "setup",
  "branch",
  "new boundary",
  "source",
]) {
  test(`inherited startup rechecks ${change} after acquiring a shared slot and releases stale leases`, async (t) => {
    const f = await setup(t);
    const admission = sessionChildExecutionAdmission(f.sessionManager, {});
    admission.configure({ maxActive: 1 });
    const lease = await admission.acquire("direct");
    await f.capture();
    const queued = Promise.withResolvers<void>();
    const unsubscribe = admission.subscribe(() => {
      if (admission.snapshot().queued === 1) queued.resolve();
    });
    const pending = runWebCapabilityAction(f.sessionManager, {
      kind: "subagents",
      action: "spawn-btw",
      prompt: "HANG: old",
      contextual: true,
    });
    await queued.promise;
    unsubscribe();
    switch (change) {
      case "trust":
        f.state.trusted = false;
        break;
      case "tools":
        f.active.splice(0, 1);
        break;
      case "source":
        f.sources[0]!.sourceInfo = createSyntheticSourceInfo("/foreign.ts", {
          source: "local",
        });
        break;
      case "plan":
        f.channels.get(PLAN_MODE_CHANNEL)!({ planning: true });
        break;
      case "setup":
        f.channels.get(OPENPI_SETUP_EPISODE_CHANNEL)!({ active: true });
        break;
      case "branch":
        await f.emit("session_tree");
        break;
      case "new boundary":
        await f.capture();
        break;
    }
    lease.release();
    await assert.rejects(pending, /authorization|inspection|canonical/);
    assert.equal(f.tasks.length, 0);
    assert.equal(admission.snapshot().held, 0);
    assert.equal(admission.snapshot().queued, 0);
  });
}

for (const order of ["first", "last"] as const) {
  test(`CLI and Web BTW honor revocation with Plan registered ${order}, including provider loss`, async (t) => {
    const f = await setup(t, order);
    const spawn = (contextual = false) =>
      runWebCapabilityAction(f.sessionManager, {
        kind: "subagents",
        action: "spawn-btw",
        prompt: "HANG: aside",
        contextual,
      });
    const session = sessionAuthority(f.pi.events)!;
    await f.capture();
    await spawn();
    const side = f.tasks[0]!;
    assert.ok(side.tools?.includes("write"));
    side.authority!.authorize();
    await f.commands.get("pause-writes")!.handler("", f.ctx);
    assert.throws(side.authority!.authorize, /revoked/);
    const id = webCapabilitySnapshot(f.sessionManager).subagents!.items[0]!.id;
    await assert.rejects(
      runWebCapabilityAction(f.sessionManager, {
        kind: "subagents",
        action: "send-btw",
        id,
        text: "again",
      }),
      /denied|revoked/,
    );
    await assert.rejects(spawn(), /denied|revoked/);
    await f.commands.get("btw")!.handler("ordinary", f.ctx);
    assert.match(f.notices.at(-1)!, /denied|revoked/);
    assert.equal(f.tasks.length, 1);
    await spawn(true);
    assert.deepEqual(f.tasks[1]!.tools, ["read"]);
    session.resumeWrites();
    assert.throws(side.authority!.authorize, /revoked/);
    f.channels.delete(AUTHORITY_CHANNEL);
    await assert.rejects(spawn(), /authority unavailable/);
    await assert.rejects(
      f.tools
        .get("agent")!
        .execute("orphan", { op: "check" }, undefined, undefined, f.ctx),
      /authority unavailable/,
    );
  });
}

test("standalone BTW accepts writable work until a Plan bridge requires attribution", async (t) => {
  const f = await setup(t);
  const spawn = () =>
    runWebCapabilityAction(f.sessionManager, {
      kind: "subagents",
      action: "spawn-btw",
      prompt: "HANG: aside",
    });
  await spawn();
  f.tasks[0]!.authority!.authorize();
  f.channels.get(PLAN_MODE_CHANNEL)!({ planning: false });
  await assert.rejects(spawn(), /authority unavailable/);
});

test("tree navigation revokes both a running writer and a queued restart", async (t) => {
  const f = await setup(t, "first");
  const admission = sessionChildExecutionAdmission(f.sessionManager, {});
  admission.configure({ maxActive: 1 });
  const spawn = (prompt: string) =>
    runWebCapabilityAction(f.sessionManager, {
      kind: "subagents",
      action: "spawn-btw",
      prompt,
    });
  await spawn("finish");
  await f.aside.promise;
  const id = webCapabilitySnapshot(f.sessionManager).subagents!.items[0]!.id;
  await spawn("HANG: writing");
  const writer = f.tasks[1]!.authority!;
  writer.authorize();
  const queued = Promise.withResolvers<void>();
  const unsubscribe = admission.subscribe(() => {
    if (admission.snapshot().queued === 1) queued.resolve();
  });
  const pending = runWebCapabilityAction(f.sessionManager, {
    kind: "subagents",
    action: "send-btw",
    id,
    text: "restart",
  });
  await queued.promise;
  unsubscribe();
  const running = webCapabilitySnapshot(f.sessionManager).subagents!.items.find(
    (item) => item.id !== id,
  )!;
  const original = f.sessionManager.getLeafId()!;
  f.sessionManager.resetLeaf();
  f.sessionManager.appendMessage({
    role: "user",
    content: "different branch",
    timestamp: 1,
  });
  await f.emit("session_tree");
  assert.throws(writer.authorize, /revoked/);
  assert.equal(writer.signal.aborted, true);
  f.sessionManager.branch(original);
  await f.emit("session_tree");
  await runWebCapabilityAction(f.sessionManager, {
    kind: "subagents",
    action: "cancel-btw",
    id: running.id,
  });
  await assert.rejects(pending, /revoked/);
  assert.equal(admission.snapshot().held, 0);
});

test("shutdown drains an active child's billed abort to the outgoing parent and invalidates its writer", async (t) => {
  const f = fixture();
  const stub = makeStubBackend({
    backend: "pi",
    defaultModelLabel: "fixture",
    contextWindow: 32000,
    toolName: "read",
    cadenceMs: 0,
  });
  Object.assign(f.pi, {
    appendUsage(c: DelegatedCharge) {
      f.sessionManager.appendUsage(
        c.kind,
        c.provider,
        c.model,
        c.usage,
        c.note,
      );
    },
  });
  const usage = {
    input: 5,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 6,
    cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 },
  };
  const charge = { provider: "test", model: "child", usage };
  let writer: SpawnTask["parent"]["writeUsage"];
  __setSubagentTestBackends([
    {
      ...stub,
      spawn(task) {
        writer = task.parent.writeUsage;
        const child = SessionManager.inMemory();
        const observer = observeDelegatedUsage(
          {
            sessionManager: child,
            subscribe: () => () => {},
          } as unknown as AgentSession,
          writer,
        )!;
        return Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              child.appendMessage({
                ...charge,
                role: "assistant",
                api: "openai-responses",
                content: [],
                stopReason: "aborted",
                timestamp: 1,
              });
              observer.close();
            }),
          );
          return yield* stub.spawn(task);
        });
      },
    },
  ]);
  t.after(() => {
    __setSubagentTestBackends(undefined);
  });
  subagents(f.pi);
  await f.emit("session_start");
  await f.capture();
  await f.commands.get("explore")!.handler("2 HANG: why", f.ctx);
  assert.ok(writer, f.notices.join("\n"));
  await f.emit("session_shutdown");
  assert.deepEqual(
    f.sessionManager
      .getEntries()
      .filter((e) => e.type === "usage")
      .map((e) => e.usage.cost.total),
    [0.2, 0.2],
  );
  assert.equal(writer(charge, "late"), "rejected");
});
