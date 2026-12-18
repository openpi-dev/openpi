import { createHash, randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionMessageEntry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { restorePlanModeState } from "../../plan-mode/persisted-state.ts";
import { PLAN_MODE_CHANNEL } from "../../shared/plan-mode-state.ts";
import { OPENPI_SETUP_EPISODE_CHANNEL } from "../../shared/setup-episode-state.ts";

type Message = SessionMessageEntry["message"];
export interface InheritedContext {
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly anchor: string;
  readonly tokens: number;
  readonly entries: SessionMessageEntry[];
}

const sensitive = new Set(["configure_my_pi_setup", "openpi_browser"]);
interface Boundary extends InheritedContext {
  revision: string;
}

function revision(branch: SessionEntry[]) {
  const hash = createHash("sha256");
  for (const entry of branch) hash.update(JSON.stringify(entry));
  return hash.digest("hex");
}
function current(fork: Boundary, branch: SessionEntry[]) {
  const end = branch.findIndex((entry) => entry.id === fork.anchor);
  if (end < 0 || revision(branch.slice(0, end + 1)) !== fork.revision)
    return false;
  // The delegating reply, sibling results and owner metadata may follow the
  // anchor. A new user request, edit or summary changes the projection.
  return branch
    .slice(end + 1)
    .every(
      (entry) =>
        entry.type === "custom" ||
        entry.type === "session_info" ||
        entry.type === "label" ||
        entry.type === "usage" ||
        (entry.type === "message" &&
          (entry.message.role === "assistant" ||
            entry.message.role === "toolResult")),
    );
}

function reject(reason: string): never {
  throw new Error(
    `Cannot inherit context: ${reason}. Use context: "fresh" or /btw without --inherit.`,
  );
}

// Validate the projected exchange, including parallel calls, before materializing
// any entries. Never fetch raw messages that Pi's context handlers removed.
function complete(messages: Message[]) {
  const pending = new Map<string, string>();
  let conversation = false;
  for (const message of messages) {
    if (
      message.role === "system" &&
      message.toolsAdded?.some((tool) => sensitive.has(tool.name))
    )
      return false;
    if (message.role === "toolResult") {
      if (
        pending.get(message.toolCallId) !== message.toolName ||
        !pending.delete(message.toolCallId)
      )
        return false;
    } else {
      if (pending.size) return false;
      if (message.role === "user") conversation = true;
      if (message.role !== "assistant") continue;
      if (message.stopReason === "aborted" || message.stopReason === "error")
        return false;
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        if (!part.id || pending.has(part.id) || sensitive.has(part.name))
          return false;
        pending.set(part.id, part.name);
      }
    }
  }
  return conversation && pending.size === 0;
}

function project(messages: Message[]) {
  let parentId: string | null = null;
  const timestamp = new Date().toISOString();
  // Parent workspace invalidations are scoped to the observing session.
  return structuredClone(
    messages.filter(
      (message) =>
        message.role !== "custom" ||
        message.customType !== "openpi-observation-delta",
    ),
  ).map((message): SessionMessageEntry => {
    const entry = {
      type: "message" as const,
      id: randomUUID(),
      parentId,
      timestamp,
      message,
    };
    parentId = entry.id;
    return entry;
  });
}

export function registerContextInheritance(pi: ExtensionAPI) {
  let latest: Boundary | undefined;
  let pendingAnswer: string | undefined;
  const calls = new Map<string, Boundary>();
  let setup = false;
  let planning = false;
  let epoch = 0;
  const clear = () => {
    epoch++;
    pendingAnswer = undefined;
    latest = undefined;
    calls.clear();
  };
  const privileged = (branch: SessionEntry[]) =>
    setup ||
    planning ||
    restorePlanModeState(branch).planning ||
    pi.getActiveTools().some((name) => sensitive.has(name));
  pi.events?.on(OPENPI_SETUP_EPISODE_CHANNEL, (state: unknown) => {
    setup = (state as { active?: boolean } | null)?.active === true;
    if (setup) clear();
  });
  pi.events?.on(PLAN_MODE_CHANNEL, (state: unknown) => {
    planning = (state as { planning?: boolean } | null)?.planning === true;
    if (planning) clear();
  });
  function reset() {
    clear();
    setup = planning = false;
  }
  pi.on("session_compact", clear);
  pi.on("context_with_system", ({ messages }, ctx) => {
    latest = undefined;
    pendingAnswer = undefined;
    const request = ++epoch;
    const branch = ctx.sessionManager.getBranch();
    if (!ctx.isProjectTrusted() || privileged(branch) || !ctx.model) return;
    const anchor = ctx.sessionManager.getLeafId();
    const tokens = ctx.getContextUsage()?.tokens;
    if (!anchor || tokens == null) return;
    const identity = {
      sessionId: ctx.sessionManager.getSessionId(),
      provider: ctx.model.provider,
      model: ctx.model.id,
      anchor,
      tokens,
      revision: revision(branch),
    };
    // Pi's async emitContext returns the final array, with no last-handler
    // priority. Promise resolution reads "then" on that exact array. Observe
    // that read without making the array thenable or altering any message.
    // A later replacement drops this receipt, leaving no eligible boundary.
    const projected = messages.slice();
    // biome-ignore lint/suspicious/noThenProperty: intentional Promise resolution observer, always returns undefined.
    Object.defineProperty(projected, "then", {
      configurable: true,
      get() {
        Reflect.deleteProperty(projected, "then");
        try {
          if (epoch === request && complete(projected))
            latest = { ...identity, entries: project(projected) };
        } catch {
          // Uncloneable extension messages make this request ineligible. Never disrupt Pi's request.
          if (epoch === request) latest = undefined;
        }
        return undefined;
      },
    });
    return { messages: projected };
  });
  pi.on("message_end", ({ message }) => {
    if (!latest || message.role !== "assistant") return;
    for (const part of message.content) {
      if (
        part.type === "toolCall" &&
        part.name === "agent" &&
        part.arguments.context === "inherit"
      ) {
        calls.set(part.id, latest);
      }
    }
  });
  pi.on("tool_execution_end", ({ toolCallId }) => {
    calls.delete(toolCallId);
  });
  pi.on("turn_end", ({ messageEntryId }) => {
    calls.clear();
    pendingAnswer = messageEntryId;
  });
  pi.on("agent_settled", (_event, ctx) => {
    if (!latest || !pendingAnswer) return;
    const branch = ctx.sessionManager.getBranch();
    if (!current(latest, branch) || privileged(branch)) return clear();
    const entry = ctx.sessionManager
      .buildSessionProjection()
      .entries.find((e) => e.sourceEntry.id === pendingAnswer);
    const answer = entry?.messages[0];
    if (
      answer?.role !== "assistant" ||
      answer.stopReason !== "stop" ||
      answer.content.some((p) => p.type === "toolCall")
    )
      return;
    const tokens = ctx.getContextUsage()?.tokens;
    const anchor = ctx.sessionManager.getLeafId();
    if (!anchor || tokens == null) return clear();
    const tail = project([answer])[0]!;
    tail.parentId = latest.entries.at(-1)!.id;
    tail.id = pendingAnswer;
    latest = {
      ...latest,
      anchor,
      revision: revision(branch),
      tokens,
      entries: [...latest.entries, tail],
    };
    pendingAnswer = undefined;
  });

  function inherit(
    ctx: ExtensionContext,
    prompt: string,
    callId?: string,
    model?: string,
  ) {
    if (!ctx.isProjectTrusted()) reject("the parent project is untrusted");
    const branch = ctx.sessionManager.getBranch();
    if (privileged(branch)) reject("setup, browser or plan mode is active");
    const fork = callId === undefined ? latest : calls.get(callId);
    if (callId !== undefined) calls.delete(callId);
    if (
      !fork ||
      !fork.sessionId ||
      fork.sessionId !== ctx.sessionManager.getSessionId() ||
      !current(fork, branch)
    )
      reject("no stable completed conversation boundary for this request");
    if (
      !ctx.model ||
      ctx.model.provider !== fork.provider ||
      ctx.model.id !== fork.model ||
      (model !== undefined &&
        model !== fork.model &&
        model !== `${fork.provider}/${fork.model}`)
    )
      reject("the child must use the same parent provider and model");
    const window = ctx.model.contextWindow;
    const reserve = Math.min(4096, Math.ceil(window / 4));
    if (
      !Number.isFinite(window) ||
      window <= 0 ||
      !Number.isFinite(fork.tokens) ||
      fork.tokens < 0 ||
      window - fork.tokens < reserve + Math.ceil(prompt.length / 4)
    )
      reject("insufficient remaining context window for child work");
    return { ...fork, entries: structuredClone(fork.entries) };
  }
  function prepareAside(ctx: ExtensionContext, prompt: string) {
    const fork = inherit(ctx, prompt);
    const captured = latest;
    const revision = epoch;
    return {
      fork,
      revalidate() {
        if (
          epoch !== revision ||
          latest !== captured ||
          !captured ||
          !ctx.isProjectTrusted() ||
          ctx.sessionManager.getSessionId() !== fork.sessionId ||
          ctx.model?.provider !== fork.provider ||
          ctx.model.id !== fork.model
        )
          reject("the parent authorization changed before launch");
        const branch = ctx.sessionManager.getBranch();
        if (privileged(branch) || !current(captured, branch))
          reject("the original conversation boundary is no longer eligible");
      },
    };
  }
  return { inherit, prepareAside, clear, reset };
}
