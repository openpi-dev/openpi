// Adapted from pi-agent-extensions (MIT); see THIRD_PARTY_NOTICES.md.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function sessionsExtension(pi: ExtensionAPI) {
  pi.registerCommand("sessions", {
    description: "Pick a session from the current project",
    handler: async (args, ctx) => {
      const { runSessionsCommand } = await import("./command.ts");
      await runSessionsCommand(args, ctx);
    },
  });
}
