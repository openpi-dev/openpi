import { act, fireEvent } from "@testing-library/react";

// Exercise real contenteditable input and Selection events. A chip contributes
// its complete source text, including a file link target, not its visual label.
function source(node: Node): string {
  if (node instanceof HTMLElement && node.dataset.composerRaw !== undefined)
    return node.dataset.composerRaw;
  if (node.nodeType === Node.TEXT_NODE)
    return (node.textContent ?? "").replace(/\u200B/gu, "");
  return Array.from(node.childNodes, source).join("");
}

export function readPrompt(editor: HTMLElement) {
  if (!editor.hasAttribute("data-composer-input"))
    throw new Error("Expected the composer editor");
  return Array.from(editor.children, source).join("\n");
}

export function isPromptDisabled(editor: HTMLElement) {
  return editor.getAttribute("aria-disabled") === "true";
}

export function isPromptReadOnly(editor: HTMLElement) {
  return editor.getAttribute("aria-readonly") === "true";
}

export function selectPrompt(editor: HTMLElement, start: number, end = start) {
  const point = (offset: number): [Node, number] => {
    for (const line of editor.children) {
      for (const node of line.childNodes) {
        const length = source(node).length;
        if (offset <= length && node instanceof Text)
          return [node, offset + node.length - length];
        if (offset < length) throw new Error("Selection inside an atomic chip");
        offset -= length;
      }
      if (offset === 0) return [line, line.childNodes.length];
      offset -= 1;
    }
    throw new Error("Selection outside prompt");
  };
  const range = document.createRange();
  range.setStart(...point(start));
  range.setEnd(...point(end));
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(range);
}

export function enterPrompt(
  editor: HTMLElement,
  value: string,
  start = value.length,
  end = start,
) {
  if (!editor.hasAttribute("data-composer-input"))
    throw new Error("Expected the composer editor");
  act(() => editor.focus());
  editor.replaceChildren(
    ...value.split("\n").map((text) => {
      const p = document.createElement("p");
      p.append(document.createTextNode(text));
      return p;
    }),
  );
  selectPrompt(editor, start, end);
  fireEvent.input(editor, { inputType: "insertText" });
}

function cursor(editor: HTMLElement, end: boolean) {
  const range = window.getSelection()!.getRangeAt(0);
  const prefix = document.createRange();
  prefix.selectNodeContents(editor);
  const node = end ? range.endContainer : range.startContainer;
  if (!editor.contains(node)) throw new Error("Caret outside editor");
  prefix.setEnd(node, end ? range.endOffset : range.startOffset);
  return Array.from(prefix.cloneContents().children, source).join("\n").length;
}
export const promptStart = (editor: HTMLElement) => cursor(editor, false);
export const promptEnd = (editor: HTMLElement) => cursor(editor, true);
