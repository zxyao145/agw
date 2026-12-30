import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";

import { tableWidths } from "../markdown/markdown-extensions";
import { changedBlockRanges, editsTextOutside } from "./changed-ranges";

// 表格保持 Markdown 能写出的形状：第一行是标题行（tableHeader），其余行是 tableCell；同一列的单元格对齐方式相同，因为
// Markdown 的对齐写在分隔行中、作用于整列。插入行、删除标题行或按 Tab 新增的行之后由这个插件补齐。
// Tables keep a shape Markdown can write: the first row is the header row (tableHeader) and the other rows are
// tableCell; every cell of a column has the same alignment, because Markdown writes alignment in the delimiter row
// for the whole column. This plugin restores that after inserting rows, deleting the header row or adding a row with
// Tab.

type CellFix = {
  pos: number;
  type: ProseMirrorNode["type"];
  attrs: { align: unknown; colwidth: number[] | null; checked: boolean | null };
  insert: boolean;
};

/** 一个表格需要修改的单元格；`tableStart` 为表格内容的开始位置。The cells of one table to fix; `tableStart` is where
 *  the table's content starts. */
function tableFixes(table: ProseMirrorNode, tableStart: number): CellFix[] {
  const { schema } = table.type;
  const map = TableMap.get(table);
  const cells = (row: number) =>
    Array.from({ length: map.width }, (_, column) => {
      const offset = map.map[row * map.width + column];
      return { offset, node: table.nodeAt(offset)! };
    });
  const columnAlign = Array.from({ length: map.width }, (_, column) => {
    const values = Array.from(
      { length: map.height },
      (_, row) => table.nodeAt(map.map[row * map.width + column])!.attrs.align as unknown,
    );
    const set = new Set(values.filter((value) => value !== null));
    // 新增的单元格没有对齐方式：其余单元格一致时沿用它们的对齐方式，否则以标题行为准。
    // New cells have no alignment: they take the others' alignment when that is uniform, otherwise the header row's.
    return set.size === 1 ? [...set][0] : values[0];
  });
  // 新增行可能位于表头之前，从已有的完整行继承宽度。A new first row inherits widths from an existing complete row.
  let widths: number[] | null = null;
  for (const row of table.content.content) {
    if (row.childCount === map.width) widths = tableWidths(row.content.content);
    if (widths) break;
  }
  const fixes: CellFix[] = [];
  const seen = new Set<number>();
  let rowStart = tableStart;
  for (let row = 0; row < map.height; row += 1) {
    const type = row === 0 ? schema.nodes.tableHeader : schema.nodes.tableCell;
    let pos = rowStart + 1;
    for (const [column, { offset, node }] of cells(row).entries()) {
      // 合并单元格只保留左上角的内容，其余位置补空格子。Keep merged content once, filling its other slots with empty cells.
      const align = columnAlign[column];
      const width = widths?.[column];
      const checked = row === 0 ? null : node.attrs.checked;
      const attrs = { align, colwidth: width ? [width] : null, checked };
      if (seen.has(offset)) {
        fixes.push({ pos, type, attrs, insert: true });
        continue;
      }
      seen.add(offset);
      const { colspan, rowspan, colwidth } = node.attrs;
      if (
        node.type !== type ||
        node.attrs.checked !== checked ||
        node.attrs.align !== align ||
        colspan !== 1 ||
        rowspan !== 1 ||
        colwidth?.[0] !== width
      ) {
        fixes.push({ pos, type, attrs, insert: false });
      }
      pos += node.nodeSize;
    }
    rowStart += table.child(row).nodeSize;
  }
  return fixes;
}

function normalizeTables(
  transactions: readonly Transaction[],
  tr: Transaction,
): Transaction | null {
  const { doc } = tr;
  const fixes: CellFix[] = [];
  const visited = new Set<number>();
  const visit = (table: ProseMirrorNode, pos: number) => {
    if (visited.has(pos)) return;
    visited.add(pos);
    fixes.push(...tableFixes(table, pos + 1));
  };
  for (const range of changedBlockRanges(transactions, doc)) {
    doc.nodesBetween(range.from, range.to, (node, pos) => {
      if (node.type.name === "table") {
        visit(node, pos);
        return false;
      }
      return !node.isTextblock;
    });
  }
  if (!fixes.length) return null;
  for (const fix of fixes) {
    const pos = tr.mapping.map(fix.pos);
    if (fix.insert) tr.insert(pos, fix.type.createAndFill(fix.attrs)!);
    else tr.setNodeMarkup(pos, fix.type, fix.attrs);
  }
  return tr;
}

export const TableNormalization = Extension.create({
  name: "tableNormalization",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("tableNormalization"),
        appendTransaction: (transactions, _oldState, newState) =>
          transactions.some(
            (transaction) => transaction.docChanged && !editsTextOutside(transaction),
          )
            ? normalizeTables(transactions, newState.tr)
            : null,
      }),
    ];
  },
});
