/**
 * Non-interactive runs cannot be interrupted: nobody presses Esc in
 * `pi -p`/`--mode json` or in a subagent/workflow child session, so an
 * unbounded bash or codemode call can hang until the outer deadline kills
 * everything. Give headless bash and codemode bounded defaults and clamp them
 * against an authoritative external deadline (`OPENPI_DEADLINE_AT_MS` /
 * `OPENPI_TIME_BUDGET_SEC`) when present. Interactive (tui) and rpc sessions
 * keep Pi's native behavior — no default timeout.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  type ExternalDeadline,
  resetSharedRelativeDeadline,
  resolveExternalDeadline,
} from "../model-info/resource-meter.ts";
import { TERMINAL_BASH_TIMEOUT_SUFFIX_RE } from "../shared/bash-terminal.ts";
import { isBoundChildSessionManager } from "../shared/child-identity.ts";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 600;
const BOUNDED_RUN_DEFAULT_SECONDS = 120;
export const DEFAULT_HEADLESS_CODEMODE_TIMEOUT_MS = 180_000;
export const DEADLINE_SAFETY_RESERVE_SECONDS = 45;
export const MIN_DEADLINE_CLAMP_SECONDS = 10;

// Must match Pi's exact CODEMODE_OPTIONS_PREFIX (`// @options:`) after leading whitespace.
const CODEMODE_LEADING_OPTIONS_LINE_RE =
  /^([ \t]*\/\/ @options:)([^\r\n]*)(\r?\n|$)/u;

export function formatDefaultTimeoutNote(appliedSec: number) {
  return `OpenPI applied the default ${appliedSec}-second limit because this bash call omitted timeout.`;
}

export function formatDeadlineClampedTimeoutNote(appliedSec: number) {
  return `OpenPI clamped this bash timeout to ${appliedSec} seconds to preserve remaining external run time before the deadline.`;
}

export function computeDeadlineCapSeconds(
  deadline: ExternalDeadline,
  nowMonoMs = performance.now(),
): number {
  const remainingSec = Math.floor(
    (deadline.deadlineMonoMs - nowMonoMs) / 1_000,
  );
  if (remainingSec <= 1) return 1;
  const reserveBound = remainingSec - DEADLINE_SAFETY_RESERVE_SECONDS;
  const floorBound = Math.min(MIN_DEADLINE_CLAMP_SECONDS, remainingSec - 1);
  return Math.max(1, Math.max(floorBound, reserveBound));
}

function enforceCodemodeTimeoutOption(
  code: string,
  defaultTimeoutMs: number,
  deadlineCapMs: number | null,
): { readonly code: string; readonly appliedTimeoutMs: number } {
  const match = CODEMODE_LEADING_OPTIONS_LINE_RE.exec(code);
  const maxAllowedMs =
    deadlineCapMs !== null
      ? Math.min(defaultTimeoutMs, deadlineCapMs)
      : defaultTimeoutMs;
  if (!match) {
    return {
      code: `// @options: {"timeout_ms":${maxAllowedMs}}\n${code}`,
      appliedTimeoutMs: maxAllowedMs,
    };
  }
  const [fullMatch, prefix, rawJson, newline] = match;
  try {
    const parsed = JSON.parse(rawJson ?? "") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = { ...(parsed as Record<string, unknown>) };
      const existing = record.timeout_ms;
      if (
        typeof existing !== "number" ||
        !Number.isFinite(existing) ||
        existing <= 0
      ) {
        record.timeout_ms = maxAllowedMs;
      } else if (deadlineCapMs !== null && existing > deadlineCapMs) {
        record.timeout_ms = deadlineCapMs;
      } else {
        return { code, appliedTimeoutMs: existing };
      }
      const sep = newline || "\n";
      return {
        code: `${prefix}${JSON.stringify(record)}${sep}${code.slice(fullMatch.length)}`,
        appliedTimeoutMs: record.timeout_ms as number,
      };
    }
  } catch {
    // Fall through to fail-closed directive prepend when header JSON is invalid.
  }
  return {
    code: `// @options: {"timeout_ms":${maxAllowedMs}}\n${code}`,
    appliedTimeoutMs: maxAllowedMs,
  };
}

export default function (pi: ExtensionAPI) {
  const injected = new Map<
    string,
    { readonly timeoutSec: number; readonly deadlineClamped: boolean }
  >();
  // Track proven bounded parent `codemode` tool calls by toolCallId so nested
  // `tools.bash` waives the default ONLY when a bounded outer codemode
  // parent is genuinely active (fail-closed for non-codemode nested callers).
  const boundedCodemodeParents = new Map<string, number>();
  let externalDeadline: ExternalDeadline | null = null;
  let deadlineInitialized = false;

  const ensureDeadline = () => {
    if (!deadlineInitialized) {
      deadlineInitialized = true;
      externalDeadline = resolveExternalDeadline();
    }
    return externalDeadline;
  };

  const resetAll = (_event: unknown, ctx?: { sessionManager?: unknown }) => {
    injected.clear();
    boundedCodemodeParents.clear();
    if (
      externalDeadline?.kind === "relative" &&
      !isBoundChildSessionManager(ctx?.sessionManager)
    ) {
      resetSharedRelativeDeadline();
    }
    externalDeadline = null;
    deadlineInitialized = false;
  };

  pi.on("session_start", resetAll);
  pi.on("session_shutdown", resetAll);
  pi.on("agent_start", () => {
    ensureDeadline();
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (externalDeadline?.kind === "relative") {
      if (!isBoundChildSessionManager(ctx?.sessionManager)) {
        resetSharedRelativeDeadline();
      }
      externalDeadline = null;
      deadlineInitialized = false;
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (ctx.mode !== "print" && ctx.mode !== "json") return;
    const deadline = ensureDeadline();
    const deadlineCapSec = deadline
      ? computeDeadlineCapSeconds(deadline)
      : null;

    if (event.toolName === "bash") {
      const parentCodemodeTimeoutSec =
        event.parentToolCallId !== undefined
          ? boundedCodemodeParents.get(event.parentToolCallId)
          : undefined;
      if (event.input.timeout === undefined) {
        if (parentCodemodeTimeoutSec !== undefined) {
          // Proven bounded outer codemode parent already enforces its timeout_ms.
          // Do not silently inject a tighter default without attribution;
          // only clamp if an external deadline is tighter than the outer bound.
          if (
            deadlineCapSec !== null &&
            deadlineCapSec < parentCodemodeTimeoutSec
          ) {
            event.input.timeout = deadlineCapSec;
            injected.set(event.toolCallId, {
              timeoutSec: deadlineCapSec,
              deadlineClamped: true,
            });
          }
          return;
        }
        const defaultSec =
          deadline || isBoundChildSessionManager(ctx.sessionManager)
            ? BOUNDED_RUN_DEFAULT_SECONDS
            : DEFAULT_BASH_TIMEOUT_SECONDS;
        const deadlineClamped =
          deadlineCapSec !== null && deadlineCapSec < defaultSec;
        const applied = deadlineClamped ? deadlineCapSec : defaultSec;
        event.input.timeout = applied;
        injected.set(event.toolCallId, {
          timeoutSec: applied,
          deadlineClamped,
        });
      } else if (
        deadlineCapSec !== null &&
        typeof event.input.timeout === "number" &&
        Number.isFinite(event.input.timeout) &&
        event.input.timeout > deadlineCapSec
      ) {
        event.input.timeout = deadlineCapSec;
        injected.set(event.toolCallId, {
          timeoutSec: deadlineCapSec,
          deadlineClamped: true,
        });
      }
      return;
    }

    if (event.toolName === "codemode" && typeof event.input.code === "string") {
      // Pi 1.10's codemode defaults to Infinity timeout; bound headless scripts so
      // a runaway loop fails fast instead of hanging until container kill.
      // Mutating event.input in tool_call updates runtime execution only (not the
      // persisted assistant message), keeping KV-cache prefix stability at 100%.
      const enforced = enforceCodemodeTimeoutOption(
        event.input.code,
        DEFAULT_HEADLESS_CODEMODE_TIMEOUT_MS,
        deadlineCapSec !== null ? deadlineCapSec * 1_000 : null,
      );
      event.input.code = enforced.code;
      boundedCodemodeParents.set(
        event.toolCallId,
        Math.ceil(enforced.appliedTimeoutMs / 1_000),
      );
    }
  });

  pi.on("tool_result", (event) => {
    if (event.toolName === "codemode") {
      boundedCodemodeParents.delete(event.toolCallId);
    }
    const applied = injected.get(event.toolCallId);
    if (applied === undefined) return;
    injected.delete(event.toolCallId);
    // Never append prose to nested tool results (e.g. codemode tools.bash); scripts consume the text directly.
    if (event.parentToolCallId !== undefined) return;
    const last = event.content.at(-1);
    const timedOut =
      event.isError &&
      Number(
        TERMINAL_BASH_TIMEOUT_SUFFIX_RE.exec(
          last?.type === "text" ? last.text : "",
        )?.[1],
      ) === applied.timeoutSec;
    if (!timedOut) return;
    const note = applied.deadlineClamped
      ? formatDeadlineClampedTimeoutNote(applied.timeoutSec)
      : formatDefaultTimeoutNote(applied.timeoutSec);
    return {
      content: [...event.content, { type: "text" as const, text: note }],
    };
  });
}
