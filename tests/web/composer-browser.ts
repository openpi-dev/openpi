import { expect, type Locator } from "@playwright/test";

// A paragraph break is one newline. Resolve a chip to its full source so the
// checks retain link targets, whitespace and trailing empty lines.
export function readComposerPrompt(input: Locator) {
  return input.evaluate((editor) => {
    if (!editor.hasAttribute("data-composer-input"))
      throw new Error("Expected the composer editor");
    const copy = editor.cloneNode(true) as HTMLElement;
    for (const chip of copy.querySelectorAll<HTMLElement>(
      "[data-composer-raw]",
    ))
      chip.replaceWith(chip.dataset.composerRaw!);
    const lines = Array.from(copy.children, (line) => line.textContent ?? "");
    return (lines.length ? lines.join("\n") : (copy.textContent ?? "")).replace(
      /\u200B/gu,
      "",
    );
  });
}

export async function expectPrompt(input: Locator, expected: string | RegExp) {
  const value = expect.poll(() => readComposerPrompt(input));
  if (typeof expected === "string") await value.toBe(expected);
  else await value.toMatch(expected);
}

export async function placePromptCaret(input: Locator, offset: number) {
  await input.evaluate((editor, at) => {
    const text = document
      .createTreeWalker(editor, NodeFilter.SHOW_TEXT)
      .nextNode();
    if (!(text instanceof Text))
      throw new Error("Expected a plain text prompt");
    window.getSelection()!.collapse(text, at);
  }, offset);
}
