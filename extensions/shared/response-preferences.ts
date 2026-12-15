import type { MyPiSetupConfig } from "./setup-config.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface ResponsePreferencesModel {
  readonly api?: string;
  readonly id?: string;
  readonly reasoning?: boolean;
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
) {
  if (
    !model ||
    (model.api !== "openai-responses" &&
      model.api !== "openai-codex-responses") ||
    !isRecord(payload) ||
    payload.model !== model.id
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
    model.reasoning &&
    isRecord(payload.reasoning)
  ) {
    const reasoning = { ...payload.reasoning };
    if (reasoningSummary === "none") delete reasoning.summary;
    else reasoning.summary = reasoningSummary;
    result = { ...result, reasoning };
  }
  return result === payload ? undefined : result;
}
