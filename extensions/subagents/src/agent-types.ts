/**
 * Agent types: reusable subagent definitions loaded from `agents/*.md`.
 *
 * A type fixes what a spawned child IS — an optional system-prompt addendum, an
 * optional model/thinking level, and above all an enforced tool allowlist — so
 * "this subagent is read-only" becomes a capability boundary instead of a
 * request the child can ignore.
 *
 * The allowlist can only ever NARROW. Pi composes it with the child denylist as
 * `(!allowed || allowed.has(name)) && !excluded.has(name)`, so naming an
 * excluded tool here cannot resurrect it (see `../../shared/child-session.ts`).
 *
 * Discovery is two-tier: `<agentDir>/agents/*.md` always, and `<cwd>/.pi/agents/
 * *.md` only in a trusted project — a project file supplies an
 * attacker-controllable system prompt and tool list, so an untrusted repo must
 * contribute none. Project files win on a name collision.
 *
 * Malformed files never throw: they are skipped and reported as diagnostics, so
 * one bad file cannot take down spawning. Unknown frontmatter keys are malformed
 * too: ignoring a misspelled restriction key could otherwise widen the child.
 */

import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  type ModelRegistry,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import {
  CHILD_EXCLUDED_TOOL_NAMES,
  CHILD_SAFE_PACKAGE_TOOL_NAMES,
  effectiveChildToolAllowlist,
  RETIRED_OPENPI_TOOL_NAMES,
} from "../../shared/child-session.ts";
import {
  planModeAllowsDeclaredTools,
  planModeChildTools,
} from "../../shared/plan-mode-state.ts";
import {
  isSubagentRoleName,
  type SubagentRoleModel,
} from "../../shared/subagent-roles.ts";
import { sanitizeTerminalText } from "../../shared/terminal-text.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "./domain-helpers.ts";

/** Directory name scanned under both the agent dir and a project's `.pi`. */
export const AGENT_TYPES_DIR_NAME = "agents";

/** Bounds mirroring the Agent Skills conventions Pi uses for `SKILL.md`. */
export const AGENT_TYPE_LIMITS = Object.freeze({
  nameChars: 64,
  descriptionChars: 1024,
  bodyChars: 16_384,
  modelChars: 256,
  toolNameChars: 128,
  fileBytes: 64 * 1024,
  tools: 64,
  files: 128,
});

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Pi's built-in tools (`read bash edit write grep find ls`) plus the read-only
 * tools this package exposes to children. Used only for an early diagnostic: a
 * third-party extension can register other names, whose actual availability is
 * verified against each final bound child registry before its first prompt.
 */
export const KNOWN_TOOL_NAMES: readonly string[] = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  ...CHILD_SAFE_PACKAGE_TOOL_NAMES,
];

/**
 * Every key `parseAgentType` reads. Anything else is reported, because a
 * misspelled key fails in the dangerous direction: `tool:` leaves `tools`
 * undefined and yields a child with the full inherited toolset, indis-
 * tinguishable from a type that deliberately inherits everything.
 */
export const KNOWN_FRONTMATTER_KEYS: readonly string[] = [
  "name",
  "description",
  "tools",
  "model",
  "reasoning_effort",
  "reasoningEffort",
  "max_turns",
  "maxTurns",
  "timeout_sec",
  "timeoutSec",
];

export interface AgentType {
  readonly name: string;
  readonly description: string;
  /** Omitted = the child keeps the normal tool set. Present = allowlist. */
  readonly tools?: readonly string[];
  /** "provider/model-id" or a bare id; resolved by the pi backend. */
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  /** Optional runtime ceiling on assistant turns for a single run. */
  readonly maxTurns?: number;
  /** Optional runtime wall-clock ceiling in milliseconds for a single run. */
  readonly timeoutMs?: number;
  /** Markdown body, appended to the child's system prompt. */
  readonly body?: string;
  /** Absolute path this type was loaded from, for diagnostics. */
  readonly source: string;
}

// Validate the effective definition, including project overrides. A role name
// alone cannot establish that its prompt is compatible with read-only tools.
export function agentTypeToolAllowlist(
  agentType: AgentType | undefined,
  planning: boolean,
) {
  const tools = effectiveChildToolAllowlist(agentType?.tools);
  if (!planning) return tools;
  if (agentType && !planModeAllowsDeclaredTools(tools)) {
    throw new Error(
      `Plan mode is active: agent type "${agentType.name}" requires a read-only tool list.`,
    );
  }
  return planModeChildTools(tools);
}

export const READ_ONLY_AGENT_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "git_diff",
  "git_show",
  "git_log",
];

/**
 * Built-in role definitions are deliberately provider-free: model selection is
 * inherited unless the user assigns one in package setup. Investigator roles
 * (`explorer`, `reviewer`, `advisor`) enforce `READ_ONLY_AGENT_TOOLS` and
 * bounded runtime turn/wall-clock ceilings (Decision 0007); `implementer`
 * inherits the parent's full active tool surface. Files may replace a complete
 * role definition; `loadAgentTypes` reports every replacement.
 */
export const BUILT_IN_AGENT_TYPES: readonly AgentType[] = [
  {
    name: "explorer",
    description:
      "Read-only code exploration; moderate reasoning, scale to task.",
    tools: READ_ONLY_AGENT_TOOLS,
    maxTurns: 8,
    timeoutMs: 120_000,
    body: "Explore the codebase using read-only tools. Trace the real flow, inspect related callers, and report concise evidence with file:line references.",
    source: "built-in:explorer",
  },
  {
    name: "implementer",
    description:
      "Focused implementation; medium-high reasoning, scale to task.",
    body: "Implement the requested change carefully. Trace the affected flow first, make the smallest correct edit, and run relevant checks before reporting results.",
    source: "built-in:implementer",
  },
  {
    name: "reviewer",
    description:
      "Read-only code & requirement review; high reasoning, scale to task.",
    tools: READ_ONLY_AGENT_TOOLS,
    maxTurns: 6,
    timeoutMs: 120_000,
    body: "Review the delivered changes against explicit requirements and measurable thresholds using read-only tools. Report only concrete, reproducible defects with file:line evidence and exact verification commands the parent can run, stop once the requested scope is covered, and report zero findings when clean.",
    source: "built-in:reviewer",
  },
  {
    name: "advisor",
    description: "Read-only tradeoff analysis; high reasoning, scale to task.",
    tools: READ_ONLY_AGENT_TOOLS,
    maxTurns: 4,
    timeoutMs: 90_000,
    body: "Analyze the problem deeply using read-only tools. Explain the relevant tradeoffs, risks, and recommended next step using repository evidence.",
    source: "built-in:advisor",
  },
];

/**
 * Resolves the model hint without turning inherited-parent selection into a
 * hardcoded default. The backend receives undefined to preserve inheritance.
 */
export function selectSubagentModel(
  explicitModel: string | undefined,
  agentType: AgentType | undefined,
  roleModel: SubagentRoleModel | undefined,
) {
  return (
    explicitModel ??
    agentType?.model ??
    (roleModel ? `${roleModel.provider}/${roleModel.model}` : undefined)
  );
}

/**
 * Resolve a model hint consistently for direct and Workflow children.
 * Provider-qualified hints are exact; bare ids prefer the parent provider and
 * otherwise must be unique. No hint inherits the parent model.
 */
export function resolveAgentModel(
  registry: ModelRegistry,
  hint: string | undefined,
  inherited: { provider: string; id: string } | undefined,
): Model<any> | undefined {
  if (!hint) {
    if (!inherited) return undefined;
    const found = registry.find(inherited.provider, inherited.id);
    if (found) return found;
    throw new Error(
      `Inherited model "${inherited.provider}/${inherited.id}" is no longer available. Choose an available model explicitly.`,
    );
  }
  const slash = hint.indexOf("/");
  if (slash > 0) {
    const provider = hint.slice(0, slash);
    const id = hint.slice(slash + 1);
    const found = registry.find(provider, id);
    if (found) return found;
    throw new Error(`Unknown model "${hint}".`);
  }
  if (inherited) {
    const found = registry.find(inherited.provider, hint);
    if (found) return found;
  }
  const matches = registry.getAll().filter((model) => model.id === hint);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Model "${hint}" exists in multiple providers (${matches.map((model) => model.provider).join(", ")}). Use "provider/${hint}".`,
    );
  }
  throw new Error(`Unknown model "${hint}".`);
}

/** Return a package assignment only for the four built-in role names. */
export function roleModelForAgentType(
  agentType: AgentType | undefined,
  roleModels: Partial<Record<string, SubagentRoleModel>>,
) {
  return agentType && isSubagentRoleName(agentType.name)
    ? roleModels[agentType.name]
    : undefined;
}

export type AgentTypeDiagnostic = {
  /** File the diagnostic came from, or the directory for a scan failure. */
  readonly source: string;
  readonly message: string;
} & (
  | { readonly kind: "override"; readonly name: string }
  | { readonly kind?: undefined }
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** YAML gives us real types, so accept only a string and trim it. */
function readString(value: unknown) {
  return typeof value === "string" ? value.trim() : undefined;
}

/**
 * Accept `[a, b]` and `a, b` alike: the flow-sequence form is what the docs
 * show, but a plain comma string is the mistake people actually make.
 */
function readToolList(
  value: unknown,
):
  | { readonly error: string; readonly tools?: undefined }
  | { readonly tools: string[]; readonly error?: undefined }
  | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(",")
      : undefined;
  if (!raw) return { error: "tools must be a list of tool names" };
  const tools: string[] = [];
  for (const entry of raw) {
    const name = readString(entry);
    if (!name) return { error: "tools entries must be non-empty strings" };
    if (name.length > AGENT_TYPE_LIMITS.toolNameChars) {
      return {
        error: `tool name exceeds ${AGENT_TYPE_LIMITS.toolNameChars} characters`,
      };
    }
    if (!tools.includes(name)) tools.push(name);
  }
  if (tools.length === 0) {
    // An empty list would silently mean "no tools at all", which is never what
    // someone means by writing the key. Omitting it is how you inherit.
    return { error: "tools is empty; omit it to inherit the normal tool set" };
  }
  if (tools.length > AGENT_TYPE_LIMITS.tools) {
    return { error: `tools exceeds ${AGENT_TYPE_LIMITS.tools} entries` };
  }
  return { tools };
}

export type ParseAgentTypeResult =
  | {
      readonly agentType: AgentType;
      readonly diagnostics: AgentTypeDiagnostic[];
    }
  | {
      readonly agentType?: undefined;
      /** A malformed higher-precedence file blocks fallback to these names. */
      readonly rejectedNames: readonly string[];
      readonly diagnostics: AgentTypeDiagnostic[];
    };

/**
 * Parse one agent-type document. Pure: `source` is only echoed into
 * diagnostics. Unknown tool names remain advisory because extensions can
 * register them; unknown frontmatter keys reject the whole type because a
 * misspelled restriction key could otherwise expand capability.
 */
export function parseAgentType(
  content: string,
  stem: string,
  source = stem,
): ParseAgentTypeResult {
  const diagnostics: AgentTypeDiagnostic[] = [];
  const rejectedNames = [stem];
  const fail = (message: string) => ({
    rejectedNames,
    diagnostics: [...diagnostics, { source, message }],
  });
  if (Buffer.byteLength(content, "utf8") > AGENT_TYPE_LIMITS.fileBytes) {
    return fail(`file exceeds ${AGENT_TYPE_LIMITS.fileBytes} bytes`);
  }

  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter(content);
    if (!isRecord(parsed.frontmatter)) return fail("frontmatter must be a map");
    frontmatter = parsed.frontmatter;
    body = parsed.body;
  } catch (error) {
    return fail(
      `invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const name = readString(frontmatter.name);
  if (!name) return fail("missing required `name`");
  if (name.length > AGENT_TYPE_LIMITS.nameChars) {
    return fail(`name exceeds ${AGENT_TYPE_LIMITS.nameChars} characters`);
  }
  if (!NAME_PATTERN.test(name)) {
    return fail(
      `name "${name}" must be lowercase letters, digits, and single hyphens`,
    );
  }
  // Once a safe declared name is known, a malformed/misnamed file must block
  // both that role and its filename spelling: either one may be the role the
  // author meant to narrow, and the other would fall back to a broader one.
  if (name !== stem) rejectedNames.push(name);
  // A renamed file with a stale `name` would otherwise shadow a different type
  // than the filename suggests.
  if (name !== stem) {
    return fail(`name "${name}" does not match filename "${stem}.md"`);
  }

  const description = readString(frontmatter.description);
  if (!description) return fail("missing required `description`");
  if (description.length > AGENT_TYPE_LIMITS.descriptionChars) {
    return fail(
      `description exceeds ${AGENT_TYPE_LIMITS.descriptionChars} characters`,
    );
  }

  const toolList = readToolList(frontmatter.tools);
  if (toolList?.error !== undefined) return fail(toolList.error);
  const tools = toolList?.tools;
  for (const tool of tools ?? []) {
    if (CHILD_EXCLUDED_TOOL_NAMES.includes(tool as never)) {
      diagnostics.push({
        source,
        message: `"${tool}" in ${name} is a parent-only tool; the child cannot receive it, so it is ignored`,
      });
      continue;
    }
    if (RETIRED_OPENPI_TOOL_NAMES.has(tool)) {
      diagnostics.push({
        source,
        message: `"${tool}" in ${name} is no longer provided by OpenPI and is ignored`,
      });
      continue;
    }
    if (KNOWN_TOOL_NAMES.includes(tool)) continue;
    diagnostics.push({
      source,
      message: `unrecognized tool "${tool}" in ${name}; launch will verify it after child extensions initialize`,
    });
  }
  // A misspelled KEY is the dangerous direction: `tool:` or `allowed_tools:`
  // parses cleanly, leaves `tools` undefined, and would produce a child with
  // the full inherited toolset. There is no safe distinction between a typo
  // in a restriction-relevant key and a harmless future key, so reject every
  // unknown key rather than guessing and widening capability.
  const unknownKeys = Object.keys(frontmatter).filter(
    (key) => !KNOWN_FRONTMATTER_KEYS.includes(key),
  );
  if (unknownKeys.length > 0) {
    return fail(
      `unrecognized frontmatter key${unknownKeys.length === 1 ? "" : "s"} ${unknownKeys.map((key) => `"${key}"`).join(", ")}; the agent type was rejected because ignored keys could change its tool restrictions`,
    );
  }

  const model = readString(frontmatter.model);
  if (model && model.length > AGENT_TYPE_LIMITS.modelChars) {
    return fail(`model exceeds ${AGENT_TYPE_LIMITS.modelChars} characters`);
  }

  const rawEffort =
    readString(frontmatter.reasoning_effort) ??
    readString(frontmatter.reasoningEffort);
  if (rawEffort && !REASONING_EFFORTS.includes(rawEffort as ReasoningEffort)) {
    return fail(
      `reasoning_effort "${rawEffort}" must be one of ${REASONING_EFFORTS.join(", ")}`,
    );
  }
  const reasoningEffort = rawEffort as ReasoningEffort | undefined;

  const rawMaxTurns = frontmatter.max_turns ?? frontmatter.maxTurns;
  let maxTurns: number | undefined;
  if (rawMaxTurns !== undefined) {
    const parsed =
      typeof rawMaxTurns === "number"
        ? rawMaxTurns
        : typeof rawMaxTurns === "string" && /^\d+$/u.test(rawMaxTurns.trim())
          ? Number(rawMaxTurns.trim())
          : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      return fail(
        `max_turns "${String(rawMaxTurns)}" must be an integer between 1 and 200`,
      );
    }
    maxTurns = parsed;
  }

  const rawTimeoutSec = frontmatter.timeout_sec ?? frontmatter.timeoutSec;
  let timeoutMs: number | undefined;
  if (rawTimeoutSec !== undefined) {
    const parsed =
      typeof rawTimeoutSec === "number"
        ? rawTimeoutSec
        : typeof rawTimeoutSec === "string" &&
            /^\d+$/u.test(rawTimeoutSec.trim())
          ? Number(rawTimeoutSec.trim())
          : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 5 || parsed > 3600) {
      return fail(
        `timeout_sec "${String(rawTimeoutSec)}" must be an integer between 5 and 3600`,
      );
    }
    timeoutMs = parsed * 1000;
  }

  const trimmedBody = body.trim();
  if (trimmedBody.length > AGENT_TYPE_LIMITS.bodyChars) {
    return fail(`body exceeds ${AGENT_TYPE_LIMITS.bodyChars} characters`);
  }

  return {
    agentType: {
      name,
      description,
      ...(tools ? { tools } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(trimmedBody ? { body: trimmedBody } : {}),
      source,
    },
    diagnostics,
  };
}

/** Read one directory of `*.md` agent types. A missing directory is normal. */
function loadDirectory(directory: string) {
  const agentTypes: AgentType[] = [];
  const rejectedNames = new Set<string>();
  const diagnostics: AgentTypeDiagnostic[] = [];
  let blockAllFallback = false;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    // Not existing is the common case and not worth reporting; anything else
    // (permissions, a file where a directory belongs) is.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      blockAllFallback = true;
      diagnostics.push({
        source: directory,
        message: `could not read agent types: ${error instanceof Error ? error.message : String(error)}; all lower-precedence definitions are blocked`,
      });
    }
    return { agentTypes, rejectedNames, diagnostics, blockAllFallback };
  }

  const files = entries
    .filter((entry) => {
      if (!entry.name.endsWith(".md")) return false;
      if (entry.isFile()) return true;
      // A symlinked type is normal for dotfiles. Include every `.md` symlink
      // and let readFile reject broken/directory targets: silently skipping a
      // higher-precedence `implementer.md` would expose the broader fallback.
      return entry.isSymbolicLink();
    })
    .map((entry) => entry.name)
    .sort();

  if (files.length > AGENT_TYPE_LIMITS.files) {
    diagnostics.push({
      source: directory,
      message: `more than ${AGENT_TYPE_LIMITS.files} agent types; rejecting the rest so they cannot fall back to broader definitions`,
    });
    for (const file of files.slice(AGENT_TYPE_LIMITS.files)) {
      rejectedNames.add(file.slice(0, -3));
    }
  }

  for (const file of files.slice(0, AGENT_TYPE_LIMITS.files)) {
    const filePath = path.join(directory, file);
    let content: string;
    try {
      const size = fs.statSync(filePath).size;
      if (size > AGENT_TYPE_LIMITS.fileBytes) {
        throw new Error(`file exceeds ${AGENT_TYPE_LIMITS.fileBytes} bytes`);
      }
      content = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      rejectedNames.add(file.slice(0, -3));
      diagnostics.push({
        source: filePath,
        message: `could not read file: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    const result = parseAgentType(content, file.slice(0, -3), filePath);
    diagnostics.push(...result.diagnostics);
    if (result.agentType) agentTypes.push(result.agentType);
    else for (const name of result.rejectedNames) rejectedNames.add(name);
  }

  return { agentTypes, rejectedNames, diagnostics, blockAllFallback };
}

export interface LoadAgentTypesOptions {
  readonly agentDir: string;
  readonly cwd: string;
  /** Untrusted projects contribute no agent types. */
  readonly projectTrusted: boolean;
}

/**
 * Load built-in then global then project agent types. Each more-specific layer
 * overrides a complete same-name definition. Report the effective overrides
 * without suggesting that superseded or rejected definitions remain active.
 */
export function loadAgentTypes(options: LoadAgentTypesOptions) {
  const global = loadDirectory(
    path.join(options.agentDir, AGENT_TYPES_DIR_NAME),
  );
  const project = options.projectTrusted
    ? loadDirectory(path.join(options.cwd, ".pi", AGENT_TYPES_DIR_NAME))
    : {
        agentTypes: [],
        rejectedNames: new Set<string>(),
        diagnostics: [],
        blockAllFallback: false,
      };

  const diagnostics = [...global.diagnostics, ...project.diagnostics];
  const agentTypes = new Map<string, AgentType>(
    BUILT_IN_AGENT_TYPES.map((agentType) => [agentType.name, agentType]),
  );
  for (const layer of [global, project]) {
    if (layer.blockAllFallback) agentTypes.clear();
    for (const rejectedName of layer.rejectedNames) {
      const shadowed = agentTypes.get(rejectedName);
      if (shadowed) {
        diagnostics.push({
          source: rejectedName,
          message: `malformed higher-precedence definition blocks fallback to ${shadowed.source}`,
        });
      }
      agentTypes.delete(rejectedName);
    }
    for (const agentType of layer.agentTypes) {
      const shadowed = agentTypes.get(agentType.name);
      if (shadowed) {
        diagnostics.push({
          kind: "override",
          name: agentType.name,
          source: agentType.source,
          message: `overrides the agent type of the same name from ${shadowed.source}`,
        });
      }
      agentTypes.set(agentType.name, agentType);
    }
  }

  return {
    agentTypes,
    diagnostics: diagnostics.filter(
      (entry) =>
        entry.kind !== "override" ||
        agentTypes.get(entry.name)?.source === entry.source,
    ),
  };
}

/** Normal overrides are provenance, not problems. Keep real warnings separate. */
export function formatAgentTypeNotices(
  diagnostics: readonly AgentTypeDiagnostic[],
  home = homedir(),
) {
  const shortSource = (source: string) => {
    const relative = path.relative(home, source);
    const display =
      path.isAbsolute(source) &&
      !path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`)
        ? relative
          ? `~/${relative.split(path.sep).join("/")}`
          : "~"
        : source;
    return sanitizeTerminalText(display);
  };
  const warnings = diagnostics.filter((entry) => entry.kind !== "override");
  // Keep this projection compact even if callers supply a replacement chain.
  const overrides = new Map<string, string>();
  for (const entry of diagnostics) {
    if (entry.kind === "override")
      overrides.set(
        sanitizeTerminalText(entry.name),
        shortSource(entry.source),
      );
  }
  const notices: { level: "info" | "warning"; message: string }[] = [];
  if (warnings.length) {
    notices.push({
      level: "warning",
      message: sanitizeTerminalText(
        [
          `Agent roles · ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`,
          ...warnings.map(
            (entry) => `  ${shortSource(entry.source)}\n    ${entry.message}`,
          ),
        ].join("\n"),
      ),
    });
  }
  if (overrides.size) {
    const width = Math.max(...[...overrides.keys()].map((name) => name.length));
    notices.push({
      level: "info",
      message: [
        `Agent roles · ${overrides.size} custom override${overrides.size === 1 ? "" : "s"}`,
        ...[...overrides].map(
          ([name, source]) => `  ${name.padEnd(width)}  ← ${source}`,
        ),
      ].join("\n"),
    });
  }
  return notices;
}
