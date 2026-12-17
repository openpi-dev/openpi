export interface SoftSplitToolInfo {
  readonly name: string;
  readonly description?: string;
  readonly exposure?: unknown;
  readonly sourceInfo?: {
    readonly path?: string;
    readonly source?: string;
    readonly origin?: string;
  };
}

const SOFT_SPLIT_WORKSPACE_TOOL_ORDER = ["read", "grep", "find", "ls"] as const;

type SoftSplitWorkspaceTool = (typeof SOFT_SPLIT_WORKSPACE_TOOL_ORDER)[number];

const WORKSPACE_TOOL_CODEMODE_DOCS: Readonly<
  Record<SoftSplitWorkspaceTool, string>
> = {
  read: [
    "### `read`",
    'Read file contents or images. Args: `{ path: string, offset?: number, limit?: number }`. Resolves to `string` for text or `{ type: "image", data: string, mimeType: string, note: string }` for images (pass image blocks to `image()`).',
  ].join("\n"),
  grep: [
    "### `grep`",
    "Search file contents (ripgrep). Args: `{ pattern: string, path?: string, glob?: string, ignoreCase?: boolean, literal?: boolean, context?: number, limit?: number }`. Resolves to string.",
  ].join("\n"),
  find: [
    "### `find`",
    "Find files by glob pattern. Args: `{ pattern: string, path?: string, limit?: number }`. Resolves to string.",
  ].join("\n"),
  ls: [
    "### `ls`",
    "List directory contents. Args: `{ path?: string, limit?: number }`. Resolves to string.",
  ].join("\n"),
};

export const INDEPENDENT_ACCEPTANCE_CHECK_GUIDELINE =
  "Before finishing non-trivial work, verify the requested behavior directly. If an authoritative test suite already covers the change, run it rather than duplicating harnesses; for uncertain formulas, boundaries, or semantics, construct a small executable negative control that distinguishes your solution from a plausible wrong one (e.g., sign/unit/boundary/constraint error)—a check that accepts both is weak evidence.";

function isBuiltinToolInfo(info: SoftSplitToolInfo | undefined): boolean {
  if (!info || info.sourceInfo === undefined) return true;
  const p = info.sourceInfo.path;
  const s = info.sourceInfo.source;
  const o = info.sourceInfo.origin;
  return (
    (typeof p === "string" && p.startsWith("builtin:")) ||
    s === "builtin" ||
    o === "builtin"
  );
}

function isEligibleBuiltinWorkspaceTool(
  info: SoftSplitToolInfo | undefined,
): boolean {
  if (!info) return true;
  if (info.exposure === "model-only") return false;
  return isBuiltinToolInfo(info);
}

export interface SoftSplitCodemodePlan {
  /** Workspace tool names to omit from `toolSnippets` so Pi renders only primary tools in `<tools>`. */
  readonly omittedSnippetTools: readonly SoftSplitWorkspaceTool[];
  /** Compact `<codemode_tools>` cheatsheet listing only eligible active workspace tools. */
  readonly codemodeToolsSection: string;
}

/**
 * Wave AI-1: Adaptive Soft-Split Codemode presentation for `codemode: "on"`.
 * Leaves `sections.tools` owned by Pi (dynamic with loadout changes and using
 * Pi's curated `toolSnippets`) by removing only eligible built-in workspace
 * tools (`read`/`grep`/`find`/`ls`) from `toolSnippets` and documenting
 * them in a compact `<codemode_tools>` cheatsheet that encourages batched
 * `Promise.allSettled` scripts. Incompatible extension overrides (`model-only`
 * or non-builtin replacements) and every other tool stay untouched in `<tools>`.
 */
export function buildSoftSplitCodemodePlan(options: {
  readonly selectedTools: readonly string[];
  readonly toolSnippets?: Readonly<Record<string, string>>;
  readonly allTools?: readonly SoftSplitToolInfo[];
  readonly codemodeMode?: unknown;
  readonly isChildSession?: boolean;
}): SoftSplitCodemodePlan | null {
  if (options.isChildSession) return null;
  if (options.codemodeMode === "only") return null;
  if (!options.selectedTools.includes("codemode")) return null;
  // Keep setup episodes 100% vanilla so dynamic setup tool toggling stays unmodified.
  if (options.selectedTools.includes("configure_my_pi_setup")) return null;

  const byName = new Map<string, SoftSplitToolInfo>();
  for (const tool of options.allTools ?? []) {
    if (tool && typeof tool.name === "string" && !byName.has(tool.name)) {
      byName.set(tool.name, tool);
    }
  }
  const codemodeInfo = byName.get("codemode");
  if (codemodeInfo && !isBuiltinToolInfo(codemodeInfo)) return null;
  // Pi omits <codemode> for an all-direct loadout in "on" mode. Its
  // built-in tool still advertises the native api(...) discovery function.
  if (/\bapi\s*\(/.test(codemodeInfo?.description ?? "")) return null;

  const selectedSet = new Set(options.selectedTools);
  const eligibleWorkspaceTools = SOFT_SPLIT_WORKSPACE_TOOL_ORDER.filter(
    (name) =>
      selectedSet.has(name) && isEligibleBuiltinWorkspaceTool(byName.get(name)),
  );
  if (eligibleWorkspaceTools.length === 0) return null;

  // Ensure at least one primary tool remains visible in Pi's `<tools>` section.
  const omittedSet = new Set<string>(eligibleWorkspaceTools);
  const snippets = options.toolSnippets;
  const remainingPrimary = options.selectedTools.filter(
    (name) =>
      !omittedSet.has(name) &&
      (snippets === undefined || Boolean(snippets[name])),
  );
  if (remainingPrimary.length === 0) return null;

  const hasDirectBash = selectedSet.has("bash");
  const hasCodemodeBash =
    hasDirectBash && isEligibleBuiltinWorkspaceTool(byName.get("bash"));
  const bashParts: string[] = [];
  if (hasDirectBash)
    bashParts.push("use direct `bash` for single shell commands");
  if (hasCodemodeBash) {
    bashParts.push(
      "`tools.bash()` resolves even on non-zero `exit_code`—always check `exit_code`",
    );
  }
  const bashSuffix = bashParts.length > 0 ? `; ${bashParts.join(". ")}.` : ".";
  const codemodeDocs = [
    `Use \`codemode\` when batching, filtering, or comparing multiple candidates/checks in one script saves a round trip (\`Promise.allSettled\`, \`store(k, v)\`/\`load(k)\`, return a compact summary)${bashSuffix} Discovery tools callable via \`tools.<name>(args)\`:`,
    ...eligibleWorkspaceTools.map((name) => WORKSPACE_TOOL_CODEMODE_DOCS[name]),
  ].join("\n\n");

  return {
    omittedSnippetTools: eligibleWorkspaceTools,
    codemodeToolsSection: codemodeDocs,
  };
}

/**
 * Wave AI-2: Enable compact independent executable acceptance check guidance in
 * parent coding sessions that hold both `codemode` and execution/mutation tools.
 */
export function shouldSuggestIndependentAcceptanceChecks(options: {
  readonly selectedTools: readonly string[];
  readonly allTools?: readonly SoftSplitToolInfo[];
  readonly isChildSession?: boolean;
}): boolean {
  if (options.isChildSession) return false;
  if (!options.selectedTools.includes("codemode")) return false;
  if (options.selectedTools.includes("configure_my_pi_setup")) return false;
  const codemodeInfo = (options.allTools ?? []).find(
    (tool) => tool && tool.name === "codemode",
  );
  if (codemodeInfo && !isBuiltinToolInfo(codemodeInfo)) return false;
  return (
    options.selectedTools.includes("edit") ||
    options.selectedTools.includes("write") ||
    options.selectedTools.includes("bash")
  );
}
