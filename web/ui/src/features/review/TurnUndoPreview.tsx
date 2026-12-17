import { useStore } from "zustand";
import { webStore } from "../../store/web-store.ts";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type {
  UndoSelection,
  TurnUndoResult,
} from "../../../../protocol/turn-undo.ts";
import { WebClient } from "../../protocol/client.ts";

export function TurnUndoPreview({ selection }: { selection: UndoSelection }) {
  return <UndoAction key={JSON.stringify(selection)} selection={selection} />;
}

function UndoAction({ selection }: { selection: UndoSelection }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [result, setResult] = useState<TurnUndoResult>();
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const revision = useStore(webStore, (state) => {
    const snapshot = state.snapshot;
    const a = snapshot?.runtime.executionAuthority;
    return JSON.stringify([
      snapshot?.currentSessionId,
      snapshot?.currentSessionPath,
      snapshot?.selectedSession?.id,
      snapshot?.selectedSession?.path,
      a?.authorityId,
      a?.generation,
      a?.revision,
      state.undoRevision,
    ]);
  });
  const [binding, bind] = useState<{ revision: string; expires: number }>();
  const [expired, expire] = useState(false);
  useEffect(() => {
    if (!binding) return;
    const timer = setTimeout(
      () => expire(true),
      Math.max(0, binding.expires - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [binding]);
  const stale = result?.canApply && (expired || binding?.revision !== revision);
  const label = t(selection.path ? "undoFile" : "undoTurn");
  async function request(apply: boolean) {
    if (busy) return;
    setBusy(true);
    if (!apply) {
      bind({ revision, expires: performance.now() + 30000 });
      expire(false);
      setResult(undefined);
      dialog.current?.showModal();
    }
    try {
      const client = new WebClient();
      if (apply) {
        if (
          stale ||
          !binding ||
          performance.now() >= binding.expires ||
          !result?.canApply ||
          !result.previewId ||
          result.refused.length
        )
          return;
        setResult(
          await client.turnUndo({
            ...selection,
            mode: "apply",
            previewId: result.previewId,
            expectedCurrentHashes: Object.fromEntries(
              result.files.map((f) => [f.path, f.currentHash]),
            ),
          }),
        );
      } else
        setResult(await client.turnUndo({ ...selection, mode: "preview" }));
    } catch {
      setResult({
        mode: apply ? "apply" : "preview",
        ok: false,
        canApply: false,
        files: [],
        refused: [{ reason: apply ? "unknown" : "unavailable" }],
      });
    } finally {
      setBusy(false);
    }
  }
  const applied = result?.ok && result.mode === "apply";
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="turn-undo"
        disabled={busy}
        onClick={() => void request(false)}
      >
        {label}
      </button>
      {createPortal(
        <dialog
          className="turn-undo-dialog"
          ref={dialog}
          aria-label={label}
          onCancel={(event) => {
            event.stopPropagation();
            if (busy) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              event.preventDefault();
              if (!busy) dialog.current?.close();
            }
          }}
          onClose={() => {
            bind(undefined);
            trigger.current?.focus();
          }}
        >
          <strong>{label}</strong>
          <p>{t("undoBoundary")}</p>
          <div aria-live="polite">
            {stale && !busy && <p role="alert">{t("undo_stale_preview")}</p>}
            {busy && <p>{t("undoBusy")}</p>}
            {applied && <p>{t("undoApplied")}</p>}
            {result?.files.map((file) => (
              <p key={file.path}>
                <bdi>{file.path}</bdi> ·{" "}
                {t(`undo_${file.outcome ?? file.action}`, {
                  count: file.preservedHunks,
                })}
              </p>
            ))}
            {result?.refused.map((r) => (
              <p key={JSON.stringify(r)} role="alert">
                {r.path && (
                  <>
                    <bdi>{r.path}</bdi> ·{" "}
                  </>
                )}
                {t(`undo_${r.reason}`)}
                {r.mutationSeq && ` · #${r.mutationSeq}`}
                {(["base", "current", "inverse"] as const).map((key) => {
                  const range = r[key];
                  return (
                    range && (
                      <span key={key}>
                        {" "}
                        · {t(`undo_${key}`)}{" "}
                        {range.start === range.end
                          ? t("undoAnchor", { line: range.start + 1 })
                          : `${range.start + 1}–${range.end}`}
                      </span>
                    )
                  );
                })}
              </p>
            ))}
          </div>
          <footer>
            <button
              type="button"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              {t(applied ? "undoClose" : "undoCancel")}
            </button>
            {!applied && (
              <button
                type="button"
                disabled={
                  busy ||
                  stale ||
                  !result?.ok ||
                  !result.canApply ||
                  !result.previewId ||
                  !!result.refused.length
                }
                onClick={() => void request(true)}
              >
                {t("undoConfirm")}
              </button>
            )}
          </footer>
        </dialog>,
        document.body,
      )}
    </>
  );
}
