import * as path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  isVerifiedOpenPiFoldReplacement,
  OPENPI_FOLD_PROVENANCE_ENTRY_TYPE,
  type OpenPiFoldProvenanceData,
} from "./context-folding.ts";
import {
  analyzeVerificationExecution,
  type VerificationOutcome,
} from "./verification-evidence.ts";
import {
  classifyVerificationCommand,
  extractShellExitCode,
  isCodeOrConfigPath,
  isVerificationCommand,
} from "./verification-guard.ts";

function shellVerification(toolName: string, command: unknown) {
  if (
    (toolName !== "bash" && toolName !== "powershell") ||
    typeof command !== "string"
  )
    return;
  const { isVerification, exitCodeReliable } =
    classifyVerificationCommand(command);
  if (isVerification)
    return {
      command,
      exitCodeReliable,
      scopeKey: `${toolName}:${command.trim()}`,
    };
}

export const COMPACTION_LEDGER_ENTRY_TYPE = "openpi-compaction-ledger";
export const BRANCH_LESSONS_ENTRY_TYPE = "openpi-branch-lessons";
export const MAX_EXECUTION_LEDGER_BYTES = 1_800;
export const MAX_BRANCH_LESSONS_BYTES = 1_400;
export const EXECUTION_LEDGER_OPEN_TAG = "<execution-ledger>";
export const BRANCH_LESSONS_OPEN_TAG = "<branch-lessons>";
export const BRANCH_STATE_NOTICE =
  "\n\n[branch-state-notice] Tree navigation rewound conversation history only; check working-tree files (`git status` / `read`) before assuming abandoned-branch disk edits were reverted.";

export interface PersistedCompactionLedger {
  readonly compactionId: string;
  readonly xml: string;
}

export interface PersistedBranchLessons {
  readonly summaryEntryId: string;
  readonly fromId: string;
  readonly commonAncestorId: string | null;
  readonly xml: string;
}

export interface PendingBranchLessons {
  readonly oldLeafId: string | null;
  readonly targetId: string;
  readonly commonAncestorId: string | null;
  readonly xml: string;
}

export function walkActiveBranchEntries(manager: {
  readonly getLeafId?: () => string | null;
  readonly getEntry?: (id: string) => SessionEntry | undefined;
  readonly getBranch?: () => SessionEntry[];
}): SessionEntry[] {
  if (
    typeof manager.getLeafId === "function" &&
    typeof manager.getEntry === "function"
  ) {
    const out: SessionEntry[] = [];
    const seen = new Set<string>();
    let cursor = manager.getLeafId();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const entry = manager.getEntry(cursor);
      if (!entry) break;
      out.push(entry);
      cursor = entry.parentId;
    }
    out.reverse();
    return out;
  }
  return manager.getBranch?.() ?? [];
}

interface RecordedToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly assistantTurn: number;
}

interface RecallableFoldedItem {
  readonly entryId: string;
  readonly toolName: string;
  readonly label: string;
  readonly offloadPath?: string;
}

const OFFLOAD_PATH_RE = /; full output: ([^\n;]+?) \(inspect via read\/grep\)/u;

interface SubagentHandoffRecord {
  readonly id: string;
  readonly generation?: number;
  readonly status: string;
  readonly mode?: string;
  readonly changedFiles?: number;
  readonly shortCommit?: string;
}

function normalizeRelPath(rawPath: string, cwd?: string) {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (!cwd) return trimmed;
  const abs = path.resolve(cwd, trimmed);
  const rel = path.relative(cwd, abs).split(path.sep).join("/");
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel || ".";
  }
  return trimmed;
}

function singleLine(text: string, maxChars: number) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
    ) {
      parts.push((item as { text: string }).text);
    }
  }
  return parts.join("\n");
}

const LEADING_ENV_ASSIGNMENTS_RE =
  /^(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s;|&\n]*)\s+)+/u;

function sanitizeEchoedCommand(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const stripped = collapsed.replace(LEADING_ENV_ASSIGNMENTS_RE, "");
  if (stripped !== collapsed && stripped.length > 0) {
    return `[env] ${stripped}`;
  }
  return collapsed;
}

function summarizeToolArg(
  name: string,
  args: Record<string, unknown>,
  cwd?: string,
) {
  if (typeof args.path === "string") {
    return normalizeRelPath(args.path, cwd);
  }
  if (typeof args.command === "string") {
    return singleLine(sanitizeEchoedCommand(args.command), 48);
  }
  if (typeof args.pattern === "string") {
    return singleLine(args.pattern, 36);
  }
  return name;
}

function clampXmlUtf8(xml: string, maxBytes: number, closeTag: string): string {
  if (Buffer.byteLength(xml, "utf8") <= maxBytes) return xml;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(closeTag, "utf8"));
  const points = Array.from(xml);
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(points.slice(0, mid).join(""), "utf8") <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const sliced = points.slice(0, lo).join("");
  const lastNewline = sliced.lastIndexOf("\n");
  const body = (
    lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced
  ).trimEnd();
  return `${body}${closeTag}`;
}

function clampLedgerXmlUtf8(xml: string, maxBytes: number): string {
  return clampXmlUtf8(xml, maxBytes, "\n</execution-ledger>");
}

/**
 * Computes a deterministic, drift-free `<execution-ledger>` strictly from raw
 * session entries preceding `compactionEntryId` on `branch`.
 *
 * Never reads prior LLM `CompactionEntry.summary` text, guaranteeing zero
 * multi-compaction telephone-game drift across 1..N compactions.
 */
export function buildCompactionLedger(options: {
  readonly branch: readonly SessionEntry[];
  readonly compactionEntryId?: string;
  readonly cwd?: string;
}): { readonly xml: string } {
  const { branch, compactionEntryId, cwd } = options;
  const cutIndex =
    compactionEntryId !== undefined
      ? branch.findIndex((entry) => entry.id === compactionEntryId)
      : -1;
  const endIdx = cutIndex >= 0 ? cutIndex : branch.length;

  const provenanceByTarget = new Map<string, Set<string>>();
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i]!;
    if (
      entry.type === "custom" &&
      entry.customType === OPENPI_FOLD_PROVENANCE_ENTRY_TYPE &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Partial<OpenPiFoldProvenanceData>;
      if (
        typeof data.targetId === "string" &&
        typeof data.sha256 === "string"
      ) {
        let set = provenanceByTarget.get(data.targetId);
        if (!set) {
          set = new Set<string>();
          provenanceByTarget.set(data.targetId, set);
        }
        set.add(data.sha256);
      }
    }
  }

  // Pre-pass: identify omitted or externally redacted entry IDs so their raw
  // tool arguments / milestone claims are never resurrected in the ledger.
  const omittedEntryIds = new Set<string>();
  const externallyRedactedIds = new Set<string>();
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i]!;
    if (entry.type !== "context_edit") continue;
    if (entry.replacement === null) {
      omittedEntryIds.add(entry.targetId);
      externallyRedactedIds.delete(entry.targetId);
      continue;
    }
    const repText = extractTextFromContent(
      (entry.replacement as { content?: unknown }).content,
    );
    const verifiedOpenPi = isVerifiedOpenPiFoldReplacement(
      entry.targetId,
      repText,
      provenanceByTarget.get(entry.targetId),
    );
    if (!verifiedOpenPi) {
      externallyRedactedIds.add(entry.targetId);
    }
  }

  const toolCalls = new Map<string, RecordedToolCall>();
  const entryById = new Map<
    string,
    { readonly toolName: string; readonly label: string }
  >();
  const foldedMap = new Map<string, RecallableFoldedItem>();

  const mutatedFiles: string[] = [];
  const mutatedSeen = new Set<string>();
  let assistantTurn = 0;
  let stepCounter = 0;
  let lastMutationStep = -1;
  let lastMutationTurn = -1;
  let lastVerification:
    | {
        readonly command: string;
        readonly outcome: VerificationOutcome;
        readonly step: number;
        readonly turn: number;
        readonly fromNested?: boolean;
        readonly nestedIncomplete?: boolean;
      }
    | undefined;

  const codemodeStoreKeys = new Set<string>();
  const subagentRecords = new Map<string, SubagentHandoffRecord>();
  const claimedMilestones: string[] = [];

  const recordMutatedPath = (filePath: string, turn: number) => {
    if (!filePath) return;
    if (mutatedSeen.has(filePath)) {
      const existingIdx = mutatedFiles.indexOf(filePath);
      if (existingIdx >= 0) mutatedFiles.splice(existingIdx, 1);
    } else {
      mutatedSeen.add(filePath);
    }
    mutatedFiles.push(filePath);
    lastMutationStep = stepCounter;
    lastMutationTurn = turn;
  };

  for (let i = 0; i < endIdx; i++) {
    const entry = branch[i]!;
    if (entry.type === "custom" && entry.customType === "codemode-store") {
      // Match Pi's whole-record validation (`isStoreEntryData`) before applying any mutations.
      const data = entry.data as
        | { set?: unknown; delete?: unknown }
        | undefined;
      if (
        data &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        typeof data.set === "object" &&
        data.set !== null &&
        !Array.isArray(data.set) &&
        Array.isArray(data.delete) &&
        data.delete.every((key) => typeof key === "string")
      ) {
        for (const key of data.delete) {
          codemodeStoreKeys.delete(key);
        }
        for (const key of Object.keys(data.set as Record<string, unknown>)) {
          codemodeStoreKeys.delete(key);
          codemodeStoreKeys.add(key);
        }
      }
      continue;
    }
    if (entry.type === "message") {
      const msg = entry.message;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        assistantTurn += 1;
        for (const part of msg.content) {
          if (
            part &&
            typeof part === "object" &&
            part.type === "toolCall" &&
            typeof part.id === "string" &&
            typeof part.name === "string" &&
            part.arguments &&
            typeof part.arguments === "object"
          ) {
            toolCalls.set(part.id, {
              name: part.name,
              args: part.arguments as Record<string, unknown>,
              assistantTurn,
            });
          }
        }
      } else if (msg.role === "toolResult") {
        stepCounter += 1;
        const call = toolCalls.get(msg.toolCallId);
        const toolName = msg.toolName ?? call?.name ?? "tool";
        const args = call?.args ?? {};
        const verification = shellVerification(toolName, args.command);
        const callTurn = call?.assistantTurn ?? assistantTurn;
        const isSuppressed =
          omittedEntryIds.has(entry.id) || externallyRedactedIds.has(entry.id);
        const label = isSuppressed
          ? "[redacted]"
          : summarizeToolArg(toolName, args, cwd);
        entryById.set(entry.id, { toolName, label });

        if (!msg.isError && (toolName === "edit" || toolName === "write")) {
          if (isSuppressed) {
            recordMutatedPath("[redacted]", callTurn);
          } else {
            const filePath =
              typeof args.path === "string"
                ? normalizeRelPath(args.path, cwd)
                : "";
            if (!filePath || isCodeOrConfigPath(filePath)) {
              recordMutatedPath(filePath || toolName, callTurn);
            }
          }
        } else if (
          !msg.isError &&
          toolName === "agent" &&
          args.op === "apply" &&
          args.dry_run !== true &&
          (args.target === undefined || args.target === "parent")
        ) {
          if (isSuppressed) {
            recordMutatedPath("[redacted]", callTurn);
          } else {
            const details = (
              msg as unknown as {
                details?: {
                  applied?: unknown;
                  repoRoot?: unknown;
                  touchedPaths?: unknown;
                  verifiedTrialCommand?: unknown;
                };
              }
            ).details;
            if (details?.applied !== false) {
              const applyBaseCwd =
                typeof details?.repoRoot === "string" && details.repoRoot
                  ? details.repoRoot
                  : cwd;
              const touched = Array.isArray(details?.touchedPaths)
                ? details.touchedPaths.filter(
                    (p): p is string => typeof p === "string" && p.length > 0,
                  )
                : Array.isArray(args.paths)
                  ? args.paths.filter(
                      (p): p is string => typeof p === "string" && p.length > 0,
                    )
                  : [];
              if (touched.length > 0) {
                for (const p of touched) {
                  const norm = normalizeRelPath(p, applyBaseCwd);
                  if (isCodeOrConfigPath(norm)) {
                    recordMutatedPath(norm, callTurn);
                  }
                }
              } else {
                recordMutatedPath("(handoff patch applied)", callTurn);
              }
              if (
                !isSuppressed &&
                typeof details?.verifiedTrialCommand === "string" &&
                isVerificationCommand(details.verifiedTrialCommand)
              ) {
                lastVerification = {
                  command: `${singleLine(sanitizeEchoedCommand(details.verifiedTrialCommand), 44)} (trial CAS)`,
                  outcome: "passed",
                  step: stepCounter,
                  turn: callTurn,
                };
              }
            }
          }
        } else if (verification) {
          const rawOutput = isSuppressed
            ? undefined
            : extractTextFromContent(
                (msg as unknown as { content?: unknown }).content,
              ) || undefined;
          const exitCode = extractShellExitCode(
            msg as unknown as {
              details?: unknown;
              structuredContent?: unknown;
            },
          );
          const evidence = analyzeVerificationExecution({
            ...verification,
            isError: Boolean(msg.isError),
            exitCode,
            rawOutput,
          });
          lastVerification = {
            command: isSuppressed
              ? "verification command"
              : singleLine(sanitizeEchoedCommand(verification.command), 56),
            outcome: evidence.outcome,
            step: stepCounter,
            turn: callTurn,
          };
        } else if (
          !isSuppressed &&
          !msg.isError &&
          toolName === "context_fold" &&
          typeof args.summary === "string" &&
          args.summary.trim().length > 0
        ) {
          claimedMilestones.push(singleLine(args.summary, 160));
        }

        // Traverse nested tool executions (e.g. `codemode` `tools.edit` / `tools.write` / `tools.bash`)
        const nestedCalls = (
          msg as unknown as {
            nestedCalls?: {
              calls?: Array<{
                name?: unknown;
                status?: unknown;
                arguments?: Record<string, unknown>;
              }>;
              complete?: unknown;
            };
          }
        ).nestedCalls;
        if (nestedCalls && Array.isArray(nestedCalls.calls)) {
          const isComplete = nestedCalls.complete !== false;
          // A truncated nested log may have dropped mutations (edit/write/agent.apply), so a
          // prior check can no longer be proven fresh.
          if (!isComplete && lastVerification) {
            lastVerification = { ...lastVerification, nestedIncomplete: true };
          }
          for (const nested of nestedCalls.calls) {
            if (!nested || typeof nested.name !== "string") continue;
            stepCounter += 1;
            const nArgs =
              nested.arguments && typeof nested.arguments === "object"
                ? nested.arguments
                : {};
            if (
              nested.status === "ok" &&
              (nested.name === "edit" || nested.name === "write")
            ) {
              if (isSuppressed) {
                recordMutatedPath("[redacted]", callTurn);
              } else if (typeof nArgs.path === "string") {
                const norm = normalizeRelPath(nArgs.path, cwd);
                if (isCodeOrConfigPath(norm)) {
                  recordMutatedPath(norm, callTurn);
                }
              } else {
                recordMutatedPath(`(codemode ${nested.name})`, callTurn);
              }
            } else if (
              nested.name === "agent" &&
              nArgs.op === "apply" &&
              nArgs.dry_run !== true &&
              (nArgs.target === undefined || nArgs.target === "parent") &&
              // `unfinished` may have mutated the workspace before it was cut off.
              (nested.status === "ok" || nested.status === "unfinished")
            ) {
              // Nested records carry no `details.touchedPaths`; requested `paths` bound the
              // write set, otherwise assume a workspace-wide handoff mutation.
              const requested = Array.isArray(nArgs.paths)
                ? nArgs.paths.filter(
                    (p): p is string => typeof p === "string" && p.length > 0,
                  )
                : [];
              if (isSuppressed) {
                recordMutatedPath("[redacted]", callTurn);
              } else if (requested.length > 0) {
                for (const p of requested) {
                  const norm = normalizeRelPath(p, cwd);
                  if (isCodeOrConfigPath(norm)) {
                    recordMutatedPath(norm, callTurn);
                  }
                }
              } else {
                recordMutatedPath("(codemode agent apply)", callTurn);
              }
            } else if (
              (nested.name === "bash" || nested.name === "powershell") &&
              isVerificationCommand(nArgs.command)
            ) {
              // Pi's bounded `nestedCalls` omits raw child stdout/stderr; never fabricate a passing
              // verification from `nested.status === "ok"` alone (could be 0 tests or all-skipped).
              const flagProbe = analyzeVerificationExecution({
                command: nArgs.command,
                scopeKey: `${nested.name}:${nArgs.command.trim()}`,
                isError: nested.status !== "ok",
                aborted: nested.status === "unfinished",
              });
              const nestedOutcome =
                nested.status === "unfinished"
                  ? "cancelled"
                  : nested.status !== "ok"
                    ? "failed"
                    : flagProbe.outcome === "collection-only"
                      ? "collection-only"
                      : "unknown";
              lastVerification = {
                command: isSuppressed
                  ? "verification command"
                  : singleLine(sanitizeEchoedCommand(nArgs.command), 56),
                outcome: nestedOutcome,
                step: stepCounter,
                turn: callTurn,
                fromNested: true,
                ...(!isComplete ? { nestedIncomplete: true } : {}),
              };
            }
          }
        }
      }
    } else if (entry.type === "context_edit") {
      if (entry.replacement === null) {
        foldedMap.delete(entry.targetId);
      } else {
        const repText = extractTextFromContent(
          (entry.replacement as { content?: unknown }).content,
        );
        const verifiedOpenPi = isVerifiedOpenPiFoldReplacement(
          entry.targetId,
          repText,
          provenanceByTarget.get(entry.targetId),
        );
        if (
          verifiedOpenPi &&
          !omittedEntryIds.has(entry.targetId) &&
          !externallyRedactedIds.has(entry.targetId)
        ) {
          const meta = entryById.get(entry.targetId);
          if (meta) {
            const offloadMatch = OFFLOAD_PATH_RE.exec(repText);
            foldedMap.set(entry.targetId, {
              entryId: entry.targetId,
              toolName: meta.toolName,
              label: meta.label,
              ...(offloadMatch?.[1]
                ? { offloadPath: offloadMatch[1].trim() }
                : {}),
            });
          }
        } else {
          // Overwritten by a non-fold edit (e.g. external security redaction)
          foldedMap.delete(entry.targetId);
        }
      }
    } else if (
      entry.type === "custom" &&
      entry.customType === "subagent-finished" &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as {
        id?: unknown;
        status?: unknown;
        evidence?: {
          generation?: unknown;
          handoff?: {
            mode?: unknown;
            changedFiles?: unknown;
            commitSha?: unknown;
          };
        };
      };
      if (typeof data.id === "string") {
        const handoff = data.evidence?.handoff;
        subagentRecords.set(data.id, {
          id: data.id,
          ...(typeof data.evidence?.generation === "number"
            ? { generation: data.evidence.generation }
            : {}),
          status: typeof data.status === "string" ? data.status : "done",
          ...(typeof handoff?.mode === "string" ? { mode: handoff.mode } : {}),
          ...(typeof handoff?.changedFiles === "number"
            ? { changedFiles: handoff.changedFiles }
            : {}),
          ...(typeof handoff?.commitSha === "string"
            ? { shortCommit: handoff.commitSha.slice(0, 8) }
            : {}),
        });
      }
    }
  }

  const observedLines: string[] = [];
  if (mutatedFiles.length > 0) {
    const recentFiles = mutatedFiles.slice(-14);
    const extra =
      mutatedFiles.length > recentFiles.length
        ? ` (+${mutatedFiles.length - recentFiles.length} earlier)`
        : "";
    observedLines.push(`- mutated_files: ${recentFiles.join(", ")}${extra}`);
  }

  if (lastVerification) {
    const stale = lastMutationStep > lastVerification.step;
    const parallelOverlap =
      !stale &&
      lastMutationTurn > 0 &&
      lastMutationTurn === lastVerification.turn;
    const statusLabel =
      lastVerification.outcome === "passed"
        ? "PASS"
        : lastVerification.outcome === "failed"
          ? "FAIL"
          : lastVerification.outcome === "zero-tests"
            ? "ZERO-TESTS"
            : lastVerification.outcome === "all-skipped"
              ? "ALL-SKIPPED"
              : lastVerification.outcome === "collection-only"
                ? "COLLECT-ONLY"
                : "UNCERTAIN";
    const nonExecuting =
      lastVerification.outcome === "zero-tests" ||
      lastVerification.outcome === "all-skipped" ||
      lastVerification.outcome === "collection-only";
    const freshness = nonExecuting
      ? "0 passing assertions executed; re-verify"
      : stale
        ? "STALE (files edited after this check; re-verify)"
        : lastVerification.nestedIncomplete
          ? "UNCERTAIN (incomplete nested call log; re-verify)"
          : lastVerification.fromNested &&
              lastVerification.outcome === "unknown"
            ? "UNCERTAIN (nested check output not persisted; re-verify if unsure)"
            : parallelOverlap
              ? "UNCERTAIN (ran in same parallel batch as file edits; re-verify)"
              : "fresh";
    observedLines.push(
      `- last_verification: \`${lastVerification.command}\` -> ${statusLabel} [${freshness}]`,
    );
  } else if (mutatedFiles.length > 0) {
    observedLines.push(
      "- last_verification: none observed prior to compaction (run verification before settling)",
    );
  }

  if (subagentRecords.size > 0) {
    const items = [...subagentRecords.values()].slice(-6).map((rec) => {
      const gen = rec.generation !== undefined ? `:g${rec.generation}` : "";
      const handoff =
        rec.changedFiles !== undefined
          ? ` (${rec.mode ?? "worktree"} ${rec.changedFiles}f${rec.shortCommit ? ` @${rec.shortCommit}` : ""})`
          : "";
      return `${rec.id}${gen}[${rec.status}]${handoff}`;
    });
    observedLines.push(
      `- subagents: ${items.join(", ")} (inspect/fuse via \`agent\` check/apply)`,
    );
  }

  const recallable = [...foldedMap.values()].slice(-8);
  if (recallable.length > 0) {
    const refs = recallable.map((item) =>
      item.offloadPath
        ? `${item.entryId}(${item.toolName}:${item.label} -> ${item.offloadPath})`
        : `${item.entryId}(${item.toolName}:${item.label})`,
    );
    observedLines.push(
      `- folded_outputs: ${refs.join(", ")} (inspect workspace files or offloaded logs via \`read\`/\`grep\`)`,
    );
  }

  if (codemodeStoreKeys.size > 0) {
    const MAX_STORE_KEY_CHARS = 64;
    const allKeys = [...codemodeStoreKeys];
    const renderableKeys: string[] = [];
    let oversizedCount = 0;
    for (const key of allKeys) {
      if (key.length > MAX_STORE_KEY_CHARS) {
        oversizedCount += 1;
        continue;
      }
      // Escape control chars, newlines, quotes, and angle brackets so arbitrary
      // model-stored keys cannot forge ledger bullets or close `<execution-ledger>`.
      const safeLiteral = JSON.stringify(key)
        .replace(/</gu, "\\u003c")
        .replace(/>/gu, "\\u003e");
      renderableKeys.push(safeLiteral);
    }
    const liveKeys = renderableKeys.slice(-12);
    const omittedCount =
      renderableKeys.length - liveKeys.length + oversizedCount;
    const extra = omittedCount > 0 ? ` (+${omittedCount} more)` : "";
    if (liveKeys.length > 0 || oversizedCount > 0) {
      observedLines.push(
        `- codemode_store: ${liveKeys.length > 0 ? liveKeys.join(", ") : "(oversized keys)"}${extra} (recall via \`load(key)\`)`,
      );
    }
  }

  const recentMilestones = claimedMilestones.slice(-5);

  if (observedLines.length === 0 && recentMilestones.length === 0) {
    return { xml: "" };
  }

  const buildXml = (obs: readonly string[], claims: readonly string[]) => {
    const sections: string[] = [EXECUTION_LEDGER_OPEN_TAG];
    if (obs.length > 0) {
      sections.push("[observed]");
      sections.push(...obs);
    }
    if (claims.length > 0) {
      sections.push("[claimed milestones]");
      for (const m of claims) {
        sections.push(`- ${m}`);
      }
    }
    sections.push("</execution-ledger>");
    return sections.join("\n");
  };

  const trimmedClaims = [...recentMilestones];
  let xml = buildXml(observedLines, trimmedClaims);
  while (
    Buffer.byteLength(xml, "utf8") > MAX_EXECUTION_LEDGER_BYTES &&
    trimmedClaims.length > 1
  ) {
    trimmedClaims.shift();
    xml = buildXml(observedLines, trimmedClaims);
  }
  if (Buffer.byteLength(xml, "utf8") > MAX_EXECUTION_LEDGER_BYTES) {
    xml = clampLedgerXmlUtf8(xml, MAX_EXECUTION_LEDGER_BYTES);
  }

  return { xml };
}

/**
 * Resolves the frozen `<execution-ledger>` XML for the active branch's latest
 * compaction entry, preferring a persisted `openpi-compaction-ledger` record and
 * falling back to deterministic recomputation from `branch`.
 */
export function branchHasExternalRedaction(
  entries: readonly SessionEntry[],
): boolean {
  let sawContextEdit = false;
  for (const e of entries) {
    if (e.type === "context_edit") {
      if (e.replacement === null) return true;
      sawContextEdit = true;
    }
  }
  if (!sawContextEdit) return false;

  const provenanceByTarget = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === OPENPI_FOLD_PROVENANCE_ENTRY_TYPE &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Partial<OpenPiFoldProvenanceData>;
      if (
        typeof data.targetId === "string" &&
        typeof data.sha256 === "string"
      ) {
        let set = provenanceByTarget.get(data.targetId);
        if (!set) {
          set = new Set();
          provenanceByTarget.set(data.targetId, set);
        }
        set.add(data.sha256);
      }
    }
  }

  for (const entry of entries) {
    if (entry.type !== "context_edit") continue;
    if (entry.replacement === null) return true;
    const repText = extractTextFromContent(
      (entry.replacement as { content?: unknown }).content,
    );
    if (
      !isVerifiedOpenPiFoldReplacement(
        entry.targetId,
        repText,
        provenanceByTarget.get(entry.targetId),
      )
    ) {
      return true;
    }
  }
  return false;
}

export function resolveActiveCompactionLedgerXml(options: {
  readonly branch: readonly SessionEntry[];
  readonly cwd?: string;
}): { readonly compactionId: string; readonly xml: string } | undefined {
  const { branch, cwd } = options;
  let latestCompactionId: string | undefined;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]!.type === "compaction") {
      latestCompactionId = branch[i]!.id;
      break;
    }
  }
  if (!latestCompactionId) return undefined;

  if (!branchHasExternalRedaction(branch)) {
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (
        entry.type === "custom" &&
        entry.customType === COMPACTION_LEDGER_ENTRY_TYPE &&
        entry.data &&
        typeof entry.data === "object"
      ) {
        const data = entry.data as Partial<PersistedCompactionLedger>;
        if (
          data.compactionId === latestCompactionId &&
          typeof data.xml === "string"
        ) {
          return { compactionId: latestCompactionId, xml: data.xml };
        }
      }
    }
  }

  const computed = buildCompactionLedger({
    branch,
    compactionEntryId: latestCompactionId,
    cwd,
  });
  return { compactionId: latestCompactionId, xml: computed.xml };
}

function extractFirstFailureDiagnosticLine(rawOutput: string): string {
  const lines = rawOutput.split("\n");
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (
      /\b(?:error|fail|failed|assertionerror|typeerror|referenceerror|syntaxerror|not\s+ok|panic)\b/iu.test(
        trimmed,
      )
    ) {
      return singleLine(trimmed, 110);
    }
  }
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed) return singleLine(trimmed, 110);
  }
  return "";
}

/**
 * Extracts bounded, deterministic, redaction-safe `<branch-lessons>` facts from
 * an abandoned `/tree` branch slice (`entriesToSummarize`).
 *
 * Pi's default branch summarizer skips `toolResult` messages, losing test failures
 * and disk mutation facts. This pure builder captures ONLY observed execution
 * facts (0 LLM prose) and returns `{ xml: "" }` when the abandoned branch only
 * performed clean read-only exploration.
 */
export function buildBranchLessons(options: {
  readonly abandonedEntries: readonly SessionEntry[];
  readonly fullAbandonedBranch?: readonly SessionEntry[];
  readonly activeBranch?: readonly SessionEntry[];
  readonly cwd?: string;
}): { readonly xml: string } {
  const { abandonedEntries, fullAbandonedBranch, activeBranch, cwd } = options;
  if (abandonedEntries.length === 0) return { xml: "" };

  const scanPool: SessionEntry[] = [
    ...(fullAbandonedBranch ?? abandonedEntries),
    ...(activeBranch ?? []),
  ];
  const provenanceByTarget = new Map<string, Set<string>>();
  for (const entry of scanPool) {
    if (
      entry.type === "custom" &&
      entry.customType === OPENPI_FOLD_PROVENANCE_ENTRY_TYPE &&
      entry.data &&
      typeof entry.data === "object"
    ) {
      const data = entry.data as Partial<OpenPiFoldProvenanceData>;
      if (
        typeof data.targetId === "string" &&
        typeof data.sha256 === "string"
      ) {
        let set = provenanceByTarget.get(data.targetId);
        if (!set) {
          set = new Set();
          provenanceByTarget.set(data.targetId, set);
        }
        set.add(data.sha256);
      }
    }
  }

  const omittedEntryIds = new Set<string>();
  const externallyRedactedIds = new Set<string>();
  for (const entry of scanPool) {
    if (entry.type !== "context_edit") continue;
    if (entry.replacement === null) {
      omittedEntryIds.add(entry.targetId);
      externallyRedactedIds.delete(entry.targetId);
      continue;
    }
    const repText = extractTextFromContent(
      (entry.replacement as { content?: unknown }).content,
    );
    if (
      !isVerifiedOpenPiFoldReplacement(
        entry.targetId,
        repText,
        provenanceByTarget.get(entry.targetId),
      )
    ) {
      externallyRedactedIds.add(entry.targetId);
    }
  }

  const toolCalls = new Map<
    string,
    { name: string; args: Record<string, unknown> }
  >();
  for (const entry of fullAbandonedBranch ?? abandonedEntries) {
    if (
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      Array.isArray(entry.message.content)
    ) {
      for (const part of entry.message.content) {
        if (
          part &&
          typeof part === "object" &&
          part.type === "toolCall" &&
          typeof part.id === "string" &&
          typeof part.name === "string" &&
          part.arguments &&
          typeof part.arguments === "object"
        ) {
          toolCalls.set(part.id, {
            name: part.name,
            args: part.arguments as Record<string, unknown>,
          });
        }
      }
    }
  }

  const mutatedCounts = new Map<string, number>();
  const failedVerifications: string[] = [];
  const unresolvedToolFailures = new Map<string, string>();
  let lastVerifySummary: string | undefined;

  for (const entry of abandonedEntries) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") {
      continue;
    }
    const msg = entry.message;
    const call = toolCalls.get(msg.toolCallId);
    const toolName = msg.toolName ?? call?.name ?? "tool";
    const args = call?.args ?? {};
    const verification = shellVerification(toolName, args.command);
    const isSuppressed =
      omittedEntryIds.has(entry.id) || externallyRedactedIds.has(entry.id);

    if (toolName === "edit" || toolName === "write") {
      const pathKey = isSuppressed
        ? "[redacted]"
        : typeof args.path === "string"
          ? normalizeRelPath(args.path, cwd)
          : toolName;
      if (!msg.isError) {
        if (!pathKey || isCodeOrConfigPath(pathKey)) {
          mutatedCounts.set(pathKey, (mutatedCounts.get(pathKey) ?? 0) + 1);
        }
        unresolvedToolFailures.delete(`${toolName}:${pathKey}`);
      } else {
        const errLine = isSuppressed
          ? "[redacted]"
          : extractFirstFailureDiagnosticLine(
              extractTextFromContent(msg.content),
            );
        unresolvedToolFailures.set(
          `${toolName}:${pathKey}`,
          `${toolName}(${pathKey}) failed${errLine ? `: ${errLine}` : ""}`,
        );
      }
      continue;
    }

    if (
      !msg.isError &&
      toolName === "agent" &&
      args.op === "apply" &&
      args.dry_run !== true &&
      (args.target === undefined || args.target === "parent")
    ) {
      if (isSuppressed) {
        mutatedCounts.set(
          "[redacted]",
          (mutatedCounts.get("[redacted]") ?? 0) + 1,
        );
      } else {
        const details = (
          msg as unknown as {
            details?: { applied?: unknown; touchedPaths?: unknown };
          }
        ).details;
        if (details?.applied !== false) {
          const touched = Array.isArray(details?.touchedPaths)
            ? details.touchedPaths.filter(
                (p): p is string => typeof p === "string" && p.length > 0,
              )
            : [];
          for (const p of touched) {
            const norm = normalizeRelPath(p, cwd);
            if (isCodeOrConfigPath(norm)) {
              mutatedCounts.set(norm, (mutatedCounts.get(norm) ?? 0) + 1);
            }
          }
        }
      }
      continue;
    }

    if (verification) {
      const rawText = isSuppressed
        ? undefined
        : extractTextFromContent(msg.content) || undefined;
      const exitCode = extractShellExitCode(
        msg as unknown as { details?: unknown; structuredContent?: unknown },
      );
      const evidence = analyzeVerificationExecution({
        ...verification,
        isError: Boolean(msg.isError),
        exitCode,
        rawOutput: rawText,
      });
      const cmdLabel = isSuppressed
        ? "verification command"
        : singleLine(sanitizeEchoedCommand(verification.command), 48);
      if (evidence.outcome === "passed") {
        lastVerifySummary = `\`${cmdLabel}\` -> PASS`;
      } else {
        const diag =
          isSuppressed || !rawText
            ? ""
            : extractFirstFailureDiagnosticLine(rawText);
        const tag =
          evidence.outcome === "failed"
            ? "FAIL"
            : evidence.outcome.toUpperCase();
        const item = `\`${cmdLabel}\` -> ${tag}${diag ? ` (${diag})` : ""}`;
        failedVerifications.push(item);
        lastVerifySummary = `\`${cmdLabel}\` -> ${tag}`;
      }
      continue;
    }

    if (msg.isError) {
      const argSummary = isSuppressed
        ? "[redacted]"
        : summarizeToolArg(toolName, args, cwd);
      const errLine = isSuppressed
        ? "[redacted]"
        : extractFirstFailureDiagnosticLine(
            extractTextFromContent(msg.content),
          );
      unresolvedToolFailures.set(
        `${toolName}:${argSummary}`,
        `${toolName}(${argSummary}) error${errLine ? `: ${errLine}` : ""}`,
      );
    }
  }

  if (
    mutatedCounts.size === 0 &&
    failedVerifications.length === 0 &&
    unresolvedToolFailures.size === 0
  ) {
    return { xml: "" };
  }

  const lines: string[] = [
    BRANCH_LESSONS_OPEN_TAG,
    "[observed on abandoned branch]",
  ];
  if (mutatedCounts.size > 0) {
    const files = [...mutatedCounts.entries()]
      .slice(-10)
      .map(([p, c]) => (c > 1 ? `${p} (x${c})` : p));
    lines.push(`- disk_edits_still_on_worktree: ${files.join(", ")}`);
  }
  if (failedVerifications.length > 0) {
    for (const fv of failedVerifications.slice(-3)) {
      lines.push(`- failed_check: ${fv}`);
    }
  }
  if (unresolvedToolFailures.size > 0) {
    for (const tf of [...unresolvedToolFailures.values()].slice(-2)) {
      lines.push(`- tool_error: ${tf}`);
    }
  }
  if (lastVerifySummary) {
    lines.push(`- exit_verification_state: ${lastVerifySummary}`);
  }
  lines.push("</branch-lessons>");

  return {
    xml: clampXmlUtf8(
      lines.join("\n"),
      MAX_BRANCH_LESSONS_BYTES,
      "\n</branch-lessons>",
    ),
  };
}

export function resolveBranchLessonsXmlForSummary(options: {
  readonly fromId: string;
  readonly activeBranch: readonly SessionEntry[];
  readonly getBranchByLeaf?: (leafId: string) => SessionEntry[];
  readonly cwd?: string;
}): string {
  const { fromId, activeBranch, getBranchByLeaf, cwd } = options;
  if (!fromId) return "";

  const hasExternalRedactionOnActive = branchHasExternalRedaction(activeBranch);
  if (!hasExternalRedactionOnActive) {
    for (let i = activeBranch.length - 1; i >= 0; i--) {
      const entry = activeBranch[i]!;
      if (
        entry.type === "custom" &&
        entry.customType === BRANCH_LESSONS_ENTRY_TYPE &&
        entry.data &&
        typeof entry.data === "object"
      ) {
        const data = entry.data as Partial<PersistedBranchLessons>;
        if (data.fromId === fromId && typeof data.xml === "string") {
          return data.xml;
        }
      }
    }
  }

  if (typeof getBranchByLeaf !== "function") return "";
  try {
    const abandonedFull = getBranchByLeaf(fromId);
    if (!Array.isArray(abandonedFull) || abandonedFull.length === 0) return "";
    const activeIds = new Set(activeBranch.map((e) => e.id));
    const slice = abandonedFull.filter((e) => !activeIds.has(e.id));
    return buildBranchLessons({
      abandonedEntries: slice,
      fullAbandonedBranch: abandonedFull,
      activeBranch,
      cwd,
    }).xml;
  } catch {
    return "";
  }
}
