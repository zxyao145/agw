import type { DocumentSession, ExtensionApi } from "@agw/extension-sdk";
import { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import { RecentMarkdown } from "../markdown/recent-markdown";
import { notifyFailure } from "../shared/errors";
import { inTableCell } from "./block-commands";
import { createEditExtensions } from "./edit-extensions";
import { EditOutline } from "./edit-outline";
import { EditSearch } from "./edit-search";
import { EditUi } from "./edit-ui";
import type { FileSuggestion } from "./file-suggestions";
import { loadMarkdown, type LoadedMarkdown, type MarkdownBaseline } from "./markdown-loader";
import { composeMarkdown, MarkdownRoundTripError, writeMarkdown } from "./markdown-writer";
import type { SlashItem } from "./slash-items";
import { SuggestionMenuStore } from "./suggestion-menu";

// Mixed 打开的文档（设计 5.7 "文档会话的接入"）：Tiptap 编辑器与它的文档会话。快照为 `editor.state.doc`，未修改的子树
// 共用节点对象，`matches` 用 `Node.eq` 对比；载入执行 5.1 节并清空撤销历史；序列化为 5.6 节的写回。
// The document Mixed opens (design section 5.7, session wiring): the Tiptap editor and its document session. Snapshots
// are `editor.state.doc`, whose unchanged subtrees share node objects, and `matches` compares with `Node.eq`; loading
// runs section 5.1 and clears the undo history; serializing is the write-back of section 5.6.

type DocumentFile = { uri: string; name: string };

/** 写回失败时界面显示的原因（设计第 571 行）。The reason shown when write-back fails (design line 571). */
const ROUND_TRIP_MESSAGE = "the document can't be written as Markdown without changing it.";

const LONG_DOCUMENT_BLOCKS = 500;

// 单元格、代码块和长文档的正文输入直接使用文本事务，省去浏览器修改 DOM 后的解析。
// Insert plain text through a transaction to avoid reparsing cells, highlighted code and long documents after DOM edits.
function insertBlockText(view: EditorView, event: InputEvent): boolean {
  const { selection } = view.state;
  const text = event.data;
  if (
    event.inputType !== "insertText" ||
    !event.cancelable ||
    event.isComposing ||
    view.composing ||
    !view.editable ||
    !text ||
    /[\r\n]/u.test(text) ||
    !(selection instanceof TextSelection) ||
    !selection.empty
  )
    return false;

  const block = selection.$from.parent.type.name;
  const longParagraph = block === "paragraph" && view.state.doc.childCount >= LONG_DOCUMENT_BLOCKS;
  if (block !== "codeBlock" && !longParagraph && !inTableCell(view.state)) return false;

  const [target] = event.getTargetRanges();
  if (
    !target?.collapsed ||
    !view.dom.contains(target.startContainer) ||
    view.posAtDOM(target.startContainer, target.startOffset) !== selection.from
  )
    return false;

  event.preventDefault();
  const { from, to } = selection;
  const insert = () => view.state.tr.insertText(text, from, to).scrollIntoView();
  if (!view.someProp("handleTextInput", (handle) => handle(view, from, to, text, insert))) {
    view.dispatch(insert());
  }
  return true;
}

/**
 * 编辑器中的基线：编辑器载入后可能在末尾补了空 paragraph（TrailingNode），它们在原文中没有文字，位置为最后一个块的末尾。
 * The baseline in the editor: after loading, the editor may have appended empty paragraphs (TrailingNode); they have
 * no source text and sit at the end of the last block.
 */
function editorBaseline(loaded: LoadedMarkdown, doc: ProseMirrorNode): MarkdownBaseline {
  const count = loaded.doc.childCount;
  if (doc.childCount < count) throw new Error("The editor dropped blocks of the loaded document.");
  for (let index = 0; index < count; index += 1) {
    if (!doc.child(index).eq(loaded.doc.child(index))) {
      throw new Error("The editor changed the loaded document.");
    }
  }
  const { blocks } = loaded.baseline;
  const end = blocks.at(-1)!.range.to;
  const appended = [];
  for (let index = count; index < doc.childCount; index += 1) {
    const child = doc.child(index);
    if (child.type.name !== "paragraph" || child.content.size > 0) {
      throw new Error(`The editor appended a ${child.type.name} block to the loaded document.`);
    }
    appended.push({ range: { from: end, to: end }, items: null });
  }
  return { source: loaded.baseline.source, doc, blocks: [...blocks, ...appended] };
}

export class EditDocument {
  public readonly editor: Editor;
  public readonly outline: EditOutline;
  public readonly search: EditSearch;
  public readonly session: DocumentSession;
  public readonly ui = new EditUi();
  public readonly slashMenu = new SuggestionMenuStore<SlashItem>();
  public readonly fileMenu = new SuggestionMenuStore<FileSuggestion>();
  /** 文档快照到它在磁盘上的 Markdown 基线：载入的文档与每个序列化过的快照。Document snapshots to their Markdown
   *  baseline on disk: the loaded document and every serialized snapshot. */
  private readonly baselines = new WeakMap<ProseMirrorNode, MarkdownBaseline>();
  private latestBaseline: MarkdownBaseline | null = null;
  private edits = 0;
  private readonly recent = new RecentMarkdown<LoadedMarkdown>();

  public constructor(api: ExtensionApi, file: DocumentFile) {
    const history = api.documents.draft
      ? (direction: "undo" | "redo") => {
          notifyFailure(api, this.session.history!(direction));
          return true;
        }
      : undefined;
    this.editor = new Editor({
      element: document.createElement("div"),
      extensions: createEditExtensions({
        api,
        history,
        ui: this.ui,
        slashMenu: this.slashMenu,
        fileMenu: this.fileMenu,
        fileUri: () => this.session.file.uri,
      }),
      // 共用的 Markdown 排版，document 密度。The shared Markdown typography in document density.
      editorProps: {
        attributes: ({ doc }) => ({
          class: "agw-prose",
          "data-density": "document",
          "data-long-document": String(doc.childCount >= LONG_DOCUMENT_BLOCKS),
        }),
        handleDOMEvents: {
          beforeinput: (view, event) => {
            if (
              history &&
              (event.inputType === "historyUndo" || event.inputType === "historyRedo")
            ) {
              event.preventDefault();
              return history(event.inputType === "historyUndo" ? "undo" : "redo");
            }
            return insertBlockText(view, event);
          },
        },
      },
      enableContentCheck: true,
      onContentError: ({ error }) => {
        throw error;
      },
    });
    this.outline = new EditOutline(this.editor);
    this.search = new EditSearch(this.editor);
    this.editor.on("transaction", ({ transaction, appendedTransactions }) => {
      if (!transaction.docChanged && !appendedTransactions.some((tr) => tr.docChanged)) return;
      this.edits += 1;
      this.session.edited();
    });
    this.session = api.documents.openText<ProseMirrorNode>({
      file,
      current: true,
      adapter: {
        historyGroup: () => undoDepth(this.editor.state),
        load: (content) => this.load(content.text, `${content.sha256}:${content.encoding}`),
        snapshot: () => this.editor.state.doc,
        composing: () => this.editor.view.composing,
        serialize: (snapshot, baseline) => this.serialize(snapshot, baseline),
        matches: (snapshot) => {
          // 增删文字会改变文档大小，等长替换和撤销仍需检查节点内容。
          // Insertions and deletions change the size. Equal-length replacements and undo still need node equality.
          const { doc } = this.editor.state;
          return doc.content.size === snapshot.content.size && doc.eq(snapshot);
        },
        version: () => this.edits,
      },
    });
  }

  /** 在 `view.onShow` 中调用。Called from `view.onShow`. */
  public show(file: DocumentFile): Promise<void> {
    if (
      file.uri === this.session.file.uri &&
      this.session.state === "dirty" &&
      this.session.validate
    )
      return this.session.validate();
    return this.session.show(file);
  }

  public currentMarkdown(): MarkdownBaseline | null {
    const { doc } = this.editor.state;
    const saved = this.baselines.get(doc);
    if (saved) return saved;
    if (!this.latestBaseline) return null;
    const { text, blocks } = composeMarkdown(this.latestBaseline, doc);
    return { source: text, doc, blocks };
  }

  public dispose(): void {
    this.session.dispose();
    this.outline.dispose();
    this.search.dispose();
    this.editor.destroy();
  }

  private load(text: string, version: string): void {
    const loaded = this.recent.read(
      this.session.file.uri,
      text,
      version,
      () => loadMarkdown(text, this.editor.schema),
      ({ doc }) => doc.nodeSize * 4 + doc.childCount * 128,
    );
    // 在内存中运行补充事务，视图只接收最终文档。Apply appended transactions in memory before updating the view.
    const { state } = this.editor;
    const load = state.tr
      .replaceWith(0, state.doc.content.size, loaded.doc.content)
      .setMeta("addToHistory", false);
    const { doc } = state.apply(load);
    this.editor.view.updateState(EditorState.create({ doc, plugins: state.plugins }));
    this.search.restore();
    this.latestBaseline = editorBaseline(loaded, this.editor.state.doc);
    this.baselines.set(this.editor.state.doc, this.latestBaseline);
  }

  private serialize(snapshot: ProseMirrorNode, baseline: ProseMirrorNode): string {
    const markdown = this.baselines.get(baseline);
    if (!markdown) throw new Error("The session's baseline snapshot has no Markdown baseline.");
    let result: ReturnType<typeof writeMarkdown>;
    try {
      result = writeMarkdown(markdown, snapshot);
    } catch (error) {
      if (!(error instanceof MarkdownRoundTripError)) throw error;
      // 控制台记录不一致的块路径与类型，通知中显示设计给出的原因。The console records the differing block path and
      // types; the notification shows the design's reason.
      console.error(error.message, error.failure);
      throw new Error(ROUND_TRIP_MESSAGE, { cause: error });
    }
    // 与基线相同（例如按其他编码保存）时写出基线的原文。Equal to the baseline (for example when saving with another
    // encoding): the baseline's source is written.
    const written = result ?? { text: markdown.source, baseline: { ...markdown, doc: snapshot } };
    this.baselines.set(snapshot, written.baseline);
    this.latestBaseline = written.baseline;
    return written.text;
  }
}
