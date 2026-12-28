// Pi can report a foreground exit inside ShellTimeoutError when descendants
// kept the output pipes open. That exit is not a terminal command result.
export const TERMINAL_BASH_TIMEOUT_LINE_RE =
  /^Command timed out after (\d+(?:\.\d+)?) seconds(?:\. The shell exited with code \d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.)?$/u;
export const TERMINAL_BASH_TIMEOUT_SUFFIX_RE = new RegExp(
  `(?:^|\\n)${TERMINAL_BASH_TIMEOUT_LINE_RE.source.slice(1, -1)}\\s*$`,
  "u",
);

/** Only reconcile explicit metadata. Shell output may contain arbitrary status lines. */
export function extractTerminalBashExit(
  details: unknown,
  structuredContent?: unknown,
  capturedExitCode?: number,
) {
  const meta = details as
    | {
        nonTerminal?: unknown;
        bashProcess?: { state?: unknown; exitCode?: unknown };
        exitCode?: unknown;
      }
    | undefined;
  const process = meta?.bashProcess;
  if (
    meta?.nonTerminal === true ||
    (process !== undefined && process?.state !== "exited")
  )
    return undefined;
  const structured = structuredContent as { exit_code?: unknown } | undefined;
  let exitCode: number | undefined;
  for (const code of [
    meta?.exitCode,
    process?.exitCode,
    structured?.exit_code,
    capturedExitCode,
  ]) {
    if (code === undefined) continue;
    if (
      typeof code !== "number" ||
      !Number.isSafeInteger(code) ||
      (exitCode !== undefined && code !== exitCode)
    )
      return undefined;
    exitCode = code;
  }
  return exitCode;
}
