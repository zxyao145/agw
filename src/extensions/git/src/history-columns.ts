import { z } from "zod";

export type HistoryColumn = "graph" | "author" | "date" | "commit";

/** 提交列表各列的宽度；Graph 为 null 时按分支线数量计算。Commit list column widths; a null Graph follows the lanes. */
export type HistoryColumnWidths = {
  graph: number | null;
  author: number;
  date: number;
  commit: number;
};

export const DEFAULT_HISTORY_COLUMN_WIDTHS: HistoryColumnWidths = {
  graph: null,
  author: 170,
  date: 152,
  commit: 100,
};

export const MIN_HISTORY_COLUMN_WIDTHS: Record<HistoryColumn, number> = {
  graph: 28,
  author: 72,
  date: 144,
  commit: 72,
};

/** 调整其他列时 Description 至少保留的宽度。The width Description keeps while other columns grow. */
export const MIN_DESCRIPTION_WIDTH = 160;

const STORAGE_KEY = "bare-repository:history:columns";

const widthsSchema = z.object({
  graph: z.number().nullable(),
  author: z.number(),
  date: z.number(),
  commit: z.number(),
});

export function readHistoryColumnWidths(): HistoryColumnWidths {
  const stored = localStorage.getItem(STORAGE_KEY);
  if (stored === null) return DEFAULT_HISTORY_COLUMN_WIDTHS;
  const widths = widthsSchema.parse(JSON.parse(stored));
  return { ...widths, date: Math.max(widths.date, MIN_HISTORY_COLUMN_WIDTHS.date) };
}

export function saveHistoryColumnWidths(widths: HistoryColumnWidths): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
}
