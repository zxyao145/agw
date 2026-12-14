import assert from "node:assert/strict";
import test from "node:test";
import { splitDiffRows, unifiedDiffRows } from "./diff-rows";

const patch = [
  "diff --git a/src/example.ts b/src/example.ts",
  "index 1111111..2222222 100644",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,4 +1,4 @@ function example",
  " before();",
  "-old();",
  "-removed();",
  "+new();",
  "+added();",
  "\\ No newline at end of file",
  " after();",
].join("\n");

test("UnifiedDiffRows_PatchWithChanges_RecordsHunksNumbersAndNoNewline", () => {
  const rows = unifiedDiffRows(patch);

  assert.deepEqual(rows[0], {
    type: "hunk",
    header: "@@ -1,4 +1,4 @@",
    context: "function example",
    oldStart: 1,
    oldLines: 4,
    newStart: 1,
    newLines: 4,
  });
  assert.deepEqual(
    rows.slice(1).map((row) => row.type === "line" && row.line),
    [
      { type: "context", content: "before();", oldLine: 1, newLine: 1, noNewline: false },
      { type: "deletion", content: "old();", oldLine: 2, newLine: null, noNewline: false },
      { type: "deletion", content: "removed();", oldLine: 3, newLine: null, noNewline: false },
      { type: "addition", content: "new();", oldLine: null, newLine: 2, noNewline: false },
      { type: "addition", content: "added();", oldLine: null, newLine: 3, noNewline: true },
      { type: "context", content: "after();", oldLine: 4, newLine: 4, noNewline: false },
    ],
  );
});

test("SplitDiffRows_ContinuousChanges_PairsByPositionAndKeepsContext", () => {
  const rows = splitDiffRows(patch);

  assert.deepEqual(rows.slice(1), [
    {
      type: "pair",
      old: { type: "context", content: "before();", oldLine: 1, newLine: 1, noNewline: false },
      new: { type: "context", content: "before();", oldLine: 1, newLine: 1, noNewline: false },
    },
    {
      type: "pair",
      old: { type: "deletion", content: "old();", oldLine: 2, newLine: null, noNewline: false },
      new: { type: "addition", content: "new();", oldLine: null, newLine: 2, noNewline: false },
    },
    {
      type: "pair",
      old: { type: "deletion", content: "removed();", oldLine: 3, newLine: null, noNewline: false },
      new: { type: "addition", content: "added();", oldLine: null, newLine: 3, noNewline: true },
    },
    {
      type: "pair",
      old: { type: "context", content: "after();", oldLine: 4, newLine: 4, noNewline: false },
      new: { type: "context", content: "after();", oldLine: 4, newLine: 4, noNewline: false },
    },
  ]);
});

test("DiffRows_PatchWithoutHunks_ReturnsNoRows", () => {
  const rename = [
    "diff --git a/src/old.ts b/src/new.ts",
    "similarity index 100%",
    "rename from src/old.ts",
    "rename to src/new.ts",
    "",
  ].join("\n");
  for (const input of ["", rename]) {
    assert.deepEqual(unifiedDiffRows(input), []);
    assert.deepEqual(splitDiffRows(input), []);
  }
});
