import {
  type CompletionOwner,
  createCompletionInbox,
} from "../../shared/completion-inbox.ts";
import type { ConsumableResultDeliveryQueue } from "../../shared/result-delivery.ts";

export interface SubagentResultDeliveryOptions<T> {
  /** True only when the parent has no run or queued continuation in flight. */
  readonly isIdle: () => boolean;
  /** Deliver one drained batch and wake the parent. */
  readonly deliver: (results: readonly T[], triggerTurn?: boolean) => void;
  readonly canWake?: (result: T) => boolean;
  /** Current Pi Session transcript owner. */
  readonly owner?: () => CompletionOwner | undefined;
}

/**
 * One-shot result delivery for fire-and-forget subagents.
 *
 * The tool contract promises that a settled child re-invokes the parent. A
 * child that settles while the parent is busy therefore remains retractable
 * until the parent's `agent_settled` event, unless its mandate was revoked.
 * Revoked results stay pending until explicit input or consumption. There are two symmetric
 * wake-up edges so no ordering can lose the notification:
 *
 * 1. child settles after the parent became idle -> `defer` flushes now;
 * 2. parent settles after the child -> `parentSettled` flushes the batch.
 *
 * The parent boundary wakes even if an earlier extension handler has already
 * started another turn: Pi queues the follow-up into that active run.
 *
 * The shared inbox is the one-shot gate: `subagent_wait` may consume a result
 * before it is delivered, and whichever path claims first prevents duplicate
 * delivery.
 */
export function subagentDeliveryId(id: string, generation?: number): string {
  return generation !== undefined
    ? `subagent:${id}:gen:${generation}`
    : `subagent:${id}`;
}

export function createSubagentResultDelivery<
  T extends {
    id: string;
    completionGeneration?: number;
    runGeneration?: number;
  },
>(options: SubagentResultDeliveryOptions<T>) {
  const inbox = createCompletionInbox<T>();
  const owner = options.owner ?? (() => ({ sessionId: "test", epoch: 0 }));

  const flush = (explicit = false) => {
    const envelopes = inbox.claim(owner());
    if (envelopes.length === 0) return;
    const held: typeof envelopes = [];
    const ready: typeof envelopes = [];
    for (const envelope of envelopes) {
      const revoked = options.canWake?.(envelope.payload) === false;
      (revoked === explicit ? ready : held).push(envelope);
    }
    if (held.length) inbox.retry(held, owner());
    if (!ready.length) return;
    const results = ready.map((envelope) => envelope.payload);
    try {
      options.deliver(results, !explicit);
      inbox.acknowledge(ready.map((envelope) => envelope.deliveryId));
    } catch (error) {
      // A synchronous session teardown may reject append/send. Preserve the
      // original batch ahead of anything deferred re-entrantly while delivery
      // ran, so a later boundary can retry without loss or reordering.
      inbox.retry(ready, owner());
      throw error;
    }
  };

  const queue = {
    defer(result: T) {
      const currentOwner = owner();
      const generation = result.completionGeneration ?? result.runGeneration;
      inbox.defer(
        {
          deliveryId: subagentDeliveryId(result.id, generation),
          owner: currentOwner ?? { sessionId: "unowned", epoch: 0 },
          producer: "subagent",
          producerId: result.id,
          terminalRef: { kind: "subagent-snapshot", id: result.id },
          wake: "follow-up",
          payload: result,
        },
        currentOwner,
      );
      if (options.isIdle()) flush();
    },
    consume(ids: Iterable<string>) {
      inbox.consume("subagent", ids);
    },
    consumeGenerations(
      items: Iterable<{ readonly id: string; readonly generation?: number }>,
    ) {
      const deliveryIds: string[] = [];
      for (const item of items) {
        deliveryIds.push(subagentDeliveryId(item.id, item.generation));
        deliveryIds.push(`subagent:${item.id}`);
      }
      if (deliveryIds.length > 0) {
        inbox.consumeDeliveryIds(deliveryIds);
      }
    },
    explicitInput() {
      flush(true);
    },
    parentSettled() {
      flush();
    },
    clear() {
      inbox.clear();
    },
    size() {
      return inbox.size();
    },
    hasPending(id: string, generation?: number) {
      return (
        inbox.hasPending(subagentDeliveryId(id, generation)) ||
        inbox.hasPending(`subagent:${id}`)
      );
    },
    inspectDeadLetters: inbox.inspectDeadLetters,
  };
  return queue satisfies ConsumableResultDeliveryQueue<T>;
}
