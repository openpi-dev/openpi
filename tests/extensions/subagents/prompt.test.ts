import { createSyntheticSourceInfo } from "@earendil-works/pi-coding-agent";
/** Model-facing strings that carry a behavioral contract, not just wording. */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Value } from "typebox/value";
import {
  effectiveChildToolAllowlist,
  inheritedChildToolAllowlist,
} from "../../../extensions/shared/child-session.ts";
import {
  AGENT_TYPE_LIMITS,
  type AgentType,
  BUILT_IN_AGENT_TYPES,
  READ_ONLY_AGENT_TOOLS,
} from "../../../extensions/subagents/src/agent-types.ts";
import { MAX_RUNNING } from "../../../extensions/subagents/src/manager.ts";
import {
  buildAgentTypeParameterDescription,
  buildSubagentResultBatchMessage,
  buildSubagentSendResult,
  buildSubagentSpawnResult,
  createAgentTypeParameterSchema,
  createSubagentSpawnToolSurface,
  SUBAGENT_RESULT_TRANSPORT_INSTRUCTION,
  SUBAGENT_SCHEMA_BUDGETS,
  SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS,
  SUBAGENT_SPAWN_PROMPT_GUIDELINES,
  SUBAGENT_SPAWN_TOOL_DESCRIPTION,
  SUBAGENT_WAIT_TOOL_DESCRIPTION,
} from "../../../extensions/subagents/src/prompt.ts";

function spawnSurfaceBytes(agentTypes: readonly AgentType[]) {
  const surface = createSubagentSpawnToolSurface(agentTypes);
  return Buffer.byteLength(
    JSON.stringify({ name: "agent", ...surface }),
    "utf8",
  );
}

function maximumRoster(): AgentType[] {
  return Array.from({ length: AGENT_TYPE_LIMITS.files }, (_, index) => {
    const prefix = `role-${index}-`;
    return {
      name: prefix + "x".repeat(AGENT_TYPE_LIMITS.nameChars - prefix.length),
      description: "界".repeat(AGENT_TYPE_LIMITS.descriptionChars),
      tools: Array.from(
        { length: AGENT_TYPE_LIMITS.tools },
        (__, toolIndex) => `custom-tool-${index}-${toolIndex}`,
      ),
      reasoningEffort: "high",
      source: `test:${index}`,
    };
  });
}

test("the generated agent_type schema exposes a compact, enforced role index", () => {
  const parentOnlyType: AgentType = {
    name: "parent-only",
    description: "Attempts parent orchestration.",
    tools: ["read", "agent"],
    source: "test",
  };
  const schema = createAgentTypeParameterSchema([
    ...BUILT_IN_AGENT_TYPES,
    parentOnlyType,
  ]);

  for (const name of [
    "explorer",
    "implementer",
    "reviewer",
    "advisor",
    "parent-only",
  ]) {
    assert.equal(
      Value.Check(schema, name),
      true,
      `${name} is accepted by constant O(1) string schema`,
    );
  }
  assert.equal(Value.Check(schema, 42), false);

  const description = buildAgentTypeParameterDescription([
    ...BUILT_IN_AGENT_TYPES,
    parentOnlyType,
  ]);
  assert.match(description, /explorer.*moderate reasoning/);
  assert.match(description, /implementer.*medium-high reasoning/);
  assert.match(description, /reviewer.*high reasoning/);
  assert.match(description, /advisor.*high reasoning/);
  for (const name of ["explorer", "implementer", "reviewer", "advisor"]) {
    assert.match(
      description,
      new RegExp(`${name}[^\\n]*\\[inherited-tools\\]`),
    );
  }
  assert.doesNotMatch(description, /default reasoning_effort/);
  assert.match(description, /parent-only.*read-only/);
  assert.doesNotMatch(description, /only: read/);
  assert.doesNotMatch(description, /\bagent\b.*parent-only/);
  assert.doesNotMatch(description, /precedence/i);
});

test("reasoning guidance prioritizes the user and task difficulty without fixing a built-in level", () => {
  assert.match(
    SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.reasoningEffort,
    /level the user requested/i,
  );
  assert.match(
    SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.reasoningEffort,
    /role default or the parent level/i,
  );
});

test("investigator roles enforce read-only boundaries while implementer inherits parent capability", () => {
  const parentTools = ["read", "bash", "edit", "write", "grep", "agent"];
  const registeredTools = [...parentTools, "find", "ls"];
  const expectedReadOnlyTools = ["read", "grep", "find", "ls"];

  for (const name of ["explorer", "reviewer", "advisor"]) {
    const role = BUILT_IN_AGENT_TYPES.find(
      (candidate) => candidate.name === name,
    );
    assert.ok(role);
    assert.deepEqual(role.tools, READ_ONLY_AGENT_TOOLS);
    assert.match(role.body ?? "", /read-only/i, name);

    const description = buildAgentTypeParameterDescription([role]);
    assert.match(description, /\[read-only\]/);

    const narrowed = inheritedChildToolAllowlist(parentTools, role.tools, {
      cwd: process.cwd(),
      availableTools: registeredTools.map((toolName) => ({
        name: toolName,
        sourceInfo: createSyntheticSourceInfo(`<sdk:${toolName}>`, {
          source: "sdk",
        }),
      })),
    });
    assert.deepEqual(narrowed.tools, expectedReadOnlyTools);
    const result = buildSubagentSpawnResult({
      id: "sa-1",
      title: name,
      harness: "pi",
      modelLabel: "fixture",
      cwd: "/repo",
      agentTypeName: name,
      tools: narrowed.tools,
    });
    assert.match(result, /It can only use: read, grep, find, ls\./);
    assert.doesNotMatch(result, /only use:.*(?:write|edit|bash|agent)/);
  }

  const impl = BUILT_IN_AGENT_TYPES.find((c) => c.name === "implementer");
  assert.ok(impl);
  assert.equal(impl.tools, undefined);
  const implInherited = inheritedChildToolAllowlist(parentTools, impl.tools, {
    cwd: process.cwd(),
    availableTools: parentTools.map((toolName) => ({
      name: toolName,
      sourceInfo: createSyntheticSourceInfo(`<sdk:${toolName}>`, {
        source: "sdk",
      }),
    })),
  });
  assert.deepEqual(implInherited.tools, [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
  ]);

  const restricted = buildAgentTypeParameterDescription([
    {
      name: "bounded-investigator",
      description: "Investigation with a declared read-only boundary.",
      tools: READ_ONLY_AGENT_TOOLS,
      source: "test",
    },
  ]);
  assert.match(restricted, /bounded-investigator[^\n]*\[read-only\]/);
});

test("an explicit user-selected reasoning level remains available", () => {
  const schema =
    createSubagentSpawnToolSurface(BUILT_IN_AGENT_TYPES).parameters;
  const task = {
    op: "spawn" as const,
    agent_type: "reviewer",
    prompt: "Review the change.",
    name: "review",
  };

  assert.equal(Value.Check(schema, { ...task, reasoning_effort: "max" }), true);
  assert.equal(
    Value.Check(schema, { ...task, reasoning_effort: "unsupported" }),
    false,
  );
});

test("output_schema is optional and validates the schema container", () => {
  const schema =
    createSubagentSpawnToolSurface(BUILT_IN_AGENT_TYPES).parameters;
  const task = { op: "spawn" as const, prompt: "Review", name: "review" };
  assert.equal(Value.Check(schema, task), true);
  assert.equal(
    Value.Check(schema, {
      ...task,
      output_schema: {
        type: "object",
        properties: { verdict: { type: "string" } },
      },
    }),
    true,
  );
  assert.equal(Value.Check(schema, { ...task, output_schema: [] }), false);
});

test("the default spawn surface stays within its resident budget", () => {
  assert.ok(
    spawnSurfaceBytes(BUILT_IN_AGENT_TYPES) <=
      SUBAGENT_SCHEMA_BUDGETS.defaultSpawnSurfaceBytes,
  );
});

test("the maximum legal roster keeps every enum value while bounding summaries", () => {
  const roster = maximumRoster();
  const schema = createAgentTypeParameterSchema(roster);
  const description = buildAgentTypeParameterDescription(roster);

  for (const agentType of roster) {
    assert.equal(Value.Check(schema, agentType.name), true, agentType.name);
  }
  assert.match(description, /presets omitted/i);
  assert.doesNotMatch(description, /custom-tool-/);
  assert.ok(
    Buffer.byteLength(description, "utf8") <=
      SUBAGENT_SCHEMA_BUDGETS.roleDirectoryBytes,
  );
  assert.ok(
    spawnSurfaceBytes(roster) <=
      SUBAGENT_SCHEMA_BUDGETS.maximumSpawnSurfaceBytes,
  );
});

test("role summaries are deterministic and truncate UTF-8 without splitting it", () => {
  const long: AgentType = {
    name: "long-purpose",
    description: "界".repeat(AGENT_TYPE_LIMITS.descriptionChars),
    tools: ["read"],
    reasoningEffort: "high",
    source: "test",
  };
  const peer: AgentType = {
    name: "alpha",
    description: "Alpha role",
    source: "test",
  };
  const forward = createSubagentSpawnToolSurface([long, peer]);
  const reverse = createSubagentSpawnToolSurface([peer, long]);
  const description = buildAgentTypeParameterDescription([long, peer]);

  assert.deepEqual(forward, reverse);
  assert.equal(
    spawnSurfaceBytes(BUILT_IN_AGENT_TYPES),
    spawnSurfaceBytes(maximumRoster()),
    "resident wire tool surface must remain O(1) constant across 4..128 roles",
  );
  assert.match(description, /界…/u);
  assert.doesNotMatch(description ?? "", /�/u);
});

test("the spawn description derives its concurrency cap from the manager", () => {
  assert.match(
    SUBAGENT_SPAWN_TOOL_DESCRIPTION,
    new RegExp(`Max ${MAX_RUNNING} running at once`),
  );
});

test("the spawn schema keeps isolation compact while the Skill carries its tradeoffs", async () => {
  const description = SUBAGENT_SPAWN_PARAMETER_DESCRIPTIONS.isolation;
  assert.ok(Buffer.byteLength(description, "utf8") < 300);
  assert.match(description, /concurrent writers/i);
  assert.match(description, /git worktree/i);

  const skill = await readFile(
    new URL("../../../skills/subagents/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /same checkout and Git index/i);
  assert.match(skill, /commit/i);
  assert.match(skill, /gitignored/i);
});

test("a planning child reports its effective tools without an agent type", () => {
  const result = buildSubagentSpawnResult({
    id: "sa-1",
    title: "review",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
    tools: ["read", "grep"],
  });
  assert.match(result, /It can only use: read, grep/);
  assert.doesNotMatch(result, /Agent type/);

  const toolLess = buildSubagentSpawnResult({
    id: "sa-2",
    title: "review",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
    tools: [],
  });
  assert.match(toolLess, /no tools available/);

  const parentOnly = buildSubagentSpawnResult({
    id: "sa-3",
    title: "review",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
    tools: ["read", "agent", "subagent_spawn"],
  });
  assert.match(parentOnly, /It can only use: read/);
  assert.doesNotMatch(parentOnly, /only use: read, (?:agent|subagent_spawn)/);
});

test("a spawned isolated child reports the branch its work will land on", () => {
  const isolated = buildSubagentSpawnResult({
    id: "sa-1",
    title: "impl",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo/.git/pi-worktrees/impl-1",
    worktreeBranch: "pi/impl-1",
  });
  // The path/branch remain discoverable because a settled direct child can be
  // sent another turn in the same isolated checkout.
  assert.match(isolated, /branch "pi\/impl-1"/);
  assert.match(isolated, /invisible here until you merge/);
  assert.match(isolated, /stays available for later send\/review/);
  assert.match(isolated, /bounded inspection proves it empty/);

  const plain = buildSubagentSpawnResult({
    id: "sa-2",
    title: "impl",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
  });
  assert.doesNotMatch(plain, /worktree|branch/);
});

test("interactive spawn guidance releases the turn instead of waiting on dependent work", () => {
  const guidance = SUBAGENT_SPAWN_PROMPT_GUIDELINES.join("\n");
  assert.match(guidance, /end (?:this|your) turn/i);
  assert.match(guidance, /never poll or wait.*later step.*depend/i);

  const result = buildSubagentSpawnResult({
    id: "sa-1",
    title: "review",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
  });
  assert.match(result, /end (?:this|your) turn/i);
  assert.match(result, /automatically.*re-invoked/i);
  assert.doesNotMatch(result, /next step truly cannot proceed/i);
});

test("non-interactive spawn guidance requires agent wait before the final answer", () => {
  const result = buildSubagentSpawnResult({
    id: "sa-7",
    title: "review",
    harness: "pi",
    modelLabel: "m",
    cwd: "/repo",
    exitsAfterTurn: true,
  });
  assert.match(result, /non-interactive run/);
  assert.match(result, /agent\(\{ op: "wait", ids: \["sa-7"\] \}\)/);
  assert.doesNotMatch(result, /automatically re-invoked/);
  assert.doesNotMatch(result, /keep working on independent work/);
});

test("blocking wait is reserved for an explicit synchronous contract", () => {
  assert.match(
    SUBAGENT_WAIT_TOOL_DESCRIPTION,
    /user explicitly asks to keep this response open/i,
  );
  assert.match(SUBAGENT_WAIT_TOOL_DESCRIPTION, /non-interactive|automation/i);
  assert.doesNotMatch(
    SUBAGENT_WAIT_TOOL_DESCRIPTION,
    /synthesize several children.*nothing else to do/i,
  );
});

test("spawn schema omits the single-value harness field and non-interactive send reminds the parent to wait", () => {
  const surface = createSubagentSpawnToolSurface(BUILT_IN_AGENT_TYPES);
  assert.equal("harness" in surface.parameters.properties, false);

  const nonInteractiveRestart = buildSubagentSendResult({
    id: "sa-3",
    title: "audit",
    wasRunning: false,
    exitsAfterTurn: true,
  });
  assert.match(nonInteractiveRestart, /non-interactive run/);
  assert.match(
    nonInteractiveRestart,
    /agent\(\{ op: "wait", ids: \["sa-3"\] \}\)/,
  );

  const interactiveRestart = buildSubagentSendResult({
    id: "sa-3",
    title: "audit",
    wasRunning: false,
  });
  assert.match(interactiveRestart, /delivered automatically/);
});

test("overridden built-in role recomputes capability class and compact spawn/batch receipts avoid repetition", () => {
  const overriddenExplorer: AgentType = {
    name: "explorer",
    description: "Read-only project explorer override.",
    tools: READ_ONLY_AGENT_TOOLS,
    source: "/repo/.pi/agents/explorer.md",
  };
  const description = buildAgentTypeParameterDescription([
    overriddenExplorer,
    ...BUILT_IN_AGENT_TYPES.filter((role) => role.name !== "explorer"),
  ]);
  assert.match(description, /"explorer"[^\n]*\[read-only\]/);
  assert.match(description, /implementer.*\[inherited-tools\]/);

  const spawnReceipt = buildSubagentSpawnResult({
    id: "sa-1",
    title: "audit",
    harness: "pi",
    modelLabel: "fixture",
    cwd: "/repo",
    agentTypeName: "explorer",
    tools: ["read", "bash", "edit", "write"],
  });
  assert.ok(
    spawnReceipt.length <= 280,
    `expected compact spawn receipt <= 280 chars, got ${spawnReceipt.length}`,
  );

  const batch = buildSubagentResultBatchMessage([
    { id: "sa-1", title: "a", status: "done", output: "out-a" },
    { id: "sa-2", title: "b", status: "done", output: "out-b" },
    { id: "sa-3", title: "c", status: "done", output: "out-c" },
  ]);
  assert.equal(
    batch.split(SUBAGENT_RESULT_TRANSPORT_INSTRUCTION).length - 1,
    1,
    "batched automatic delivery should append transport instruction once",
  );

  const heteroDesc = buildAgentTypeParameterDescription(BUILT_IN_AGENT_TYPES, {
    reviewer: { provider: "openai-codex", model: "gpt-6.3-astra" },
    advisor: { provider: "openai-codex", model: "gpt-6.3-astra" },
  });
  assert.match(
    heteroDesc,
    /reviewer \(high reasoning · openai-codex\/gpt-6\.3-astra\)/,
  );
  assert.match(
    heteroDesc,
    /advisor \(high reasoning · openai-codex\/gpt-6\.3-astra\)/,
  );
});
