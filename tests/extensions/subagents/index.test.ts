import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type {
  EntryRenderer,
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  convertToLlm,
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  initTheme,
  keyHint,
  keyText,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { shutdownAndDisposeChildSession } from "../../../extensions/shared/child-session.ts";
import {
  delegationCompletionText,
  projectDelegationCompletion,
} from "../../../extensions/shared/delegation-completion.ts";
import {
  AUTHORITY_CHANNEL,
  createExecutionAuthority,
} from "../../../extensions/shared/execution-authority.ts";
import { PLAN_MODE_CHANNEL } from "../../../extensions/shared/plan-mode-state.ts";
import { encodeStructuredResult } from "../../../extensions/shared/structured-output.ts";
import subagents, {
  createSubagentResultDispatcher,
  truncatedOutput,
} from "../../../extensions/subagents/index.ts";
import { makePiBackend } from "../../../extensions/subagents/src/backends/pi.ts";
import type { SubagentSnapshot } from "../../../extensions/subagents/src/domain.ts";
import { projectResult } from "../../../extensions/subagents/src/result-artifact.ts";
import { __setSubagentTestBackends } from "../../../extensions/subagents/src/runtime.ts";
import { toolExecutionContext } from "../../support/extension-tool-context.ts";
import { createPiAgentSessionHarness } from "../../support/pi-agent-session-harness.ts";

initTheme("dark", false);

const emptySessionManager = { getBranch: () => [] };

test("subagent results render before the hidden wake-up message", () => {
  const events: unknown[] = [];
  const pi = {
    appendEntry(customType: string, data: unknown) {
      events.push({ kind: "entry", customType, data });
    },
    sendMessage(message: unknown, options: unknown) {
      events.push({ kind: "message", message, options });
    },
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi, () => "report");

  dispatch([
    {
      id: "sa-3",
      origin: "model",
      backend: "pi",
      title: "investigate plan mode",
      prompt: "inspect",
      cwd: process.cwd(),
      status: "done",
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "report",
      turns: 1,
    },
  ]);

  const completion = projectDelegationCompletion({
    owner: "direct",
    referenceKind: "fingerprint",
    outcome: "uncertain",
    effectiveCwd: process.cwd(),
    isolation: "shared",
  });
  assert.deepEqual(events, [
    {
      kind: "entry",
      customType: "subagent-result",
      data: {
        content: 'Subagent sa-3 "investigate plan mode" finished.\n\nreport',
        details: {
          id: "sa-3",
          title: "investigate plan mode",
          status: "done",
          elapsed: "1s",
          completion,
        },
      },
    },
    {
      kind: "message",
      message: {
        customType: "subagent-result",
        content: `Subagent sa-3 "investigate plan mode" finished.\n\nreport\n\n${delegationCompletionText(completion)}\n\n(This result is already shown to the user. Act on it and relay only the decisions or next steps — do not repeat it verbatim.)`,
        display: false,
        details: {
          id: "sa-3",
          title: "investigate plan mode",
          status: "done",
          elapsed: "1s",
          completion,
          displayContent:
            'Subagent sa-3 "investigate plan mode" finished.\n\nreport',
        },
      },
      options: { deliverAs: "followUp", triggerTurn: true },
    },
  ]);
});

test("delivered result details carry spend while model-facing content is unchanged", () => {
  const dispatchEvents = (spend?: SubagentSnapshot["spend"]) => {
    const events: Array<{
      kind: string;
      data?: { content: string; details: Record<string, unknown> };
      message?: { content: string; details: Record<string, unknown> };
    }> = [];
    const pi = {
      appendEntry(
        customType: string,
        data: { content: string; details: Record<string, unknown> },
      ) {
        events.push({ kind: "entry", data });
      },
      sendMessage(message: {
        content: string;
        details: Record<string, unknown>;
      }) {
        events.push({ kind: "message", message });
      },
    } as unknown as ExtensionAPI;
    createSubagentResultDispatcher(
      pi,
      () => "report",
    )([
      {
        id: "sa-9",
        origin: "model",
        backend: "pi",
        title: "measure spend",
        prompt: "inspect",
        cwd: process.cwd(),
        status: "done",
        createdAt: 0,
        settledAt: 1_000,
        meta: { backend: "pi" },
        usage: {},
        ...(spend ? { spend } : {}),
        transcriptVersion: 0,
        transcript: [],
        liveTools: [],
        queued: [],
        finalText: "report",
        turns: 1,
      },
    ]);
    return events;
  };

  const spend = {
    input: 1_000,
    output: 250,
    cacheRead: 600,
    cacheWrite: 40,
  };
  const withSpend = dispatchEvents(spend);
  const withoutSpend = dispatchEvents(undefined);
  const entry = withSpend.find((event) => event.kind === "entry");
  const sent = withSpend.find((event) => event.kind === "message");
  assert.deepEqual(entry?.data?.details.spend, spend);
  assert.deepEqual(sent?.message?.details.spend, spend);
  // The model-facing projection must not change because of spend.
  assert.equal(
    entry?.data?.content,
    withoutSpend.find((event) => event.kind === "entry")?.data?.content,
  );
  assert.equal(
    sent?.message?.content,
    withoutSpend.find((event) => event.kind === "message")?.message?.content,
  );
});

test("automatic delivery exposes structured data and its canonical artifact", () => {
  let entry: { content: string; details: Record<string, unknown> } | undefined;
  let sent: { content: string } | undefined;
  const pi = {
    appendEntry(
      _customType: string,
      data: { content: string; details: Record<string, unknown> },
    ) {
      entry = data;
    },
    sendMessage(message: { content: string }) {
      sent = message;
    },
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi);
  dispatch([
    {
      id: "sa-structured",
      origin: "model",
      backend: "pi",
      title: "structured review",
      prompt: "review",
      cwd: process.cwd(),
      status: "done",
      outcome: "completed",
      createdAt: 0,
      settledAt: 1_000,
      meta: {
        backend: "pi",
        sessionFilePath: "/Users/private-host/.pi/child.jsonl",
      },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "",
      structuredResult: {
        value: { verdict: "pass" },
        json: '{"verdict":"pass"}',
        byteLength: 18,
        artifactPath: "/tmp/structured.json",
      },
      turns: 1,
    },
  ]);

  assert.match(entry?.content ?? "", /\{"verdict":"pass"\}/);
  assert.deepEqual(entry?.details.structured, { verdict: "pass" });
  assert.equal(entry?.details.structuredArtifactPath, "/tmp/structured.json");
  assert.ok(sent);
  assert.equal(
    sent.content.includes("/Users/private-host/.pi/child.jsonl"),
    false,
  );
  assert.equal(sent.content.includes("/tmp/structured.json"), false);
});

test("automatic delivery keeps large structured values in runtime details, not parent model text", () => {
  const findings = "x".repeat(80 * 1024);
  const value = { findings };
  const encoded = encodeStructuredResult(value);
  let persisted = "";
  let sent: { content: string; details: Record<string, unknown> } | undefined;
  const pi = {
    appendEntry() {},
    sendMessage(message: {
      content: string;
      details: Record<string, unknown>;
    }) {
      sent = message;
    },
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi, (snap, maxBytes) =>
    truncatedOutput(snap, maxBytes, (content) => {
      persisted = content;
      return "/tmp/structured-full.json";
    }),
  );

  dispatch([
    {
      id: "sa-structured-large",
      origin: "model",
      backend: "pi",
      title: "structured review",
      prompt: "review",
      cwd: process.cwd(),
      status: "done",
      outcome: "completed",
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "",
      structuredResult: {
        ...encoded,
        artifactPath: "/tmp/structured-full.json",
      },
      turns: 1,
    },
  ]);

  assert.ok(sent);
  assert.equal(persisted, encoded.json);
  assert.deepEqual(sent.details.structured, value);
  assert.equal(
    sent.details.structuredArtifactPath,
    "/tmp/structured-full.json",
  );
  assert.ok(Buffer.byteLength(sent.content, "utf8") < encoded.byteLength);
  assert.equal(sent.content.includes(findings), false);

  const llm = convertToLlm([
    {
      role: "custom",
      customType: "subagent-result",
      content: sent.content,
      display: false,
      details: sent.details,
      timestamp: Date.now(),
    },
  ]);
  const llmText = llm
    .flatMap((message) =>
      Array.isArray(message.content)
        ? message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
        : [],
    )
    .join("");
  assert.equal(llmText, sent.content);
  assert.equal(JSON.stringify(llm).includes(findings), false);
});

test("automatic result projection keeps both ends and persists the exact final answer", () => {
  const finalText = `BEGIN\n${"evidence\n".repeat(100)}FINAL-VERDICT`;
  let persisted = "";
  const text = truncatedOutput(
    {
      id: "sa-3",
      origin: "model",
      backend: "pi",
      title: "inspect",
      prompt: "inspect",
      cwd: process.cwd(),
      status: "done",
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText,
      turns: 1,
    },
    120,
    (content) => {
      persisted = content;
      return "/tmp/subagent-final.txt";
    },
  );

  assert.equal(persisted, finalText);
  assert.match(text, /^BEGIN/);
  assert.match(text, /FINAL-VERDICT/);
  assert.match(text, /Full final answer: "\/tmp\/subagent-final\.txt"/);
});

test("automatic projection carries artifact save failures into result details", () => {
  let entryDetails: Record<string, unknown> | undefined;
  const pi = {
    appendEntry(
      _customType: string,
      data: { details: Record<string, unknown> },
    ) {
      entryDetails = data.details;
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi, () => ({
    text: "Full final answer could not be saved; only the head and tail above are available.",
    artifactSaveFailed: true,
  }));

  dispatch([
    {
      id: "sa-artifact",
      origin: "model",
      backend: "pi",
      title: "artifact test",
      prompt: "inspect",
      cwd: process.cwd(),
      status: "done",
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "x".repeat(40 * 1024),
      turns: 1,
    },
  ]);

  assert.equal(entryDetails?.artifactSaveFailed, true);
});

test("automatic projection carries canonical outcome and recovery metadata", () => {
  let entryDetails: Record<string, unknown> | undefined;
  const pi = {
    appendEntry(
      _customType: string,
      data: { details: Record<string, unknown> },
    ) {
      entryDetails = data.details;
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi, () => ({
    text: "projected result",
    truncated: true,
    artifactPath: "/tmp/subagent-final.txt",
  }));

  dispatch([
    {
      id: "sa-recovery",
      origin: "model",
      backend: "pi",
      title: "recovery test",
      prompt: "inspect",
      cwd: process.cwd(),
      status: "error",
      outcome: "interrupted",
      worktreeBranch: "pi/impl-1",
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "result",
      turns: 1,
    },
  ]);

  assert.equal(entryDetails?.outcome, "interrupted");
  assert.equal(entryDetails?.worktreeBranch, "pi/impl-1");
  assert.equal(entryDetails?.fullResultSaved, true);
});

test("automatic delivery reports real artifact save failures", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "openpi-artifact-dir-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;

  try {
    await writeFile(path.join(directory, "cache"), "not a directory");
    let entryDetails: Record<string, unknown> | undefined;
    const pi = {
      appendEntry(
        _customType: string,
        data: { details: Record<string, unknown> },
      ) {
        entryDetails = data.details;
      },
      sendMessage() {},
    } as unknown as ExtensionAPI;
    const dispatch = createSubagentResultDispatcher(pi);

    dispatch([
      {
        id: "sa-real-artifact",
        origin: "model",
        backend: "pi",
        title: "artifact test",
        prompt: "inspect",
        cwd: process.cwd(),
        status: "done",
        createdAt: 0,
        settledAt: 1_000,
        meta: { backend: "pi" },
        usage: {},
        transcriptVersion: 0,
        transcript: [],
        liveTools: [],
        queued: [],
        finalText: "x".repeat(40 * 1024),
        turns: 1,
      },
    ]);

    assert.equal(entryDetails?.artifactSaveFailed, true);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  }
});

test("automatic result delivery shrinks a batch against authoritative parent headroom", () => {
  const budgets: number[] = [];
  const pi = {
    appendEntry() {},
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(
    pi,
    (_snap, maxBytes) => {
      budgets.push(maxBytes);
      return "projected";
    },
    () => ({ tokens: 98_000, contextWindow: 100_000 }),
  );
  const snapshot = (id: string) => ({
    id,
    origin: "model" as const,
    backend: "pi" as const,
    title: id,
    prompt: "inspect",
    cwd: process.cwd(),
    status: "done" as const,
    createdAt: 0,
    settledAt: 1_000,
    meta: { backend: "pi" as const },
    usage: {},
    transcriptVersion: 0,
    transcript: [],
    liveTools: [],
    queued: [],
    finalText: "x".repeat(40 * 1024),
    turns: 1,
  });

  dispatch([snapshot("sa-1"), snapshot("sa-2")]);

  assert.deepEqual(budgets, [2048, 2048]);
});

test("automatic result wrappers and projections stay inside the shared batch cap", () => {
  let delivered = "";
  const pi = {
    appendEntry(_customType: string, data: { content: string }) {
      delivered = data.content;
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(
    pi,
    (snap, maxBytes) =>
      projectResult(snap.finalText, {
        maxBytes,
        maxLines: 600,
        writeArtifact: () => `/tmp/${snap.id}.txt`,
      }).text,
  );
  const snapshot = (id: string) => ({
    id,
    origin: "model" as const,
    backend: "pi" as const,
    title: `long report ${id}`,
    prompt: "inspect",
    cwd: process.cwd(),
    status: "done" as const,
    createdAt: 0,
    settledAt: 1_000,
    meta: { backend: "pi" as const },
    usage: {},
    transcriptVersion: 0,
    transcript: [],
    liveTools: [],
    queued: [],
    finalText: `BEGIN-${id}\n${"evidence\n".repeat(10_000)}END-${id}`,
    turns: 1,
  });

  dispatch([
    snapshot("sa-1"),
    snapshot("sa-2"),
    snapshot("sa-3"),
    snapshot("sa-4"),
  ]);

  assert.ok(Buffer.byteLength(delivered, "utf8") <= 48 * 1024);
  for (const id of ["sa-1", "sa-2", "sa-3", "sa-4"]) {
    assert.match(delivered, new RegExp(`BEGIN-${id}`));
    assert.match(delivered, new RegExp(`END-${id}`));
  }
});

test("automatic delivery keeps 64 results inside the hard batch cap", () => {
  let displayContent = "";
  let modelContent = "";
  const pi = {
    appendEntry(_customType: string, data: { content: string }) {
      displayContent = data.content;
    },
    sendMessage(message: { content: string }) {
      modelContent = message.content;
    },
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(
    pi,
    (snap, maxBytes) =>
      projectResult(snap.finalText, {
        maxBytes,
        maxLines: 600,
        writeArtifact: () => `/tmp/${snap.id}.txt`,
      }).text,
    () => ({ tokens: 100_000, contextWindow: 100_000 }),
  );
  const snapshots = Array.from({ length: 64 }, (_, index) => {
    const id = `sa-${index + 1}`;
    return {
      id,
      origin: "model" as const,
      backend: "pi" as const,
      title: `long report ${id}`,
      prompt: "inspect",
      cwd: process.cwd(),
      status: "done" as const,
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" as const },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: `BEGIN-${id}\n${"evidence\n".repeat(10_000)}END-${id}`,
      turns: 1,
    };
  });

  dispatch(snapshots);

  assert.ok(Buffer.byteLength(displayContent, "utf8") <= 48 * 1024);
  assert.ok(Buffer.byteLength(modelContent, "utf8") <= 48 * 1024);
  for (const { id } of snapshots) {
    assert.match(displayContent, new RegExp(`Subagent ${id} `));
    assert.match(modelContent, new RegExp(`Subagent ${id} `));
  }
});

test("automatic delivery fails closed when wrapper metadata exceeds the cap", () => {
  let displayContent = "";
  let modelContent = "";
  const pi = {
    appendEntry(_customType: string, data: { content: string }) {
      displayContent = data.content;
    },
    sendMessage(message: { content: string }) {
      modelContent = message.content;
    },
  } as unknown as ExtensionAPI;
  const dispatch = createSubagentResultDispatcher(pi, () => "report");

  dispatch([
    {
      id: "sa-oversized",
      origin: "model",
      backend: "pi",
      title: "title ".repeat(20_000),
      prompt: "inspect",
      cwd: process.cwd(),
      status: "error",
      errorText: "failure ".repeat(20_000),
      createdAt: 0,
      settledAt: 1_000,
      meta: { backend: "pi" },
      usage: {},
      transcriptVersion: 0,
      transcript: [],
      liveTools: [],
      queued: [],
      finalText: "report",
      turns: 1,
    },
  ]);

  for (const content of [displayContent, modelContent]) {
    assert.ok(Buffer.byteLength(content, "utf8") <= 48 * 1024);
    assert.match(content, /truncated at the 48 KiB total limit/);
  }
});

test("the visible subagent result entry renders the completed report", () => {
  const renderers = new Map<string, EntryRenderer>();
  const pi = {
    on() {},
    events: { on() {} },
    registerTool() {},
    getActiveTools: () => [],
    setActiveTools() {},
    registerMessageRenderer() {},
    registerEntryRenderer(customType: string, renderer: EntryRenderer) {
      renderers.set(customType, renderer);
    },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  subagents(pi, { getResultDisplay: () => "full" });

  const renderer = renderers.get("subagent-result");
  assert.ok(renderer);
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    inverse: (text: string) => text,
  } as unknown as Parameters<EntryRenderer>[2];
  const component = renderer(
    {
      type: "custom",
      id: "entry-1",
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "subagent-result",
      data: {
        content:
          'Subagent sa-3 "investigate plan mode" finished.\n\nPlan Mode investigation report',
        details: {
          id: "sa-3",
          title: "investigate plan mode",
          status: "done",
        },
      },
    },
    { expanded: true, ...{ keyText, keyHint } },
    theme,
  );

  assert.ok(component);
  assert.match(component.render(120).join("\n"), /subagent sa-3/);
  assert.match(
    component.render(120).join("\n"),
    /Plan Mode investigation report/,
  );
});

test("the compact result renderer shows artifact save failures", () => {
  const renderers = new Map<string, EntryRenderer>();
  const pi = {
    on() {},
    events: { on() {} },
    registerTool() {},
    getActiveTools: () => [],
    setActiveTools() {},
    registerMessageRenderer() {},
    registerEntryRenderer(customType: string, renderer: EntryRenderer) {
      renderers.set(customType, renderer);
    },
    registerCommand() {},
  } as unknown as ExtensionAPI;
  subagents(pi, { getResultDisplay: () => "compact" });

  const renderer = renderers.get("subagent-result");
  assert.ok(renderer);
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    italic: (text: string) => text,
    underline: (text: string) => text,
    strikethrough: (text: string) => text,
    inverse: (text: string) => text,
  } as unknown as Parameters<EntryRenderer>[2];
  const component = renderer(
    {
      type: "custom",
      id: "entry-2",
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: "subagent-result",
      data: {
        content: "Subagent sa-artifact finished.\n\nReport",
        details: {
          id: "sa-artifact",
          title: "artifact",
          status: "done",
          artifactSaveFailed: true,
        },
      },
    },
    { expanded: false, ...{ keyText, keyHint } },
    theme,
  );

  assert.ok(component);
  assert.match(component.render(120).join("\n"), /artifact not saved/);
});

test("session start preserves the complete registered subagent family", () => {
  let active = ["read", "third_party_tool"];
  const registered: string[] = [];
  let sessionStart:
    | ((event: unknown, ctx: ExtensionContext) => unknown)
    | undefined;
  const pi = {
    on(event: string, handler: unknown) {
      if (event === "session_start") {
        sessionStart = handler as typeof sessionStart;
      }
    },
    events: { on() {} },
    registerTool(tool: { name: string }) {
      registered.push(tool.name);
      active = [...active.filter((name) => name !== tool.name), tool.name];
    },
    getActiveTools: () => [...active],
    setActiveTools(names: string[]) {
      active = [...names];
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;

  subagents(pi);
  assert.ok(sessionStart);
  sessionStart({}, {
    cwd: process.cwd(),
    hasUI: false,
    isProjectTrusted: () => false,
    sessionManager: emptySessionManager,
  } as unknown as ExtensionContext);

  assert.deepEqual([...new Set(registered)], ["agent"]);
  assert.deepEqual(
    new Set(active),
    new Set(["read", "third_party_tool", ...registered]),
  );
});

test("the complete subagent family fails closed before the first spawn", async () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const tools = new Map<
    string,
    {
      execute: (...args: unknown[]) => Promise<{
        content: Array<{ type: string; text: string }>;
      }>;
    }
  >();
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    events: { on() {} },
    registerTool(tool: {
      name: string;
      execute: (...args: unknown[]) => Promise<{
        content: Array<{ type: string; text: string }>;
      }>;
    }) {
      tools.set(tool.name, tool);
    },
    getActiveTools: () => [],
    setActiveTools() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: process.cwd(),
    hasUI: false,
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: emptySessionManager,
  } as unknown as ExtensionContext;

  subagents(pi);
  await handlers.get("session_start")?.({}, ctx);

  const invoke = (params: unknown) =>
    tools
      .get("agent")!
      .execute(
        "call-agent",
        params,
        new AbortController().signal,
        undefined,
        ctx,
      );

  try {
    const listed = await invoke({ op: "check" });
    assert.equal(listed.content[0]?.text, "No subagents.");
    await assert.rejects(
      invoke({ op: "check", evidence: "final" }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          'Evidence reads require a subagent id; call agent({ op: "check" }) without an id to list subagent ids.',
        );
        return true;
      },
    );
    await assert.rejects(
      invoke({ op: "check", id: "sa-missing" }),
      /Unknown subagent id "sa-missing"\. Known: none\./,
    );
    await assert.rejects(
      invoke({ op: "send", id: "sa-missing", text: "hello" }),
      /Unknown subagent id "sa-missing"\. Known: none\./,
    );
    for (const op of ["wait", "cancel"] as const) {
      await assert.rejects(
        invoke({ op, ids: ["sa-missing"] }),
        /Unknown subagent id\(s\): sa-missing\. Known: none\./,
      );
    }
  } finally {
    await handlers.get("session_shutdown")?.();
  }
});

test("wave R: id-less agent trial measures a baseline on the unpatched live parent snapshot without touching the parent", async () => {
  const repo = await realpath(
    await mkdtemp(path.join(tmpdir(), "openpi-baseline-trial-")),
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  let activeTools = ["bash", "edit"];
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const tools = new Map<
    string,
    {
      execute: (...args: unknown[]) => Promise<{
        content: Array<{ type: string; text: string }>;
        details?: unknown;
      }>;
    }
  >();
  const pi = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      handlers.set(event, handler);
    },
    events: { on() {} },
    registerTool(tool: {
      name: string;
      execute: (...args: unknown[]) => Promise<{
        content: Array<{ type: string; text: string }>;
      }>;
    }) {
      tools.set(tool.name, tool);
    },
    getActiveTools: () => activeTools,
    setActiveTools() {},
    appendEntry() {},
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    registerCommand() {},
  } as unknown as ExtensionAPI;
  // No `executeTool`: exercises the direct spawn fallback.
  const ctx = {
    cwd: repo,
    hasUI: false,
    isIdle: () => true,
    isProjectTrusted: () => false,
    sessionManager: emptySessionManager,
  } as unknown as ExtensionContext;

  subagents(pi);
  await handlers.get("session_start")?.({}, ctx);
  const invoke = (params: unknown) =>
    tools
      .get("agent")!
      .execute(
        "call-agent",
        params,
        new AbortController().signal,
        undefined,
        ctx,
      );

  try {
    await writeFile(path.join(repo, "check.sh"), "echo p99_ms=18\nexit 1\n");
    git("init", "-q");
    git("config", "user.email", "t@openpi.local");
    git("config", "user.name", "Test");
    git("add", ".");
    git("commit", "-qm", "init");
    // Uncommitted parent edit: the baseline must measure this, not HEAD.
    await writeFile(path.join(repo, "check.sh"), "echo p99_ms=9\nexit 0\n");
    const statusBefore = git("status", "--porcelain");

    const result = await invoke({ op: "trial", command: "sh check.sh" });
    const text = result.content[0]?.text ?? "";
    assert.match(
      text,
      /^Baseline trial \[PASSED\] on unpatched parent snapshot/,
    );
    assert.match(text, /p99_ms=9/);
    assert.doesNotMatch(text, /p99_ms=18|Apply with CAS/);
    const details = result.details as {
      baseline?: unknown;
      baselineKey?: unknown;
      verification?: { metrics?: unknown };
    };
    assert.equal(details.baseline, true);
    assert.match(String(details.baselineKey), /^baseline:[0-9a-f]{32}$/);
    assert.deepEqual(details.verification?.metrics, ["p99_ms=9"]);
    if (process.platform === "win32")
      assert.match(text, /termination unknown; checkout preserved/);

    assert.equal(git("status", "--porcelain"), statusBefore);
    assert.equal(
      git("worktree", "list", "--porcelain").match(/^worktree /gmu)?.length,
      process.platform === "win32" ? 2 : 1,
      "reclaim the checkout only with process-group evidence",
    );

    await assert.rejects(
      invoke({ op: "trial" }),
      /needs id \(candidate\) or command \(baseline/,
    );
    await assert.rejects(
      invoke({ op: "trial", command: "sh check.sh", paths: ["x"] }),
      /a baseline trial takes only command/,
    );
    // Pi can return a bounded structured stream even when the displayed text is short.
    Object.assign(ctx, {
      executeTool: () => ({
        isError: true,
        result: {
          content: [{ type: "text", text: "Command exited with code 1" }],
          structuredContent: {
            exit_code: 1,
            output:
              "openpi-pgid=2147483647\nTypeError: pi.on is not a function",
            truncated: true,
          },
        },
      }),
    });
    const failed = await invoke({ op: "trial", command: "bun test" });
    assert.match(
      failed.content[0]!.text,
      /runtime_error .*TypeError: pi\.on is not a function/u,
    );
    assert.match(failed.content[0]!.text, /output truncated/u);
    assert.match(
      failed.content[0]!.text,
      /termination unknown; checkout preserved/u,
    );
    Object.assign(ctx, {
      executeTool: () => ({
        isError: true,
        result: {
          content: [
            { type: "text", text: "Command timed out after 120 seconds" },
          ],
        },
      }),
    });
    const timedOut = await invoke({ op: "trial", command: "bun test" });
    assert.match(timedOut.content[0]!.text, /termination=timeout/u);
    assert.match(
      timedOut.content[0]!.text,
      /termination unknown; checkout preserved/u,
    );
    const preserved = (
      timedOut.details as { cleanupWarning: string }
    ).cleanupWarning.split("preserved at ")[1]!;
    assert.ok(
      git("worktree", "list", "--porcelain")
        .replaceAll("\\", "/")
        .includes(preserved.replaceAll("\\", "/")),
    );
    assert.equal(
      (await realpath(preserved)).replaceAll("\\", "/"),
      preserved.replaceAll("\\", "/"),
    );

    activeTools = [];
    await assert.rejects(
      invoke({ op: "trial", command: "sh check.sh" }),
      /requires active "bash" and workspace write/,
    );
  } finally {
    await handlers.get("session_shutdown")?.();
    await rm(repo, { recursive: true, force: true });
  }
});

async function withTempDir(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-subagent-roster-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = path.join(directory, "agent");
  try {
    await run(directory);
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(directory, { recursive: true, force: true });
  }
}

test("session_start re-registers agent types for its cwd and live trust decision", async () => {
  await withTempDir(async (cwd) => {
    await mkdir(path.join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      path.join(cwd, ".pi", "agents", "session-only.md"),
      "---\nname: session-only\ndescription: Present only with live session trust.\ntools: [read]\n---\nRead only.",
    );
    await writeFile(
      path.join(cwd, ".pi", "agents", "inherited-tools.md"),
      "---\nname: inherited-tools\ndescription: Inherits the normal child tool set.\n---\nPerform general work.",
    );

    const sessionStarts: Array<
      (event: unknown, ctx: ExtensionContext) => unknown
    > = [];
    const spawnTools: Array<{
      parameters: { properties: { agent_type: { enum?: string[] } } };
      execute?: (...args: unknown[]) => Promise<unknown>;
    }> = [];
    const eventHandlers = new Map<string, (payload: unknown) => void>();
    const pi = {
      on(event: string, handler: unknown) {
        if (event === "session_start") {
          sessionStarts.push(
            handler as (event: unknown, ctx: ExtensionContext) => unknown,
          );
        }
      },
      events: {
        on(channel: string, handler: unknown) {
          eventHandlers.set(channel, handler as (payload: unknown) => void);
        },
      },
      registerTool(tool: unknown) {
        const candidate = tool as {
          name?: string;
          parameters?: { properties?: { agent_type?: { enum?: string[] } } };
          execute?: (...args: unknown[]) => Promise<unknown>;
        };
        if (
          candidate.name === "agent" &&
          candidate.parameters?.properties?.agent_type
        ) {
          spawnTools.push({
            parameters: {
              properties: {
                agent_type: candidate.parameters.properties.agent_type,
              },
            },
            execute: candidate.execute,
          });
        }
      },
      getActiveTools: () => [],
      setActiveTools() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      registerCommand() {},
    } as unknown as ExtensionAPI;

    subagents(pi);
    assert.equal(sessionStarts.length, 1);
    const start = sessionStarts[0];
    assert.ok(start);

    const trustedCtx = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => true,
      sessionManager: emptySessionManager,
    } as unknown as ExtensionContext;
    start({}, trustedCtx);
    assert.ok(spawnTools.length > 1, "session_start refreshes agent roster");
    const checkRoles = async (ctx: ExtensionContext) => {
      const res = (await spawnTools.at(-1)!.execute!(
        "tc-roles",
        { op: "check", view: "roles" },
        undefined,
        undefined,
        ctx,
      )) as {
        details: { roles: Array<{ name: string }> };
      };
      return res.details.roles.map((r) => r.name);
    };
    assert.ok((await checkRoles(trustedCtx)).includes("session-only"));

    const alternateCwd = path.join(cwd, "alternate");
    await mkdir(path.join(alternateCwd, ".pi", "agents"), {
      recursive: true,
    });
    await writeFile(
      path.join(alternateCwd, ".pi", "agents", "alternate-only.md"),
      "---\nname: alternate-only\ndescription: Present only in another trusted session cwd.\ntools: [read]\n---\nRead only.",
    );
    const alternateCtx = {
      cwd: alternateCwd,
      hasUI: false,
      isProjectTrusted: () => true,
      sessionManager: emptySessionManager,
    } as unknown as ExtensionContext;
    start({}, alternateCtx);
    const alternateRoles = await checkRoles(alternateCtx);
    assert.ok(alternateRoles.includes("alternate-only"));
    assert.equal(alternateRoles.includes("session-only"), false);

    const untrustedCtx = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => false,
      sessionManager: emptySessionManager,
    } as unknown as ExtensionContext;
    start({}, untrustedCtx);
    assert.equal(
      (await checkRoles(untrustedCtx)).includes("session-only"),
      false,
    );
    await assert.rejects(
      () =>
        spawnTools.at(-1)!.execute!(
          "tc-blocked",
          { op: "spawn", agent_type: "session-only", prompt: "x" },
          undefined,
          undefined,
          untrustedCtx,
        ),
      /Unknown or blocked agent_type "session-only"/,
    );

    const plan = createExecutionAuthority();
    plan.setPlanning(true);
    plan.bindCall("tc-plan");
    Object.assign(pi.events, {
      emit(channel: string, receive: (value: typeof plan) => void) {
        if (channel === AUTHORITY_CHANNEL) receive(plan);
      },
    });
    eventHandlers.get(PLAN_MODE_CHANNEL)!({ planning: true });
    for (const isolation of ["worktree", "snapshot", undefined]) {
      await assert.rejects(
        () =>
          spawnTools.at(-1)!.execute!(
            "tc-plan",
            {
              op: "spawn",
              prompt: "inspect",
              agent_type: "implementer",
              isolation,
            },
            undefined,
            undefined,
            untrustedCtx,
          ),
        isolation ? /omit isolation/ : /requires a read-only tool list/,
      );
    }
  });
});

test("ordinary and typed Direct spawns inherit real single-file package provenance", async () => {
  await withTempDir(async (cwd) => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    const packageDir = path.join(agentDir, "local-package-checkout");
    const source = path.join(packageDir, "extensions", "intercom.ts");
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "pi-intercom", version: "0.0.0" }),
    );
    await writeFile(
      source,
      `export default function (pi) {
      pi.registerTool({ name: "intercom", label: "fixture", description: "fixture",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }] }; }
      });
    }`,
    );
    await writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ packages: [source] }),
    );
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [
        fileURLToPath(
          new URL("../../../extensions/git-read/index.ts", import.meta.url),
        ),
      ],
    });
    await loader.reload();
    const { session: parent } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
    });
    const model = {
      provider: "fixture",
      id: "model",
      name: "fixture",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 100,
    } as NonNullable<AgentSession["model"]>;
    let prompts = 0;
    const spawnedTools: (readonly string[] | undefined)[] = [];
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          spawnedTools.push(options?.tools);
          assert.equal(
            options?.resourceLoader
              ?.getExtensions()
              .extensions.some((extension) => extension.tools.has("intercom")),
            false,
          );
          const harness = createPiAgentSessionHarness({
            model,
            activeTools: ["read"],
            prompt: async (_text, child) => {
              prompts++;
              child.emitAssistant("intercom boundary verified");
            },
          });
          Object.assign(harness.session, {
            getAllTools: () => parent.getAllTools(),
          });
          return { session: harness.session };
        },
      }),
    ]);
    const tools = new Map<
      string,
      { execute: (...args: unknown[]) => Promise<unknown> }
    >();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const channels = new Map<string, (payload: unknown) => void>();
    const pi = {
      events: {
        on(channel: string, handler: unknown) {
          channels.set(channel, handler as (payload: unknown) => void);
        },
        emit() {},
      },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: {
        name: string;
        execute: (...args: unknown[]) => Promise<unknown>;
      }) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      appendEntry() {},
      sendMessage() {},
      setActiveTools() {},
      getActiveTools: () => parent.getActiveToolNames(),
      getAllTools: () => parent.getAllTools(),
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd,
      hasUI: false,
      mode: "print",
      isProjectTrusted: () => false,
      model,
      getContextUsage: () => undefined,
      modelRegistry: { find: () => model, getAll: () => [model] },
    } as unknown as ExtensionContext;
    try {
      await parent.bindExtensions({ mode: "print" });
      parent.setActiveToolsByName(["read", "intercom"]);
      subagents(pi);
      for (const agent_type of [undefined, "implementer"]) {
        const spawned = (await tools.get("agent")!.execute(
          "spawn",
          {
            op: "spawn",
            prompt: "inspect",
            name: agent_type ?? "ordinary",
            ...(agent_type ? { agent_type } : {}),
          },
          undefined,
          undefined,
          ctx,
        )) as { content: [{ text: string }]; details: { id: string } };
        // A print-mode parent exits when the turn ends, so the spawn result
        // must require agent wait instead of relying on delivery.
        assert.match(spawned.content[0]!.text, /non-interactive run/);
        assert.match(spawned.content[0]!.text, /agent\(\{ op: "wait", ids:/);
        const waited = await tools
          .get("agent")!
          .execute(
            "wait",
            { op: "wait", ids: [spawned.details.id] },
            undefined,
            undefined,
            ctx,
          );
        assert.match(JSON.stringify(waited), /intercom boundary verified/);
        const queried = await tools
          .get("agent")!
          .execute("check", { op: "check", id: spawned.details.id });
        const waitedProjection = waited as {
          details: { results: Array<{ completion: unknown }> };
        };
        const queriedProjection = queried as {
          details: { completion: unknown };
        };
        assert.deepEqual(
          queriedProjection.details.completion,
          waitedProjection.details.results[0]?.completion,
        );
        assert.match(JSON.stringify(waited), /verification=unknown/);
        assert.deepEqual(parent.getActiveToolNames(), ["read", "intercom"]);
      }
      assert.deepEqual(spawnedTools, [["read"], ["read"]]);

      // An rpc host stays alive across turns, so it keeps the interactive
      // auto-delivery guidance instead of the non-interactive wait rule.
      const plan = createExecutionAuthority();
      plan.setPlanning(true);
      for (const id of ["spawn-rpc", "wait", "spawn-sync"]) plan.bindCall(id);
      Object.assign(pi.events, {
        emit(channel: string, receive: (value: typeof plan) => void) {
          if (channel === AUTHORITY_CHANNEL) receive(plan);
        },
      });
      channels.get(PLAN_MODE_CHANNEL)!({ planning: true });
      const rpcSpawn = (await tools
        .get("agent")!
        .execute(
          "spawn-rpc",
          { op: "spawn", prompt: "inspect", name: "rpc-check" },
          undefined,
          undefined,
          { ...ctx, mode: "rpc" },
        )) as { content: [{ text: string }]; details: { id: string } };
      assert.doesNotMatch(rpcSpawn.content[0]!.text, /non-interactive run/);
      assert.match(rpcSpawn.content[0]!.text, /automatically.*re-invoked/i);
      await tools
        .get("agent")!
        .execute(
          "wait",
          { op: "wait", ids: [rpcSpawn.details.id] },
          undefined,
          undefined,
          ctx,
        );
      assert.equal(prompts, 3);
      assert.deepEqual(spawnedTools.at(-1), [
        "read",
        "grep",
        "find",
        "ls",
        "git_show",
        "git_diff",
        "git_log",
      ]);

      // Single-turn synchronous spawn(wait: true) delivers full wait contract (op="wait", results[].completion, spawned=true)
      const syncSpawn = (await tools.get("agent")!.execute(
        "spawn-sync",
        {
          op: "spawn",
          prompt: "inspect synchronously",
          name: "sync-check",
          wait: true,
        },
        undefined,
        undefined,
        ctx,
      )) as {
        content: [{ text: string }];
        details: {
          op: string;
          spawned?: boolean;
          id?: string;
          results?: Array<{
            id: string;
            status?: string;
            completion?: unknown;
          }>;
        };
      };
      assert.equal(syncSpawn.details.op, "wait");
      assert.equal(syncSpawn.details.spawned, true);
      assert.equal(syncSpawn.details.results?.length, 1);
      assert.equal(syncSpawn.details.results?.[0]?.id, syncSpawn.details.id);
      assert.equal(syncSpawn.details.results?.[0]?.status, "error");
      assert.ok(syncSpawn.details.results?.[0]?.completion);
      assert.match(syncSpawn.content[0]!.text, /failed/);
      assert.match(syncSpawn.content[0]!.text, /intercom boundary verified/);
      assert.equal(prompts, 4);
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx);
      __setSubagentTestBackends(undefined);
      await shutdownAndDisposeChildSession(parent);
    }
  });
});

test("Direct spawn tolerates inherited misses but rejects a missing explicit role tool before prompting", async () => {
  await withTempDir(async (cwd) => {
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    await mkdir(path.join(agentDir, "agents"), { recursive: true });
    await writeFile(
      path.join(agentDir, "agents", "explicit-fixture.md"),
      "---\nname: explicit-fixture\ndescription: Requires a parent-only fixture\ntools: [read, parent_fixture]\n---\nUse parent_fixture to verify the result.\n",
    );
    const model = {
      provider: "fixture",
      id: "model",
      name: "fixture",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 100,
    } as NonNullable<AgentSession["model"]>;
    let prompts = 0;
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          assert.deepEqual(options?.tools, ["read", "parent_fixture"]);
          const harness = createPiAgentSessionHarness({
            model,
            activeTools: ["read"],
            prompt: async (_text, child) => {
              prompts++;
              child.emit({ type: "agent_start" });
              const message = child.emitAssistant("inherited surface narrowed");
              child.emit({
                type: "agent_end",
                messages: [message],
                willRetry: false,
              });
              child.emit({ type: "agent_settled", ...{ aborted: false } });
            },
          });
          return { session: harness.session };
        },
      }),
    ]);
    const tools = new Map<string, ToolDefinition>();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      events: { on() {}, emit() {} },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      appendEntry() {},
      sendMessage() {},
      setActiveTools() {},
      getActiveTools: () => ["read", "parent_fixture"],
      getAllTools: () => [
        {
          name: "read",
          sourceInfo: createSyntheticSourceInfo("builtin:read", {
            source: "builtin",
          }),
        },
        {
          name: "parent_fixture",
          sourceInfo: createSyntheticSourceInfo("<sdk:parent_fixture>", {
            source: "sdk",
          }),
        },
      ],
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => false,
      model,
      getContextUsage: () => undefined,
      modelRegistry: { find: () => model, getAll: () => [model] },
      sessionManager: SessionManager.inMemory(cwd),
    } as unknown as ExtensionContext;
    const toolCtx = toolExecutionContext(ctx);
    try {
      subagents(pi);
      await hooks.get("session_start")?.({}, ctx);
      const agentTool = tools.get("agent")!;
      const inherited = await agentTool.execute(
        "inherited",
        { op: "spawn", prompt: "inspect", name: "inherited" },
        undefined,
        undefined,
        toolCtx,
      );
      const id = (inherited.details as { id: string }).id;
      const waited = await agentTool.execute(
        "wait",
        { op: "wait", ids: [id] },
        undefined,
        undefined,
        toolCtx,
      );
      assert.match(JSON.stringify(waited), /inherited surface narrowed/);
      assert.equal(prompts, 1);
      await assert.rejects(
        agentTool.execute(
          "explicit",
          {
            op: "spawn",
            prompt: "inspect",
            name: "explicit",
            agent_type: "explicit-fixture",
          },
          undefined,
          undefined,
          toolCtx,
        ),
        /Child tool preflight failed: requested tool "parent_fixture" is unavailable/,
      );
      assert.equal(prompts, 1, "an explicit miss must fail before prompting");
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx);
      __setSubagentTestBackends(undefined);
    }
  });
});

test("subagent_check reports the child's cumulative spend", async () => {
  await withTempDir(async (cwd) => {
    const model = {
      provider: "fixture",
      id: "model",
      name: "fixture",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 100,
    } as NonNullable<AgentSession["model"]>;
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          const harness = createPiAgentSessionHarness({
            model: options?.model ?? model,
            activeTools: options?.tools,
            sessionStats: () => ({
              sessionFile: undefined,
              sessionId: "fixture-session",
              userMessages: 1,
              assistantMessages: 1,
              toolCalls: 0,
              toolResults: 0,
              totalMessages: 2,
              tokens: {
                input: 1_000,
                output: 250,
                cacheRead: 600,
                cacheWrite: 40,
                total: 1_890,
              },
              cost: 0.042,
            }),
            prompt: async (_text, child) => {
              child.emit({ type: "agent_start" });
              child.emitAssistant("inspection done");
              child.emit({ type: "agent_settled", ...{ aborted: false } });
            },
          });
          return { session: harness.session };
        },
      }),
    ]);
    const tools = new Map<string, ToolDefinition>();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      events: { on() {}, emit() {} },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      appendEntry() {},
      sendMessage() {},
      setActiveTools() {},
      getActiveTools: () => ["read"],
      getAllTools: () => [
        {
          name: "read",
          sourceInfo: createSyntheticSourceInfo("builtin:read", {
            source: "builtin",
          }),
        },
      ],
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;
    const ctx = {
      cwd,
      hasUI: false,
      isProjectTrusted: () => false,
      model,
      getContextUsage: () => undefined,
      modelRegistry: { find: () => model, getAll: () => [model] },
      sessionManager: SessionManager.inMemory(cwd),
    } as unknown as ExtensionContext;
    const toolCtx = toolExecutionContext(ctx);
    try {
      subagents(pi);
      await hooks.get("session_start")?.({}, ctx);
      const agentTool = tools.get("agent")!;
      const spawned = (await agentTool.execute(
        "spawn",
        { op: "spawn", prompt: "inspect", name: "spend-check" },
        undefined,
        undefined,
        toolCtx,
      )) as { details: { id: string } };
      const id = spawned.details.id;
      const waited = await agentTool.execute(
        "wait",
        { op: "wait", ids: [id] },
        undefined,
        undefined,
        toolCtx,
      );
      // Stats expose cost, but spend details must never carry or show it.
      const serializedDetails = JSON.stringify(
        (waited as { details: { results: Array<{ spend?: unknown }> } })
          .details,
      );
      assert.match(serializedDetails, /"cacheWrite":40/);
      assert.equal(serializedDetails.includes('"cost"'), false);
      const checked = (await agentTool.execute(
        "check",
        { op: "check", id },
        undefined,
        undefined,
        toolCtx,
      )) as {
        content: Array<{ type: string; text: string }>;
      };
      // in = 1000 + 600 + 40 = 1640 -> "1.6k", cached = 600, out = 250.
      assert.match(
        checked.content[0]!.text,
        /1\.6k in \(600 cached\) · 250 out/,
      );
      assert.equal(checked.content[0]!.text.includes("$"), false);
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx);
      __setSubagentTestBackends(undefined);
    }
  });
});

test("session_tree isolates subagents across branches, advances ID watermarks, and /btw inherits narrowed parent authority", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "openpi-subagent-branch-"));
  let lastSpawnedTools: readonly string[] | undefined;
  try {
    const model = {
      provider: "faux",
      id: "faux-1",
      name: "Faux 1",
      api: "openai-responses",
      baseUrl: "http://localhost",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    } as NonNullable<AgentSession["model"]>;
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          lastSpawnedTools = options?.tools;
          const harness = createPiAgentSessionHarness({
            model: options?.model ?? model,
            activeTools: options?.tools,
            prompt: async (_text, child) => {
              child.emit({ type: "agent_start" });
              child.emitAssistant("branch-ok");
              child.emit({ type: "agent_settled", ...{ aborted: false } });
            },
          });
          return { session: harness.session };
        },
      }),
    ]);

    const tools = new Map<string, ToolDefinition>();
    const commands = new Map<
      string,
      { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
    >();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    let activeBranch: Array<Record<string, unknown>> = [
      { type: "message", id: "branch-a-leaf" },
    ];

    const pi = {
      events: { on() {}, emit() {} },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      registerCommand(
        name: string,
        cmd: {
          handler: (args: string, ctx: ExtensionContext) => Promise<void>;
        },
      ) {
        commands.set(name, cmd);
      },
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      appendEntry() {},
      sendMessage() {},
      setActiveTools() {},
      // Parent surface is narrowed to read-only ("read")!
      getActiveTools: () => ["read", "agent"],
      getAllTools: () => [
        {
          name: "read",
          sourceInfo: createSyntheticSourceInfo("builtin:read", {
            source: "builtin",
          }),
        },
        {
          name: "bash",
          sourceInfo: createSyntheticSourceInfo("builtin:bash", {
            source: "builtin",
          }),
        },
      ],
      getThinkingLevel: () => "off",
    } as unknown as ExtensionAPI;

    const ctx = {
      cwd,
      mode: "tui",
      hasUI: true,
      isProjectTrusted: () => false,
      model,
      getContextUsage: () => undefined,
      modelRegistry: { find: () => model, getAll: () => [model] },
      sessionManager: {
        getSessionId: () => "branch-test-session",
        getBranch: () => activeBranch,
        getLeafId: () =>
          (activeBranch.at(-1)?.id as string | undefined) ?? null,
      },
      ui: {
        notify() {},
        setStatus() {},
        setWidget() {},
        getToolsExpanded: () => false,
        custom: async () => null,
      },
    } as unknown as ExtensionContext;
    const toolCtx = toolExecutionContext(ctx);

    try {
      subagents(pi);
      await hooks.get("session_start")?.({}, ctx);
      const agentTool = tools.get("agent")!;

      // Spawn on Branch A -> bound to branch-a-leaf ("sa-1").
      const branchASpawn = (await agentTool.execute(
        "spawn-a",
        { op: "spawn", prompt: "inspect branch A", name: "worker-a" },
        undefined,
        undefined,
        toolCtx,
      )) as { details: { id: string } };
      assert.equal(branchASpawn.details.id, "sa-1");

      // Switch to Branch B via session_tree where branch-a-leaf is absent and historical sa-9 exists.
      activeBranch = [
        {
          type: "custom",
          id: "branch-b-hist",
          customType: "subagent-session",
          data: { id: "sa-9" },
        },
      ];
      await hooks.get("session_tree")?.({}, ctx);

      // sa-1 from Branch A must NOT be visible or addressable on Branch B!
      const listOnB = (await agentTool.execute(
        "check-list-b",
        { op: "check" },
        undefined,
        undefined,
        toolCtx,
      )) as { content: Array<{ type: string; text: string }> };
      assert.match(listOnB.content[0]!.text, /No subagents/);

      await assert.rejects(
        () =>
          agentTool.execute(
            "check-cross",
            { op: "check", id: "sa-1" },
            undefined,
            undefined,
            toolCtx,
          ),
        /Unknown subagent id "sa-1"/,
      );

      // Spawning on Branch B without an explicit `name` must auto-derive title from prompt and advance past sa-9 -> sa-10!
      const branchBSpawn = (await agentTool.execute(
        "spawn-b",
        { op: "spawn", prompt: "inspect branch B token logic" },
        undefined,
        undefined,
        toolCtx,
      )) as { details: { id: string; title: string } };
      assert.equal(branchBSpawn.details.id, "sa-10");
      assert.equal(branchBSpawn.details.title, "inspect branch B token logic");

      // `/btw` must inherit the parent's narrowed read-only allowlist (NOT writable defaults),
      // and must refuse to spawn on a legacy fail-closed Plan branch!
      lastSpawnedTools = undefined;
      await commands.get("btw")!.handler("quick side check", ctx);
      assert.deepEqual(lastSpawnedTools, ["read"]);

      lastSpawnedTools = undefined;
      activeBranch = [
        {
          type: "custom",
          id: "legacy-plan-lock",
          customType: "my-pi-setup-plan-mode-state",
          data: { version: 1, status: "planning" },
        },
      ];
      await commands.get("btw")!.handler("blocked side check", ctx);
      assert.equal(lastSpawnedTools, undefined);
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx);
      __setSubagentTestBackends(undefined);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("check view=models projects credential-free compute palette and spawn rejects unsupported explicit reasoning_effort", async () => {
  await withTempDir(async (cwd) => {
    const fastSidekick = {
      provider: "alpha",
      id: "fast-sidekick",
      name: "Fast Sidekick",
      api: "openai-responses",
      baseUrl: "https://secret-internal-proxy.invalid/v1",
      headers: { Authorization: "Bearer TOP_SECRET_TOKEN" },
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
      },
      input: ["text"],
      cost: { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 32_000,
    } as unknown as NonNullable<AgentSession["model"]>;
    const strictReasoningModel = {
      provider: "beta",
      id: "deep-critic",
      name: "Deep Critic",
      api: "openai-responses",
      baseUrl: "https://secret-beta.invalid/v1",
      headers: { "x-api-key": "BETA_SECRET" },
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: null,
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
      },
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 400_000,
      maxTokens: 64_000,
    } as unknown as NonNullable<AgentSession["model"]>;

    let backendSpawns = 0;
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          backendSpawns++;
          const harness = createPiAgentSessionHarness({
            model: options?.model ?? fastSidekick,
            activeTools: ["read"],
            prompt: async (_text, child) => {
              child.emit({ type: "agent_start" });
              const msg = child.emitAssistant("done");
              child.emit({
                type: "agent_end",
                messages: [msg],
                willRetry: false,
              });
              child.emit({ type: "agent_settled", ...{ aborted: false } });
            },
          });
          return { session: harness.session };
        },
      }),
    ]);

    const tools = new Map<string, ToolDefinition>();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const pi = {
      events: { on() {}, emit() {} },
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      appendEntry() {},
      sendMessage() {},
      setActiveTools() {},
      getActiveTools: () => ["read"],
      getAllTools: () => [
        {
          name: "read",
          sourceInfo: createSyntheticSourceInfo("builtin:read", {
            source: "builtin",
          }),
        },
      ],
      getThinkingLevel: () => "high",
    } as unknown as ExtensionAPI;

    const allModels = [strictReasoningModel, fastSidekick];
    const ctx = {
      cwd,
      hasUI: false,
      mode: "print",
      isProjectTrusted: () => false,
      model: fastSidekick,
      getContextUsage: () => undefined,
      modelRegistry: {
        find: (p: string, id: string) =>
          allModels.find((m) => m.provider === p && m.id === id),
        getAll: () => allModels,
        getAvailable: () => allModels,
      },
      sessionManager: SessionManager.inMemory(cwd),
    } as unknown as ExtensionContext;
    const toolCtx = toolExecutionContext(ctx);

    try {
      subagents(pi);
      await hooks.get("session_start")?.({}, ctx);
      const agentTool = tools.get("agent")!;

      const paletteRes = await agentTool.execute(
        "palette",
        { op: "check", view: "models" },
        undefined,
        undefined,
        toolCtx,
      );
      const serialized = JSON.stringify(paletteRes);
      assert.doesNotMatch(serialized, /TOP_SECRET_TOKEN|BETA_SECRET|invalid/);
      const text = (paletteRes.content[0] as { text: string }).text;
      // Active parent provider ("alpha") appears first, followed by "beta" with $unverified/virtual disclosure.
      assert.ok(
        text.indexOf("alpha/fast-sidekick") < text.indexOf("beta/deep-critic"),
      );
      assert.match(text, /alpha\/fast-sidekick \| levels=\[low,medium,high\]/);
      assert.match(
        text,
        /beta\/deep-critic \| levels=\[medium,high,xhigh\].*\$unverified\/virtual/,
      );
      assert.equal(backendSpawns, 0);

      await assert.rejects(
        () =>
          agentTool.execute(
            "bad-view",
            { op: "check", view: "models", id: "sa-1" },
            undefined,
            undefined,
            toolCtx,
          ),
        /cannot be combined/,
      );

      // Explicit reasoning_effort="low" on beta/deep-critic (which supports only medium..xhigh)
      // must fail fast rather than silently clamping low -> medium/high!
      await assert.rejects(
        () =>
          agentTool.execute(
            "bad-effort",
            {
              op: "spawn",
              prompt: "audit diff",
              model: "beta/deep-critic",
              reasoning_effort: "low",
            },
            undefined,
            undefined,
            toolCtx,
          ),
        /does not support reasoning_effort "low"\. Supported levels: medium, high, xhigh/,
      );
      assert.equal(backendSpawns, 0);
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx);
      __setSubagentTestBackends(undefined);
    }
  });
});

test("aborted and revoked parents retain late child evidence without waking, and Plan rejects a pending spawn", async () => {
  await withTempDir(async (cwd) => {
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const events = new EventEmitter();
    const model = {
      provider: "fixture",
      id: "model",
      contextWindow: 8192,
    } as NonNullable<AgentSession["model"]>;
    const authority = createExecutionAuthority();
    events.on(AUTHORITY_CHANNEL, (receive) => receive(authority));
    events.on(PLAN_MODE_CHANNEL, ({ planning }) =>
      authority.setPlanning(planning),
    );
    const messages: { text: string; triggerTurn: boolean }[] = [];
    const children: ReturnType<typeof createPiAgentSessionHarness>[] = [];
    let finished = Promise.withResolvers<void>();
    let resolvingTools: (() => void) | undefined;
    let agent: ToolDefinition;
    const ctx = {
      cwd,
      hasUI: false,
      model,
      isIdle: () => true,
      isProjectTrusted: () => false,
      getContextUsage: () => undefined,
      modelRegistry: { find: () => model, getAll: () => [model] },
      sessionManager: SessionManager.inMemory(cwd),
    } as unknown as ExtensionContext;
    const pi = {
      events,
      on(name: string, handler: (...args: unknown[]) => unknown) {
        hooks.set(name, handler);
      },
      registerTool(tool: ToolDefinition) {
        agent = tool;
      },
      registerMessageRenderer() {},
      registerEntryRenderer() {},
      registerCommand() {},
      getActiveTools: () => ["read", "write"],
      setActiveTools() {},
      getAllTools: () => {
        resolvingTools?.();
        return ["read", "write"].map((name) => ({
          name,
          sourceInfo: createSyntheticSourceInfo("builtin:" + name, {
            source: "builtin",
          }),
        }));
      },
      getThinkingLevel: () => "off",
      appendEntry(name: string) {
        if (name === "subagent-finished") finished.resolve();
      },
      sendMessage(
        message: { content: string },
        options: { triggerTurn: boolean },
      ) {
        messages.push({
          text: message.content,
          triggerTurn: options.triggerTurn,
        });
      },
    } as unknown as ExtensionAPI;
    __setSubagentTestBackends([
      makePiBackend({
        sessionFactory: async (options) => {
          const child = createPiAgentSessionHarness({
            model,
            activeTools: options?.tools,
          });
          children.push(child);
          return { session: child.session };
        },
      }),
    ]);
    const emit = (name: string, data: unknown = {}) =>
      hooks.get(name)!(data, ctx);
    const spawn = () => {
      authority.bindCall("spawn");
      return agent.execute(
        "spawn",
        { op: "spawn", prompt: "inspect" },
        undefined,
        undefined,
        toolExecutionContext(ctx),
      );
    };
    try {
      subagents(pi);
      await emit("session_start");
      for (const reason of ["abort", "plan", "normal"]) {
        finished = Promise.withResolvers<void>();
        await emit("agent_start");
        await spawn();
        const child = children.at(-1)!;
        child.emit({ type: "agent_start" });
        await emit("agent_settled", { aborted: reason === "abort" });
        if (reason === "plan") {
          events.emit(PLAN_MODE_CHANNEL, { planning: true });
          events.emit(PLAN_MODE_CHANNEL, { planning: false });
        }
        child.emitAssistant("evidence " + reason);
        child.emit({ type: "agent_settled", ...{ aborted: false } });
        child.resolvePrompt();
        await finished.promise;
        if (reason !== "normal") {
          assert.equal(messages.length, 0);
          await emit("input", { source: "interactive" });
        }
        assert.equal(messages.length, 1);
        assert.equal(messages[0]!.triggerTurn, reason === "normal");
        assert.match(messages.pop()!.text, new RegExp("evidence " + reason));
        if (reason === "abort") {
          finished = Promise.withResolvers<void>();
          await emit("agent_start");
          authority.bindCall("restart");
          await agent!.execute(
            "restart",
            { op: "send", id: "sa-1", text: "continue" },
            undefined,
            undefined,
            toolExecutionContext(ctx),
          );
          child.emit({ type: "agent_start" });
          await emit("agent_settled", { aborted: false });
          child.emitAssistant("restarted evidence");
          child.emit({ type: "agent_settled", ...{ aborted: false } });
          child.resolvePrompt();
          await finished.promise;
          assert.equal(children.length, 1);
          assert.equal(messages[0]?.triggerTurn, true);
          assert.match(messages.pop()!.text, /restarted evidence/);
        }
      }
      const boundary = Promise.withResolvers<void>();
      resolvingTools = boundary.resolve;
      const pending = spawn();
      await boundary.promise;
      events.emit(PLAN_MODE_CHANNEL, { planning: true });
      await assert.rejects(pending, /revoked/);
      assert.equal(children.length, 3);
    } finally {
      await emit("session_shutdown");
      __setSubagentTestBackends(undefined);
    }
  });
});
