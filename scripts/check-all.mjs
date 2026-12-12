import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const CHECK_SCRIPTS = [
  "check:config-contract",
  "check:docs-contract",
  "check:discipline",
  "format:check",
  "lint",
  "typecheck",
  "check:web",
];

// Biome scans generated JSON files (`web/dist/build-info.json` and
// `web/browser-extension-portable/manifest.json`) that `check:web` rewrites via
// `build:web`. Run Biome checks in parallel right after `check:web` settles so
// formatting/linting always observe the final built artifacts without racing.
const POST_WEB_BUILD_SCRIPTS = new Set(["format:check", "lint"]);

function formatDuration(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function defaultBunCommand() {
  return process.platform === "win32" ? "bun.exe" : "bun";
}

function runSingleCheck(script, { bunCommand, bunArgs, cwd, env }) {
  return new Promise((resolveTask) => {
    const start = performance.now();
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveTask({
        script,
        durationMs: performance.now() - start,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        ...result,
      });
    };

    const child = spawn(bunCommand, [...bunArgs, script], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      finish({
        exitCode: 1,
        signal: null,
        error: error.message,
      });
    });
    child.on("close", (code, signal) => {
      finish({
        exitCode: code ?? 1,
        signal,
        error: null,
      });
    });
  });
}

export async function runChecks({
  scripts = CHECK_SCRIPTS,
  bunCommand = defaultBunCommand(),
  bunArgs = ["run"],
  cwd = process.cwd(),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const totalStart = performance.now();
  const launch = (script) =>
    runSingleCheck(script, { bunCommand, bunArgs, cwd, env }).then((result) => {
      const ok = result.exitCode === 0 && !result.signal && !result.error;
      const icon = ok ? "✓" : "✗";
      const detail = ok
        ? formatDuration(result.durationMs)
        : `${formatDuration(result.durationMs)}, exit ${result.exitCode}${
            result.signal ? ` (${result.signal})` : ""
          }`;
      stdout.write(`${icon} ${result.script} (${detail})\n`);
      return result;
    });

  const hasWebCheck = scripts.includes("check:web");
  const taskMap = new Map();
  let checkWebPromise = null;

  for (const script of scripts) {
    if (hasWebCheck && POST_WEB_BUILD_SCRIPTS.has(script)) continue;
    const task = launch(script);
    taskMap.set(script, task);
    if (script === "check:web") {
      checkWebPromise = task;
    }
  }

  if (checkWebPromise) {
    const postWebScripts = scripts.filter((script) =>
      POST_WEB_BUILD_SCRIPTS.has(script),
    );
    const postWebGate = checkWebPromise.then(() => undefined);
    for (const script of postWebScripts) {
      taskMap.set(
        script,
        postWebGate.then(() => launch(script)),
      );
    }
  }

  const results = await Promise.all(
    scripts.map((script) => taskMap.get(script)),
  );
  const totalMs = performance.now() - totalStart;
  const failed = results.filter(
    (result) => result.exitCode !== 0 || result.signal || result.error,
  );

  for (const failure of failed) {
    stderr.write(
      `\n--- ${failure.script} failed (exit ${failure.exitCode}${
        failure.signal ? `, signal ${failure.signal}` : ""
      }) ---\n`,
    );
    if (failure.error) stderr.write(`${failure.error}\n`);
    if (failure.stdout.trim()) stderr.write(`${failure.stdout.trimEnd()}\n`);
    if (failure.stderr.trim()) stderr.write(`${failure.stderr.trimEnd()}\n`);
  }

  const passedCount = results.length - failed.length;
  const summary =
    failed.length === 0
      ? `check: ${passedCount}/${results.length} passed in ${formatDuration(totalMs)}\n`
      : `check: ${passedCount}/${results.length} passed, ${failed.length} failed in ${formatDuration(totalMs)}\n`;
  (failed.length === 0 ? stdout : stderr).write(summary);

  return {
    exitCode: failed.length === 0 ? 0 : failed[0].exitCode || 1,
    totalMs,
    results,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  if (process.argv.length > 2) {
    process.stderr.write("Usage: node scripts/check-all.mjs\n");
    process.exit(1);
  }
  const { exitCode } = await runChecks();
  process.exit(exitCode);
}
