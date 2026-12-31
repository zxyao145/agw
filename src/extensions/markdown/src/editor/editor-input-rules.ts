import { Extension, InputRule } from "@tiptap/core";

import { fileReferenceInput, readFileReference } from "../markdown/file-reference";
import { findHighlightInputMatch } from "../markdown/highlight";
import { calloutInputRule } from "./callout-commands";
import { markdownDefinitionsKey } from "./markdown-definitions";

// 段首输入 `[] ` 或 `[x] ` 创建任务项。列表项和表格单元格还支持 `[ ] `。
// At paragraph start, `[] ` or `[x] ` creates a task. List items and table cells also accept `[ ] `.
const TASK_PATTERN = /^\[([ xX]?)\] $/;
// 文档中已有同名脚注定义时，将 `[^label]` 转换为脚注引用。
// Convert `[^label]` to a footnote reference when the document defines that label.
const FOOTNOTE_PATTERN = /\[\^([^\s\]^]+)\]$/;

export const EditorInputRules = Extension.create({
  name: "editorInputRules",
  addInputRules() {
    const { editor } = this;
    return [
      new InputRule({
        find: fileReferenceInput,
        handler: ({ state, range, match }) => {
          const { doc, schema, tr } = state;
          if (
            doc.rangeHasMark(range.from, range.to, schema.marks.code) ||
            doc.rangeHasMark(range.from, range.to, schema.marks.link)
          )
            return null;
          tr.replaceWith(
            range.from,
            range.to,
            schema.nodes.fileReference.create(
              readFileReference(match[1]),
              null,
              doc.nodeAt(range.from)!.marks,
            ),
          );
        },
      }),
      new InputRule({
        find: TASK_PATTERN,
        handler: ({ state, range, match, chain }) => {
          const { tr } = state;
          const $start = tr.doc.resolve(range.from);
          if ($start.parent.type.name !== "paragraph" || $start.parentOffset !== 0) return null;
          const parent = $start.node(-1).type.name;
          if (parent === "listItem" && $start.index(-1) !== 0) return null;
          if (parent === "listItem" || parent === "tableCell") {
            tr.delete(range.from, range.to);
          } else if (
            match[1] === " " ||
            !chain().deleteRange(range).wrapInList("bulletList").run()
          ) {
            return null;
          }
          const checked = match[1] === "x" || match[1] === "X";
          tr.setNodeAttribute(tr.selection.$from.before(-1), "checked", checked);
        },
      }),
      calloutInputRule,
      new InputRule({
        find: findHighlightInputMatch,
        handler: ({ state, range, match }) => {
          const { doc, schema, tr } = state;
          const $start = doc.resolve(range.from);
          const $end = doc.resolve(range.to);
          if (
            $start.parent.type.spec.code ||
            $end.parent.type.spec.code ||
            doc.rangeHasMark(range.from, range.to, schema.marks.code)
          )
            return null;
          const text = match[1]!;
          tr.delete(range.to - 2, range.to);
          tr.delete(range.from, range.from + 2);
          tr.addMark(range.from, range.from + text.length, schema.marks.highlight.create());
        },
      }),
      new InputRule({
        find: FOOTNOTE_PATTERN,
        handler: ({ state, range, match }) => {
          const label = match[1];
          if (!markdownDefinitionsKey.getState(editor.state)!.footnotes.has(label)) return null;
          state.tr.replaceWith(
            range.from,
            range.to,
            state.schema.nodes.footnoteReference.create({ label }),
          );
        },
      }),
    ];
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type.name !== "paragraph" || $from.parentOffset !== 0)
          return false;
        for (let depth = $from.depth - 1; depth > 0; depth -= 1) {
          const cell = $from.node(depth);
          if (cell.type.name !== "tableCell") continue;
          if (cell.attrs.checked == null) return false;
          view.dispatch(state.tr.setNodeAttribute($from.before(depth), "checked", null));
          return true;
        }
        return false;
      },
    };
  },
});
