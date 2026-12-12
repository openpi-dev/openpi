export const STALE_VERIFICATION_CUSTOM_TYPE = "openpi-stale-verification";

const DOC_ONLY_PATH_RE =
  /(?:^|[\\/])(?:LICENSE|CHANGELOG|NOTICE)(?:\.[a-z0-9]+)?$|\.(?:md|mdx|txt|rst)$/iu;

const VERIFICATION_COMMAND_RE =
  /\b(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|typecheck|lint|verify)(?:[:\s]\S*)?|npx\s+(?:vitest|jest|tsc|biome|eslint|playwright|mocha)\b|vitest\b|jest\b|pytest\b|py\.test\b|cargo\s+(?:test|check|clippy)\b|go\s+(?:test|vet)\b|node\s+[^\n;|&]*--test\b|tsc\b[^\n;|&]*(?:--noEmit|-p\b|--build\b)|biome\s+(?:check|lint|ci)\b|eslint\b|ruff\s+check\b|mypy\b|make\s+(?:test|check)\b)/u;

export function isVerificationCommand(command: unknown): command is string {
  return (
    typeof command === "string" &&
    command.trim().length > 0 &&
    VERIFICATION_COMMAND_RE.test(command)
  );
}

export function isCodeOrConfigPath(filePath: unknown): filePath is string {
  if (typeof filePath !== "string") return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  return !DOC_ONLY_PATH_RE.test(trimmed);
}

function summarizeCommand(command: string) {
  const collapsed = command.trim().replace(/\s+/gu, " ");
  return collapsed.length <= 72 ? collapsed : `${collapsed.slice(0, 71)}…`;
}

function summarizePaths(paths: readonly string[]) {
  if (paths.length <= 3) return paths.join(", ");
  return `${paths.slice(0, 3).join(", ")} (+${paths.length - 3} more)`;
}

interface PendingToolInput {
  readonly toolName: string;
  readonly path?: string;
  readonly command?: string;
}

export function createStaleVerificationTracker() {
  const pendingCalls = new Map<string, PendingToolInput>();
  let sequence = 0;
  let lastPassingVerificationSeq = 0;
  let lastAnyVerificationSeq = 0;
  let lastVerificationCommand: string | null = null;
  let lastMutationSeq = 0;
  let remindedMutationSeq = 0;
  let mutatedPaths: string[] = [];

  const reset = () => {
    pendingCalls.clear();
    sequence = 0;
    lastPassingVerificationSeq = 0;
    lastAnyVerificationSeq = 0;
    lastVerificationCommand = null;
    lastMutationSeq = 0;
    remindedMutationSeq = 0;
    mutatedPaths = [];
  };

  const observeToolCall = (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly input?: unknown;
  }) => {
    const record =
      event.input && typeof event.input === "object"
        ? (event.input as Record<string, unknown>)
        : undefined;
    if (event.toolName === "edit" || event.toolName === "write") {
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof record?.path === "string" ? { path: record.path } : {}),
      });
      return;
    }
    if (event.toolName === "bash" || event.toolName === "powershell") {
      pendingCalls.set(event.toolCallId, {
        toolName: event.toolName,
        ...(typeof record?.command === "string"
          ? { command: record.command }
          : {}),
      });
    }
  };

  const observeToolResult = (event: {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly isError: boolean;
    readonly details?: unknown;
  }) => {
    const pending = pendingCalls.get(event.toolCallId);
    pendingCalls.delete(event.toolCallId);

    if (event.toolName === "edit" || event.toolName === "write") {
      if (event.isError) return;
      const targetPath = pending?.path;
      // Fail-open on pure docs (.md/.txt/CHANGELOG/LICENSE), track real code/config mutations.
      if (targetPath !== undefined && !isCodeOrConfigPath(targetPath)) return;
      sequence += 1;
      lastMutationSeq = sequence;
      const label = targetPath?.trim() || event.toolName;
      if (!mutatedPaths.includes(label)) {
        mutatedPaths.push(label);
      }
      return;
    }

    if (event.toolName === "bash" || event.toolName === "powershell") {
      const command = pending?.command;
      if (!isVerificationCommand(command)) return;
      sequence += 1;
      lastAnyVerificationSeq = sequence;
      const details = event.details as { exitCode?: unknown } | undefined;
      const exitZero =
        !event.isError &&
        (details?.exitCode === undefined || details.exitCode === 0);
      if (exitZero) {
        lastPassingVerificationSeq = sequence;
        lastVerificationCommand = summarizeCommand(command);
        mutatedPaths = [];
      }
    }
  };

  /**
   * Returns a single non-looping factual notice if workspace code/config files
   * were modified after the last passing verification in this run and no
   * subsequent verification command has been executed.
   */
  const checkBeforeSettle = (): string | null => {
    if (
      lastPassingVerificationSeq === 0 ||
      lastMutationSeq <= lastAnyVerificationSeq ||
      remindedMutationSeq >= lastMutationSeq
    ) {
      return null;
    }
    remindedMutationSeq = lastMutationSeq;
    const filesLabel =
      mutatedPaths.length > 0
        ? summarizePaths(mutatedPaths)
        : "workspace files";
    const cmdLabel = lastVerificationCommand ?? "last check";
    return `[verification] ${filesLabel} modified after the last passing check (\`${cmdLabel}\`); current state is unverified. Re-run verification before finishing if these edits affect behavior.`;
  };

  return {
    reset,
    observeToolCall,
    observeToolResult,
    checkBeforeSettle,
  };
}
