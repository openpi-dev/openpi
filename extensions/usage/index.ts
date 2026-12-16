import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { parseUsageArgs } from "./args.ts";
import type { UsageCache } from "./cache.ts";
import type { ProviderUsageReport } from "./types.ts";

export { parseUsageArgs };

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const moduleRequire =
  typeof require === "function" && typeof __filename === "string"
    ? require
    : createRequire(import.meta.url);
const requireLocal = (relPath: string) =>
  moduleRequire(path.resolve(MODULE_DIR, relPath));

let cachedCommandModule: typeof import("./command.ts") | undefined;
const getCommandModule = () =>
  (cachedCommandModule ??= requireLocal(
    "./command.ts",
  ) as typeof import("./command.ts"));

let cachedCacheModule: typeof import("./cache.ts") | undefined;
const getCacheModule = () =>
  (cachedCacheModule ??= requireLocal(
    "./cache.ts",
  ) as typeof import("./cache.ts"));

export async function collectUsageReports(options: {
  modelRegistry: Pick<
    ExtensionCommandContext["modelRegistry"],
    "getProviderAuth"
  >;
  cache: UsageCache;
  refresh?: boolean;
  signal?: AbortSignal;
}): Promise<ProviderUsageReport[]> {
  return getCommandModule().collectUsageReports(options);
}

export default function usage(pi: ExtensionAPI) {
  let cache: UsageCache | undefined;
  pi.registerCommand("usage", {
    description:
      "Show provider subscription quota snapshots (not session token usage)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const { UsageCache: UsageCacheCtor } = getCacheModule();
      cache ??= new UsageCacheCtor();
      await getCommandModule().runUsageCommand(cache, args, ctx);
    },
  });
}
