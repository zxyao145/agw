import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { EditorView } from "@tiptap/pm/view";

const key = new PluginKey<DecorationSet>("todoCells");

function decorations(doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet {
  const widgets: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "tableCell" || node.attrs.checked == null) return;
    const checked = Boolean(node.attrs.checked);
    widgets.push(
      Decoration.widget(
        pos + 2,
        (view) => {
          const checkbox = view.dom.ownerDocument.createElement("input");
          checkbox.type = "checkbox";
          checkbox.checked = checked;
          checkbox.className = "todo-checkbox todo-cell-checkbox";
          checkbox.dataset.todoCellPos = String(pos);
          checkbox.setAttribute("aria-label", "Toggle to-do item");
          checkbox.contentEditable = "false";
          return checkbox;
        },
        { key: `todo:${pos}:${checked}`, side: -1 },
      ),
    );
  });
  return DecorationSet.create(doc, widgets);
}

function todoCheckbox(view: EditorView, event: Event): HTMLInputElement | null {
  const ElementType = view.dom.ownerDocument.defaultView?.Element;
  if (!ElementType || !(event.target instanceof ElementType)) return null;
  const checkbox = event.target.closest("input.todo-cell-checkbox");
  return checkbox?.tagName === "INPUT" ? (checkbox as HTMLInputElement) : null;
}

export const TodoCells = Extension.create({
  name: "todoCells",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key,
        state: {
          init: (_, state) => decorations(state.doc),
          apply: (transaction, current) =>
            transaction.docChanged
              ? decorations(transaction.doc)
              : current.map(transaction.mapping, transaction.doc),
        },
        props: {
          decorations: (state) => key.getState(state) ?? DecorationSet.empty,
          handleDOMEvents: {
            mousedown: (view, event) => {
              if (!todoCheckbox(view, event)) return false;
              event.preventDefault();
              return true;
            },
            click: (view, event) => {
              const checkbox = todoCheckbox(view, event);
              if (!checkbox) return false;
              event.preventDefault();
              const pos = Number(checkbox.dataset.todoCellPos);
              const cell = view.state.doc.nodeAt(pos);
              if (!cell || cell.type.name !== "tableCell" || cell.attrs.checked == null)
                return true;
              view.dispatch(view.state.tr.setNodeAttribute(pos, "checked", !cell.attrs.checked));
              return true;
            },
          },
        },
      }),
    ];
  },
});
