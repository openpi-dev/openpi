import { sanitizeTerminalText } from "../shared/terminal-text.ts";

interface AskUserAnswer {
  readonly id: string;
  readonly selected?: string;
  readonly note?: string;
  readonly custom?: string;
  readonly rephrase?: true;
}

function safeSingleLine(value: string) {
  return sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
}

/** Model-facing schema descriptions for structured user questions. */
export const ASK_USER_PARAMETER_DESCRIPTIONS = {
  header: "Short header (<=12 chars)",
  optionLabel: 'Label; put recommended first with "(Recommended)"',
  optionDescription: "1-sentence impact or tradeoff",
  optionPreview: "Optional narrow literal snippet if useful",
  options: "2-5 mutually exclusive choices (UI adds Other)",
};

export const ASK_USER_TOOL_DESCRIPTION =
  "Ask 1-3 independent multiple-choice questions for reviewed answers (prefer 1; dismissal gives no answer).";

export const ASK_USER_PROMPT_SNIPPET = "Ask 1-3 structured user questions";

export const ASK_USER_PROMPT_GUIDELINES = [
  'Only for genuine ambiguity that materially changes the result. Never use it to ask whether to continue. Put your recommendation first, suffixed with "(Recommended)". For review findings needing disposition, ask one question per independent finding. A blank free-form answer must be rephrased or split, never treated as consent.',
];

export function buildAskUserResultMessage(
  outcome:
    | { kind: "no-ui" }
    | { kind: "cancelled" }
    | { kind: "dismissed" }
    | { kind: "answered"; answers: readonly AskUserAnswer[] },
) {
  switch (outcome.kind) {
    case "no-ui":
      return "No interactive UI is available, so the questions could not be shown. Ask the user in plain text instead.";
    case "cancelled":
      return "Cancelled";
    case "dismissed":
      return "User dismissed the questions without answering. Do not assume answers; proceed accordingly or ask differently.";
    case "answered":
      return `User answered:\n${outcome.answers
        .map((answer) => {
          const id = safeSingleLine(answer.id);
          const value = answer.rephrase
            ? "[rephrase or split this question]"
            : safeSingleLine(
                answer.custom ?? answer.selected ?? "(unanswered)",
              );
          const note = answer.note
            ? ` — note: ${safeSingleLine(answer.note)}`
            : "";
          return `- ${id}: ${value}${note}`;
        })
        .join("\n")}`;
  }
}
