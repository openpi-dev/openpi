import { fauxProvider } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  createSyntheticSourceInfo,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
export function fixture(cwd = process.cwd()) {
  const hooks = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const channels = new Map<string, (state: unknown) => void>();
  const tools = new Map<
    string,
    { execute: (...args: unknown[]) => Promise<unknown> }
  >();
  const commands = new Map<
    string,
    { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
  >();
  const active = ["read", "bash", "edit", "write", "agent"];
  const sessionManager = SessionManager.inMemory(cwd);
  const question = { role: "user" as const, content: "stable", timestamp: 0 };
  sessionManager.appendMessage({ ...question });
  const model = {
    ...fauxProvider({
      models: [{ id: "fixture", contextWindow: 32000 }],
    }).getModel(),
    api: "openai-codex-responses",
  };
  const state = { trusted: true, tokens: 500 };
  const notices: string[] = [];
  const sent: unknown[] = [];
  const aside = Promise.withResolvers<void>();
  const sources = active.map((name) => ({
    name,
    sourceInfo: createSyntheticSourceInfo(`builtin:${name}`, {
      source: "builtin",
    }),
  }));
  const pi = {
    events: {
      emit() {},
      on: (name: string, handler: (value: unknown) => void) => {
        const previous = channels.get(name);
        channels.set(name, (value) => {
          previous?.(value);
          handler(value);
        });
      },
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, [...(hooks.get(name) ?? []), handler]);
    },
    registerTool(tool: {
      name: string;
      execute: (...args: unknown[]) => Promise<unknown>;
    }) {
      tools.set(tool.name, tool);
    },
    registerCommand(
      name: string,
      command: {
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      },
    ) {
      commands.set(name, command);
    },
    registerMessageRenderer() {},
    registerEntryRenderer() {},
    appendEntry(type: string, data: unknown) {
      sessionManager.appendCustomEntry(type, data);
      if (type === "btw-result") aside.resolve();
    },
    sendMessage: (message: unknown) => sent.push(message),
    getThinkingLevel: () => "off",
    getActiveTools: () => active,
    getAllTools: () => sources,
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd,
    sessionManager,
    model,
    modelRegistry: { find: () => model },
    isProjectTrusted: () => state.trusted,
    getContextUsage: () => ({
      tokens: state.tokens,
      contextWindow: model.contextWindow,
    }),
    mode: "tui",
    hasUI: true,
    ui: {
      notify: (msg: string) => notices.push(msg),
      setStatus() {},
      setWidget() {},
      getToolsExpanded: () => false,
      custom: async () => null,
    },
  } as unknown as ExtensionContext;
  const emit = async (name: string, event: unknown = {}) => {
    let messages;
    for (const handler of hooks.get(name) ?? []) {
      const result = await handler(event, ctx);
      if (result && typeof result === "object" && "messages" in result)
        messages = result.messages;
    }
    return messages;
  };
  const capture = () => emit("context_with_system", { messages: [question] });
  return {
    pi,
    ctx,
    emit,
    channels,
    sessionManager,
    sources,
    active,
    state,
    tools,
    commands,
    notices,
    sent,
    aside,
    capture,
    question,
  };
}
