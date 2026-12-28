import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { planTurnEndContextFolding } from "../../../extensions/model-info/context-folding.ts";
import {
  diagnoseFailedEdit,
  EDIT_DIAGNOSTIC_MARKER,
} from "../../../extensions/model-info/edit-diagnostics.ts";
import {
  RESCUED_HEAD_MARKER,
  rescueTruncatedShellHead,
} from "../../../extensions/model-info/output-projection.ts";

test("diagnoseFailedEdit locates closest anchor block with indentation hint, multi-occurrence spans, and confidence gate", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-edit-diag-"));
  try {
    const fileLines = [
      "export class TokenService {",
      "\tprivate readonly cache = new Map<string, string>();",
      "",
      "\tverify(token: string) {",
      "\t\tconst trimmed = token.trim();",
      "\t\tif (!trimmed) return false;",
      "\t\treturn this.cache.has(trimmed);",
      "\t}",
      "",
      "\trevoke(token: string) {",
      "\t\treturn this.cache.delete(token.trim());",
      "\t}",
      "",
      "\tclearAll() {",
      "\t\treturn this.cache.delete('');",
      "\t}",
      "}",
    ];
    await fs.writeFile(
      path.join(cwd, "token-service.ts"),
      fileLines.join("\n"),
      "utf8",
    );

    // 1. Closest anchor match when argument signature drifted AND spaces were used instead of tabs!
    const closest = diagnoseFailedEdit({
      cwd,
      input: {
        path: "token-service.ts",
        oldText: [
          "  verify(token: string, strict = true) {",
          "    const trimmed = token.trim();",
          "    if (!trimmed) return false;",
          "    return this.cache.has(trimmed);",
          "  }",
        ].join("\n"),
      },
      errorText:
        "Could not find the exact text in token-service.ts. The old text must match exactly including all whitespace and newlines.",
    });
    assert.ok(closest);
    assert.match(closest, /closest current block in token-service\.ts/);
    assert.match(closest, /indentation hint: file uses tabs/);
    assert.match(closest, /L4: \tverify\(token: string\) \{/);

    // 2. Multi-occurrence disambiguation when duplicate line targeted.
    await fs.writeFile(
      path.join(cwd, "dup.ts"),
      [
        "function alpha() {",
        "  return computeValue(1);",
        "}",
        "function beta() {",
        "  return computeValue(1);",
        "}",
      ].join("\n"),
      "utf8",
    );
    const multi = diagnoseFailedEdit({
      cwd,
      input: { path: "dup.ts", oldText: "  return computeValue(1);" },
      errorText: "Found 2 occurrences of the text in dup.ts.",
    });
    assert.ok(multi);
    assert.match(multi, /Match 1 \(lines 2-2\)/);
    assert.match(multi, /Match 2 \(lines 5-5\)/);

    // 3. Low-confidence non-match refuses to paste misleading code.
    const unrelated = diagnoseFailedEdit({
      cwd,
      input: {
        path: "token-service.ts",
        oldText:
          "SELECT customer_id, SUM(total_cents) FROM invoices GROUP BY customer_id HAVING COUNT(*) > 5;",
      },
      errorText: "Could not find the exact text in token-service.ts.",
    });
    assert.ok(unrelated);
    assert.match(unrelated, /no similar block found/);
    assert.doesNotMatch(unrelated, /TokenService/);

    // 4. Same-turn overwrite notice.
    const overwritten = diagnoseFailedEdit({
      cwd,
      input: { path: "token-service.ts", oldText: "verify(token)" },
      errorText: "Could not find the exact text in token-service.ts.",
      overwrittenInSameTurn: true,
    });
    assert.match(
      overwritten ?? "",
      /a later write call in the same turn overwrote/,
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("rescueTruncatedShellHead rescues first root-cause diagnostic from >50KiB omitted head and integrates with Turn-0 folding", async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "openpi-turn0-rescue-"));
  try {
    await fs.writeFile(
      path.join(cwd, "app.ts"),
      "export function runApp(port: number) {\n  return listen(port);\n}\n",
      "utf8",
    );

    const headLines = [
      "[build] compiling workspace...",
      "src/parser.ts:42:11 - error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.",
      "42   parseToken(rawHeader);",
      "                ~~~~~~~~~",
      ...Array.from(
        { length: 600 },
        (_, i) => `[cascade] follow-on noise line ${i}`,
      ),
    ];
    const tailLines = Array.from(
      { length: 800 },
      (_, i) => `[runner] suite_${i} skipped due to upstream build failure`,
    );
    const fullOutput = [...headLines, ...tailLines].join("\n");
    const retainedTail = tailLines.join("\n");

    const rescued = rescueTruncatedShellHead({
      fullOutput,
      fullTruncated: false,
      totalLines: headLines.length + tailLines.length,
      outputLines: tailLines.length,
      isError: true,
      fullOutputPath: "/tmp/pi-bash-test.log",
    });
    assert.ok(rescued);
    assert.ok(rescued.includes(RESCUED_HEAD_MARKER));
    assert.match(rescued, /L2: src\/parser\.ts:42:11 - error TS2345/);
    assert.match(rescued, /L3: 42 {3}parseToken\(rawHeader\);/);

    // Verify Turn-0 context_edit integration for BOTH rescued bash head AND failed edit anchor!
    const assistantMsg = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "tc-bash",
          name: "bash",
          arguments: { command: "bun run build" },
        },
        {
          type: "toolCall",
          id: "tc-edit",
          name: "edit",
          arguments: { path: "app.ts", oldText: "listen(host, port)" },
        },
      ],
    };
    const bashResultMsg = {
      role: "toolResult",
      toolCallId: "tc-bash",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: retainedTail }],
    };
    const editResultMsg = {
      role: "toolResult",
      toolCallId: "tc-edit",
      toolName: "edit",
      isError: true,
      content: [
        {
          type: "text",
          text: "Could not find the exact text in app.ts.",
        },
      ],
    };
    const entries = [
      {
        sourceEntry: {
          type: "message",
          id: "a1",
          parentId: null,
          timestamp: "t",
          message: assistantMsg,
        },
        messages: [assistantMsg],
      },
      {
        sourceEntry: {
          type: "message",
          id: "r-bash",
          parentId: "a1",
          timestamp: "t",
          message: bashResultMsg,
        },
        messages: [bashResultMsg],
      },
      {
        sourceEntry: {
          type: "message",
          id: "r-edit",
          parentId: "r-bash",
          timestamp: "t",
          message: editResultMsg,
        },
        messages: [editResultMsg],
      },
    ] as unknown as ProjectedSessionEntry[];

    const plan = planTurnEndContextFolding({
      contextEntries: entries,
      currentTurnToolResultIds: new Set(["r-bash", "r-edit"]),
      turn0ShellObservations: new Map([
        ["tc-bash", { isError: true, exitCode: 1, rescuedHeadBlock: rescued }],
      ]),
      turn0FailedEdits: new Map([
        [
          "tc-edit",
          {
            input: {
              path: "app.ts",
              oldText:
                "export function runApp(host: string, port: number) {\n  return listen(host, port);\n}",
            },
            errorText: "Could not find the exact text in app.ts.",
          },
        ],
      ]),
      cwd,
    });

    assert.equal(plan.edits.length, 2);
    const bashEdited = JSON.stringify(plan.edits[0]!.replacement);
    assert.match(bashEdited, /error TS2345/);
    const editEdited = JSON.stringify(plan.edits[1]!.replacement);
    assert.ok(editEdited.includes(EDIT_DIAGNOSTIC_MARKER));
    assert.match(editEdited, /L1: export function runApp\(port: number\)/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("R5-C & R5-A: projectTurn0ShellOutput preserves silent interior rare-value and numerical-spike anomalies inside grouped runs", async () => {
  const { projectTurn0ShellOutput } = await import(
    "../../../extensions/model-info/output-projection.ts"
  );

  const lines: string[] = ["Starting 400-shard migration check..."];
  for (let i = 1; i <= 400; i++) {
    const rows = i === 187 ? 0 : 1;
    const latency = i === 312 ? 9100 : 18;
    lines.push(`INFO shard=${i} status=200 rows=${rows} p99_ms=${latency}`);
  }
  lines.push("Migration check exited 0.");

  const projected = projectTurn0ShellOutput({
    rawText: lines.join("\n"),
    toolName: "bash",
    entryId: "e-anom",
    observation: { isError: false, exitCode: 0 },
  });
  assert.ok(projected, "expected repetitive 400-line shard log to project");
  assert.match(
    projected.projectedText,
    /shard=187 status=200 rows=0/,
    "must preserve rare-value interior anomaly rows=0",
  );
  assert.match(
    projected.projectedText,
    /shard=312 status=200 rows=1 p99_ms=9100/,
    "must preserve numerical spike anomaly p99_ms=9100",
  );
});

test("Turn-0 file-backed lossless offloading & ThrashSensor: persists >12KiB bash/codemode logs for native read/grep recall and tracks internal failure telemetry", async () => {
  const { readFileSync } = await import("node:fs");
  const { planTurnEndContextFolding } = await import(
    "../../../extensions/model-info/context-folding.ts"
  );
  const { createThrashSensorTracker } = await import(
    "../../../extensions/model-info/thrash-sensor.ts"
  );

  const offloadRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "openpi-offload-"),
  );
  try {
    const rawLines = [
      "Starting codemode batch scan across 30 modules...",
      ...Array.from(
        { length: 350 },
        (_, idx) => `SCAN module_${idx}.ts exports=4 warnings=0 status=200`,
      ),
      "UNIQUE_DEEP_NEEDLE_LINE_199: invariant_token=0xCAFEBABE",
      ...Array.from(
        { length: 150 },
        (_, idx) =>
          `SCAN module_${350 + idx}.ts exports=4 warnings=0 status=200`,
      ),
      "Batch scan finished.",
    ];
    const rawText = rawLines.join("\n");
    const entryId = "cm-entry-42";

    const plan = planTurnEndContextFolding({
      contextEntries: [
        {
          sourceEntry: {
            type: "message",
            id: entryId,
            parentId: null,
            timestamp: "2026-12-13T00:00:00Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-bash-1",
              toolName: "bash",
              content: [{ type: "text", text: rawText }],
              isError: false,
              timestamp: 1,
            },
          },
          messages: [
            {
              role: "toolResult",
              toolCallId: "tc-bash-1",
              toolName: "bash",
              content: [{ type: "text", text: rawText }],
              isError: false,
              timestamp: 1,
            },
          ],
        },
      ],
      currentTurnToolResultIds: new Set([entryId]),
      offloadRootDir: offloadRoot,
      sessionScope: "sess-offload-1",
    });

    assert.equal(plan.edits.length, 1);
    const projectedJson = JSON.stringify(plan.edits[0]!.replacement);
    const pathMatch =
      /full output: ([^\n;]+?\.log) \(inspect via read\/grep\)/.exec(
        projectedJson,
      );
    assert.ok(
      pathMatch?.[1],
      `expected offloaded .log path in ${projectedJson}`,
    );
    const savedDiskLog = readFileSync(pathMatch[1], "utf8");
    assert.equal(savedDiskLog, rawText);
    assert.match(savedDiskLog, /0xCAFEBABE/);

    const thrash = createThrashSensorTracker();
    for (const toolCallId of ["f1", "f2"]) {
      thrash.observeToolCall({
        toolCallId,
        toolName: "bash",
        input: { command: "node --test" },
      });
      thrash.observeToolResult({
        toolCallId,
        toolName: "bash",
        isError: true,
        details: { exitCode: 1 },
      });
    }
    assert.equal(thrash.getSnapshot().consecutiveFailedVerifications, 2);

    // Passing test resets counter completely
    thrash.observeToolCall({
      toolCallId: "p1",
      toolName: "bash",
      input: { command: "node --test" },
    });
    thrash.observeToolResult({
      toolCallId: "p1",
      toolName: "bash",
      isError: false,
      details: { exitCode: 0 },
    });
    assert.equal(thrash.getSnapshot().consecutiveFailedVerifications, 0);
  } finally {
    await fs.rm(offloadRoot, { recursive: true, force: true });
  }
});
