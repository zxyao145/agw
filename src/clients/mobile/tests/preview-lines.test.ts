import { createPatch } from "diff";
import { toPreviewLines } from "@/features/files/preview-lines";

test("separated changes keep their original and modified file positions", () => {
  const lines = Array.from({ length: 70 }, (_, i) => "row " + (i + 1));
  const before = lines.join("\n");
  lines.splice(9, 1, "first", "second");
  lines.splice(60, 1, "third");
  const rows = toPreviewLines(createPatch("example.txt", before, lines.join("\n")), true);
  const changes = rows.filter((row) => row.kind === "deleted" || row.kind === "added");
  expect(changes.map((row) => [row.text, row.side, row.line])).toEqual([
    ["-row 10", "original", 10],
    ["+first", "modified", 10],
    ["+second", "modified", 11],
    ["-row 60", "original", 60],
    ["+third", "modified", 61],
  ]);
  expect(rows.filter((row) => row.kind === "meta")).toHaveLength(2);
});

test("file creation, deletion and ordinary text use the correct side", () => {
  expect(toPreviewLines(createPatch("a", "", "new"), true).at(-1)).toMatchObject({
    line: 1,
    side: "modified",
    text: "+new",
  });
  expect(toPreviewLines(createPatch("a", "old", ""), true).at(-1)).toMatchObject({
    line: 1,
    side: "original",
    text: "-old",
  });
  expect(toPreviewLines("normal\n+source", false)[1]).toMatchObject({
    line: 2,
    kind: "normal",
    text: "+source",
  });
});
