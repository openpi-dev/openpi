import { createExecutionAuthority } from "../../extensions/shared/execution-authority.ts";
import { registerExecutionControl } from "../../extensions/shared/execution-control.ts";
import { createTurnUndo, planUndo } from "../../web/runtime/turn-undo.ts";
import {
  fileStamp,
  workspaceObserver,
  workspaceUndoPublisher,
} from "../../web/runtime/turn-undo-fs.ts";
import { verificationObserver } from "../../web/runtime/verification-receipts.ts";
import {
  collectReviewEvidence,
  projectReviewEvidence,
} from "../../web/host/review-verification.ts";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  cp,
  chmod,
  stat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createBashToolDefinition,
  DefaultResourceLoader,
  type ExtensionAPI,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  readTurnChangesDetail,
  readTurnMutations,
  WEB_TURN_CHANGES_ENTRY,
} from "../../web/protocol/turn-changes.ts";
import { createTurnChangeRecorder } from "../../web/runtime/turn-changes.ts";

const execFileAsync = promisify(execFile);
const roots = new Set<string>();
after(async () => {
  await Promise.all(
    [...roots].map((root) => rm(root, { recursive: true, force: true })),
  );
});

let templateRepo: string | undefined;

before(async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-turn-record-template-"));
  roots.add(root);
  await execFileAsync("git", ["-C", root, "init", "-b", "main"]);
  await execFileAsync("git", [
    "-C",
    root,
    "config",
    "user.name",
    "OpenPI Test",
  ]);
  await execFileAsync("git", [
    "-C",
    root,
    "config",
    "user.email",
    "openpi@example.invalid",
  ]);
  await writeFile(join(root, "file.txt"), "initial\n");
  await execFileAsync("git", ["-C", root, "add", "file.txt"]);
  await execFileAsync("git", ["-C", root, "commit", "-m", "initial"]);
  templateRepo = root;
});

async function repository() {
  const root = await mkdtemp(join(tmpdir(), "openpi-turn-record-"));
  roots.add(root);
  await cp(templateRepo!, root, { recursive: true });
  return root;
}

async function sessionDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "openpi-turn-sessions-"));
  roots.add(directory);
  return directory;
}

function recorderEvents(
  manager: SessionManager,
  root: string,
  options?: Parameters<typeof createTurnChangeRecorder>[2],
) {
  const events = new Map<string, (event: unknown) => unknown>();
  const {
    journal,
    extension: recorder,
    writeTool,
    editTool,
  } = createTurnChangeRecorder(manager, root, options);
  if (typeof recorder === "function")
    throw new Error("Expected a named extension");
  recorder.factory({
    getAllTools: () => [
      { name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } },
    ],
    on(name: string, callback: (event: unknown) => unknown) {
      events.set(name, callback);
    },
  } as ExtensionAPI);
  const emit = async (name: string, event: unknown = { type: name }) => {
    const callback = events.get(name);
    if (!callback) throw new Error(`No ${name} handler`);
    await callback(event);
  };
  const prompt = async (text: string) => {
    const message = {
      role: "user" as const,
      content: text,
      timestamp: Date.now(),
    };
    await emit("message_start", { type: "message_start", message });
    return manager.appendMessage(message);
  };
  const answer = (text: string) =>
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });
  return {
    journal,
    emit,
    prompt,
    answer,
    write: (path: string, content: string, signal?: AbortSignal) =>
      writeTool
        .execute("write", { path, content }, signal, undefined, undefined!)
        .then(async (result) => {
          await emit("tool_result", {
            toolName: "write",
            toolCallId: "write",
            isError: false,
          });
          return result;
        }),
    edit: (path: string, oldText: string, newText: string) =>
      editTool
        .execute(
          "edit",
          { path, edits: [{ oldText, newText }] },
          undefined,
          undefined,
          undefined!,
        )
        .then(async (result) => {
          await emit("tool_result", {
            toolName: "edit",
            toolCallId: "edit",
            isError: false,
          });
          return result;
        }),
  };
}

function changes(manager: SessionManager) {
  return manager
    .getBranch()
    .filter(
      (entry) =>
        entry.type === "custom" && entry.customType === WEB_TURN_CHANGES_ENTRY,
    )
    .map((entry) =>
      entry.type === "custom" ? readTurnChangesDetail(entry.data) : undefined,
    );
}

describe("turn changes", {
  concurrency: process.env.CI || process.platform === "win32" ? 1 : 4,
}, () => {
  test("recorder finalizes each user prompt before a queued follow-up and survives reload", async () => {
    const root = await repository();
    await writeFile(join(root, "file.txt"), "preexisting\n");
    await writeFile(join(root, "untouched.txt"), "preexisting untracked\n");
    const sessions = await sessionDirectory();
    const manager = SessionManager.create(root, sessions);
    const events = recorderEvents(manager, root);
    const firstId = await events.prompt("Edit the file");
    await events.edit("file.txt", "preexisting", "first");
    events.answer("First edit done");
    const secondId = await events.prompt("Edit it again");
    await events.edit("file.txt", "first", "second");
    events.answer("Second edit done");
    await events.emit("agent_settled");

    const results = changes(manager);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.promptEntryId, firstId);
    assert.equal(results[0]?.state, "complete");
    assert.equal(results[0]?.files[0]?.path, "file.txt");
    assert.match(results[0]?.files[0]?.diff ?? "", /\+first/u);
    assert.match(results[0]?.files[0]?.diff ?? "", /-preexisting/u);
    assert.ok(
      results.every((result) =>
        result?.files.every((file) => file.path !== "untouched.txt"),
      ),
    );
    assert.equal(results[1]?.promptEntryId, secondId);
    assert.equal(results[1]?.state, "complete");
    assert.match(results[1]?.files[0]?.diff ?? "", /\+second/u);
    assert.match(results[1]?.files[0]?.diff ?? "", /-first/u);

    const file = manager.getSessionFile();
    assert.ok(file);
    assert.ok((await readFile(file, "utf8")).includes(WEB_TURN_CHANGES_ENTRY));
    const reopened = SessionManager.open(file, sessions);
    assert.deepEqual(changes(reopened), results);
  });

  test("recorder needs no Git baseline and ignores external changes", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    const noChangeId = await events.prompt("Inspect only");
    events.answer("Nothing changed");
    await events.emit("agent_settled");
    assert.deepEqual(changes(manager)[0], {
      version: 2,
      source: "file-tools",
      sessionId: manager.getSessionId(),
      promptEntryId: noChangeId,
      state: "complete",
      fileCount: 0,
      files: [],
      additions: 0,
      deletions: 0,
    });

    // File-tool evidence remains available without a Git repository.
    await rename(join(root, ".git"), join(root, ".git-disabled"));
    const unavailableId = await events.prompt("Write a new file");
    await events.write("hi.txt", "hi\n");
    await writeFile(join(root, "external.txt"), "external\n");
    events.answer("Written");
    await events.emit("agent_settled");
    const latest = changes(manager)[1];
    assert.equal(latest?.promptEntryId, unavailableId);
    assert.equal(latest?.state, "complete");
    assert.equal(latest?.fileCount, 1);
    assert.equal(latest?.files[0]?.path, "hi.txt");
    assert.equal(latest?.files[0]?.additions, 1);
  });

  test("write receipts describe each authorized operation while the turn keeps net changes", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await events.prompt("Create and revise notes");
    const created = await events.write("notes.txt", "first\nsecond\n");
    assert.ok("change" in created.details);
    assert.equal(created.details.change, "created");
    assert.match(created.details.diff, /^\+first$/mu);
    assert.match(created.details.diff, /^\+second$/mu);
    assert.equal("evidenceUnavailable" in created.details, false);

    const overwritten = await events.write("notes.txt", "second\nthird\n");
    assert.ok("change" in overwritten.details);
    assert.equal(overwritten.details.change, "overwritten");
    assert.match(overwritten.details.diff, /^-first$/mu);
    assert.match(overwritten.details.diff, /^\+third$/mu);
    assert.doesNotMatch(overwritten.details.diff, /^\+second$/mu);

    const unchanged = await events.write("notes.txt", "second\nthird\n");
    assert.deepEqual(unchanged.details, { change: "unchanged", diff: "" });
    const empty = await events.write("empty.txt", "");
    assert.deepEqual(empty.details, { change: "created", diff: "" });
    await events.emit("agent_settled");
    assert.equal(changes(manager)[0]?.additions, 2);
    assert.equal(changes(manager)[0]?.deletions, 0);
    assert.doesNotMatch(changes(manager)[0]?.files[0]?.diff ?? "", /first/u);

    await events.prompt("Rewrite notes in another turn");
    const later = await events.write("notes.txt", "fourth\n");
    assert.ok("evidenceUnavailable" in later.details);
    assert.equal("diff" in later.details, false);
    assert.equal("change" in later.details, false);
  });

  test("a write receipt never reads an unknown baseline and only reuses uninterrupted own writes", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await writeFile(join(root, "file.txt"), "private old contents\n");
    const promptEntryId = await events.prompt("Rewrite and revise");
    const first = await events.write("file.txt", "known replacement\n");
    assert.ok("evidenceUnavailable" in first.details);
    assert.doesNotMatch(JSON.stringify(first), /private old contents/u);
    const second = await events.write("file.txt", "known revision\n");
    assert.ok("change" in second.details);
    assert.equal(second.details.change, "overwritten");
    assert.match(second.details.diff, /^-known replacement$/mu);
    assert.match(second.details.diff, /^\+known revision$/mu);
    await writeFile(join(root, "file.txt"), "outside contents\n");
    const interrupted = await events.write("file.txt", "final\n");
    assert.ok("evidenceUnavailable" in interrupted.details);
    assert.equal("diff" in interrupted.details, false);
    assert.doesNotMatch(JSON.stringify(interrupted), /outside contents/u);
    await events.emit("agent_settled");
    const records = events.journal.select({
      sessionId: manager.getSessionId(),
      sessionPath: manager.getSessionFile()!,
      promptEntryId,
    });
    assert.ok(Array.isArray(records));
    assert.deepEqual(
      records.map((r) => ("reason" in r ? r.reason : "available")),
      ["concurrent_change", "available", "before_unavailable"],
    );
    assert.equal(changes(manager)[0]?.files[0]?.diff, "");
    assert.doesNotMatch(
      JSON.stringify(changes(manager)),
      /private old contents|outside contents/u,
    );
  });

  test("changing Git repositories without a file tool never manufactures edited files", async () => {
    const root = await repository();
    const nested = join(root, "nested");
    await mkdir(nested);
    const manager = SessionManager.create(nested, await sessionDirectory());
    const events = recorderEvents(manager, nested);
    const id = await events.prompt("Change the nested project");
    await execFileAsync("git", ["-C", nested, "init", "-b", "main"]);
    events.answer("Repository changed");
    await events.emit("agent_settled");
    assert.equal(changes(manager)[0]?.promptEntryId, id);
    assert.equal(changes(manager)[0]?.fileCount, 0);
  });

  test("large files retain identity and do not discard a small edit", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    const id = await events.prompt("Write a large change");
    const large = await events.write("large.txt", `${"x".repeat(300_000)}\n`);
    assert.ok("evidenceUnavailable" in large.details);
    assert.equal("diff" in large.details, false);
    await events.write("hi.txt", "hi\n");
    events.answer("Large change done");
    await events.emit("agent_settled");
    const result = changes(manager)[0];
    assert.equal(result?.promptEntryId, id);
    assert.equal(result?.state, "partial");
    assert.equal(result?.fileCount, 2);
    assert.equal(result?.files[0]?.path, "large.txt");
    assert.equal(result?.files[0]?.diffTruncated, true);
    assert.equal(result?.additions, 1);
    assert.equal(result?.files[0]?.statsUnavailable, "content_limit");
    assert.equal(result?.files[1]?.additions, 1);
  });

  test("binary writes remain successful without fabricated text diff receipts", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await events.prompt("Write binary data");
    const binary = await events.write("binary.txt", "text\0data");
    assert.ok("evidenceUnavailable" in binary.details);
    assert.equal("diff" in binary.details, false);
    assert.equal(
      await readFile(join(root, "binary.txt"), "utf8"),
      "text\0data",
    );
  });

  test("a 12000-file unborn workspace with 459 MiB of existing content records only the new file", async () => {
    const root = await sessionDirectory();
    await execFileAsync("git", ["-C", root, "init"]);
    const large = await open(join(root, "unrelated.bin"), "w");
    await large.truncate(459 * 1024 * 1024);
    await large.close();
    for (let offset = 0; offset < 12000; offset += 100) {
      await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          writeFile(join(root, `old-${offset + i}.txt`), "unrelated"),
        ),
      );
    }
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await events.prompt("Create hi.txt");
    await events.write("hi.txt", "hi\n");
    await events.emit("agent_settled");
    const result = changes(manager)[0];
    assert.equal(result?.source, "file-tools");
    assert.equal(result?.fileCount, 1);
    assert.equal(result?.files[0]?.path, "hi.txt");
    assert.equal(result?.additions, 1);
    assert.equal(result?.deletions, 0);
    assert.match(result?.files[0]?.diff ?? "", /\+hi/u);
  });

  test("multiple edits use net counts, restore-to-original disappears, aliases do not double count", async () => {
    const root = await repository();
    await symlink(join(root, "file.txt"), join(root, "alias.txt"));
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await events.prompt("Edit twice");
    await events.edit("file.txt", "initial", "middle");
    await events.edit("alias.txt", "middle", "final");
    await events.emit("agent_settled");
    assert.equal(changes(manager)[0]?.fileCount, 1);
    assert.equal(changes(manager)[0]?.additions, 1);
    assert.equal(changes(manager)[0]?.deletions, 1);
    assert.doesNotMatch(changes(manager)[0]?.files[0]?.diff ?? "", /middle/u);
    await events.prompt("Restore this turn's edits");
    await events.edit("file.txt", "final", "temporary");
    await events.edit("file.txt", "temporary", "final");
    await events.emit("agent_settled");
    assert.equal(changes(manager)[1]?.fileCount, 0);
  });

  test("overwrite does not read private old contents and external edits break net continuity", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await writeFile(join(root, "file.txt"), "private contents");
    await events.prompt("Overwrite");
    await events.write("file.txt", "replacement");
    await events.emit("agent_settled");
    assert.equal(
      changes(manager)[0]?.files[0]?.statsUnavailable,
      "before_unavailable",
    );
    assert.doesNotMatch(JSON.stringify(changes(manager)), /private contents/);
    await events.prompt("Edit with outside interference");
    await events.edit("file.txt", "replacement", "first");
    await writeFile(join(root, "file.txt"), "outside");
    await events.edit("file.txt", "outside", "last");
    await events.emit("agent_settled");
    assert.equal(
      changes(manager)[1]?.files[0]?.statsUnavailable,
      "concurrent_change",
    );
    assert.equal(changes(manager)[1]?.files[0]?.diff, "");
  });

  test("native failure and cancellation do not add files; completed edits remain when a later operation fails", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    await events.prompt("Write then fail");
    await events.write("hi.txt", "hi\n");
    await assert.rejects(
      events.write("cancelled.txt", "no", AbortSignal.abort()),
      /aborted/,
    );
    await assert.rejects(events.edit("missing.txt", "no", "yes"));
    await events.emit("agent_settled");
    assert.deepEqual(
      changes(manager)[0]?.files.map((file) => file.path),
      ["hi.txt"],
    );
  });

  test("cancellation after a write preserves changed-file evidence without a successful call receipt", async () => {
    const root = await repository();
    const manager = SessionManager.create(root, await sessionDirectory());
    const events = recorderEvents(manager, root);
    const promptEntryId = await events.prompt(
      "Write then observe cancellation",
    );
    const path = join(root, "cancelled-after-write.txt");
    const controller = new AbortController();
    // Deliver cancellation once the file exists, without racing a timer against I/O.
    const signal = new Proxy(controller.signal, {
      get(target, property) {
        if (property === "aborted" && existsSync(path)) controller.abort();
        return Reflect.get(target, property, target);
      },
    });
    await assert.rejects(events.write(path, "written\n", signal), /aborted/u);
    assert.equal(await readFile(path, "utf8"), "written\n");
    await events.emit("agent_settled");
    assert.equal(
      events.journal.select({
        sessionId: manager.getSessionId(),
        sessionPath: manager.getSessionFile()!,
        promptEntryId,
      }),
      "cancelled_after_write",
    );
    assert.equal(
      changes(manager)[0]?.files[0]?.path,
      "cancelled-after-write.txt",
    );
    assert.match(changes(manager)[0]?.files[0]?.diff ?? "", /^\+written$/mu);
    const last = manager.getBranch().at(-1);
    assert.ok(last?.type === "custom");
    assert.deepEqual(
      readTurnMutations(last.data, manager.getSessionId())?.facts.map(
        ({ at, ...fact }) => fact,
      ),
      [
        {
          toolCallId: "write",
          path: "cancelled-after-write.txt",
          seq: 1,
          afterHash: createHash("sha256").update("written\n").digest("hex"),
        },
      ],
    );
  });

  for (const mode of ["pass", "fail", "prefix", "override"] as const)
    test(
      "native Pi Session persists file evidence with Bash mode " + mode,
      async () => {
        const cwd = await sessionDirectory();
        const agentDir = await sessionDirectory();
        const manager = SessionManager.create(cwd, agentDir);
        const recorder = createTurnChangeRecorder(manager, cwd);
        if (mode === "prefix") {
          await mkdir(join(cwd, "other"));
          await writeFile(
            join(cwd, "other", "a.test.ts"),
            'import {test} from "bun:test"; test("other",()=>{});',
          );
        }
        const settingsManager = SettingsManager.inMemory(
          mode === "prefix" ? { shellCommandPrefix: "cd other" } : undefined,
          {
            projectTrusted: false,
          },
        );
        const loader = new DefaultResourceLoader({
          cwd,
          agentDir,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          noContextFiles: true,
          extensionFactories: [
            recorder.extension,
            (pi: ExtensionAPI) => {
              if (mode === "override")
                pi.registerTool({
                  ...createBashToolDefinition(cwd),
                  async execute() {
                    return {
                      content: [
                        {
                          type: "text",
                          text: "a.test.ts:\n(pass) works\n1 pass\n0 fail\nRan 1 test across 1 file.",
                        },
                      ],
                      structuredContent: { exit_code: 0 },
                      details: undefined,
                    };
                  },
                });
            },
            verificationObserver(
              manager,
              cwd,
              recorder.currentTurn,
              settingsManager,
            ),
          ],
        });
        await loader.reload();
        const faux = fauxProvider({
          api: "turn-evidence-fixture",
          provider: "turn-evidence-fixture",
          models: [{ id: "fixture", name: "Fixture", reasoning: false }],
        });
        faux.setResponses([
          fauxAssistantMessage(
            fauxToolCall(
              "write",
              { path: "hi.txt", content: "hi\n" },
              { id: "write-hi" },
            ),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage(
            fauxToolCall(
              "edit",
              { path: "hi.txt", edits: [{ oldText: "hi", newText: "hello" }] },
              { id: "edit-hi" },
            ),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("Created hi.txt"),
          fauxAssistantMessage(
            fauxToolCall(
              "write",
              {
                path: "a.test.ts",
                content:
                  mode === "fail" || mode === "prefix"
                    ? 'import {test} from "bun:test"; test("bad",()=>{throw Error("negative")});'
                    : 'import {test} from "bun:test"; test("works",()=>{});',
              },
              { id: "test-write" },
            ),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage(
            fauxToolCall(
              "bash",
              { command: "bun test a.test.ts" },
              { id: "run-test" },
            ),
            { stopReason: "toolUse" },
          ),
          fauxAssistantMessage("Tested."),
        ]);
        const modelRuntime = await ModelRuntime.create({
          authPath: join(agentDir, "auth.json"),
          modelsPath: join(agentDir, "models.json"),
        });
        modelRuntime.registerNativeProvider(faux.provider);
        await modelRuntime.setRuntimeApiKey(
          "turn-evidence-fixture",
          "fixture-key",
        );
        const { session } = await createAgentSessionFromServices({
          services: {
            cwd,
            agentDir,
            settingsManager,
            modelRuntime,
            resourceLoader: loader,
            diagnostics: [],
          },
          sessionManager: manager,
          model: faux.getModel(),
          tools: ["write", "edit", "bash"],
          customTools: [recorder.writeTool, recorder.editTool],
        });
        try {
          await session.prompt("Create a file and change its greeting");
          const result = changes(manager);
          assert.equal(result.length, 1);
          assert.equal(result[0]?.version, 2);
          assert.equal(result[0]?.fileCount, 1);
          assert.equal(result[0]?.additions, 1);
          assert.equal(result[0]?.deletions, 0);
          assert.match(result[0]?.files[0]?.diff ?? "", /\+hello/u);
          assert.equal(await readFile(join(cwd, "hi.txt"), "utf8"), "hello\n");
          const writeResult = manager
            .getBranch()
            .find(
              (entry) =>
                entry.type === "message" &&
                entry.message.role === "toolResult" &&
                entry.message.toolCallId === "write-hi",
            );
          assert.ok(
            writeResult?.type === "message" &&
              writeResult.message.role === "toolResult",
          );
          assert.equal(writeResult.message.isError, false);
          const details = writeResult.message.details as {
            change?: string;
            diff?: string;
          };
          assert.equal(details.change, "created");
          assert.match(details.diff ?? "", /^\+hi$/mu);
          assert.doesNotMatch(details.diff ?? "", /hello/u);
          if (mode === "pass") {
            const release = registerExecutionControl(
              manager,
              createExecutionAuthority(),
            );
            try {
              const undo = createTurnUndo(
                recorder.journal,
                workspaceObserver(cwd),
                workspaceUndoPublisher(cwd),
              );
              const request = {
                sessionId: manager.getSessionId(),
                sessionPath: manager.getSessionFile()!,
                promptEntryId: result[0]!.promptEntryId,
              };
              const leaf = manager.getLeafId()!;
              const preview = await undo.run(
                { ...request, mode: "preview" },
                manager,
                leaf,
                () => undefined,
                () => assert.fail(),
              );
              assert.equal(
                preview.files[0]?.action,
                "delete",
                JSON.stringify(preview),
              );
              if (process.platform !== "win32") {
                const applied = await undo.run(
                  {
                    ...request,
                    mode: "apply",
                    previewId: preview.previewId!,
                    expectedCurrentHashes: {
                      "hi.txt": preview.files[0]!.currentHash,
                    },
                  },
                  manager,
                  leaf,
                  () => undefined,
                  (paths) => assert.deepEqual(paths, ["hi.txt"]),
                );
                assert.equal(applied.ok, true, JSON.stringify(applied));
                await assert.rejects(stat(join(cwd, "hi.txt")), {
                  code: "ENOENT",
                });
              }
            } finally {
              release();
            }
          }
          await session.prompt("Write and run a test");
          const file = manager.getSessionFile();
          assert.ok(file);
          const shellScope = {
            sessionId: manager.getSessionId(),
            sessionPath: file,
            promptEntryId: changes(manager).at(-1)!.promptEntryId,
          };
          const records = recorder.journal.select(shellScope);
          assert.equal(records, "opaque_mutation");
          const reopened = SessionManager.open(file, agentDir);
          assert.equal(
            createTurnChangeRecorder(reopened, cwd).journal.select(shellScope),
            "unavailable",
          );
          const index = collectReviewEvidence(reopened.getBranch(), {
            cwd: manager.getCwd(),
            sessionId: manager.getSessionId(),
          });
          const hash = createHash("sha256")
            .update(await readFile(join(cwd, "a.test.ts")))
            .digest("hex");
          const projected = projectReviewEvidence(
            index,
            [{ path: "a.test.ts", status: "added" }],
            new Map([["a.test.ts", hash]]),
          );
          assert.equal(
            projected.runs[0]?.exitCode,
            mode === "fail" ? 1 : 0,
            JSON.stringify(projected),
          );
          if (mode === "prefix" || mode === "override") {
            assert.equal(projected.runs[0]?.scope, "unscoped");
            assert.equal(projected.runs[0]?.incomplete, true);
          }
          assert.equal(
            projected.files[0]?.status,
            mode === "pass"
              ? "fresh"
              : mode === "fail"
                ? "failed"
                : "inconclusive",
            JSON.stringify(projected),
          );
          const restored = reopened
            .getBranch()
            .find((entry) => entry.id === writeResult.id);
          assert.ok(
            restored?.type === "message" &&
              restored.message.role === "toolResult",
          );
          assert.deepEqual(restored.message.details, details);
          assert.equal(restored.message.isError, false);
        } finally {
          session.dispose();
        }
      },
    );
});

test("native preimages survive compaction, stay outside history and expire on branch replacement", async () => {
  const root = await repository();
  const manager = SessionManager.inMemory(root);
  const events = recorderEvents(manager, root);
  const sessionId = manager.getSessionId();
  const scope = {
    sessionId,
    sessionPath: `current:${sessionId}`,
    promptEntryId: await events.prompt("revise"),
  };
  await events.edit("file.txt", "initial", "middle");
  await events.edit("file.txt", "middle", "last");
  await events.emit("agent_settled");
  manager.appendCompaction("summary", manager.getLeafId(), 100);
  const records = events.journal.select(scope);
  assert.ok(Array.isArray(records));
  const current = await workspaceObserver(root)("file.txt");
  const plan = planUndo(records, new Map([["file.txt", current]]));
  assert.deepEqual(plan.operations[0]?.bytes, Buffer.from("initial\n"));
  assert.doesNotMatch(
    JSON.stringify(changes(manager)),
    /middle|beforeBytes|previewId/,
  );
  const opaque = { ...scope, promptEntryId: await events.prompt("shell") };
  await events.emit("tool_call", { toolName: "bash", toolCallId: "opaque" });
  await events.emit("agent_settled");
  assert.equal(events.journal.select(opaque), "unavailable");
  assert.equal(
    events.journal.select({ ...scope, path: "file.txt" }),
    "opaque_mutation",
  );
  await events.emit("session_tree");
  assert.equal(events.journal.select(scope), "unavailable");
});

test("created-file deletion requires uninterrupted ownership even when bytes match", async (t) => {
  const root = await repository();
  const manager = SessionManager.inMemory(root);
  const events = recorderEvents(manager, root);
  t.after(registerExecutionControl(manager, createExecutionAuthority()));
  const undo = createTurnUndo(
    events.journal,
    workspaceObserver(root),
    workspaceUndoPublisher(root),
  );
  const sessionId = manager.getSessionId();
  const promptEntryId = await events.prompt("create");
  const changedPaths =
    process.platform === "win32"
      ? ["replaced", "returned"]
      : ["replaced", "mode", "returned"];
  for (const path of [...changedPaths, "owned"]) await events.write(path, "A");
  await events.emit("agent_settled");
  const preview = (path: string) =>
    undo.run(
      {
        sessionId,
        sessionPath: "current:" + sessionId,
        promptEntryId,
        path,
        mode: "preview",
      },
      manager,
      "leaf",
      () => undefined,
      () => assert.fail(),
    );
  assert.equal((await preview("owned")).files[0]?.action, "delete");
  await writeFile(join(root, "replacement"), "A");
  await rename(join(root, "replacement"), join(root, "replaced"));
  if (process.platform !== "win32") await chmod(join(root, "mode"), 0o711);
  await events.prompt("edit");
  await events.edit("returned", "A", "B");
  await events.emit("agent_settled");
  await writeFile(join(root, "returned"), "A");
  for (const path of changedPaths) {
    const result = await preview(path);
    assert.equal(result.reason, "concurrent_change");
    assert.deepEqual(result.files, []);
  }
  assert.equal((await preview("owned")).canApply, true);
});

test("opaque effects survive narrowing, later turns and out-of-turn bash while inspections stay safe", async () => {
  const root = await repository();
  const manager = SessionManager.inMemory(root);
  const events = recorderEvents(manager, root);
  const sessionId = manager.getSessionId();
  for (const kind of ["shell", "child", "outside"]) {
    const promptEntryId = await events.prompt("create");
    await events.write(kind, "A");
    const selection = {
      sessionId,
      sessionPath: "current:" + sessionId,
      promptEntryId,
      path: kind,
      mutationSeq: 1,
    };
    await events.emit("tool_call", {
      toolName: "bash",
      input: { command: "git status" },
    });
    if (kind === "shell")
      await events.emit("tool_call", {
        toolName: "bash",
        input: { command: "touch a" },
      });
    await events.emit("agent_settled");
    if (kind !== "shell") {
      await events.emit("user_bash", { command: "ls" });
      assert.ok(Array.isArray(events.journal.select(selection)));
      if (kind === "outside")
        await events.emit("user_bash", { command: "touch b" });
      else {
        await events.prompt("delegate");
        await events.emit("tool_call", {
          toolName: "agent",
          input: { op: "spawn" },
        });
        await events.emit("agent_settled");
      }
    }
    assert.equal(events.journal.select(selection), "opaque_mutation");
  }
});

test("clearing while the final fingerprint is suspended prevents late evidence", async () => {
  const root = await repository();
  const manager = SessionManager.inMemory(root);
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const events = recorderEvents(manager, root, {
    finalFingerprint: async (path) => {
      entered.resolve();
      await resume.promise;
      return fileStamp(await stat(path, { bigint: true }));
    },
  });
  await events.prompt("create");
  const write = events.write("late", "durable");
  await entered.promise;
  events.journal.clear();
  resume.resolve();
  await write;
  await events.emit("agent_settled");
  assert.equal(await readFile(join(root, "late"), "utf8"), "durable");
  assert.equal(events.journal.bytes, 0);
  assert.deepEqual(changes(manager), []);
});
