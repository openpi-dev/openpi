import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  captureUndoAuthority,
  readExecutionControl,
} from "../../extensions/shared/execution-control.ts";
import type {
  TurnUndoRequest,
  TurnUndoResult,
  UndoReason,
  UndoOutcome,
  UndoFile,
  UndoRefusal,
} from "../protocol/turn-undo.ts";
import {
  hashBytes,
  type ConditionalOperation,
  type ConditionalUndoPublisher,
  type Observe,
  type Observed,
} from "./turn-undo-fs.ts";
import type { UndoJournal, UndoMutation } from "./turn-undo-journal.ts";
import { mergeUndo, preservedChanges } from "./turn-undo-merge.ts";

export function planUndo(
  records: UndoMutation[],
  current: Map<string, Observed | UndoReason>,
) {
  const files: UndoFile[] = [],
    refused: UndoRefusal[] = [],
    operations: ConditionalOperation[] = [];
  let comparisons = 0;
  for (const path of new Set(records.map((record) => record.path))) {
    const selected = records
      .filter((r) => r.path === path)
      .sort((a, b) => b.mutationSeq - a.mutationSeq);
    const mutationSeq = selected[0]!.mutationSeq;
    if (
      !selected.every((r) => "before" in r) ||
      selected.some((r) => r.applied)
    ) {
      for (const r of selected) {
        if (!("reason" in r) && !r.applied) continue;
        refused.push({
          path: path || undefined,
          mutationSeq: r.mutationSeq,
          reason: "reason" in r ? r.reason : "already_applied",
        });
      }
      continue;
    }
    const image = current.get(path) ?? "unavailable";
    if (typeof image === "string") {
      refused.push({ path, mutationSeq, reason: image });
      continue;
    }
    let bytes: Buffer | null = image.bytes;
    const currentHash = hashBytes(bytes);
    const oldest = selected.at(-1)!;
    if (
      selected.some((r, i) => {
        const earlier = selected[i + 1];
        return (
          earlier &&
          (r.beforeHash !== earlier.afterHash ||
            r.beforeStamp !== earlier.afterStamp)
        );
      }) ||
      (selected[0]!.afterStamp &&
        !oldest.before &&
        image.identity.split("/").at(-1) !== selected[0]!.afterStamp)
    ) {
      refused.push({ path, mutationSeq, reason: "concurrent_change" });
      continue;
    }
    let failure: UndoRefusal | undefined;
    for (const record of selected) {
      const key = { path, mutationSeq: record.mutationSeq };
      if (
        !bytes ||
        hashBytes(record.after) !== record.afterHash ||
        (record.before ? hashBytes(record.before) : "absent") !==
          record.beforeHash
      ) {
        failure = { ...key, reason: "unavailable" };
        break;
      }
      if (hashBytes(bytes) === record.afterHash) {
        bytes = record.before;
        continue;
      }
      if (!record.before) {
        failure = { ...key, reason: "created_file_modified" };
        break;
      }
      if (++comparisons > 16) {
        failure = { ...key, reason: "work_limit" };
        break;
      }
      const result = mergeUndo(record.after, bytes, record.before);
      if ("reason" in result) {
        failure = { ...key, ...result };
        break;
      }
      bytes = result.bytes;
    }
    if (failure) {
      refused.push(failure);
      continue;
    }
    if (bytes?.equals(image.bytes)) continue;
    const preservedHunks =
      bytes && oldest.before ? preservedChanges(oldest.before, bytes) : 0;
    if (preservedHunks === undefined) {
      refused.push({ path, mutationSeq, reason: "work_limit" });
      continue;
    }
    files.push({
      path,
      mutationSeq,
      currentHash,
      resultHash: bytes ? hashBytes(bytes) : null,
      preservedHunks,
      action: !bytes ? "delete" : preservedHunks ? "merge" : "restore",
    });
    operations.push({
      path,
      identity: image.identity,
      currentHash,
      bytes,
      creationIdentity:
        !bytes && selected[0]!.afterStamp ? image.identity : undefined,
    });
  }
  return { files, refused, operations: refused.length ? [] : operations };
}

export function createTurnUndo(
  journal: UndoJournal,
  observe: Observe,
  publisher?: ConditionalUndoPublisher,
) {
  const previews = new Map<
    string,
    {
      binding: string;
      expires: number;
      authorityId: string;
      generation: number;
      selection: string;
      revision: number;
    }
  >();
  journal.onClear = () => previews.clear();
  async function run(
    request: TurnUndoRequest,
    owner: object,
    branch: string,
    guard: () => UndoReason | undefined,
    invalidate: (paths: string[]) => void,
  ): Promise<TurnUndoResult> {
    const { mode, sessionId, sessionPath, promptEntryId, path, mutationSeq } =
      request;
    for (const [key, plan] of previews)
      if (
        plan.expires <= performance.now() ||
        plan.revision !== journal.revision
      )
        previews.delete(key);
    const preview =
      mode === "apply" ? previews.get(request.previewId) : undefined;
    if (mode === "apply") previews.delete(request.previewId);
    const fail = (
      reason: UndoReason,
      files: UndoFile[] = [],
      refused: UndoRefusal[] = [{ reason }],
    ): TurnUndoResult => ({
      mode,
      ok: false,
      canApply: false,
      reason,
      files,
      refused,
    });
    if (mode === "apply" && (!preview || preview.expires <= performance.now()))
      return fail("stale_preview");
    const blocked = guard();
    if (blocked) return fail(blocked);
    const state = readExecutionControl(owner);
    const authority = captureUndoAuthority(owner);
    if (state?.counts.unknown) return fail("busy");
    if (!state || !authority?.current()) return fail("authority_revoked");
    const revision = journal.revision;
    const opaque = journal.opaqueGeneration;
    const selection = JSON.stringify([
      sessionId,
      sessionPath,
      promptEntryId,
      path,
      mutationSeq,
      branch,
    ]);
    if (preview) {
      if (
        preview.authorityId !== state.authorityId ||
        preview.generation !== state.generation
      )
        return fail("authority_revoked");
      if (preview.selection !== selection || preview.revision !== revision)
        return fail("stale_preview");
    }
    function check(running = 0): UndoReason | undefined {
      const reason = guard();
      if (reason) return reason;
      const now = readExecutionControl(owner);
      if (
        !now ||
        !authority?.current() ||
        now.authorityId !== state?.authorityId ||
        now.generation !== state?.generation
      )
        return "authority_revoked";
      if (
        now.counts.running !== running ||
        now.counts.unknown ||
        now.children.writers ||
        now.children.unknown ||
        now.children.queued
      )
        return "busy";
      if (
        opaque !== journal.opaqueGeneration ||
        revision !== journal.revision ||
        (preview && preview.expires <= performance.now())
      )
        return "stale_preview";
    }
    const initial = check();
    if (initial) return fail(initial);
    const records = journal.select(request);
    if (typeof records === "string") return fail(records);
    const current = new Map<string, Observed | UndoReason>();
    // Never read a target for which the selection lacks a usable inverse.
    const blockedPaths = new Set(
      records.filter((r) => "reason" in r || r.applied).map((r) => r.path),
    );
    for (const record of records) {
      const { path } = record;
      if (current.has(path) || blockedPaths.has(path)) continue;
      if ("reason" in record) continue;
      const created = records.some(
        (r) => r.path === path && "before" in r && !r.before,
      );
      const image = await observe(
        path,
        record.afterStamp,
        created,
        () => !check(),
      );
      const revoked = check();
      if (revoked) return fail(revoked);
      if (
        mode === "apply" &&
        typeof image !== "string" &&
        request.expectedCurrentHashes[path] !== hashBytes(image.bytes)
      )
        return fail(
          "concurrent_change",
          [],
          [{ path, reason: "concurrent_change" }],
        );
      current.set(path, image);
    }
    const { files, operations, refused } = planUndo(records, current);
    const changed = check();
    if (changed) return fail(changed);
    if (refused.length) return fail(refused[0]!.reason, [], refused);
    if (!files.length) return fail("unchanged");
    if (files.length > 1 && !publisher?.batch)
      return fail("atomic_batch_unavailable");
    if (!publisher) return fail("atomic_cas_unavailable");
    const binding = JSON.stringify([files, operations.map((o) => o.identity)]);
    if (mode === "preview") {
      const previewId = randomUUID();
      if (previews.size >= 4) previews.delete(previews.keys().next().value!);
      previews.set(previewId, {
        selection,
        revision,
        authorityId: state.authorityId,
        generation: state.generation,
        binding,
        expires: performance.now() + 30000,
      });
      return { mode, ok: true, canApply: true, previewId, files, refused };
    }
    if (
      preview?.binding !== binding ||
      Object.keys(request.expectedCurrentHashes).length !== files.length ||
      files.some((f) => request.expectedCurrentHashes[f.path] !== f.currentHash)
    )
      return fail("concurrent_change");
    const { grant } = authority;
    const effect = grant.registerEffect("apply");
    const denied = check(1);
    if (denied) {
      grant.settleEffect(effect, "cancelled");
      return fail(denied);
    }
    let publication: Awaited<ReturnType<ConditionalUndoPublisher["apply"]>>;
    try {
      publication = await publisher.apply(operations, () => !check(1));
    } catch {
      publication = "unknown";
    }
    const outcome =
      typeof publication === "string" ? publication : publication.outcome;
    const uncertain = outcome === "unknown" || outcome === "rollback_refused";
    if (uncertain) {
      authority.pauseWrites();
      grant.markUnknown(effect);
    }
    for (const file of files) {
      let status: UndoOutcome =
        typeof publication === "string"
          ? publication
          : (publication.targets.get(file.path) ?? "unknown");
      if (status === "unknown") {
        const image = await observe(file.path).catch(
          () => "unsafe_path" as const,
        );
        const hash =
          image === "missing"
            ? null
            : typeof image === "string"
              ? undefined
              : hashBytes(image.bytes);
        if (hash === file.currentHash) status = "unchanged";
        else if (hash === file.resultHash) status = "completed";
      }
      file.outcome = status === "completed" ? "confirmed" : status;
      for (const record of records) {
        if ("reason" in record || record.path !== file.path) continue;
        if (status === "completed") record.applied = true;
        if (
          status === "rolled_back" &&
          record.mutationSeq === file.mutationSeq &&
          typeof publication !== "string"
        ) {
          // Only a verified rollback can transfer continuity to a new inode.
          const restored = publication.restored.get(file.path);
          if (restored)
            record.afterStamp = restored.slice(restored.lastIndexOf("/") + 1);
        }
        if (status === "unknown" || status === "rollback_refused")
          record.unresolved = true;
      }
    }
    if (uncertain || outcome === "completed" || outcome === "rolled_back") {
      journal.revision++;
      previews.clear();
      try {
        invalidate(files.map((f) => f.path));
      } catch {
        if (!uncertain) {
          authority.pauseWrites();
          grant.markUnknown(effect);
        }
        return fail("unknown", files);
      }
    }
    if (outcome !== "completed") {
      if (!uncertain)
        grant.settleEffect(
          effect,
          outcome === "authority_revoked" ? "cancelled" : "failed",
        );
      return fail(outcome, files);
    }
    grant.settleEffect(effect, "completed");
    return { mode, ok: true, canApply: false, files, refused };
  }
  return {
    run,
    get revision() {
      return journal.revision;
    },
    clear() {
      journal.clear();
      previews.clear();
    },
  };
}
