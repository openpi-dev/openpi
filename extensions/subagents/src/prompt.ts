/** All model-facing strings for the subagents tools. */

import * as path from "node:path";
import type { SourceInfo } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  CHILD_READ_DERIVED_TOOL_NAMES,
  effectiveChildToolAllowlist,
  inheritedChildToolAllowlist,
} from "../../shared/child-session.ts";
import {
  isSubagentRoleName,
  SUBAGENT_ROLE_NAMES,
  type SubagentRoleModels,
} from "../../shared/subagent-roles.ts";
import { sanitizeTerminalText } from "../../shared/terminal-text.ts";
import {
  type AgentType,
  BUILT_IN_AGENT_TYPES,
  READ_ONLY_AGENT_TOOLS,
  roleModelForAgentType,
  selectSubagentModel,
} from "./agent-types.ts";
import { REASONING_EFFORTS } from "./domain-helpers.ts";
import { MAX_RUNNING } from "./manager.ts";

export const SUBAGENT_SCHEMA_BUDGETS = Object.freeze({
  rolePurposeBytes: 240,
  roleDirectoryBytes: 4 * 1024,
  defaultSpawnSurfaceBytes: 2.5 * 1024,
  maximumSpawnSurfaceBytes: 16 * 1024,
});

/** Describes the unified agent tool, including the fixed concurrency cap and synchronous wait boundary. */
export const AGENT_TOOL_DESCRIPTION = `Fresh-context subagents (op="spawn", prompt; no skill read for built-ins). Max ${MAX_RUNNING} running at once. wait only if user explicitly asks to keep this response open or non-interactive.`;
export const SUBAGENT_SPAWN_TOOL_DESCRIPTION = AGENT_TOOL_DESCRIPTION;

/** UTF-8 bounded, whitespace-normalized text for the parent-facing roster. */
function boundedPurpose(description: string) {
  const normalized = description.trim().replace(/\s+/gu, " ");
  const limit = SUBAGENT_SCHEMA_BUDGETS.rolePurposeBytes;
  if (Buffer.byteLength(normalized, "utf8") <= limit) return normalized;
  const suffix = "…";
  let used = Buffer.byteLength(suffix, "utf8");
  let output = "";
  for (const character of normalized) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > limit) break;
    output += character;
    used += bytes;
  }
  return output.trimEnd() + suffix;
}

function compareNames(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Built-ins stay familiar; project/global additions are stable by name. */
export function orderedAgentTypes(agentTypes: readonly AgentType[]) {
  const builtInOrder = new Map<string, number>(
    SUBAGENT_ROLE_NAMES.map((name, index) => [name, index]),
  );
  return [...agentTypes].sort((left, right) => {
    const leftIndex = builtInOrder.get(left.name);
    const rightIndex = builtInOrder.get(right.name);
    if (leftIndex !== undefined || rightIndex !== undefined) {
      if (leftIndex === undefined) return 1;
      if (rightIndex === undefined) return -1;
      return leftIndex - rightIndex;
    }
    return compareNames(left.name, right.name);
  });
}

function capabilityClass(agentType: AgentType) {
  if (agentType.tools === undefined) return "inherited-tools";
  const tools = effectiveChildToolAllowlist(agentType.tools) ?? [];
  if (tools.length === 0) return "no-tools";
  if (tools.every((tool) => READ_ONLY_AGENT_TOOLS.includes(tool))) {
    return "read-only";
  }
  if (
    tools.some((tool) => tool === "bash" || tool === "edit" || tool === "write")
  ) {
    return "workspace-write";
  }
  // Third-party child-safe tools may still have side effects, so only claim
  // the enforceable fact: this preset has a restricted tool set.
  return "restricted";
}

const BUILT_IN_COMPACT_LABELS: Readonly<Record<string, string>> = {
  explorer: "explorer (moderate reasoning)",
  implementer: "implementer (medium-high reasoning)",
  reviewer: "reviewer (high reasoning)",
  advisor: "advisor (high reasoning)",
};

const CANONICAL_BUILT_IN_BY_NAME = new Map(
  BUILT_IN_AGENT_TYPES.map((role) => [role.name, role]),
);

function sameToolList(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
) {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((tool, idx) => tool === right[idx]);
}

function isCanonicalBuiltIn(agentType: AgentType) {
  const canonical = CANONICAL_BUILT_IN_BY_NAME.get(agentType.name);
  return (
    canonical !== undefined &&
    agentType.source === `built-in:${agentType.name}` &&
    BUILT_IN_COMPACT_LABELS[agentType.name] !== undefined &&
    sameToolList(agentType.tools, canonical.tools) &&
    agentType.reasoningEffort === canonical.reasoningEffort
  );
}

function agentTypeSummary(agentType: AgentType) {
  const effort = agentType.reasoningEffort
    ? ` [default reasoning_effort: ${agentType.reasoningEffort}]`
    : "";
  return `"${agentType.name}" — ${boundedPurpose(agentType.description)} [${capabilityClass(agentType)}]${effort}`;
}

/** A deterministic, bounded selection index; execution details stay in Skill. */
export function buildAgentTypeParameterDescription(
  agentTypes: readonly AgentType[],
  roleModels?: SubagentRoleModels,
) {
  const ordered = orderedAgentTypes(agentTypes);
  const intro = "Role: ";
  const readOnlyBuiltIns: string[] = [];
  const inheritedBuiltIns: string[] = [];
  const customAgents: AgentType[] = [];
  for (const agentType of ordered) {
    if (isCanonicalBuiltIn(agentType)) {
      const baseLabel = BUILT_IN_COMPACT_LABELS[agentType.name]!;
      const rm =
        roleModels && isSubagentRoleName(agentType.name)
          ? roleModels[agentType.name]
          : undefined;
      const annotated = rm
        ? baseLabel.replace(/\)$/, ` · ${rm.provider}/${rm.model})`)
        : baseLabel;
      if (capabilityClass(agentType) === "read-only") {
        readOnlyBuiltIns.push(annotated);
      } else {
        inheritedBuiltIns.push(annotated);
      }
    } else {
      customAgents.push(agentType);
    }
  }
  const initialEntries: string[] = [];
  if (readOnlyBuiltIns.length > 0) {
    initialEntries.push(`${readOnlyBuiltIns.join(", ")} [read-only]`);
  }
  if (inheritedBuiltIns.length > 0) {
    initialEntries.push(`${inheritedBuiltIns.join(", ")} [inherited-tools]`);
  }
  const entries = [...initialEntries];
  let includedAgents = readOnlyBuiltIns.length + inheritedBuiltIns.length;
  for (const agentType of customAgents) {
    const summary = agentTypeSummary(agentType);
    const next = [...entries, summary];
    const omitted = ordered.length - (includedAgents + 1);
    const omission = omitted
      ? `; ${omitted} presets omitted from this summary; their exact enum names remain valid.`
      : ".";
    const candidate = `${intro}${next.join("; ")}${omission}`;
    if (
      Buffer.byteLength(candidate, "utf8") >
      SUBAGENT_SCHEMA_BUDGETS.roleDirectoryBytes
    ) {
      break;
    }
    entries.push(summary);
    includedAgents += 1;
  }
  const omitted = ordered.length - includedAgents;
  const omission = omitted
    ? `; ${omitted} presets omitted from this summary; their exact enum names remain valid.`
    : ".";
  return `${intro}${entries.join("; ")}${omission}`;
}

export const AGENT_TYPE_PARAMETER_DESCRIPTION =
  "explorer, implementer, reviewer, advisor. check view=roles.";

/** Constant-size O(1) wire schema; active roster & trust are enforced at spawn and inspectable via check(view="roles"). */
export function createAgentTypeParameterSchema(
  _agentTypes?: readonly AgentType[],
  _roleModels?: SubagentRoleModels,
) {
  return Type.Optional(
    Type.String({
      description: AGENT_TYPE_PARAMETER_DESCRIPTION,
    }),
  );
}

export const ROLE_DIRECTORY_MAX_BYTES = 4096;
export const ROLE_DIRECTORY_DEFAULT_LIMIT = 20;

export interface RoleDirectoryItem {
  readonly name: string;
  readonly source: "built-in" | "global" | "project";
  readonly capability:
    | "inherited-tools"
    | "read-only"
    | "workspace-write"
    | "restricted"
    | "no-tools";
  readonly declaredTools: readonly string[] | "inherit";
  readonly effectiveTools: readonly string[];
  readonly model: string | "inherit";
  readonly modelAvailable: boolean;
  readonly reasoningEffort: string | "inherit";
  readonly maxTurns?: number;
  readonly timeoutSec?: number;
  readonly description: string;
}

export interface RoleDirectorySnapshot {
  readonly current: {
    readonly model: string | "none";
    readonly thinkingLevel: string;
  };
  readonly projectTrusted: boolean;
  readonly offset: number;
  readonly total: number;
  readonly nextOffset?: number;
  readonly roles: readonly RoleDirectoryItem[];
}

function classifyRoleSource(
  source: string,
  cwd: string,
): "built-in" | "global" | "project" {
  if (source.startsWith("built-in:")) return "built-in";
  const projectAgentsDir = path.resolve(cwd, ".pi", "agents");
  const resolvedSource = path.resolve(cwd, source);
  if (
    resolvedSource === projectAgentsDir ||
    resolvedSource.startsWith(`${projectAgentsDir}${path.sep}`)
  ) {
    return "project";
  }
  return "global";
}

export function formatRoleDirectory(snapshot: RoleDirectorySnapshot): string {
  const lines: string[] = [
    `Active Roles (${snapshot.roles.length} of ${snapshot.total}, offset=${snapshot.offset} · parent=${snapshot.current.model} [${snapshot.current.thinkingLevel}] · trusted=${snapshot.projectTrusted ? "yes" : "no"})`,
  ];
  for (const r of snapshot.roles) {
    const modelNote =
      r.model === "inherit"
        ? "inherit"
        : r.modelAvailable
          ? r.model
          : `${r.model} (unavailable)`;
    const toolsNote =
      r.declaredTools === "inherit"
        ? `inherit (${r.effectiveTools.length} active)`
        : r.effectiveTools.join(",") || "none";
    const budgetParts: string[] = [];
    if (r.maxTurns !== undefined) budgetParts.push(`${r.maxTurns}t`);
    if (r.timeoutSec !== undefined) budgetParts.push(`${r.timeoutSec}s`);
    const budgetNote =
      budgetParts.length > 0 ? ` budget=${budgetParts.join("/")}` : "";
    lines.push(
      `- ${sanitizeTerminalText(r.name)} [${r.source} · ${r.capability}] model=${sanitizeTerminalText(modelNote)} effort=${r.reasoningEffort}${budgetNote} tools=${toolsNote} — ${sanitizeTerminalText(r.description)}`,
    );
  }
  if (snapshot.nextOffset !== undefined) {
    lines.push(
      `Next page: agent({ op: "check", view: "roles", offset: ${snapshot.nextOffset} })`,
    );
  }
  return lines.join("\n");
}

export function buildRoleDirectory(options: {
  readonly agentTypes: readonly AgentType[];
  readonly roleModels?: SubagentRoleModels;
  readonly availableModels?: readonly { provider: string; id: string }[];
  readonly currentModel?: { provider: string; id: string };
  readonly currentThinkingLevel?: string;
  readonly parentActiveTools: readonly string[];
  readonly availableTools?: readonly {
    name: string;
    sourceInfo?: SourceInfo;
  }[];
  readonly cwd: string;
  readonly projectTrusted: boolean;
  readonly offset?: number;
}): RoleDirectorySnapshot {
  const ordered = orderedAgentTypes(options.agentTypes);
  const offset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (offset > 0 && offset >= ordered.length)
  ) {
    throw new Error(
      `Invalid role directory offset ${offset} (total roles: ${ordered.length}).`,
    );
  }
  const availableModelKeys = new Set(
    (options.availableModels ?? []).map((m) => `${m.provider}/${m.id}`),
  );
  const hasRegistry = (options.availableModels ?? []).length > 0;

  const allItems: RoleDirectoryItem[] = ordered.map((agentType) => {
    const declaredAllowlist = effectiveChildToolAllowlist(agentType.tools);
    const parentAllowed =
      effectiveChildToolAllowlist([...options.parentActiveTools]) ?? [];
    const effectiveTools = options.availableTools
      ? inheritedChildToolAllowlist(
          [...options.parentActiveTools],
          declaredAllowlist,
          {
            availableTools: options.availableTools,
            cwd: options.cwd,
          },
        ).tools
      : declaredAllowlist === undefined
        ? parentAllowed
        : declaredAllowlist.filter(
            (name) =>
              parentAllowed.includes(name) ||
              (parentAllowed.includes("read") &&
                (CHILD_READ_DERIVED_TOOL_NAMES as readonly string[]).includes(
                  name,
                )),
          );
    const selectedModel =
      selectSubagentModel(
        undefined,
        agentType,
        roleModelForAgentType(agentType, options.roleModels ?? {}),
      ) ?? "inherit";
    const declaredEffort = agentType.reasoningEffort ?? "inherit";
    return {
      name: agentType.name,
      source: classifyRoleSource(agentType.source, options.cwd),
      capability: capabilityClass(agentType),
      declaredTools:
        agentType.tools === undefined ? "inherit" : (declaredAllowlist ?? []),
      effectiveTools,
      model: selectedModel,
      modelAvailable:
        selectedModel === "inherit" ||
        !hasRegistry ||
        availableModelKeys.has(selectedModel),
      reasoningEffort: declaredEffort,
      ...(agentType.maxTurns !== undefined
        ? { maxTurns: agentType.maxTurns }
        : {}),
      ...(agentType.timeoutMs !== undefined
        ? { timeoutSec: Math.round(agentType.timeoutMs / 1000) }
        : {}),
      description: boundedPurpose(agentType.description),
    };
  });

  const currentHeader = {
    model: options.currentModel
      ? `${options.currentModel.provider}/${options.currentModel.id}`
      : ("none" as const),
    thinkingLevel: options.currentThinkingLevel ?? "off",
  };

  let end = Math.min(allItems.length, offset + ROLE_DIRECTORY_DEFAULT_LIMIT);
  let snapshot: RoleDirectorySnapshot = {
    current: currentHeader,
    projectTrusted: options.projectTrusted,
    offset,
    total: allItems.length,
    ...(end < allItems.length ? { nextOffset: end } : {}),
    roles: allItems.slice(offset, end),
  };
  while (
    end > offset + 1 &&
    Buffer.byteLength(formatRoleDirectory(snapshot), "utf8") >
      ROLE_DIRECTORY_MAX_BYTES
  ) {
    end -= 1;
    snapshot = {
      current: currentHeader,
      projectTrusted: options.projectTrusted,
      offset,
      total: allItems.length,
      nextOffset: end,
      roles: allItems.slice(offset, end),
    };
  }
  return snapshot;
}

/** Adds background subagent delegation to the parent model's available-tools prompt. */
export const SUBAGENT_SPAWN_PROMPT_SNIPPET =
  "Delegate independent parallel or blind-review work";

/** Guides the parent model to delegate standalone tasks and avoid unnecessary blocking waits. */
export const SUBAGENT_SPAWN_PROMPT_GUIDELINES = [
  "Batch independent reads/searches; prefer direct tools for small scoped work; reuse via send. In TUI, end your turn if idle (never poll or wait because a later step depends on it).",
];

/** Model-facing schema descriptions for agent task and execution options. */
export const SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS = {
  isolation:
    "git worktree for concurrent writers (snapshot includes dirty edits).",
  model: "provider/model-id.",
  reasoningEffort:
    "Role default or the parent level; honor any level the user requested.",
  outputSchema: "Final JSON Schema.",
};

export const AGENT_OPERATIONS = [
  "spawn",
  "send",
  "check",
  "cancel",
  "wait",
  "trial",
  "apply",
] as const;

/** The exact name/description/wire-schema source used by registration/tests. */
export function createAgentToolSurface(
  _agentTypes?: readonly AgentType[],
  _roleModels?: SubagentRoleModels,
) {
  return {
    description: AGENT_TOOL_DESCRIPTION,
    parameters: Type.Object({
      op: Type.Enum(AGENT_OPERATIONS, { type: "string" }),
      agent_type: createAgentTypeParameterSchema(),
      prompt: Type.Optional(Type.String()),
      name: Type.Optional(Type.String()),
      working_dir: Type.Optional(Type.String()),
      isolation: Type.Optional(
        Type.Enum(["worktree", "snapshot"] as const, {
          type: "string",
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.isolation,
        }),
      ),
      model: Type.Optional(Type.String()),
      reasoning_effort: Type.Optional(
        Type.Enum(REASONING_EFFORTS, {
          type: "string",
          description: SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.reasoningEffort,
        }),
      ),
      output_schema: Type.Optional(
        Type.Object({}, { additionalProperties: true }),
      ),
      id: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
      ids: Type.Optional(Type.Array(Type.String(), { maxItems: 64 })),
      wait_mode: Type.Optional(
        Type.Enum(["all", "any"] as const, { type: "string" }),
      ),
      generation: Type.Optional(Type.Integer({ minimum: 1 })),
      evidence: Type.Optional(
        Type.Enum(
          ["transcript", "final", "structured", "handoff", "patch"] as const,
          {
            type: "string",
          },
        ),
      ),
      view: Type.Optional(
        Type.Enum(["models", "roles"] as const, {
          type: "string",
        }),
      ),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      paths: Type.Optional(
        Type.Array(Type.String(), { minItems: 1, maxItems: 64 }),
      ),
      hunks: Type.Optional(
        Type.Array(Type.Integer({ minimum: 1 }), {
          minItems: 1,
          maxItems: 128,
        }),
      ),
      command: Type.Optional(Type.String()),
      expect: Type.Optional(Type.String()),
      target: Type.Optional(Type.String()),
      dry_run: Type.Optional(Type.Boolean()),
    }),
  };
}

export const createSubagentSpawnToolSurface = createAgentToolSurface;

/** Builds the subagent_spawn result that tells the parent model how to continue or inspect the child. */
export function buildSubagentSpawnResult(options: {
  id: string;
  title: string;
  harness: string;
  modelLabel: string;
  cwd: string;
  agentTypeName?: string;
  tools?: readonly string[];
  worktreeBranch?: string;
  worktreeMode?: "worktree" | "snapshot";
  structured?: boolean;
  exitsAfterTurn?: boolean;
}) {
  const typeNote = options.agentTypeName
    ? ` Agent type "${options.agentTypeName}" applied.`
    : "";
  // Report the effective allowlist independently of agent type: plan mode can
  // narrow a general child too, and the parent must not expect work the child
  // structurally cannot do. Defend this presentation boundary as well as the
  // child-session boundary, so a future caller cannot advertise parent tools.
  const effectiveTools = effectiveChildToolAllowlist(options.tools);
  const toolNote = effectiveTools
    ? effectiveTools.length > 0
      ? ` It can only use: ${effectiveTools.join(", ")}.`
      : " It has no tools available."
    : "";
  // Direct child sessions can be steered after settling, so their checkout is
  // retained until the session retires; fail-closed cleanup preserves work.
  const worktreeNote = options.worktreeBranch
    ? options.worktreeMode === "snapshot"
      ? ` Isolated dirty-workspace snapshot on branch "${options.worktreeBranch}" (invisible here until you fuse via agent({ op: "apply", id: "${options.id}" }) or merge; stays available for later send/review and reclaims on retirement only when bounded inspection proves it empty).`
      : ` Isolated on branch "${options.worktreeBranch}" (invisible here until you merge; stays available for later send/review and reclaims on retirement only when bounded inspection proves it empty).`
    : "";
  const structuredNote = options.structured
    ? " Must finish with validated structured_output."
    : "";
  const continuation = options.exitsAfterTurn
    ? `This non-interactive run exits after this turn: do not redo its delegated task; call agent({ op: "wait", ids: ["${options.id}"] }) when ready before your final answer.`
    : "End your turn if idle; you are automatically re-invoked on completion.";
  return (
    `Spawned subagent ${options.id} "${options.title}" (${options.harness}: ${options.modelLabel}, ${options.cwd}).${typeNote}${toolNote}${worktreeNote}${structuredNote}\n` +
    continuation
  );
}

/** Describes explicit blocking collection of one or more subagent results. */
export const SUBAGENT_WAIT_TOOL_DESCRIPTION = AGENT_TOOL_DESCRIPTION;

/** Describes aborting running subagents while retaining their partial transcripts. */
export const SUBAGENT_CANCEL_TOOL_DESCRIPTION =
  "Stop running subagents; keeps partial transcripts.";

/** Describes sending a follow-up to one subagent: steer a running one or restart a settled one. */
export const SUBAGENT_SEND_TOOL_DESCRIPTION =
  "Steer running or resume settled subagent; auto-delivers.";

/** Builds the subagent_send result, distinguishing a live steer from a restart. */
export function buildSubagentSendResult(options: {
  id: string;
  title: string;
  wasRunning: boolean;
  exitsAfterTurn?: boolean;
}) {
  if (options.wasRunning) {
    return options.exitsAfterTurn
      ? `Steered ${options.id} "${options.title}". This non-interactive run exits when your turn ends: call agent({ op: "wait", ids: ["${options.id}"] }) before your final answer.`
      : `Steered ${options.id} "${options.title}". It is queued into the active run; the result is delivered when it settles.`;
  }
  return options.exitsAfterTurn
    ? `Restarted ${options.id} "${options.title}" for another turn on its existing transcript. This non-interactive run exits when your turn ends: call agent({ op: "wait", ids: ["${options.id}"] }) before your final answer.`
    : `Restarted ${options.id} "${options.title}" for another turn on its existing transcript. The result is delivered automatically when it settles.`;
}

/** Describes nonblocking inspection of a subagent without consuming its result. */
export const SUBAGENT_CHECK_TOOL_DESCRIPTION =
  "Peek or list (omit id); page evidence with id/nextOffset.";

export const SUBAGENT_RESULT_TRANSPORT_INSTRUCTION =
  "(This result is already shown to the user. Act on it and relay only the decisions or next steps — do not repeat it verbatim.)";

/** Builds the batched model-visible delivery message with one shared transport instruction. */
export function buildSubagentResultBatchMessage(
  items: readonly {
    id: string;
    title: string;
    status: "running" | "done" | "error";
    errorText?: string;
    output: string;
  }[],
) {
  if (items.length === 0) return "";
  const body = items
    .map((item) => buildSubagentResultDisplayMessage(item))
    .join("\n\n");
  return `${body}\n\n${SUBAGENT_RESULT_TRANSPORT_INSTRUCTION}`;
}

/** Builds the user-visible child completion/failure projection. */
export function buildSubagentResultDisplayMessage(options: {
  id: string;
  title: string;
  status: "running" | "done" | "error";
  errorText?: string;
  output: string;
}) {
  const verb = options.status === "error" ? "failed" : "finished";
  let text = `Subagent ${options.id} "${options.title}" ${verb}.`;
  if (options.errorText) text += `\nError: ${options.errorText}`;
  text += `\n\n${options.output}`;
  return text;
}

/** Builds the child completion/failure wrapper injected into the parent model's context. */
export function buildSubagentResultMessage(options: {
  id: string;
  title: string;
  status: "running" | "done" | "error";
  errorText?: string;
  output: string;
}) {
  let text = buildSubagentResultDisplayMessage(options);
  // This message is already displayed to the user, so tell the parent to act on
  // it rather than reprint it verbatim.
  text += `\n\n${SUBAGENT_RESULT_TRANSPORT_INSTRUCTION}`;
  return text;
}

/** Remove the transport-only suffix from results persisted before the split. */
export function stripSubagentResultTransportInstruction(content: string) {
  const separator = `\n\n${SUBAGENT_RESULT_TRANSPORT_INSTRUCTION}`;
  const withoutBatchedSeparators = content.replaceAll(
    `${separator}\n\nSubagent `,
    "\n\nSubagent ",
  );
  return (
    withoutBatchedSeparators.endsWith(separator)
      ? withoutBatchedSeparators.slice(0, -separator.length)
      : withoutBatchedSeparators
  ).trimEnd();
}
