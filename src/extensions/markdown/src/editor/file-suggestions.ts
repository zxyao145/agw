import { shift } from "@floating-ui/dom";
import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { Suggestion } from "@tiptap/suggestion";

import { errorMessage } from "../shared/errors";
import type { EditContext } from "./edit-extensions";

export function relativeFilePath(uri: string, target: string): string {
  const from = new URL(uri).pathname.split("/").slice(3, -1).map(decodeURIComponent);
  const to = target.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const prefix = common === from.length ? "./" : "../".repeat(from.length - common);
  return prefix + to.slice(common).join("/");
}

export function createFileSuggestions({ api, fileUri, fileMenu }: EditContext): Extension {
  return Extension.create({
    name: "fileSuggestions",
    addProseMirrorPlugins() {
      return [
        Suggestion<string, string>({
          editor: this.editor,
          pluginKey: new PluginKey("fileSuggestions"),
          char: "@",
          allowedPrefixes: null,
          allowSpaces: true,
          decorationClass: "file-query",
          floatingUi: { middleware: [shift({ padding: 6 })] },
          debounce: 100,
          allow: ({ state: { doc, schema }, range: { from, to } }) => {
            const start = doc.resolve(from);
            return (
              !start.parent.type.spec.code &&
              !doc.rangeHasMark(from, to, schema.marks.code) &&
              !doc.rangeHasMark(from, to, schema.marks.link) &&
              !/[a-z0-9_@.+-]$/i.test(start.nodeBefore?.text ?? "")
            );
          },
          shouldShow: ({ query }) => query.length <= 256 && !/^\s/.test(query),
          items: async ({ query, signal }) => {
            try {
              return await api.documents.suggestFiles(fileUri(), query, { signal });
            } catch (error) {
              if (!signal.aborted) api.ui.notify({ type: "error", message: errorMessage(error) });
              throw error;
            }
          },
          command: ({ editor, range, props: target }) => {
            const { doc, schema, tr } = editor.state;
            const path = relativeFilePath(fileUri(), target);
            const node = schema.nodes.fileReference.create(
              { path },
              null,
              doc.nodeAt(range.from)!.marks,
            );
            editor.view.dispatch(tr.replaceWith(range.from, range.to, node).scrollIntoView());
          },
          render: fileMenu.render,
        }),
      ];
    },
  });
}
