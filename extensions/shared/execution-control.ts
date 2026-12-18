import type { SessionAuthority } from "./execution-authority.ts";
import { observeSessionAdmission } from "./child-execution-admission.ts";

type Request = {
  authorityId: string;
  action: "pauseWrites" | "resumeWrites";
  expectedGeneration?: number;
};
type Owner = Pick<
  SessionAuthority,
  "snapshot" | "subscribe" | "updateChildren" | "pauseWrites" | "resumeWrites"
> &
  Partial<Pick<SessionAuthority, "captureAuthority">>;
type Slot = { owner?: Owner; listeners: Set<() => void> };
const key = Symbol.for("@tt-a1i/openpi/execution-control/v1");
const existing: unknown = Reflect.get(globalThis, key);
if (existing !== undefined && !(existing instanceof WeakMap))
  throw new Error("Incompatible execution control bridge");
const slots: WeakMap<object, Slot> = existing ?? new WeakMap();
if (existing === undefined)
  Object.defineProperty(globalThis, key, { value: slots });

function slot(scope: object) {
  const value: Slot = slots.get(scope) ?? { listeners: new Set() };
  slots.set(scope, value);
  return value;
}

export function registerExecutionControl(scope: object, owner: Owner) {
  if (
    typeof owner.snapshot !== "function" ||
    typeof owner.subscribe !== "function" ||
    typeof owner.updateChildren !== "function"
  )
    throw new Error("Incompatible execution control owner");
  const entry = slot(scope);
  if (entry.owner)
    throw new Error("Session already has an execution control owner");
  let registered = true;
  const notify = () => {
    for (const listener of [...entry.listeners]) {
      try {
        listener();
      } catch {
        /* observe only */
      }
    }
  };
  const stopChildren = observeSessionAdmission(scope, (state) => {
    // Older pools retained across reload can lack capability metadata.
    const { writers = 0, readOnly = 0, held = 0, queued = 0 } = state ?? {};
    owner.updateChildren({
      writers,
      readOnly,
      unknown: held - writers - readOnly,
      queued,
    });
  });
  let unsubscribe;
  try {
    unsubscribe = owner.subscribe(notify);
  } catch (error) {
    stopChildren();
    throw error;
  }
  entry.owner = owner;
  notify();
  return () => {
    if (!registered || entry.owner !== owner) return;
    registered = false;
    entry.owner = undefined;
    try {
      unsubscribe();
    } finally {
      stopChildren();
      notify();
    }
  };
}

export function readExecutionControl(scope: object) {
  return slots.get(scope)?.owner?.snapshot();
}

function reject(
  code:
    | "SESSION_CONFLICT"
    | "EXECUTION_AUTHORITY_CONFLICT"
    | "EXECUTION_AUTHORITY_UNAVAILABLE"
    | "EXECUTION_AUTHORITY_PRECONDITION_REQUIRED",
): never {
  throw Object.assign(new Error(code), {
    code,
    statusCode: code === "EXECUTION_AUTHORITY_UNAVAILABLE" ? 501 : 409,
  });
}

export function controlExecution(scope: object, request: Request) {
  const owner = slots.get(scope)?.owner;
  if (!owner) return reject("EXECUTION_AUTHORITY_UNAVAILABLE");
  const state = owner.snapshot();
  if (state.authorityId !== request.authorityId)
    return reject("SESSION_CONFLICT");
  if (
    request.action === "resumeWrites" &&
    request.expectedGeneration === undefined
  )
    return reject("EXECUTION_AUTHORITY_PRECONDITION_REQUIRED");
  if (
    request.expectedGeneration !== undefined &&
    state.generation !== request.expectedGeneration
  )
    return reject("EXECUTION_AUTHORITY_CONFLICT");
  if (request.action === "pauseWrites" && !state.paused) owner.pauseWrites();
  else if (request.action === "resumeWrites" && state.paused)
    owner.resumeWrites();
  if (slots.get(scope)?.owner !== owner) return reject("SESSION_CONFLICT");
  return owner.snapshot();
}

export function subscribeExecutionControl(scope: object, listener: () => void) {
  const entry = slot(scope);
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export function captureUndoAuthority(scope: object) {
  const owner = slots.get(scope)?.owner;
  const grant = owner?.captureAuthority?.();
  if (!owner || !grant) return;
  return {
    grant,
    pauseWrites: () => owner.pauseWrites(),
    current: () =>
      slots.get(scope)?.owner === owner && grant.isEffectAuthorized(),
  };
}
