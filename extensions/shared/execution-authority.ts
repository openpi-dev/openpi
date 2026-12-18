import { randomUUID } from "node:crypto";
import type { ToolLoadout } from "@earendil-works/pi-coding-agent";

type Mode = "open" | "read-only";
type EffectKind =
  | "parent_tool"
  | "nested_tool"
  | "child_write"
  | "trial"
  | "apply";
type Terminal = "completed" | "failed" | "cancelled";
type EffectState = "running" | "unknown" | Terminal;

export function createExecutionAuthority(legacy?: {
  generation: number;
  paused: boolean;
  unknown: number;
}) {
  let generation = legacy?.generation ?? 1;
  let paused = legacy?.paused ?? false;
  let planning = false;
  let controller = new AbortController();
  const mode = (): Mode => (paused || planning ? "read-only" : "open");
  const counts = {
    blocked: 0,
    running: 0,
    completed: 0,
    cancelled: 0,
    failed: 0,
    unknown: legacy?.unknown ?? 0,
  };
  const active = new Map<symbol, EffectState>();

  function advance() {
    const previous = controller;
    generation++;
    controller = new AbortController();
    revoked = mode() === "read-only" && !outstanding();
    previous.abort(new Error("Execution authority revoked"));
    publish();
  }
  function registerEffect(kind: EffectKind) {
    const id = Symbol(kind);
    active.set(id, "running");
    counts.running++;
    publish();
    return id;
  }
  function settleEffect(id: symbol, outcome: Terminal) {
    const state = active.get(id);
    if (!state) return;
    counts[state]--;
    counts[outcome]++;
    active.delete(id);
    publish();
  }
  function markUnknown(id: symbol) {
    if (active.get(id) !== "running") return;
    active.set(id, "unknown");
    counts.running--;
    counts.unknown++;
    publish();
  }
  const authorityId = randomUUID();
  let revision = 1;
  let revoked = false;
  let children = { writers: 0, readOnly: 0, unknown: 0, queued: 0 };
  const outstanding = () =>
    counts.running || counts.unknown || children.writers || children.unknown;
  function quiescence() {
    if (counts.unknown || children.unknown) return "unknown" as const;
    if (counts.running || children.writers) return "draining" as const;
    return revoked ? ("revoked" as const) : ("quiescent" as const);
  }
  function snapshot() {
    return Object.freeze({
      authorityId,
      revision,
      generation,
      paused,
      planning,
      mode: mode(),
      quiescence: quiescence(),
      counts: Object.freeze({ ...counts }),
      children: Object.freeze({ ...children }),
    });
  }
  const listeners = new Set<(state: ReturnType<typeof snapshot>) => void>();
  function publish() {
    revision++;
    if (outstanding()) revoked = false;
    for (const listener of [...listeners]) {
      try {
        listener(snapshot());
      } catch {
        /* observers never own authority */
      }
    }
  }
  function buildQuiescenceReceipt() {
    const state = quiescence();
    const lines = [
      `Writes ${mode()} · generation ${generation} · ${state}`,
      Object.entries(counts)
        .map(([key, value]) => `${key} ${value}`)
        .join(" · "),
      "Tracked executions only. OS descendants and external effects may survive. No rollback.",
    ];
    return { generation, mode: mode(), state, ...counts, lines };
  }
  function deny() {
    counts.blocked++;
    publish();
    return {
      block: true as const,
      reason: `Execution authority revoked or missing. Writes denied (generation ${generation}, ${mode()}).`,
    };
  }
  function captureAuthority() {
    const captured = generation;
    const signal = controller.signal;
    const isEffectAuthorized = () =>
      generation === captured && mode() === "open" && !signal.aborted;
    return Object.freeze({
      generation: captured,
      mode: mode(),
      signal,
      isEffectAuthorized,
      authorize() {
        if (!isEffectAuthorized()) throw new Error(deny().reason);
      },
      registerEffect,
      settleEffect,
      markUnknown,
      deny,
    });
  }
  const effects = new Map<string, symbol>();
  const calls = new Map<string, ReturnType<typeof captureAuthority>>();
  let turn: ReturnType<typeof captureAuthority> | undefined;
  return {
    snapshot,
    subscribe(listener: (state: ReturnType<typeof snapshot>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    updateChildren(next: typeof children) {
      if (
        children.writers === next.writers &&
        children.readOnly === next.readOnly &&
        children.unknown === next.unknown &&
        children.queued === next.queued
      )
        return;
      children = { ...next };
      publish();
    },
    captureAuthority,
    registerEffect,
    settleEffect,
    markUnknown,
    buildQuiescenceReceipt,
    deny,
    advance,
    reload() {
      advance();
      // The outgoing extension host may never deliver tool_execution_end.
      for (const id of active.keys()) markUnknown(id);
    },
    get pendingEffectCount() {
      return active.size;
    },
    get paused() {
      return paused;
    },
    get generation() {
      return generation;
    },
    get mode() {
      return mode();
    },
    pauseWrites() {
      paused = true;
      advance();
      return buildQuiescenceReceipt();
    },
    resumeWrites() {
      paused = false;
      advance();
      return buildQuiescenceReceipt();
    },
    setPlanning(value: boolean) {
      if (planning === value) return;
      planning = value;
      advance();
    },
    startTurn() {
      turn ??= captureAuthority();
    },
    endTurn() {
      turn = undefined;
    },
    bindCall(id: string, parent?: string) {
      const token =
        parent === undefined ? (turn ?? captureAuthority()) : calls.get(parent);
      if (token) calls.set(id, token);
      return token;
    },
    trackCall(id: string, kind: EffectKind) {
      effects.set(id, registerEffect(kind));
    },
    unknownCall(id: string) {
      const effect = effects.get(id);
      if (effect) {
        markUnknown(effect);
        // No reconciliation handle survives this call. Keep only the count.
        active.delete(effect);
      }
      effects.delete(id);
    },
    endCall(id: string, outcome: Terminal) {
      calls.delete(id);
      const effect = effects.get(id);
      if (effect) settleEffect(effect, outcome);
      effects.delete(id);
    },
    isControlled(id: string) {
      return effects.has(id);
    },
    forCall(id: string) {
      const token = calls.get(id);
      if (!token) throw new Error(deny().reason);
      return token;
    },
  };
}

export type ExecutionAuthority = ReturnType<
  SessionAuthority["captureAuthority"]
>;
export type SessionAuthority = ReturnType<typeof createExecutionAuthority>;

// Pi gives each extension its own API facade. Resolve against its Session's
// synchronous bus, including when the lazy subagent module loads mid-turn.
export const AUTHORITY_CHANNEL = "openpi:execution-authority";
export function sessionAuthority(events: {
  emit(channel: string, data: unknown): void;
}) {
  let result: SessionAuthority | undefined;
  events.emit?.(AUTHORITY_CHANNEL, (authority: SessionAuthority) => {
    result = authority;
  });
  return result;
}

// Pi shares the registered AgentTool objects between parallel dispatch and
// ctx.executeTool. Wrap each registry incarnation once, before Pi copies any
// declarations for presentation. Never resolve a fresh grant at dispatch.
export function createDispatchGuard(
  resolve: () => SessionAuthority,
  observational: (name: string, params: Record<string, unknown>) => boolean,
  nativeCodeMode: (name: string) => boolean,
) {
  const wrapped = new WeakSet<object>();
  return ({ registered }: ToolLoadout) => {
    for (const tool of registered) {
      if (wrapped.has(tool)) continue;
      const execute = tool.execute;
      tool.execute = async (id, params, signal, ...rest) => {
        const session = resolve();
        const controlled = session.isControlled(id);
        if (
          controlled ||
          !observational(tool.name, params as Record<string, unknown>)
        ) {
          const token = session.forCall(id);
          token.authorize();
          // A script needs a live grant to start. Once admitted, Pi owns
          // sandbox cancellation and each nested effect gets its own signal.
          if (controlled || !nativeCodeMode(tool.name)) {
            signal = signal
              ? AbortSignal.any([signal, token.signal])
              : token.signal;
          }
          signal?.throwIfAborted();
        }
        return execute.call(tool, id, params, signal, ...rest);
      };
      wrapped.add(tool);
    }
    return undefined;
  };
}

export const LOADOUT_CHANNEL = "openpi:execution-loadout";

export function createAuthorityResolver(
  events: Parameters<typeof sessionAuthority>[0],
) {
  let required = false;
  return {
    observe() {
      if (sessionAuthority(events)) required = true;
    },
    requireProvider() {
      required = true;
    },
    resolve() {
      const provider = sessionAuthority(events);
      if (provider) required = true;
      else if (required)
        throw new Error("Session execution authority unavailable.");
      return provider;
    },
  };
}
