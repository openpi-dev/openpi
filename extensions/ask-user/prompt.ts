import type { AskUserAnswer, AskUserInput } from "./index.ts";
import { sanitizeTerminalText } from "../shared/terminal-text.ts";
import { isCompactPreview, literalQuestionText } from "./limits.ts";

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
  "For ambiguous product behavior, use the smallest example that distinguishes the choices: put the shared input in the question and each candidate output in its option preview.",
];

export function buildAskUserResultMessage(
  outcome:
    | { kind: "no-ui" }
    | { kind: "cancelled" }
    | { kind: "dismissed" }
    | {
        kind: "answered";
        answers: readonly AskUserAnswer[];
        questions: AskUserInput["questions"];
      },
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
          const summary = `- ${id}: ${value}${note}`;
          if (
            answer.custom !== undefined ||
            answer.rephrase ||
            !answer.selected?.trim()
          )
            return summary;
          const question = outcome.questions.find((q) => q.id === answer.id);
          if (!question) return summary;
          const preview = question.options.find(
            (o) => o.label === answer.selected,
          )?.preview;
          if (!preview) return summary;
          const literal = literalQuestionText(preview);
          if (!literal.trim()) return summary;
          // Only inline examples are shown in full without a separate disclosure.
          const attribution = isCompactPreview(preview)
            ? "Confirmed example (candidate behavior)"
            : "Selected option preview (candidate behavior; full preview may not have been expanded)";
          const data = JSON.stringify({
            question: literalQuestionText(question.question),
            preview: literal,
          });
          return `${summary}\n  ${attribution}: ${data}`;
        })
        .join("\n")}`;
  }
}
