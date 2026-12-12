/** Model-facing text for the read-only git tools. */

export const GIT_SHOW_TOOL_DESCRIPTION =
  "Show a commit (message, author, patch); path filters patch, not a blob.";

export const GIT_SHOW_PROMPT_SNIPPET = "Show git commit";

export const GIT_SHOW_PROMPT_GUIDELINES: readonly string[] = [];

export const GIT_DIFF_TOOL_DESCRIPTION =
  "Read-only diff: default worktree vs index; from alone vs worktree; from+to uses from...to; staged vs HEAD (no from/to).";

export const GIT_DIFF_PROMPT_SNIPPET = "Read-only git diff";

export const GIT_DIFF_PROMPT_GUIDELINES: readonly string[] = [];

export const GIT_DIFF_PARAMETER_DESCRIPTIONS = {
  to: "Target ref (needs from).",
  staged: "Index vs HEAD (no from/to).",
};

export const GIT_LOG_TOOL_DESCRIPTION =
  "Read-only commit history (defaults: HEAD, limit 100, oneline true).";

export const GIT_LOG_PROMPT_SNIPPET = "Git commit history";

export const GIT_LOG_PROMPT_GUIDELINES: readonly string[] = [];
