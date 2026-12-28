const BOUND_CHILD_SESSION_MANAGERS_KEY = Symbol.for(
  "openpi.boundChildSessionManagers",
);

export function boundChildSessionManagers(): WeakSet<object> {
  const host = globalThis as Record<symbol, WeakSet<object> | undefined>;
  host[BOUND_CHILD_SESSION_MANAGERS_KEY] ??= new WeakSet<object>();
  return host[BOUND_CHILD_SESSION_MANAGERS_KEY]!;
}

export function isBoundChildSessionManager(sessionManager: unknown) {
  if (typeof sessionManager !== "object" || sessionManager === null) {
    return false;
  }
  return boundChildSessionManagers().has(sessionManager);
}

export function releaseBoundChildSessionManager(sessionManager: unknown) {
  if (typeof sessionManager !== "object" || sessionManager === null) return;
  boundChildSessionManagers().delete(sessionManager);
}
