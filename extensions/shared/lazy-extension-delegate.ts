import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type AnyFn = (...args: unknown[]) => unknown;

export interface CapturedExtensionRegistrations {
  readonly tools: Map<
    string,
    {
      execute?: AnyFn;
      renderCall?: AnyFn;
      renderResult?: AnyFn;
    }
  >;
  readonly commands: Map<string, { handler?: AnyFn }>;
  readonly renderers: Map<string, AnyFn>;
  readonly hooks: Map<string, AnyFn[]>;
  readonly eventListeners: Map<string, AnyFn[]>;
}

/**
 * Wraps a real `ExtensionAPI` so a lazily loaded `runtime.ts` can register its
 * tools, commands, message renderers, lifecycle hooks, and event listeners
 * against a captured table instead of re-registering them with Pi, while all
 * live Pi methods (`appendEntry`, `sendMessage`, `getActiveTools`, etc.) pass
 * directly through to the real `pi`.
 */
export function createLazyExtensionDelegate(pi: ExtensionAPI): {
  readonly delegatePi: ExtensionAPI;
  readonly captured: CapturedExtensionRegistrations;
  invokeHooks: (eventName: string, ...args: unknown[]) => unknown;
  invokeHooksAsync: (eventName: string, ...args: unknown[]) => Promise<unknown>;
  emitChannel: (channel: string, data: unknown) => void;
} {
  const captured: CapturedExtensionRegistrations = {
    tools: new Map(),
    commands: new Map(),
    renderers: new Map(),
    hooks: new Map(),
    eventListeners: new Map(),
  };

  const realEvents = pi.events;
  const delegateEvents = realEvents
    ? new Proxy(realEvents, {
        get(target, prop, receiver) {
          if (prop === "on") {
            return (channel: string, listener: AnyFn) => {
              const list = captured.eventListeners.get(channel) ?? [];
              list.push(listener);
              captured.eventListeners.set(channel, list);
              return () => {
                const current = captured.eventListeners.get(channel);
                if (!current) return;
                const idx = current.indexOf(listener);
                if (idx >= 0) current.splice(idx, 1);
              };
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : realEvents;

  const delegatePi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "events") return delegateEvents;
      if (prop === "registerTool") {
        return (tool: {
          name: string;
          execute?: AnyFn;
          renderCall?: AnyFn;
          renderResult?: AnyFn;
        }) => {
          captured.tools.set(tool.name, tool);
        };
      }
      if (prop === "registerCommand") {
        return (name: string, cmd: { handler?: AnyFn }) => {
          captured.commands.set(name, cmd);
        };
      }
      if (prop === "registerMessageRenderer") {
        return (type: string, renderer: AnyFn) => {
          captured.renderers.set(type, renderer);
        };
      }
      if (prop === "registerEntryRenderer") {
        return (type: string, renderer: AnyFn) => {
          captured.renderers.set(`entry:${type}`, renderer);
        };
      }
      if (prop === "on") {
        return (eventName: string, handler: AnyFn) => {
          const list = captured.hooks.get(eventName) ?? [];
          list.push(handler);
          captured.hooks.set(eventName, list);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const invokeHooks = (eventName: string, ...args: unknown[]) => {
    let last: unknown;
    for (const handler of captured.hooks.get(eventName) ?? []) {
      const res = handler(...args);
      if (res !== undefined) last = res;
    }
    return last;
  };

  const invokeHooksAsync = async (eventName: string, ...args: unknown[]) => {
    let last: unknown;
    for (const handler of captured.hooks.get(eventName) ?? []) {
      const res = await handler(...args);
      if (res !== undefined) last = res;
    }
    return last;
  };

  const emitChannel = (channel: string, data: unknown) => {
    for (const listener of [...(captured.eventListeners.get(channel) ?? [])]) {
      listener(data);
    }
  };

  return { delegatePi, captured, invokeHooks, invokeHooksAsync, emitChannel };
}
