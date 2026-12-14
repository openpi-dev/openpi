// Measured Node test file durations (milliseconds) used for deterministic
// longest-processing-time (LPT) shard packing and longest-first scheduling.
// Files not listed here default to DEFAULT_NODE_TEST_WEIGHT_MS.
export const DEFAULT_NODE_TEST_WEIGHT_MS = 100;

export const NODE_TEST_WEIGHTS_MS = Object.freeze({
  "tests/web/session-fork.test.ts": 26549,
  "tests/web/session-worktree.test.ts": 25045,
  "tests/extensions/workflows/execute.e2e.test.ts": 24880,
  "tests/extensions/shared/setup-config.test.ts": 19486,
  "tests/web/web-host.test.ts": 9070,
  "tests/extensions/git-info/index.test.ts": 7651,
  "tests/extensions/subagents/pi-backend-lifecycle.test.ts": 6491,
  "tests/scripts/run-tests.test.ts": 5740,
  "tests/extensions/workflows/worktree-handoff.test.ts": 5104,
  "tests/web/workspace-file-organization.test.ts": 4823,
  "tests/extensions/usage/providers.test.ts": 4243,
  "tests/extensions/shared/worktree.test.ts": 4121,
  "tests/web/startup.test.ts": 3889,
  "tests/extensions/workflows/replay-safety.test.ts": 3657,
  "tests/extensions/workflows/sandbox.test.ts": 3487,
  "tests/extensions/subagents/manager.test.ts": 3390,
  "tests/web/pi-adapter.test.ts": 3323,
  "tests/web/git-review.test.ts": 2973,
  "tests/web/web-host-lease.test.ts": 2710,
  "tests/scripts/worktree-validation.test.ts": 2526,
  "tests/extensions/shared/native-skills.test.ts": 2036,
  "tests/web/workspace-file-host.test.ts": 1935,
  "tests/web/live-message-budget.test.ts": 1858,
  "tests/web/turn-changes.test.ts": 1753,
  "tests/web/git-review-host.test.ts": 1525,
  "tests/web/cli.test.ts": 1501,
  "tests/scripts/semantic-navigation.test.ts": 1374,
  "tests/extensions/shared/child-session.test.ts": 1368,
  "tests/scripts/provenance.test.ts": 1241,
  "tests/web/session-execution.test.ts": 1135,
  "tests/web/provider-model-discovery.test.ts": 1093,
  "tests/extensions/subagents/status-repaint.test.ts": 1079,
  "tests/scripts/check-all.test.ts": 1046,
  "tests/extensions/setup/index.test.ts": 1004,
  "tests/web/pi-runtime-native.test.ts": 848,
  "tests/extensions/workflows/completion-recovery.test.ts": 840,
  "tests/extensions/workflows/artifact-node-budget.test.ts": 742,
  "tests/extensions/post-edit/lifecycle.test.ts": 722,
  "tests/extensions/setup/integration.test.ts": 684,
  "tests/extensions/git-read/index.test.ts": 659,
  "tests/extensions/shared/tool-surface.integration.test.ts": 634,
  "tests/docs-contract.test.ts": 633,
  "tests/extensions/ai-providers/antigravity.test.ts": 591,
  "tests/scripts/semantic-skill-loading.test.ts": 574,
  "tests/web/session-history.test.ts": 559,
  "tests/extensions/workflows/narrator.test.ts": 527,
  "tests/extensions/plan-mode/result-rendering.test.ts": 495,
  "tests/extensions/workflows/dashboard.test.ts": 470,
  "tests/web/workspace-file-mutations.test.ts": 447,
  "tests/extensions/subagents/startup-worktree.test.ts": 437,
  "tests/web/observer-registry.test.ts": 435,
  "tests/extensions/code-mode/index.test.ts": 415,
  "tests/extensions/shared/editor-layers.test.ts": 393,
  "tests/extensions/workflows/journal.test.ts": 393,
  "tests/extensions/subagents/index.test.ts": 384,
  "tests/extensions/subagents/pi-backend.test.ts": 382,
  "tests/extensions/shared/editor-navigation-loader.test.ts": 379,
  "tests/web/settings-reload.test.ts": 378,
  "tests/web/prompt-files.test.ts": 369,
  "tests/extensions/workflows/rendering.test.ts": 346,
  "tests/extensions/web-search/lifecycle.test.ts": 295,
  "tests/web/workspace-files.test.ts": 283,
  "tests/web/runtime-info.test.ts": 263,
  "tests/extensions/sessions/preview-loader.test.ts": 250,
  "tests/extensions/setup/response-preferences.test.ts": 229,
  "tests/extensions/ai-providers/cursor.test.ts": 213,
  "tests/extensions/workflows/prompt.test.ts": 202,
});

export function normalizeTestWeightKey(filePath) {
  const posixPath = String(filePath).replaceAll("\\", "/");
  if (posixPath.startsWith("tests/")) return posixPath;
  const marker = posixPath.lastIndexOf("/tests/");
  return marker >= 0 ? posixPath.slice(marker + 1) : posixPath;
}

export function getNodeTestWeight(filePath) {
  const key = normalizeTestWeightKey(filePath);
  const weight = NODE_TEST_WEIGHTS_MS[key];
  return typeof weight === "number" && weight > 0
    ? weight
    : DEFAULT_NODE_TEST_WEIGHT_MS;
}
