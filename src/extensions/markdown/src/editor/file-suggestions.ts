import { shift } from "@floating-ui/dom";
import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { findSuggestionMatch, Suggestion } from "@tiptap/suggestion";
import { slug } from "github-slugger";

import { fileReferenceHref, fileReferenceName } from "../markdown/file-reference";
import { resolveRelativeUri } from "../markdown/markdown-links";
import { errorMessage } from "../shared/errors";
import type { EditContext } from "./edit-extensions";
import { documentHeadings } from "./edit-outline";
import { loadMarkdown } from "./markdown-loader";

export type FileSuggestion = string | { path: string; label: string; id: string; level: number };

const noteExtension = /\.(?:md|markdown)$/i;
type Headings = ReturnType<typeof documentHeadings>;

export function relativeFilePath(uri: string, target: string): string {
  const from = new URL(uri).pathname.split("/").slice(3, -1).map(decodeURIComponent);
  const to = target.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++;
  const prefix = common === from.length ? "./" : "../".repeat(from.length - common);
  return prefix + to.slice(common).join("/");
}

function matchingHeadings(headings: Headings, query: string, path: string, exclude?: number) {
  const keyword = query.trim().toLowerCase();
  return headings
    .filter(
      ({ pos, label, id }) =>
        pos !== exclude && id && (label.toLowerCase().includes(keyword) || id.includes(keyword)),
    )
    .map(({ label, id, level }) => ({ path, label, id, level }));
}

function headingSeparator(query: string) {
  return /^\[\[\.{1,2}\//.test(query) ? query.search(/(?<=\.md|\.markdown)#/i) : query.indexOf("#");
}

export function createFileSuggestions({ api, fileUri, fileMenu }: EditContext): Extension {
  return Extension.create({
    name: "fileSuggestions",
    addProseMirrorPlugins() {
      let linked: { uri: string; name: string; path: string; headings: Headings } | undefined;
      const suggestions = async (query: string, signal: AbortSignal): Promise<FileSuggestion[]> => {
        const uri = fileUri();
        if (!query.startsWith("[[")) return api.documents.suggestFiles(uri, query, { signal });
        const { state, schema } = this.editor;
        const position = state.selection.$from.before();
        const current = (keyword: string) =>
          matchingHeadings(documentHeadings(state.doc), keyword, "", position);
        const hash = headingSeparator(query);
        const name = query.slice(2, hash < 0 ? undefined : hash);
        const keyword = query.slice(hash + 1);
        if (hash === 2) return current(keyword);
        if (hash > 2 && linked?.uri === uri && linked.name === name)
          return matchingHeadings(linked.headings, keyword, linked.path);

        let path = name;
        if (hash < 0 || !/^\.{1,2}\//.test(name)) {
          const paths = await api.documents.suggestFiles(uri, name, { signal });
          const notes = paths.filter((file) => noteExtension.test(file));
          if (hash < 0) return [...notes, ...current(name)];
          const exact = notes.filter((file) => {
            const base = fileReferenceName(file);
            return [file, base, base.replace(noteExtension, "")].some(
              (part) => part.toLowerCase() === name.toLowerCase(),
            );
          });
          const choices = exact.length ? exact : notes;
          if (choices.length !== 1) return choices;
          path = relativeFilePath(uri, choices[0]);
        }
        const target = resolveRelativeUri(uri, fileReferenceHref(path));
        if (!target) return [];
        if (target === uri) return current(keyword);
        const note = await api.fs.readTextDocument(target, { signal });
        signal.throwIfAborted();
        const headings = documentHeadings(loadMarkdown(note.text, schema).doc);
        linked = { uri, name, path, headings };
        return matchingHeadings(headings, keyword, path);
      };
      return [
        Suggestion<FileSuggestion, FileSuggestion>({
          editor: this.editor,
          pluginKey: new PluginKey("fileSuggestions"),
          char: "@",
          allowedPrefixes: null,
          allowSpaces: true,
          findSuggestionMatch(trigger) {
            const { nodeBefore, pos } = trigger.$position;
            const text = nodeBefore?.text?.match(/(?<!\\)\[\[[^\r\n[\]]*$/)?.[0];
            if (!text) return findSuggestionMatch(trigger);
            return { range: { from: pos - text.length, to: pos }, query: text, text };
          },
          decorationClass: "file-query",
          floatingUi: { middleware: [shift({ padding: 6 })] },
          debounce: 100,
          allow: ({ state: { doc, schema }, range: { from, to } }) => {
            const start = doc.resolve(from);
            return (
              !start.parent.type.spec.code &&
              !doc.rangeHasMark(from, to, schema.marks.code) &&
              !doc.rangeHasMark(from, to, schema.marks.link) &&
              (start.nodeAfter?.text?.startsWith("[[") ||
                !/[a-z0-9_@.+-]$/i.test(start.nodeBefore?.text ?? ""))
            );
          },
          shouldShow: ({ query }) => query.length <= 256 && !/^\s/.test(query),
          items: async ({ query, signal }) => {
            try {
              return await suggestions(query, signal);
            } catch (error) {
              if (!signal.aborted) api.ui.notify({ type: "error", message: errorMessage(error) });
              throw error;
            }
          },
          command: ({ editor, range, props: target }) => {
            const { doc, schema, tr } = editor.state;
            const text = doc.textBetween(range.from, range.to);
            const brackets = text.startsWith("[[");
            const path =
              typeof target === "string" ? relativeFilePath(fileUri(), target) : target.path;
            const hash = headingSeparator(text);
            if (typeof target === "string" && brackets && hash > 2) {
              const query = "[[" + path + text.slice(hash);
              editor.view.dispatch(tr.insertText(query, range.from, range.to));
              return;
            }
            const heading =
              typeof target === "string"
                ? null
                : slug(target.label) === target.id
                  ? target.label
                  : target.id;
            const node = schema.nodes.fileReference.create(
              { path, heading },
              null,
              doc.nodeAt(range.from)!.marks,
            );
            const closing = brackets && doc.resolve(range.to).nodeAfter?.text?.startsWith("]]");
            editor.view.dispatch(
              tr.replaceWith(range.from, range.to + (closing ? 2 : 0), node).scrollIntoView(),
            );
          },
          render: () => {
            const menu = fileMenu.render();
            return {
              ...menu,
              onExit(props) {
                linked = undefined;
                menu.onExit?.(props);
              },
            };
          },
        }),
      ];
    },
  });
}
