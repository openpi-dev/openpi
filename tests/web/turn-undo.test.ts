import assert from "node:assert/strict";
import test from "node:test";
import {
  chmod,
  stat,
  readFile,
  readdir,
  rename,
  link,
  mkdtemp,
  writeFile,
  symlink,
  rm,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scope, preview, add, store } from "./turn-undo-fixture.ts";
import {
  isTurnUndoRequest,
  type TurnUndoResult,
} from "../../web/protocol/turn-undo.ts";
import { UndoJournal } from "../../web/runtime/turn-undo-journal.ts";
import { mergeUndo } from "../../web/runtime/turn-undo-merge.ts";
import { createTurnUndo } from "../../web/runtime/turn-undo.ts";
import {
  fileStamp,
  workspaceObserver,
  workspaceUndoPublisher,
  hashBytes,
} from "../../web/runtime/turn-undo-fs.ts";

test("FIFO charges both images and forgets old tombstones without resurrecting partial turns", () => {
  const j = new UndoJournal();
  const max = "a".repeat(256 * 1024);
  const turn = (n: number) => ({ ...scope, promptEntryId: String(n) });
  for (let n = 0; n < 17; n++) add(j, "a", max, max, 1, turn(n));
  assert.equal(j.bytes, 8 * 1024 * 1024);
  assert.equal(j.select(turn(0)), "evicted");
  assert.ok(Array.isArray(j.select(turn(1))));
  j.clear();
  for (let n = 0; n < 193; n++) add(j, "a" + n, null, "A", 1, turn(n));
  assert.equal(j.bytes, 64);
  assert.equal(j.select(turn(0)), "unavailable");
  assert.equal(j.select(turn(1)), "evicted");
  assert.ok(Array.isArray(j.select(turn(129))));
  j.clear();
  add(j, "large", "", max + "!");
  assert.equal(j.bytes, 0);
  assert.equal(
    (j.select(scope)[0] as { reason: string }).reason,
    "content_limit",
  );
  const oneTurn = { ...scope };
  for (let n = 1; n <= 200; n++) add(j, "a", "a", "b", n, oneTurn);
  assert.equal(j.select(scope), "evicted");
});

test("strict merge preserves Unicode, BOM, CRLF, deleted lines, and no final newline", () => {
  const merge = (a: string, b: string, c: string) =>
    mergeUndo(Buffer.from(a), Buffer.from(b), Buffer.from(c));
  const result = merge(
    "\ufeffpre\r\nB\nspace\r\nx\ny",
    "\ufeffpre\r\nB\nspace\r\n人工🧪",
    "\ufeffpre\r\nA\r\nspace\r\nx\ny",
  );
  assert.deepEqual(result, {
    bytes: Buffer.from("\ufeffpre\r\nA\r\nspace\r\n人工🧪"),
    preservedHunks: 1,
  });
  assert.deepEqual(merge("a\nb\nc", "a\nhuman\nc", "a\nold\nc"), {
    reason: "conflict",
    base: { start: 1, end: 2 },
    current: { start: 1, end: 2 },
    inverse: { start: 1, end: 2 },
  });
  assert.deepEqual(merge("a\na\nb", "a\nb", "a\na\nc"), {
    reason: "ambiguous_merge",
  });
  assert.deepEqual(merge("a\nb", "a\nx\nb", "a\ny\nb"), {
    reason: "conflict",
    base: { start: 1, end: 1 },
    current: { start: 1, end: 2 },
    inverse: { start: 1, end: 2 },
  });
  assert.deepEqual(merge("a\n".repeat(5001), "a", "b"), {
    reason: "work_limit",
  });
  assert.deepEqual(
    mergeUndo(Buffer.from("b"), Buffer.from([255]), Buffer.from("a")),
    { reason: "binary" },
  );
});

function confirm(result: TurnUndoResult, selection = scope) {
  assert.ok(result.canApply && result.previewId, JSON.stringify(result));
  return {
    ...selection,
    mode: "apply" as const,
    previewId: result.previewId,
    expectedCurrentHashes: Object.fromEntries(
      result.files.map((f) => [f.path, f.currentHash]),
    ),
  };
}
test("atomic exact reverse restores empty existing files, deletes unchanged creations and consumes a grant once", async () => {
  const s = store();
  add(s.journal, "a", "", "B");
  add(s.journal, "b", null, "C", 2);
  s.save("a", "B");
  s.save("b", "C");
  const request = confirm(await s.run());
  assert.equal(s.read("a")?.toString(), "B");
  assert.equal((await s.run(request)).ok, true);
  assert.deepEqual(s.read("a"), Buffer.alloc(0));
  assert.equal(s.read("b"), undefined);
  assert.deepEqual(s.invalidated, [["b", "a"]]);
  assert.equal((await s.run(request)).reason, "stale_preview");
  assert.equal((await s.run()).reason, "already_applied");
  assert.equal(s.authority.snapshot().counts.completed, 1);
});
test("reverse repeated edits newest first, retaining earlier and later human bytes", async () => {
  const s = store();
  const lines = Array.from({ length: 60 }, (_, i) =>
    i === 0 ? "\ufeffhuman before\r\n" : i === 59 ? "tail" : i + "\r\n",
  );
  const b = lines.map((l, i) => (i >= 4 && i < 25 ? "B" + l : l));
  const c = b.map((l, i) => (i === 6 ? "C" + l : l));
  add(s.journal, "file", lines.join(""), b.join(""));
  add(s.journal, "file", b.join(""), c.join(""), 7);
  const human = (l: string, i: number) =>
    i >= 39 && i < 55 ? "人工" + i + "\n" : l;
  s.save("file", c.map(human).join(""));
  const p = await s.run();
  assert.equal(p.files[0]?.action, "merge");
  assert.equal((await s.run(confirm(p))).ok, true);
  assert.deepEqual(s.read("file"), Buffer.from(lines.map(human).join("")));
});
test("modified creation, missing and overlapping files veto the entire selection", async () => {
  const s = store();
  add(s.journal, "new", null, "new");
  add(s.journal, "a", "A", "B", 2);
  add(s.journal, "b", "A", "B", 3);
  s.save("new", "human");
  s.save("a", "human");
  const result = await s.run();
  assert.deepEqual(
    result.refused.map((r) => r.reason),
    ["missing", "conflict", "created_file_modified"],
  );
  assert.equal(result.canApply, false);
  assert.equal(s.read("new")?.toString(), "human");
  assert.equal(s.read("a")?.toString(), "human");
  assert.equal(s.authority.snapshot().counts.completed, 0);
});
test("preview binds authority, scope, identity and hash; publication rechecks the second target", async () => {
  const s = store();
  for (const path of ["a", "b"]) {
    add(s.journal, path, "old", "new");
    s.save(path, "new");
  }
  const request = async () => confirm(await s.run());
  const expired = await request();
  s.authority.pauseWrites();
  assert.equal((await s.run()).reason, "authority_revoked");
  s.authority.resumeWrites();
  assert.equal((await s.run(expired)).ok, false);
  s.authority.setPlanning(true);
  assert.equal((await s.run()).reason, "authority_revoked");
  s.authority.setPlanning(false);
  const running = s.authority.registerEffect("child_write");
  assert.equal((await s.run()).reason, "busy");
  s.authority.settleEffect(running, "completed");
  assert.equal(
    (await s.run({ ...preview, sessionPath: "other" })).reason,
    "unavailable",
  );
  assert.equal(
    (await s.run({ ...(await request()), expectedCurrentHashes: {} })).ok,
    false,
  );
  assert.equal((await s.run({ ...(await request()), path: "b" })).ok, false);
  const changed = await request();
  s.save("a", "outside");
  assert.equal((await s.run(changed)).ok, false);
  s.save("a", "new");
  s.interrupt(() => s.save("b", "human"));
  assert.equal((await s.run(await request())).reason, "concurrent_change");
  assert.equal(s.read("a")?.toString(), "new");
  assert.equal(s.read("b")?.toString(), "human");
  assert.deepEqual(s.invalidated, []);
  s.save("b", "new");
  s.interrupt(s.dispose);
  assert.equal((await s.run(await request())).reason, "authority_revoked");
  assert.equal(s.read("a")?.toString(), "new");
});
test("real disk refuses symlinks, aliases, non-files, binary and unsupported publication", {
  skip: process.platform === "win32",
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "undo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const read = workspaceObserver(root);
  await mkdir(join(root, "d"));
  await writeFile(join(root, "d/a"), "B");
  await symlink("d", join(root, "dir"));
  await symlink("d/a", join(root, "alias"));
  for (const path of ["dir/a", "alias", "d", "../d/a"])
    assert.equal(await read(path), "unsafe_path");
  const s = store();
  add(
    s.journal,
    "d/a",
    "A",
    "B",
    1,
    undefined,
    fileStamp(await stat(join(root, "d/a"), { bigint: true })),
  );
  const undo = createTurnUndo(s.journal, read);
  const run = () =>
    undo.run(
      preview,
      s.owner,
      "leaf",
      () => undefined,
      () => assert.fail(),
    );
  const result = await run();
  assert.equal(result.reason, "atomic_cas_unavailable");
  assert.deepEqual(result.files, []);
  await writeFile(join(root, "second"), "human");
  add(
    s.journal,
    "second",
    "old",
    "human",
    2,
    undefined,
    fileStamp(await stat(join(root, "second"), { bigint: true })),
  );
  assert.equal((await run()).reason, "atomic_batch_unavailable");
  assert.deepEqual(
    await read("second").then((r) => (typeof r === "string" ? r : r.bytes)),
    Buffer.from("human"),
  );
  await link(join(root, "d/a"), join(root, "hard"));
  assert.equal(await read("d/a"), "unsafe_path");
  await writeFile(join(root, "bad"), Buffer.from([255]));
  assert.equal(await read("bad"), "binary");
  await writeFile(join(root, "big"), Buffer.alloc(262145));
  assert.equal(await read("big"), "content_limit");
});
test("protocol rejects untrusted content, traversal, unbound sequence and incomplete CAS", () => {
  assert.ok(isTurnUndoRequest(preview));
  for (const patch of [
    { path: "../a" },
    { path: "/tmp/file" },
    { mutationSeq: 1 },
    { content: "bytes" },
    { mode: "apply" },
    { previewId: "id" },
    {
      mode: "apply",
      previewId: "id",
      expectedCurrentHashes: { a: "not a hash" },
    },
  ])
    assert.equal(isTurnUndoRequest({ ...preview, ...patch }), false);
});

test("single mutation undo retains an independent later edit and leaves other paths intact", async () => {
  const s = store();
  add(s.journal, "a", "A\nbase", "B\nbase");
  add(s.journal, "b", "1", "2", 2);
  s.save("a", "B\nlater");
  s.save("b", "2");
  const selection = { ...scope, path: "a", mutationSeq: 1 };
  const request = confirm(
    await s.run({ ...selection, mode: "preview" }),
    selection,
  );
  assert.equal((await s.run(request)).ok, true);
  assert.deepEqual(s.read("a"), Buffer.from("A\nlater"));
  assert.equal(s.read("b")?.toString(), "2");
  assert.equal((await s.run()).reason, "already_applied");
});

test("indeterminate publication invalidates Review and prevents further writes", async () => {
  const s = store();
  add(s.journal, "a", "old", "new");
  s.save("a", "new");
  s.interrupt(() => {
    throw Error("lost acknowledgement");
  });
  const result = await s.run(confirm(await s.run()));
  assert.equal(result.reason, "unknown");
  assert.equal(result.files[0]?.outcome, "unchanged");
  assert.deepEqual(s.invalidated, [["a"]]);
  assert.equal(s.authority.snapshot().counts.unknown, 1);
  assert.equal(s.authority.captureAuthority().isEffectAuthorized(), false);
  assert.throws(() => s.authority.captureAuthority().authorize(), /denied/);
  const records = s.journal.select(scope);
  assert.ok(
    Array.isArray(records) &&
      records.every((r) => !("applied" in r && r.applied)),
  );
  assert.equal((await s.run()).reason, "busy");
});

test("ambiguous insertions at adjacent replacements conflict, simple replacements merge", () => {
  const merge = (current: string, inverse: string) =>
    mergeUndo(
      Buffer.from("a\nb\n"),
      Buffer.from(current),
      Buffer.from(inverse),
    );
  assert.deepEqual(merge("a\nH\nB\n", "A\nT\nb\n"), {
    reason: "conflict",
    base: { start: 1, end: 1 },
    current: { start: 1, end: 3 },
    inverse: { start: 0, end: 2 },
  });
  assert.deepEqual(merge("a\nB\n", "A\nb\n"), {
    bytes: Buffer.from("A\nB\n"),
    preservedHunks: 1,
  });
});
test("net-zero turn never publishes or invalidates verification", async () => {
  const s = store();
  add(s.journal, "a", "A", "B");
  add(s.journal, "a", "B", "A", 2);
  s.save("a", "A");
  assert.equal((await s.run()).reason, "unchanged");
  assert.deepEqual(s.invalidated, []);
});
async function disk(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "undo-disk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const read = workspaceObserver(root);
  const file = (path: string) => join(root, path);
  await mkdir(file("d"));
  const ops = await Promise.all(
    ["d/a", "d/b"].map(async (path) => {
      await writeFile(file(path), "after");
      await chmod(file(path), 0o751);
      const image = await read(path);
      assert.ok(typeof image !== "string");
      return {
        path,
        identity: image.identity,
        currentHash: hashBytes(image.bytes),
        bytes: Buffer.from("before"),
      };
    }),
  );
  return { root, file, ops };
}
test("POSIX publisher preserves mode, replaces inode and quarantines a proven creation", {
  skip: process.platform === "win32",
}, async (t) => {
  const { root, file, ops } = await disk(t);
  const before = await stat(file("d/a"));
  const b = ops[1]!;
  const result = await workspaceUndoPublisher(root).apply(
    [ops[0]!, { ...b, bytes: null, creationIdentity: b.identity }],
    () => true,
  );
  assert.equal(result.outcome, "completed");
  const after = await stat(file("d/a"));
  assert.equal(after.mode, before.mode);
  assert.notEqual(after.ino, before.ino);
  assert.equal(await readFile(file("d/a"), "utf8"), "before");
  assert.deepEqual(await readdir(file("d")), ["a"]);
});
for (const race of ["replace", "symlink", "directory", "mode"])
  test("batch preflight refuses " + race, {
    skip: process.platform === "win32",
  }, async (t) => {
    const { root, file, ops } = await disk(t);
    if (race === "directory") {
      await rename(file("d"), file("orig"));
      await mkdir(file("d"));
      for (const name of ["a", "b"])
        await rename(file("orig/" + name), file("d/" + name));
    } else if (race === "mode") await chmod(file("d/b"), 0o700);
    else {
      await rename(file("d/b"), file("old"));
      if (race === "replace") await writeFile(file("d/b"), "after");
      else await symlink("../old", file("d/b"));
    }
    const result = await workspaceUndoPublisher(root).apply(ops, () => true);
    assert.equal(result.outcome, "concurrent_change");
    assert.equal(await readFile(file("d/a"), "utf8"), "after");
  });
for (const save of [false, true])
  test("failure on second target " +
    (save ? "never rolls back a later save" : "restores the first target"), {
    skip: process.platform === "win32",
  }, async (t) => {
    const { root, file, ops } = await disk(t);
    const publisher = workspaceUndoPublisher(root, async (path) => {
      assert.equal(await readFile(file(path), "utf8"), "before");
      await writeFile(file("d/b"), "external");
      if (save) await writeFile(file(path), "human");
    });
    const result = await publisher.apply(ops, () => true);
    assert.equal(result.outcome, save ? "rollback_refused" : "rolled_back");
    assert.equal(result.targets.get("d/a"), result.outcome);
    assert.equal(result.targets.get("d/b"), "concurrent_change");
    assert.equal(await readFile(file("d/a"), "utf8"), save ? "human" : "after");
    assert.equal(await readFile(file("d/b"), "utf8"), "external");
    const recoveries = (await readdir(file("d"))).filter((n) =>
      n.startsWith(".openpi-undo-"),
    );
    assert.equal(recoveries.length, save ? 1 : 0);
    if (save)
      assert.equal(await readFile(file("d/" + recoveries[0]), "utf8"), "after");
  });

test("uncertain apply blocks ordinary native and child dispatch at the shared authority", async (t) => {
  const { SessionManager, createWriteToolDefinition } = await import(
    "@earendil-works/pi-coding-agent"
  );
  const { createToolCallTimeoutGuard } = await import(
    "../../extensions/shared/tool-call-timeout.ts"
  );
  const { registerExecutionControl } = await import(
    "../../extensions/shared/execution-control.ts"
  );
  const { createTurnChangeRecorder } = await import(
    "../../web/runtime/turn-changes.ts"
  );
  const root = await mkdtemp(join(tmpdir(), "undo-disk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = (path: string) => join(root, path);
  const manager = SessionManager.inMemory(root);
  const s = store();
  t.after(registerExecutionControl(manager, s.authority));
  const native = createTurnChangeRecorder(manager, root).writeTool;
  add(s.journal, "a", "A", "B");
  s.save("a", "B");
  s.interrupt(() => {
    throw Error("lost");
  });
  assert.equal((await s.run(confirm(await s.run()))).reason, "unknown");
  const write = createWriteToolDefinition(root);
  const child: import("@earendil-works/pi-coding-agent").ToolDefinition = {
    name: "write",
    label: "write",
    description: "child write",
    parameters: write.parameters,
    execute: (id, _params, signal, _update, ctx) =>
      write.execute(
        id,
        { path: "blocked", content: "oops" },
        signal,
        undefined,
        ctx,
      ),
  };
  createToolCallTimeoutGuard(undefined, undefined, {
    authority: s.authority.captureAuthority(),
    observational: () => false,
  }).apply({ getAllTools: () => [child], getToolDefinition: () => child });
  for (const tool of [native, child]) {
    await assert.rejects(
      tool.execute(
        "write",
        { path: "blocked", content: "oops" },
        undefined,
        undefined,
        undefined!,
      ),
      /revoked/iu,
    );
    await assert.rejects(stat(file("blocked")), { code: "ENOENT" });
  }
});

test("revocation after quarantining restores the creation without overwriting a recreated path", {
  skip: process.platform === "win32",
}, async (t) => {
  for (const recreate of [false, true]) {
    const { root, file, ops } = await disk(t);
    const a = ops[0]!;
    let open = true;
    const publisher = workspaceUndoPublisher(root, async (path) => {
      if (recreate) await writeFile(file(path), "new owner");
      open = false;
    });
    const result = await publisher.apply(
      [{ ...a, bytes: null, creationIdentity: a.identity }, ops[1]!],
      () => open,
    );
    assert.equal(result.outcome, recreate ? "rollback_refused" : "rolled_back");
    assert.equal(
      await readFile(file(a.path), "utf8"),
      recreate ? "new owner" : "after",
    );
  }
});

test("alias publishers serialize through reconciliation and release the workspace after reversal", {
  skip: process.platform === "win32",
}, async (t) => {
  const { root, file, ops } = await disk(t);
  await symlink(root, file("alias"));
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const first = workspaceUndoPublisher(root, async () => {
    entered.resolve();
    await resume.promise;
  }).apply([ops[0]!], () => true);
  await Promise.race([
    entered.promise,
    first.then(() =>
      assert.fail("first publication did not reach reconciliation"),
    ),
  ]);
  let allowed = true;
  const second = workspaceUndoPublisher(file("alias")).apply(
    [ops[1]!],
    () => allowed,
  );
  allowed = false;
  resume.resolve();
  assert.equal((await first).outcome, "completed");
  assert.equal((await second).outcome, "authority_revoked");
  assert.equal(await readFile(file("d/b"), "utf8"), "after");
  assert.equal(
    (await workspaceUndoPublisher(file("alias")).apply([ops[1]!], () => true))
      .outcome,
    "completed",
  );
});

test("lost acknowledgement distinguishes verified absence from an inaccessible target", async () => {
  for (const missing of [true, false]) {
    const s = store();
    add(s.journal, "a", null, "A");
    s.save("a", "A");
    let interrupted = false;
    const undo = createTurnUndo(
      s.journal,
      async (path) =>
        interrupted ? (missing ? "missing" : "unsafe_path") : s.observe(path),
      {
        batch: true,
        apply() {
          interrupted = true;
          return "unknown";
        },
      },
    );
    const run = (
      request: import("../../web/protocol/turn-undo.ts").TurnUndoRequest,
    ) =>
      undo.run(
        request,
        s.owner,
        "leaf",
        () => undefined,
        () => {},
      );
    const result = await run(confirm(await run(preview)));
    assert.equal(result.files[0]?.outcome, missing ? "confirmed" : "unknown");
    const records = s.journal.select(scope);
    if (missing)
      assert.ok(
        Array.isArray(records) &&
          records.some((r) => "applied" in r && r.applied),
      );
    else assert.equal(records, "unknown");
  }
});
