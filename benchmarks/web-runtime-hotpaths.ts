import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadSetupConfig } from "../extensions/shared/setup-config.ts";
import { PiWebAdapter } from "../web/adapter/pi-adapter.ts";
import { collectSessionSources } from "../web/adapter/session-sources.ts";
import { WebHost } from "../web/host/web-host.ts";
import { projectWebModelSearch } from "../web/runtime/model-discovery.ts";
import type { WebRuntimeController } from "../web/runtime/types.ts";
import {
  searchWebTranscripts,
  type WebTranscriptSearchSession,
} from "../web/search/transcript-search.ts";

function jsonlLine(value: unknown) {
  return `${JSON.stringify(value)}\n`;
}

async function benchTranscriptSearch() {
  const root = await mkdtemp(join(tmpdir(), "openpi-perf-search-"));
  try {
    const fileCount = 120;
    const messagesPerFile = 60;
    const filler = "alpha beta gamma delta epsilon zeta eta theta ".repeat(12);
    const sessions: WebTranscriptSearchSession[] = [];
    for (let i = 0; i < fileCount; i++) {
      const id = `session-${i}`;
      const path = join(root, `${id}.jsonl`);
      const lines: string[] = [
        jsonlLine({
          type: "session",
          version: 3,
          id,
          cwd: root,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        }),
      ];
      let parentId: string | null = null;
      for (let m = 0; m < messagesPerFile; m++) {
        const msgId = `m-${i}-${m}`;
        const hasNeedle = i % 20 === 0 && m === 40;
        const role =
          m % 3 === 0 ? "user" : m % 3 === 1 ? "assistant" : "toolResult";
        const content =
          role === "user"
            ? `${filler}${hasNeedle ? " QUASAR_TOKEN_MATCH" : ""}`
            : role === "assistant"
              ? [
                  {
                    type: "text",
                    text: `${filler}${hasNeedle ? " quasar_token_match confirmed" : ""}`,
                  },
                ]
              : [{ type: "text", text: "x".repeat(1200) }];
        lines.push(
          jsonlLine({
            type: "message",
            id: msgId,
            parentId,
            timestamp: new Date(1_700_000_000_000 + i * 1000 + m).toISOString(),
            message: {
              role,
              content,
              timestamp: 1_700_000_000_000 + i * 1000 + m,
              ...(role === "toolResult"
                ? { toolName: "bash", toolCallId: `c-${m}` }
                : {}),
            },
          }),
        );
        parentId = msgId;
      }
      await writeFile(path, lines.join(""));
      const mtime = new Date(1_700_000_000_000 + i * 1000);
      await utimes(path, mtime, mtime);
      sessions.push({
        id,
        path,
        cwd: root,
        modified: mtime.toISOString(),
        source: "web",
      });
    }

    const coldStart = performance.now();
    const coldResult = await searchWebTranscripts({
      query: "quasar_token_match",
      sessions,
      allowedSessionRoots: [root],
      allowedWorkspaces: [root],
      limits: { maxDurationMs: 1_000 },
    });
    const coldMs = performance.now() - coldStart;

    const warmRuns = 10;
    const warmStart = performance.now();
    let warmMatches = 0;
    for (let r = 0; r < warmRuns; r++) {
      const res = await searchWebTranscripts({
        query:
          r % 2 === 0 ? "quasar_token_match" : "quasar_token_match confirmed",
        sessions,
        allowedSessionRoots: [root],
        allowedWorkspaces: [root],
        limits: { maxDurationMs: 1_000 },
      });
      warmMatches = res.matches.length;
    }
    const warmMsPerSearch = (performance.now() - warmStart) / warmRuns;

    console.log(
      JSON.stringify({
        bench: "transcript-search",
        files: fileCount,
        scannedBytes: coldResult.scannedBytes,
        coldMs: Number(coldMs.toFixed(2)),
        coldMatches: coldResult.matches.length,
        warmMsPerSearch: Number(warmMsPerSearch.toFixed(2)),
        warmMatches,
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function benchAdapterSnapshotAndSources() {
  const dir = await mkdtemp(join(tmpdir(), "openpi-perf-adapter-"));
  try {
    const sessionCount = 150;
    for (let i = 0; i < sessionCount; i++) {
      const id = `sess-${i}`;
      const path = join(
        dir,
        `2026-01-01T00-00-${String(i).padStart(3, "0")}_${id}.jsonl`,
      );
      const lines: string[] = [
        jsonlLine({
          type: "session",
          version: 3,
          id,
          cwd: dir,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        }),
      ];
      let parentId: string | null = null;
      for (let m = 0; m < 60; m++) {
        const msgId = `e-${m}`;
        lines.push(
          jsonlLine({
            type: "message",
            id: msgId,
            parentId,
            timestamp: new Date(1_700_000_000_000 + i * 1000 + m).toISOString(),
            message: {
              role: m % 2 === 0 ? "user" : "assistant",
              content:
                m % 2 === 0
                  ? `Prompt ${m} in session ${i}`
                  : [{ type: "text", text: `Reply ${m}` }],
              timestamp: 1_700_000_000_000 + i * 1000 + m,
            },
          }),
        );
        parentId = msgId;
      }
      await writeFile(path, lines.join(""));
    }

    const manager = SessionManager.create(dir, dir);
    for (let m = 0; m < 100; m++) {
      manager.appendMessage({
        role: "user",
        content: `User message ${m} with some text and code snippet foo()`,
        timestamp: 1_700_000_100_000 + m,
      });
    }
    const runtime: WebRuntimeController = {
      cwd: dir,
      workspaceSelected: true,
      sessionManager: manager,
      sessionDirectory: dir,
      isIdle: () => true,
      getActiveTurn: () => undefined,
      listModels: () => [],
      searchModels: (query, limit) => projectWebModelSearch([], query, limit),
      subscribe: () => () => undefined,
      dispose: async () => undefined,
      sendPrompt: async () => ({ pendingFollowUps: 0 }),
      cancelTurn: async (options) => ({ ...options, state: "stale-turn" }),
      newSession: async () => ({
        cancelled: true,
        sessionId: manager.getSessionId(),
      }),
      switchSession: async () => ({ cancelled: true }),
      setModel: async () => {
        throw new Error("unused");
      },
    };
    const adapter = new PiWebAdapter(runtime);
    await adapter.initialize();

    const coldSnapStart = performance.now();
    await adapter.getSnapshot();
    const coldSnapMs = performance.now() - coldSnapStart;

    const warmSnapRuns = 20;
    const warmSnapStart = performance.now();
    for (let r = 0; r < warmSnapRuns; r++) {
      await adapter.getSnapshot();
    }
    const warmSnapMs = (performance.now() - warmSnapStart) / warmSnapRuns;

    const branch = manager.getBranch();
    const srcStart = performance.now();
    for (let r = 0; r < 500; r++) {
      collectSessionSources(branch);
    }
    const sourcesMs = performance.now() - srcStart;

    // Also benchmark terminal session listing if agent dir is set via PI_CODING_AGENT_DIR
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const termAgentDir = join(dir, "agent");
    const encoded = `--${dir.replace(/^[/\\]/u, "").replace(/[/\\:]/gu, "-")}--`;
    const termDir = join(termAgentDir, "sessions", encoded);
    await mkdir(termDir, { recursive: true });
    for (let i = 0; i < 60; i++) {
      const id = `term-${i}`;
      const path = join(termDir, `${id}.jsonl`);
      const lines: string[] = [
        jsonlLine({
          type: "session",
          version: 3,
          id,
          cwd: dir,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        }),
      ];
      for (let m = 0; m < 30; m++) {
        lines.push(
          jsonlLine({
            type: "message",
            id: `tm-${m}`,
            parentId: m === 0 ? null : `tm-${m - 1}`,
            timestamp: new Date(1_700_000_000_000 + m).toISOString(),
            message: {
              role: m % 2 === 0 ? "user" : "assistant",
              content: `Terminal message ${m} ${"z".repeat(120)}`,
            },
          }),
        );
      }
      await writeFile(path, lines.join(""));
    }
    process.env.PI_CODING_AGENT_DIR = termAgentDir;
    let termColdMs = 0;
    let termWarmMs = 0;
    try {
      const tcStart = performance.now();
      await adapter.listReadOnlyTerminalSessions();
      termColdMs = performance.now() - tcStart;
      const twStart = performance.now();
      for (let r = 0; r < 10; r++) {
        await adapter.listReadOnlyTerminalSessions();
      }
      termWarmMs = (performance.now() - twStart) / 10;
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }

    console.log(
      JSON.stringify({
        bench: "adapter-snapshot",
        sessions: sessionCount,
        coldSnapMs: Number(coldSnapMs.toFixed(2)),
        warmSnapMs: Number(warmSnapMs.toFixed(2)),
        collectSources500Ms: Number(sourcesMs.toFixed(2)),
        termColdMs: Number(termColdMs.toFixed(2)),
        termWarmMs: Number(termWarmMs.toFixed(2)),
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function benchWebHost() {
  const dir = await mkdtemp(join(tmpdir(), "openpi-perf-host-"));
  const manager = SessionManager.inMemory(dir);
  for (let i = 0; i < 60; i++) {
    manager.appendMessage({
      role: "user",
      content: `Prompt ${i}: ${"hello world ".repeat(80)}`,
      timestamp: 1_700_000_000_000 + i,
    });
  }
  const runtime: WebRuntimeController = {
    cwd: dir,
    workspaceSelected: true,
    sessionManager: manager,
    sessionDirectory: dir,
    isIdle: () => true,
    getActiveTurn: () => undefined,
    listModels: () => [],
    searchModels: (query, limit) => projectWebModelSearch([], query, limit),
    subscribe: () => () => undefined,
    dispose: async () => undefined,
    sendPrompt: async () => ({ pendingFollowUps: 0 }),
    cancelTurn: async (options) => ({ ...options, state: "stale-turn" }),
    newSession: async () => ({
      cancelled: true,
      sessionId: manager.getSessionId(),
    }),
    switchSession: async () => ({ cancelled: true }),
    setModel: async () => {
      throw new Error("unused");
    },
  };
  const host = new WebHost({ runtime });
  try {
    await host.start();
    const token = new URL(host.url).hash.slice("#token=".length);
    const headers = { Authorization: `Bearer ${token}` };

    const firstJs = await fetch(`${host.origin}/app.js`);
    const etag = firstJs.headers.get("etag");
    await firstJs.arrayBuffer();

    const assetRuns = 50;
    const assetStart = performance.now();
    for (let r = 0; r < assetRuns; r++) {
      const res = await fetch(`${host.origin}/app.js`);
      await res.arrayBuffer();
    }
    const assetMsPerReq = (performance.now() - assetStart) / assetRuns;

    let status304 = 0;
    let revalMsPerReq = 0;
    if (etag) {
      const revalStart = performance.now();
      for (let r = 0; r < assetRuns; r++) {
        const res = await fetch(`${host.origin}/app.js`, {
          headers: { "If-None-Match": etag },
        });
        if (res.status === 304) status304++;
        await res.arrayBuffer();
      }
      revalMsPerReq = (performance.now() - revalStart) / assetRuns;
    }

    const snapRuns = 30;
    const snapStart = performance.now();
    for (let r = 0; r < snapRuns; r++) {
      const res = await fetch(`${host.origin}/api/snapshot`, { headers });
      await res.arrayBuffer();
    }
    const snapMsPerReq = (performance.now() - snapStart) / snapRuns;

    console.log(
      JSON.stringify({
        bench: "web-host",
        assetMsPerReq: Number(assetMsPerReq.toFixed(3)),
        etagPresent: Boolean(etag),
        status304,
        revalMsPerReq: Number(revalMsPerReq.toFixed(3)),
        snapMsPerReq: Number(snapMsPerReq.toFixed(3)),
      }),
    );
  } finally {
    await host.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

function benchSetupConfig() {
  const runs = 500;
  const start = performance.now();
  for (let i = 0; i < runs; i++) {
    loadSetupConfig();
  }
  const totalMs = performance.now() - start;
  console.log(
    JSON.stringify({
      bench: "setup-config",
      runs,
      totalMs: Number(totalMs.toFixed(2)),
      usPerCall: Number(((totalMs * 1000) / runs).toFixed(2)),
    }),
  );
}

await benchTranscriptSearch();
await benchAdapterSnapshotAndSources();
await benchWebHost();
benchSetupConfig();
