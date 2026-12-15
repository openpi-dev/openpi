import { createRequire } from "node:module";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { UsageCache } from "./cache.ts";
import type { ProviderUsageReport } from "./types.ts";

const USAGE_HELP = "Usage: /usage [--refresh|-f] [--redact|-r] [--json|-j]";

const syncRequire =
  typeof require === "function" ? require : createRequire(import.meta.url);

let cachedCommandModule: typeof import("./command.ts") | undefined;
const getCommandModule = () =>
  (cachedCommandModule ??= syncRequire(
    "./command.ts",
  ) as typeof import("./command.ts"));

let cachedCacheModule: typeof import("./cache.ts") | undefined;
const getCacheModule = () =>
  (cachedCacheModule ??= syncRequire(
    "./cache.ts",
  ) as typeof import("./cache.ts"));

export function parseUsageArgs(args: string) {
  const tokens = args.split(/\s+/).filter(Boolean);
  const allowed = new Set([
    "-f",
    "--refresh",
    "-r",
    "--redact",
    "-j",
    "--json",
  ]);
  if (tokens.some((token) => !allowed.has(token))) throw new Error(USAGE_HELP);
  return {
    refresh: tokens.some((token) => token === "-f" || token === "--refresh"),
    redact: tokens.some((token) => token === "-r" || token === "--redact"),
    json: tokens.some((token) => token === "-j" || token === "--json"),
  };
}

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
