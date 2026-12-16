import type { WebCapabilityActionRequest } from "../../extensions/shared/web-observer-registry.ts";
import { resolveExplore } from "../../extensions/subagents/src/explore.ts";

// JSON escapes can use six bytes per UTF-16 unit, plus keys and delimiters.
export const SIDE_ACTION_MAX_BYTES = (12000 + 3 * 1000 + 4096 + 128) * 6 + 1024;

export function parseSideAction(
  body: Record<string, unknown>,
): WebCapabilityActionRequest | undefined {
  const { kind, action, prompt, contextual, topic, count, angles, id, text } =
    body;
  if (kind !== "subagents") return;
  if (
    body.sessionPath !== undefined &&
    (typeof body.sessionPath !== "string" ||
      !body.sessionPath ||
      body.sessionPath.length > 4096 ||
      body.sessionPath.includes("\0"))
  )
    return;
  const only = (...fields: string[]) =>
    Object.keys(body).every((key) =>
      ["sessionId", "sessionPath", "kind", "action", ...fields].includes(key),
    );
  const validText = (value: unknown): value is string =>
    typeof value === "string" && !!value.trim() && value.length <= 12000;
  if (action === "spawn-explore" && only("topic", "count", "angles")) {
    try {
      return { kind, action, ...resolveExplore({ topic, count, angles }) };
    } catch {
      return;
    }
  }
  if (
    action === "spawn-btw" &&
    only("prompt", "contextual") &&
    validText(prompt) &&
    (contextual === undefined || typeof contextual === "boolean")
  )
    return {
      kind,
      action,
      prompt: prompt.trim(),
      ...(contextual !== undefined ? { contextual } : {}),
    };
  if (
    typeof id !== "string" ||
    !id ||
    id.length > 160 ||
    /[\u0000-\u001f\u007f]/u.test(id)
  )
    return;
  if (action === "send-btw" && only("id", "text") && validText(text))
    return { kind, action, id, text: text.trim() };
  if (action === "cancel-btw" && only("id")) return { kind, action, id };
  return;
}
