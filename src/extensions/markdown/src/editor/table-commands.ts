import {
  createReactComponent,
  IconAlignCenter,
  IconAlignLeft,
  IconAlignRight,
  IconColumnInsertLeft,
  IconColumnInsertRight,
  IconColumns,
  IconListCheck,
  IconRowInsertBottom,
  IconRowInsertTop,
  IconTrash,
  type TablerIcon,
} from "@tabler/icons-react";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { addColumn, selectedRect, TableMap } from "@tiptap/pm/tables";
import type { EditorView } from "@tiptap/pm/view";
import { isTodoColumn } from "../markdown/markdown-extensions";

// 表格工具条的操作（设计 5.7），工具条按 icon 显示按钮，title 是 tooltip 与无障碍名称。插入行之后的单元格类型与对齐方式由
// table-normalization 补齐。
// The table toolbar's operations (design section 5.7); the toolbar shows each as its icon, with the title as tooltip
// and accessible name. table-normalization fixes cell types and alignment after rows are inserted.

export type TableAlign = "left" | "center" | "right";

/** 整次拖动或恢复只产生一次编辑。Commit a resize or reset as one edit. */
export function setTableWidths(view: EditorView, pos: number, widths: number[] | null): void {
  const { tr } = view.state;
  const table = tr.doc.nodeAt(pos)!;
  table.forEach((row, rowOffset) => {
    row.forEach((cell, cellOffset, column) => {
      const width = widths?.[column];
      if (cell.attrs.colwidth?.[0] === width) return;
      tr.setNodeAttribute(pos + 2 + rowOffset + cellOffset, "colwidth", width ? [width] : null);
    });
  });
  if (tr.docChanged) view.dispatch(closeHistory(tr));
}

function insertColumn(editor: Editor, before: boolean): boolean {
  const rect = selectedRect(editor.state);
  const column = before ? rect.left : rect.right;
  const width = rect.table.firstChild!.child(before ? column : column - 1).attrs.colwidth;
  const tr = addColumn(editor.state.tr, rect, column);
  if (width) {
    const table = tr.doc.nodeAt(rect.tableStart - 1)!;
    const map = TableMap.get(table);
    for (let row = 0; row < map.height; row++) {
      tr.setNodeAttribute(rect.tableStart + map.map[row * map.width + column], "colwidth", width);
    }
  }
  editor.view.dispatch(tr);
  return true;
}

/** 把光标所在列的全部单元格设为 `align`。Sets every cell of the cursor's column to `align`. */
function alignColumn(editor: Editor, align: TableAlign): boolean {
  const { state } = editor;
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name !== "table") continue;
    const table = $from.node(depth);
    const tableStart = $from.start(depth);
    const map = TableMap.get(table);
    const column = map.colCount($from.before(depth + 2) - tableStart);
    const tr = state.tr;
    for (let row = 0; row < map.height; row += 1) {
      const offset = map.map[row * map.width + column];
      const cell = table.nodeAt(offset)!;
      tr.setNodeMarkup(tableStart + offset, undefined, { ...cell.attrs, align });
    }
    editor.view.dispatch(tr);
    return true;
  }
  return false;
}

/** 切换当前列的 Todo 状态。Toggles Todo state for the current column. */
function toggleTodoColumn(editor: Editor): boolean {
  const rect = selectedRect(editor.state);
  const column = rect.left;
  const allTodo = isTodoColumn(rect, column);
  const tr = editor.state.tr;
  for (let row = 1; row < rect.map.height; row += 1) {
    const offset = rect.map.map[row * rect.map.width + column];
    const cell = rect.table.nodeAt(offset)!;
    if (allTodo || cell.attrs.checked == null) {
      tr.setNodeAttribute(rect.tableStart + offset, "checked", allTodo ? null : false);
    }
  }
  if (tr.docChanged) editor.view.dispatch(tr);
  return true;
}

const deleteMark = { d: "M9.5 9.5l5 5M14.5 9.5l-5 5", key: "x" };
const IconRowRemove = createReactComponent("outline", "row-remove", "RowRemove", [
  ["rect", { x: "2", y: "6", width: "20", height: "12", rx: "2", key: "row" }],
  ["path", deleteMark],
]);
const IconColumnRemove = createReactComponent("outline", "column-remove", "ColumnRemove", [
  ["rect", { x: "6", y: "2", width: "12", height: "20", rx: "2", key: "column" }],
  ["path", deleteMark],
]);

export const TABLE_ACTIONS: readonly {
  readonly title: string;
  readonly icon: TablerIcon;
  run(editor: Editor): boolean;
}[] = [
  {
    title: "Insert row above",
    icon: IconRowInsertTop,
    run: (editor) => editor.commands.addRowBefore(),
  },
  {
    title: "Insert row below",
    icon: IconRowInsertBottom,
    run: (editor) => editor.commands.addRowAfter(),
  },
  {
    title: "Insert column left",
    icon: IconColumnInsertLeft,
    run: (editor) => insertColumn(editor, true),
  },
  {
    title: "Insert column right",
    icon: IconColumnInsertRight,
    run: (editor) => insertColumn(editor, false),
  },
  { title: "Delete row", icon: IconRowRemove, run: (editor) => editor.commands.deleteRow() },
  {
    title: "Delete column",
    icon: IconColumnRemove,
    run: (editor) => editor.commands.deleteColumn(),
  },
  { title: "Align left", icon: IconAlignLeft, run: (editor) => alignColumn(editor, "left") },
  {
    title: "Align center",
    icon: IconAlignCenter,
    run: (editor) => alignColumn(editor, "center"),
  },
  { title: "Align right", icon: IconAlignRight, run: (editor) => alignColumn(editor, "right") },
  { title: "To-do column", icon: IconListCheck, run: toggleTodoColumn },
  {
    title: "Reset column widths",
    icon: IconColumns,
    run: (editor) => {
      setTableWidths(editor.view, selectedRect(editor.state).tableStart - 1, null);
      return true;
    },
  },
  { title: "Delete table", icon: IconTrash, run: (editor) => editor.commands.deleteTable() },
];
