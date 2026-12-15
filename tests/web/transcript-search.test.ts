import assert from "node:assert/strict";
import fs, {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  searchWebTranscripts,
  type WebTranscriptSearchSession,
} from "../../web/search/transcript-search.ts";

function line(value: unknown) {
  return `${JSON.stringify(value)}\n`;
}

function header(id: string, cwd: string) {
  return {
    type: "session",
    version: 3,
    id,
    cwd,
    timestamp: "2026-01-01T00:00:00.000Z",
  };
}

function message(
  id: string,
  parentId: string | null,
  role: string,
  content: unknown,
  timestamp: number,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message: { role, content, timestamp, ...extra },
  };
}

function session(
  id: string,
  path: string,
  cwd: string,
  overrides: Partial<WebTranscriptSearchSession> = {},
): WebTranscriptSearchSession {
  return {
    id,
    path,
    cwd,
    modified: "2026-01-01T00:00:00.000Z",
    source: "web",
    ...overrides,
  };
}

test("searches a Session file written by Pi", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-pi-"));
  const sessionDirectory = join(root, "sessions");
  try {
    const manager = SessionManager.create(root, sessionDirectory);
    manager.appendMessage({
      role: "user",
      content: "Pi persisted a quasar marker",
      timestamp: 1,
    });
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "confirmed quasar" }],
      api: "openai-responses",
      provider: "fixture",
      model: "fixture",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0,
        },
      },
      stopReason: "stop",
      timestamp: 2,
    });
    const path = manager.getSessionFile();
    assert.ok(path);

    const result = await searchWebTranscripts({
      query: "quasar",
      sessions: [
        session(manager.getSessionId(), path, root, { source: "terminal" }),
      ],
      allowedSessionRoots: [sessionDirectory],
      allowedWorkspaces: [root],
      // This verifies Pi persistence compatibility; deadline behavior has its own test.
      now: () => 0,
    });

    assert.equal(result.partial, false, result.partialReasons.join(", "));
    assert.deepEqual(
      result.matches.map((match) => [match.source, match.sessionSource]),
      [
        ["assistant", "terminal"],
        ["user", "terminal"],
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("searches user and assistant evidence without indexing tool payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-search-"));
  const path = join(root, "session.jsonl");
  try {
    await writeFile(
      path,
      [
        header("session-1", root),
        message("user-1", null, "user", "Find NEEDLE in the haystack", 1),
        {
          type: "model_change",
          id: "model-1",
          parentId: "user-1",
          timestamp: new Date(1).toISOString(),
          provider: "fixture",
          modelId: "fixture",
        },
        message(
          "assistant-1",
          "model-1",
          "assistant",
          [
            { type: "text", text: "I found the needle." },
            {
              type: "toolCall",
              id: "call-1",
              name: "rg",
              arguments: { pattern: "needle", path: "src" },
            },
          ],
          2,
        ),
        message(
          "result-1",
          "assistant-1",
          "toolResult",
          [{ type: "text", text: "src/a.ts: needle\u001b[31m\u202e" }],
          3,
          { toolName: "rg", toolCallId: "call-1" },
        ),
      ]
        .map(line)
        .join(""),
    );

    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [session("session-1", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
    });

    assert.equal(result.partial, false);
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.matches.length, 2);
    assert.deepEqual(
      new Set(result.matches.map((match) => match.source)),
      new Set(["user", "assistant"]),
    );
    assert.ok(result.matches.every((match) => match.turnId === "user-1"));
    assert.ok(
      result.matches.every((match) => match.snippetFormat === "plain-text"),
    );
    assert.equal(result.matches[0]?.messageId, "assistant-1");
    assert.doesNotMatch(result.matches[0]?.snippet ?? "", /[\u001b\u202e]/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tool arguments and results never enter searchable snippets", async () => {
  const root = await mkdtemp(
    join(tmpdir(), "openpi-transcript-search-secret-"),
  );
  const path = join(root, "session.jsonl");
  try {
    await writeFile(
      path,
      [
        header("session-secret", root),
        message(
          "assistant-secret",
          null,
          "assistant",
          [
            {
              type: "toolCall",
              id: "call-secret",
              name: "curl",
              arguments: { authorization: "Bearer very-secret-token" },
            },
          ],
          1,
        ),
        message(
          "result-secret",
          "assistant-secret",
          "toolResult",
          [{ type: "text", text: "apiKey=another-secret" }],
          2,
          { toolName: "curl", toolCallId: "call-secret" },
        ),
      ]
        .map(line)
        .join(""),
    );

    const result = await searchWebTranscripts({
      query: "secret",
      sessions: [session("session-secret", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
    });
    assert.equal(result.matches.length, 0);
    assert.ok(
      result.matches.every(
        (match) =>
          !match.snippet.includes("very-secret-token") &&
          !match.snippet.includes("another-secret"),
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps snippets UTF-8 bounded and centered near a late match", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-snippet-"));
  const path = join(root, "session.jsonl");
  try {
    await writeFile(
      path,
      `${line(header("session-1", root))}${line(
        message(
          "user-1",
          null,
          "user",
          `${"前".repeat(100)} needle ${"后".repeat(100)}`,
          1,
        ),
      )}`,
    );
    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [session("session-1", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
      limits: { maxSnippetBytes: 48 },
    });

    const match = result.matches[0];
    assert.ok(match);
    assert.equal(match.snippetTruncated, true);
    assert.match(match.snippet, /needle/u);
    assert.ok(Buffer.byteLength(match.snippet, "utf8") <= 48);
    assert.equal(match.snippet.includes("�"), false);

    const tiny = await searchWebTranscripts({
      query: "needle",
      sessions: [session("session-1", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
      limits: { maxSnippetBytes: 1 },
    });
    assert.ok(Buffer.byteLength(tiny.matches[0]?.snippet ?? "", "utf8") <= 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails soft for malformed, unavailable, archived, and unauthorized sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-boundary-"));
  const workspace = join(root, "workspace");
  const outside = await mkdtemp(join(tmpdir(), "openpi-transcript-outside-"));
  const malformed = join(root, "malformed.jsonl");
  const archived = join(root, "archived.jsonl");
  const symlinkPath = join(root, "linked.jsonl");
  try {
    await mkdir(workspace);
    await writeFile(
      malformed,
      `{not-json}\n${line(header("malformed", workspace))}${line(
        message("good", null, "user", "needle survives", 1),
      )}`,
    );
    await writeFile(
      archived,
      `${line(header("archived", workspace))}${line(
        message("archived", null, "user", "needle", 2),
      )}`,
    );
    await symlink(malformed, symlinkPath);

    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [
        session("malformed", malformed, workspace),
        session("archived", archived, workspace, { archived: true }),
        session("missing", join(root, "missing.jsonl"), workspace),
        session("outside", join(outside, "outside.jsonl"), workspace),
        session("wrong-workspace", archived, outside),
        session("symlink", symlinkPath, workspace),
      ],
      allowedSessionRoots: [root],
      allowedWorkspaces: [workspace],
    });

    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]?.messageId, "good");
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.skippedFiles, 4);
    assert.equal(result.malformedLines, 1);
    assert.deepEqual(
      new Set(result.partialReasons),
      new Set([
        "malformed-session",
        "unavailable-session",
        "unauthorized-session",
      ]),
    );

    const withArchive = await searchWebTranscripts({
      query: "needle",
      sessions: [session("archived", archived, workspace, { archived: true })],
      allowedSessionRoots: [root],
      allowedWorkspaces: [workspace],
      includeArchived: true,
    });
    assert.equal(withArchive.matches[0]?.messageId, "archived");
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ]);
  }
});

test("rejects transcript provenance when the Session header identity differs", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-identity-"));
  const path = join(root, "session.jsonl");
  try {
    await writeFile(
      path,
      `${line(header("different-session", root))}${line(
        message("user-1", null, "user", "needle", 1),
      )}`,
    );
    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [session("expected-session", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
    });

    assert.deepEqual(result.matches, []);
    assert.equal(result.malformedLines, 1);
    assert.deepEqual(result.partialReasons, ["malformed-session"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a matching Session id with an unauthorized header workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-workspace-"));
  const outside = await mkdtemp(join(tmpdir(), "openpi-outside-workspace-"));
  const path = join(root, "session.jsonl");
  try {
    for (const cwd of [outside, undefined, "relative-workspace"]) {
      await writeFile(
        path,
        `${line({ ...header("same-id", root), cwd })}${line(message("u", null, "user", "needle private", 1))}`,
      );
      const result = await searchWebTranscripts({
        query: "needle",
        sessions: [session("same-id", path, root)],
        allowedSessionRoots: [root],
        allowedWorkspaces: [root],
      });
      assert.deepEqual(result.matches, []);
      assert.ok(result.partialReasons.includes("malformed-session"));
    }
    const alias = join(root, "alias");
    await symlink(root, alias);
    await writeFile(
      path,
      `${line(header("same-id", alias))}${line(message("u", null, "user", "needle", 1))}`,
    );
    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [session("same-id", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [alias],
    });
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]?.workspace, await realpath(root));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("rejects a symlink substituted between authorization and opening", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-race-"));
  const outside = await mkdtemp(join(tmpdir(), "openpi-transcript-private-"));
  const path = join(root, "session.jsonl");
  const secret = join(outside, "private.jsonl");
  try {
    const body = `${line(header("same-id", root))}${line(message("u", null, "user", "needle", 1))}`;
    await writeFile(path, body);
    await writeFile(secret, body);
    const canonicalPath = await realpath(path);
    const originalStat = fs.stat;
    let swapped = false;
    t.mock.method(fs, "stat", async (...args: Parameters<typeof fs.stat>) => {
      if (!swapped && args[0] === canonicalPath) {
        swapped = true;
        await rm(path);
        await symlink(secret, path);
      }
      return originalStat(...args);
    });
    syncBuiltinESMExports();
    const result = await searchWebTranscripts({
      query: "needle",
      sessions: [session("same-id", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
    });
    assert.equal(swapped, true);
    assert.deepEqual(result.matches, []);
    assert.ok(result.partialReasons.includes("changed-session"));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("reports file, byte, per-file, and result limits deterministically", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-limits-"));
  try {
    const paths = [0, 1, 2].map((index) => join(root, `${index}.jsonl`));
    await Promise.all(
      paths.map((path, index) =>
        writeFile(
          path,
          `${line(header(`session-${index}`, root))}${line(
            message(
              `user-${index}`,
              null,
              "user",
              `needle ${"x".repeat(200)}`,
              index + 1,
            ),
          )}${line(
            message(
              `user-${index}-b`,
              `user-${index}`,
              "user",
              "needle again",
              index + 10,
            ),
          )}`,
        ),
      ),
    );
    const sessions = paths.map((path, index) =>
      session(`session-${index}`, path, root, {
        modified: new Date(index).toISOString(),
      }),
    );

    const base = {
      query: "needle",
      sessions,
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
    } as const;
    const fileLimited = await searchWebTranscripts({
      ...base,
      limits: { maxFiles: 1 },
    });
    const byteLimited = await searchWebTranscripts({
      ...base,
      limits: { maxTotalBytes: 100 },
    });
    const perFileLimited = await searchWebTranscripts({
      ...base,
      sessions: [sessions[0]!],
      limits: { maxFileBytes: 100 },
    });
    const resultLimited = await searchWebTranscripts({
      ...base,
      limits: { maxResults: 1 },
    });

    assert.ok(fileLimited.partialReasons.includes("file-limit"));
    assert.ok(byteLimited.partialReasons.includes("byte-limit"));
    assert.ok(byteLimited.scannedBytes <= 100);
    assert.ok(perFileLimited.partialReasons.includes("per-file-byte-limit"));
    assert.equal(resultLimited.matches.length, 1);
    assert.ok(resultLimited.partialReasons.includes("result-limit"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const scenario of [
  {
    name: "ordinary elapsed expiry",
    elapsed: 1_000,
    wallJump: 0,
    expired: true,
  },
  {
    name: "backward wall-clock jump",
    elapsed: 1_000,
    wallJump: -60_000,
    expired: true,
  },
  {
    name: "forward wall-clock jump",
    elapsed: 10,
    wallJump: 60_000,
    expired: false,
  },
  { name: "ordinary timely read", elapsed: 10, wallJump: 0, expired: false },
]) {
  test(`default search budget follows elapsed time: ${scenario.name}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "openpi-transcript-clock-"));
    const path = join(root, "session.jsonl");
    try {
      const body = `${line(header("session-1", root))}${line(message("user-1", null, "user", "needle", 1))}`;
      await writeFile(path, body);
      let elapsed = 0;
      let wallJump = 0;
      let reads = 0;
      t.mock.method(Date, "now", () => 1_700_000_000_000 + elapsed + wallJump);
      t.mock.method(performance, "now", () => elapsed);
      const originalOpen = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        const handle = await originalOpen(...args);
        const originalRead = handle.read.bind(handle);
        t.mock.method(
          handle,
          "read",
          async (
            buffer: Buffer,
            offset: number,
            length: number,
            position: number,
          ) => {
            const result = await originalRead(buffer, offset, length, position);
            reads++;
            elapsed = scenario.elapsed;
            wallJump = scenario.wallJump;
            return result;
          },
        );
        return handle;
      });
      syncBuiltinESMExports();

      // Use the production default clock and budget, with real authorized files.
      const result = await searchWebTranscripts({
        query: "needle",
        sessions: [session("session-1", path, root)],
        allowedSessionRoots: [root],
        allowedWorkspaces: [root],
      });
      assert.equal(reads, 1);
      assert.equal(result.scannedBytes, Buffer.byteLength(body));
      assert.equal(result.limits.maxDurationMs, 1_000);
      assert.deepEqual(
        result.partialReasons,
        scenario.expired ? ["time-limit"] : [],
      );
      assert.equal(result.scannedFiles, scenario.expired ? 0 : 1);
      assert.deepEqual(
        result.matches.map((match) => match.messageId),
        scenario.expired ? [] : ["user-1"],
      );
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("stops on the elapsed-time budget and responds to AbortSignal", async () => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-cancel-"));
  const path = join(root, "session.jsonl");
  try {
    await writeFile(
      path,
      `${line(header("session-1", root))}${line(
        message("user-1", null, "user", "needle", 1),
      )}`,
    );
    let tick = 0;
    const timed = await searchWebTranscripts({
      query: "needle",
      sessions: [session("session-1", path, root)],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
      limits: { maxDurationMs: 2 },
      now: () => tick++,
    });
    assert.equal(timed.matches.length, 0);
    assert.deepEqual(timed.partialReasons, ["time-limit"]);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      searchWebTranscripts({
        query: "needle",
        sessions: [session("session-1", path, root)],
        allowedSessionRoots: [root],
        allowedWorkspaces: [root],
        signal: controller.signal,
      }),
      (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects empty, oversized, and unbounded requests", async () => {
  await assert.rejects(
    searchWebTranscripts({
      query: " ",
      sessions: [],
      allowedSessionRoots: [],
      allowedWorkspaces: [],
    }),
    /must not be empty/u,
  );
  await assert.rejects(
    searchWebTranscripts({
      query: "x".repeat(201),
      sessions: [],
      allowedSessionRoots: [],
      allowedWorkspaces: [],
    }),
    /must not exceed 200/u,
  );
  await assert.rejects(
    searchWebTranscripts({
      query: "needle",
      sessions: [],
      allowedSessionRoots: [],
      allowedWorkspaces: [],
      limits: { maxFiles: Number.POSITIVE_INFINITY },
    }),
    /positive integers/u,
  );
});

test("an unreadable earlier file never steals byte budget from later sessions in the same batch", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "openpi-transcript-budget-"));
  const s0 = join(root, "s0.jsonl");
  const s1 = join(root, "s1.jsonl");
  try {
    const pad0 = "a".repeat(520);
    const pad1 = "b".repeat(500);
    await writeFile(
      s0,
      `${line(header("s0", root))}${line(message("u0", null, "user", pad0, 1))}`,
    );
    await writeFile(
      s1,
      `${line(header("s1", root))}${line(message("u1", null, "user", `${pad1} TARGET_NEEDLE`, 2))}`,
    );
    const useChmod = process.platform !== "win32" && process.getuid?.() !== 0;
    if (useChmod) {
      await chmod(s0, 0o000);
    } else {
      const canonicalS0 = await realpath(s0);
      const originalOpen = fs.open;
      t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
        if (args[0] === canonicalS0) {
          const error = Object.assign(new Error("permission denied"), {
            code: "EACCES",
          });
          throw error;
        }
        return originalOpen(...args);
      });
      syncBuiltinESMExports();
    }

    const result = await searchWebTranscripts({
      query: "TARGET_NEEDLE",
      sessions: [
        session("s0", s0, root, { modified: "2026-01-02T00:00:00.000Z" }),
        session("s1", s1, root, { modified: "2026-01-01T00:00:00.000Z" }),
      ],
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
      limits: { maxTotalBytes: 900, maxFileBytes: 900 },
    });

    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]?.sessionId, "s1");
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.skippedFiles, 1);
    assert.equal(result.malformedLines, 0);
    assert.deepEqual(result.partialReasons, ["unavailable-session"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await chmod(s0, 0o600).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
