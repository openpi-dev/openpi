import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractTerminalBashExit } from "../shared/bash-terminal.ts";

const signals = ["SIGKILL", "SIGSEGV", "SIGABRT", "SIGXCPU"] as const;

export function formatPosixSignalDiagnostic(
  exitCode: number,
  platform = process.platform,
) {
  if (platform === "win32") return;
  const name = signals.find(
    (name) => os.constants.signals[name] === exitCode - 128,
  );
  if (name)
    return `[bash] Exit ${exitCode} is consistent with ${name} (${exitCode - 128}).`;
}

// procfs and cgroup files often report size 0. Bound actual reads and
// associate the counter with the same open descriptor's identity.
function readSystemFile(file: string, limit: number) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return;
    const buffer = Buffer.allocUnsafe(limit + 1);
    let used = 0;
    while (used <= limit) {
      const n = fs.readSync(fd, buffer, used, buffer.length - used, null);
      if (!n)
        return {
          content: buffer.toString("utf8", 0, used),
          dev: stat.dev,
          ino: stat.ino,
        };
      used += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

function validPath(value: string) {
  return (
    value === "/" ||
    (value.startsWith("/") &&
      value
        .split("/")
        .slice(1)
        .every(
          (part) =>
            part && part !== "." && part !== ".." && !/[\s\\\0]/u.test(part),
        ))
  );
}

/** Only sample a uniquely mounted memory hierarchy. No host-wide fallback. */
export function readCgroupOomSample(
  platform = process.platform,
  read = readSystemFile,
) {
  if (platform !== "linux") return;
  try {
    const membership = read("/proc/self/cgroup", 8192)?.content;
    const mounts = read("/proc/self/mountinfo", 262144)?.content;
    if (!membership || !mounts) return;
    const groups = new Map<string, string>();
    for (const line of membership.split("\n")) {
      if (!line) continue;
      const match = /^(\d+):([^:]*):(.*)$/u.exec(line);
      if (!match) return;
      const [, id, controllers, group] = match;
      if (controllers && !controllers.split(",").includes("memory")) continue;
      const kind = controllers ? "cgroup" : "cgroup2";
      if (
        (controllers ? id!.startsWith("0") : id !== "0") ||
        groups.has(kind) ||
        !validPath(group!)
      )
        return;
      groups.set(kind, group!);
    }
    for (const kind of ["cgroup2", "cgroup"]) {
      const group = groups.get(kind);
      if (!group) continue;
      let scope: string | undefined;
      let mountPoint: string | undefined;
      let mountRoot: string | undefined;
      for (const line of mounts.split("\n")) {
        const [fields, info] = line.split(" - ");
        const [type, , options] = info?.split(" ") ?? [];
        if (
          type !== kind ||
          (kind === "cgroup" && !options?.split(",").includes("memory"))
        )
          continue;
        const [, , , root, mount] = fields!.split(" ");
        if (!root || !mount || !validPath(root) || !validPath(mount)) return;
        if (root !== "/" && group !== root && !group.startsWith(`${root}/`))
          continue;
        if (scope) return;
        mountPoint = mount;
        mountRoot = root;
        scope = path.posix.join(mount, group.slice(root.length));
      }
      if (!scope || !mountPoint) continue;
      for (let depth = 0; depth < 8; depth++) {
        const file = path.posix.join(
          scope,
          kind === "cgroup2" ? "memory.events" : "memory.oom_control",
        );
        try {
          const sample = read(file, 8192);
          if (!sample) return;
          const lines = sample.content
            .split("\n")
            .filter((line) => /^oom_kill\b/u.test(line));
          const count =
            lines.length === 1 && /^oom_kill (\d{1,20})$/u.exec(lines[0]!)?.[1];
          if (!count) return;
          return {
            identity: JSON.stringify([
              kind,
              group,
              mountPoint,
              mountRoot,
              file,
              String(sample.dev),
              String(sample.ino),
            ]),
            ancestor: depth > 0,
            count: BigInt(count),
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
        }
        if (scope === mountPoint) break;
        scope = path.posix.dirname(scope);
      }
    }
  } catch {
    // Unsupported, inaccessible or ambiguous evidence supplies no diagnosis.
  }
}

type Sample = ReturnType<typeof readCgroupOomSample>;

// Pi can omit structuredContent when it persists the result. Reconcile the
// captured code with any remaining metadata before projecting a diagnostic.
export function bashFailureEvidence(
  event: { details?: unknown; structuredContent?: unknown },
  capturedExitCode?: number,
) {
  const details = event.details as
    | {
        truncation?: { truncated?: boolean };
        fullOutputPath?: string;
        exitCode?: unknown;
        nonTerminal?: boolean;
        bashProcess?: { state?: unknown; exitCode?: unknown };
      }
    | undefined;
  const structured = event.structuredContent as
    | { truncated?: boolean; exit_code?: unknown }
    | undefined;
  if (
    details?.truncation?.truncated ||
    details?.fullOutputPath ||
    structured?.truncated
  )
    return;
  const code = extractTerminalBashExit(details, structured, capturedExitCode);
  if (code !== undefined) return code;
  const proc = details?.bashProcess;
  if (
    capturedExitCode !== undefined ||
    details?.nonTerminal ||
    (proc !== undefined && proc?.state !== "failed_to_start") ||
    details?.exitCode !== undefined ||
    proc?.exitCode !== undefined ||
    structured?.exit_code !== undefined
  )
    return;
  return "launch" as const;
}

export function diagnoseBashFailure(
  event: {
    isError: boolean;
    content: readonly { type: string; text?: string }[];
    details?: unknown;
    structuredContent?: unknown;
  },
  cwd: string,
  baseline?: Sample,
  readAfter = readCgroupOomSample,
) {
  if (!event.isError) return;
  const code = bashFailureEvidence(event);
  if (code === undefined) return;
  if (typeof code === "number") {
    const signal = formatPosixSignalDiagnostic(code);
    if (!signal || code !== 137 || !baseline) return signal;
    const after = readAfter();
    if (
      !after ||
      after.identity !== baseline.identity ||
      after.count <= baseline.count
    )
      return signal;
    return `${signal} Cgroup oom_kill increased by ${after.count - baseline.count}${baseline.ancestor ? " in an ancestor scope" : ""} during this call.`;
  }
  if (!cwd || !Array.isArray(event.content)) return;
  const block = event.content[0];
  if (
    event.content.length !== 1 ||
    block?.type !== "text" ||
    !block.text ||
    block.text.length > 512
  )
    return;
  const spawn = /^spawn [^\r\n\0]+ ENOENT$/u.test(block.text);
  if (
    !spawn &&
    block.text !==
      `Working directory does not exist: ${cwd}\nCannot execute bash commands.`
  )
    return;
  const prefix = spawn ? "[bash] Spawn ENOENT. " : "[bash] ";
  try {
    if (!fs.statSync(cwd).isDirectory())
      return `${prefix}The session working directory is not a directory.`;
    if (spawn)
      return `${prefix}The session working directory exists. Executable or interpreter resolution remains unconfirmed.`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      return `${prefix}The session working directory does not resolve now.`;
    if (code === "ENOTDIR")
      return `${prefix}The session working directory is not a directory.`;
  }
}
