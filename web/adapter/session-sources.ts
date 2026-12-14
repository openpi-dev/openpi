import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  sourceReferenceTokens,
  type WebSessionSource,
} from "../protocol/session-sources.ts";

export function collectSessionSources(branch: readonly SessionEntry[]) {
  const sources: WebSessionSource[] = [];
  const seen = new Set<string>();
  const appendTextSources = (
    entryId: string,
    partIndex: number,
    text: string,
  ) => {
    if (!text.includes("](<")) return false;
    const links = sourceReferenceTokens(text);
    for (let linkIndex = 0; linkIndex < links.length; linkIndex++) {
      const link = links[linkIndex]!;
      if (seen.has(link.reference)) continue;
      seen.add(link.reference);
      let name = link.name;
      try {
        const path = decodeURIComponent(link.reference);
        if (name === path) name = path.split(/[\\/]/u).at(-1) || path;
      } catch {
        // A custom label or malformed escape remains ordinary visible text.
      }
      sources.push({
        id: `${entryId}:${partIndex}:${linkIndex}`,
        entryId,
        partIndex,
        kind: "file",
        name: name.slice(0, 255),
        reference: link.reference,
      });
    }
    return sources.length >= 10_000;
  };

  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") {
      if (appendTextSources(entry.id, 0, content)) {
        return { sources: sources.slice(0, 10_000), truncated: true };
      }
      continue;
    }
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const part = content[partIndex]!;
      if (part.type === "image") {
        const name =
          "name" in part && typeof part.name === "string"
            ? part.name.slice(0, 255)
            : "";
        sources.push({
          id: `${entry.id}:${partIndex}`,
          entryId: entry.id,
          partIndex,
          kind: "image",
          name,
        });
      } else if (part.type === "text") {
        if (appendTextSources(entry.id, partIndex, part.text)) {
          return { sources: sources.slice(0, 10_000), truncated: true };
        }
      }
      if (sources.length >= 10_000) {
        return { sources: sources.slice(0, 10_000), truncated: true };
      }
    }
  }
  return { sources, truncated: false };
}
