export const USAGE_HELP =
  "Usage: /usage [--refresh|-f] [--redact|-r] [--json|-j]";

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
