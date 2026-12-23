"use client";

import * as React from "react";

import type { LineChange } from "../line-remap";
import type { CodeTextModel } from "../text-model";
import type { CodeViewerProps } from "../types";
import { SourceEditorContext } from "../source-editor-scope";
import { createCodeModel, editorOptions } from "./editor-options";
import { applyHostAppearance, readHostAppearance } from "./host-appearance";
import { monaco } from "./setup";
import { StatusBar } from "./status-bar";
import { CodeTextModelImpl } from "./text-model-impl";
import {
  createEditorSide,
  disposeEditorSide,
  type EditorSide,
  useCodeViewSide,
  useTextSync,
} from "./use-code-view-side";
import { useDocumentFormatting } from "./use-document-formatting";
import { useHostAppearanceUpdates } from "./use-host-appearance";

const editors = new WeakMap<object, monaco.editor.IStandaloneCodeEditor>();

// 大文件仅延后链接和色块扫描。括号随首屏绘制，切换标签时保留模型上的括号索引。
// Defer only link and color scans on large files. Paint brackets on first render and keep their index across switches.
function prepareDecorations(
  editor: monaco.editor.IStandaloneCodeEditor,
  model: monaco.editor.ITextModel,
) {
  const enabled = model.getValueLength() < 256 * 1024;
  if (editor.getOption(monaco.editor.EditorOption.links) !== enabled)
    editor.updateOptions({ links: enabled, colorDecorators: enabled });
  if (enabled) return;
  const timer = setTimeout(() => {
    if (editor.getModel() !== model) return;
    editor.updateOptions({ links: true, colorDecorators: true });
  }, 75);
  return () => clearTimeout(timer);
}

function requireImpl(model: CodeTextModel): CodeTextModelImpl {
  if (!(model instanceof CodeTextModelImpl)) {
    throw new Error("The text model was not created by loadCodeTextModel.");
  }
  return model;
}

/** 插入文字中的换行数。The number of line breaks in inserted text. */
function lineBreaks(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

/**
 * Source 的编辑器与状态栏（设计文档第 1、3、5 节）。只读时编辑器使用自己的模型显示 `text`；可编辑时跟随宿主文本模型的
 * 当前模型，换模型后重新建立行区域与行操作。内容的种类与文本模型在挂载后不变，文件路径变化时由外层用 key 重新挂载。
 * Source's editor and status bar (design sections 1, 3 and 5). Read-only, the editor shows `text` in its own model;
 * editable, it follows the host text model's current model and rebuilds the line zones and action after each model
 * change. The content kind and text model stay fixed once mounted; the outer component remounts it by key when the file
 * path changes.
 */
export default function CodeViewerImpl(props: CodeViewerProps) {
  const { content } = props;
  const editable = content.kind === "editable";
  const hostRef = React.useRef<HTMLDivElement>(null);
  const viewState = React.useRef<{ uri: string; state: monaco.editor.ICodeEditorViewState } | null>(
    null,
  );
  const [editor, setEditor] = React.useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [ownModel, setOwnModel] = React.useState<monaco.editor.ITextModel | null>(null);
  const [side, setSide] = React.useState<EditorSide | null>(null);
  const [fileName, setFileName] = React.useState<string | null>(null);
  const textModel = editable ? requireImpl(content.model) : null;
  const scope = React.useContext(SourceEditorContext);
  const shared = editable ? scope : null;

  React.useLayoutEffect(() => {
    const host = hostRef.current!;
    const existing = shared && editors.get(shared);
    const container = shared
      ? (existing?.getContainerDomNode() ?? document.createElement("div"))
      : host;
    if (shared) {
      container.className = "h-full w-full";
      host.appendChild(container);
    }
    const created =
      existing ??
      monaco.editor.create(container, {
        ...editorOptions(applyHostAppearance(readHostAppearance(host)), {
          readOnly: !editable,
          wordWrap: props.wordWrap,
        }),
        ariaLabel: props.ariaLabel,
        model: null,
      });
    if (shared && !existing) {
      // 单击替换预览时旧文件会先关闭。保留一个空模型，避免 Monaco 在这段间隙终止并重建 worker。
      // Preview replacement closes the old file first. Keep an empty model so Monaco doesn't restart its worker in the gap.
      const emptyModel = monaco.editor.createModel("", "plaintext");
      editors.set(shared, created);
      shared.current = {
        dispose() {
          editors.delete(shared);
          created.dispose();
          emptyModel.dispose();
        },
      };
    }
    let currentSide: EditorSide | null = null;
    let subscription: monaco.IDisposable | null = null;
    let model: monaco.editor.ITextModel | null = null;
    let cancelDecorations: (() => void) | undefined;
    // 换模型之前移除旧模型上的行区域与行操作。The old model's zones and action go before the model changes.
    const attach = (model: monaco.editor.ITextModel | null) => {
      if (currentSide !== null) disposeEditorSide(currentSide);
      cancelDecorations?.();
      cancelDecorations = shared && model ? prepareDecorations(created, model) : undefined;
      created.setModel(model);
      currentSide = model && createEditorSide(created);
      setSide(currentSide);
    };
    if (textModel === null) {
      model = createCodeModel(content.kind === "text" ? content.text : "", props.filePath);
      setOwnModel(model);
      attach(model);
    } else {
      textModel.composing = () => created.inComposition;
      attach(textModel.current);
      setFileName(textModel.file?.name ?? null);
      subscription = textModel.onDidChangeModel(() => {
        attach(textModel.current);
        setFileName(textModel.file?.name ?? null);
      });
    }
    const saved = textModel?.viewState ?? viewState.current;
    if (saved && (textModel === null || saved.uri === created.getModel()?.uri.toString())) {
      created.restoreViewState(saved.state);
    }
    setEditor(created);
    return () => {
      const uri = created.getModel()?.uri.toString();
      const state = created.saveViewState();
      viewState.current = uri && state ? { uri, state } : null;
      if (textModel) {
        textModel.viewState = viewState.current;
        textModel.composing = () => false;
      }
      subscription?.dispose();
      if (currentSide !== null) disposeEditorSide(currentSide);
      if (shared) {
        container.remove();
        created.setModel(null);
        cancelDecorations?.();
      } else created.dispose();
      model?.dispose();
      setEditor(null);
      setOwnModel(null);
      setSide(null);
    };
    // 只在挂载时创建；之后的文字、标签与选项由下面的 effect 同步。Created on mount only; later text, labels and options
    // sync below.
  }, []);

  React.useLayoutEffect(() => {
    editor?.updateOptions({ ariaLabel: props.ariaLabel });
  }, [editor, props.ariaLabel]);

  React.useLayoutEffect(() => {
    const wordWrap = props.wordWrap ? "on" : "off";
    if (editor && editor.getOption(monaco.editor.EditorOption.wordWrap) !== wordWrap)
      editor.updateOptions({ wordWrap });
  }, [editor, props.wordWrap]);

  useTextSync(editor, ownModel, content.kind === "text" ? content.text : "");
  useHostAppearanceUpdates(hostRef, (font) => editor?.updateOptions(font), shared);
  const portals = useCodeViewSide(side, props);

  const shown = content.kind === "text" || content.shown;
  const shouldAutoFocus = React.useEffectEvent(() => props.autoFocus !== false);
  // 新读入的文件显示后编辑器获得焦点，键盘输入直接进入编辑器。A newly shown file focuses the editor for typing.
  React.useLayoutEffect(() => {
    if (!editable || !shown || !side) return;
    if (shouldAutoFocus()) side.editor.focus();
    // 共享编辑器已恢复视图状态，立即绘制新模型，不再等下一帧。
    // Render the shared editor's restored view now instead of waiting another frame for the new model.
    if (shared) side.editor.render();
  }, [editable, shown, side, shared]);

  const reveal = content.kind === "editable" ? content.reveal : undefined;
  React.useLayoutEffect(() => {
    if (!shown || !side || !reveal) return;
    const { editor } = side;
    const model = editor.getModel();
    if (!model) return;
    const lineNumber = Math.min(reveal.lineNumber, model.getLineCount());
    editor.setPosition({ lineNumber, column: 1 });
    editor.revealLineInCenter(lineNumber);
    editor.focus();
    reveal.onReveal();
  }, [shown, side, reveal]);

  const reportLines = React.useEffectEvent((changes: readonly LineChange[]) => {
    if (content.kind === "editable") content.onDidChangeLines(changes);
  });
  React.useEffect(() => {
    if (editor === null || !editable) return;
    const subscription = editor.onDidChangeModelContent((event) => {
      // 读入与放弃修改不移动行。Loads and discarded changes move no lines.
      if (event.isFlush || event.changes.length === 0) return;
      reportLines(
        event.changes.map((change) => ({
          startLineNumber: change.range.startLineNumber,
          endLineNumber: change.range.endLineNumber,
          insertedLineCount: lineBreaks(change.text),
        })),
      );
    });
    return () => subscription.dispose();
  }, [editor, editable]);

  useDocumentFormatting(editor, {
    enabled: editable,
    fileName,
    onFormatChange: (format) => {
      if (content.kind === "editable") content.onFormatChange(format);
    },
    onError: (message) => {
      if (content.kind === "editable") content.onError(message);
    },
  });

  return (
    <>
      <div
        ref={hostRef}
        className="agw-code-view-editor min-h-0 flex-1 font-mono"
        data-code-view="source"
        hidden={!shown}
      />
      {editor !== null && shown ? (
        <StatusBar
          editor={editor}
          editable={editable}
          encoding={content.kind === "editable" ? content.encoding : null}
        />
      ) : null}
      {portals}
    </>
  );
}
