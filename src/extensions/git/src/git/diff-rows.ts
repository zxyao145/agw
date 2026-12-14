import { parsePatch } from "diff";

export interface DiffHunkRow {
  type: "hunk";
  header: string;
  context: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

export interface DiffLine {
  type: "context" | "deletion" | "addition";
  content: string;
  oldLine: number | null;
  newLine: number | null;
  noNewline: boolean;
}

export interface UnifiedDiffLineRow {
  type: "line";
  line: DiffLine;
}

export interface SplitDiffLineRow {
  type: "pair";
  old: DiffLine | null;
  new: DiffLine | null;
}

export type UnifiedDiffRow = DiffHunkRow | UnifiedDiffLineRow;
export type SplitDiffRow = DiffHunkRow | SplitDiffLineRow;

type ParsedHunk = { heading: DiffHunkRow; lines: DiffLine[] };

function range(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}

function hunkContext(headers: readonly string[], index: number): string {
  const header = headers[index];
  if (!header) return "";
  const closing = header.indexOf("@@", 2);
  return closing < 0 ? "" : header.slice(closing + 2).trim();
}

function parseHunks(patch: string): ParsedHunk[] {
  const parsed = parsePatch(patch)[0];
  if (!parsed) return [];
  const headers = patch.split(/\r?\n/u).filter((line) => line.startsWith("@@"));

  return parsed.hunks.map((hunk, index) => {
    const lines: DiffLine[] = [];
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;

    for (const value of hunk.lines) {
      if (value.startsWith("\\ No newline at end of file")) {
        const previous = lines.at(-1);
        if (previous) previous.noNewline = true;
      } else if (value.startsWith("+")) {
        lines.push({
          type: "addition",
          content: value.slice(1),
          oldLine: null,
          newLine: newLine++,
          noNewline: false,
        });
      } else if (value.startsWith("-")) {
        lines.push({
          type: "deletion",
          content: value.slice(1),
          oldLine: oldLine++,
          newLine: null,
          noNewline: false,
        });
      } else if (value.startsWith(" ")) {
        lines.push({
          type: "context",
          content: value.slice(1),
          oldLine: oldLine++,
          newLine: newLine++,
          noNewline: false,
        });
      }
    }

    const context = hunkContext(headers, index);
    const heading: DiffHunkRow = {
      type: "hunk",
      header: `@@ -${range(hunk.oldStart, hunk.oldLines)} +${range(hunk.newStart, hunk.newLines)} @@`,
      context,
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
    };
    return { heading, lines };
  });
}

/** 将 unified patch 转为带行号的数据。Converts a unified patch into numbered rows. */
export function unifiedDiffRows(patch: string): UnifiedDiffRow[] {
  return parseHunks(patch).flatMap(({ heading, lines }) => [
    heading,
    ...lines.map((line) => ({ type: "line" as const, line })),
  ]);
}

/** 将相邻的删除和新增配成双列行。Pairs adjacent deletions and additions into split rows. */
export function splitDiffRows(patch: string): SplitDiffRow[] {
  return parseHunks(patch).flatMap(({ heading, lines }) => {
    const rows: SplitDiffRow[] = [heading];
    let changed: DiffLine[] = [];
    const flush = () => {
      const oldLines = changed.filter((line) => line.type === "deletion");
      const newLines = changed.filter((line) => line.type === "addition");
      for (let index = 0; index < Math.max(oldLines.length, newLines.length); index++)
        rows.push({ type: "pair", old: oldLines[index] ?? null, new: newLines[index] ?? null });
      changed = [];
    };

    for (const line of lines) {
      if (line.type === "context") {
        flush();
        rows.push({ type: "pair", old: line, new: line });
      } else {
        changed.push(line);
      }
    }
    flush();
    return rows;
  });
}
