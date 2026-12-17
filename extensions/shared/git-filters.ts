import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Inspect names only, including conditional includes, in the same repository
// and environment as the subsequent worktree read. Never cache across reads.
export async function disableGitFilters(
  cwd: string,
  options: { timeout: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) {
  const { stdout } = await exec(
    "git",
    ["--no-pager", "config", "--includes", "--null", "--name-only", "--list"],
    { cwd, ...options, encoding: "utf8" },
  );
  const filters = new Set<string>();
  for (const key of stdout.split("\0")) {
    const match = /^(filter\..*)\.(?:clean|smudge|process)$/su.exec(key);
    if (!match) continue;
    // -c splits at the first '=' and cannot faithfully represent every key.
    if (!/^filter\.[a-zA-Z0-9_.-]+$/u.test(match[1]!))
      throw new Error("Cannot safely disable Git filter");
    filters.add(match[1]!);
  }
  return [...filters].flatMap((name) => [
    "-c",
    name + ".clean=",
    "-c",
    name + ".smudge=",
    "-c",
    name + ".process=",
  ]);
}
