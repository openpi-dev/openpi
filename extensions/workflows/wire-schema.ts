import { Type } from "typebox";

/** Model-facing schema descriptions for workflow source and launch policy. */
export const WORKFLOW_PARAMETER_DESCRIPTIONS = {
  script:
    "Async JavaScript body; may start with `export const meta = {...}` and must end with `return`.",
  args: "Optional JSON string exposed to the script as `args`.",
  background: "Deprecated alias for wait (true means wait: false). Do not use.",
  wait: "Return the final result in this call. Defaults to false in interactive sessions and true in print/automation.",
  resumeFromRunId:
    "Prior run id (or unique suffix) whose safe read-only calls may be replayed.",
};

/** Describes stopping a running workflow. */
export const WORKFLOW_STOP_TOOL_DESCRIPTION =
  "Cancel a running workflow. Partial results and artifacts are kept.";

/** Model-facing schema description for the workflow run id to stop. */
export const WORKFLOW_STOP_PARAMETER_DESCRIPTIONS = {
  runId: 'Run id, e.g. "wf_1a2b3c4d5e6f".',
};

/** Describes nonblocking inspection of workflow runs. */
export const WORKFLOW_STATUS_TOOL_DESCRIPTION =
  "Show a workflow run's status and artifact location without blocking, or omit runId to list this session's runs.";

/** Model-facing schema description for the optional workflow run id to inspect. */
export const WORKFLOW_STATUS_PARAMETER_DESCRIPTIONS = {
  runId: "Run id; omit to list runs.",
};

/** Adds workflow lifecycle inspection/cancellation to the parent model's tools prompt. */
export const WORKFLOW_LIFECYCLE_PROMPT_SNIPPET =
  "Inspect or cancel workflow runs";

/** Compact resident contract; the workflows Skill carries the complete guide. */
export const WORKFLOW_TOOL_DESCRIPTION =
  "Run a multi-phase subagent orchestration written as an async JavaScript body. DSL: phase(), agent(prompt, opts) returning { ok, output, structured?, ref?, error? }, pipeline(items, ...stages), parallel([() => agent(...)]), log(), usage(), args; return a JSON-serializable result and check every agent result's .ok. Interactive sessions run it in the background and deliver the result later; set wait: true only when this call must return the result. Read the workflows skill before writing a nontrivial script.";

/** Adds workflow orchestration primitives and background execution to the model's tool prompt. */
export const WORKFLOW_PROMPT_SNIPPET =
  "Orchestrate several dependent subagent calls from a JS script";

/** Guides the model on appropriate workflow fan-out and mandatory agent result checks. */
export const WORKFLOW_PROMPT_GUIDELINES = [
  "Use workflow only for several subagent calls with phase dependencies or dynamic fan-out; a single delegation belongs in agent.",
];

export const WorkflowParams = Type.Object(
  {
    script: Type.String({
      description: WORKFLOW_PARAMETER_DESCRIPTIONS.script,
    }),
    args: Type.Optional(
      Type.String({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.args,
      }),
    ),
    background: Type.Optional(
      Type.Boolean({
        deprecated: true,
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.background,
      }),
    ),
    wait: Type.Optional(
      Type.Boolean({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.wait,
      }),
    ),
    resume_from_run_id: Type.Optional(
      Type.String({
        description: WORKFLOW_PARAMETER_DESCRIPTIONS.resumeFromRunId,
      }),
    ),
  },
  { additionalProperties: false },
);

export const WorkflowStopParams = Type.Object({
  runId: Type.String({
    description: WORKFLOW_STOP_PARAMETER_DESCRIPTIONS.runId,
  }),
});

export const WorkflowStatusParams = Type.Object({
  runId: Type.Optional(
    Type.String({
      description: WORKFLOW_STATUS_PARAMETER_DESCRIPTIONS.runId,
    }),
  ),
});
