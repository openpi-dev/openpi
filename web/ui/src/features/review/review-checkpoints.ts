import type {
  WebReviewText,
  WebGitReviewFile,
} from "../../../../protocol/types.ts";
import { boundedBytes } from "./incremental-diff.ts";

type Reason =
  | Extract<WebReviewText, { available: false }>["reason"]
  | "evicted"
  | "scope"
  | "pending"
  | "missing";
type Checkpoint = {
  gitBase: string;
  contentIdentity: string;
  bytes: Uint8Array;
  cost: number;
  changedRevision?: string;
};
type Request = {
  path: string;
  controller: AbortController;
  read: (signal: AbortSignal) => Promise<WebGitReviewFile | undefined>;
};
const LIMIT = 4 * 1024 * 1024;

export class ReviewCheckpoints {
  private scope?: string;
  private entries = new Map<string, Checkpoint>();
  private reasons = new Map<string, Reason>();
  private total = 0;
  private active?: Request;
  private queue: Request[] = [];
  private listeners = new Set<() => void>();
  private version = 0;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.version;
  private notify() {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  reset(scope?: string) {
    if (this.scope === scope) return;
    this.scope = scope;
    this.active?.controller.abort();
    this.queue = [];
    this.entries.clear();
    this.reasons.clear();
    this.total = 0;
    this.notify();
  }

  paths(scope?: string) {
    return scope && scope === this.scope ? [...this.entries.keys()] : [];
  }

  lookup(scope: string | undefined, path: string, current?: WebReviewText) {
    if (!scope || this.scope !== scope) return { reason: "scope" } as const;
    if (current && !current.available) return { reason: current.reason };
    const entry = this.entries.get(path);
    if (entry && current?.available && entry.gitBase !== current.gitBase)
      return { reason: "scope" } as const;
    return entry
      ? { entry }
      : { reason: this.reasons.get(path) ?? ("missing" as const) };
  }

  observe(
    scope: string,
    path: string,
    current: WebReviewText,
    revision: string,
  ) {
    if (scope !== this.scope) return;
    const entry = this.entries.get(path);
    if (!entry) return;
    // A transient transport or budget failure says nothing about the base.
    if (
      !current.available &&
      current.reason !== "deleted" &&
      current.reason !== "renamed"
    )
      return;
    if (!current.available || entry.gitBase !== current.gitBase) {
      this.remove(path);
      this.reason(path, current.available ? "scope" : current.reason);
      return;
    }
    this.entries.delete(path);
    this.entries.set(path, entry);
    const changed =
      current.contentIdentity !== entry.contentIdentity ? revision : undefined;
    if (entry.changedRevision !== changed) {
      entry.changedRevision = changed;
      this.notify();
    }
  }

  private remove(path: string) {
    const entry = this.entries.get(path);
    if (entry) this.total -= entry.cost;
    this.entries.delete(path);
    this.reasons.delete(path);
    if (this.active?.path === path) this.active.controller.abort();
    this.queue = this.queue.filter((job) => job.path !== path);
  }

  private reason(path: string, reason: Reason) {
    this.reasons.delete(path);
    if (this.reasons.size >= 64)
      this.reasons.delete(this.reasons.keys().next().value!);
    this.reasons.set(path, reason);
    this.notify();
  }

  mark(
    scope: string,
    path: string,
    checked: boolean,
    text?: WebReviewText,
    read?: Request["read"],
  ) {
    if (!scope || this.scope !== scope) return;
    this.remove(path);
    if (!checked) return this.notify();
    if (text) return this.save(path, text);
    if (!read || this.queue.length >= 8) return this.reason(path, "incomplete");
    this.queue.push({ path, read, controller: new AbortController() });
    this.reason(path, "pending");
    void this.drain();
  }

  private async drain() {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    this.active = job;
    const { signal } = job.controller;
    try {
      const file = await job.read(signal);
      if (!signal.aborted)
        this.save(
          job.path,
          file?.path === job.path ? file.reviewText : undefined,
        );
    } catch {
      if (!signal.aborted) this.reason(job.path, "concurrent_change");
    } finally {
      this.active = undefined;
      void this.drain();
    }
  }

  private save(path: string, text?: WebReviewText) {
    if (!text?.available)
      return this.reason(path, text?.reason ?? "incomplete");
    const bytes = boundedBytes(text.text);
    if (!bytes || bytes.length !== text.bytes)
      return this.reason(path, "too_large");
    const { gitBase, contentIdentity } = text;
    const cost =
      bytes.length +
      2 * (path.length + gitBase.length + contentIdentity.length + 64);
    if (!gitBase || !contentIdentity || cost > LIMIT)
      return this.reason(path, "incomplete");
    while (this.entries.size >= 64 || this.total + cost > LIMIT) {
      const oldest = this.entries.keys().next().value!;
      this.remove(oldest);
      this.reason(oldest, "evicted");
    }
    this.reasons.delete(path);
    this.entries.set(path, { gitBase, contentIdentity, bytes, cost });
    this.total += cost;
    this.notify();
  }
}
