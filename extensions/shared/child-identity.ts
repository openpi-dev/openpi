import { realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const BOUND_CHILD_SESSION_MANAGERS_KEY = Symbol.for(
  "openpi.boundChildSessionManagers",
);

export function boundChildSessionManagers(): WeakSet<object> {
  const host = globalThis as Record<symbol, WeakSet<object> | undefined>;
  host[BOUND_CHILD_SESSION_MANAGERS_KEY] ??= new WeakSet<object>();
  return host[BOUND_CHILD_SESSION_MANAGERS_KEY]!;
}

export function isBoundChildSessionManager(sessionManager: unknown) {
  if (typeof sessionManager !== "object" || sessionManager === null) {
    return false;
  }
  return boundChildSessionManagers().has(sessionManager);
}

export function releaseBoundChildSessionManager(sessionManager: unknown) {
  if (typeof sessionManager !== "object" || sessionManager === null) return;
  boundChildSessionManagers().delete(sessionManager);
}

function canonicalExistingPath(candidate: string) {
  try {
    return realpathSync.native(candidate);
  } catch {
    return null;
  }
}

function resolveCanonicalOrLexicalPath(value: string) {
  return canonicalExistingPath(value) ?? path.resolve(value);
}

function pathIsWithinRoot(candidate: string, root: string) {
  const resolvedCandidate = resolveCanonicalOrLexicalPath(candidate);
  const resolvedRoot = resolveCanonicalOrLexicalPath(root);
  const normalizeCase =
    process.platform === "darwin" || process.platform === "win32"
      ? (p: string) => p.toLowerCase()
      : (p: string) => p;
  const normCandidate = normalizeCase(resolvedCandidate);
  const normRoot = normalizeCase(resolvedRoot);
  return (
    normCandidate === normRoot ||
    normCandidate.startsWith(
      normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`,
    )
  );
}

function resolveBundledChildSafeSkillDirs() {
  const dirs = new Set<string>();
  for (const name of ["semantic-navigation"]) {
    const resolved = canonicalExistingPath(
      fileURLToPath(new URL(`../../skills/${name}`, import.meta.url)),
    );
    if (resolved) dirs.add(resolved);
  }
  return dirs;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function promptExplicitlyNamesSkill(prompt: string, skillName: string) {
  if (!prompt || !skillName) return false;
  const escaped = escapeRegExp(skillName);
  // Short 1-2 char skill names (e.g. "go", "pi") require explicit `/skill:name`, `$name`, or backtick quoting.
  if (skillName.length < 3) {
    return new RegExp(
      `(?:/skill:${escaped}|\\$${escaped}|\`${escaped}\`)(?=$|[^a-z0-9_-])`,
      "iu",
    ).test(prompt);
  }
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?=$|[^a-z0-9_-])`, "iu").test(
    prompt,
  );
}

/**
 * Slims `<available_skills>` inside headless child system prompts without
 * altering `ResourceLoader.getSkills()` discovery: keeps project-local skills,
 * temporary skills, OpenPI's verified bundled `semantic-navigation`, and any
 * user global skill explicitly named as a distinct token in the child's task prompt.
 */
export function filterHeadlessChildPromptSkills<
  T extends {
    readonly name: string;
    readonly filePath?: string;
    readonly baseDir?: string;
    readonly sourceInfo?: { readonly scope?: string };
  },
>(skills: readonly T[], options: { cwd: string; prompt?: string }): T[] {
  const prompt = options.prompt ?? "";
  const bundledSafeDirs = resolveBundledChildSafeSkillDirs();
  return skills.filter((skill) => {
    const scope = skill.sourceInfo?.scope;
    if (scope === "project" || scope === "temporary") return true;
    if (
      skill.baseDir &&
      bundledSafeDirs.has(canonicalExistingPath(skill.baseDir) ?? "")
    ) {
      return true;
    }
    if (skill.baseDir && pathIsWithinRoot(skill.baseDir, options.cwd)) {
      return true;
    }
    if (skill.filePath && pathIsWithinRoot(skill.filePath, options.cwd)) {
      return true;
    }
    if (promptExplicitlyNamesSkill(prompt, skill.name)) {
      return true;
    }
    return false;
  });
}
