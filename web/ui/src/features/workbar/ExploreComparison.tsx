import { useEffect, useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import type {
  WebSubagentActivity,
  WebSubagentDetail,
} from "../../../../../extensions/shared/web-observer-registry.ts";
import type { WebClient } from "../../protocol/client.ts";

interface Props {
  sessionId: string;
  sessionPath: string;
  client: WebClient;
  items: WebSubagentActivity[];
  inspect: (id: string) => void;
  stop: (id: string) => void;
  busy: boolean;
  bring?: (text: string) => void;
  invalidated: Record<string, number>;
  included: Record<string, number>;
  include: (key: string, value?: number) => void;
}

function PathCard({
  sessionId,
  sessionPath,
  verify,
  client,
  item,
  inspect,
  stop,
  busy,
  included,
  invalidated,
  include,
}: Omit<Props, "items"> & {
  item: WebSubagentActivity;
  verify: (key: string, detail?: WebSubagentDetail) => void;
}) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<WebSubagentDetail>();
  const [error, setError] = useState(false);
  const { id, generation, status, explorationGroup: group } = item;
  const key = pathKey(item);
  useEffect(() => {
    if (status === "running") return;
    const controller = new AbortController();
    client
      .subagentDetail(sessionId, id, controller.signal, sessionPath, true)
      .then((response) => {
        if (controller.signal.aborted) return;
        const result = response.detail;
        if (
          response.sessionId !== sessionId ||
          response.sessionPath !== sessionPath ||
          result.kind !== "subagents" ||
          result.origin !== "btw" ||
          result.executionUncertain ||
          result.id !== id ||
          result.generation !== generation ||
          result.status !== status ||
          result.explorationGroup?.groupId !== group?.groupId ||
          result.explorationGroup?.index !== group?.index ||
          result.forkEntryId !== item.forkEntryId
        ) {
          setError(true);
          return;
        }
        setDetail(result);
        verify(key, result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => {
      controller.abort();
      verify(key);
    };
  }, [
    sessionId,
    sessionPath,
    client,
    id,
    generation,
    status,
    group?.groupId,
    group?.index,
    item.forkEntryId,
    verify,
    key,
  ]);
  if (!group) return null;
  const letter = "ABC"[group.index];
  const state = t(
    `subagentState_${item.executionUncertain ? "unknown" : item.outcome === "interrupted" ? "interrupted" : status}`,
  );
  const spend = detail?.spend;
  const text = detail?.finalText;

  return (
    <article>
      <strong>
        {letter} · {id} · {state}
      </strong>
      <div>{group.angle}</div>
      {detail && (
        <small>
          {spend ? t("exploreSpend", { ...spend }) : t("exploreSpendUnknown")}
        </small>
      )}
      {error && <p role="alert">{t("inspectionUnavailable")}</p>}
      {detail?.finalTextTruncated && (
        <small>{t("sourceFeedbackTruncated")}</small>
      )}
      {text && <pre>{text}</pre>}
      {detail?.errorText && <p>{detail.errorText}</p>}
      <div className="explore-actions">
        <button type="button" onClick={() => inspect(id)}>
          {t("exploreInspect")}
        </button>
        {status === "running" && (
          <button type="button" disabled={busy} onClick={() => stop(id)}>
            {t("stop")}
          </button>
        )}
        <label>
          <input
            type="checkbox"
            checked={!!generation && included[id] === generation}
            disabled={
              !text ||
              !generation ||
              item.executionUncertain ||
              invalidated[id] === generation
            }
            onChange={(event) =>
              include(id, event.target.checked ? generation : undefined)
            }
          />
          {t("exploreInclude")}
        </label>
      </div>
    </article>
  );
}

function pathKey(item: WebSubagentActivity) {
  return JSON.stringify([
    item.explorationGroup?.groupId,
    item.id,
    item.generation,
  ]);
}

function quote(value: string) {
  return value
    .split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((line) => "> " + line)
    .join("\n");
}

export function ExploreComparison(props: Props) {
  const [verified, setVerified] = useState<Record<string, WebSubagentDetail>>(
    {},
  );
  const verify = useCallback(
    (key: string, detail?: WebSubagentDetail) =>
      setVerified((current) => {
        const next = { ...current };
        if (detail) next[key] = detail;
        else delete next[key];
        return next;
      }),
    [],
  );
  const { t } = useTranslation();
  const groups = new Map<string, WebSubagentActivity[]>();
  for (const item of props.items) {
    const id = item.explorationGroup?.groupId;
    if (id) groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  return Array.from(groups, ([id, paths]) => {
    paths.sort((a, b) => a.explorationGroup!.index - b.explorationGroup!.index);
    const first = paths[0]!;
    const topic = first.explorationGroup!.topic;
    const selected = paths.filter(
      (item) =>
        item.generation &&
        item.generation !== props.invalidated[item.id] &&
        item.generation === props.included[item.id],
    );
    const ready =
      selected.length > 0 &&
      selected.every(
        (item) =>
          item.status !== "running" &&
          !item.executionUncertain &&
          verified[pathKey(item)]?.finalText,
      );
    const bring = () => {
      if (!ready) return;
      const references = selected.map((item) => {
        const detail = verified[pathKey(item)]!;
        const group = detail.explorationGroup!;
        const state = t(
          `subagentState_${detail.outcome === "interrupted" ? "interrupted" : detail.status}`,
        );
        const label = t("explorePath", {
          letter: "ABC"[group.index],
          id: item.id,
          generation: item.generation,
          state,
        });
        return quote(
          `[${label}]\n${group.angle ?? ""}\n${detail.finalTextTruncated ? t("sourceFeedbackTruncated") + "\n" : ""}${detail.finalText}`,
        );
      });
      props.bring?.(
        [t("exploreReference"), quote(topic), ...references].join("\n\n"),
      );
    };
    return (
      <section className="explore-group" key={id}>
        <h4>
          {t("explore")} · {topic}
        </h4>
        <small>
          {t("exploreBoundary", {
            tokens: first.inheritedContextTokens,
            anchor: first.forkEntryId,
          })}
        </small>
        <div className="explore-grid">
          {paths.map((item) => (
            <PathCard
              {...props}
              verify={verify}
              key={pathKey(item) + item.status}
              item={item}
            />
          ))}
        </div>
        <button type="button" disabled={!props.bring || !ready} onClick={bring}>
          {t("exploreBring")} ({selected.length})
        </button>
      </section>
    );
  });
}
