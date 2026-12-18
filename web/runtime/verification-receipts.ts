import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  InlineExtension,
  SettingsManager,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  analyzeVerificationExecution,
  stripAnsi,
} from "../../extensions/model-info/verification-evidence.ts";
import {
  classifyVerificationCommand,
  extractShellExitCode,
  extractToolOutputText,
} from "../../extensions/model-info/verification-guard.ts";
import { bashReceipt } from "../protocol/evidence.ts";
import {
  REVIEW_EVENTS,
  WEB_VERIFICATION_ENTRY,
  safeReviewText,
  validPath,
  type VerificationReceipt,
} from "../protocol/review-verification.ts";
import {
  readTurnMutations,
  WEB_TURN_CHANGES_ENTRY,
} from "../protocol/turn-changes.ts";
import type { createTurnChangeRecorder } from "./turn-changes.ts";

// Only direct, single literal arguments. Runner filters require a matching
// per-file report too. Scripts, globs and pipelines never prove file scope.
export function verificationPath(command: string) {
  const path =
    /^(?:bun test|node --test|vitest run|pytest|eslint|tsc --noEmit|mypy|pyright|ruff check|biome check) (?:\.\/)?([\w][\w./-]*)(?: --(?:collect-only|co|listTests|list-tests|no-run))?$/u.exec(
      command,
    )?.[1];
  return validPath(path) ? path : undefined;
}
export async function observeReviewFile(cwd: string, path: string) {
  if (!validPath(path)) return;
  try {
    const file = resolve(await realpath(cwd), path);
    if ((await realpath(file)) !== file) return;
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.size > 262144n) return;
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const same = (stat: typeof before) =>
        stat.dev === before.dev &&
        stat.ino === before.ino &&
        stat.ctimeNs === before.ctimeNs &&
        stat.size === before.size;
      if (
        !same(await handle.stat({ bigint: true })) ||
        (await realpath(file)) !== file
      )
        return;
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (
        bytesRead !== Number(before.size) ||
        !same(await lstat(file, { bigint: true }))
      )
        return;
      const content = bytes.subarray(0, bytesRead);
      if (content.includes(0) || content.toString().includes("\uFFFD")) return;
      return {
        hash: createHash("sha256").update(content).digest("hex"),
        stamp: [
          String(before.size),
          String(before.mtimeNs),
          String(before.ctimeNs),
        ],
        inode: before.ino,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

// Accept only runner formats with a unique suite and reconciled totals.
// A literal filter alone cannot identify the suite that supplied the pass.
function consistentReport(
  command: string,
  path: string,
  lines: string[],
  counts: VerificationReceipt["counts"],
  isError: boolean,
) {
  const only = (pattern: RegExp) => {
    const matches = lines.filter((line) => pattern.test(line));
    return matches.length === 1 ? matches[0] : undefined;
  };
  if (!counts || counts.skipped) return false;
  const { passed, failed } = counts;
  const executed = passed + failed;
  if (
    !Number.isSafeInteger(executed) ||
    executed <= 0 ||
    isError !== failed > 0
  )
    return false;
  if (command.startsWith("bun test ")) {
    const plainHeading = only(/^.+:$/u);
    const groupHeading = only(/^::group::.+:$/u);
    const heading = groupHeading ?? plainHeading;
    const total = only(/^Ran\s/u);
    const isGroup = Boolean(groupHeading);
    const asciiCases = lines.filter((line) => /^\((?:pass|fail)\) /u.test(line));
    const unicodeCases = isGroup
      ? lines.filter((line) => /^[✓✗] /u.test(line))
      : [];
    if (asciiCases.length > 0 && unicodeCases.length > 0) return false;
    const useUnicode = unicodeCases.length > 0;
    const cases = useUnicode ? unicodeCases : asciiCases;
    const totals = lines.filter((line) =>
      /^\d+\s+(?:pass|fail|skip|todo)$/u.test(line),
    );
    if (!heading || !total || totals.length !== 2 || cases.length !== executed)
      return false;
    const expectedHeadings = isGroup
      ? ["::group::" + path + ":", "::group::./" + path + ":"]
      : [path + ":", "./" + path + ":"];
    const passPrefix = useUnicode ? "✓ " : "(pass) ";
    const endGroupIndex = isGroup ? lines.indexOf("::endgroup::") : -1;
    if (
      isGroup &&
      (lines.filter((line) => line === "::endgroup::").length !== 1 ||
        endGroupIndex <= lines.lastIndexOf(cases.at(-1)!) ||
        endGroupIndex >= lines.indexOf(totals[0]))
    )
      return false;
    return (
      expectedHeadings.includes(heading) &&
      cases.filter((line) => line.startsWith(passPrefix)).length === passed &&
      totals[0] === passed + " pass" &&
      totals[1] === failed + " fail" &&
      lines.indexOf(heading) < lines.indexOf(cases[0]!) &&
      lines.lastIndexOf(cases.at(-1)!) < lines.indexOf(totals[0]) &&
      lines.indexOf(totals[1]) < lines.indexOf(total) &&
      Number(
        /^Ran (\d+) tests? across 1 file\.(?: \[[^\]]+\])?$/u.exec(total)?.[1],
      ) === executed &&
      !lines.some((line) =>
        (useUnicode
          ? /^(?:Test Files|Tests |collected |PASS |\((?:pass|fail)\) )/u
          : /^(?:Test Files|Tests |collected |PASS |✓ )/u
        ).test(line),
      ) &&
      (!useUnicode ||
        !lines.some((line) => /^✓ .+\(\d+ tests?\)/u.test(line)))
    );
  }
  if (isError) return false;
  if (command.startsWith("vitest run ")) {
    const suite = only(/^[✓❯↓×]\s/u);
    return (
      suite?.startsWith("✓ " + path + " (") &&
      Number(/\((\d+) tests?\)/u.exec(suite)?.[1]) === passed &&
      /^Test Files\s+1 passed \(1\)$/u.test(only(/^Test Files\s/u) ?? "") &&
      only(/^Tests\s/u)?.replace(/\s+/gu, " ") ===
        "Tests " + passed + " passed (" + passed + ")"
    );
  }
  if (command.startsWith("pytest ")) {
    const suite = only(/^.+\.py\s+/u);
    return (
      suite?.startsWith(path + " ") &&
      /^\.+(?:\s+\[100%\])?$/u.test(suite.slice(path.length).trim()) &&
      suite.slice(path.length).split(".").length - 1 === passed &&
      Number(
        /^collected (\d+) items?$/u.exec(only(/^collected /u) ?? "")?.[1],
      ) === passed &&
      Number(
        /^=+ (\d+) passed in [\d.]+s =+$/u.exec(
          only(/^=+ .*passed/u) ?? "",
        )?.[1],
      ) === passed
    );
  }
  return false;
}

interface ShellResult {
  content: unknown;
  isError: boolean;
  details?: unknown;
  structuredContent?: unknown;
}
export function analyzeReviewResult(
  command: string,
  event: ShellResult,
  savedCode?: number,
) {
  const classification = classifyVerificationCommand(command);
  const receipt = bashReceipt(event.content, event.isError);
  const structured = event.structuredContent as
    | { truncated?: boolean; exit_code?: number; output?: unknown }
    | undefined;
  const details = event.details as
    | {
        truncation?: unknown;
        truncated?: boolean;
        exitCode?: number;
        aborted?: boolean;
        timedOut?: boolean;
      }
    | undefined;
  const exitCode =
    extractShellExitCode(event) ??
    (receipt?.state === "failed" && receipt.exitCode !== 0
      ? receipt.exitCode
      : savedCode);
  const termination =
    receipt?.state === "timed_out" || details?.timedOut
      ? "timeout"
      : receipt?.state === "cancelled" || details?.aborted
        ? "cancelled"
        : Number.isSafeInteger(exitCode)
          ? "exited"
          : "unknown";
  const raw = extractToolOutputText({ content: event.content }) ?? "";
  const truncated = Boolean(
    structured?.truncated ||
      details?.truncation ||
      details?.truncated ||
      raw.length > 65536 ||
      /\[Showing (?:last |lines ).*Full output:/u.test(raw),
  );
  const output = raw.slice(0, 65536);
  const evidence = analyzeVerificationExecution({
    command,
    scopeKey: command,
    isError: event.isError,
    exitCode,
    rawOutput: output,
    aborted: termination === "timeout" || termination === "cancelled",
    exitCodeReliable: classification.exitCodeReliable,
  });
  const path = verificationPath(command);
  const lines = stripAnsi(output)
    .split("\n")
    .map((line) => line.trim());
  const reported =
    path &&
    lines.some(
      (line) =>
        line === path + ":" ||
        line === "./" + path + ":" ||
        line === "::group::" + path + ":" ||
        line === "::group::./" + path + ":" ||
        line.startsWith("✓ " + path + " (") ||
        line.startsWith("PASS " + path + " ") ||
        line.startsWith(path + " ") ||
        line.startsWith(path + "(") ||
        line.startsWith(path + ":") ||
        line === path,
    );
  const structuredOutput = structured?.output;
  const conflictingOutput =
    structuredOutput !== undefined &&
    (typeof structuredOutput !== "string" ||
      (structuredOutput.trimEnd() !== raw.trimEnd() &&
        !(
          event.isError &&
          raw.trimEnd() ===
            structuredOutput + "\n\nCommand exited with code " + exitCode
        )));
  const insufficient =
    conflictingOutput ||
    (path &&
      evidence.kind === "test" &&
      !consistentReport(
        command,
        path,
        lines,
        evidence.counts,
        event.isError,
      )) ||
    (/(?:^|\n)Command (?:aborted|timed out after|exited with code (?!0\b))/u.test(
      output,
    ) &&
      !event.isError) ||
    (/(?:^|\n).*\b(?:ignored|no matching files|no files matching)\b/iu.test(
      output,
    ) &&
      evidence.kind === "lint") ||
    !classification.isVerification ||
    !classification.exitCodeReliable ||
    truncated ||
    termination !== "exited" ||
    [
      details?.exitCode,
      structured?.exit_code,
      receipt?.exitCode,
      savedCode,
    ].some((n) => n !== undefined && n !== exitCode) ||
    event.isError !== (exitCode !== 0) ||
    evidence.executionInconclusive ||
    !["passed", "failed"].includes(evidence.outcome) ||
    (evidence.outcome === "passed" &&
      (exitCode !== 0 ||
        evidence.counts?.failed ||
        (evidence.kind === "test" && !evidence.counts?.passed))) ||
    (evidence.outcome === "failed" && exitCode === 0) ||
    (path && !reported);
  return {
    kind: evidence.kind,
    outcome: evidence.outcome,
    exitCode,
    termination,
    truncated,
    ...(insufficient ? { executionInconclusive: true as const } : {}),
    ...(evidence.counts ? { counts: evidence.counts } : {}),
    ...(evidence.failureFingerprint
      ? { failureFingerprint: safeReviewText(evidence.failureFingerprint) }
      : {}),
  } satisfies Partial<VerificationReceipt>;
}

type CurrentTurn = ReturnType<typeof createTurnChangeRecorder>["currentTurn"];
type Turn = NonNullable<ReturnType<CurrentTurn>>;
function latestWrite(manager: SessionManager, turn: Turn, path: string) {
  const current = turn.mutations
    .slice()
    .reverse()
    .find((f) => f.path === path);
  if (current) return { prompt: turn.prompt, fact: current };
  for (const entry of manager.getBranch().slice(-REVIEW_EVENTS).reverse()) {
    if (entry.type !== "custom" || entry.customType !== WEB_TURN_CHANGES_ENTRY)
      continue;
    const previous = readTurnMutations(entry.data, turn.sessionId);
    const fact = previous?.facts
      .slice()
      .reverse()
      .find((f) => f.path === path);
    if (previous && fact) return { prompt: previous.prompt, fact };
  }
}
// Bind the observed command to the exact Session directory without
// duplicating potentially sensitive command arguments in custom entries.
export function reviewContextHash(cwd: string, command: string) {
  return createHash("sha256")
    .update(JSON.stringify([cwd, command]))
    .digest("hex");
}

export function verificationObserver(
  manager: SessionManager,
  cwd: string,
  current: CurrentTurn,
  settings: Pick<SettingsManager, "getShellCommandPrefix" | "getShellPath">,
): InlineExtension {
  const calls = new Map<
    string,
    {
      nativeContext: boolean;
      turn: Turn;
      command: string;
      startedSeq: number;
      target?: VerificationReceipt["targets"][number];
      stamp?: string;
      inode?: bigint;
    }
  >();
  return {
    name: WEB_VERIFICATION_ENTRY,
    hidden: true,
    factory(pi) {
      // Pi captures these settings when constructing the built-in Bash tool.
      const plainShell = () =>
        !settings.getShellCommandPrefix() && !settings.getShellPath();
      const initialPlainShell = plainShell();
      const native = (activeCwd: string) =>
        initialPlainShell &&
        plainShell() &&
        activeCwd === cwd &&
        manager.getCwd() === cwd &&
        pi.getAllTools().find((tool) => tool.name === "bash")?.sourceInfo
          .source === "builtin";
      const reset = () => calls.clear();
      pi.on("agent_settled", reset);
      pi.on("session_shutdown", reset);
      pi.on("session_tree", reset);
      pi.on("message_start", (e) => {
        if (e.message.role === "user") reset();
      });
      pi.on("tool_call", async (e, ctx) => {
        try {
          if (e.toolName !== "bash") return;
          const command = e.input.command;
          if (
            typeof command !== "string" ||
            command.length > 4096 ||
            !classifyVerificationCommand(command).isVerification
          )
            return;
          const turn = current();
          if (!turn) return;
          const startedSeq = turn.next();
          const nativeContext = native(ctx.cwd);
          const path = nativeContext && verificationPath(command);
          const write = path && latestWrite(manager, turn, path);
          const start =
            path && write && !write.fact.uncertain
              ? await observeReviewFile(cwd, path)
              : undefined;
          if (current()?.mutations !== turn.mutations) return;
          calls.set(e.toolCallId, {
            nativeContext,
            turn,
            command,
            startedSeq,
            stamp: start?.stamp.join(),
            inode: start?.inode,
            target:
              path && write
                ? {
                    path,
                    mutationSeq: write.fact.seq,
                    mutationPrompt: write.prompt,
                    startHash: start?.hash,
                  }
                : undefined,
          });
        } catch {
          /* Optional observation never blocks execution. */
        }
      });
      pi.on("tool_result", async (e, ctx) => {
        const call = calls.get(e.toolCallId);
        calls.delete(e.toolCallId);
        if (!call || e.toolName !== "bash") return;
        try {
          const { turn, command, startedSeq, target } = call;
          if (
            current()?.mutations !== turn.mutations ||
            e.input.command !== command
          )
            return;
          if (target?.startHash) {
            const end = await observeReviewFile(cwd, target.path);
            target.endHash = end?.hash;
            if (
              !end ||
              end.stamp.join() !== call.stamp ||
              end.inode !== call.inode
            )
              target.uncertain = true;
          }
          if (current()?.mutations !== turn.mutations) return;
          const data: VerificationReceipt = {
            version: 1,
            sessionId: turn.sessionId,
            promptEntryId: turn.prompt,
            toolCallId: e.toolCallId,
            startedSeq,
            completedSeq: turn.next(),
            targets: target ? [target] : [],
            ...analyzeReviewResult(command, e),
            ...(call.nativeContext && native(ctx.cwd)
              ? { contextHash: reviewContextHash(cwd, command) }
              : { executionInconclusive: true }),
          };
          manager.appendCustomEntry(WEB_VERIFICATION_ENTRY, data);
        } catch {
          /* The native tool result remains authoritative. */
        }
      });
    },
  };
}
