export type VerificationKind = "test" | "typecheck" | "lint" | "check";

export type VerificationOutcome =
  | "passed"
  | "failed"
  | "zero-tests"
  | "all-skipped"
  | "collection-only"
  | "cancelled"
  | "unknown";

export interface VerificationCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

export interface VerificationEvidence {
  readonly command: string;
  readonly scopeKey: string;
  readonly kind: VerificationKind;
  readonly exitCode?: number;
  readonly isError: boolean;
  readonly outcome: VerificationOutcome;
  readonly counts?: VerificationCounts;
  readonly failingCases: readonly string[];
  readonly passingCases: readonly string[];
  readonly failureFingerprint?: string;
  readonly anomalyNotice?: string;
  readonly executionInconclusive?: true;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/gu;

const COLLECTION_ONLY_FLAG_RE =
  /(?:^|\s)(?:--collect-only|--co|--listTests|--list-tests|--no-run|--version|-V|--help|-h)(?=\s|$)/u;

const EXPLICIT_ZERO_TESTS_RE =
  /(?:\bNo test files found\b|\bNo tests found\b|\bNo test suite found\b|\bRan 0 tests\b|\bcollected 0 items\b|\bno tests ran in\b|^1\.\.0\s*(?:#.*)?$)/imu;

const LINT_OR_TYPECHECK_NO_FILES_RE =
  /(?:\bNo files matched\b|\bNo files found\b|\bNothing to check\b)/iu;

const DURATION_SUFFIX_RE = /\s*\(\s*\d+(?:\.\d+)?\s*(?:ms|s|m|sec)\s*\)\s*$/iu;

const NODE_EMPTY_TAP_PLAN_RE = /^\s*1\.\.0\s*(?:#.*)?$/imu;

const TEST_FILE_ONLY_CASE_RE = /\.(?:m?js|cjs|m?ts|cts|jsx|tsx)$/iu;

function hasOnlyFileWrapperPasses(passingCases: readonly string[]): boolean {
  return (
    passingCases.length === 0 ||
    passingCases.every((name) => TEST_FILE_ONLY_CASE_RE.test(name))
  );
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function classifyVerificationKind(command: string): VerificationKind {
  const clean = command.trim();
  // Explicit test-runner tokens win over compound `tsc && vitest` / `eslint && pytest`
  // so zero-test and all-skipped invariants are never bypassed on compound test runs!
  if (
    /\b(?:vitest|jest|pytest|py\.test|mocha|playwright)\b|\bnode\s+(?:[^\n]*\s)?--test\b|\bpython(?:3)?\s+-m\s+(?:pytest|unittest)\b|\b(?:bun|npm|pnpm|yarn|cargo|go|make)\s+(?:run\s+)?test(?::\S+)?(?=\s|$)/iu.test(
      clean,
    )
  ) {
    return "test";
  }
  if (
    /\b(?:tsc|mypy|pyright|typecheck)\b|\bcargo\s+check\b|\bgo\s+vet\b/iu.test(
      clean,
    )
  ) {
    return "typecheck";
  }
  if (/\b(?:biome|eslint|ruff)\b|\brun\s+lint\b/iu.test(clean)) {
    return "lint";
  }
  if (
    /\b(?:bun|npm|pnpm|yarn|make)\s+(?:run\s+)?check(?::\S+)?(?=\s|$)/iu.test(
      clean,
    )
  ) {
    return "check";
  }
  return "test";
}

export function hasNonExecutingVerificationFlag(
  command: string,
  kind: VerificationKind,
): boolean {
  if (kind !== "test" && kind !== "check") {
    return /(?:^|\s)(?:--version|-V|--help|-h)(?=\s|$)/u.test(command);
  }
  return (
    COLLECTION_ONLY_FLAG_RE.test(command) ||
    /(?:^|\s)go\s+test\s+(?:[^\s;&|]+\s+)*?-{1,2}(?:test\.)?(?:list(?==|[\s;&|]|$)|c(?:=(?:1|t|T|true|True|TRUE))?(?=[\s;&|]|$))/u.test(
      command,
    )
  );
}

function normalizeCaseName(raw: string): string {
  return raw
    .replace(DURATION_SUFFIX_RE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 140);
}

function parseTestCountsAndCases(cleanText: string): {
  counts?: VerificationCounts;
  failingCases: string[];
  passingCases: string[];
  sawZeroBanner: boolean;
  ambiguousTap: boolean;
} {
  const lines = cleanText.split("\n");
  let sawCounts = false;
  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;

  let nodeTests: number | undefined;
  let nodePass: number | undefined;
  let nodeFail: number | undefined;
  let nodeSkip = 0;

  let bunPass: number | undefined;
  let bunFail: number | undefined;
  let bunSkip = 0;
  let sawBunRanBanner = false;

  let goOkPackages = 0;
  let goFailPackages = 0;
  let goNoTestPackages = 0;

  let mochaPass: number | undefined;
  let mochaFail = 0;
  let mochaPending = 0;

  let tapPlan: number | undefined;
  let tapPassCount = 0;
  let tapFailCount = 0;
  let tapSkipCount = 0;

  let unittestRan: number | undefined;
  let unittestSawStatus = false;
  let unittestPassed = 0;
  let unittestFailed = 0;
  let unittestSkipped = 0;

  const failingSet = new Set<string>();
  const passingSet = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Compiler / typecheck diagnostics (`path:line:col - error TS1234: msg` or `path(line,col): error TS1234: msg`)
    const tsMatch =
      /^([^\s:(]+)[(:](\d+)[,:]\d+\)?\s*(?:-\s*)?error\s+(TS\d+):\s*(.+)$/u.exec(
        line,
      );
    if (tsMatch) {
      const id = normalizeCaseName(
        `${tsMatch[1]}:${tsMatch[2]} ${tsMatch[3]} ${tsMatch[4]}`,
      );
      if (failingSet.size < 512) failingSet.add(id);
      continue;
    }

    // 2. Node `node --test` TAP / spec summary lines (accumulate across multi-group invocations!)
    const nodeSummary =
      /^(?:#|ℹ)\s+(tests|pass|fail|skipped|todo)\s+(\d+)$/u.exec(line);
    if (nodeSummary) {
      const key = nodeSummary[1]!;
      const val = Number(nodeSummary[2]);
      if (key === "tests") nodeTests = (nodeTests ?? 0) + val;
      else if (key === "pass") nodePass = (nodePass ?? 0) + val;
      else if (key === "fail") nodeFail = (nodeFail ?? 0) + val;
      else if (key === "skipped" || key === "todo") nodeSkip += val;
      continue;
    }

    // 3. Cargo test summary (`test result: ok. 14 passed; 0 failed; 0 ignored; ...`)
    const cargoSummary =
      /^test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored\b/u.exec(
        line,
      );
    if (cargoSummary) {
      sawCounts = true;
      totalPassed += Number(cargoSummary[1]);
      totalFailed += Number(cargoSummary[2]);
      totalSkipped += Number(cargoSummary[3]);
      continue;
    }

    // 4. Vitest / Jest `Tests:` or `Tests ` summary line
    if (
      /^Tests:?\s+/u.test(line) &&
      /\b(?:passed|failed|skipped|todo)\b/iu.test(line)
    ) {
      const p = /(\d+)\s+passed\b/iu.exec(line);
      const f = /(\d+)\s+failed\b/iu.exec(line);
      const s = /(\d+)\s+skipped\b/iu.exec(line);
      const t = /(\d+)\s+todo\b/iu.exec(line);
      if (p || f || s || t) {
        sawCounts = true;
        totalPassed += p ? Number(p[1]) : 0;
        totalFailed += f ? Number(f[1]) : 0;
        totalSkipped += (s ? Number(s[1]) : 0) + (t ? Number(t[1]) : 0);
        continue;
      }
    }

    // 5. Pytest summary banner (`=== 2 failed, 10 passed, 1 skipped in 0.42s ===`)
    //    AND quiet pytest summary without `===` (`1 skipped in 0.03s`, `1 passed, 72 deselected in 0.1s`, `1 xfailed in 0.1s`).
    if (
      /^=+.+\bin\s+\d+(?:\.\d+)?s\b.*=+$/u.test(line) ||
      /^\d+\s+(?:passed|failed|error|errors|skipped|xfailed|xpassed|deselected|warnings?)\b.*\bin\s+\d+(?:\.\d+)?s\b/iu.test(
        line,
      )
    ) {
      const p = /(\d+)\s+passed\b/iu.exec(line);
      const f = /(\d+)\s+(?:failed|error|errors)\b/iu.exec(line);
      const s = /(\d+)\s+skipped\b/iu.exec(line);
      const xf = /(\d+)\s+xfailed\b/iu.exec(line);
      const xp = /(\d+)\s+xpassed\b/iu.exec(line);
      if (p || f || s || xf || xp) {
        sawCounts = true;
        totalPassed += (p ? Number(p[1]) : 0) + (xp ? Number(xp[1]) : 0);
        totalFailed += f ? Number(f[1]) : 0;
        totalSkipped += (s ? Number(s[1]) : 0) + (xf ? Number(xf[1]) : 0);
        continue;
      }
    }

    // 6. Bun test summary (`12 pass`, `1 fail`, `Ran 13 tests across 2 files.`)
    if (/^Ran\s+\d+\s+tests?\s+across\s+\d+\s+files?/u.test(line)) {
      sawBunRanBanner = true;
      continue;
    }
    // 6b. Python unittest summary (`Ran 12 tests in 0.045s` followed by `OK`, `OK (skipped=3)`, or `FAILED (failures=2, errors=1, skipped=1)`)
    const unittestRanMatch =
      /^Ran\s+(\d+)\s+tests?\s+in\s+\d+(?:\.\d+)?s\b/u.exec(line);
    if (unittestRanMatch) {
      unittestRan = Number(unittestRanMatch[1]);
      continue;
    }
    const unittestOkMatch = /^OK(?:\s*\(([^)]+)\))?$/u.exec(line);
    if (unittestOkMatch) {
      const detail = unittestOkMatch[1] ?? "";
      const skippedM = /\bskipped=(\d+)\b/iu.exec(detail);
      const expectedFailM = /\bexpected failures=(\d+)\b/iu.exec(detail);
      const skippedCount =
        (skippedM ? Number(skippedM[1]) : 0) +
        (expectedFailM ? Number(expectedFailM[1]) : 0);
      if (unittestRan !== undefined || detail.length > 0) {
        unittestSawStatus = true;
        unittestSkipped += skippedCount;
        if (unittestRan !== undefined) {
          unittestPassed += Math.max(0, unittestRan - skippedCount);
          unittestRan = undefined;
        }
        continue;
      }
    }
    const unittestFailMatch = /^FAILED\s*\(([^)]+)\)$/u.exec(line);
    if (unittestFailMatch) {
      const detail = unittestFailMatch[1] ?? "";
      const failM = /\bfailures=(\d+)\b/iu.exec(detail);
      const errM = /\berrors=(\d+)\b/iu.exec(detail);
      const unexpM = /\bunexpected successes=(\d+)\b/iu.exec(detail);
      const skippedM = /\bskipped=(\d+)\b/iu.exec(detail);
      const expectedFailM = /\bexpected failures=(\d+)\b/iu.exec(detail);
      const failCount =
        (failM ? Number(failM[1]) : 0) +
        (errM ? Number(errM[1]) : 0) +
        (unexpM ? Number(unexpM[1]) : 0);
      const skippedCount =
        (skippedM ? Number(skippedM[1]) : 0) +
        (expectedFailM ? Number(expectedFailM[1]) : 0);
      if (failCount > 0 || skippedCount > 0) {
        unittestSawStatus = true;
        unittestFailed += failCount;
        unittestSkipped += skippedCount;
        if (unittestRan !== undefined) {
          unittestPassed += Math.max(0, unittestRan - failCount - skippedCount);
          unittestRan = undefined;
        }
        continue;
      }
    }
    const bunLine = /^(\d+)\s+(pass|fail|skip|todo)$/u.exec(line);
    if (bunLine) {
      const val = Number(bunLine[1]);
      const kind = bunLine[2]!;
      if (kind === "pass") bunPass = (bunPass ?? 0) + val;
      else if (kind === "fail") bunFail = (bunFail ?? 0) + val;
      else bunSkip += val;
      continue;
    }

    // 7. Mocha summary (`12 passing (34ms)`, `2 pending`, `1 failing`)
    const mochaPassMatch = /^(\d+)\s+passing\b/u.exec(line);
    if (mochaPassMatch) {
      mochaPass = (mochaPass ?? 0) + Number(mochaPassMatch[1]);
      continue;
    }
    const mochaPendingMatch = /^(\d+)\s+pending\b/u.exec(line);
    if (mochaPendingMatch) {
      mochaPending += Number(mochaPendingMatch[1]);
      continue;
    }
    const mochaFailMatch = /^(\d+)\s+failing\b/u.exec(line);
    if (mochaFailMatch) {
      mochaFail += Number(mochaFailMatch[1]);
      continue;
    }

    // 8. Go package summary lines (`ok  \texample.com/pkg\t0.012s`, `ok  \tpkg\t(cached)`, `FAIL\tpkg\t0.04s`)
    // Exclude bare TAP numeric indices (`ok 1 - ...`) so TAP skipped/failing runs never mimic Go packages.
    if (/^ok\s+(?!\d+\s)\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/u.test(line)) {
      if (/\[no tests to run\]$/u.test(line)) goNoTestPackages += 1;
      else goOkPackages += 1;
      continue;
    }
    if (
      /^FAIL\s+(?!\d+\s)\S+\s+(?:\d+(?:\.\d+)?s|\[[^\]]+\])/u.test(line) &&
      !line.includes(".test.") &&
      !line.includes(".spec.")
    ) {
      goFailPackages += 1;
      continue;
    }
    if (/^\?\s+(?!\d+\s)\S+\s+\[no test files\]/u.test(line)) {
      goNoTestPackages += 1;
      continue;
    }

    // 9. Individual case extraction (TAP, Node/Vitest/Jest/Bun/Pytest/Cargo/Go)
    const plan = /^1\.\.(\d+)(?:\s+#.*)?$/u.exec(line);
    if (plan) {
      tapPlan = Number(plan[1]);
      continue;
    }
    const tapFail = /^not ok\s+\d+\s*(?:-\s*)?(.*)$/u.exec(line);
    if (tapFail) {
      const desc = tapFail[1] ?? "";
      if (/#\s*(?:SKIP|TODO)\b/iu.test(desc)) {
        tapSkipCount += 1;
      } else {
        tapFailCount += 1;
        const name = normalizeCaseName(
          desc.replace(/\s+#\s*(?:SKIP|TODO).*$/iu, ""),
        );
        if (name && failingSet.size < 512) {
          failingSet.add(name);
        }
      }
      continue;
    }
    const tapPass = /^ok\s+\d+\s*(?:-\s*)?(.*)$/u.exec(line);
    if (tapPass) {
      const desc = tapPass[1] ?? "";
      if (/#\s*(?:SKIP|TODO)\b/iu.test(desc)) {
        tapSkipCount += 1;
      } else {
        tapPassCount += 1;
        const name = normalizeCaseName(desc);
        if (name && passingSet.size < 512) passingSet.add(name);
      }
      continue;
    }

    const bulletFail = /^(?:✖|✗|✕|×|\(fail\))\s+(.+)$/u.exec(line);
    if (bulletFail) {
      const name = normalizeCaseName(bulletFail[1]!);
      if (name && !name.startsWith("failing tests:") && failingSet.size < 512) {
        failingSet.add(name);
      }
      continue;
    }
    const bulletPass = /^(?:✔|✓|\(pass\))\s+(.+)$/u.exec(line);
    if (bulletPass) {
      const name = normalizeCaseName(bulletPass[1]!);
      if (name && passingSet.size < 512) passingSet.add(name);
      continue;
    }

    const pytestCase = /^(FAILED|PASSED)\s+(\S+::\S+)/u.exec(line);
    if (pytestCase) {
      const name = normalizeCaseName(pytestCase[2]!);
      if (pytestCase[1] === "FAILED") {
        if (failingSet.size < 512) failingSet.add(name);
      } else if (passingSet.size < 512) {
        passingSet.add(name);
      }
      continue;
    }
    // Pytest verbose line order (`testing/test_foo.py::test_bar PASSED [100%]`)
    const pytestVerboseCase = /^(\S+::\S+)\s+(PASSED|FAILED)\b/u.exec(line);
    if (pytestVerboseCase) {
      const name = normalizeCaseName(pytestVerboseCase[1]!);
      if (pytestVerboseCase[2] === "FAILED") {
        if (failingSet.size < 512) failingSet.add(name);
      } else if (passingSet.size < 512) {
        passingSet.add(name);
      }
      continue;
    }

    const cargoCase = /^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED)$/u.exec(line);
    if (cargoCase) {
      const name = normalizeCaseName(cargoCase[1]!);
      if (cargoCase[2] === "FAILED") {
        if (failingSet.size < 512) failingSet.add(name);
      } else if (passingSet.size < 512) {
        passingSet.add(name);
      }
      continue;
    }

    const goCase = /^---\s+(FAIL|PASS):\s+(\S+)/u.exec(line);
    if (goCase) {
      const name = normalizeCaseName(goCase[2]!);
      if (goCase[1] === "FAIL") {
        if (failingSet.size < 512) failingSet.add(name);
      } else if (passingSet.size < 512) {
        passingSet.add(name);
      }
    }
  }

  const hasNodeSummary =
    nodePass !== undefined || nodeFail !== undefined || nodeTests !== undefined;
  if (hasNodeSummary) {
    sawCounts = true;
    totalPassed += nodePass ?? 0;
    totalFailed += nodeFail ?? 0;
    totalSkipped += nodeSkip;
  }
  if (sawBunRanBanner || (bunPass !== undefined && bunFail !== undefined)) {
    sawCounts = true;
    totalPassed += bunPass ?? 0;
    totalFailed += bunFail ?? 0;
    totalSkipped += bunSkip;
  }
  if (mochaPass !== undefined) {
    sawCounts = true;
    totalPassed += mochaPass;
    totalFailed += mochaFail;
    totalSkipped += mochaPending;
  }
  if (unittestSawStatus) {
    sawCounts = true;
    totalPassed += unittestPassed;
    totalFailed += unittestFailed;
    totalSkipped += unittestSkipped;
  }
  if (
    !sawCounts &&
    (goOkPackages > 0 || goFailPackages > 0 || goNoTestPackages > 0)
  ) {
    sawCounts = true;
    totalPassed += goOkPackages;
    totalFailed += goFailPackages;
  }
  if (
    !sawCounts &&
    (tapPassCount > 0 || tapFailCount > 0 || tapSkipCount > 0)
  ) {
    sawCounts = true;
    totalPassed += tapPassCount;
    totalFailed += tapFailCount;
    totalSkipped += tapSkipCount;
  }

  const sawZeroBanner =
    EXPLICIT_ZERO_TESTS_RE.test(cleanText) ||
    (goNoTestPackages > 0 && goOkPackages === 0 && goFailPackages === 0) ||
    (nodeTests === 0 &&
      (nodePass ?? 0) === 0 &&
      (nodeFail ?? 0) === 0 &&
      nodeSkip === 0);

  // A pipeline can retain only early cases or only the outer file-wrapper totals.
  // Plain TAP without Node totals must account for every case in its plan.
  const passingCases = [...passingSet];
  const hasExecution =
    !hasOnlyFileWrapperPasses(passingCases) ||
    (passingCases.length === 0 && (tapPlan ?? 0) > 0);
  const completeTap = hasNodeSummary
    ? nodePass !== undefined &&
      nodeFail === 0 &&
      nodeTests === nodePass + nodeSkip
    : tapPlan === tapPassCount + tapSkipCount;
  const ambiguousTap =
    (hasNodeSummary || tapPassCount > 0) &&
    (!completeTap || !hasExecution || tapFailCount > 0);

  return {
    ambiguousTap,
    ...(sawCounts
      ? {
          counts: {
            passed: totalPassed,
            failed: totalFailed,
            skipped: totalSkipped,
          },
        }
      : {}),
    failingCases: [...failingSet],
    passingCases,
    sawZeroBanner,
  };
}

function buildFailureFingerprint(
  failingCases: readonly string[],
  cleanText: string,
): string | undefined {
  if (failingCases.length > 0) {
    return [...failingCases].sort().slice(0, 16).join(" | ");
  }
  const lines = cleanText.split("\n");
  const keyDiag: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (
      /\b(?:error|fail|failed|assertionerror|typeerror|referenceerror|syntaxerror|panic)\b/iu.test(
        trimmed,
      )
    ) {
      // Normalize timestamps/temp dirs/durations only; preserve HTTP/status/expected numbers!
      const stable = trimmed
        .replace(DURATION_SUFFIX_RE, "")
        .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, "<ts>")
        .replace(/\s+/gu, " ")
        .slice(0, 160);
      keyDiag.push(stable);
      if (keyDiag.length >= 3) break;
    }
  }
  return keyDiag.length > 0 ? keyDiag.join(" || ") : undefined;
}

/**
 * Computes canonical `VerificationEvidence` from a shell verification command
 * and its raw tool execution output.
 *
 * When `rawOutput` is `undefined` (e.g. lightweight unit test stubs that do not
 * supply tool output text), preserves exit-code semantics unless the command
 * itself carries non-executing flags (`--collect-only`, `--listTests`, etc.).
 */
export function analyzeVerificationExecution(options: {
  readonly command: string;
  readonly scopeKey: string;
  readonly isError: boolean;
  readonly exitCode?: number;
  readonly rawOutput?: string;
  readonly aborted?: boolean;
  readonly exitCodeReliable?: boolean;
}): VerificationEvidence {
  const {
    command,
    scopeKey,
    isError,
    exitCode,
    rawOutput,
    aborted,
    exitCodeReliable = true,
  } = options;
  const kind = classifyVerificationKind(command);
  const cleanText = rawOutput !== undefined ? stripAnsi(rawOutput) : undefined;

  if (
    aborted ||
    (isError &&
      exitCode === undefined &&
      cleanText !== undefined &&
      /\b(?:command timed out|timed out after|timeout exceeded)\b/iu.test(
        cleanText,
      ))
  ) {
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      outcome: "cancelled",
      failingCases: [],
      passingCases: [],
    };
  }

  const parsed =
    cleanText !== undefined
      ? parseTestCountsAndCases(cleanText)
      : {
          failingCases: [],
          passingCases: [],
          sawZeroBanner: false,
          ambiguousTap: false,
        };

  const collectionExitAllowed =
    !isError && (exitCode === undefined || exitCode === 0 || exitCode === 5);
  if (collectionExitAllowed && hasNonExecutingVerificationFlag(command, kind)) {
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      outcome: "collection-only",
      failingCases: [],
      passingCases: [],
      anomalyNotice:
        "[verification] command listed/collected without executing assertions; modified files remain unverified.",
    };
  }

  // Pytest exit code 5 specifically means "No tests were collected".
  if (
    exitCode === 5 &&
    (parsed.sawZeroBanner || /\bpytest\b|\bpy\.test\b/iu.test(command))
  ) {
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      outcome: "zero-tests",
      ...(parsed.counts ? { counts: parsed.counts } : {}),
      failingCases: [],
      passingCases: [],
      anomalyNotice:
        "[verification] exit 5 · 0 tests collected/executed; modified files remain unverified.",
    };
  }

  const exitZero = !isError && (exitCode === undefined || exitCode === 0);
  if (!exitZero) {
    const fingerprint =
      cleanText !== undefined
        ? buildFailureFingerprint(parsed.failingCases, cleanText)
        : undefined;
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      // Preserve the failure for verification credit while distinguishing a
      // runner that supplied evidence it did not execute the requested checks.
      ...(parsed.sawZeroBanner ||
      (cleanText &&
        /^(?:usage:|error collecting |error: (?:unknown option|unrecognized arguments|cannot find module)|internalerror>|.*failed to collect )/imu.test(
          cleanText,
        ))
        ? { executionInconclusive: true as const }
        : {}),
      outcome: "failed",
      ...(parsed.counts ? { counts: parsed.counts } : {}),
      failingCases: parsed.failingCases,
      passingCases: parsed.passingCases,
      ...(fingerprint ? { failureFingerprint: fingerprint } : {}),
    };
  }

  // Node v22 `node --test --test-name-pattern=NONEXISTENT file.test.mjs` prints
  // `TAP version 13\n1..0` for the empty inner subtest plan while wrapping the file
  // itself as `ok 1 - .../file.test.mjs` (`# tests 1 / # pass 1`)!
  if (
    cleanText !== undefined &&
    (kind === "test" || kind === "check") &&
    !parsed.counts?.failed &&
    parsed.failingCases.length === 0 &&
    NODE_EMPTY_TAP_PLAN_RE.test(cleanText) &&
    hasOnlyFileWrapperPasses(parsed.passingCases)
  ) {
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      outcome: "zero-tests",
      ...(parsed.counts ? { counts: parsed.counts } : {}),
      failingCases: [],
      passingCases: [],
      anomalyNotice:
        "[verification] exit 0 · 0 tests executed (test-name filter matched 0 subtests; modified files remain unverified).",
    };
  }

  // Piped verification commands (e.g. `pytest ... 2>&1 | tail -n 40`) have an unreliable
  // shell exit code (exit 0 comes from `tail`, not `pytest`). Judge strictly from parsed
  // summary counts; never declare "passed" when counts are missing!
  if (!exitCodeReliable) {
    if (parsed.counts) {
      if (parsed.counts.failed > 0) {
        const fingerprint =
          cleanText !== undefined
            ? buildFailureFingerprint(parsed.failingCases, cleanText)
            : undefined;
        return {
          command,
          scopeKey,
          kind,
          exitCode,
          isError,
          outcome: "failed",
          counts: parsed.counts,
          failingCases: parsed.failingCases,
          passingCases: parsed.passingCases,
          ...(fingerprint ? { failureFingerprint: fingerprint } : {}),
        };
      }
      if (parsed.counts.passed === 0 && parsed.counts.skipped > 0) {
        return {
          command,
          scopeKey,
          kind,
          exitCode,
          isError,
          outcome: "all-skipped",
          counts: parsed.counts,
          failingCases: [],
          passingCases: [],
          anomalyNotice: `[verification] 0 passing assertions (${parsed.counts.skipped} skipped/todo); modified files remain unverified.`,
        };
      }
      if (parsed.counts.passed === 0 && parsed.counts.skipped === 0) {
        return {
          command,
          scopeKey,
          kind,
          exitCode,
          isError,
          outcome: "zero-tests",
          counts: parsed.counts,
          failingCases: [],
          passingCases: [],
          anomalyNotice:
            "[verification] 0 tests executed (filter/target matched no cases); modified files remain unverified.",
        };
      }
      if (parsed.ambiguousTap) {
        return {
          command,
          scopeKey,
          kind,
          exitCode,
          isError,
          outcome: "unknown",
          failingCases: parsed.failingCases,
          passingCases: parsed.passingCases,
        };
      }
      return {
        command,
        scopeKey,
        kind,
        exitCode,
        isError,
        outcome: "passed",
        counts: parsed.counts,
        failingCases: [],
        passingCases: parsed.passingCases,
      };
    }
    if (parsed.failingCases.length > 0) {
      const fingerprint =
        cleanText !== undefined
          ? buildFailureFingerprint(parsed.failingCases, cleanText)
          : undefined;
      return {
        command,
        scopeKey,
        kind,
        exitCode,
        isError,
        outcome: "failed",
        failingCases: parsed.failingCases,
        passingCases: parsed.passingCases,
        ...(fingerprint ? { failureFingerprint: fingerprint } : {}),
      };
    }
    return {
      command,
      scopeKey,
      kind,
      exitCode,
      isError,
      outcome: "unknown",
      failingCases: [],
      passingCases: parsed.passingCases,
    };
  }

  // Exit 0 path: verify assertions actually ran when output text was observed!
  if (cleanText !== undefined) {
    if (
      (kind === "typecheck" || kind === "lint") &&
      LINT_OR_TYPECHECK_NO_FILES_RE.test(cleanText)
    ) {
      return {
        command,
        scopeKey,
        kind,
        exitCode,
        isError,
        outcome: "zero-tests",
        failingCases: [],
        passingCases: [],
        anomalyNotice:
          "[verification] exit 0 · 0 files matched check target; modified files remain unverified.",
      };
    }

    if (kind === "test" || kind === "check") {
      if (parsed.counts) {
        if (parsed.counts.failed > 0) {
          const fingerprint = buildFailureFingerprint(
            parsed.failingCases,
            cleanText,
          );
          return {
            command,
            scopeKey,
            kind,
            exitCode,
            isError,
            outcome: "failed",
            counts: parsed.counts,
            failingCases: parsed.failingCases,
            passingCases: parsed.passingCases,
            ...(fingerprint ? { failureFingerprint: fingerprint } : {}),
            anomalyNotice: `[verification] exit 0 despite ${parsed.counts.failed} reported test failure(s); check runner exit-code handling.`,
          };
        }
        if (parsed.counts.passed === 0 && parsed.counts.skipped > 0) {
          return {
            command,
            scopeKey,
            kind,
            exitCode,
            isError,
            outcome: "all-skipped",
            counts: parsed.counts,
            failingCases: [],
            passingCases: [],
            anomalyNotice: `[verification] exit 0 · 0 passing assertions (${parsed.counts.skipped} skipped/todo); modified files remain unverified.`,
          };
        }
        if (parsed.counts.passed === 0 && parsed.counts.skipped === 0) {
          return {
            command,
            scopeKey,
            kind,
            exitCode,
            isError,
            outcome: "zero-tests",
            counts: parsed.counts,
            failingCases: [],
            passingCases: [],
            anomalyNotice:
              "[verification] exit 0 · 0 tests executed (filter/target matched no cases); modified files remain unverified.",
          };
        }
      } else if (parsed.sawZeroBanner && parsed.passingCases.length === 0) {
        return {
          command,
          scopeKey,
          kind,
          exitCode,
          isError,
          outcome: "zero-tests",
          failingCases: [],
          passingCases: [],
          anomalyNotice:
            "[verification] exit 0 · 0 tests executed (filter/target matched no cases); modified files remain unverified.",
        };
      }
    }
  }

  return {
    command,
    scopeKey,
    kind,
    exitCode,
    isError,
    outcome: "passed",
    ...(parsed.counts ? { counts: parsed.counts } : {}),
    failingCases: [],
    passingCases: parsed.passingCases,
  };
}

const MAX_TRACKED_SCOPES = 8;

/**
 * Bounded O(n) cross-run `[test Δ]` tracker across sequential runs of the same
 * verification `scopeKey` within the active session branch.
 *
 * Emits 0 chars when a clean baseline stays green. Surfaces concise regressions,
 * confirmed fixes, unchanged failures, and scope-shrinkage warnings at Turn-0.
 */
export function createVerificationDeltaTracker() {
  const historyByScope = new Map<string, VerificationEvidence>();
  const passedCaseLedger = new Set<string>();
  const MAX_PASSED_LEDGER_CASES = 1_024;

  const reset = () => {
    historyByScope.clear();
    passedCaseLedger.clear();
  };

  const recordPassingCases = (cases: readonly string[]) => {
    for (const c of cases) {
      if (passedCaseLedger.size >= MAX_PASSED_LEDGER_CASES) break;
      passedCaseLedger.add(c);
    }
  };

  const observe = (current: VerificationEvidence): string | undefined => {
    if (current.outcome === "cancelled" || current.outcome === "unknown") {
      return current.anomalyNotice;
    }

    const previous = historyByScope.get(current.scopeKey);

    if (
      current.outcome === "zero-tests" ||
      current.outcome === "all-skipped" ||
      current.outcome === "collection-only"
    ) {
      if (
        previous &&
        previous.outcome === "failed" &&
        (previous.failingCases.length > 0 || (previous.counts?.failed ?? 0) > 0)
      ) {
        const prevFailCount =
          previous.counts?.failed ?? previous.failingCases.length;
        return `${current.anomalyNotice ?? "[verification] 0 assertions executed."} Prior run of this scope had ${prevFailCount} failure(s) — NOT verified fixed.`;
      }
      return current.anomalyNotice;
    }

    // A crashed or aborted-early failed run (e.g. conftest SyntaxError, compile error, exit 4)
    // that reported zero counts and zero test cases must NEVER overwrite the prior baseline or
    // falsely claim earlier failures were `-resolved`!
    if (
      current.outcome === "failed" &&
      current.counts === undefined &&
      current.failingCases.length === 0 &&
      current.passingCases.length === 0
    ) {
      if (
        previous &&
        previous.outcome === "failed" &&
        (previous.failingCases.length > 0 || (previous.counts?.failed ?? 0) > 0)
      ) {
        const prevFailTotal =
          previous.counts?.failed ?? previous.failingCases.length;
        const crashNote = `[test Δ] run failed before reporting test cases (prior ${prevFailTotal} failure(s) still unresolved)`;
        return current.anomalyNotice
          ? `${current.anomalyNotice}\n${crashNote}`
          : crashNote;
      }
      return current.anomalyNotice;
    }

    // Check cross-scope regressions against cases already observed passing earlier in this session
    const crossScopeRegressed = current.failingCases.filter((c) =>
      passedCaseLedger.has(c),
    );
    recordPassingCases(current.passingCases);

    // Refresh LRU position for valid passed/failed run
    historyByScope.delete(current.scopeKey);
    historyByScope.set(current.scopeKey, current);
    if (historyByScope.size > MAX_TRACKED_SCOPES) {
      const oldest = historyByScope.keys().next().value;
      if (oldest !== undefined) historyByScope.delete(oldest);
    }

    if (!previous) {
      if (crossScopeRegressed.length > 0) {
        const base = `[test Δ] cross-scope regression (${crossScopeRegressed.length}): ${crossScopeRegressed.slice(0, 2).join("; ")} passed earlier in this session`;
        return current.anomalyNotice
          ? `${current.anomalyNotice}\n${base}`
          : base;
      }
      return current.anomalyNotice;
    }

    // Scope-shrinkage check: previous run failed on e.g. 50 tests, current run of same command executed 1 test and "passed"
    const prevExecuted = previous.counts
      ? previous.counts.passed + previous.counts.failed
      : 0;
    const currExecuted = current.counts
      ? current.counts.passed + current.counts.failed
      : 0;
    if (
      previous.outcome === "failed" &&
      current.outcome === "passed" &&
      prevExecuted >= 4 &&
      currExecuted > 0 &&
      currExecuted <= Math.floor(prevExecuted * 0.25)
    ) {
      const prevPassLookup = new Set(current.passingCases);
      const unobservedPriorFails = previous.failingCases.filter(
        (c) => !prevPassLookup.has(c),
      );
      if (
        previous.failingCases.length === 0 ||
        unobservedPriorFails.length > 0
      ) {
        return `[verification] scope shrank ${prevExecuted} -> ${currExecuted} executed case(s); ${unobservedPriorFails.length || (previous.counts?.failed ?? 1)} prior failure(s) were not observed passing.`;
      }
    }

    // Both passed cleanly -> 0 extra tokens!
    if (previous.outcome === "passed" && current.outcome === "passed") {
      return current.anomalyNotice;
    }

    const prevFails = new Set(previous.failingCases);
    const currFails = new Set(current.failingCases);
    const currPasses = new Set(current.passingCases);
    const prevPasses = new Set(previous.passingCases);

    const regressed: string[] = [];
    const newlyReported: string[] = [];
    for (const c of currFails) {
      if (!prevFails.has(c)) {
        if (prevPasses.has(c) || previous.outcome === "passed") {
          regressed.push(c);
        } else {
          newlyReported.push(c);
        }
      }
    }

    const confirmedFixed: string[] = [];
    const noLongerReported: string[] = [];
    for (const c of prevFails) {
      if (!currFails.has(c)) {
        if (currPasses.has(c) || current.outcome === "passed") {
          confirmedFixed.push(c);
        } else {
          noLongerReported.push(c);
        }
      }
    }

    const unchanged = previous.failingCases.filter((c) => currFails.has(c));

    const prevFailTotal =
      previous.counts?.failed ?? previous.failingCases.length;
    const currFailTotal = current.counts?.failed ?? current.failingCases.length;

    // When transitioning failed -> passed with clean full run, 0 extra chatter needed unless user wants confirmation (keep 0 tokens!).
    if (current.outcome === "passed" && regressed.length === 0) {
      return current.anomalyNotice;
    }

    const parts: string[] = [];
    if (prevFailTotal > 0 || currFailTotal > 0) {
      parts.push(`failures ${prevFailTotal} -> ${currFailTotal}`);
    }
    if (regressed.length > 0) {
      parts.push(
        `+regressed(${regressed.length}): ${regressed.slice(0, 2).join("; ")}`,
      );
    } else if (newlyReported.length > 0) {
      parts.push(
        `+new(${newlyReported.length}): ${newlyReported.slice(0, 2).join("; ")}`,
      );
    }
    if (confirmedFixed.length > 0) {
      parts.push(
        `-fixed(${confirmedFixed.length}): ${confirmedFixed.slice(0, 2).join("; ")}`,
      );
    } else if (noLongerReported.length > 0) {
      parts.push(`-resolved(${noLongerReported.length})`);
    }
    if (unchanged.length > 0) {
      parts.push(
        `=unchanged(${unchanged.length}): ${unchanged.slice(0, 2).join("; ")}`,
      );
    }

    if (parts.length === 0) return current.anomalyNotice;
    const deltaLine = `[test Δ] ${parts.join(" · ")}`;
    return current.anomalyNotice
      ? `${current.anomalyNotice}\n${deltaLine}`
      : deltaLine;
  };

  return {
    reset,
    observe,
  };
}

export const EVAL_DELTA_MARKER = "[eval delta]";
const MAX_EVAL_METRIC_SCOPES = 8;

export interface ExtractedNumericMetric {
  readonly key: string;
  readonly seriesKey: string;
  readonly value: number;
  readonly raw: string;
  readonly unit?: string;
}

const EVAL_METRIC_NUMBER = /[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/u;
const EVAL_METRIC_NAME =
  /(?:(?:rel(?:ative)?|abs(?:olute)?|max|min|mean|avg|val|train|test)[_-]?)?(?:p50|p90|p95|p99(?:\.9)?|throughput|rps|qps|ops\/s|req\/s|speedup|accuracy|pass@1|f1|precision|recall|auc|iou|r2|relmse|rmse|mse|mae|loss|residual|latency|objective|profit|penalty|score|energy|solve(?:[_-]?time)?|elapsed|wall(?:[_-]?time)?)(?:[_-]?(?:ms|us|ns|s|sec|norm|pct))?/iu;
const EVAL_METRIC_PAIR_RE = new RegExp(
  String.raw`(?:^|[\s,;|(\[{"'])("${EVAL_METRIC_NAME.source}"|${EVAL_METRIC_NAME.source})\s*(?::|=)\s*(${EVAL_METRIC_NUMBER.source})(?!,\d{3})(?:\s?(x|%|ms|us|ns|s|sec))?(?=$|[\s,;)\]}"'])`,
  "giu",
);
const EVAL_METRIC_SPACE_RE = new RegExp(
  String.raw`(?:^|[\s,;|(\[])(${EVAL_METRIC_NAME.source})\s+(${EVAL_METRIC_NUMBER.source})(?!,\d{3})(?:\s?(x|%|ms|us|ns|s|sec))?(?=$|[\s,;)\]])`,
  "giu",
);
const CODE_OR_LINENO_LINE_RE =
  /^(?:L?\d+:|\s*(?:const|let|var|export|import|int|long|double|float|auto|def|class|struct|return|if|for|while)\b)/u;

function normalizeMetricUnit(
  key: string,
  value: number,
  unit: string | undefined,
): { readonly seriesKey: string; readonly normalizedValue: number } {
  if (unit === "ns") {
    return { seriesKey: `${key}\0time`, normalizedValue: value * 1e-9 };
  }
  if (unit === "us") {
    return { seriesKey: `${key}\0time`, normalizedValue: value * 1e-6 };
  }
  if (unit === "ms") {
    return { seriesKey: `${key}\0time`, normalizedValue: value * 1e-3 };
  }
  if (unit === "s" || unit === "sec") {
    return { seriesKey: `${key}\0time`, normalizedValue: value };
  }
  if (unit === "%" || unit === "x") {
    return { seriesKey: `${key}\0${unit}`, normalizedValue: value };
  }
  return { seriesKey: `${key}\0plain`, normalizedValue: value };
}

/**
 * Extracts bounded numeric evaluation metrics from command output (last observed
 * value per normalized series wins, matching summary-at-bottom benchmark scripts).
 */
export function extractNumericMetrics(
  rawText: string,
  maxMetrics = 6,
): readonly ExtractedNumericMetric[] {
  if (!rawText || rawText.length < 4) return [];
  const scanText = rawText.length > 24_576 ? rawText.slice(-24_576) : rawText;
  const clean = scanText.includes("\x1b[") ? stripAnsi(scanText) : scanText;
  const bySeries = new Map<string, ExtractedNumericMetric>();
  const lines = clean.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.length > 400 || CODE_OR_LINENO_LINE_RE.test(line)) {
      continue;
    }
    const lineMatches: Array<{
      index: number;
      key: string;
      rawVal: string;
      unit?: string;
    }> = [];
    for (const m of line.matchAll(EVAL_METRIC_PAIR_RE)) {
      lineMatches.push({
        index: m.index ?? 0,
        key: (m[1] ?? "").replace(/^"|"$/gu, "").toLowerCase(),
        rawVal: m[2] ?? "",
        unit: m[3] ? m[3].toLowerCase() : undefined,
      });
    }
    for (const m of line.matchAll(EVAL_METRIC_SPACE_RE)) {
      lineMatches.push({
        index: m.index ?? 0,
        key: (m[1] ?? "").toLowerCase(),
        rawVal: m[2] ?? "",
        unit: m[3] ? m[3].toLowerCase() : undefined,
      });
    }
    lineMatches.sort((a, b) => a.index - b.index);
    for (const item of lineMatches) {
      const num = Number(item.rawVal);
      if (!item.key || !Number.isFinite(num)) continue;
      const { seriesKey, normalizedValue } = normalizeMetricUnit(
        item.key,
        num,
        item.unit,
      );
      bySeries.delete(seriesKey);
      bySeries.set(seriesKey, {
        key: item.key,
        seriesKey,
        value: normalizedValue,
        raw: item.unit ? `${item.rawVal}${item.unit}` : item.rawVal,
        ...(item.unit ? { unit: item.unit } : {}),
      });
    }
  }
  if (bySeries.size === 0) return [];
  const entries = [...bySeries.values()];
  return entries.slice(-maxMetrics);
}

interface MetricExtrema {
  min: number;
  minRaw: string;
  minTurn: number;
  max: number;
  maxRaw: string;
  maxTurn: number;
}

interface EvalScopeRecord {
  command: string;
  runCount: number;
  lastComparableMutationSeq: number;
  lastComparableTurnIndex: number;
  lastComparableMetrics: Map<string, ExtractedNumericMetric>;
  extrema: Map<string, MetricExtrema>;
  stagnantPostEditRuns: number;
}

export interface EvaluationMetricObservationResult {
  readonly notice?: string;
  readonly stagnantPostEditRuns: number;
  readonly comparable: boolean;
}

/**
 * Bounded direction-neutral longitudinal experiment ledger for behavioral
 * evaluation commands (benchmarks, solvers, custom evaluators).
 *
 * Emits 0 chars on first run, failed runs, or non-metric commands. Only
 * comparable successful runs advance extrema and delta baselines.
 */
export function createEvaluationMetricTracker() {
  const scopes = new Map<string, EvalScopeRecord>();

  const reset = () => {
    scopes.clear();
  };

  const observe = (options: {
    readonly scopeKey: string;
    readonly command: string;
    readonly turnIndex: number;
    readonly mutationSeq: number;
    readonly isError: boolean;
    readonly exitCode?: number;
    readonly rawOutput: string;
  }): EvaluationMetricObservationResult => {
    const failed =
      options.isError ||
      (options.exitCode !== undefined && options.exitCode !== 0);
    if (failed) {
      return { stagnantPostEditRuns: 0, comparable: false };
    }
    const metrics = extractNumericMetrics(options.rawOutput);
    if (metrics.length === 0) {
      return { stagnantPostEditRuns: 0, comparable: false };
    }

    const existing = scopes.get(options.scopeKey);
    const shortCmd = options.command.replace(/\s+/gu, " ").trim().slice(0, 64);

    if (!existing) {
      const lastComparableMetrics = new Map<string, ExtractedNumericMetric>();
      const extrema = new Map<string, MetricExtrema>();
      for (const m of metrics) {
        lastComparableMetrics.set(m.seriesKey, m);
        extrema.set(m.seriesKey, {
          min: m.value,
          minRaw: m.raw,
          minTurn: options.turnIndex,
          max: m.value,
          maxRaw: m.raw,
          maxTurn: options.turnIndex,
        });
      }
      scopes.set(options.scopeKey, {
        command: shortCmd,
        runCount: 1,
        lastComparableMutationSeq: options.mutationSeq,
        lastComparableTurnIndex: options.turnIndex,
        lastComparableMetrics,
        extrema,
        stagnantPostEditRuns: 0,
      });
      if (scopes.size > MAX_EVAL_METRIC_SCOPES) {
        const oldest = scopes.keys().next().value;
        if (oldest !== undefined) scopes.delete(oldest);
      }
      return { stagnantPostEditRuns: 0, comparable: true };
    }

    // Refresh LRU order
    scopes.delete(options.scopeKey);
    scopes.set(options.scopeKey, existing);

    const mutatedSincePrev =
      options.mutationSeq > existing.lastComparableMutationSeq;
    const prevTurn = existing.lastComparableTurnIndex;
    const prevMetrics = existing.lastComparableMetrics;

    let anyExtremumMoved = false;
    const nextMetrics = new Map<string, ExtractedNumericMetric>();
    for (const m of metrics) {
      nextMetrics.set(m.seriesKey, m);
      const ex = existing.extrema.get(m.seriesKey);
      if (!ex) {
        existing.extrema.set(m.seriesKey, {
          min: m.value,
          minRaw: m.raw,
          minTurn: options.turnIndex,
          max: m.value,
          maxRaw: m.raw,
          maxTurn: options.turnIndex,
        });
        anyExtremumMoved = true;
      } else {
        if (m.value < ex.min) {
          ex.min = m.value;
          ex.minRaw = m.raw;
          ex.minTurn = options.turnIndex;
          anyExtremumMoved = true;
        }
        if (m.value > ex.max) {
          ex.max = m.value;
          ex.maxRaw = m.raw;
          ex.maxTurn = options.turnIndex;
          anyExtremumMoved = true;
        }
      }
    }

    existing.runCount += 1;
    existing.command = shortCmd;

    if (mutatedSincePrev) {
      if (!anyExtremumMoved) {
        existing.stagnantPostEditRuns += 1;
      } else {
        existing.stagnantPostEditRuns = 0;
      }
    }

    let notice: string | undefined;
    if (mutatedSincePrev && prevMetrics.size > 0) {
      const common = metrics
        .filter((m) => prevMetrics.has(m.seriesKey))
        .slice(0, 3);
      if (common.length > 0) {
        const prevPart = common
          .map((m) => `${m.key}=${prevMetrics.get(m.seriesKey)!.raw}`)
          .join(", ");
        const currPart = common.map((m) => `${m.key}=${m.raw}`).join(", ");
        const extremaParts: string[] = [];
        for (const m of common.slice(0, 2)) {
          const ex = existing.extrema.get(m.seriesKey);
          if (ex && ex.min !== ex.max) {
            extremaParts.push(
              `${m.key} [min=${ex.minRaw}@t${ex.minTurn}, max=${ex.maxRaw}@t${ex.maxTurn}]`,
            );
          }
        }
        const extSuffix =
          extremaParts.length > 0
            ? ` · extrema: ${extremaParts.join("; ")}`
            : "";
        notice = `${EVAL_DELTA_MARKER} prev(t${prevTurn}): ${prevPart} -> now(t${options.turnIndex}): ${currPart}${extSuffix}`;
      }
    }

    existing.lastComparableMutationSeq = options.mutationSeq;
    existing.lastComparableTurnIndex = options.turnIndex;
    existing.lastComparableMetrics = nextMetrics;

    return {
      ...(notice ? { notice } : {}),
      stagnantPostEditRuns: existing.stagnantPostEditRuns,
      comparable: true,
    };
  };

  return {
    reset,
    observe,
  };
}
