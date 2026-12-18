import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import {
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  CircleX,
  Clock3,
  CornerDownRight,
  Cpu,
  FileText,
  Folder,
  FolderOpen,
  ImagePlus,
  ListChecks,
  LoaderCircle,
  Minimize2,
  Plus,
  Square,
  Target,
  X,
} from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  WEB_PROMPT_FILE_MAX_COUNT,
  WEB_PROMPT_FILE_MAX_TOTAL_BYTES,
} from "../../../../protocol/prompt-files.ts";
import {
  formatSourceReference,
  sourceReferenceTokens,
} from "../../../../protocol/session-sources.ts";
import {
  WEB_PROMPT_IMAGE_MAX_COUNT,
  WEB_PROMPT_IMAGE_MAX_TOTAL_BYTES,
  WEB_PROMPT_MAX_TEXT_LENGTH,
  type WebCommandSummary,
  type WebPromptDelivery,
  type WebPromptIdentity,
  type WebSnapshot,
} from "../../../../protocol/types.ts";
import {
  compactSummary,
  sessionTitle,
  workspaceName,
} from "../../lib/format.ts";
import { isControlledSession } from "../../lib/session-control.ts";
import { WebClient } from "../../protocol/client.ts";
import type {
  PlanImplementationApproval,
  PromptAdmissionResolution,
  WebStoreActions,
  WebStoreState,
} from "../../store/web-store.ts";
import { ActivityBar } from "../activity/ActivityBar.tsx";
import type { DiffLineReference } from "../review/DiffCodePreview.tsx";
import {
  type PlanTextReference,
  REVIEW_REFERENCE_TEXT_LIMIT,
} from "../review/review-reference.ts";
import { ComposerActionMenu } from "./ComposerActionMenu.tsx";
import {
  type ClaimedCommand,
  ComposerEditor,
  type ComposerEditorHandle,
} from "./ComposerEditor.tsx";
import type { ComposerDraft } from "./composer-drafts.ts";
import { DraftFilePreview } from "./DraftFilePreview.tsx";
import { DraftImagePreview } from "./DraftImagePreview.tsx";
import { FileReferenceDialog } from "./FileReferenceDialog.tsx";
import { type StagedPromptFile, stagePromptFile } from "./file-attachments.ts";
import {
  type StagedPromptImage,
  sniffPromptImageMime,
  stagePromptImage,
} from "./image-attachments.ts";
import {
  type MentionItem,
  MentionMenu,
  mentionListId,
  mentionOptionId,
} from "./MentionMenu.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import {
  historyKeyApplies,
  idlePromptHistory,
  isBrowsing,
  promptHistory,
  stepPromptHistory,
} from "./prompt-history.ts";
import {
  filterWebCommands,
  SlashCommandMenu,
  slashCommandListId,
  slashCommandOptionId,
} from "./SlashCommandMenu.tsx";

interface ComposerProps {
  executionControl?: React.ReactNode;
  addSourcesRequest?: {
    sessionId: string;
    path: string;
    revision: number;
    exploration?: string;
    feedback?: DiffLineReference | PlanTextReference;
  };
  planSelectionPending?: boolean;
  workspaceDraft?: boolean;
  draftModel?: WebStoreState["draftModel"];
  createdSession?: WebStoreState["createdSession"];
  modelSelectionPending?: boolean;
  modelSearch?: WebStoreState["modelSearch"];
  thinkingPendingLevel: WebStoreState["thinkingPendingLevel"];
  onInspect?: () => void;
  onWorkspaceFiles?: () => void;
  onPreviewFile?: (reference: string) => void;
  onOpenProviders?: () => void;
  onCommandAction?: (
    action: NonNullable<WebCommandSummary["action"]>,
  ) => boolean;
  onInspectSubagent?: (id?: string) => void;
  activityObserved?: boolean;
  snapshot: WebSnapshot | null;
  selectedPath?: string | null;
  selectedWorkspace: string | null;
  sessionSwitching: boolean;
  promptAdmissionPending: boolean;
  promptAdmissionRecovery?: WebStoreState["promptAdmissionRecovery"];
  promptAdmissionResolution?: WebStoreState["promptAdmissionResolution"];
  restoredPromptDraft?: WebStoreState["restoredPromptDraft"];
  liveRunning: boolean;
  landing: boolean;
  actions: WebStoreActions;
  activeTurn: WebStoreState["activeTurn"];
  turnCancellationPending: boolean;
  turnTerminalStatus: string | null;
  pendingFollowUpsReceipt: number | null;
  promptQueueEvidence?: WebStoreState["promptQueueEvidence"];
  pendingSteeringReceipt?: number | null;
  commandDiscovery?: WebStoreState["commandDiscovery"];
  accessory?: ReactNode;
  footerDock?: ReactNode;
}

function mentionSearch(query: string) {
  const slash = query.lastIndexOf("/");
  const root = { directory: ".", term: query };
  if (slash < 1) return root;
  try {
    const directory = decodeURIComponent(query.slice(0, slash));
    if (
      directory.includes("\\") ||
      directory.split("/").some((part) => !part || part === "..")
    )
      return root;
    return { directory, term: query.slice(slash + 1) };
  } catch {
    return root;
  }
}

function workspaceDraftOwner(workspacePath: string | null) {
  return {
    key: JSON.stringify(["workspace", workspacePath]),
    kind: "workspace" as const,
    workspacePath,
  };
}

function sessionDraftOwner(
  session: Pick<
    NonNullable<WebSnapshot["selectedSession"]>,
    "id" | "path" | "cwd"
  >,
) {
  return {
    key: JSON.stringify(["session", session.id, session.path]),
    kind: "session" as const,
    workspacePath: session.cwd,
    sessionId: session.id,
    sessionPath: session.path,
  };
}

type DraftOwner =
  | ReturnType<typeof workspaceDraftOwner>
  | ReturnType<typeof sessionDraftOwner>;

interface DraftSubmission {
  owner: DraftOwner;
  draft: ComposerDraft;
  pending: boolean;
  content: string;
}

function matchesDraftSubmission(
  submission: DraftSubmission | undefined,
  evidence: PromptAdmissionResolution,
): submission is DraftSubmission {
  const images = evidence.images ?? [];
  return (
    submission?.content.trim() === evidence.content &&
    submission.draft.images.length === images.length &&
    submission.draft.images.every(
      (image, index) =>
        image.data === images[index]?.data &&
        image.mimeType === images[index]?.mimeType &&
        image.name === images[index]?.name,
    )
  );
}

export function Composer(props: ComposerProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.resolvedLanguage ?? i18n.language ?? "en")
    .toLowerCase()
    .startsWith("zh");
  const selected = props.snapshot?.selectedSession;
  const selectedPath =
    props.selectedPath === undefined
      ? (selected?.path ?? null)
      : props.selectedPath;
  const sessionPath = selected?.path === selectedPath ? selected.path : null;
  const canonicalOwner =
    !props.workspaceDraft && !props.sessionSwitching && selected && sessionPath
      ? sessionDraftOwner(selected)
      : null;
  const [draftMemory] = useState(props.actions.getComposerDraftMemory);
  const draftStorage = useSyncExternalStore(
    draftMemory.subscribe,
    draftMemory.storageState,
  );
  const heldPrompts = useSyncExternalStore(
    draftMemory.subscribe,
    draftMemory.heldPrompts,
  );
  const draftOwner = useRef<DraftOwner>(
    canonicalOwner ?? workspaceDraftOwner(props.selectedWorkspace),
  );
  const nextOwner =
    props.workspaceDraft || (!selected && !props.snapshot?.currentSessionId)
      ? workspaceDraftOwner(props.selectedWorkspace)
      : (canonicalOwner ?? draftOwner.current);
  const [draft, setDraft] = useState<ComposerDraft>(() =>
    draftMemory.read(draftOwner.current.key),
  );
  const currentDraft = useRef(draft);
  currentDraft.current = draft;
  const { prompt, images, files = [], caret: cursor } = draft;
  const promptLength = prompt.trim().length;
  const promptTooLong = promptLength > WEB_PROMPT_MAX_TEXT_LENGTH;
  const renderedOwnerKey = nextOwner.key;
  const submissions = useRef(new Map<string, DraftSubmission>());
  const recoveryRevision = useRef<{
    commandId: string;
    key: string;
    revision: number;
  } | null>(null);
  const restoreCaret = useRef(false);
  const modelSearch =
    props.modelSearch ??
    ({
      query: "",
      status: "idle",
      models: [],
      totalMatches: 0,
      matchesOmitted: 0,
      error: null,
    } satisfies WebStoreState["modelSearch"]);
  const [composerFocused, setComposerFocused] = useState(false);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [activeCommand, setActiveCommand] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [activeMention, setActiveMention] = useState(0);
  const mentionRequestSeq = useRef(0);
  const [mentionResult, setMentionResult] = useState<{
    sessionPath: string;
    query: string;
    seq: number;
    status: "idle" | "loading" | "ready" | "error";
    files: Array<{ name: string; path: string; isDirectory: boolean }>;
  }>({
    sessionPath: "",
    query: "",
    seq: 0,
    status: "idle",
    files: [],
  });
  const [fileReferenceOpen, setFileReferenceOpen] = useState(false);
  const [actionMenu, setActionMenu] = useState<"main" | "files" | null>(null);
  const [sessionActionOwner, setSessionActionOwner] = useState<string | null>(
    null,
  );
  const [modelOpenRequest, setModelOpenRequest] = useState(0);
  const client = useMemo(() => new WebClient(), []);
  const [recoverablePrompts, setRecoverablePrompts] = useState<
    ReturnType<typeof draftMemory.heldPrompts>
  >([]);
  const [restoringHeldPrompt, setRestoringHeldPrompt] = useState(false);
  const contextTrigger = useRef<HTMLButtonElement>(null);
  const menuOwner = useRef(renderedOwnerKey);
  useEffect(() => {
    if (menuOwner.current === renderedOwnerKey) return;
    menuOwner.current = renderedOwnerKey;
    setActionMenu(null);
  }, [renderedOwnerKey]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const workspacePickerDismissedAt = useRef(0);
  useEffect(() => {
    if (!props.landing) setWorkspacePickerOpen(false);
  }, [props.landing]);
  const [expandedQueuedMessage, setExpandedQueuedMessage] = useState<
    string | null
  >(null);
  const [expandedStatus, setExpandedStatus] = useState<{
    owner: string;
    panel: "activity" | "queue";
  } | null>(null);
  const statusPanel =
    expandedStatus?.owner === renderedOwnerKey ? expandedStatus.panel : null;
  const queueExpanded = statusPanel === "queue";
  const toggleStatus = (panel: "activity" | "queue") =>
    setExpandedStatus(
      statusPanel === panel ? null : { owner: renderedOwnerKey, panel },
    );
  const editorId = useId();
  const queueId = useId();
  const [deliveryOverride, setDeliveryOverride] = useState<{
    ownerKey: string;
    expectedTurnCommandId: string;
    mode: "followUp" | "steer";
  } | null>(null);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const attachmentShelf = useRef<HTMLDivElement>(null);
  const attachmentCountRef = useRef<{ owner: string; count: number } | null>(
    null,
  );
  const attachmentLayout = useRef<{
    owner: string;
    height: number;
    positions: Map<Element, { left: number; top: number }>;
    animations: Animation[];
  } | null>(null);
  const planImplementationApproval = useRef<PlanImplementationApproval | null>(
    null,
  );
  const imagePicker = useRef<HTMLInputElement>(null);
  const attachmentImport = useRef<{
    ownerKey: string;
    files: File[];
    staged: StagedPromptImage[];
    stagedFiles: StagedPromptFile[];
    controller: AbortController;
  } | null>(null);
  const restoreFileReferenceFocus = useRef(false);
  const fileReferenceTarget = useRef<{
    ownerKey: string;
    revision: number;
    start: number;
    end: number;
  } | null>(null);
  useEffect(() => {
    let mounted = true;
    void draftMemory.ready.then(() => {
      if (!mounted) return;
      const restored = draftMemory.read(draftOwner.current.key);
      currentDraft.current = restored;
      restoreCaret.current = true;
      setDraft(restored);
    });
    return () => {
      mounted = false;
    };
  }, [draftMemory]);
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all(
      heldPrompts.map(async (backup) => {
        if (
          props.promptQueueEvidence?.some(
            (identity) =>
              identity.state === "accepted" &&
              identity.commandId === backup.identity.commandId &&
              identity.sessionId === backup.identity.sessionId &&
              identity.sessionPath === backup.identity.sessionPath,
          )
        ) {
          draftMemory.clear(backup.key, backup.draft.revision);
          return [];
        }
        if (props.activityObserved === false) return [];
        try {
          const { state } = await client.promptAdmissionStatus(
            backup.identity,
            controller.signal,
          );
          if (controller.signal.aborted) return [];
          if (state === "accepted")
            draftMemory.clear(backup.key, backup.draft.revision);
          return state === "held" || state === "accepted" ? [] : [backup];
        } catch {
          return [];
        }
      }),
    ).then((available) => {
      if (!controller.signal.aborted) setRecoverablePrompts(available.flat());
    });
    return () => controller.abort();
  }, [
    client,
    draftMemory,
    heldPrompts,
    props.activityObserved,
    props.promptQueueEvidence,
  ]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (
        !attachmentImport.current &&
        !Array.from(submissions.current.values()).some(
          (entry) => entry.pending,
        ) &&
        !(
          draftMemory.storageState().status !== "saved" &&
          (draftMemory.hasContent() || draftMemory.hasUnsavedChanges())
        )
      )
        return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftMemory]);
  useLayoutEffect(() => {
    void prompt;
    void renderedOwnerKey;
    if (restoreCaret.current) {
      restoreCaret.current = false;
      editorRef.current?.setSelection(cursor, cursor);
    }
  }, [prompt, cursor, renderedOwnerKey]);
  useLayoutEffect(() => {
    void images;
    void files;
    const shelf = attachmentShelf.current;
    if (!shelf) return;
    const totalAttachments = images.length + files.length;
    const prevAttachmentOwner = attachmentCountRef.current?.owner;
    const prevAttachmentCount = attachmentCountRef.current?.count;
    attachmentCountRef.current = {
      owner: renderedOwnerKey,
      count: totalAttachments,
    };
    if (
      prevAttachmentOwner === renderedOwnerKey &&
      prevAttachmentCount !== undefined &&
      totalAttachments > prevAttachmentCount
    ) {
      shelf.scrollLeft = shelf.scrollWidth - shelf.clientWidth;
    }
    const previous = attachmentLayout.current;
    const fromHeight = shelf.getBoundingClientRect().height;
    // Sample in-flight offsets before cancelling, so another removal continues
    // from the currently visible position instead of replaying the first move.
    const offsets = new Map(
      Array.from(previous?.positions.keys() ?? []).map((card) => {
        const values = getComputedStyle(card)
          .translate.split(" ")
          .map(Number.parseFloat);
        return [card, { x: values[0] || 0, y: values[1] || 0 }] as const;
      }),
    );
    previous?.animations.forEach((animation) => {
      animation.cancel();
    });
    const shelfRect = shelf.getBoundingClientRect();
    const height = shelfRect.height;
    const positions = new Map(
      Array.from(shelf.querySelectorAll(".composer-attachment")).map((card) => {
        const rect = card.getBoundingClientRect();
        return [
          card,
          { left: rect.left - shelfRect.left, top: rect.top - shelfRect.top },
        ] as const;
      }),
    );
    const animations: Animation[] = [];
    attachmentLayout.current = {
      owner: renderedOwnerKey,
      height,
      positions,
      animations,
    };
    if (
      !shelf.animate ||
      previous?.owner !== renderedOwnerKey ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const options = { duration: 220, easing: "cubic-bezier(.16, 1, .3, 1)" };
    if (previous.height !== height)
      animations.push(
        shelf.animate(
          [
            {
              height: `${fromHeight === height ? previous.height : fromHeight}px`,
            },
            { height: `${height}px` },
          ],
          options,
        ),
      );
    for (const [card, rect] of positions) {
      const old = previous.positions.get(card);
      if (!old) continue;
      const offset = offsets.get(card);
      const x = old.left + (offset?.x ?? 0) - rect.left;
      const y = old.top + (offset?.y ?? 0) - rect.top;
      if (Math.abs(x) + Math.abs(y) > 1)
        animations.push(
          card.animate(
            [{ translate: `${x}px ${y}px` }, { translate: "0 0" }],
            options,
          ),
        );
    }
  }, [images, files, renderedOwnerKey]);
  useEffect(
    () => () =>
      attachmentLayout.current?.animations.forEach((animation) => {
        animation.cancel();
      }),
    [],
  );
  useEffect(() => {
    if (fileReferenceOpen || !restoreFileReferenceFocus.current) return;
    restoreFileReferenceFocus.current = false;
    const timer = window.setTimeout(() => {
      editorRef.current?.setSelection(cursor, cursor);
      editorRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [cursor, fileReferenceOpen]);
  const restoredRecoveryCommandId = useRef<string | null>(null);
  const commandMenuWasOpen = useRef(false);
  useLayoutEffect(() => {
    const previous = draftOwner.current;
    if (previous.key === nextOwner.key) return;
    planImplementationApproval.current = null;
    let nextDraft = draftMemory.read(nextOwner.key);
    let limit = false;
    const handoff =
      previous.kind === "workspace" &&
      nextOwner.kind === "session" &&
      previous.workspacePath === nextOwner.workspacePath &&
      props.createdSession?.sessionId === nextOwner.sessionId &&
      props.createdSession.sessionPath === nextOwner.sessionPath &&
      props.createdSession.workspacePath === nextOwner.workspacePath &&
      draftMemory.move(previous.key, nextOwner.key);
    if (handoff) {
      nextDraft = currentDraft.current;
      const importing = attachmentImport.current;
      if (importing?.ownerKey === previous.key)
        importing.ownerKey = nextOwner.key;
      const submission = submissions.current.get(previous.key);
      if (submission) {
        submissions.current.delete(previous.key);
        submission.owner = nextOwner;
        submissions.current.set(nextOwner.key, submission);
      }
    } else {
      // An explicit same-workspace creation may copy operator intent, not move
      // it out of the original Session or replace an existing workspace draft.
      if (
        previous.kind === "session" &&
        nextOwner.kind === "workspace" &&
        previous.workspacePath === nextOwner.workspacePath &&
        props.workspaceDraft &&
        props.sessionSwitching &&
        !nextDraft.prompt &&
        nextDraft.images.length === 0 &&
        !nextDraft.files?.length
      ) {
        const { prompt, images, files, caret, commandName } =
          currentDraft.current;
        const copied = draftMemory.edit(nextOwner.key, nextDraft, {
          prompt,
          commandName,
          images,
          files,
          caret,
        });
        if (copied) nextDraft = copied;
        else limit = true;
      }
      attachmentImport.current?.controller.abort();
      attachmentImport.current = null;
      setAttachmentBusy(false);
    }
    draftOwner.current = nextOwner;
    currentDraft.current = nextDraft;
    restoreCaret.current = true;
    restoreFileReferenceFocus.current = false;
    setDraft(nextDraft);
    setAttachmentError(limit ? t("draftLimit") : null);
    setCommandError(null);
    setDeliveryOverride(null);
    setDragActive(false);
    setFileReferenceOpen(false);
    setMenuDismissed(true);
  }, [
    draftMemory,
    nextOwner,
    props.workspaceDraft,
    props.sessionSwitching,
    props.createdSession,
    t,
  ]);
  useLayoutEffect(
    () => () => {
      attachmentImport.current?.controller.abort();
      attachmentImport.current = null;
    },
    [],
  );
  const updateDraft = useCallback(
    (
      patch: Partial<
        Pick<
          ComposerDraft,
          "prompt" | "commandName" | "images" | "files" | "caret"
        >
      >,
      ownerKey = renderedOwnerKey,
    ) => {
      if (draftOwner.current.key !== ownerKey) return false;
      const current = currentDraft.current;
      const next = draftMemory.edit(ownerKey, current, patch);
      if (!next) {
        setAttachmentError(t("draftLimit"));
        return false;
      }
      if (next.revision !== current.revision) {
        if (!submissions.current.get(ownerKey)?.pending)
          submissions.current.delete(ownerKey);
        setAttachmentError((error) =>
          error === t("draftLimit") ? null : error,
        );
      }
      if (
        patch.prompt !== undefined &&
        (!patch.prompt.trim() || patch.prompt.startsWith("/"))
      )
        planImplementationApproval.current = null;
      currentDraft.current = next;
      setDraft(next);
      return true;
    },
    [draftMemory, renderedOwnerKey, t],
  );
  useEffect(() => {
    const approval = planImplementationApproval.current;
    if (
      approval &&
      (props.workspaceDraft ||
        props.snapshot?.runtime.plan !== "ready" ||
        props.snapshot.runtime.planRevision !== approval.planRevision ||
        props.snapshot.currentSessionId !== approval.sessionId ||
        props.snapshot.selectedSession?.path !== approval.sessionPath ||
        selectedPath !== approval.sessionPath)
    )
      planImplementationApproval.current = null;
  }, [
    props.snapshot?.runtime.plan,
    props.snapshot?.runtime.planRevision,
    props.snapshot?.currentSessionId,
    props.snapshot?.selectedSession?.path,
    props.workspaceDraft,
    selectedPath,
  ]);
  const active = Boolean(
    !props.workspaceDraft &&
      selected?.id &&
      isControlledSession(props.snapshot, selected) &&
      selectedPath === selected.path,
  );
  const draftSession = Boolean(
    props.selectedWorkspace &&
      (props.workspaceDraft ||
        (!selected && !props.snapshot?.currentSessionId)),
  );
  const viewedSession = Boolean(
    !props.workspaceDraft && selected && selectedPath === selected.path,
  );
  const canCompose = viewedSession || draftSession;
  const historyItems = useMemo(
    () => promptHistory(selected?.entries ?? []),
    [selected?.entries],
  );
  const history = useRef({ owner: "", state: idlePromptHistory() });
  const historyLoad = useRef<AbortController | null>(null);
  useEffect(() => () => historyLoad.current?.abort(), []);
  /** Arrow-key prompt recall; true when the key was consumed. */
  const recallPrompt = (
    key: "ArrowUp" | "ArrowDown",
    selection: { start: number; end: number },
  ) => {
    if (!canCompose || !props.selectedWorkspace || !selected) return false;
    if (history.current.owner !== renderedOwnerKey) {
      historyLoad.current?.abort();
      historyLoad.current = null;
      history.current = { owner: renderedOwnerKey, state: idlePromptHistory() };
    }
    // Any edit ends browsing; the next Up starts again from the newest prompt.
    const browsing = isBrowsing(history.current.state, prompt);
    const state = browsing ? history.current.state : idlePromptHistory();
    if (!historyKeyApplies(key, prompt, selection, browsing)) return false;
    // Only history keys wait for a long prompt; caret movement never does.
    if (historyLoad.current) return true;
    const next = stepPromptHistory(state, key, historyItems.length);
    if (next === undefined) return browsing;
    const draft = state.draft ?? {
      prompt,
      caret: selection.start,
      commandName: currentDraft.current.commandName,
    };
    const owner = renderedOwnerKey;
    const place = (text: string, caret: number, commandName?: string) => {
      if (!updateDraft({ prompt: text, caret, commandName }, owner))
        return false;
      // A recalled "/command" must not reopen the command menu over history.
      setMenuDismissed(true);
      queueMicrotask(() => {
        if (draftOwner.current.key !== owner) return;
        editorRef.current?.setSelection(caret, caret);
      });
      return true;
    };
    if (next === -1) {
      if (place(draft.prompt, draft.caret, draft.commandName))
        history.current.state = idlePromptHistory();
      return true;
    }
    const item = historyItems[next]!;
    const apply = (text: string) => {
      if (place(text, key === "ArrowUp" ? 0 : text.length))
        history.current.state = { index: next, draft, applied: text };
    };
    if (!item.truncated) {
      apply(item.text);
      return true;
    }
    // The transcript only projects the start of a long prompt. Recall the
    // complete native text, or nothing, never the shortened preview.
    const controller = new AbortController();
    historyLoad.current = controller;
    const before = prompt;
    void (async () => {
      const chunks: string[] = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page = await client.sessionItem(
          selected.id,
          selected.path,
          item.entryId,
          cursor,
          controller.signal,
        );
        if (
          page.entryId !== item.entryId ||
          (page.nextCursor !== null && page.nextCursor <= cursor)
        )
          throw new Error("Prompt identity changed");
        chunks.push(page.text);
        cursor = page.nextCursor;
      }
      if (
        !controller.signal.aborted &&
        draftOwner.current.key === owner &&
        currentDraft.current.prompt === before
      )
        apply(chunks.join(""));
    })()
      .catch(() => {})
      .finally(() => {
        if (historyLoad.current === controller) historyLoad.current = null;
      });
    return true;
  };
  const compacting =
    active &&
    props.snapshot?.selectedExecution?.sessionId === selected?.id &&
    props.snapshot?.selectedExecution?.sessionPath === selected?.path &&
    props.snapshot?.selectedExecution?.compaction?.state === "running";
  const running =
    !props.workspaceDraft &&
    (active
      ? props.snapshot?.runtime.status === "running" || props.liveRunning
      : props.snapshot?.selectedExecution?.sessionId === selected?.id &&
        props.snapshot?.selectedExecution?.sessionPath === selected?.path &&
        props.snapshot?.selectedExecution?.status === "running");
  const canStop =
    active &&
    running &&
    Boolean(props.activeTurn ?? props.snapshot?.runtime.activeTurn);
  const activeTurn = props.activeTurn ?? props.snapshot?.runtime.activeTurn;
  const canSteer =
    active &&
    running &&
    !compacting &&
    !props.turnCancellationPending &&
    activeTurn?.sessionId === selected?.id &&
    Boolean(activeTurn?.commandId);
  const deliveryMode =
    deliveryOverride?.ownerKey === renderedOwnerKey &&
    deliveryOverride.expectedTurnCommandId === activeTurn?.commandId
      ? deliveryOverride.mode
      : (props.snapshot?.preferences.followUpBehavior ?? "followUp");
  const selectedSteering =
    canSteer && deliveryMode === "steer" && activeTurn ? activeTurn : null;
  const disabled =
    props.sessionSwitching ||
    Boolean(props.planSelectionPending) ||
    (!canCompose && Boolean(props.selectedWorkspace));
  const commandDiscovery = props.commandDiscovery ?? {
    sessionId: null,
    status: "idle" as const,
    commands: [],
    totalAvailable: 0,
    commandsOmitted: 0,
    error: null,
  };
  const isClaimableCommandName = (name: string) =>
    commandDiscovery.status === "ready" &&
    commandDiscovery.sessionId === selected?.id &&
    commandDiscovery.commands.some(
      (item) => item.name === name && item.availability === "available",
    );
  const leadingCommandMatch = /^\/([^\s/]+)\s/u.exec(prompt);
  const candidateName = draft.commandName ?? leadingCommandMatch?.[1];
  const leadingCommandName =
    candidateName && isClaimableCommandName(candidateName)
      ? candidateName
      : undefined;
  const leadingCommandMeta = leadingCommandName
    ? commandDiscovery.commands.find((item) => item.name === leadingCommandName)
    : undefined;
  const claimedCommand: ClaimedCommand | null = leadingCommandName
    ? {
        name: leadingCommandName,
        raw: `/${leadingCommandName}`,
        ghostHint:
          leadingCommandMeta?.argumentHint ||
          (leadingCommandName === "plan"
            ? isZh
              ? "描述要规划的任务…"
              : "Describe what to plan…"
            : leadingCommandMeta?.action
              ? isZh
                ? "按 Enter 打开面板"
                : "Press Enter to open panel"
              : leadingCommandMeta?.description || undefined),
      }
    : null;
  const slashStage =
    !claimedCommand && /^\/[^\s/]*$/u.test(prompt) && cursor > 0;
  const commandMenuOpen =
    composerFocused &&
    slashStage &&
    !menuDismissed &&
    canCompose &&
    !props.sessionSwitching;
  const commandSessionId = active ? selected?.id : null;
  const commandQuery = slashStage ? prompt.slice(1) : "";
  const filteredCommands = useMemo(
    () => filterWebCommands(commandDiscovery.commands, commandQuery),
    [commandQuery, commandDiscovery.commands],
  );
  const commandListVisible =
    commandMenuOpen &&
    !props.workspaceDraft &&
    commandDiscovery.status === "ready" &&
    filteredCommands.length > 0;
  const sessionPaths = useMemo(
    () =>
      new Set(
        (props.snapshot?.sessions ?? [])
          .map((item) => item.path)
          .filter(Boolean),
      ),
    [props.snapshot?.sessions],
  );

  const mentionMatch = useMemo(() => {
    if (
      !composerFocused ||
      commandMenuOpen ||
      mentionDismissed ||
      !canCompose ||
      props.sessionSwitching ||
      !props.selectedWorkspace
    ) {
      return null;
    }
    const bodyStart = claimedCommand ? claimedCommand.raw.length : 0;
    if (cursor <= bodyStart) return null;
    const beforeCaret = prompt.slice(bodyStart, cursor);
    const bodyTokens = sourceReferenceTokens(prompt.slice(bodyStart));
    if (
      bodyTokens.some(
        (token) =>
          cursor > bodyStart + token.start && cursor < bodyStart + token.end,
      )
    ) {
      return null;
    }
    const match = /(?:^|[\s\n])@([^\s@\n]*)$/u.exec(beforeCaret);
    if (!match) return null;
    const query = match[1] ?? "";
    const start = bodyStart + beforeCaret.length - query.length - 1;
    return { query, start, end: cursor };
  }, [
    composerFocused,
    commandMenuOpen,
    mentionDismissed,
    canCompose,
    props.sessionSwitching,
    props.selectedWorkspace,
    claimedCommand,
    cursor,
    prompt,
  ]);
  const mentionMenuOpen = mentionMatch !== null;
  const mentionQuery = mentionMatch?.query ?? "";
  const { directory: mentionDirectory, term: mentionTerm } =
    mentionSearch(mentionQuery);
  const mentionSessionId = active ? selected?.id : undefined;
  const mentionSessionPath = active ? selected?.path : undefined;

  useEffect(() => {
    const seq = ++mentionRequestSeq.current;
    if (!mentionMenuOpen || !mentionSessionId || !mentionSessionPath) {
      setMentionResult({
        sessionPath: "",
        query: "",
        seq,
        status: "idle",
        files: [],
      });
      return;
    }
    const controller = new AbortController();
    setMentionResult((prev) => ({
      sessionPath: mentionSessionPath,
      query: mentionQuery,
      seq,
      status: "loading",
      files:
        prev.sessionPath === mentionSessionPath && prev.status !== "error"
          ? prev.files
          : [],
    }));
    const timer = window.setTimeout(() => {
      void client
        .workspaceFiles(
          mentionSessionId,
          mentionSessionPath,
          mentionDirectory,
          mentionTerm,
          controller.signal,
        )
        .then((listing) => {
          // Suggestions consume one page. The file tree owns its own cursors.
          if (listing.nextCursor)
            void client
              .releaseFileListing(listing.nextCursor)
              .catch(() => undefined);
          if (controller.signal.aborted || mentionRequestSeq.current !== seq)
            return;
          setMentionResult({
            sessionPath: mentionSessionPath,
            query: mentionQuery,
            seq,
            status: "ready",
            files: listing.entries
              .filter(
                (entry) => entry.kind === "file" || entry.kind === "directory",
              )
              .slice(0, 12)
              .map((entry) => ({
                name: entry.name,
                path: entry.path,
                isDirectory: entry.kind === "directory",
              })),
          });
        })
        .catch(() => {
          if (controller.signal.aborted || mentionRequestSeq.current !== seq)
            return;
          setMentionResult({
            sessionPath: mentionSessionPath,
            query: mentionQuery,
            seq,
            status: "error",
            files: [],
          });
        });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    client,
    mentionMenuOpen,
    mentionQuery,
    mentionDirectory,
    mentionTerm,
    mentionSessionId,
    mentionSessionPath,
  ]);

  const mentionMatchesCurrent =
    mentionMenuOpen &&
    Boolean(mentionSessionPath) &&
    mentionResult.sessionPath === mentionSessionPath &&
    mentionResult.query === mentionQuery &&
    mentionResult.seq === mentionRequestSeq.current;
  const mentionLoading =
    mentionMenuOpen &&
    (!mentionMatchesCurrent || mentionResult.status === "loading");
  const mentionError =
    mentionMatchesCurrent && mentionResult.status === "error";
  const mentionFiles =
    mentionSessionPath &&
    mentionResult.sessionPath === mentionSessionPath &&
    mentionResult.status !== "error"
      ? mentionResult.files
      : [];

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (!mentionMenuOpen) return [];
    const normalized = mentionQuery.trim().toLowerCase();
    const items: MentionItem[] = mentionFiles.map((file) => ({
      kind: "file",
      key: `file:${file.path}`,
      name: file.name,
      path: file.path,
      isDirectory: file.isDirectory,
    }));
    if (mentionDirectory !== ".") return items;
    const sessions = (props.snapshot?.sessions ?? [])
      .filter((item) => {
        if (!normalized) return true;
        const haystack = [item.name, item.firstMessage, item.id, item.cwd]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return haystack.includes(normalized);
      })
      .slice(0, 6);
    for (const item of sessions) {
      const label = sessionTitle(
        item,
        `${t("untitledSession")} · ${item.id.slice(-6)}`,
      );
      items.push({
        kind: "session",
        key: `session:${item.id}:${item.path}`,
        id: item.id,
        path: item.path,
        name: compactSummary(label, 48),
        subtitle: item.cwd ? workspaceName(item.cwd) : undefined,
      });
    }
    return items;
  }, [
    mentionMenuOpen,
    mentionQuery,
    mentionDirectory,
    mentionFiles,
    props.snapshot?.sessions,
    t,
  ]);

  useEffect(() => {
    void mentionQuery;
    void mentionFiles;
    setActiveMention(0);
  }, [mentionQuery, mentionFiles]);
  const contextEntryAvailable =
    canCompose &&
    Boolean(props.selectedWorkspace) &&
    !props.sessionSwitching &&
    !props.planSelectionPending;

  const handledSourceRequest = useRef(props.addSourcesRequest?.revision ?? 0);
  useEffect(() => {
    const request = props.addSourcesRequest;
    if (!request || request.revision === handledSourceRequest.current) return;
    handledSourceRequest.current = request.revision;
    if (
      !contextEntryAvailable ||
      selected?.id !== request.sessionId ||
      selected.path !== request.path
    )
      return;
    let quote = request.exploration;
    if (request.feedback) {
      const feedback = request.feedback;
      let label: string;
      let excerpt: string;
      if ("kind" in feedback) {
        if (
          feedback.sessionId !== request.sessionId ||
          feedback.sessionPath !== request.path
        )
          return;
        label = `${t("sourceFeedbackPlan")} ${JSON.stringify({ sessionId: feedback.sessionId, sessionPath: feedback.sessionPath, entryId: feedback.entryId, toolCallId: feedback.toolCallId })}`;
        excerpt = feedback.text;
      } else {
        const { filePath, side, line, code, source } = feedback;
        label = `${formatSourceReference(filePath)} — ${t(side === "new" ? "sourceFeedbackNew" : "sourceFeedbackOld", { path: filePath, line })}`;
        if (source)
          label += `\n${t("sourceFeedbackProjection")} ${JSON.stringify(source)}`;
        excerpt = code;
      }
      const bounded = excerpt
        .slice(0, REVIEW_REFERENCE_TEXT_LIMIT)
        .replace(/[\uD800-\uDBFF]$/u, "");
      quote = `${label}\n> ${bounded.split("\n").join("\n> ")}${excerpt.length > bounded.length ? `\n${t("sourceFeedbackTruncated")}` : ""}`;
    }
    if (quote) {
      const current = currentDraft.current.prompt;
      const value = `${current}${current ? "\n\n" : ""}${quote}`;
      if (request.exploration && value.length > WEB_PROMPT_MAX_TEXT_LENGTH) {
        setCommandError(
          t("exploreTooLong", {
            size: value.length,
            limit: WEB_PROMPT_MAX_TEXT_LENGTH,
            available: Math.max(0, WEB_PROMPT_MAX_TEXT_LENGTH - current.length),
          }),
        );
        return;
      }
      if (request.exploration) setCommandError(null);
      if (!updateDraft({ prompt: value, caret: value.length })) return;
      setActionMenu(null);
      setMenuDismissed(true);
      queueMicrotask(() => {
        if (draftOwner.current.key !== renderedOwnerKey) return;
        editorRef.current?.setSelection(value.length, value.length);
        editorRef.current?.focus();
      });
      return;
    }
    contextTrigger.current?.focus();
    setActionMenu("files");
  }, [
    props.addSourcesRequest,
    contextEntryAvailable,
    selected?.id,
    selected?.path,
    renderedOwnerKey,
    t,
    updateDraft,
  ]);

  useEffect(() => {
    if (contextEntryAvailable) return;
    restoreFileReferenceFocus.current = false;
    setFileReferenceOpen(false);
  }, [contextEntryAvailable]);

  const stageFiles = async (files: Iterable<File>) => {
    if (!contextEntryAvailable || draftOwner.current.key !== renderedOwnerKey)
      return;
    const selectedFiles = [...files];
    if (selectedFiles.length === 0) return;
    const pending = attachmentImport.current;
    if (
      currentDraft.current.images.length +
        (currentDraft.current.files?.length ?? 0) +
        (pending?.files.length ?? 0) +
        selectedFiles.length >
      WEB_PROMPT_FILE_MAX_COUNT
    ) {
      setAttachmentError(
        t("fileAttachmentCount", { count: WEB_PROMPT_FILE_MAX_COUNT }),
      );
      return;
    }
    if (pending) {
      pending.files.push(...selectedFiles);
      return;
    }
    const importing = {
      ownerKey: draftOwner.current.key,
      files: selectedFiles,
      staged: [] as StagedPromptImage[],
      stagedFiles: [] as StagedPromptFile[],
      controller: new AbortController(),
    };
    attachmentImport.current = importing;
    setAttachmentBusy(true);
    setAttachmentError(null);
    try {
      // This bounded list also accepts later pastes while its current file reads.
      for (const file of importing.files) {
        let readingImage = /^image\/(?:png|jpeg|gif|webp)$/iu.test(file.type);
        try {
          if (!readingImage) {
            const header = new Uint8Array(
              await file.slice(0, 12).arrayBuffer(),
            );
            readingImage = Boolean(sniffPromptImageMime(header));
          }
          if (!readingImage) {
            const attachment = await stagePromptFile(
              file,
              importing.controller.signal,
            );
            if (
              attachmentImport.current !== importing ||
              draftOwner.current.key !== importing.ownerKey
            )
              return;
            const total = [
              ...(currentDraft.current.files ?? []),
              ...importing.stagedFiles,
            ].reduce((sum, item) => sum + item.size, attachment.size);
            if (total > WEB_PROMPT_FILE_MAX_TOTAL_BYTES)
              throw new Error("file-total-size");
            importing.stagedFiles.push(attachment);
            continue;
          }
          if (
            currentDraft.current.images.length + importing.staged.length >=
            WEB_PROMPT_IMAGE_MAX_COUNT
          )
            throw new Error("image-count");
          const image = await stagePromptImage(file);
          if (
            attachmentImport.current !== importing ||
            draftOwner.current.key !== importing.ownerKey
          )
            return;
          const totalBytes = [
            ...currentDraft.current.images,
            ...importing.staged,
          ].reduce((sum, item) => sum + item.size, image.size);
          if (totalBytes > WEB_PROMPT_IMAGE_MAX_TOTAL_BYTES)
            throw new Error("image-total-size");
          importing.staged.push(image);
        } catch (error) {
          if (attachmentImport.current !== importing) return;
          const code = error instanceof Error ? error.message : "image-type";
          const reason =
            code === "file-size" || code === "file-total-size"
              ? t("fileAttachmentTooLarge")
              : code === "image-count"
                ? t("imageAttachmentCount", {
                    count: WEB_PROMPT_IMAGE_MAX_COUNT,
                  })
                : !readingImage
                  ? t("fileAttachmentReadFailed")
                  : code === "image-size"
                    ? t("imageAttachmentTooLarge")
                    : code === "image-total-size"
                      ? t("imageAttachmentTotalTooLarge")
                      : code === "image-read"
                        ? t("imageAttachmentReadFailed")
                        : t("imageAttachmentUnsupported");
          setAttachmentError(`${file.name || t("attachedImage")}: ${reason}`);
        }
      }
      if (importing.staged.length > 0 || importing.stagedFiles.length > 0) {
        updateDraft(
          {
            images: [...currentDraft.current.images, ...importing.staged],
            files: [
              ...(currentDraft.current.files ?? []),
              ...importing.stagedFiles,
            ],
          },
          importing.ownerKey,
        );
      }
    } finally {
      if (attachmentImport.current === importing) {
        attachmentImport.current = null;
        setAttachmentBusy(false);
        if (imagePicker.current) imagePicker.current.value = "";
      }
    }
  };

  useEffect(() => {
    const opened = commandMenuOpen && !commandMenuWasOpen.current;
    commandMenuWasOpen.current = commandMenuOpen;
    if (
      (!commandMenuOpen && !candidateName) ||
      props.workspaceDraft ||
      !commandSessionId ||
      (commandDiscovery.status !== "idle" &&
        !(opened && commandDiscovery.status === "error"))
    ) {
      return;
    }
    void props.actions.discoverCommands();
  }, [
    commandDiscovery.status,
    candidateName,
    commandMenuOpen,
    props.actions,
    props.workspaceDraft,
    commandSessionId,
  ]);

  useEffect(() => {
    const firstAvailable = filteredCommands.findIndex(
      (command) => command.availability === "available",
    );
    setActiveCommand(firstAvailable);
  }, [filteredCommands]);

  useEffect(() => {
    const recovery = props.promptAdmissionRecovery ?? props.restoredPromptDraft;
    if (!recovery || restoredRecoveryCommandId.current === recovery.commandId)
      return;
    restoredRecoveryCommandId.current = recovery.commandId;
    recoveryRevision.current = null;
    const key = JSON.stringify([
      "session",
      recovery.sessionId,
      recovery.sessionPath,
    ]);
    const submission = submissions.current.get(key);
    if (matchesDraftSubmission(submission, recovery)) {
      recoveryRevision.current = {
        commandId: recovery.commandId,
        key,
        revision: submission.draft.revision,
      };
      return;
    }
    const current =
      draftOwner.current.key === key
        ? currentDraft.current
        : draftMemory.read(key);
    if (current.prompt || current.images.length > 0 || current.files?.length)
      return;
    const restoredImages = (recovery.images ?? []).map((image) => ({
      ...image,
      id:
        globalThis.crypto?.randomUUID?.() ??
        `${recovery.commandId}-${image.name}`,
      name: image.name ?? t("attachedImage"),
      size: atob(image.data).length,
      previewUrl: `data:${image.mimeType};base64,${image.data}`,
    }));
    const restored = draftMemory.edit(key, current, {
      prompt: recovery.content,
      images: restoredImages,
      caret: recovery.content.length,
    });
    if (!restored) {
      if (draftOwner.current.key === key) setAttachmentError(t("draftLimit"));
      return;
    }
    recoveryRevision.current = {
      commandId: recovery.commandId,
      key,
      revision: restored.revision,
    };
    if (draftOwner.current.key === key) {
      currentDraft.current = restored;
      setDraft(restored);
    }
    if (props.restoredPromptDraft?.commandId === recovery.commandId)
      props.actions.acknowledgeRestoredPromptDraft(recovery.commandId);
  }, [
    draftMemory,
    props.actions,
    props.promptAdmissionRecovery,
    props.restoredPromptDraft,
    t,
  ]);

  useEffect(() => {
    const resolution = props.promptAdmissionResolution;
    if (!resolution) return;
    const captured = recoveryRevision.current;
    const key = JSON.stringify([
      "session",
      resolution.sessionId,
      resolution.sessionPath,
    ]);
    const submission = submissions.current.get(key);
    const revision =
      captured?.key === key && captured.commandId === resolution.commandId
        ? captured.revision
        : matchesDraftSubmission(submission, resolution)
          ? submission.draft.revision
          : undefined;
    if (revision !== undefined) {
      const cleared = draftMemory.clear(key, revision);
      if (cleared && draftOwner.current.key === key) {
        currentDraft.current = cleared;
        setDraft(cleared);
      }
    }
    if (captured?.commandId === resolution.commandId)
      recoveryRevision.current = null;
    props.actions.acknowledgePromptAdmissionResolution(resolution.commandId);
  }, [draftMemory, props.actions, props.promptAdmissionResolution]);

  const retainHeldDraft = (
    identity: WebPromptIdentity,
    ownerKey: string,
    captured: ComposerDraft,
  ) => {
    const held = draftMemory.hold(ownerKey, captured, identity);
    if (held === null) return;
    if (!held) {
      setAttachmentError(t("draftLimit"));
      return;
    }
    if (
      draftOwner.current.key === ownerKey &&
      currentDraft.current.revision === captured.revision
    ) {
      const next = draftMemory.read(ownerKey);
      currentDraft.current = next;
      setDraft(next);
      setAttachmentError(null);
    }
  };

  const restoreHeldDraft = async (
    backup: (typeof recoverablePrompts)[number],
  ) => {
    const key = sessionDraftOwner({
      id: backup.identity.sessionId,
      path: backup.identity.sessionPath,
      cwd: "",
    }).key;
    const canRestore = () =>
      draftOwner.current.key === key &&
      !currentDraft.current.prompt &&
      !currentDraft.current.images.length &&
      !currentDraft.current.files?.length;
    if (!canRestore() || restoringHeldPrompt) return;
    setRestoringHeldPrompt(true);
    try {
      const { state } = await client.promptAdmissionStatus(backup.identity);
      if (state === "accepted") {
        draftMemory.clear(backup.key, backup.draft.revision);
        return;
      }
      if (state === "held" || !canRestore()) return;
      if (state === "blocked")
        await client.discardBlockedPrompt(backup.identity);
      if (
        !canRestore() ||
        draftMemory.read(backup.key).revision !== backup.draft.revision ||
        !draftMemory.move(backup.key, key)
      )
        return;
      const restored = draftMemory.read(key);
      currentDraft.current = restored;
      restoreCaret.current = true;
      setDraft(restored);
      setRecoverablePrompts((prompts) =>
        prompts.filter((item) => item.key !== backup.key),
      );
    } catch (error) {
      if (draftOwner.current.key === key)
        setAttachmentError(
          error instanceof Error ? error.message : t("restoreQueuedDraft"),
        );
    } finally {
      setRestoringHeldPrompt(false);
    }
  };

  const retryOriginalAdmission = async () => {
    const recovery = props.promptAdmissionRecovery;
    if (!recovery) return;
    const owner = draftOwner.current.key;
    const submission = submissions.current.get(owner);
    const current = currentDraft.current;
    const restored = recoveryRevision.current;
    const captured = matchesDraftSubmission(submission, recovery)
      ? submission.draft
      : restored?.commandId === recovery.commandId &&
          restored.key === owner &&
          restored.revision === current.revision
        ? current
        : undefined;
    const receipt = await props.actions.retryPromptAdmission();
    if (typeof receipt === "object" && captured)
      retainHeldDraft(receipt, owner, captured);
  };

  const normalizeClaimedPrompt = (rawPrompt: string) => {
    if (!claimedCommand) return rawPrompt;
    const token = `/${claimedCommand.name}`;
    if (!rawPrompt.startsWith(token)) return rawPrompt;
    const rest = rawPrompt.slice(token.length);
    if (rest.length > 0 && !/^\s/u.test(rest)) {
      return `${token} ${rest}`;
    }
    return rawPrompt;
  };

  const sendDraft = async (
    sendPrompt: WebStoreActions["sendPrompt"],
    explicitImages = false,
    approval?: PlanImplementationApproval,
    delivery?: WebPromptDelivery,
  ) => {
    if (
      submissions.current.get(draftOwner.current.key)?.pending ||
      attachmentImport.current ||
      props.planSelectionPending
    )
      return;
    if (!props.selectedWorkspace) {
      await props.actions.chooseWorkspace();
      return;
    }
    if (renderedOwnerKey !== draftOwner.current.key) return;
    const captured = currentDraft.current;
    // Never send a restored command as a different, fused slash name while
    // the active Pi catalog is unavailable or no longer offers that command.
    if (
      captured.commandName &&
      !claimedCommand &&
      !/^\s/u.test(captured.prompt.slice(captured.commandName.length + 1))
    ) {
      setCommandError(
        commandDiscovery.status === "loading"
          ? t("commandsLoading")
          : `/${captured.commandName}: ${t("commandUnavailable_not_integrated")}`,
      );
      if (commandDiscovery.status === "error")
        void props.actions.discoverCommands();
      return;
    }
    const normalizedPrompt = normalizeClaimedPrompt(captured.prompt);
    const releaseDraft = draftMemory.reserve(captured);
    const submission = {
      draft: captured,
      owner: draftOwner.current,
      pending: true,
      content: normalizedPrompt,
    };
    submissions.current.set(submission.owner.key, submission);
    let submitted = false;
    let sendingFiles = false;
    try {
      let content = normalizedPrompt;
      let expectedTarget: Awaited<
        ReturnType<WebStoreActions["prepareSession"]>
      > = null;
      if (viewedSession && !active) {
        expectedTarget = await props.actions.prepareSession();
        if (
          !expectedTarget ||
          submission.owner.kind !== "session" ||
          expectedTarget.sessionId !== submission.owner.sessionId ||
          expectedTarget.sessionPath !== submission.owner.sessionPath ||
          draftOwner.current.key !== submission.owner.key
        )
          return;
      }
      if (captured.files?.length) {
        sendingFiles = true;
        setAttachmentBusy(true);
        setAttachmentError(null);
        expectedTarget ??= await props.actions.prepareSession();
        if (!expectedTarget?.sessionPath) return;
        const uploaded = await client.uploadPromptFiles(
          expectedTarget.sessionId,
          expectedTarget.sessionPath,
          captured.files.map(({ name, data, mimeType, text }) => ({
            name,
            data,
            mimeType,
            ...(text === undefined ? {} : { text }),
          })),
        );
        if (
          uploaded.sessionId !== expectedTarget.sessionId ||
          uploaded.sessionPath !== expectedTarget.sessionPath ||
          draftOwner.current.key !== submission.owner.key ||
          uploaded.files.length !== captured.files.length ||
          uploaded.files.some(
            (file, index) =>
              file.name !== captured.files?.[index]?.name ||
              file.size !== captured.files?.[index]?.size,
          )
        )
          return;
        const references = uploaded.files
          .map(
            (file, index) =>
              `${JSON.stringify(file.name)}: ${formatSourceReference(file.path, file.path)}${file.textPath ? `\n  ${t("fileAttachmentExtractedContent")}${captured.files?.[index]?.extraction === "truncated" ? ` (${t("fileAttachmentTextTruncated")})` : ""}: ${formatSourceReference(file.textPath, file.textPath)}` : ""}`,
          )
          .join("\n");
        content = `${content.trim()}${content.trim() ? "\n\n" : ""}${t("fileAttachmentPromptLabel")}\n${references}`;
        if (content.length > WEB_PROMPT_MAX_TEXT_LENGTH) {
          setAttachmentError(t("fileAttachmentPromptTooLong"));
          return;
        }
        submission.content = content;
      }
      const receipt = expectedTarget
        ? await sendPrompt(
            content,
            captured.images,
            approval,
            delivery,
            expectedTarget,
          )
        : delivery
          ? await sendPrompt(content, captured.images, approval, delivery)
          : approval
            ? await sendPrompt(
                content,
                captured.images.length > 0 || explicitImages
                  ? captured.images
                  : undefined,
                approval,
              )
            : explicitImages || captured.images.length > 0
              ? await sendPrompt(content, captured.images)
              : await sendPrompt(content);
      submitted = receipt !== false;
      if (submitted) {
        setDeliveryOverride(null);
        if (approval === planImplementationApproval.current)
          planImplementationApproval.current = null;
        if (typeof receipt === "object") {
          retainHeldDraft(receipt, submission.owner.key, captured);
          return;
        }
        const cleared = draftMemory.clear(
          submission.owner.key,
          submission.draft.revision,
        );
        if (cleared && draftOwner.current.key === submission.owner.key) {
          currentDraft.current = cleared;
          setDraft(cleared);
          setAttachmentError(null);
        }
      }
    } catch (error) {
      if (draftOwner.current.key === submission.owner.key)
        setAttachmentError(
          error instanceof Error
            ? error.message
            : t("fileAttachmentReadFailed"),
        );
    } finally {
      releaseDraft();
      if (
        sendingFiles &&
        draftOwner.current.key === submission.owner.key &&
        !attachmentImport.current
      )
        setAttachmentBusy(false);
      submission.pending = false;
      const retained = draftMemory.read(submission.owner.key);
      if (
        (submitted ||
          (!retained.prompt &&
            retained.images.length === 0 &&
            !retained.files?.length)) &&
        submissions.current.get(submission.owner.key) === submission
      ) {
        submissions.current.delete(submission.owner.key);
      }
    }
  };

  const send = async (event?: FormEvent, invertDelivery = false) => {
    event?.preventDefault();
    if (
      !canCompose ||
      props.sessionSwitching ||
      props.modelSelectionPending ||
      props.planSelectionPending ||
      props.thinkingPendingLevel !== null ||
      props.promptAdmissionPending ||
      props.promptAdmissionRecovery ||
      props.promptAdmissionResolution ||
      promptTooLong ||
      (!prompt.trim() && images.length === 0 && files.length === 0)
    )
      return;
    if (attachmentImport.current) return;
    const steer =
      canSteer && (invertDelivery ? !selectedSteering : selectedSteering);
    if (steer && planImplementationApproval.current) {
      setCommandError(t("steerStaleTurn"));
      return;
    }
    const normalizedPrompt = normalizeClaimedPrompt(prompt);
    const commandName =
      claimedCommand?.name ??
      /^\/([^\s/]+)/u.exec(normalizedPrompt.trim())?.[1];
    const command = commandDiscovery.commands.find(
      (item) => item.name === commandName,
    );
    if (command?.availability === "unsupported") {
      setCommandError(
        `/${command.name}: ${t(`commandUnavailable_${command.unavailableReason ?? "not_integrated"}`)}`,
      );
      return;
    }
    if (command?.action) {
      if (
        normalizedPrompt.trim() !== `/${command.name}` ||
        images.length > 0 ||
        files.length > 0
      ) {
        setCommandError(t("commandPanelArguments"));
        return;
      }
      if (props.onCommandAction?.(command.action) !== true) {
        setCommandError(t("commandPanelUnavailable"));
        return;
      }
      updateDraft({ prompt: "", caret: 0 });
      setCommandError(null);
      return;
    }
    setCommandError(null);
    await sendDraft(
      props.actions.sendPrompt,
      false,
      planImplementationApproval.current ?? undefined,
      steer && activeTurn
        ? {
            streamingBehavior: "steer",
            expectedTurnCommandId: activeTurn.commandId,
          }
        : undefined,
    );
  };

  const sendAsNew = () => {
    if (
      !active ||
      props.sessionSwitching ||
      props.modelSelectionPending ||
      props.thinkingPendingLevel !== null ||
      promptTooLong
    )
      return;
    return sendDraft(props.actions.sendPromptAsNew, true);
  };

  const completeCommand = (command: (typeof filteredCommands)[number]) => {
    if (command.availability !== "available") return;
    const value = `/${command.name} `;
    if (
      !updateDraft({
        prompt: value,
        caret: value.length,
        commandName: command.name,
      })
    )
      return;
    setCommandError(null);
    setMenuDismissed(true);
    queueMicrotask(() => {
      if (draftOwner.current.key !== renderedOwnerKey) return;
      editorRef.current?.setSelection(value.length, value.length);
      editorRef.current?.focus();
    });
  };

  const completeMention = (
    item: MentionItem,
    action: "reference" | "browse" = "reference",
  ) => {
    if (!mentionMatch) return;
    if (item.kind === "file" && mentionLoading) return;
    const current = currentDraft.current;
    const browse =
      action === "browse" && item.kind === "file" && item.isDirectory;
    const formatted = browse
      ? `@${item.path.replace(/[\s%@]/gu, encodeURIComponent)}/`
      : item.kind === "file"
        ? formatSourceReference(item.path, item.name)
        : item.path
          ? formatSourceReference(item.path, item.name)
          : `[${item.name.replace(/[\\[\]]/gu, "\\$&")}](<session:${encodeURIComponent(item.id)}>)`;
    const before = current.prompt.slice(0, mentionMatch.start);
    const after = current.prompt.slice(mentionMatch.end);
    const trailing = browse || /^\s/u.test(after) ? "" : " ";
    const nextPrompt = `${before}${formatted}${trailing}${after}`;
    const nextCaret = before.length + formatted.length + (trailing ? 1 : 0);
    if (!updateDraft({ prompt: nextPrompt, caret: nextCaret })) return;
    setMentionDismissed(!browse);
    queueMicrotask(() => {
      if (draftOwner.current.key !== renderedOwnerKey) return;
      editorRef.current?.setSelection(nextCaret, nextCaret);
      editorRef.current?.focus();
    });
  };

  const moveMention = (offset: number) => {
    if (!mentionItems.length) return;
    setActiveMention(
      (current) =>
        (current + offset + mentionItems.length) % mentionItems.length,
    );
  };

  const moveCommand = (offset: number) => {
    if (!filteredCommands.length) return;
    let next = activeCommand;
    for (let index = 0; index < filteredCommands.length; index++) {
      next =
        (next + offset + filteredCommands.length) % filteredCommands.length;
      if (filteredCommands[next]?.availability === "available") {
        setActiveCommand(next);
        return;
      }
    }
  };

  const insertFileReference = (reference: string) => {
    const target = fileReferenceTarget.current;
    const current = currentDraft.current;
    if (
      !target ||
      target.ownerKey !== renderedOwnerKey ||
      target.ownerKey !== draftOwner.current.key ||
      target.revision !== current.revision
    )
      return t("fileReferenceDraftChanged");
    const before = current.prompt.slice(0, target.start);
    const after = current.prompt.slice(target.end);
    const formatted = formatSourceReference(reference);
    const leading = before && !/\s$/u.test(before) ? " " : "";
    const trailing = after && !/^\s/u.test(after) ? " " : "";
    const value = `${before}${leading}${formatted}${trailing}${after}`;
    const nextCursor = before.length + leading.length + formatted.length;
    if (!updateDraft({ prompt: value, caret: nextCursor }))
      return t("draftLimit");
    restoreFileReferenceFocus.current = true;
  };

  const openFileReference = () => {
    const current = currentDraft.current;
    const sel = editorRef.current?.getSelection();
    const start = Math.min(
      Math.max(sel?.start ?? current.caret, 0),
      current.prompt.length,
    );
    fileReferenceTarget.current = {
      ownerKey: renderedOwnerKey,
      revision: current.revision,
      start,
      end: Math.min(Math.max(sel?.end ?? start, start), current.prompt.length),
    };
    setFileReferenceOpen(true);
  };

  const workspaceItems = [
    ...(props.snapshot?.workspaces ?? []).map((workspace) => ({
      id: workspace.path,
      label: workspace.name,
      icon: <Folder />,
      endContent:
        workspace.path === props.selectedWorkspace ? <Check /> : undefined,
      onClick: () => props.actions.setWorkspace(workspace.path),
    })),
    { type: "divider" as const },
    {
      id: "add",
      label: t("addWorkspaceMenu"),
      icon: <Plus />,
      onClick: () => void props.actions.chooseWorkspace(),
    },
  ];
  const currentModel =
    props.draftModel ?? props.snapshot?.models.find((model) => model.current);
  const workspaceLabel =
    props.snapshot?.workspaces.find(
      (workspace) => workspace.path === props.selectedWorkspace,
    )?.name ??
    (props.selectedWorkspace
      ? workspaceName(props.selectedWorkspace)
      : t("selectWorkspace"));
  const sessionSummary = viewedSession
    ? props.snapshot?.sessions.find(
        (session) =>
          session.path === sessionPath && session.id === selected?.id,
      )
    : undefined;
  const workspaceTarget =
    selected && viewedSession
      ? `${workspaceLabel} / ${sessionTitle(sessionSummary ?? {}, selected.id)}`
      : workspaceLabel;
  const workspaceBadge = (
    <>
      <FolderOpen aria-hidden="true" />
      <span>{workspaceLabel}</span>
    </>
  );
  const workspaceHint = `${t("openWorkspaceFiles")} · ${props.selectedWorkspace ?? workspaceLabel}`;
  const controlled = active;
  const planMode = controlled ? props.snapshot?.runtime?.plan : undefined;
  const planActive = Boolean(planMode && planMode !== "inactive");
  const effectivePlanActive = props.planSelectionPending
    ? !planActive
    : planActive;
  const planDisabled =
    !controlled ||
    running ||
    props.sessionSwitching ||
    Boolean(props.planSelectionPending) ||
    props.promptAdmissionPending ||
    Boolean(props.promptAdmissionRecovery) ||
    props.snapshot?.runtime?.status !== "idle";
  const placeholder = props.sessionSwitching
    ? props.workspaceDraft
      ? t("promptTask")
      : t("switchingSession")
    : !props.selectedWorkspace
      ? t("promptStart")
      : active &&
          props.snapshot?.runtime.planHasPrompt &&
          ["planning", "ready"].includes(props.snapshot.runtime.plan ?? "")
        ? t("promptPlanMessage")
        : props.landing
          ? t("promptTask")
          : viewedSession
            ? t("promptMessage")
            : t("promptReadonly");
  const thinking = props.snapshot?.thinking;
  const confirmed = thinking?.level ?? null;
  const pending = props.thinkingPendingLevel ?? null;
  const supported = thinking?.supported ?? false;
  const thinkingNeedsSession =
    Boolean(props.selectedWorkspace) && !active && (draftSession || !selected);
  const weak = thinking ? !thinking.available.includes(confirmed ?? "") : false;
  const thinkingDisabledReason = !thinking
    ? null
    : !supported && !thinkingNeedsSession
      ? "thinkingUnsupportedHint"
      : !active && !thinkingNeedsSession
        ? "thinkingInactiveHint"
        : running
          ? "thinkingLockedRunning"
          : props.modelSelectionPending
            ? "thinkingModelPendingHint"
            : null;
  const execution = props.snapshot?.selectedExecution;
  const observedQueue =
    selected &&
    execution &&
    execution.sessionId === selected.id &&
    execution.sessionPath === selected.path
      ? execution.pendingFollowUps
      : undefined;
  const pendingCount =
    observedQueue ?? (active ? props.pendingFollowUpsReceipt : null);
  const observedSteering =
    selected &&
    execution?.sessionId === selected.id &&
    execution.sessionPath === selected.path
      ? execution.pendingSteering
      : undefined;
  const steeringCount =
    observedSteering ?? (active ? props.pendingSteeringReceipt : null);
  const steeringMessages =
    observedSteering !== undefined ? (execution?.steeringMessages ?? []) : [];
  const showingSteering =
    !props.workspaceDraft &&
    !props.sessionSwitching &&
    steeringMessages.length > 0;
  const queuedMessages =
    observedQueue !== undefined ? (execution?.queuedMessages ?? []) : [];
  const queueOccurrences = new Map<string, number>();
  const queuedRows = queuedMessages.map((message) => {
    const occurrence = queueOccurrences.get(message) ?? 0;
    queueOccurrences.set(message, occurrence + 1);
    return { message, key: `${message}:${occurrence}` };
  });
  const showingQueue =
    !props.workspaceDraft &&
    !props.sessionSwitching &&
    observedQueue !== undefined &&
    queuedMessages.length > 0;
  const hint = compacting
    ? t("compactionDraftHelp")
    : props.promptAdmissionPending && !canStop
      ? t("promptPending")
      : props.modelSelectionPending
        ? t("thinkingModelPendingHint")
        : props.thinkingPendingLevel !== null
          ? t("thinkingPendingHint")
          : props.workspaceDraft
            ? t("enterHint")
            : props.turnCancellationPending
              ? t("stoppingTurn")
              : props.turnTerminalStatus === "cancelled"
                ? t("stoppedTurn")
                : !showingSteering && (steeringCount ?? 0) > 0
                  ? t("pendingSteeringHint", { count: steeringCount })
                  : !showingQueue &&
                      ((active && props.pendingFollowUpsReceipt !== null) ||
                        (pendingCount ?? 0) > 0)
                    ? (pendingCount ?? 0) > 0
                      ? t("pendingFollowUpsHint", {
                          count: pendingCount ?? 0,
                        })
                      : t("acceptedHint")
                    : canCompose
                      ? running
                        ? t(selectedSteering ? "steeringHint" : "queuedHint")
                        : t("enterHint")
                      : t("activeOnlyHint");
  const showHint =
    canCompose &&
    (compacting ||
      (props.promptAdmissionPending && !canStop) ||
      props.modelSelectionPending ||
      props.thinkingPendingLevel !== null ||
      props.turnCancellationPending ||
      props.turnTerminalStatus === "cancelled" ||
      (!showingQueue && active && props.pendingFollowUpsReceipt !== null) ||
      (!showingQueue && (pendingCount ?? 0) > 0) ||
      (!showingSteering && (steeringCount ?? 0) > 0) ||
      (running && Boolean(prompt.trim() || images.length || files.length)));

  const sessionActionPending = sessionActionOwner === renderedOwnerKey;
  const closeActionMenu = (restoreFocus = false) => {
    setActionMenu(null);
    if (restoreFocus) contextTrigger.current?.focus();
  };
  const choose = (action: () => void) => () => {
    setActionMenu(null);
    action();
  };
  const sessionAction = async (action: "compact" | "retry" | "clear") => {
    if (!active || !selected || sessionActionPending || props.sessionSwitching)
      return;
    setSessionActionOwner(renderedOwnerKey);
    setCommandError(null);
    try {
      if (action === "compact")
        await client.compactSession(selected.id, selected.path);
      else {
        const receipt = await client.updatePromptQueue(
          selected.id,
          selected.path,
          action,
        );
        if (receipt.sessionId !== selected.id)
          throw new Error(t("queueUpdateFailed"));
      }
      const refreshed = await props.actions.refreshSnapshot();
      if (
        !refreshed &&
        action !== "compact" &&
        draftOwner.current.key === renderedOwnerKey
      )
        setCommandError(t("queueStatusUnconfirmed"));
    } catch (error) {
      if (draftOwner.current.key === renderedOwnerKey)
        setCommandError(
          action !== "compact"
            ? t("queueUpdateFailed")
            : error instanceof Error
              ? error.message
              : t("commandPanelUnavailable"),
        );
    } finally {
      setSessionActionOwner((owner) =>
        owner === renderedOwnerKey ? null : owner,
      );
    }
  };
  const actionItems =
    actionMenu === "files"
      ? [
          {
            id: "back",
            section: t("composerAdd"),
            label: t("composerBack"),
            icon: <CornerDownRight />,
            onClick: () => setActionMenu("main"),
          },
          {
            id: "file-upload",
            section: t("composerAdd"),
            label: t("addFiles"),
            description: t("fileAttachmentDescription"),
            icon: <FileText />,
            disabled:
              attachmentBusy ||
              images.length + files.length >= WEB_PROMPT_FILE_MAX_COUNT,
            onClick: choose(() => {
              if (imagePicker.current) {
                imagePicker.current.accept = "";
                imagePicker.current.click();
              }
            }),
          },
          {
            id: "image",
            section: t("composerAdd"),
            label: t("addImages"),
            description: t("imageAttachmentDescription"),
            icon: <ImagePlus />,
            disabled:
              attachmentBusy || images.length >= WEB_PROMPT_IMAGE_MAX_COUNT,
            onClick: choose(() => {
              if (imagePicker.current) {
                imagePicker.current.accept =
                  "image/png,image/jpeg,image/gif,image/webp";
                imagePicker.current.click();
              }
            }),
          },
          {
            id: "workspace-file",
            section: t("composerAdd"),
            label: t("fileReference"),
            icon: <FileText />,
            onClick: choose(openFileReference),
          },
        ]
      : [
          {
            id: "file",
            section: t("composerAdd"),
            label: t("composerFile"),
            alias: "file",
            icon: <FileText />,
            onClick: () => setActionMenu("files"),
          },
          {
            id: "plan",
            section: t("composerAdd"),
            label: t("composerPlan"),
            alias: "plan",
            description: t("composerPlanDescription"),
            icon: <ListChecks />,
            disabled:
              !active ||
              running ||
              props.planSelectionPending ||
              props.promptAdmissionPending,
            onClick: choose(
              () =>
                void props.actions.selectPlanMode(
                  props.snapshot?.runtime.plan === "inactive",
                ),
            ),
          },
          {
            id: "compact",
            section: t("composerCommands"),
            label: t("composerCompact"),
            alias: "compact",
            description: t("composerCompactDescription"),
            icon: <Minimize2 />,
            disabled:
              !active ||
              running ||
              sessionActionPending ||
              props.promptAdmissionPending ||
              (pendingCount ?? 0) > 0,
            onClick: choose(() => void sessionAction("compact")),
          },
          {
            id: "model",
            section: t("composerCommands"),
            label: t("composerModel"),
            alias: "model",
            description: t("composerModelDescription"),
            icon: <Cpu />,
            disabled:
              (!active && !draftSession) ||
              running ||
              props.modelSelectionPending,
            onClick: choose(() => setModelOpenRequest((value) => value + 1)),
          },
        ];

  const workspaceTrigger = !props.selectedWorkspace && !props.sessionSwitching;
  const requestWorkspace = () => {
    if (!workspaceTrigger) return;
    if (props.landing) {
      if (Date.now() - workspacePickerDismissedAt.current < 80) return;
      setWorkspacePickerOpen(true);
    } else {
      void props.actions.chooseWorkspace();
    }
  };

  return (
    <div className="composer-dock">
      {active &&
        props.snapshot?.runtime.plan === "ready" &&
        !props.sessionSwitching && (
          <div className="plan-mode-bar">
            <button
              type="button"
              disabled={
                running ||
                attachmentBusy ||
                Boolean(attachmentImport.current) ||
                props.planSelectionPending ||
                props.promptAdmissionPending ||
                Boolean(props.promptAdmissionRecovery)
              }
              onClick={() => {
                if (
                  (prompt.trim() || images.length > 0 || files.length > 0) &&
                  !window.confirm(t("planImplementationReplaceDraft"))
                )
                  return;
                const requestedRevision = currentDraft.current.revision;
                const requestedOwner = draftOwner.current.key;
                void props.actions
                  .preparePlanImplementation()
                  .then((prepared) => {
                    if (
                      !prepared ||
                      currentDraft.current.revision !== requestedRevision ||
                      draftOwner.current.key !== requestedOwner
                    )
                      return;
                    if (
                      !updateDraft(
                        {
                          prompt: prepared.prompt,
                          commandName: undefined,
                          images: [],
                          caret: prepared.prompt.length,
                        },
                        requestedOwner,
                      )
                    )
                      return;
                    planImplementationApproval.current = {
                      sessionId: prepared.sessionId,
                      sessionPath: prepared.sessionPath,
                      planRevision: prepared.planRevision,
                    };
                    setAttachmentError(null);
                    editorRef.current?.setSelection(
                      prepared.prompt.length,
                      prepared.prompt.length,
                    );
                    editorRef.current?.focus();
                  });
              }}
            >
              {t("planModeImplement")}
            </button>
          </div>
        )}
      {!active &&
        !props.workspaceDraft &&
        !props.sessionSwitching &&
        selected &&
        selectedPath === selected.path && (
          <div className="composer-session-notice">
            <span>{t("activateViewedSessionHint")}</span>
            <button
              type="button"
              className="secondary"
              onClick={() => void props.actions.selectSession(selected.path)}
            >
              {t("activateViewedSession")}
            </button>
          </div>
        )}
      {props.accessory}
      {props.promptAdmissionRecovery && (
        <section className="prompt-recovery" role="alert">
          <div>
            <strong>{t("promptAdmissionUnknown")}</strong>
            <span>
              {props.promptAdmissionRecovery.phase === "checking"
                ? t("promptAdmissionCheckingDetail")
                : props.promptAdmissionRecovery.phase === "verification-failed"
                  ? t("promptAdmissionVerificationFailedDetail")
                  : t("promptAdmissionUnknownDetail")}
            </span>
          </div>
          <div className="prompt-recovery-actions">
            <button
              type="button"
              disabled={props.promptAdmissionRecovery.phase === "submitting"}
              onClick={props.actions.abandonPromptAdmission}
            >
              {t("abandonAdmission")}
            </button>
            {props.promptAdmissionRecovery.phase === "verification-failed" && (
              <button
                type="button"
                onClick={() =>
                  void props.actions.checkPromptAdmissionRecovery()
                }
              >
                {t("retryAdmissionCheck")}
              </button>
            )}
            {props.promptAdmissionRecovery.retryable && (
              <button
                type="button"
                disabled={
                  !active ||
                  props.sessionSwitching ||
                  props.modelSelectionPending ||
                  props.thinkingPendingLevel !== null ||
                  props.promptAdmissionRecovery.phase !== "ready"
                }
                onClick={() => void retryOriginalAdmission()}
              >
                {t("retryOriginalAdmission")}
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={
                attachmentBusy ||
                !active ||
                props.sessionSwitching ||
                props.modelSelectionPending ||
                props.thinkingPendingLevel !== null ||
                promptTooLong ||
                props.promptAdmissionRecovery.phase !== "ready" ||
                (!prompt.trim() && images.length === 0 && files.length === 0)
              }
              onClick={() => void sendAsNew()}
            >
              {props.promptAdmissionRecovery.phase === "submitting"
                ? t("sendingAsNew")
                : t("sendAsNew")}
            </button>
          </div>
        </section>
      )}
      {canonicalOwner?.kind === "session" &&
        recoverablePrompts
          .filter(
            ({ identity }) =>
              identity.sessionId === canonicalOwner.sessionId &&
              identity.sessionPath === canonicalOwner.sessionPath,
          )
          .map((backup) => (
            <section className="prompt-recovery" key={backup.key}>
              <p>{t("queuedDraftRecoverable")}</p>
              <div className="prompt-recovery-actions">
                <button
                  type="button"
                  disabled={
                    restoringHeldPrompt ||
                    props.activityObserved === false ||
                    Boolean(prompt || images.length || files.length)
                  }
                  onClick={() => void restoreHeldDraft(backup)}
                >
                  {t("restoreQueuedDraft")}
                </button>
                <span>
                  {backup.draft.prompt.trim().slice(0, 120) ||
                    [...backup.draft.images, ...(backup.draft.files ?? [])]
                      .map(({ name }) => name)
                      .join(", ")}
                </span>
              </div>
            </section>
          ))}
      <div className="composer-status-strip">
        {active && (
          <ActivityBar
            snapshot={props.snapshot}
            observed={props.activityObserved}
            onInspectSubagent={props.onInspectSubagent}
            expanded={statusPanel === "activity"}
            onExpandedChange={(open) =>
              setExpandedStatus((value) =>
                open
                  ? { owner: renderedOwnerKey, panel: "activity" }
                  : value?.panel === "activity"
                    ? null
                    : value,
              )
            }
          />
        )}
        {(showingQueue || showingSteering) &&
          (() => {
            const totalQueueItems =
              (showingQueue ? queuedRows.length : 0) +
              (showingSteering ? steeringMessages.length : 0);
            const singleQueueItem =
              totalQueueItems === 1 &&
              !execution?.promptQueueBlocked &&
              !compacting;
            const queueAriaLabel =
              showingQueue && showingSteering
                ? `${t("pendingFollowUpsHint", { count: observedQueue })} · ${t("pendingSteeringHint", { count: steeringCount })}`
                : showingQueue
                  ? t("pendingFollowUpsHint", { count: observedQueue })
                  : t("pendingSteeringHint", { count: steeringCount });
            const queueCountLabel = [
              showingQueue
                ? t("composerQueuedCount", { count: observedQueue })
                : "",
              showingSteering
                ? t("composerSteeringCount", { count: steeringCount })
                : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <section
                className="composer-queue"
                data-state={
                  execution?.promptQueueBlocked ? "blocked" : "waiting"
                }
                aria-label={queueAriaLabel}
                aria-busy={sessionActionPending}
              >
                <div className="composer-queue-status" role="status">
                  <Clock3 aria-hidden="true" />
                  {singleQueueItem ? (
                    <span className="composer-queue-toggle">
                      {queueCountLabel}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="composer-queue-toggle"
                      aria-expanded={queueExpanded}
                      aria-controls={queueId}
                      aria-label={queueAriaLabel}
                      onClick={() => toggleStatus("queue")}
                    >
                      {queueCountLabel}
                      <ChevronDown aria-hidden="true" />
                    </button>
                  )}
                  {active && (
                    <span>
                      {execution?.promptQueueBlocked && (
                        <button
                          type="button"
                          disabled={sessionActionPending || compacting}
                          onClick={() => void sessionAction("retry")}
                        >
                          {t("retryPrompt")}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={sessionActionPending}
                        onClick={() => void sessionAction("clear")}
                      >
                        {t("clearPromptQueue")}
                      </button>
                    </span>
                  )}
                </div>
                <div
                  id={queueId}
                  className="composer-queue-details composer-status-details"
                  hidden={!singleQueueItem && !queueExpanded}
                >
                  {(execution?.promptQueueBlocked || compacting) && (
                    <p className="composer-queue-help">
                      {t(
                        execution?.promptQueueBlocked
                          ? "compactionQueueBlocked"
                          : "compactionQueueWaiting",
                      )}
                    </p>
                  )}
                  {showingQueue && (
                    <ul>
                      {queuedRows.map(({ message, key }) => {
                        const rowKey = `${selected?.id}\0${selected?.path}\0${key}`;
                        const expanded = expandedQueuedMessage === rowKey;
                        const text = message || t("queuedImage");
                        const action = t(
                          expanded
                            ? "queuedMessageCollapse"
                            : "queuedMessageExpand",
                        );
                        return (
                          <li key={key}>
                            <button
                              type="button"
                              className={`composer-queue-row ${expanded ? "expanded" : ""}`}
                              aria-expanded={expanded}
                              aria-label={`${action}: ${expanded ? text : compactSummary(text, 80)}`}
                              title={action}
                              onClick={() =>
                                setExpandedQueuedMessage(
                                  expanded ? null : rowKey,
                                )
                              }
                            >
                              <CornerDownRight aria-hidden="true" />
                              <span>{text}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {observedQueue !== undefined &&
                    observedQueue > queuedMessages.length && (
                      <small>
                        {t("queuedMore", {
                          count: observedQueue - queuedMessages.length,
                        })}
                      </small>
                    )}
                  {showingSteering && (
                    <>
                      <p className="composer-queue-help">
                        {t("pendingSteeringHint", { count: steeringCount })}
                      </p>
                      <ul>
                        {steeringMessages.map((message, index) => {
                          const rowKey = `${selected?.id}\0${selected?.path}\0steer:${index}:${message}`;
                          const expanded = expandedQueuedMessage === rowKey;
                          const text = message || t("queuedImage");
                          const action = t(
                            expanded
                              ? "queuedMessageCollapse"
                              : "queuedMessageExpand",
                          );
                          return (
                            <li key={rowKey}>
                              <button
                                type="button"
                                className={`composer-queue-row ${expanded ? "expanded" : ""}`}
                                aria-expanded={expanded}
                                aria-label={`${action}: ${expanded ? text : compactSummary(text, 80)}`}
                                title={action}
                                onClick={() =>
                                  setExpandedQueuedMessage(
                                    expanded ? null : rowKey,
                                  )
                                }
                              >
                                <CornerDownRight aria-hidden="true" />
                                <span>{text}</span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                      {(steeringCount ?? 0) > steeringMessages.length && (
                        <small>
                          {t("queuedMore", {
                            count:
                              (steeringCount ?? 0) - steeringMessages.length,
                          })}
                        </small>
                      )}
                    </>
                  )}
                </div>
                {execution?.promptQueueBlocked && !queueExpanded && (
                  <p className="composer-queue-blocked" role="status">
                    {t("compactionQueueBlocked")}
                  </p>
                )}
              </section>
            );
          })()}
      </div>
      {props.landing && (
        <div className="dsh-hero-workspace-bar">
          <DropdownMenu
            className="workspace-picker-menu"
            isMenuOpen={workspacePickerOpen}
            onOpenChange={(nextOpen: boolean) => {
              if (!nextOpen) workspacePickerDismissedAt.current = Date.now();
              setWorkspacePickerOpen(nextOpen);
            }}
            hasChevron={false}
            button={{
              label: workspaceLabel,
              icon: props.selectedWorkspace ? (
                <FolderOpen size={16} aria-hidden="true" />
              ) : (
                <Folder size={16} aria-hidden="true" />
              ),
              endContent: (
                <ChevronDown
                  size={12}
                  className="workspace-picker-chevron"
                  aria-hidden="true"
                />
              ),
              size: "sm",
              variant: "ghost",
              className: "workspace-picker",
            }}
            items={workspaceItems}
            menuWidth={240}
            placement="below"
            alignment="start"
          />
          {controlled && planMode && (
            <DropdownMenu
              button={{
                label: effectivePlanActive
                  ? t("composerPlan")
                  : t("standardMode"),
                icon: effectivePlanActive ? (
                  <ListChecks aria-hidden="true" />
                ) : (
                  <Bot aria-hidden="true" />
                ),
                endContent: (
                  <ChevronDown
                    size={14}
                    className="workspace-picker-chevron"
                    aria-hidden="true"
                  />
                ),
                className: "workspace-picker hero-mode-picker",
                size: "sm",
                variant: "ghost",
                isDisabled: planDisabled,
              }}
              items={[false, true].map((enabled) => ({
                id: enabled ? "plan" : "standard",
                label: t(enabled ? "composerPlan" : "standardMode"),
                icon: enabled ? <ListChecks /> : <Bot />,
                endContent:
                  enabled === planActive ? <Check size={16} /> : undefined,
                onClick: () => {
                  if (!planDisabled && enabled !== planActive)
                    void props.actions.selectPlanMode(enabled);
                },
              }))}
              placement="below"
              alignment="start"
              menuWidth={184}
              hasChevron
            />
          )}
        </div>
      )}
      <form
        className={`composer composer-m02 ${props.selectedWorkspace ? "" : "dormant card-workspace-trigger"} ${dragActive ? "is-dragging" : ""}`}
        onSubmit={(event) => void send(event)}
        onPointerDown={
          workspaceTrigger
            ? (event) => {
                event.stopPropagation();
              }
            : undefined
        }
        onClick={
          workspaceTrigger
            ? (event) => {
                if (
                  event.target instanceof Element &&
                  (!event.currentTarget.contains(event.target) ||
                    event.target.closest(
                      ".composer-action-menu, .slash-command-menu, .model-selector",
                    ))
                )
                  return;
                requestWorkspace();
              }
            : undefined
        }
        onKeyDown={
          workspaceTrigger
            ? (event) => {
                if (
                  event.target === event.currentTarget &&
                  (event.key === "Enter" || event.key === " ")
                ) {
                  event.preventDefault();
                  requestWorkspace();
                }
              }
            : undefined
        }
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (!contextEntryAvailable) return;
          setDragActive(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (!contextEntryAvailable) return;
          event.dataTransfer.dropEffect = "copy";
          setDragActive(true);
        }}
        onDragLeave={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next))
            return;
          setDragActive(false);
        }}
        onDrop={(event) => {
          setDragActive(false);
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          if (!contextEntryAvailable) return;
          void stageFiles(event.dataTransfer.files);
        }}
      >
        <ComposerActionMenu
          key={`actions:${renderedOwnerKey}`}
          open={Boolean(actionMenu)}
          viewKey={actionMenu ?? undefined}
          items={actionItems}
          onClose={closeActionMenu}
        />
        <input
          ref={imagePicker}
          className="sr-only"
          type="file"
          multiple
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            if (event.currentTarget.files)
              void stageFiles(event.currentTarget.files);
          }}
        />
        <div className="composer-attachments" ref={attachmentShelf}>
          <DraftImagePreview
            ownerKey={renderedOwnerKey}
            images={images}
            onRemove={(id) => {
              if (
                updateDraft({
                  images: currentDraft.current.images.filter(
                    (item) => item.id !== id,
                  ),
                })
              )
                setAttachmentError(null);
            }}
          />
          <DraftFilePreview
            ownerKey={renderedOwnerKey}
            files={files}
            onRemove={(id) => {
              if (
                updateDraft({
                  files: (currentDraft.current.files ?? []).filter(
                    (item) => item.id !== id,
                  ),
                })
              )
                setAttachmentError(null);
            }}
          />
        </div>
        {attachmentError && (
          <p className="composer-attachment-error" role="alert">
            {attachmentError}
          </p>
        )}
        {draftStorage.status === "failed" && (
          <p className="composer-attachment-error" role="status">
            {t("draftStorageUnavailable")}{" "}
            <button
              type="button"
              onClick={() => {
                void draftMemory.retryStorage().then(() => {
                  const restored = draftMemory.read(draftOwner.current.key);
                  currentDraft.current = restored;
                  restoreCaret.current = true;
                  setDraft(restored);
                });
              }}
            >
              {t("draftStorageRetry")}
            </button>
          </p>
        )}
        {draftStorage.invalid && (
          <p className="composer-attachment-error" role="status">
            {t("draftStorageInvalid")}
          </p>
        )}
        {attachmentBusy && <p role="status">{t("imageAttachmentsLoading")}</p>}
        {commandError && (
          <p className="composer-attachment-error" role="alert">
            {commandError}
          </p>
        )}
        {promptTooLong && (
          <p
            id="composer-prompt-length-error"
            className="composer-attachment-error"
            role="alert"
          >
            {t("promptTooLong", {
              count: promptLength,
              limit: WEB_PROMPT_MAX_TEXT_LENGTH,
            })}
          </p>
        )}
        {dragActive && (
          <div className="composer-drop-overlay" aria-hidden="true">
            <ImagePlus />
            <span>{t("dropImagesHere")}</span>
          </div>
        )}
        <div className="composer-editor">
          <ComposerEditor
            ref={editorRef}
            id={editorId}
            ownerKey={renderedOwnerKey}
            prompt={prompt}
            caret={cursor}
            disabled={disabled}
            readOnly={!props.selectedWorkspace}
            placeholder={placeholder}
            ariaLabel={
              workspaceTrigger ? t("selectWorkspace") : t("describeTask")
            }
            ariaInvalid={promptTooLong || undefined}
            ariaDescribedBy={
              promptTooLong ? "composer-prompt-length-error" : undefined
            }
            ariaControls={
              commandListVisible
                ? slashCommandListId
                : mentionMenuOpen && mentionItems.length > 0
                  ? mentionListId
                  : undefined
            }
            ariaActiveDescendant={
              commandListVisible && filteredCommands[activeCommand]
                ? slashCommandOptionId(activeCommand)
                : mentionMenuOpen && mentionItems[activeMention]
                  ? mentionOptionId(activeMention)
                  : undefined
            }
            claimedCommand={claimedCommand}
            sessionPaths={sessionPaths}
            filePreview={
              viewedSession && !props.sessionSwitching && props.onPreviewFile
                ? {
                    label: t("previewFileAttachment"),
                    open: props.onPreviewFile,
                  }
                : undefined
            }
            removeChipLabel={isZh ? "移除" : "Remove"}
            onDraftChange={(nextPrompt, nextCaret, meta) => {
              const previous =
                meta?.commandClaim === undefined
                  ? leadingCommandName
                  : meta.commandClaim;
              const candidate =
                previous && nextPrompt.startsWith(`/${previous}`)
                  ? previous
                  : /^\/([^\s/]+)\s/u.exec(nextPrompt)?.[1];
              if (
                !updateDraft({
                  prompt: nextPrompt,
                  caret: nextCaret,
                  commandName:
                    candidate && isClaimableCommandName(candidate)
                      ? candidate
                      : undefined,
                })
              )
                return false;
              setCommandError(null);
              setMenuDismissed(false);
              setMentionDismissed(false);
              return true;
            }}
            onCaretChange={(nextCaret) => {
              updateDraft({ caret: nextCaret });
            }}
            onFocus={() => {
              setComposerFocused(true);
              setMenuDismissed(false);
              setMentionDismissed(false);
            }}
            onBlur={() => setComposerFocused(false)}
            onPasteFiles={(pastedFiles) => {
              if (!contextEntryAvailable) return;
              void stageFiles(pastedFiles);
            }}
            onKeyDown={(event, selection) => {
              if (
                workspaceTrigger &&
                (event.key === "Enter" || event.key === " ")
              ) {
                event.preventDefault();
                requestWorkspace();
                return;
              }
              if (
                !claimedCommand &&
                (event.key === " " || event.key === "Tab") &&
                !event.shiftKey &&
                !event.ctrlKey &&
                !event.altKey &&
                !event.metaKey
              ) {
                const before = prompt.slice(0, selection.start);
                const slashMatch = /^\/([^\s/]+)$/u.exec(before);
                if (slashMatch) {
                  const candidate = slashMatch[1]!;
                  if (
                    event.key === "Tab" &&
                    commandMenuOpen &&
                    filteredCommands[activeCommand]?.availability ===
                      "available"
                  ) {
                    event.preventDefault();
                    completeCommand(filteredCommands[activeCommand]);
                    return;
                  }
                  if (isClaimableCommandName(candidate)) {
                    event.preventDefault();
                    const nextPrompt =
                      before + " " + prompt.slice(selection.end);
                    const nextCaret = before.length + 1;
                    if (
                      updateDraft({
                        prompt: nextPrompt,
                        caret: nextCaret,
                        commandName: candidate,
                      })
                    ) {
                      setCommandError(null);
                      setMenuDismissed(true);
                      editorRef.current?.setSelection(nextCaret, nextCaret);
                    }
                    return;
                  }
                }
              }
              if (commandMenuOpen) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  moveCommand(event.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMenuDismissed(true);
                  return;
                }
                if (event.key === "Tab") {
                  const command = filteredCommands[activeCommand];
                  if (
                    !event.shiftKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.metaKey &&
                    command?.availability === "available"
                  ) {
                    event.preventDefault();
                    completeCommand(command);
                  }
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  const command = filteredCommands[activeCommand];
                  if (command) {
                    event.preventDefault();
                    completeCommand(command);
                    return;
                  }
                  if (filteredCommands.length > 0) {
                    event.preventDefault();
                    return;
                  }
                }
              }
              if (mentionMenuOpen) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  moveMention(event.key === "ArrowDown" ? 1 : -1);
                  return;
                }
                if (
                  event.key === "Escape" ||
                  (event.key === "Tab" &&
                    event.shiftKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.metaKey)
                ) {
                  event.preventDefault();
                  setMentionDismissed(true);
                  return;
                }
                if (
                  (event.key === "Tab" ||
                    (event.key === "Enter" && !event.shiftKey)) &&
                  !event.ctrlKey &&
                  !event.altKey &&
                  !event.metaKey
                ) {
                  if (mentionLoading) {
                    event.preventDefault();
                    return;
                  }
                  const item = mentionItems[activeMention];
                  if (item) {
                    event.preventDefault();
                    completeMention(
                      item,
                      event.key === "Tab" ? "browse" : "reference",
                    );
                    return;
                  }
                }
              }
              if (
                (event.key === "ArrowUp" || event.key === "ArrowDown") &&
                !event.shiftKey &&
                !event.ctrlKey &&
                !event.altKey &&
                !event.metaKey &&
                recallPrompt(event.key, selection)
              ) {
                event.preventDefault();
                return;
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void send(undefined, event.metaKey || event.ctrlKey);
              }
            }}
          />
        </div>
        <MentionMenu
          open={mentionMenuOpen}
          activeIndex={activeMention}
          items={mentionItems}
          loading={mentionLoading}
          error={mentionError}
          preferBelow={props.landing}
          onSelect={setActiveMention}
          onComplete={completeMention}
        />
        <SlashCommandMenu
          key={`commands:${renderedOwnerKey}`}
          open={commandMenuOpen}
          activeIndex={activeCommand}
          commandDiscovery={commandDiscovery}
          commands={filteredCommands}
          draft={Boolean(props.workspaceDraft)}
          preferBelow={props.landing}
          onComplete={completeCommand}
          onSelect={setActiveCommand}
        />
        <div className="composer-toolbar">
          <div className="composer-toolbar-context">
            {(contextEntryAvailable || workspaceTrigger) && (
              <Tooltip
                content={t(workspaceTrigger ? "selectWorkspace" : "addContext")}
                placement="above"
              >
                <button
                  ref={contextTrigger}
                  type="button"
                  className="composer-context-trigger icon-button"
                  aria-label={t("addContext")}
                  aria-haspopup="menu"
                  aria-expanded={actionMenu !== null}
                  aria-controls={
                    actionMenu ? "composer-action-menu" : undefined
                  }
                  onClick={() => {
                    if (workspaceTrigger) return;
                    setMenuDismissed(true);
                    setActionMenu(actionMenu ? null : "main");
                  }}
                >
                  <Plus />
                </button>
              </Tooltip>
            )}
            {!props.landing &&
              viewedSession &&
              !effectivePlanActive &&
              (props.onWorkspaceFiles ? (
                <Tooltip content={workspaceHint} placement="above">
                  <button
                    type="button"
                    className="composer-workspace-label"
                    aria-label={`${t("openWorkspaceFiles")} · ${workspaceLabel}`}
                    aria-description={workspaceTarget}
                    onClick={props.onWorkspaceFiles}
                    disabled={props.sessionSwitching}
                  >
                    {workspaceBadge}
                  </button>
                </Tooltip>
              ) : (
                <span
                  className="composer-workspace-label"
                  title={workspaceTarget}
                >
                  {workspaceBadge}
                </span>
              ))}
            {effectivePlanActive && (
              <Tooltip
                content={
                  planActive && planMode
                    ? t(`planMode_${planMode}`)
                    : t("planModeExit")
                }
                placement="above"
              >
                <button
                  type="button"
                  className="dsh-plan-pill is-active"
                  aria-label={t("planModeExit")}
                  aria-description={
                    planActive && planMode
                      ? t(`planMode_${planMode}`)
                      : undefined
                  }
                  title={t("planModeExit")}
                  aria-pressed={true}
                  disabled={planDisabled}
                  onClick={() => void props.actions.selectPlanMode(false)}
                >
                  <span className="dsh-plan-glyph" aria-hidden="true">
                    <ListChecks className="dsh-plan-rest-glyph" size={14} />
                    <CircleX className="dsh-plan-hover-glyph" size={14} />
                  </span>
                  <span>{t("composerPlan")}</span>
                </button>
              </Tooltip>
            )}
          </div>
          <div className="composer-toolbar-controls">
            <div
              className="model-picker-wrap"
              hidden={Boolean(selected && !active && !props.workspaceDraft)}
              title={
                thinkingDisabledReason ? t(thinkingDisabledReason) : undefined
              }
              data-level={confirmed ?? "none"}
              data-pending={pending !== null}
              data-warning={weak}
            >
              <ModelPicker
                snapshot={props.snapshot}
                openRequest={modelOpenRequest}
                currentModel={currentModel}
                draftModel={props.draftModel}
                modelSearch={modelSearch}
                modelSelectionPending={Boolean(props.modelSelectionPending)}
                promptAdmissionPending={props.promptAdmissionPending}
                sessionSwitching={props.sessionSwitching}
                liveRunning={running}
                workspaceDraft={Boolean(props.workspaceDraft)}
                thinkingPendingLevel={pending}
                thinkingNeedsSession={thinkingNeedsSession}
                thinkingDisabledReason={thinkingDisabledReason}
                onOpenProviders={props.onOpenProviders}
                actions={props.actions}
              />
            </div>
            {(canCompose ||
              workspaceTrigger ||
              canStop ||
              props.executionControl) && (
              <div
                className="composer-send-group"
                data-has-draft={
                  Boolean(prompt.trim() || images.length || files.length) ||
                  undefined
                }
              >
                {canSteer && (
                  <DropdownMenu
                    button={{
                      className: "composer-delivery-trigger",
                      label: t(
                        selectedSteering ? "steerCurrentTurn" : "sendNextTurn",
                      ),
                      children: (
                        <span className="composer-delivery-label">
                          {t(
                            selectedSteering
                              ? "steerCurrentTurn"
                              : "sendNextTurn",
                          )}
                        </span>
                      ),
                      "aria-label": t(
                        selectedSteering ? "steerCurrentTurn" : "sendNextTurn",
                      ),
                      tooltip: t(
                        selectedSteering ? "steerCurrentTurn" : "sendNextTurn",
                      ),
                      icon: selectedSteering ? (
                        <Target aria-hidden="true" />
                      ) : (
                        <CornerDownRight aria-hidden="true" />
                      ),
                      variant: "ghost",
                      size: "sm",
                      isDisabled:
                        props.promptAdmissionPending ||
                        Boolean(props.promptAdmissionRecovery),
                    }}
                    items={[
                      {
                        id: "followUp",
                        label: t("sendNextTurn"),
                        onClick: () => {
                          if (!activeTurn) return;
                          setDeliveryOverride({
                            ownerKey: renderedOwnerKey,
                            expectedTurnCommandId: activeTurn.commandId,
                            mode: "followUp",
                          });
                          setCommandError(null);
                        },
                      },
                      {
                        id: "steer",
                        label: t("steerCurrentTurn"),
                        isDisabled: !canSteer,
                        onClick: () => {
                          if (!canSteer || !activeTurn) return;
                          setDeliveryOverride({
                            ownerKey: renderedOwnerKey,
                            expectedTurnCommandId: activeTurn.commandId,
                            mode: "steer",
                          });
                          setCommandError(null);
                        },
                      },
                    ]}
                    placement="above"
                    alignment="end"
                    hasChevron
                  />
                )}
                {props.executionControl}
                {canStop && (
                  <Tooltip content={t("stopTurn")} placement="above">
                    <button
                      className="send-button stop-button"
                      type="button"
                      aria-label={t("stopTurn")}
                      disabled={
                        props.turnCancellationPending || props.sessionSwitching
                      }
                      onClick={() => void props.actions.cancelActiveTurn()}
                    >
                      <Square aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                {(!canStop ||
                  Boolean(prompt.trim() || images.length || files.length)) &&
                  (() => {
                    const sendButtonLabel = t("send");
                    return (
                      <Tooltip
                        content={
                          compacting
                            ? t("compactionDraftHelp")
                            : selectedSteering
                              ? t("steerCurrentTurn")
                              : canSteer
                                ? t("sendNextTurn")
                                : sendButtonLabel
                        }
                        placement="above"
                      >
                        <button
                          className="send-button"
                          type="submit"
                          aria-label={sendButtonLabel}
                          disabled={
                            attachmentBusy ||
                            props.sessionSwitching ||
                            props.modelSelectionPending ||
                            props.thinkingPendingLevel !== null ||
                            !canCompose ||
                            !props.selectedWorkspace ||
                            props.promptAdmissionPending ||
                            promptTooLong ||
                            props.planSelectionPending ||
                            Boolean(props.promptAdmissionRecovery) ||
                            Boolean(props.promptAdmissionResolution) ||
                            (!prompt.trim() &&
                              images.length === 0 &&
                              files.length === 0)
                          }
                        >
                          {props.sessionSwitching && props.workspaceDraft ? (
                            <LoaderCircle className="send-spinner" />
                          ) : (
                            <ArrowUp />
                          )}
                        </button>
                      </Tooltip>
                    );
                  })()}
              </div>
            )}
          </div>
        </div>
        <div
          className="composer-hint"
          data-visible={showHint}
          aria-live="polite"
        >
          {canCompose ? hint : null}
        </div>
      </form>
      {props.footerDock ? (
        <div className="dsh-composer-footer-dock">{props.footerDock}</div>
      ) : null}
      <FileReferenceDialog
        open={fileReferenceOpen}
        sessionId={active ? selected?.id : undefined}
        onClose={() => setFileReferenceOpen(false)}
        onInsert={insertFileReference}
      />
    </div>
  );
}
