import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  SUBAGENT_ROLE_NAMES,
  type SubagentRoleModel,
  type SubagentRoleName,
} from "./subagent-roles.ts";

export const MODEL_PALETTE_MAX_BYTES = 4096;
export const MODEL_PALETTE_DEFAULT_LIMIT = 24;
export const MODEL_PALETTE_MAX_LIMIT = 40;

export interface PaletteModelRates {
  readonly in: number;
  readonly out: number;
  readonly cacheRead: number;
}

export interface PaletteModelItem {
  readonly model: string;
  readonly levels: readonly ModelThinkingLevel[];
  readonly context: number;
  readonly maxOutput: number;
  readonly rates: PaletteModelRates | "unverified-or-virtual";
}

export interface PaletteRoleAssignment {
  readonly model: string | "inherit";
  readonly available: boolean;
}

export interface ModelPaletteSnapshot {
  readonly current: {
    readonly model: string | "none";
    readonly thinkingLevel: string;
  };
  readonly roles: Record<SubagentRoleName, PaletteRoleAssignment>;
  readonly offset: number;
  readonly total: number;
  readonly nextOffset?: number;
  readonly models: readonly PaletteModelItem[];
}

export interface BuildModelPaletteOptions {
  readonly availableModels: readonly Model<Api>[];
  readonly currentModel?: { readonly provider: string; readonly id: string };
  readonly currentThinkingLevel?: string;
  readonly roleModels?: Partial<Record<SubagentRoleName, SubagentRoleModel>>;
  readonly offset?: number;
  readonly limit?: number;
}

function roundRate(value: number) {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function projectRates(
  model: Model<Api>,
): PaletteModelRates | "unverified-or-virtual" {
  const cost = model.cost;
  if (!cost) return "unverified-or-virtual";
  const input = roundRate(cost.input);
  const output = roundRate(cost.output);
  const cacheRead = roundRate(cost.cacheRead);
  const cacheWrite = roundRate(cost.cacheWrite);
  if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
    return "unverified-or-virtual";
  }
  return { in: input, out: output, cacheRead };
}

function compareStrings(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Projects a credential-free, bounded compute palette from live available models.
 * Never exposes provider headers, baseUrl, auth state, or raw Model instances.
 */
export function buildModelPalette(
  options: BuildModelPaletteOptions,
): ModelPaletteSnapshot {
  const activeProvider = options.currentModel?.provider;
  const deduped = new Map<string, Model<Api>>();
  for (const candidate of options.availableModels) {
    if (!candidate?.provider || !candidate?.id) continue;
    const key = `${candidate.provider}/${candidate.id}`;
    if (!deduped.has(key)) deduped.set(key, candidate);
  }

  const ordered = [...deduped.values()].sort((left, right) => {
    const leftActive = left.provider === activeProvider ? 0 : 1;
    const rightActive = right.provider === activeProvider ? 0 : 1;
    if (leftActive !== rightActive) return leftActive - rightActive;
    const byProvider = compareStrings(left.provider, right.provider);
    if (byProvider !== 0) return byProvider;
    return compareStrings(left.id, right.id);
  });

  const allProjected: PaletteModelItem[] = ordered.map((model) => ({
    model: `${model.provider}/${model.id}`,
    levels: getSupportedThinkingLevels(model),
    context: Number.isFinite(model.contextWindow) ? model.contextWindow : 0,
    maxOutput: Number.isFinite(model.maxTokens) ? model.maxTokens : 0,
    rates: projectRates(model),
  }));

  const availableKeys = new Set(allProjected.map((item) => item.model));
  const currentKey = options.currentModel
    ? `${options.currentModel.provider}/${options.currentModel.id}`
    : "none";

  const roles = {} as Record<SubagentRoleName, PaletteRoleAssignment>;
  for (const role of SUBAGENT_ROLE_NAMES) {
    const configured = options.roleModels?.[role];
    if (!configured) {
      roles[role] = {
        model: "inherit",
        available: currentKey !== "none" && availableKeys.has(currentKey),
      };
    } else {
      const key = `${configured.provider}/${configured.model}`;
      roles[role] = {
        model: key,
        available: availableKeys.has(key),
      };
    }
  }

  const rawOffset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(rawOffset) ||
    rawOffset < 0 ||
    (rawOffset > 0 && rawOffset >= allProjected.length)
  ) {
    throw new Error(
      `Invalid model palette offset ${rawOffset} (available models: ${allProjected.length}).`,
    );
  }
  const requestedLimit = Math.min(
    MODEL_PALETTE_MAX_LIMIT,
    Math.max(1, Math.trunc(options.limit ?? MODEL_PALETTE_DEFAULT_LIMIT)),
  );

  let end = Math.min(allProjected.length, rawOffset + requestedLimit);
  let snapshot: ModelPaletteSnapshot = {
    current: {
      model: currentKey,
      thinkingLevel: options.currentThinkingLevel ?? "off",
    },
    roles,
    offset: rawOffset,
    total: allProjected.length,
    ...(end < allProjected.length ? { nextOffset: end } : {}),
    models: allProjected.slice(rawOffset, end),
  };

  while (
    end > rawOffset + 1 &&
    Buffer.byteLength(formatModelPalette(snapshot), "utf8") >
      MODEL_PALETTE_MAX_BYTES
  ) {
    end -= 1;
    snapshot = {
      ...snapshot,
      nextOffset: end,
      models: allProjected.slice(rawOffset, end),
    };
  }

  return snapshot;
}

function formatCompactWindow(tokens: number) {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

export function formatModelPalette(snapshot: ModelPaletteSnapshot) {
  const roleParts = SUBAGENT_ROLE_NAMES.map((role) => {
    const entry = snapshot.roles[role];
    if (entry.model === "inherit") return `${role}=inherit`;
    return `${role}=${entry.model}${entry.available ? "" : " (unavailable)"}`;
  });
  const lines = [
    `Active parent: ${snapshot.current.model} (thinking=${snapshot.current.thinkingLevel})`,
    `Role defaults: ${roleParts.join(", ")}`,
    `Available models (${snapshot.models.length} of ${snapshot.total}, offset=${snapshot.offset}):`,
  ];

  if (snapshot.models.length === 0) {
    lines.push("  (none)");
  } else {
    for (const item of snapshot.models) {
      const rateText =
        item.rates === "unverified-or-virtual"
          ? "$unverified/virtual"
          : `$${item.rates.in}/$${item.rates.out} per 1M (cache $${item.rates.cacheRead})`;
      lines.push(
        `  - ${item.model} | levels=[${item.levels.join(",")}] | ctx=${formatCompactWindow(item.context)} out=${formatCompactWindow(item.maxOutput)} | ${rateText}`,
      );
    }
  }

  if (snapshot.nextOffset !== undefined) {
    lines.push(
      `More models available: call agent({ op: "check", view: "models", offset: ${snapshot.nextOffset} }).`,
    );
  }
  return lines.join("\n");
}
