import { cooperatingWorkspace, withWorkspaceWrite } from "./workspace-write.ts";
import type {
  AgentSession,
  SourceInfo,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { planBashDecision } from "../plan-mode/bash-policy.ts";
import { isCanonicalInspection, isNativeToolSource } from "./child-session.ts";
import type { ExecutionAuthority } from "./execution-authority.ts";

export function childObservationPolicy(
  session: {
    getAllTools(): Array<{ name: string; sourceInfo?: SourceInfo }>;
    getToolDefinition(name: string): ToolDefinition | undefined;
    settingsManager?: Pick<
      AgentSession["settingsManager"],
      "getShellCommandPrefix"
    >;
  },
  structured?: ToolDefinition,
) {
  return (name: string, params: unknown) => {
    const tools = session.getAllTools();
    return (
      isCanonicalInspection(name, tools) ||
      (name === structured?.name &&
        session.getToolDefinition(name) === structured) ||
      (name === "bash" &&
        tools.some(
          (tool) =>
            tool.name === name &&
            !!tool.sourceInfo &&
            isNativeToolSource(name, tool.sourceInfo),
        ) &&
        !session.settingsManager?.getShellCommandPrefix() &&
        planBashDecision((params as { command?: unknown })?.command).allowed)
    );
  };
}

export const CHILD_TOOL_CALL_TIMEOUT_MS = 3 * 60 * 1_000;
export const MAX_CHILD_EXPLICIT_TIMEOUT_MS = 30 * 60 * 1_000;
const EXPLICIT_TIMEOUT_GRACE_MS = 5_000;

export function resolveChildToolCallTimeoutMs(
  toolName: string,
  params: unknown,
  defaultTimeoutMs = CHILD_TOOL_CALL_TIMEOUT_MS,
) {
  if (toolName !== "bash" && toolName !== "powershell") return defaultTimeoutMs;
  if (!params || typeof params !== "object") return defaultTimeoutMs;
  const rawTimeout = (params as { timeout?: unknown }).timeout;
  if (
    typeof rawTimeout !== "number" ||
    !Number.isFinite(rawTimeout) ||
    rawTimeout <= 0
  ) {
    return defaultTimeoutMs;
  }
  const requestedMs = Math.ceil(rawTimeout * 1_000) + EXPLICIT_TIMEOUT_GRACE_MS;
  if (requestedMs <= defaultTimeoutMs) return defaultTimeoutMs;
  return Math.max(
    defaultTimeoutMs,
    Math.min(MAX_CHILD_EXPLICIT_TIMEOUT_MS, requestedMs),
  );
}

interface ToolRegistry {
  getAllTools(): Array<{ name: string }>;
  getToolDefinition(name: string): ToolDefinition | undefined;
}

function formatTimeout(timeoutMs: number) {
  if (timeoutMs % 60_000 === 0) {
    const minutes = timeoutMs / 60_000;
    return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  }
  if (timeoutMs % 1_000 === 0) {
    const seconds = timeoutMs / 1_000;
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  return `${timeoutMs} ms`;
}

export class ToolCallTimeoutError extends Error {
  constructor(toolName: string, timeoutMs: number) {
    super(
      `Tool call "${toolName}" timed out after ${formatTimeout(timeoutMs)}.`,
    );
    this.name = "ToolCallTimeoutError";
  }
}

export async function runWithToolCallTimeout<T>(
  toolName: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  execute: (signal: AbortSignal) => Promise<T>,
  onBoundary?: (outcome: "timeout" | "cancelled") => void,
) {
  const observeBoundary = (outcome: "timeout" | "cancelled") => {
    try {
      onBoundary?.(outcome);
    } catch {
      /* Diagnostics cannot change tool execution. */
    }
  };
  if (signal?.aborted) {
    observeBoundary("cancelled");
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`Tool call "${toolName}" was aborted.`);
  }
  const timeoutController = new AbortController();
  const executionSignal = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;
  const timeoutError = new ToolCallTimeoutError(toolName, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      observeBoundary("timeout");
      reject(timeoutError);
      timeoutController.abort(timeoutError);
    }, timeoutMs);
  });

  let removeAbortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    const onAbort = () => {
      observeBoundary("cancelled");
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(`Tool call "${toolName}" was aborted.`),
      );
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });

  try {
    return await Promise.race([execute(executionSignal), timeout, aborted]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbortListener?.();
  }
}

/**
 * Wrap every currently registered child tool with an independent execution
 * timeout. Calling apply() again is safe and picks up tools registered later.
 */
export function createToolCallTimeoutGuard(
  timeoutMs = CHILD_TOOL_CALL_TIMEOUT_MS,
  onBoundary?: (toolCallId: string, outcome: "timeout" | "cancelled") => void,
  guard?: {
    authority: ExecutionAuthority;
    observational(name: string, params: unknown): boolean;
  },
) {
  const wrapped = new WeakMap<ToolDefinition, ToolDefinition["execute"]>();
  const pending = new Set<Promise<void>>();

  const wrap = (definition: ToolDefinition) => {
    if (wrapped.has(definition)) {
      if (wrapped.get(definition) !== definition.execute)
        throw new Error(`Protected tool was replaced: ${definition.name}`);
      return;
    }

    const execute = definition.execute;
    const wrappedExecute: ToolDefinition["execute"] = async (
      toolCallId,
      params,
      signal,
      onUpdate,
      ctx,
    ) => {
      const authority = guard?.authority;
      const effectful = guard && !guard.observational(definition.name, params);
      if (effectful && authority) {
        authority.authorize();
        signal = signal
          ? AbortSignal.any([signal, authority.signal])
          : authority.signal;
      }
      let effect: symbol | undefined;
      let underlying: Promise<void> | undefined;
      try {
        return await runWithToolCallTimeout(
          definition.name,
          resolveChildToolCallTimeoutMs(definition.name, params, timeoutMs),
          signal,
          (executionSignal) => {
            if (effectful) effect = authority?.registerEffect("child_write");
            const dispatch = async () =>
              execute.call(
                definition,
                toolCallId,
                params,
                executionSignal,
                onUpdate,
                ctx,
              );
            const workspace = effectful && cooperatingWorkspace(ctx?.cwd);
            const execution = workspace
              ? withWorkspaceWrite(ctx.cwd, async () => {
                  authority?.authorize();
                  executionSignal.throwIfAborted();
                  workspace.opaqueGeneration++;
                  try {
                    return await dispatch();
                  } finally {
                    workspace.opaqueGeneration++;
                  }
                })
              : dispatch();
            underlying = (async () => {
              let outcome: "completed" | "failed" | "cancelled" = "failed";
              try {
                const result = await execution;
                if (
                  result &&
                  typeof result === "object" &&
                  Array.isArray(result.content) &&
                  result.isError !== true
                )
                  outcome = "completed";
              } catch (error) {
                if (error instanceof Error && error.name === "AbortError")
                  outcome = "cancelled";
              } finally {
                try {
                  if (effect) authority?.settleEffect(effect, outcome);
                } finally {
                  if (underlying) pending.delete(underlying);
                  underlying = undefined;
                }
              }
            })().catch(() => {
              // Never let bookkeeping override the original execution result.
            });
            pending.add(underlying);
            return execution;
          },
          (outcome) => onBoundary?.(toolCallId, outcome),
        );
      } finally {
        // A timeout/abort result does not settle the original execution.
        if (underlying && authority) {
          effect ??= authority.registerEffect("child_write");
          authority.markUnknown(effect);
        }
      }
    };
    definition.execute = wrappedExecute;
    if (definition.execute !== wrappedExecute)
      throw new Error(`Failed to protect tool: ${definition.name}`);
    wrapped.set(definition, wrappedExecute);
  };

  return {
    get hasUnsettledExecution() {
      return pending.size > 0;
    },
    unsettledExecutions() {
      if (!pending.size) return;
      return (async () => {
        while (pending.size) await Promise.all(pending);
      })();
    },
    apply(session: ToolRegistry, toolName?: string) {
      if (toolName !== undefined) {
        const definition = session.getToolDefinition(toolName);
        if (!definition) throw new Error(`Child tool unavailable: ${toolName}`);
        wrap(definition);
        return;
      }
      for (const { name } of session.getAllTools()) {
        const definition = session.getToolDefinition(name);
        if (definition) wrap(definition);
      }
    },
  };
}
