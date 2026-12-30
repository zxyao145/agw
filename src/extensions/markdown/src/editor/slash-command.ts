import { Extension, type Range } from "@tiptap/core";
import { PluginKey, type EditorState } from "@tiptap/pm/state";
import { Suggestion } from "@tiptap/suggestion";

import type { EditUi } from "./edit-ui";
import { filterSlashItems, type SlashItem } from "./slash-items";
import type { SuggestionMenuStore } from "./suggestion-menu";

/**
 * `/` 只在空 paragraph 中或空格之后弹出菜单；代码块、rawBlock 与 frontMatter 中不弹出。`range` 为 `/` 与之后的过滤文字。
 * `/` opens the menu only in an empty paragraph or after a space, never in code blocks, rawBlock or frontMatter.
 * `range` covers the `/` and the filter text after it.
 */
function slashAllowed(state: EditorState, range: Range): boolean {
  const $slash = state.doc.resolve(range.from);
  const { parent } = $slash;
  if (parent.type.spec.code) return false;
  if ($slash.parentOffset === 0) {
    return parent.type.name === "paragraph" && parent.content.size === range.to - range.from;
  }
  return state.doc.textBetween(range.from - 1, range.from) === " ";
}

export function createSlashCommand(store: SuggestionMenuStore<SlashItem>, ui: EditUi): Extension {
  return Extension.create({
    name: "slashCommand",
    addProseMirrorPlugins() {
      return [
        Suggestion<SlashItem, SlashItem>({
          editor: this.editor,
          pluginKey: new PluginKey("slashCommand"),
          char: "/",
          allow: ({ state, range }) => slashAllowed(state, range),
          items: ({ query, editor }) => filterSlashItems(query, editor.state),
          command: ({ editor, range, props }) => props.run(editor, range, ui),
          render: store.render,
        }),
      ];
    },
  });
}
