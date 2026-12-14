import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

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
) {
  const wrapped = new WeakSet<ToolDefinition>();

  const wrap = (definition: ToolDefinition) => {
    if (wrapped.has(definition)) return;
    wrapped.add(definition);

    const execute = definition.execute;
    definition.execute = async (toolCallId, params, signal, onUpdate, ctx) =>
      runWithToolCallTimeout(
        definition.name,
        resolveChildToolCallTimeoutMs(definition.name, params, timeoutMs),
        signal,
        (signal) =>
          execute.call(definition, toolCallId, params, signal, onUpdate, ctx),
        (outcome) => onBoundary?.(toolCallId, outcome),
      );
  };

  return {
    apply(session: ToolRegistry) {
      for (const { name } of session.getAllTools()) {
        const definition = session.getToolDefinition(name);
        if (definition) wrap(definition);
      }
    },
  };
}
