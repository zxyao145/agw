import type { ExtensionApi, FileSystemApi } from "@agw/extension-sdk";
import { Extension, type Editor, type EditorEvents } from "@tiptap/core";
import { Fragment, Slice, type Schema } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";

import { clipboardMediaName, resolveRelativeUri } from "../markdown/markdown-links";
import { errorCode, notifyFailure } from "../shared/errors";
import { canInsertImage, mapImageInsertPosition } from "./image-commands";
import { parseEditorMarkdown } from "./markdown-parser";
import { normalizeEditorDocument } from "./normalize-editor-document";

// 粘贴（设计 5.7）：剪贴板只有 `text/plain`，并且光标不在代码块、`rawBlock`、`frontMatter` 中时，按 Markdown 解析后插入。
// 代码节点中由 ProseMirror 按原文插入。事务不带 paste 的 uiEvent，Tiptap 的粘贴规则不会再改写解析结果中的文字。
// Paste (design section 5.7): when the clipboard holds only `text/plain` and the cursor is not in a code block,
// `rawBlock` or `frontMatter`, the text is parsed as Markdown and inserted. ProseMirror inserts raw text in code nodes.
// The transaction carries no paste uiEvent, so Tiptap's paste rules do not rewrite text in the parsed result.

/** 用 Mixed 的解析与规范化把 Markdown 文字变成可以插入的片段。Turns Markdown text into an insertable slice with Mixed's
 *  parsing and normalization. */
export function parseMarkdownSlice(text: string, schema: Schema): Slice {
  const doc = schema.nodeFromJSON(normalizeEditorDocument(parseEditorMarkdown(text)));
  return Slice.maxOpen(doc.content);
}

type PasteOptions = { api: ExtensionApi; fileUri(): string };
type MediaFile = { file: File; name: string };

async function saveMedia(fs: FileSystemApi, fileUri: string, { file, name }: MediaFile) {
  const documentName = decodeURIComponent(new URL(fileUri).pathname.split("/").at(-1)!);
  const stem = documentName.replace(/\.(?:md|markdown)$/iu, "");
  if (!stem || stem === "." || stem === "..") throw new Error("Invalid Markdown file name.");

  async function write(filename: string) {
    const src = `./assets/${encodeURIComponent(stem)}/${encodeURIComponent(filename)}`;
    const uri = resolveRelativeUri(fileUri, src);
    if (!uri) throw new Error("Invalid image path.");
    await fs.writeFile(uri, new Uint8Array(await file.arrayBuffer()), {
      createParents: true,
      overwrite: false,
    });
    return src;
  }

  try {
    return await write(name);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    const dot = name.lastIndexOf(".");
    return write(`${name.slice(0, dot)}-${crypto.randomUUID().slice(0, 8)}${name.slice(dot)}`);
  }
}

export function insertImageFiles(
  editor: Editor,
  options: PasteOptions,
  files: Iterable<File>,
  dropPosition?: number,
) {
  const { doc } = editor.state;
  const selection =
    dropPosition === undefined ? editor.state.selection : Selection.near(doc.resolve(dropPosition));
  if (dropPosition !== undefined && !selection.empty) return null;
  if (!canInsertImage(doc, selection.from) || !canInsertImage(doc, selection.to)) return null;
  const images: MediaFile[] = [];
  for (const file of files) {
    const name = clipboardMediaName(file);
    if (name) images.push({ file, name });
  }
  if (!images.length) return null;
  if (dropPosition !== undefined) {
    editor.view.dispatch(editor.state.tr.setSelection(selection));
    editor.view.focus();
  }
  return insertImages(editor, options, images);
}

async function insertImages(editor: Editor, options: PasteOptions, images: MediaFile[]) {
  const uri = options.fileUri();
  const original = editor.state.selection;
  let doc = editor.state.doc;
  let from: number | null = original.from;
  let to: number | null = original.to;
  // 写入期间跟踪原选区，重新载入文档后放弃插入。Track the original range during writes and discard it on reload.
  const track = ({ transaction, appendedTransactions }: EditorEvents["transaction"]) => {
    if (from === null || to === null || transaction.before !== doc) return;
    const transactions = [transaction, ...appendedTransactions];
    from = mapImageInsertPosition(from, transactions, from === to ? -1 : 1);
    to = mapImageInsertPosition(to, transactions, -1);
    doc = editor.state.doc;
  };
  editor.on("transaction", track);
  const nodes = [];
  try {
    for (const image of images) {
      const src = await saveMedia(options.api.fs, uri, image);
      if (editor.isDestroyed || options.fileUri() !== uri || editor.state.doc !== doc) return;
      if (from === null || to === null) return;
      nodes.push(editor.schema.nodes.image.create({ src, alt: "" }));
    }
  } finally {
    editor.off("transaction", track);
  }
  const { tr, selection } = editor.state;
  // 保留写入期间在原选区输入的内容。Keep text typed over the selection during the upload.
  if (from !== to && !doc.slice(from, to).eq(original.$from.doc.slice(original.from, original.to)))
    to = from;
  if (selection.from === from && selection.to === to) {
    tr.replaceSelection(new Slice(Fragment.fromArray(nodes), 0, 0)).scrollIntoView();
  } else {
    tr.replaceWith(from, to, nodes);
  }
  editor.view.dispatch(tr);
}

export const MarkdownPaste = Extension.create<PasteOptions>({
  name: "markdownPaste",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("markdownPaste"),
        props: {
          handleDrop: (view, event) => {
            const files = event.dataTransfer?.files;
            if (view.dragging || !files?.length) return false;
            const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (!hit) return false;
            const pending = insertImageFiles(this.editor, this.options, files, hit.pos);
            if (!pending) return false;
            notifyFailure(this.options.api, pending);
            return true;
          },
          handlePaste: (view, event) => {
            const data = event.clipboardData;
            if (!data) return false;
            if (data.files.length > 0) {
              const pending = insertImageFiles(this.editor, this.options, data.files);
              if (!pending) return false;
              notifyFailure(this.options.api, pending);
              return true;
            }
            const types = [...data.types];
            if (types.some((type) => type !== "text/plain")) return false;
            const text = data.getData("text/plain");
            if (!text) return false;
            const { $from, $to } = view.state.selection;
            if ($from.parent.type.spec.code || $to.parent.type.spec.code) return false;
            const slice = parseMarkdownSlice(text.replace(/\r\n?/g, "\n"), view.state.schema);
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
            return true;
          },
        },
      }),
    ];
  },
});
