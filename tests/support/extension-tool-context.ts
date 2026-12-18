import { Type } from "typebox";
import type {
  ToolDefinition,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

/** Direct tool fixtures have no nested executor; unexpected nesting must fail. */
export function toolExecutionContext(context: ExtensionContext) {
  return {
    ...context,
    tools: [],
    async executeTool() {
      throw new Error("This fixture does not implement nested tool execution");
    },
  } satisfies ExtensionToolContext;
}

// Hook-only fixtures still need Pi's dispatch boundary before preparing writes.
export function prepareTestLoadout(
  definition: Pick<ToolDefinition, "prepareLoadout">,
) {
  const registered = ["read", "write", "edit", "codemode", "bash"].map(
    (name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      async execute() {
        throw new Error("Unexpected tool execution in hook fixture");
      },
    }),
  );
  definition.prepareLoadout?.({
    declared: registered,
    callable: registered,
    registered,
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  });
}
