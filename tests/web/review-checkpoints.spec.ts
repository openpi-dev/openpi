import { expect, it, vi } from "vitest";
import { ReviewCheckpoints } from "../../web/ui/src/features/review/review-checkpoints.ts";
const text = (value = "a") => ({
  available: true as const,
  text: value,
  gitBase: "blob",
  contentIdentity: "hash",
  bytes: new TextEncoder().encode(value).length,
});
it("charges UTF-8 bytes and metadata, refreshes recency, bounds eviction records and replaces entries", () => {
  const store = new ReviewCheckpoints();
  store.reset("scope");
  const mark = (i: number, value = "a") =>
    store.mark("scope", String(i), true, text(value));
  for (let i = 0; i < 64; i++) mark(i);
  store.observe("scope", "0", text(), "r");
  mark(64);
  expect(store.lookup("scope", "0").entry?.bytes).toEqual(new Uint8Array([97]));
  expect(store.lookup("scope", "1").reason).toBe("evicted");
  mark(1, "雪");
  expect(store.lookup("scope", "1").entry?.bytes.length).toBe(3);
  for (let i = 65; i < 135; i++) mark(i);
  expect(store.lookup("scope", "2").reason).toBe("missing");
  const max = "é".repeat(131072);
  for (let i = 0; i < 16; i++) mark(i, max);
  expect(store.paths("scope")).toHaveLength(15);
  expect(store.lookup("scope", "0").reason).toBe("evicted");
  mark(15, max + "a");
  expect(store.lookup("scope", "15").reason).toBe("too_large");
  mark(14, "a\n".repeat(5001));
  expect(store.lookup("scope", "14").reason).toBe("too_large");
});
it("discards incompatible preimages and refuses late writes from the previous comparison", () => {
  const store = new ReviewCheckpoints();
  store.reset("branch");
  store.mark("branch", "x", true, text());
  expect(
    store.lookup("branch", "x", { ...text(), gitBase: "other" }).entry,
  ).toBeUndefined();
  store.observe("branch", "x", { ...text(), gitBase: "other" }, "r");
  expect(store.lookup("branch", "x").reason).toBe("scope");
  store.reset("unstaged");
  store.mark("branch", "x", true, text());
  expect(store.paths("unstaged")).toEqual([]);
});
it("serializes captures, caps the queue at eight and cancels unmarked and switched intents", async () => {
  const store = new ReviewCheckpoints();
  store.reset("a");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = vi.fn(async () => {
    await gate;
    return {
      path: "0",
      reviewText: text(),
      diff: "",
      diffTruncated: false,
      status: "modified" as const,
      additions: 1,
      deletions: 1,
    };
  });
  for (let i = 0; i < 10; i++)
    store.mark("a", String(i), true, undefined, read);
  expect(read).toHaveBeenCalledTimes(1);
  expect(store.lookup("a", "8").reason).toBe("pending");
  expect(store.lookup("a", "9").reason).toBe("incomplete");
  store.mark("a", "0", false);
  store.reset("b");
  store.reset("a");
  release();
  await gate;
  await Promise.resolve();
  expect(store.paths("a")).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});
