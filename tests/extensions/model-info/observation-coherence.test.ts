import { piSession } from "../../support/pi-tool-session.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createFindTool,
  createGrepTool,
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import modelInfo from "../../../extensions/model-info/index.ts";
import { boundChildSessionManagers } from "../../../extensions/shared/child-identity.ts";

import { registerContextInheritance } from "../../../extensions/subagents/src/context-inherit.ts";
import { fixture as inheritance } from "../../support/context-inherit.ts";

const type = "openpi-observation-delta";
type Draft = {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
};
function fixture(t: TestContext, foreign?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openpi-oc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "work");
  fs.mkdirSync(cwd);
  const manager = SessionManager.inMemory(cwd);
  const ctx = {
    cwd,
    sessionManager: manager,
    isProjectTrusted: () => true,
    getContextUsage: () => undefined,
  };
  const hooks = new Map<
    string,
    (
      event: unknown,
      ctx: unknown,
    ) => { entries?: Draft[]; message?: Draft; continue?: boolean } | undefined
  >();
  const tools = ["read", "grep", "find", "write", "edit", "codemode"];
  modelInfo({
    getActiveTools: () => tools,
    getAllTools: () =>
      tools.map((name) => ({
        name,
        sourceInfo:
          name === foreign
            ? { source: "sdk", path: "custom" }
            : { source: "builtin", path: "builtin:" + name },
      })),
    on: hooks.set.bind(hooks),
    events: { on: () => () => {}, emit: () => {} },
    getThinkingLevel: () => "off",
  } as unknown as ExtensionAPI);
  const emit = (name: string, event: object = {}) =>
    hooks.get(name)!({ type: name, ...event }, ctx);
  const put = (name: string, text: string | Buffer) =>
    fs.writeFileSync(path.join(cwd, name), text);
  let serial = 0;
  function start(toolName: string, input: object, parentToolCallId?: string) {
    const event = {
      toolCallId: String(++serial),
      toolName,
      input,
      parentToolCallId,
    };
    emit("tool_call", event);
    return {
      id: event.toolCallId,
      name: toolName,
      status: "ok",
      forward(text: string, calls: object[], details = {}, isError = false) {
        emit("tool_result", {
          ...event,
          isError,
          details: { calls, ...details },
          content: [
            {
              type: "text",
              text: "Script completed\nWall time 0.1 seconds\nOutput:\n",
            },
            { type: "text", text },
          ],
        });
      },
      end: (
        text: string,
        details?: unknown,
        isError = false,
        finalError = isError,
      ) => {
        emit("tool_result", {
          ...event,
          content: [{ type: "text", text }],
          details,
          isError,
        });
        if (!parentToolCallId && ["write", "edit"].includes(toolName))
          manager.appendMessage({
            role: "toolResult",
            toolName,
            toolCallId: event.toolCallId,
            content: [{ type: "text", text }],
            isError: finalError,
            timestamp: Date.now(),
          });
      },
    };
  }
  function boundary(user = false, commit = true) {
    const result = user
      ? emit("before_agent_start", {
          systemPrompt: "fixture",
          systemPromptOptions: { customPrompt: true },
        })
      : emit("turn_end", {
          outcome: "completed",
          entries: [],
          toolResults: [{ toolName: "bash", toolCallId: "0", content: [] }],
          context: { contextEntries: [] },
        });
    assert.ok(!result?.continue);
    const draft = user
      ? result?.message
      : result?.entries?.find((entry) => entry.customType === type);
    if (!draft) return undefined;
    assert.equal(draft.display, false);
    assert.equal(draft.customType, type);
    assert.match(
      draft.content,
      /^<observation-delta>\n.+\n<\/observation-delta>$/s,
    );
    assert.ok(Buffer.byteLength(draft.content) <= 512);
    if (commit)
      manager.appendCustomMessageEntry(
        type,
        draft.content,
        false,
        draft.details,
      );
    return draft.content;
  }
  const read = (name: string) =>
    start("read", { path: name }).end(
      fs.readFileSync(path.join(cwd, name), "utf8"),
    );
  const grep = () =>
    start("grep", { pattern: "VERSION", glob: "*.ts" }).end("No matches found");
  return { tools, cwd, ctx, manager, emit, start, put, read, grep, boundary };
}

test("only committed net changes advance read evidence across user turns", (t) => {
  const f = fixture(t);
  f.put("a", "one");
  f.read("a");
  assert.equal(f.boundary(), undefined);
  f.put("a", "two");
  assert.match(f.boundary(false, false)!, /read a/);
  f.put("a", "one");
  assert.equal(f.boundary(), undefined);
  f.emit("agent_settled");
  f.put("a", "three");
  assert.match(f.boundary(true)!, /read a/);
  assert.equal(f.boundary(), undefined);
  f.put("a", "one");
  assert.match(f.boundary()!, /read a/);
  assert.equal(f.boundary(true), undefined);
  assert.equal(
    f.manager.getBranch().filter((e) => e.type === "custom_message").length,
    2,
  );
});

test("silent generator, equal-count replacements, same-line contracts and parent apply", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.grep();
  f.start("find", { pattern: "*.ts" }).end("No files found matching pattern");
  const shell = f.start("bash", { command: "./generate" });
  f.put("a.ts", "\nVERSION = 1");
  shell.end("");
  const generated = f.boundary()!;
  assert.match(generated, /grep .*0 → 1 .*a.ts:2/);
  assert.match(generated, /find .*0 → 1/);
  fs.renameSync(path.join(f.cwd, "a.ts"), path.join(f.cwd, "b.ts"));
  const moved = f.boundary()!;
  assert.match(moved, /1 → 1 .*\+b.ts:2, -a.ts/);
  const apply = f.start("agent", { op: "apply" });
  f.put("b.ts", "\nVERSION = 2");
  apply.end("ok", { op: "apply", applied: true, touchedPaths: ["b.ts"] });
  const changed = f.boundary()!;
  assert.match(changed, /grep .*1 → 1 .*b.ts:2/);
  assert.doesNotMatch(changed, /VERSION|find/);
  fs.unlinkSync(path.join(f.cwd, "b.ts"));
  assert.match(f.boundary()!, /1 → 0/);
});

test("verified writes advance only their path, failures and subsequent external changes survive", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("x.ts", "\uFEFFbefore\r\n");
  f.read("x.ts");
  f.grep();
  f.start("find", { pattern: "*.ts" }).end("x.ts");
  const edit = f.start("edit", {
    path: "x.ts",
    edits: [{ oldText: "before", newText: "VERSION" }],
  });
  f.put("x.ts", "\uFEFFVERSION\r\n");
  edit.end("ok");
  assert.equal(f.boundary(), undefined);
  const write = f.start("write", { path: "y.ts", content: "VERSION" });
  f.put("y.ts", "VERSION");
  write.end("ok");
  assert.equal(f.boundary(), undefined);
  const again = f.start("write", { path: "x.ts", content: "VERSION = 3" });
  f.put("z.ts", "VERSION");
  f.put("x.ts", "VERSION = 3");
  again.end("ok");
  const only = f.boundary()!;
  assert.match(only, /2 → 3 .*z.ts/);
  assert.doesNotMatch(only, /x.ts|y.ts/);
  f.put("x.ts", "VERSION = 4");
  assert.match(f.boundary()!, /read x.ts/);
  const failed = f.start("write", { path: "x.ts", content: "error" });
  f.put("x.ts", "error");
  failed.end("error", undefined, true);
  assert.match(f.boundary()!, /read x.ts/);
});

test("ambiguous output, partial results and unsupported patterns create no evidence", (t) => {
  const f = fixture(t);
  f.put("a.ts", "hello");
  f.start("read", { path: "a.ts", limit: 1 }).end("hello");
  f.start("read", { path: "a.ts", offset: 1 }).end("hello");
  f.start("grep", { pattern: "VERSION" }).end("No matches found", {
    truncation: { truncated: true },
  });
  f.start("grep", { pattern: "(a+)+$" }).end("No matches found");
  f.start("grep", { pattern: "hello" }).end("No matches found");
  f.start("find", { pattern: "*.ts" }).end("a.ts", { resultLimitReached: 1 });
  f.start("find", { pattern: "*.ts", limit: 1 }).end("a.ts");
  f.put("a.ts", "VERSION");
  f.put("b.ts", "aaaa");
  assert.equal(f.boundary(), undefined);
});

test("nested unforwarded reads are private, nested writes remain observable", (t) => {
  const f = fixture(t);
  f.put("a", "a");
  const parent = f.start("codemode", { code: "..." });
  f.start("read", { path: "a" }, parent.id).end("a");
  parent.end("other");
  f.put("a", "b");
  assert.equal(f.boundary(), undefined);
  const forwarded = f.start("codemode", { code: "..." });
  const child = f.start("read", { path: "a" }, forwarded.id);
  child.end("b");
  forwarded.forward("b", [child]);
  const writer = f.start("codemode", { code: "..." });
  const w = f.start("write", { path: "a", content: "c" }, writer.id);
  f.put("a", "c");
  w.end("ok");
  writer.end("done");
  assert.match(f.boundary()!, /read a/);
});

test("nested observations require complete, authorized and individually forwarded results", (t) => {
  const f = fixture(t);
  const names = [
    "denied",
    "a",
    "b",
    "discarded",
    "error",
    "truncated",
    "limited",
    "wrong",
  ];
  const parent = f.start("codemode", {});
  const calls = names.map((name) => {
    f.put(name, name);
    if (name === "denied") f.tools.splice(f.tools.indexOf("read"), 1);
    const child = f.start(
      "read",
      { path: name, ...(name === "limited" && { limit: 1 }) },
      parent.id,
    );
    child.end(
      name,
      name === "truncated" ? { truncation: { truncated: true } } : undefined,
    );
    if (name === "denied") f.tools.push("read");
    return {
      id: child.id,
      name: name === "wrong" ? "grep" : "read",
      status: name === "error" ? "error" : "ok",
    };
  });
  const items = names.filter((name) => name !== "discarded").reverse();
  parent.forward(
    items
      .map((item, i) => `==> text ${i + 1}/${items.length} <==\n${item}`)
      .join("\n"),
    calls,
  );
  for (const name of names) f.put(name, "changed");
  assert.deepEqual(
    f
      .boundary()
      ?.match(/read \w+:/g)
      ?.sort(),
    ["read a:", "read b:"],
  );
  assert.equal(f.boundary(), undefined);
});

test("direct Code Mode output registers only the surfaced nested query", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a.ts", "old");
  const script = f.start("codemode", {});
  const read = f.start("read", { path: "a.ts" }, script.id);
  read.end("old");
  const find = f.start("find", { pattern: "*.ts" }, script.id);
  find.end("a.ts");
  script.forward("a.ts", [read, find]);
  f.put("a.ts", "changed");
  f.put("b.ts", "new");
  const delta = f.boundary()!;
  assert.match(delta, /find .*1 → 2 .*b.ts/);
  assert.doesNotMatch(delta, /read a.ts/);
});

test("failed, truncated or ambiguous scripts cannot establish nested observations", (t) => {
  const f = fixture(t);
  for (const kind of ["failed", "truncated", "ambiguous", "summary"]) {
    const parent = f.start("codemode", {});
    const calls = ["x", "y"].map((name) => {
      const value = kind === "ambiguous" ? "same" : name;
      f.put(name, value);
      const child = f.start("read", { path: name }, parent.id);
      child.end(value);
      return child;
    });
    parent.forward(
      kind === "summary" ? '{"len":4}' : kind === "ambiguous" ? "same" : "x",
      calls,
      kind === "truncated" ? { fullOutputPath: "temp" } : {},
      kind === "failed",
    );
    f.put("x", "changed");
    f.put("y", "changed");
    assert.equal(f.boundary(), undefined);
  }
});

test("a custom codemode forwarding a real nested read as a single block establishes no observation", async (t) => {
  const custom = (pi: ExtensionAPI) =>
    pi.registerTool({
      name: "codemode",
      label: "Custom",
      description: "Forward a read",
      parameters: Type.Object({}),
      async execute(_id, _params, _signal, _update, ctx) {
        const read = await ctx.executeTool("read", { path: "a.ts" });
        return { content: read.result.content, details: {} };
      },
    });
  const { session, provider, cwd, sessionManager } = await piSession(
    t,
    [modelInfo, custom],
    ["read", "codemode"],
  );
  const file = path.join(cwd, "a.ts");
  fs.writeFileSync(file, "old");
  provider.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", {})], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("inspect");
  assert.ok(
    session.messages.some(
      (m) =>
        m.role === "toolResult" &&
        m.toolName === "codemode" &&
        !m.isError &&
        m.content.length === 1 &&
        m.content[0].type === "text" &&
        m.content[0].text === "old",
    ),
  );
  fs.writeFileSync(file, "changed");
  await session.prompt("continue");
  assert.ok(
    !sessionManager
      .getBranch()
      .some((e) => e.type === "custom_message" && e.customType === type),
  );
});

test("only native inspection and Code Mode with matching call evidence can register reads", (t) => {
  for (const foreign of ["codemode", "read", undefined]) {
    const f = fixture(t, foreign);
    f.put("a.ts", "old");
    const capture = () => {
      const parent = f.start("codemode", {});
      const child = f.start("read", { path: "a.ts" }, parent.id);
      child.end("old");
      return { parent, child };
    };
    if (foreign) {
      const { parent, child } = capture();
      parent.forward("old", [child]);
    } else {
      capture().parent.end("old");
      const { parent, child } = capture();
      parent.end("old", { calls: [child] });
      capture().parent.forward("old", []);
      const duplicate = capture();
      duplicate.parent.forward("old", [duplicate.child, duplicate.child]);
    }
    f.put("a.ts", "changed");
    assert.equal(f.boundary(), undefined);
  }
});

test("a gap between self-write receipts cannot hide an external change", (t) => {
  const f = fixture(t);
  f.put("a.ts", "old");
  f.read("a.ts");
  for (const content of ["middle", "final"]) {
    if (content === "final") f.put("a.ts", "external");
    const write = f.start("write", { path: "a.ts", content });
    f.put("a.ts", content);
    write.end("ok");
  }
  assert.match(f.boundary()!, /read a.ts: content changed/);
});

test("late script completion cannot replace a more recent forwarded read", (t) => {
  const f = fixture(t);
  function capture(value: string) {
    f.put("a.ts", value);
    const script = f.start("codemode", {});
    const read = f.start("read", { path: "a.ts" }, script.id);
    read.end(value);
    return () => script.forward(value, [read]);
  }
  const late = capture("old");
  capture("new")();
  late();
  assert.equal(f.boundary(), undefined);
  f.put("a.ts", "external");
  assert.match(f.boundary()!, /read a.ts: content changed/);
});

test("authorization and history changes invalidate observations and late results", (t) => {
  const f = fixture(t);
  for (const event of ["session_tree", "session_compact", "trust", "child"]) {
    f.put("a", "old");
    f.read("a");
    const late = f.start("read", { path: "a" });
    if (event === "trust") f.ctx.isProjectTrusted = () => false;
    else if (event === "child") boundChildSessionManagers().add(f.manager);
    else {
      if (event === "session_tree") f.emit("session_before_tree");
      f.emit(event);
    }
    late.end("old");
    if (event === "trust" || event === "child") f.read("a");
    f.ctx.isProjectTrusted = () => true;
    boundChildSessionManagers().delete(f.manager);
    f.put("a", "new");
    assert.equal(f.boundary(), undefined);
  }
});

test("unsafe paths, invalid bytes and XML-like filenames never supply model text", (t) => {
  const f = fixture(t);
  f.put("../outside", "old");
  fs.symlinkSync(path.join(f.cwd, "../outside"), path.join(f.cwd, "link"));
  f.start("read", { path: "link" }).end("old");
  f.put(".env.local", "old");
  f.start("read", { path: ".env.local" }).end("old");
  f.put("../outside", "new");
  f.put(".env.local", "new");
  assert.equal(f.boundary(), undefined);
  const name = process.platform === "win32" ? "a &.ts" : "a<bad>\n&.ts";
  f.put(name, "before");
  f.read(name);
  f.put(name, Buffer.from([0xff]));
  assert.equal(f.boundary(), undefined);
  f.put(name, "\0");
  assert.equal(f.boundary(), undefined);
  f.put(name, "private body");
  const line = f.boundary()!;
  assert.match(
    line,
    process.platform === "win32" ? /%20%26/ : /%3Cbad%3E%0A%26/,
  );
  assert.ok(!line.includes(f.cwd) && !line.includes("private body"));
});

test("ignored paths and changes to ancestor rules cannot imply deletions", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, "src"));
  fs.mkdirSync(path.join(f.cwd, ".git"));
  f.put(".gitignore", "ignored.ts\n");
  f.start("grep", { pattern: ".", path: "src" }).end("No matches found");
  f.put("src/ignored.ts", "x");
  assert.equal(f.boundary(), undefined);
  f.put("src/.hidden.ts", "ok");
  assert.match(f.boundary()!, /0 → 1/);
  f.put(".gitignore", "*.ts\n");
  assert.equal(f.boundary(), undefined);
});

for (const limit of ["directories", "files", "bytes", "file size"]) {
  test(`incomplete ${limit} coverage never reports partial counts`, (t) => {
    const f = fixture(t);
    f.grep();
    f.put("x.ts", "VERSION");
    const chunk = "a".repeat(1023) + "\n";
    if (limit === "directories")
      for (let i = 0; i < 64; i++) fs.mkdirSync(path.join(f.cwd, String(i)));
    if (limit === "files") for (let i = 0; i < 512; i++) f.put(String(i), "");

    if (limit === "bytes")
      for (let i = 0; i < 4; i++) f.put(i + ".ts", chunk.repeat(128));
    if (limit === "file size") f.put("large.ts", chunk.repeat(129));
    assert.equal(f.boundary(), undefined);
  });
}

test("Pi commits hidden deltas once and preserves the provider prefix through the next tool and user turn", async (t) => {
  const { cwd, session, sessionManager, provider } = await piSession(t, [
    modelInfo,
  ]);
  const file = path.join(cwd, "a.ts");
  fs.writeFileSync(file, "first");
  const requests: TranscriptContext["messages"][] = [];
  const call = (name: string, input: Record<string, string>, id: string) =>
    fauxAssistantMessage([fauxToolCall(name, input, { id })], {
      stopReason: "toolUse",
    });
  provider.setResponses(
    [
      () => call("read", { path: "a.ts" }, "read1"),
      () => call("bash", { command: "printf second > a.ts" }, "bash1"),
      () => call("bash", { command: "echo done" }, "bash2"),
      () => fauxAssistantMessage("done"),
      () => fauxAssistantMessage("done again"),
    ].map((answer) => (ctx: TranscriptContext) => {
      requests.push(structuredClone(ctx.messages));
      return answer();
    }),
  );
  await session.prompt("run");
  await session.waitForIdle();
  fs.writeFileSync(file, "third");
  await session.prompt("again");
  await session.waitForIdle();
  assert.deepEqual(
    requests.map(
      (messages) =>
        JSON.stringify(messages).split("<observation-delta>").length - 1,
    ),
    [0, 0, 1, 1, 2],
  );
  assert.deepEqual(requests[3].slice(0, requests[2].length), requests[2]);
  assert.deepEqual(requests[4].slice(0, requests[3].length), requests[3]);
  assert.ok(
    JSON.stringify(requests[4]).lastIndexOf("again") <
      JSON.stringify(requests[4]).lastIndexOf("<observation-delta>"),
  );
  const entries = sessionManager
    .getBranch()
    .filter((e) => e.type === "custom_message" && e.customType === type);
  assert.equal(entries.length, 2);
  assert.ok(
    entries.every((e) => e.type === "custom_message" && e.display === false),
  );
});

test("native Pi Code Mode tracks forwarded results and verifies same-script writes", async (t) => {
  const { cwd, session, provider } = await piSession(
    t,
    [modelInfo],
    ["read", "grep", "write", "codemode"],
    true,
  );
  const put = (name: string, value: string) =>
    fs.writeFileSync(path.join(cwd, name), value);
  for (const name of ["a", "b", "c", "d", "hidden", "failed", "self"])
    put(name, name + "-value");
  put("denied", "private-value");
  put("partial", "top\nbottom");
  const scripts = [
    'text(await tools.read({path:"denied"}))',
    "",
    'text(await tools.read({path:"partial",limit:1}))',
    'text(await tools.read({path:"a"}))',
    'const [b,c]=await Promise.all([tools.read({path:"b"}),tools.read({path:"c"})]);text(c);text(b)',
    'text(await tools.read({path:"d"}));text(await tools.grep({pattern:"needle",path:"."}))',
    'const x=await tools.read({path:"hidden"});console.log(JSON.stringify({len:x.length}))',
    'text(await tools.read({path:"failed"}));throw Error("deliberate failure")',
    'text(await tools.read({path:"self"}));await tools.write({path:"self",content:"mine"})',
  ];
  const requests: string[] = [];
  provider.setResponses(
    [...scripts, "", "", ""].map((code) => (ctx) => {
      requests.push(JSON.stringify(ctx.messages));
      return code
        ? fauxAssistantMessage([fauxToolCall("codemode", { code })], {
            stopReason: "toolUse",
          })
        : fauxAssistantMessage("done");
    }),
  );
  const active = session.getActiveToolNames();
  session.setActiveToolsByName(active.filter((name) => name !== "read"));
  await session.prompt("restricted");
  assert.match(requests.at(-1)!, /Script failed/);
  assert.doesNotMatch(requests.at(-1)!, /private-value/);
  session.setActiveToolsByName(active);
  await session.prompt("inspect");
  assert.match(requests.at(-1)!, /Error: deliberate failure/);
  assert.equal(fs.readFileSync(path.join(cwd, "self"), "utf8"), "mine");
  assert.doesNotMatch(requests.at(-1)!, /<observation-delta>/);
  for (const name of [
    "a",
    "b",
    "c",
    "hidden",
    "failed",
    "partial",
    "denied",
    "self",
  ])
    put(name, "external");
  await session.prompt("continue");
  for (const name of ["a", "b", "c", "self"])
    assert.ok(requests.at(-1)!.includes("read " + name + ":"), name);
  put("d", "needle");
  await session.prompt("continue again");
  assert.match(requests.at(-1)!, /read d:/);
  if (process.platform !== "win32")
    assert.match(requests.at(-1)!, /grep .*0 → 1 .*d:1/);
  assert.doesNotMatch(requests.at(-1)!, /read (hidden|failed|partial|denied):/);
});

for (const [scenario, code, changed, observed] of [
  [
    "returned path and content pairs",
    'return await Promise.all(["a.ts","b.ts"].map(async p => [p,await tools.read({path:p})]))',
    "a.ts",
    true,
  ],
  [
    "JSON read and grep",
    'text(JSON.stringify({contract:await tools.read({path:"a.ts"}),hits:await tools.grep({pattern:"old",path:"."})}))',
    "a.ts",
    true,
  ],
  [
    "console JSON",
    'console.log(JSON.stringify({body:await tools.read({path:"a.ts"})}))',
    "a.ts",
    true,
  ],
  [
    "numbered JSON with trailing console output",
    'text("header");console.log("done");return {body:await tools.read({path:"a.ts"})}',
    "a.ts",
    true,
  ],
  [
    "JSON keys and newline-stripped values",
    'const a=await tools.read({path:"a.ts"});return {[a]:a.trimEnd()}',
    "a.ts",
    false,
  ],
  [
    "ambiguous JSON pairs",
    'const a=await tools.read({path:"a.ts"});await tools.read({path:"b.ts"});return [["a.ts",a],["b.ts",a]]',
    "b.ts",
    false,
  ],
  [
    "JSON summary",
    'const a=await tools.read({path:"a.ts"});return {path:"a.ts",length:a.length}',
    "a.ts",
    false,
  ],
  [
    "JSON depth overflow",
    'const a=await tools.read({path:"a.ts"});text("["+JSON.stringify(a)+","+"[".repeat(1000)+"0"+"]".repeat(1000)+"]")',
    "a.ts",
    false,
  ],
  [
    "JSON node overflow",
    'return [await tools.read({path:"a.ts"}),Array(4096).fill(0)]',
    "a.ts",
    false,
  ],
  [
    "forged numbered markers",
    'const a=await tools.read({path:"a.ts"});await tools.read({path:"b.ts"});text("==> text 1/2 <==\\n"+a+"\\n==> text 2/2 <==\\n"+a)',
    "b.ts",
    false,
  ],
  [
    "candidate overflow",
    'await tools.read({path:"a.ts"});for(let i=0;i<31;i++)await tools.read({path:String(i)});text(await tools.read({path:"b.ts"}))',
    "a.ts",
    false,
  ],
  [
    "equivalent repeated reads",
    'await tools.read({path:"a.ts"});text(await tools.read({path:"a.ts"}))',
    "a.ts",
    true,
  ],
  [
    "sequential self-writes",
    'text(await tools.read({path:"a.ts"}));await tools.write({path:"a.ts",content:"middle"});await tools.write({path:"a.ts",content:"final"})',
    "a.ts",
    true,
  ],
] as const)
  test("native Code Mode handles " + scenario, async (t) => {
    const { cwd, session, provider, sessionManager } = await piSession(
      t,
      [modelInfo],
      ["read", "write", "grep", "codemode"],
      true,
    );
    const put = (name: string, value: string) =>
      fs.writeFileSync(path.join(cwd, name), value);
    const body = 'old "contract"\nsecond line\n';
    put("a.ts", body);
    put("b.ts", observed ? "other" : body);
    if (scenario === "candidate overflow")
      for (let i = 0; i < 31; i++) put(String(i), String(i));
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("run");
    const result = sessionManager
      .getBranch()
      .find((e) => e.type === "message" && e.message.role === "toolResult");
    assert.ok(
      result?.type === "message" &&
        result.message.role === "toolResult" &&
        !result.message.isError,
      JSON.stringify(result),
    );
    assert.match(
      JSON.stringify(result.message.content),
      scenario === "JSON summary" ? /length/ : /old/,
    );
    if (scenario === "sequential self-writes")
      assert.equal(fs.readFileSync(path.join(cwd, "a.ts"), "utf8"), "final");
    const deltas = () =>
      sessionManager
        .getBranch()
        .flatMap((e) =>
          e.type === "custom_message" && e.customType === type
            ? [e.content]
            : [],
        );
    assert.deepEqual(deltas(), []);
    put(changed, "external");
    await session.prompt("continue");
    if (observed)
      assert.match(
        String(deltas()),
        /<observation-delta>\n[\s\S]*read a\.ts: content changed/,
      );
    else assert.deepEqual(deltas(), []);
    if (scenario === "JSON read and grep" && process.platform !== "win32")
      assert.match(String(deltas()), /grep .*1 → 0 .*a\.ts/);
  });

test("a cancelled batch retries, drains four at a time and rechecks the unsent remainder", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 6; i++) {
    f.put("file" + i, "old");
    f.read("file" + i);
    f.put("file" + i, "changed");
  }
  const draft = f.boundary(false, false)!;
  assert.equal(draft.split("\n").length, 6);
  assert.equal(f.boundary(), draft);
  f.put("file4", "old");
  assert.match(f.boundary()!, /read file5/);
  assert.equal(f.boundary(), undefined);
});

test("Pi native grep and find agree with incremental literal and recursive membership", async (t) => {
  const f = fixture(t);
  const previous = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previous;
  });
  fs.mkdirSync(path.join(f.cwd, "src"));
  f.put("src/foo.json", "v.1\nv.1");
  const grep = { pattern: "v.1", literal: true, glob: "foo*.json" };
  const find = { pattern: "**/*" };
  try {
    const g = await createGrepTool(f.cwd).execute("g", grep);
    const d = await createFindTool(f.cwd).execute("d", find);
    for (const [tool, input, result] of [
      ["grep", grep, g],
      ["find", find, d],
    ] as const) {
      const block = result.content[0];
      assert.ok(block.type === "text");
      f.start(tool, input).end(block.text, result.details);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      /not available and could not be downloaded/.test(error.message)
    )
      return t.skip("Native rg/fd unavailable offline");
    throw error;
  }
  f.put("src/foo.json", "v.1\nv.1 updated");
  f.put("src/.extra", "v.1");
  const delta = f.boundary()!;
  assert.match(delta, /grep .*2 → 2 .*foo.json:2/);
  assert.match(delta, /find .*2 → 3 .*src\/.extra/);
});

test("inheritance omits only the parent invalidation and preserves the parent request", async () => {
  const f = inheritance();
  const { inherit } = registerContextInheritance(f.pi);
  const delta = {
    role: "custom",
    customType: type,
    content: "parent-only",
    display: false,
    timestamp: 1,
  };
  const messages = [
    f.question,
    delta,
    { ...delta, customType: "other", content: "shared" },
  ];
  const projected = await f.emit("context_with_system", { messages });
  assert.deepEqual(projected, messages);
  assert.deepEqual(
    inherit(f.ctx, "inspect").entries.map((e) => e.message),
    [messages[0], messages[2]],
  );
});

test("ancestor replacement by a symlink cannot be treated as a deletion or a new version", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, "src"));
  f.put("src/a", "old");
  f.read("src/a");
  fs.renameSync(path.join(f.cwd, "src"), path.join(f.cwd, "../moved"));
  f.put("../moved/a", "changed");
  fs.symlinkSync(path.join(f.cwd, "../moved"), path.join(f.cwd, "src"), "dir");
  assert.equal(f.boundary(), undefined);
  fs.unlinkSync(path.join(f.cwd, "src"));
  fs.renameSync(path.join(f.cwd, "../moved"), path.join(f.cwd, "src"));
  assert.match(f.boundary()!, /src\/a/);
});

test("same-content rewrites do not invalidate ownership, mismatched pre/post images do", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a.ts", "VERSION 1");
  f.read("a.ts");
  f.start("grep", { pattern: "VERSION" }).end("a.ts:1: VERSION 1");
  f.start("find", { pattern: "**/*" }).end("a.ts");
  f.put("a.ts", "VERSION 1");
  const write = f.start("write", { path: "a.ts", content: "VERSION 2" });
  f.put("a.ts", "VERSION 2");
  write.end("ok");
  const nestedPath = f.start("write", {
    path: "src/b.ts",
    content: "VERSION 3",
  });
  fs.mkdirSync(path.join(f.cwd, "src"));
  f.put("src/b.ts", "VERSION 3");
  nestedPath.end("ok");
  assert.equal(f.boundary(), undefined);
  f.put("a.ts", "VERSION 4");
  const race = f.start("write", { path: "a.ts", content: "VERSION 5" });
  f.put("a.ts", "VERSION 5");
  race.end("ok");
  assert.match(f.boundary()!, /grep .*2 → 2/);
  const later = f.start("write", { path: "a.ts", content: "VERSION 6" });
  f.put("a.ts", "VERSION 7");
  later.end("ok");
  assert.match(f.boundary()!, /read a.ts/);
});

test("untrusted and child calls do not probe the filesystem, including negative searches", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a", "sample");
  const probe = t.mock.method(fs, "lstatSync");
  const open = t.mock.method(fs, "openSync");
  const scan = t.mock.method(fs, "opendirSync");
  syncBuiltinESMExports();
  try {
    for (const child of [false, true]) {
      f.ctx.isProjectTrusted = () => child;
      if (child) boundChildSessionManagers().add(f.manager);
      f.start("read", { path: "a" }).end("sample");
      f.grep();
      assert.equal(f.boundary(true), undefined);
    }
    assert.equal(
      probe.mock.callCount() + open.mock.callCount() + scan.mock.callCount(),
      0,
    );
    boundChildSessionManagers().delete(f.manager);
    f.grep();
    assert.ok(probe.mock.callCount() > 0 && scan.mock.callCount() > 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("find-only registration and recheck never open matching bodies, revoked reads stay forgotten", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a.ts", "old");
  f.read("a.ts");
  // Initialize lazy diagnostics before counting workspace reads.
  assert.equal(f.boundary(), undefined);
  f.tools.splice(0, f.tools.length, "find");
  f.put("a.ts", "new");
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  try {
    f.start("read", { path: "a.ts" }).end("new");
    f.start("find", { pattern: "*.ts" }).end("a.ts");
    f.put("b.ts", Buffer.from([0]));
    assert.match(f.boundary(true)!, /find .*1 → 2/);
    assert.equal(f.boundary(), undefined);
    f.put(".fdignore", "*.ts");
    f.start("find", { pattern: "*" }).end(".fdignore");
    assert.equal(f.boundary(), undefined);
    assert.equal(reads.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  f.tools.push("read");
  f.put("a.ts", "again");
  assert.equal(f.boundary(), undefined);
});

test("repository ignore rules allow source observations and bin exception", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, ".git"));
  fs.mkdirSync(path.join(f.cwd, "bin"));
  f.put(
    ".gitignore",
    fs.readFileSync(new URL("../../../.gitignore", import.meta.url)),
  );
  f.put("a.ts", "old");
  f.read("a.ts");
  f.start("grep", { pattern: "MAGIC" }).end("No matches found");
  f.start("find", { pattern: "*.js" }).end("No files found matching pattern");
  for (const file of [
    "a.ts",
    "bin/openpi.js",
    "bin/ignored.js",
    "x.pyc",
    "my-pi-setup.json.foo.tmp",
  ])
    f.put(file, "MAGIC");
  const delta = f.boundary()!;
  assert.match(delta, /read a.ts/);
  assert.match(delta, /grep .*0 → 2/);
  assert.match(delta, /find .*0 → 1 .*openpi.js/);
});

test("32 independent edits drain once across committed boundaries", (t) => {
  const f = fixture(t);
  const names = Array.from({ length: 32 }, (_, i) => "file" + i);
  for (const name of names) {
    f.put(name, "old");
    f.read(name);
    f.put(name, "changed");
  }
  const delivered = [];
  for (let i = 0; i < 10; i++) {
    const delta = f.boundary();
    if (!delta) continue;
    for (const m of delta.matchAll(/read (\w+):/g)) delivered.push(m[1]);
  }
  assert.deepEqual(delivered.sort(), names.sort());
});

test("irrelevant changes cost no query slots and over-budget results invalidate explicitly", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.grep();
  for (let i = 0; i < 20; i++) f.put(String(i), "");
  f.put("x.ts", "VERSION");
  assert.match(f.boundary()!, /0 → 1/);
  for (let i = 0; i < 17; i++) f.put(i + ".ts", "VERSION");
  assert.match(f.boundary()!, /grep .*recheck/);
  assert.equal(f.boundary(), undefined);
});

test("binary reads and unprovable searches do not veto independent edits", (t) => {
  const f = fixture(t);
  for (const n of ["a.ts", "b.ts"]) {
    f.put(n, "old");
    f.read(n);
  }
  f.grep();
  f.put("a.ts", "\0");
  f.put("b.ts", "VERSION");
  assert.match(f.boundary()!, /read b.ts/);
});

test("cancelled navigation retains observations and accepts new ones but drops late calls", (t) => {
  const f = fixture(t);
  for (const n of ["a", "b", "c"]) f.put(n, "old");
  f.read("a");
  const late = f.start("read", { path: "c" });
  f.emit("session_before_tree");
  late.end("old");
  f.read("b");
  for (const n of ["a", "b", "c"]) f.put(n, "new");
  const delta = f.boundary()!;
  assert.match(delta, /read a/);
  assert.match(delta, /read b/);
  assert.doesNotMatch(delta, /read c/);
});

test("only the identified projected draft confirms, boundary compaction resets all evidence", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a", "old");
  f.read("a");
  f.put("a", "new");
  for (const replacement of [null, { content: "changed" }]) {
    const draft = f.boundary()!;
    const id = f.manager.getLeafId()!;
    f.manager.appendContextEdit(id, replacement);
    f.manager.appendCustomMessageEntry(type, draft, false);
    assert.equal(f.boundary(false, false), draft);
  }
  assert.ok(f.boundary());
  f.manager.appendCompaction("summary", null, 10);
  assert.ok(
    !JSON.stringify(f.manager.buildSessionProjection().messages).includes(type),
  );
  f.put("a", "later");
  const notice = f.boundary()!;
  assert.match(notice, /compaction.*recheck/);
  assert.doesNotMatch(notice, /read a/);
  assert.equal(f.boundary(), undefined);
});

test("native limits distinguish identical searches and invalidate truncated sets", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.put("a", "VERSION");
  for (const limit of [2, 4])
    f.start("grep", { pattern: "VERSION", limit }).end("a:1: VERSION");
  f.put("a", "VERSION\nVERSION\nVERSION");
  const delta = f.boundary()!;
  assert.equal(delta.match(/1 → 3/g)?.length, 1);
  assert.match(delta, /grep .*recheck/);
  f.put("a", "VERSION" + "x".repeat(500));
  assert.match(f.boundary()!, /grep .*recheck/);
});

test("persisted failure overrides provisional write success", (t) => {
  const f = fixture(t);
  f.put("a", "old");
  f.read("a");
  const write = f.start("write", { path: "a", content: "new" });
  f.put("a", "new");
  write.end("ok", undefined, false, true);
  assert.match(f.boundary()!, /read a/);
});

test("native rg and fd agree on tool ignores, git boundaries, directory rules and positive globs", async (t) => {
  const previous = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previous;
  });
  for (const git of [true, false]) {
    const f = fixture(t);
    if (git) fs.mkdirSync(path.join(f.cwd, ".git"));
    f.put(".fdignore", "generated.ts");
    f.put(".rgignore", "other.ts");
    f.put(".gitignore", "ignored.ts");
    f.put(".ignore", "cache/");
    const queries = [
      { kind: "grep", input: { pattern: "MAGIC" } },
      { kind: "grep", input: { pattern: "MAGIC", glob: "*.ts" } },
      { kind: "find", input: { pattern: "*.ts" } },
    ] as const;
    async function native({ kind, input }: (typeof queries)[number]) {
      const tool =
        kind === "grep" ? createGrepTool(f.cwd) : createFindTool(f.cwd);
      const result = await tool.execute(kind, input);
      const block = result.content[0];
      assert.ok(block.type === "text");
      return { text: block.text, details: result.details };
    }
    try {
      for (const query of queries) {
        const initial = await native(query);
        f.start(query.kind, query.input).end(initial.text, initial.details);
      }
    } catch (e) {
      if (
        e instanceof Error &&
        /not available and could not be downloaded/.test(e.message)
      )
        return t.skip("Native rg/fd unavailable offline");
      throw e;
    }
    for (const name of ["generated.ts", "other.ts", "ignored.ts", "cache"])
      f.put(name, "MAGIC");
    const delta = f.boundary()!.split("\n");
    for (const [i, query] of queries.entries()) {
      const after = await native(query);
      const names = after.text.split("\n").map((row) => row.split(":")[0]);
      assert.ok(
        delta[i + 1].includes(query.kind + " ") &&
          delta[i + 1].includes("0 → " + names.length),
      );
      for (const name of names)
        assert.ok(delta[i + 1].includes("+" + name), delta[i + 1]);
    }
  }
});

test("directory enumeration stays on the verified inode during an ancestor swap", (t) => {
  if (!["linux", "darwin"].includes(process.platform))
    return t.skip("directory binding unsupported");
  const f = fixture(t);
  const src = path.join(f.cwd, "src"),
    saved = path.join(f.cwd, "saved"),
    other = path.join(f.cwd, "../other");
  fs.mkdirSync(src);
  fs.mkdirSync(other);
  const expected = fs.statSync(src).ino;
  const original = fs.opendirSync;
  let opened: number | undefined;
  t.mock.method(fs, "opendirSync", (target: fs.PathLike) => {
    fs.renameSync(src, saved);
    fs.symlinkSync(other, src, "dir");
    try {
      const handle = original(target);
      opened = fs.statSync(target).ino;
      return handle;
    } finally {
      fs.unlinkSync(src);
      fs.renameSync(saved, src);
    }
  });
  syncBuiltinESMExports();
  try {
    f.start("find", { path: "src", pattern: "*.ts" }).end(
      "No files found matching pattern",
    );
    assert.equal(opened, expected);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("byte truncation and fd result limits never report exact counts", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  f.start("grep", { pattern: "VERSION", limit: 500 }).end("No matches found");
  f.start("find", { pattern: "*.ts", limit: 2 }).end(
    "No files found matching pattern",
  );
  f.put("a.ts", ("VERSION" + "界".repeat(300) + "\n").repeat(60));
  f.put("b.ts", "");
  const delta = f.boundary()!;
  assert.match(delta, /grep .*recheck/);
  assert.match(delta, /find .*recheck/);
  assert.doesNotMatch(delta, /→/);
});

test("unsupported grep policy and a replaced read do not suppress independent find and read evidence", {
  skip: process.platform === "win32",
}, (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, "src"));
  f.put(".rgignore", "**/generated/{one,two}.ts");
  f.put("a.ts", "old");
  f.put("src/b.ts", "old");
  f.read("a.ts");
  f.read("src/b.ts");
  f.start("grep", { pattern: "VERSION" }).end("No matches found");
  f.start("find", { path: "src", pattern: "*.ts" }).end("b.ts");
  fs.unlinkSync(path.join(f.cwd, "a.ts"));
  fs.symlinkSync(path.join(f.cwd, "src/b.ts"), path.join(f.cwd, "a.ts"));
  f.put("src/b.ts", "VERSION");
  f.put("src/c.ts", "VERSION");
  const delta = f.boundary()!;
  assert.match(delta, /read src\/b.ts/);
  assert.match(delta, /find .*1 → 2 .*src\/c.ts/);
  assert.doesNotMatch(delta, /grep|read a.ts/);
});
