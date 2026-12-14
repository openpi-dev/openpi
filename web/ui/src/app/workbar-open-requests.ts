import { useCallback, useRef, useState } from "react";
import type { WorkbarExternalOpenRequest } from "../features/workbar/types.ts";

export type WorkbarOpenInput = Omit<
  WorkbarExternalOpenRequest,
  "revision" | "sessionId" | "sessionPath"
>;

export interface WorkbarRequestSession {
  id: string;
  path: string;
}

/**
 * Page-lifetime monotonic request identities. Clearing a consumed request
 * must never let the next request reuse a revision the Workbar already
 * consumed, so revisions never derive from the (possibly null) last request.
 */
export function useMonotonicRevision() {
  const next = useRef(0);
  return useCallback(() => {
    next.current += 1;
    return next.current;
  }, []);
}

/** One pending external Workbar open request bound to a Session identity. */
export function useWorkbarOpenRequests(nextRevision: () => number) {
  const [request, setRequest] = useState<WorkbarExternalOpenRequest | null>(
    null,
  );
  const open = useCallback(
    (input: WorkbarOpenInput, session: WorkbarRequestSession) => {
      // Allocate outside the state updater: StrictMode may replay updaters.
      const revision = nextRevision();
      setRequest({
        ...input,
        sessionId: session.id,
        sessionPath: session.path,
        revision,
      });
    },
    [nextRevision],
  );
  const consume = useCallback(
    (revision: number) =>
      setRequest((current) =>
        current?.revision === revision ? null : current,
      ),
    [],
  );
  const clear = useCallback(() => setRequest(null), []);
  return { request, open, consume, clear };
}
