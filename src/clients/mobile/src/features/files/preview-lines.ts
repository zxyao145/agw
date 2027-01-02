import { parsePatch } from "diff";

export type PreviewLine = {
  key: string;
  line: number;
  text: string;
  side: "original" | "modified";
  kind: "normal" | "added" | "deleted" | "meta";
};

export function toPreviewLines(content: string, diff: boolean): PreviewLine[] {
  if (!diff)
    return content.split("\n").map((text, index) => ({
      key: String(index),
      line: index + 1,
      text,
      side: "modified",
      kind: "normal",
    }));
  const lines: PreviewLine[] = [];
  for (const patch of parsePatch(content)) {
    for (const hunk of patch.hunks) {
      let original = hunk.oldStart;
      let modified = hunk.newStart;
      lines.push({
        key: String(lines.length),
        kind: "meta",
        line: 0,
        side: "modified",
        text: `@@ -${original},${hunk.oldLines} +${modified},${hunk.newLines} @@`,
      });
      for (const text of hunk.lines) {
        if (text.startsWith("\\")) continue;
        const deleted = text.startsWith("-");
        const added = text.startsWith("+");
        lines.push({
          key: String(lines.length),
          text,
          line: deleted ? original : modified,
          side: deleted ? "original" : "modified",
          kind: deleted ? "deleted" : added ? "added" : "normal",
        });
        if (!added) original++;
        if (!deleted) modified++;
      }
    }
  }
  return lines;
}
