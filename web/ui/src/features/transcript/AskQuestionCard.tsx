import { useTranslation } from "react-i18next";
import {
  evidenceRecord,
  evidenceText,
  toolArguments,
} from "../../../../protocol/evidence.ts";
import type {
  WebLiveMessage,
  WebMessagePart,
} from "../../../../protocol/types.ts";

interface AskQuestionItem {
  id: string;
  question: string;
}

interface ParsedAnswer {
  id: string;
  value?: string;
  note?: string;
  rephrase?: boolean;
}

type ToolCallPart = Extract<WebMessagePart, { type: "toolCall" }>;

function readQuestions(
  call: ToolCallPart | undefined,
  details: Record<string, unknown>,
): AskQuestionItem[] {
  if (call) {
    const args = toolArguments(call);
    if (Array.isArray(args.questions)) {
      const parsed: AskQuestionItem[] = [];
      for (const item of args.questions) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const id = typeof row.id === "string" ? row.id : "";
        const question =
          typeof row.question === "string" && row.question.trim()
            ? row.question
            : typeof row.header === "string" && row.header.trim()
              ? row.header
              : id;
        if (question) parsed.push({ id: id || question, question });
      }
      if (parsed.length > 0) return parsed;
    }
  }
  if (Array.isArray(details.questions)) {
    return details.questions
      .filter((id): id is string => typeof id === "string" && id.trim() !== "")
      .map((id) => ({ id, question: id }));
  }
  return [];
}

function readDetailsAnswers(details: Record<string, unknown>): ParsedAnswer[] {
  if (!Array.isArray(details.answers)) return [];
  const parsed: ParsedAnswer[] = [];
  for (const item of details.answers) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id : "";
    if (!id) continue;
    if (row.rephrase === true) {
      parsed.push({ id, rephrase: true });
      continue;
    }
    const value =
      typeof row.custom === "string"
        ? row.custom
        : typeof row.selected === "string"
          ? row.selected
          : undefined;
    const note = typeof row.note === "string" ? row.note : undefined;
    parsed.push({ id, value, note });
  }
  return parsed;
}

function parseContentAnswers(content: string): {
  answers: ParsedAnswer[];
  fallbackSummary?: string;
} {
  const trimmed = content.trim();
  if (!/^User answered:/iu.test(trimmed)) return { answers: [] };
  const body = trimmed.replace(/^User answered:\s*/iu, "");
  const answers: ParsedAnswer[] = [];
  for (const line of body.split(/\r?\n/u)) {
    const match = /^-\s+([^:]+):\s*(.+)$/u.exec(line.trim());
    if (!match) continue;
    const id = match[1]!.trim();
    const rest = match[2]!.trim();
    if (rest === "[rephrase or split this question]") {
      answers.push({ id, rephrase: true });
      continue;
    }
    const noteMatch = /^(.*?)\s+—\s+note:\s+(.+)$/u.exec(rest);
    if (noteMatch) {
      answers.push({
        id,
        value: noteMatch[1]!.trim(),
        note: noteMatch[2]!.trim(),
      });
    } else {
      answers.push({ id, value: rest });
    }
  }
  if (answers.length === 0 && body) {
    return { answers: [], fallbackSummary: body };
  }
  return { answers };
}

export function AskQuestionCard({
  call,
  result,
}: {
  call?: ToolCallPart;
  result: WebLiveMessage;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const details = evidenceRecord(result.details);
  const questions = readQuestions(call, details);
  const detailAnswers = readDetailsAnswers(details);
  const contentParsed = parseContentAnswers(result.content);
  const answers =
    detailAnswers.length > 0 ? detailAnswers : contentParsed.answers;
  const answerById = new Map(answers.map((answer) => [answer.id, answer]));
  const rawText = evidenceText(result.content).text.trim();

  const isAnswered =
    answers.length > 0 || Boolean(contentParsed.fallbackSummary);
  const isDismissed =
    !isAnswered &&
    (/dismissed the questions/iu.test(rawText) ||
      (details.cancelled === true &&
        !/^Cancelled\b|^Aborted\b/iu.test(rawText)));
  const isExpired = !isAnswered && /expired without an answer/iu.test(rawText);
  const isNoUi = !isAnswered && /No interactive UI/iu.test(rawText);
  const isCancelled =
    !isAnswered &&
    !isDismissed &&
    !isExpired &&
    !isNoUi &&
    (result.isError === true ||
      details.cancelled === true ||
      /^Cancelled\b|^Aborted\b/iu.test(rawText));

  const skippedLabel = isZh ? "已跳过" : "Skipped";
  const verdict = result.forkSnapshotToolResult
    ? t("toolSnapshotMissingResult")
    : result.outputUnavailable
      ? t("toolNestedOutputMissing")
      : isCancelled
        ? isZh
          ? "已取消提问，未提交答案"
          : "Cancelled without answering"
        : isDismissed
          ? t("questionState_dismissed")
          : isExpired
            ? t("questionState_expired")
            : isNoUi
              ? rawText
              : rawText || t("questionState_dismissed");

  const resolvedQuestions: AskQuestionItem[] =
    questions.length > 0
      ? questions
      : answers.map((answer) => ({ id: answer.id, question: answer.id }));

  return (
    <div
      className={`dsh-ask-card${isAnswered ? "" : " is-unanswered"}`}
      data-ask-state={
        isAnswered
          ? "answered"
          : isCancelled
            ? "cancelled"
            : isDismissed
              ? "skipped"
              : "unanswered"
      }
    >
      {isAnswered ? (
        resolvedQuestions.length > 0 ? (
          <dl className="dsh-ask-list">
            {resolvedQuestions.map((question) => {
              const answer = answerById.get(question.id);
              const lines = [
                answer?.rephrase ? t("questionRephrase") : answer?.value,
              ].filter((line): line is string => Boolean(line));
              return (
                <div className="dsh-ask-item" key={question.id}>
                  <dt className="dsh-ask-question">{question.question}</dt>
                  <dd className="dsh-ask-answer">
                    {lines.length === 0 ? (
                      <span className="dsh-ask-skipped">{skippedLabel}</span>
                    ) : (
                      lines.map((line, index) => (
                        <span
                          className="dsh-ask-answer-line"
                          key={`${question.id}-${String(index)}`}
                        >
                          {line}
                        </span>
                      ))
                    )}
                    {answer?.note && (
                      <span className="dsh-ask-answer-note">{answer.note}</span>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
        ) : (
          <dl className="dsh-ask-list">
            <div className="dsh-ask-item">
              <dt className="dsh-ask-question">
                {isZh ? "用户回答" : "User answered"}
              </dt>
              <dd className="dsh-ask-answer">
                <span className="dsh-ask-answer-line">
                  {contentParsed.fallbackSummary}
                </span>
              </dd>
            </div>
          </dl>
        )
      ) : (
        <div className="dsh-ask-unanswered">
          <p className="dsh-ask-verdict">{verdict}</p>
          {resolvedQuestions.length > 0 && (
            <ul className="dsh-ask-question-list">
              {resolvedQuestions.map((question) => (
                <li className="dsh-ask-unanswered-question" key={question.id}>
                  {question.question}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <details className="dsh-ask-evidence">
        <summary>{t("toolRawEvidence")}</summary>
        {call?.arguments ? (
          <>
            <p>
              <strong>{t("toolCallArguments")}</strong>
            </p>
            <pre>{evidenceText(call.arguments).text}</pre>
          </>
        ) : null}
        <p>
          <strong>{t("toolCallOutput")}</strong>
        </p>
        <pre>
          {result.outputUnavailable
            ? t("toolNestedOutputMissing")
            : evidenceText(result.content).text || t("noOutput")}
        </pre>
      </details>
    </div>
  );
}
