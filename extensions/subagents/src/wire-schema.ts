import { Type } from "typebox";
import { MAX_RUNNING, REASONING_EFFORTS } from "./domain-helpers.ts";

/** Describes the unified agent tool, including the fixed concurrency cap and synchronous wait boundary. */
export const AGENT_TOOL_DESCRIPTION = `Spawn fresh or context=inherit. Max ${MAX_RUNNING} running at once. Wait only if user explicitly asks to keep this response open or non-interactive.`;
export const SUBAGENT_SPAWN_TOOL_DESCRIPTION = AGENT_TOOL_DESCRIPTION;

export const AGENT_TYPE_PARAMETER_DESCRIPTION =
  "explorer, implementer, reviewer, advisor. check view=roles.";

/** Adds background subagent delegation to the parent model's available-tools prompt. */
export const SUBAGENT_SPAWN_PROMPT_SNIPPET =
  "Delegate independent parallel or isolated work";

/** Guides the parent model to delegate standalone tasks and avoid unnecessary blocking waits. */
export const SUBAGENT_SPAWN_PROMPT_GUIDELINES = [
  "Batch reads; do small tasks directly; reuse via send. In TUI, end your turn if idle (never poll or wait if a later step depends on it).",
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

/** Constant-size O(1) wire schema; active roster & trust are enforced at spawn and inspectable via check(view="roles"). */
export function createAgentTypeParameterSchema(
  _agentTypes?: readonly unknown[],
  _roleModels?: unknown,
) {
  return Type.Optional(
    Type.String({
      description: AGENT_TYPE_PARAMETER_DESCRIPTION,
    }),
  );
}

/** The exact name/description/wire-schema source used by registration/tests. */
export function createAgentToolSurface(
  _agentTypes?: readonly unknown[],
  _roleModels?: unknown,
) {
  return {
    description: AGENT_TOOL_DESCRIPTION,
    parameters: Type.Object({
      op: Type.Enum(AGENT_OPERATIONS, { type: "string" }),
      agent_type: createAgentTypeParameterSchema(),
      context: Type.Optional(
        Type.Enum(["fresh", "inherit"] as const, { type: "string" }),
      ),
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
      wait: Type.Optional(Type.Boolean({ description: "Wait inline." })),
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
