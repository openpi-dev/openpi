import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { sourceReferenceTokens } from "../../../../protocol/session-sources.ts";

export interface ClaimedCommand {
  name: string;
  raw: string;
  ghostHint?: string;
}

export interface EditorChipSpan {
  kind: "command" | "file" | "session";
  start: number;
  end: number;
  raw: string;
}

export interface ComposerEditorHandle {
  focus: () => void;
  setSelection: (start: number, end?: number) => void;
  getSelection: () => { start: number; end: number };
}

interface ParsedSegmentText {
  kind: "text";
  text: string;
  start: number;
  end: number;
}

interface ParsedSegmentRef {
  kind: "ref";
  refKind: "file" | "session";
  name: string;
  reference: string;
  decodedTitle: string;
  raw: string;
  start: number;
  end: number;
}

type ParsedLineSegment = ParsedSegmentText | ParsedSegmentRef;

const PASSIVE_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "Unidentified",
  "Process",
]);

interface SelectedCommandChip {
  raw: string;
  start: number;
  end: number;
  isBackward: boolean;
}

interface EditorHistoryEntry {
  ownerKey: string;
  prompt: string;
  caret: number;
  commandClaim: string | null;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createSvgIcon(kind: "file" | "session" | "close") {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (kind === "close") {
    svg.setAttribute("width", "11");
    svg.setAttribute("height", "11");
    for (const d of ["M18 6 6 18", "m6 6 12 12"]) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", d);
      svg.appendChild(path);
    }
    return svg;
  }
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("class", "dsh-ref-chip-icon");
  if (kind === "session") {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute(
      "d",
      "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
    );
    svg.appendChild(path);
    return svg;
  }
  for (const d of [
    "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
    "M14 2v4a2 2 0 0 0 2 2h4",
  ]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

function findReferenceTokens(line: string, lineOffset: number) {
  const tokens: Array<{
    name: string;
    reference: string;
    start: number;
    end: number;
  }> = [];
  for (const token of sourceReferenceTokens(line)) {
    tokens.push({
      name: token.name,
      reference: token.reference,
      start: lineOffset + token.start,
      end: lineOffset + token.end,
    });
  }
  for (const match of line.matchAll(
    /(?<!!)\[((?:\\.|[^\]\\\r\n])*)\]\(<(session:[^<>\r\n]+)>\)/gu,
  )) {
    const start = lineOffset + match.index;
    const end = start + match[0].length;
    if (tokens.some((item) => start < item.end && end > item.start)) continue;
    tokens.push({
      name: match[1]!.replace(/\\([\\[\]])/gu, "$1"),
      reference: match[2]!,
      start,
      end,
    });
  }
  tokens.sort((a, b) => a.start - b.start);
  return tokens;
}

export function parsePromptModel(
  prompt: string,
  claimedCommand: ClaimedCommand | null,
  sessionPaths: ReadonlySet<string>,
) {
  const chips: EditorChipSpan[] = [];
  const commandRaw = claimedCommand ? claimedCommand.raw.trimEnd() : "";
  const hasCommand =
    Boolean(claimedCommand) &&
    commandRaw.length > 0 &&
    prompt.startsWith(commandRaw);
  const bodyStart = hasCommand ? commandRaw.length : 0;
  if (hasCommand && claimedCommand) {
    chips.push({
      kind: "command",
      start: 0,
      end: bodyStart,
      raw: commandRaw,
    });
  }
  const body = prompt.slice(bodyStart);
  const rawLines = body.split("\n");
  const lines: ParsedLineSegment[][] = [];
  let cursor = bodyStart;
  for (const rawLine of rawLines) {
    const tokens = findReferenceTokens(rawLine, cursor);
    const segments: ParsedLineSegment[] = [];
    let pos = cursor;
    for (const token of tokens) {
      if (token.start > pos) {
        segments.push({
          kind: "text",
          text: prompt.slice(pos, token.start),
          start: pos,
          end: token.start,
        });
      }
      let decoded = token.reference;
      try {
        decoded = decodeURIComponent(token.reference);
      } catch {
        // Keep raw reference when malformed.
      }
      const refKind: "file" | "session" =
        token.reference.startsWith("session:") ||
        sessionPaths.has(decoded) ||
        sessionPaths.has(token.reference)
          ? "session"
          : "file";
      const raw = prompt.slice(token.start, token.end);
      segments.push({
        kind: "ref",
        refKind,
        name: token.name,
        reference: token.reference,
        decodedTitle:
          refKind === "session" && decoded.startsWith("session:")
            ? token.name
            : decoded,
        raw,
        start: token.start,
        end: token.end,
      });
      chips.push({
        kind: refKind,
        start: token.start,
        end: token.end,
        raw,
      });
      pos = token.end;
    }
    if (pos < cursor + rawLine.length) {
      segments.push({
        kind: "text",
        text: prompt.slice(pos, cursor + rawLine.length),
        start: pos,
        end: cursor + rawLine.length,
      });
    }
    lines.push(segments);
    cursor += rawLine.length + 1;
  }
  return {
    command:
      hasCommand && claimedCommand
        ? { ...claimedCommand, raw: commandRaw }
        : null,
    lines,
    chips,
    bodyEmpty: body.trim().length === 0 && !body.includes("\n"),
  };
}

function serializeParagraph(paragraph: Element): string {
  let out = "";
  for (const child of Array.from(paragraph.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += (child.textContent ?? "").replace(/\u200B/gu, "");
    } else if (child instanceof HTMLElement) {
      if (child.dataset.composerRaw !== undefined) {
        out += child.dataset.composerRaw;
      } else if (child.tagName === "BR") {
        // Empty line marker contributes nothing inside a paragraph.
      } else {
        out += serializeParagraph(child);
      }
    }
  }
  return out;
}

function serializeEditorDOM(root: HTMLElement): {
  prompt: string;
  selection: { start: number; end: number };
} {
  const blocks = Array.from(root.children).filter(
    (node): node is HTMLElement =>
      node.tagName === "P" || node.tagName === "DIV",
  );
  const parts: string[] = [];
  if (blocks.length === 0) {
    parts.push(serializeParagraph(root));
  } else {
    for (const block of blocks) {
      parts.push(serializeParagraph(block));
    }
  }
  const prompt = parts.join("\n");
  const selection = readSelectionOffsets(root, prompt.length);
  return { prompt, selection };
}

function nodeRawLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? "").replace(/\u200B/gu, "").length;
  }
  if (node instanceof HTMLElement) {
    if (node.dataset.composerRaw !== undefined) {
      return node.dataset.composerRaw.length;
    }
    if (node.tagName === "BR") return 0;
    let total = 0;
    for (const child of Array.from(node.childNodes)) {
      total += nodeRawLength(child);
    }
    return total;
  }
  return 0;
}

function canonicalOffsetOfDomPoint(
  root: HTMLElement,
  targetNode: Node | null,
  targetOffset: number,
  fallbackLength: number,
): number {
  if (!targetNode || !root.contains(targetNode)) return fallbackLength;
  const blocks = Array.from(root.children).filter(
    (node): node is HTMLElement =>
      node.tagName === "P" || node.tagName === "DIV",
  );
  if (blocks.length === 0) {
    if (targetNode === root) {
      let sum = 0;
      const kids = Array.from(root.childNodes);
      for (let i = 0; i < Math.min(targetOffset, kids.length); i++) {
        sum += nodeRawLength(kids[i]!);
      }
      return sum;
    }
    return fallbackLength;
  }
  if (targetNode === root) {
    let sum = 0;
    for (let i = 0; i < Math.min(targetOffset, blocks.length); i++) {
      if (i > 0) sum += 1;
      sum += nodeRawLength(blocks[i]!);
    }
    if (targetOffset > 0 && targetOffset < blocks.length) sum += 1;
    return sum;
  }
  let offset = 0;
  for (let b = 0; b < blocks.length; b++) {
    if (b > 0) offset += 1;
    const block = blocks[b]!;
    if (!block.contains(targetNode)) {
      offset += nodeRawLength(block);
      continue;
    }
    if (targetNode === block) {
      const kids = Array.from(block.childNodes);
      for (let i = 0; i < Math.min(targetOffset, kids.length); i++) {
        offset += nodeRawLength(kids[i]!);
      }
      return offset;
    }
    for (const child of Array.from(block.childNodes)) {
      if (child === targetNode) {
        if (child.nodeType === Node.TEXT_NODE) {
          const text = child.textContent ?? "";
          const prefix = text.slice(0, targetOffset).replace(/\u200B/gu, "");
          return offset + prefix.length;
        }
        return offset + (targetOffset > 0 ? nodeRawLength(child) : 0);
      }
      if (child instanceof HTMLElement && child.contains(targetNode)) {
        return offset + nodeRawLength(child);
      }
      offset += nodeRawLength(child);
    }
    return offset;
  }
  return fallbackLength;
}

function readSelectionOffsets(
  root: HTMLElement,
  fallbackLength: number,
): { start: number; end: number } {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) {
    return { start: fallbackLength, end: fallbackLength };
  }
  const range = sel.getRangeAt(0);
  if (
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer)
  ) {
    return { start: fallbackLength, end: fallbackLength };
  }
  const a = canonicalOffsetOfDomPoint(
    root,
    range.startContainer,
    range.startOffset,
    fallbackLength,
  );
  const b = range.collapsed
    ? a
    : canonicalOffsetOfDomPoint(
        root,
        range.endContainer,
        range.endOffset,
        fallbackLength,
      );
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

function domPointOfCanonicalOffset(
  root: HTMLElement,
  targetOffset: number,
): { node: Node; offset: number } | null {
  const blocks = Array.from(root.children).filter(
    (node): node is HTMLElement =>
      node.tagName === "P" || node.tagName === "DIV",
  );
  if (blocks.length === 0) return null;
  let pos = 0;
  for (let b = 0; b < blocks.length; b++) {
    if (b > 0) pos += 1;
    const block = blocks[b]!;
    const blockLen = nodeRawLength(block);
    if (targetOffset <= pos + blockLen || b === blocks.length - 1) {
      const kids = Array.from(block.childNodes);
      for (let i = 0; i < kids.length; i++) {
        const child = kids[i]!;
        if (child.nodeType === Node.TEXT_NODE) {
          const text = child.textContent ?? "";
          const cleanLen = text.replace(/\u200B/gu, "").length;
          if (targetOffset <= pos + cleanLen) {
            return {
              node: child,
              offset: Math.max(0, Math.min(text.length, targetOffset - pos)),
            };
          }
          pos += cleanLen;
        } else if (child instanceof HTMLElement) {
          if (child.dataset.composerRaw !== undefined) {
            const len = child.dataset.composerRaw.length;
            if (targetOffset <= pos) {
              return { node: block, offset: i };
            }
            if (targetOffset <= pos + len) {
              const next = kids[i + 1];
              if (next?.nodeType === Node.TEXT_NODE) {
                return { node: next, offset: 0 };
              }
              return { node: block, offset: i + 1 };
            }
            pos += len;
          } else if (child.tagName === "BR") {
            return { node: block, offset: i };
          }
        }
      }
      return { node: block, offset: kids.length };
    }
    pos += blockLen;
  }
  return null;
}

function applyDomSelection(root: HTMLElement, start: number, end = start) {
  const sel = window.getSelection();
  if (!sel) return;
  const startPoint = domPointOfCanonicalOffset(root, start);
  const endPoint =
    end === start ? startPoint : domPointOfCanonicalOffset(root, end);
  if (!startPoint || !endPoint) return;
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  sel.removeAllRanges();
  sel.addRange(range);
  const scroller = root.closest(".dsh-composer-scroll");
  if (
    scroller instanceof HTMLElement &&
    typeof range.getBoundingClientRect === "function"
  ) {
    const caretRect = range.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (caretRect.height > 0 && scrollerRect.height > 0) {
      if (caretRect.bottom > scrollerRect.bottom) {
        scroller.scrollTop += caretRect.bottom - scrollerRect.bottom + 4;
      } else if (caretRect.top < scrollerRect.top) {
        scroller.scrollTop -= scrollerRect.top - caretRect.top + 4;
      }
    }
  }
}

export const ComposerEditor = forwardRef<
  ComposerEditorHandle,
  {
    id: string;
    ownerKey?: string;
    prompt: string;
    caret: number;
    disabled: boolean;
    readOnly: boolean;
    placeholder: string;
    ariaLabel: string;
    ariaInvalid?: boolean;
    ariaDescribedBy?: string;
    ariaControls?: string;
    ariaActiveDescendant?: string;
    claimedCommand: ClaimedCommand | null;
    sessionPaths: ReadonlySet<string>;
    removeChipLabel: string;
    filePreview?: { label: string; open: (reference: string) => void };
    onDraftChange: (
      prompt: string,
      caret: number,
      meta?: { commandClaim?: string | null },
    ) => boolean;
    onCaretChange: (caret: number) => void;
    onFocus: () => void;
    onBlur: () => void;
    onPasteFiles: (files: File[]) => void;
    onKeyDown: (
      event: React.KeyboardEvent<HTMLDivElement>,
      selection: { start: number; end: number },
    ) => void;
  }
>(function ComposerEditor(props, ref) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const [selectedChip, setSelectedChip] = useState<SelectedCommandChip | null>(
    null,
  );
  const selectedChipRef = useRef<SelectedCommandChip | null>(null);
  const syncedState = useRef<{ prompt: string; signature: string } | null>(
    null,
  );
  const desiredSelection = useRef<{ start: number; end: number } | null>(null);
  const ownerKey = props.ownerKey ?? "";
  // Popup focus changes the document's selection. Retain the last range only
  // for the exact draft whose text it addresses.
  const savedRange = useRef<{
    ownerKey: string;
    prompt: string;
    start: number;
    end: number;
  } | null>(null);
  const rememberRange = () => {
    const el = surfaceRef.current;
    const sel = window.getSelection();
    if (
      !el ||
      !sel?.rangeCount ||
      !el.contains(sel.anchorNode) ||
      !el.contains(sel.focusNode)
    )
      return;
    savedRange.current = {
      ownerKey,
      prompt: props.prompt,
      ...readSelectionOffsets(el, props.prompt.length),
    };
  };
  const undoStackRef = useRef<EditorHistoryEntry[]>([]);
  const redoStackRef = useRef<EditorHistoryEntry[]>([]);
  const lastCommittedRef = useRef<EditorHistoryEntry>({
    ownerKey,
    prompt: props.prompt,
    caret: props.caret,
    commandClaim: props.claimedCommand?.name ?? null,
  });
  const caretBeforeInputRef = useRef<number | null>(null);

  const parsed = parsePromptModel(
    props.prompt,
    props.claimedCommand,
    props.sessionPaths,
  );
  const editable = !props.disabled && !props.readOnly;
  const syncChipSelectionDom = useCallback(
    (next: SelectedCommandChip | null) => {
      const el = surfaceRef.current;
      if (!el) return;
      el.toggleAttribute("data-composer-chip-selected", next !== null);
      const cmdChip = el.querySelector<HTMLElement>(".dsh-command-chip");
      if (cmdChip) {
        const active =
          next !== null && cmdChip.dataset.composerRaw === next.raw;
        cmdChip.classList.toggle("is-selected", active);
        if (active) {
          cmdChip.setAttribute("data-selected", "true");
        } else {
          cmdChip.removeAttribute("data-selected");
        }
      }
    },
    [],
  );

  const setSelectedChipState = useCallback(
    (next: SelectedCommandChip | null) => {
      const prev = selectedChipRef.current;
      if (
        prev?.raw === next?.raw &&
        prev?.start === next?.start &&
        prev?.end === next?.end &&
        prev?.isBackward === next?.isBackward
      ) {
        syncChipSelectionDom(next);
        return;
      }
      selectedChipRef.current = next;
      setSelectedChip(next);
      syncChipSelectionDom(next);
    },
    [syncChipSelectionDom],
  );

  const clearSelectedChip = useCallback(() => {
    if (selectedChipRef.current === null) return;
    setSelectedChipState(null);
  }, [setSelectedChipState]);
  const previewLabel = editable ? props.filePreview?.label : undefined;
  const signature = JSON.stringify({
    previewLabel,
    removeLabel: props.removeChipLabel,
    cmd: parsed.command?.raw ?? null,
    hint: parsed.command?.ghostHint ?? null,
    chips: parsed.chips.map((c) => [c.kind, c.start, c.end]),
  });

  useImperativeHandle(ref, () => ({
    focus() {
      const el = surfaceRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      const target = desiredSelection.current ?? {
        start: props.caret,
        end: props.caret,
      };
      desiredSelection.current = null;
      applyDomSelection(el, target.start, target.end);
    },
    setSelection(start: number, end = start) {
      desiredSelection.current = { start, end };
      if (surfaceRef.current && document.activeElement === surfaceRef.current) {
        applyDomSelection(surfaceRef.current, start, end);
        desiredSelection.current = null;
      }
    },
    getSelection() {
      rememberRange();
      const range = savedRange.current;
      return range?.ownerKey === ownerKey && range.prompt === props.prompt
        ? { start: range.start, end: range.end }
        : { start: props.caret, end: props.caret };
    },
  }));

  useLayoutEffect(() => {
    const currentClaim = parsed.command?.name ?? null;
    if (lastCommittedRef.current.ownerKey !== ownerKey) {
      const viewport = surfaceRef.current?.closest<HTMLElement>(
        ".dsh-composer-scroll",
      );
      if (viewport) viewport.scrollTop = 0;
      savedRange.current = null;
      desiredSelection.current = null;
      syncedState.current = null;
      undoStackRef.current = [];
      redoStackRef.current = [];
      lastCommittedRef.current = {
        ownerKey,
        prompt: props.prompt,
        caret: props.caret,
        commandClaim: currentClaim,
      };
    } else if (lastCommittedRef.current.prompt !== props.prompt) {
      savedRange.current = null;
      desiredSelection.current = null;
      if (props.prompt === "" && lastCommittedRef.current.prompt !== "") {
        undoStackRef.current = [];
        redoStackRef.current = [];
      } else {
        const prev = lastCommittedRef.current;
        const top = undoStackRef.current[undoStackRef.current.length - 1];
        if (
          !top ||
          top.prompt !== prev.prompt ||
          top.commandClaim !== prev.commandClaim
        ) {
          undoStackRef.current.push(prev);
          if (undoStackRef.current.length > 100) undoStackRef.current.shift();
        }
        redoStackRef.current = [];
      }
      lastCommittedRef.current = {
        ownerKey,
        prompt: props.prompt,
        caret: props.caret,
        commandClaim: currentClaim,
      };
    } else {
      lastCommittedRef.current = {
        ...lastCommittedRef.current,
        caret: props.caret,
        commandClaim: currentClaim,
      };
    }

    const el = surfaceRef.current;
    if (!el || composingRef.current) return;
    const needsRebuild =
      syncedState.current === null ||
      syncedState.current.prompt !== props.prompt ||
      syncedState.current.signature !== signature;
    if (!needsRebuild) {
      const firstP = el.querySelector("p");
      if (firstP instanceof HTMLElement) {
        if (parsed.command && parsed.bodyEmpty && parsed.command.ghostHint) {
          firstP.dataset.ghostHint = parsed.command.ghostHint;
        } else {
          delete firstP.dataset.ghostHint;
        }
      }
      if (desiredSelection.current && document.activeElement === el) {
        applyDomSelection(
          el,
          desiredSelection.current.start,
          desiredSelection.current.end,
        );
        desiredSelection.current = null;
      }
      const currentSelected = selectedChipRef.current;
      if (currentSelected !== null) {
        const stillValid =
          editable &&
          parsed.chips.some(
            (chip) =>
              chip.kind === "command" &&
              chip.raw === currentSelected.raw &&
              chip.start === currentSelected.start &&
              chip.end === currentSelected.end,
          );
        if (!stillValid) {
          selectedChipRef.current = null;
          setSelectedChip(null);
          syncChipSelectionDom(null);
        } else {
          syncChipSelectionDom(currentSelected);
        }
      } else {
        syncChipSelectionDom(null);
      }
      return;
    }

    const fragment = document.createDocumentFragment();
    for (let i = 0; i < parsed.lines.length; i++) {
      const line = parsed.lines[i]!;
      const p = document.createElement("p");
      if (i === 0 && parsed.command) {
        const commandToken = parsed.command.raw;
        const chip = document.createElement("span");
        chip.className = "dsh-command-chip";
        chip.setAttribute("contenteditable", "false");
        chip.dataset.composerCommand = parsed.command.name;
        chip.dataset.composerToken = commandToken;
        chip.dataset.composerRaw = commandToken;
        const label = document.createElement("span");
        label.className = "dsh-command-chip-label";
        label.textContent = `/${parsed.command.name}`;
        chip.appendChild(label);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "dsh-chip-remove";
        remove.tabIndex = -1;
        remove.setAttribute(
          "aria-label",
          `${props.removeChipLabel} /${parsed.command.name}`,
        );
        remove.dataset.chipRemove = "command";
        remove.dataset.chipStart = "0";
        remove.dataset.chipEnd = String(parsed.command.raw.length);
        remove.appendChild(createSvgIcon("close"));
        chip.appendChild(remove);
        p.appendChild(chip);
        if (parsed.bodyEmpty && parsed.command.ghostHint) {
          p.dataset.ghostHint = parsed.command.ghostHint;
        }
      }
      let lastWasChip = i === 0 && Boolean(parsed.command);
      for (const seg of line) {
        if (seg.kind === "text") {
          p.appendChild(document.createTextNode(seg.text));
          lastWasChip = false;
        } else {
          if (lastWasChip) p.appendChild(document.createTextNode(""));
          const chip = document.createElement("span");
          chip.className = "dsh-ref-chip";
          chip.setAttribute("contenteditable", "false");
          chip.dataset.composerChip = seg.refKind;
          chip.dataset.composerRaw = seg.raw;
          chip.title = seg.decodedTitle;
          let contents: HTMLElement = chip;
          if (seg.refKind === "file" && previewLabel) {
            const preview = document.createElement("button");
            preview.type = "button";
            preview.className = "dsh-ref-open";
            preview.dataset.chipPreview = String(seg.start);
            preview.setAttribute("aria-label", `${previewLabel} ${seg.name}`);
            chip.appendChild(preview);
            contents = preview;
          }
          contents.appendChild(createSvgIcon(seg.refKind));
          const label = document.createElement("span");
          label.className = "dsh-ref-chip-label";
          label.textContent = seg.name;
          contents.appendChild(label);
          const remove = document.createElement("button");
          remove.type = "button";
          remove.className = "dsh-chip-remove";
          remove.tabIndex = -1;
          remove.setAttribute(
            "aria-label",
            `${props.removeChipLabel} ${seg.name}`,
          );
          remove.dataset.chipRemove = seg.refKind;
          remove.dataset.chipStart = String(seg.start);
          remove.dataset.chipEnd = String(seg.end);
          remove.appendChild(createSvgIcon("close"));
          chip.appendChild(remove);
          p.appendChild(chip);
          lastWasChip = true;
        }
      }
      if (lastWasChip) {
        p.appendChild(document.createTextNode(""));
      } else if (p.childNodes.length === 0) {
        p.appendChild(document.createElement("br"));
      }
      fragment.appendChild(p);
    }

    el.replaceChildren(fragment);
    syncedState.current = { prompt: props.prompt, signature };

    const target = desiredSelection.current ?? {
      start: props.caret,
      end: props.caret,
    };
    if (document.activeElement === el) {
      desiredSelection.current = null;
      applyDomSelection(el, target.start, target.end);
    } else {
      desiredSelection.current = target;
    }
    const currentSelected = selectedChipRef.current;
    if (currentSelected !== null) {
      const stillValid =
        editable &&
        parsed.chips.some(
          (chip) =>
            chip.kind === "command" &&
            chip.raw === currentSelected.raw &&
            chip.start === currentSelected.start &&
            chip.end === currentSelected.end,
        );
      if (!stillValid) {
        selectedChipRef.current = null;
        setSelectedChip(null);
        syncChipSelectionDom(null);
      } else {
        syncChipSelectionDom(currentSelected);
      }
    } else {
      syncChipSelectionDom(null);
    }
  }, [
    ownerKey,
    props.prompt,
    props.caret,
    props.removeChipLabel,
    previewLabel,
    signature,
    parsed,
    editable,
    syncChipSelectionDom,
  ]);

  useEffect(() => {
    if (selectedChip === null) return;
    const onSelectionChange = () => {
      const el = surfaceRef.current;
      if (!el || document.activeElement !== el) {
        clearSelectedChip();
        return;
      }
      const sel = readSelectionOffsets(el, props.prompt.length);
      const expectedCaret = selectedChip.isBackward
        ? selectedChip.end
        : selectedChip.start;
      if (sel.start !== sel.end || sel.start !== expectedCaret) {
        clearSelectedChip();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [selectedChip, props.prompt.length, clearSelectedChip]);

  const pushUndoSnapshot = (entry: EditorHistoryEntry) => {
    const top = undoStackRef.current[undoStackRef.current.length - 1];
    if (
      top &&
      top.ownerKey === entry.ownerKey &&
      top.prompt === entry.prompt &&
      top.commandClaim === entry.commandClaim
    ) {
      return;
    }
    undoStackRef.current.push(entry);
    if (undoStackRef.current.length > 100) undoStackRef.current.shift();
  };

  const performHistoryStep = (direction: "undo" | "redo"): boolean => {
    if (!editable) return false;
    const source =
      direction === "undo" ? undoStackRef.current : redoStackRef.current;
    const target =
      direction === "undo" ? redoStackRef.current : undoStackRef.current;
    const entry = source.pop();
    if (!entry) return false;
    const currentCaret = surfaceRef.current
      ? readSelectionOffsets(surfaceRef.current, props.prompt.length).start
      : props.caret;
    const currentSnapshot: EditorHistoryEntry = {
      ownerKey,
      prompt: props.prompt,
      caret: currentCaret,
      commandClaim: parsed.command?.name ?? null,
    };
    const prevCommitted = lastCommittedRef.current;
    lastCommittedRef.current = {
      ownerKey: entry.ownerKey,
      prompt: entry.prompt,
      caret: entry.caret,
      commandClaim: entry.commandClaim,
    };
    desiredSelection.current = { start: entry.caret, end: entry.caret };
    clearSelectedChip();
    const accepted = props.onDraftChange(entry.prompt, entry.caret, {
      commandClaim: entry.commandClaim,
    });
    if (!accepted) {
      lastCommittedRef.current = prevCommitted;
      desiredSelection.current = null;
      source.push(entry);
      return false;
    }
    target.push(currentSnapshot);
    if (target.length > 100) target.shift();
    return true;
  };

  const syncFromDOM = () => {
    const el = surfaceRef.current;
    if (!el || composingRef.current) return;
    const { prompt: nextPrompt, selection } = serializeEditorDOM(el);
    savedRange.current = { ownerKey, prompt: nextPrompt, ...selection };
    syncedState.current = { prompt: nextPrompt, signature };
    if (nextPrompt === props.prompt) {
      caretBeforeInputRef.current = null;
      if (selection.start !== props.caret) {
        props.onCaretChange(selection.start);
      }
      return;
    }
    const prevCommitted = lastCommittedRef.current;
    const preCaret = caretBeforeInputRef.current ?? prevCommitted.caret;
    caretBeforeInputRef.current = null;
    const nextClaim =
      parsed.command &&
      nextPrompt.startsWith(parsed.command.raw) &&
      el.querySelector<HTMLElement>("[data-composer-command]")?.dataset
        .composerCommand === parsed.command.name
        ? parsed.command.name
        : null;
    const prevUndoLength = undoStackRef.current.length;
    const prevRedo = redoStackRef.current;
    pushUndoSnapshot({ ...prevCommitted, caret: preCaret });
    redoStackRef.current = [];
    lastCommittedRef.current = {
      ownerKey,
      prompt: nextPrompt,
      caret: selection.start,
      commandClaim: nextClaim,
    };
    const accepted = props.onDraftChange(nextPrompt, selection.start, {
      commandClaim: nextClaim,
    });
    if (!accepted) {
      syncedState.current = null;
      lastCommittedRef.current = prevCommitted;
      undoStackRef.current.length = prevUndoLength;
      redoStackRef.current = prevRedo;
    }
  };

  const replaceCanonicalRange = (
    start: number,
    end: number,
    insertion: string,
    nextCaret = start + insertion.length,
    commandClaimOverride?: string | null,
  ) => {
    const nextPrompt =
      props.prompt.slice(0, start) + insertion + props.prompt.slice(end);
    const displacedCommand =
      parsed.command !== null && start < parsed.command.raw.length;
    const nextClaim =
      commandClaimOverride !== undefined
        ? commandClaimOverride
        : displacedCommand
          ? null
          : (parsed.command?.name ?? null);
    const currentCaret = surfaceRef.current
      ? readSelectionOffsets(surfaceRef.current, props.prompt.length).start
      : props.caret;
    const prevCommitted = lastCommittedRef.current;
    const prevUndoLength = undoStackRef.current.length;
    const prevRedo = redoStackRef.current;
    pushUndoSnapshot({ ...prevCommitted, caret: currentCaret });
    redoStackRef.current = [];
    lastCommittedRef.current = {
      ownerKey,
      prompt: nextPrompt,
      caret: nextCaret,
      commandClaim: nextClaim,
    };
    desiredSelection.current = { start: nextCaret, end: nextCaret };
    const meta =
      commandClaimOverride !== undefined || displacedCommand
        ? { commandClaim: nextClaim }
        : undefined;
    const accepted = props.onDraftChange(nextPrompt, nextCaret, meta);
    if (!accepted) {
      desiredSelection.current = null;
      lastCommittedRef.current = prevCommitted;
      undoStackRef.current.length = prevUndoLength;
      redoStackRef.current = prevRedo;
    }
  };

  const handleCharacterDeletion = (
    isBackward: boolean,
    event: { preventDefault: () => void },
  ): boolean => {
    if (!editable) return false;
    const selection = surfaceRef.current
      ? readSelectionOffsets(surfaceRef.current, props.prompt.length)
      : { start: props.caret, end: props.caret };

    if (selection.start === selection.end) {
      const chip = parsed.chips.find((item) =>
        isBackward
          ? item.end === selection.start
          : item.start === selection.start,
      );
      if (!chip) {
        clearSelectedChip();
        return false;
      }
      if (chip.kind === "command") {
        const current = selectedChipRef.current;
        if (
          current &&
          current.raw === chip.raw &&
          current.start === chip.start &&
          current.end === chip.end &&
          current.isBackward === isBackward
        ) {
          event.preventDefault();
          clearSelectedChip();
          replaceCanonicalRange(chip.start, chip.end, "", chip.start, null);
          return true;
        }
        event.preventDefault();
        setSelectedChipState({
          raw: chip.raw,
          start: chip.start,
          end: chip.end,
          isBackward,
        });
        return true;
      }
      event.preventDefault();
      clearSelectedChip();
      replaceCanonicalRange(chip.start, chip.end, "", chip.start);
      return true;
    }

    clearSelectedChip();
    let start = selection.start;
    let end = selection.end;
    let touchesChip = false;
    let touchesCommandChip = false;
    for (const chip of parsed.chips) {
      if (chip.start < end && chip.end > start) {
        touchesChip = true;
        if (chip.kind === "command") touchesCommandChip = true;
        start = Math.min(start, chip.start);
        end = Math.max(end, chip.end);
      }
    }
    if (touchesChip) {
      event.preventDefault();
      replaceCanonicalRange(
        start,
        end,
        "",
        start,
        touchesCommandChip ? null : undefined,
      );
      return true;
    }
    return false;
  };

  const beforeInputRef = useRef<(event: InputEvent) => void>(() => {});
  beforeInputRef.current = (event: InputEvent) => {
    const isComposing = composingRef.current || Boolean(event.isComposing);
    if (isComposing) return;
    if (surfaceRef.current) {
      caretBeforeInputRef.current = readSelectionOffsets(
        surfaceRef.current,
        props.prompt.length,
      ).start;
    }
    const inputType = event.inputType;
    if (inputType === "deleteContentBackward") {
      handleCharacterDeletion(true, event);
      return;
    }
    if (inputType === "deleteContentForward") {
      handleCharacterDeletion(false, event);
      return;
    }
    if (inputType === "historyUndo") {
      if (editable) {
        event.preventDefault();
        clearSelectedChip();
        performHistoryStep("undo");
      }
      return;
    }
    if (inputType === "historyRedo") {
      if (editable) {
        event.preventDefault();
        clearSelectedChip();
        performHistoryStep("redo");
      }
      return;
    }
    if (inputType) {
      clearSelectedChip();
    }
  };

  useEffect(() => {
    const el = surfaceRef.current;
    if (!el) return;
    const listener = (event: InputEvent) => {
      beforeInputRef.current(event);
    };
    el.addEventListener("beforeinput", listener);
    return () => {
      el.removeEventListener("beforeinput", listener);
    };
  }, []);

  const isEmpty = props.prompt.length === 0;

  return (
    <div className="dsh-composer-scroll">
      <div className="dsh-composer-grow">
        {/* biome-ignore lint/a11y/useSemanticElements: contentEditable inline chip editor requires div role="textbox" */}
        <div
          id={props.id}
          ref={surfaceRef}
          className={`dsh-composer-surface${props.disabled ? " is-disabled" : ""}`}
          contentEditable={editable}
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-placeholder={props.placeholder}
          data-composer-input=""
          data-composer-composing={composing ? "" : undefined}
          data-composer-chip-selected={selectedChip ? "" : undefined}
          aria-label={props.ariaLabel}
          aria-disabled={props.disabled || undefined}
          aria-readonly={props.readOnly || undefined}
          aria-invalid={props.ariaInvalid || undefined}
          aria-describedby={props.ariaDescribedBy}
          aria-autocomplete="list"
          aria-controls={props.ariaControls}
          aria-activedescendant={props.ariaActiveDescendant}
          tabIndex={props.disabled ? -1 : 0}
          onInput={() => {
            clearSelectedChip();
            syncFromDOM();
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            setComposing(true);
            clearSelectedChip();
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            setComposing(false);
            syncFromDOM();
          }}
          onMouseDown={(event) => {
            clearSelectedChip();
            const target = event.target;
            if (
              target instanceof Element &&
              target.closest("[data-chip-remove], [data-chip-preview]")
            ) {
              event.preventDefault();
            }
          }}
          onClick={(event) => {
            clearSelectedChip();
            const target = event.target;
            if (target instanceof Element) {
              const preview = target.closest<HTMLButtonElement>(
                "[data-chip-preview]",
              );
              if (preview) {
                event.preventDefault();
                event.stopPropagation();
                if (
                  !editable ||
                  !props.filePreview ||
                  composingRef.current ||
                  event.button !== 0 ||
                  event.detail > 1 ||
                  event.shiftKey ||
                  event.altKey ||
                  event.metaKey ||
                  event.ctrlKey
                )
                  return;
                const selection = window.getSelection();
                if (
                  selection &&
                  !selection.isCollapsed &&
                  event.currentTarget.contains(selection.anchorNode)
                )
                  return;
                // Resolve against the current parsed draft, never a path supplied by editable DOM.
                const start = Number(preview.dataset.chipPreview);
                for (const line of parsed.lines) {
                  const segment = line.find((item) => item.start === start);
                  if (segment?.kind === "ref" && segment.refKind === "file") {
                    props.filePreview.open(segment.reference);
                    break;
                  }
                }
                return;
              }
              const removeButton =
                target.closest<HTMLElement>("[data-chip-remove]");
              if (removeButton) {
                event.preventDefault();
                event.stopPropagation();
                if (!editable) return;
                const start = Number(removeButton.dataset.chipStart);
                const end = Number(removeButton.dataset.chipEnd);
                if (
                  Number.isSafeInteger(start) &&
                  Number.isSafeInteger(end) &&
                  end >= start
                ) {
                  replaceCanonicalRange(
                    start,
                    end,
                    "",
                    start,
                    removeButton.dataset.chipRemove === "command"
                      ? null
                      : undefined,
                  );
                  surfaceRef.current?.focus({ preventScroll: true });
                }
                return;
              }
            }
            if (surfaceRef.current && editable) {
              const sel = readSelectionOffsets(
                surfaceRef.current,
                props.prompt.length,
              );
              props.onCaretChange(sel.start);
            }
          }}
          onKeyUp={(event) => {
            if (event.target !== event.currentTarget) return;
            if (composingRef.current || !surfaceRef.current) return;
            const sel = readSelectionOffsets(
              surfaceRef.current,
              props.prompt.length,
            );
            if (sel.start !== props.caret) props.onCaretChange(sel.start);
          }}
          onFocus={() => {
            if (surfaceRef.current && desiredSelection.current) {
              const el = surfaceRef.current;
              const range = desiredSelection.current;
              applyDomSelection(el, range.start, range.end);
              desiredSelection.current = null;
              // Some contenteditable hosts install a default range on the
              // root after focus dispatch. Leave any user selection alone.
              queueMicrotask(() => {
                const sel = window.getSelection();
                if (
                  document.activeElement === el &&
                  lastCommittedRef.current.ownerKey === ownerKey &&
                  lastCommittedRef.current.prompt === props.prompt &&
                  sel?.isCollapsed &&
                  sel.anchorNode === el &&
                  sel.anchorOffset === 0
                )
                  applyDomSelection(el, range.start, range.end);
              });
            }
            props.onFocus();
          }}
          onSelect={rememberRange}
          onBlur={() => {
            rememberRange();
            clearSelectedChip();
            props.onBlur();
          }}
          onCopy={(event) => {
            if (!surfaceRef.current) return;
            const sel = readSelectionOffsets(
              surfaceRef.current,
              props.prompt.length,
            );
            if (sel.start === sel.end) return;
            const slice = props.prompt.slice(sel.start, sel.end);
            if (slice) {
              event.preventDefault();
              event.clipboardData.setData("text/plain", slice);
            }
          }}
          onCut={(event) => {
            clearSelectedChip();
            if (!editable || !surfaceRef.current) return;
            const sel = readSelectionOffsets(
              surfaceRef.current,
              props.prompt.length,
            );
            if (sel.start === sel.end) return;
            const slice = props.prompt.slice(sel.start, sel.end);
            if (slice) {
              event.preventDefault();
              event.clipboardData.setData("text/plain", slice);
              replaceCanonicalRange(sel.start, sel.end, "", sel.start);
            }
          }}
          onPaste={(event) => {
            clearSelectedChip();
            if (!editable) return;
            const files = Array.from(event.clipboardData.files);
            if (files.length === 0) {
              for (const item of Array.from(event.clipboardData.items ?? [])) {
                const file = item.kind === "file" ? item.getAsFile() : null;
                if (file) files.push(file);
              }
            }
            const plain = event.clipboardData.getData("text/plain");
            if (files.length > 0) {
              if (!plain) event.preventDefault();
              props.onPasteFiles(files);
              if (!plain) return;
            }
            if (plain && surfaceRef.current) {
              event.preventDefault();
              const sel = readSelectionOffsets(
                surfaceRef.current,
                props.prompt.length,
              );
              let start = sel.start;
              let end = sel.end;
              for (const chip of parsed.chips) {
                if (chip.start < end && chip.end > start) {
                  start = Math.min(start, chip.start);
                  end = Math.max(end, chip.end);
                }
              }
              replaceCanonicalRange(start, end, plain, start + plain.length);
            }
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (
              event.nativeEvent.isComposing ||
              composingRef.current ||
              event.nativeEvent.keyCode === 229
            ) {
              return;
            }
            const selection = surfaceRef.current
              ? readSelectionOffsets(surfaceRef.current, props.prompt.length)
              : { start: props.caret, end: props.caret };
            caretBeforeInputRef.current = selection.start;

            const isMod = (event.metaKey || event.ctrlKey) && !event.altKey;
            const lowerKey = event.key.toLowerCase();
            if (editable && isMod && !event.shiftKey && lowerKey === "z") {
              event.preventDefault();
              clearSelectedChip();
              performHistoryStep("undo");
              return;
            }
            if (
              editable &&
              isMod &&
              ((event.shiftKey && lowerKey === "z") ||
                (!event.shiftKey && lowerKey === "y"))
            ) {
              event.preventDefault();
              clearSelectedChip();
              performHistoryStep("redo");
              return;
            }

            if (
              editable &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey &&
              (event.key === "Backspace" || event.key === "Delete")
            ) {
              if (handleCharacterDeletion(event.key === "Backspace", event)) {
                return;
              }
            } else if (!PASSIVE_KEYS.has(event.key)) {
              clearSelectedChip();
            }

            props.onKeyDown(event, selection);
            if (event.defaultPrevented) return;

            if (editable && event.key === "Enter" && event.shiftKey) {
              event.preventDefault();
              replaceCanonicalRange(
                selection.start,
                selection.end,
                "\n",
                selection.start + 1,
              );
            }
          }}
        />
        {isEmpty && !composing && (
          <div className="dsh-composer-placeholder" aria-hidden="true">
            {props.placeholder}
          </div>
        )}
      </div>
    </div>
  );
});
