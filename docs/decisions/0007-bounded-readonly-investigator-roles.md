---
decision-status: accepted
created: 2026-12-14
last-reviewed: 2026-12-14
applies-to: OpenPI subagents built-in roles and child runtime boundary
owner: OpenPI maintainers
related-issues: "#514, #523"
related-prs: none
supersedes: none
---

# Decision: Bounded read-only built-in investigator roles

## Context

In earlier work (#514, #523), built-in investigator roles (`explorer`, `reviewer`, `advisor`) kept `tools: undefined` (inheriting the parent's full active tool surface, including `edit`, `write`, `bash`, and `codemode`) and had no per-run turn or wall-clock budget.

Official Terminal-Bench 4.1 (`terminal-bench@4.1.0`, Pi `1.10.0`, 400K) empirical runs demonstrated two failure modes caused by unbounded writable investigator roles:

1. **Wave M (`tb41-wavem-blind2-astra63`, `6.3 Astra:medium`)**: A spawned `reviewer` inherited `edit`/`write`/`bash`/`codemode` in the shared parent workspace, ran 31 turns (`codemode` × 30, nested `bash` × 33, `write` × 7, `edit` × 3) for 658s (\$1.32, 3.5× the parent cost) rewriting the parent's deliverable instead of auditing it, and caused 5/6 trials to hit the 900s trial timeout (`AgentTimeoutError`).
2. **Cross-tier Reverse Fusion (`tb41-diag4-dsflash-fusion`, `DeepSeek-Flash` + `6.3 Astra:medium`)**: Unbudgeted review turns on already-passing solutions added redundant churn and pushed trials past the 600s deadline.

Per `AGENTS.md`, enforceable capability and resource boundaries belong in the runtime, not in prompts.

## Decision

1. Built-in investigator roles (`explorer`, `reviewer`, `advisor`) declare `tools: READ_ONLY_AGENT_TOOLS` (`["read", "grep", "find", "ls"]`) and carry bounded runtime turn and wall-clock ceilings (`explorer`: 8 turns / 120s; `reviewer`: 6 turns / 120s; `advisor`: 4 turns / 90s).
2. Built-in `implementer` and untyped subagents retain inherited active parent tools (including `edit`, `write`, `bash`, and `codemode`) without the read-only cap.
3. Custom `agents/*.md` role overrides may explicitly declare wider tools (such as `bash` or `codemode`) and custom `max_turns` / `timeout_sec` budgets under existing trust rules.
4. `inheritedChildToolAllowlist` only derives read-derived search tools (`grep`, `find`, `ls`) that exist in the parent's registered tool surface, avoiding false provenance failures on minimal tool registries while remaining fail-closed.
5. `bindChildSessionExtensions` verifies `session.getCallableToolNames()` (when exposed by Pi `1.10.0+`) for strictly read-only children so unrequested callable tools (such as MCP or deferred tools) cannot leak through.
6. The Pi subagent backend enforces `maxTurns` and `timeoutMs` via native `session.abort()`, clears timers deterministically on settle/cancel/shutdown, and preserves `partialText` alongside an explicit budget-exhausted error.

## Evidence boundary

- **Validated**: Official TB-4.1 traces showing 31-turn / 658s / \$1.32 reviewer rewrites and 5/6 timeouts under inherited write tools; unit and integration tests proving read-only narrowing, timer cleanup, and turn/wall-clock enforcement.
- **Unknown**: Optimal default turn/timeout values across all model tiers and workloads; these remain tunable via custom `agents/*.md` frontmatter (`max_turns`, `timeout_sec`).

## Alternatives considered

1. **Prompt-only "do not modify" instructions on writable `reviewer`**: Rejected; violates `AGENTS.md` (prompts cannot enforce runtime invariants) and previously failed under #514.
2. **Allowing `bash` + `codemode` without `edit`/`write`**: Rejected for default built-in `reviewer` because arbitrary `bash` can still mutate the shared workspace and `codemode` exposes all callable/MCP tools. Users who want command-running auditors can define an explicit custom role (ideally with `isolation: "snapshot"`).

## Consequences

- Default `reviewer`, `advisor`, and `explorer` spawns cannot corrupt the parent's shared working tree and cannot silently consume the parent's entire wall-clock budget.
- Compact role listings honestly classify `explorer`, `reviewer`, and `advisor` as `read-only` while `implementer` remains `inherited-tools`.
- A reviewer proposes exact verification commands for the parent (which retains `bash`/`codemode`) to execute and confirm.

## Amendments

None yet.
