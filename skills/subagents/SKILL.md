---
name: subagents
description: Reference for custom subagent role files (agents/*.md), multi-writer worktree merge rules, and output_schema contracts; ordinary delegation uses agent directly.
---

# Subagents

The tool definitions are canonical for parameters, limits, model syntax, isolation, and lifecycle commands. This skill governs delegation decisions only.

- Delegate substantial independent work, not a lookup or edit the parent can do directly. When `codemode` is active in the parent session, prefer a single `codemode` script for multi-file read-only batch probing before spawning cold subagents.
- Reuse a settled `explorer` or `advisor` via `agent({ op: "send", id, text })` for related follow-up probes so its warm KV-cache is preserved without paying a second cold-start prompt tax.
- Give the child a standalone prompt with paths, constraints, relevant context, and the expected report; it cannot see the parent conversation or ask the user.
- Inherit the parent model by default. When choosing the child's reasoning effort, honor an explicit user requirement first; otherwise use the selected role's relative guidance and the task's difficulty, choosing from levels supported by the resolved child model.
- Prefer a matching agent type when one exists; built-ins inherit active parent tools, while an explicit custom tool list is enforced as a narrowing restriction. Discover custom roles on demand via `agent({ op: "check", view: "roles" })`. Model precedence is explicit spawn override, selected type-file model, configured built-in role model, then parent model. Reasoning precedence is explicit spawn override, selected type default, then parent effort. Types live in `~/.pi/agent/agents/*.md` and, for trusted projects, `.pi/agents/*.md`; see [Agent types](REFERENCE.md).
- Isolate concurrent writers in worktrees according to the `agent` schema so they cannot overwrite one checkout or git index.
- After spawning, continue useful parent work. In an interactive session, if none remains, tell the user the child is still running and end the turn; automatic result delivery will re-invoke the parent when it settles. Do not block merely because the next step depends on the result or because there is nothing else to do. Use `agent({ op: "wait", ... })` (with `wait_mode: "all"` or competitive `wait_mode: "any"`) only when the user explicitly asks to keep the current response open for the result, or when non-interactive automation must return it in the same invocation.
- Use optional `output_schema` when downstream work needs a machine-validated result rather than prose. The child then receives one terminating `structured_output` tool, and the run fails if it finishes without submitting a matching value. Keep schemas small and task-specific; the validated JSON is delivered to the parent and preserved in a private content-addressed artifact. Omit the option for ordinary text reports.

## Worktree & Snapshot isolation

Concurrent writers without isolation share the same checkout and Git index, so edits and `git add` operations can overwrite each other. Set `isolation: "worktree"` (clean from `HEAD`) or `isolation: "snapshot"` (includes uncommitted staged, unstaged, and safe untracked parent files without mutating the parent index) and tell writing children to commit or let OpenPI seal their generation handoff automatically.

The worktree is branched from `HEAD` (`"worktree"`) or synthetic dirty baseline `S` (`"snapshot"`), requires a Git repository, and starts clean without gitignored files such as build output or `.env`. Settled isolated runs include a `[Workspace Handoff]` summary; inspect diffs via `agent({ op: "check", id, evidence: "patch" })`, pre-verify an isolated candidate against the live dirty parent checkout in a throwaway detached worktree via `agent({ op: "trial", id, command })` (which returns a CAS `receipt` without touching the parent index or working tree), and fuse whole patches, `paths`, or 1-based `hunks` using `agent({ op: "apply", id, expect: receipt, ... })` (or inject discriminative counterfactual tests into another isolated child via `target`, checking that the test fails on unfixed baseline and passes on the candidate). A successful committed child leaves a branch for the parent to merge. An empty branch can be deleted; dirty, untracked, ignored, detached, timed-out, or uninspectable work is preserved instead of being destroyed. Direct subagents retain their checkout for later `agent({ op: "send", ... })` review and only reclaim it on Session retirement after a bounded empty-work proof.
