import { expect, it } from "vitest";
import { incrementalDiff } from "../../web/ui/src/features/review/incremental-diff.ts";
import { parseDiffRows } from "../../web/ui/src/features/review/DiffCodePreview.tsx";

function patch(a: string, b: string) {
  const result = incrementalDiff(a, b);
  if (result.kind !== "diff") throw new Error(result.kind);
  return result.diff;
}

it("represents empty sides, mixed line endings, BOM and missing final newline exactly", () => {
  expect(patch("", "A\n")).toBe("@@ -0,0 +1,1 @@\n+A\n");
  expect(patch("A\n", "")).toBe("@@ -1,1 +0,0 @@\n-A\n");
  expect(patch("\uFEFFA\r\nB", "A\nB\n")).toBe(
    "@@ -1,2 +1,2 @@\n-\uFEFFA\r\n-B\n\\ No newline at end of file\n+A\n+B\n",
  );
  expect(incrementalDiff("", "")).toEqual({ kind: "identical" });
});

it("shows a restored hunk alongside a later edit and preserves literal patch markers", () => {
  const result = incrementalDiff("A\nB2\nC\nD\n", "A\nB\nC\nD2\n");
  expect(result).toMatchObject({
    kind: "diff",
    additions: 2,
    deletions: 2,
    diff: "@@ -1,4 +1,4 @@\n A\n-B2\n+B\n C\n-D\n+D2\n",
  });
  expect(
    parseDiffRows(patch("-- old\n", "++ new\n@@\n"))
      .slice(1)
      .map((r) => r.code),
  ).toEqual(["-- old", "++ new", "@@"]);
});

it("applies separated hunks and repeated-line edits back to the exact current lines", () => {
  let seed = 17;
  const next = () => (seed = (seed * 16807) % 2147483647);
  const random = () =>
    Array.from({ length: next() % 42 }, () => ["", "a", "雪"][next() % 3]!);
  for (let i = 0; i < 100; i++) {
    const a = random(),
      b = random();
    const middle = Array(12).fill("keep");
    a.splice(1, 0, ...middle);
    b.splice(1, 0, ...middle);
    const text = (lines: string[]) => lines.map((l) => l + "\n").join("");
    if (text(a) === text(b)) continue;
    const output = [...a];
    let cursor = 0;
    for (const row of parseDiffRows(patch(text(a), text(b)))) {
      if (row.kind === "meta")
        cursor = Number(/\+(\d+)/u.exec(row.code)![1]) - 1;
      else if (row.kind === "added") output.splice(cursor++, 0, row.code);
      else if (row.kind === "removed")
        expect(output.splice(cursor, 1)).toEqual([row.code]);
      else expect(output[cursor++]).toBe(row.code);
    }
    expect(output).toEqual(b);
  }
});

it("refuses excessive work, edit distance, input and output with no partial patch", () => {
  expect(incrementalDiff("a", "b", 1)).toEqual({
    kind: "unavailable",
    reason: "work_limit",
  });
  expect(incrementalDiff("a\n".repeat(257), "b\n".repeat(257)).reason).toBe(
    "work_limit",
  );
  expect(incrementalDiff("a\n".repeat(5001), "").reason).toBe("invalid_text");
  expect(incrementalDiff("a".repeat(262144), "b".repeat(262144)).reason).toBe(
    "output_limit",
  );
});
