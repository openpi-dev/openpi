import type { MyPiSetupConfig } from "./setup-config.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ResponsePreferencesModel {
  readonly api?: string;
  readonly provider?: string;
  readonly id?: string;
  readonly reasoning?: boolean;
}

export interface ResponsePreferencesModelRegistry {
  find?(
    provider: string,
    modelId: string,
  ): ResponsePreferencesModel | undefined;
  getAll?(): readonly ResponsePreferencesModel[];
}

function resolveEffectiveModel(
  payload: Record<string, unknown>,
  model: ResponsePreferencesModel | undefined,
  modelRegistry: ResponsePreferencesModelRegistry | undefined,
) {
  if (!model) return undefined;
  if (model.api !== "pi-virtual") return model;
  if (!modelRegistry || typeof payload.model !== "string") return undefined;
  if (typeof model.provider === "string" && modelRegistry.find) {
    const sameProvider = modelRegistry.find(model.provider, payload.model);
    if (sameProvider && sameProvider.api !== "pi-virtual") {
      return sameProvider;
    }
  }
  if (modelRegistry.getAll) {
    const matches = modelRegistry
      .getAll()
      .filter(
        (candidate) =>
          candidate.id === payload.model && candidate.api !== "pi-virtual",
      );
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}

/**
 * Applies user-configured OpenAI Responses / Codex Responses preferences
 * (`verbosity` and `reasoningSummary`) to a provider request payload.
 * Preserves Pi's native payload untouched when both preferences are `"default"`.
 */
export function applyResponsePreferencesToPayload(
  payload: unknown,
  model: ResponsePreferencesModel | undefined,
  response: MyPiSetupConfig["response"],
  modelRegistry?: ResponsePreferencesModelRegistry,
) {
  if (!isRecord(payload)) return undefined;
  const effectiveModel = resolveEffectiveModel(payload, model, modelRegistry);
  if (
    !effectiveModel ||
    (effectiveModel.api !== "openai-responses" &&
      effectiveModel.api !== "openai-codex-responses") ||
    payload.model !== effectiveModel.id
  ) {
    return undefined;
  }
  const { verbosity, reasoningSummary } = response;
  let result = payload;
  if (verbosity !== "default") {
    result = {
      ...result,
      text: {
        ...(isRecord(payload.text) ? payload.text : {}),
        verbosity,
      },
    };
  }
  if (
    reasoningSummary !== "default" &&
    effectiveModel.reasoning &&
    isRecord(payload.reasoning)
  ) {
    const reasoning = { ...payload.reasoning };
    if (reasoningSummary === "none") delete reasoning.summary;
    else reasoning.summary = reasoningSummary;
    result = { ...result, reasoning };
  }
  return result === payload ? undefined : result;
}
