import * as React from "react";
import { createPortal } from "react-dom";

import { CodeViewLocationContext } from "../source-editor-scope";
import type { CodeDiffSide, CodeViewSideProps } from "../types";
import { LINE_TARGETS, LineActionController } from "./line-zone-action";
import { LineZoneLayer } from "./line-zones";
import type { monaco } from "./setup";

/**
 * 一个编辑器当前模型上的行区域与行操作。编辑器换模型后 view zone 与装饰都会清除，所以每个模型各建一个。
 * The line zones and line action on an editor's current model. Changing the model clears view zones and decorations,
 * so each model gets its own.
 */
export interface EditorSide {
  editor: monaco.editor.IStandaloneCodeEditor;
  zones: LineZoneLayer;
  actions: LineActionController;
}

export function createEditorSide(editor: monaco.editor.IStandaloneCodeEditor): EditorSide {
  return {
    editor,
    zones: new LineZoneLayer(editor),
    actions: new LineActionController(editor),
  };
}

/** 在编辑器释放或换模型之前调用。Call before the editor is disposed or changes its model. */
export function disposeEditorSide(side: EditorSide): void {
  side.actions.dispose();
  side.zones.dispose();
}

/**
 * 只读模型收到同一个文件的新文字时保留滚动位置与折叠状态。
 * New text of the same file in a read-only model keeps the scroll position and folding.
 */
export function useTextSync(
  editor: monaco.editor.IStandaloneCodeEditor | null,
  model: monaco.editor.ITextModel | null,
  text: string,
): void {
  React.useLayoutEffect(() => {
    if (editor === null || model === null || model.getValue() === text) return;
    const state = editor.saveViewState();
    model.setValue(text);
    editor.restoreViewState(state);
  }, [editor, model, text]);
}

const NO_CONTAINERS: ReadonlyMap<string, HTMLElement> = new Map();

function sameContainers(
  left: ReadonlyMap<string, HTMLElement>,
  right: ReadonlyMap<string, HTMLElement>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, container] of left) {
    if (right.get(key) !== container) return false;
  }
  return true;
}

function useCodeViewLocation(
  side: EditorSide | null,
  diffSide: string | undefined,
  opposite: EditorSide | undefined,
) {
  const report = React.useContext(CodeViewLocationContext);
  React.useEffect(() => {
    if (!side || !report) return;
    const { editor } = side;
    const model = editor.getModel();
    if (!model) return;
    const source = diffSide === undefined ? {} : { diffSide };
    let hovered: number | undefined;
    const update = () => {
      const selection = editor.getSelection();
      if (!selection || editor.getModel() !== model) return;
      if (!selection.isEmpty()) {
        report({
          ...source,
          selectionStartLine: selection.startLineNumber,
          selectionEndLine: selection.endLineNumber,
          selectedText: model.getValueInRange(selection),
        });
      } else {
        const lineNumber = hovered ?? selection.positionLineNumber;
        report({ ...source, lineNumber, lineText: model.getLineContent(lineNumber) });
      }
    };
    const onChange = () => {
      hovered = undefined;
      update();
    };
    if (editor.getSelection()?.isEmpty() === false) update();
    const listeners = [
      editor.onMouseMove(({ target }) => {
        const line = target.position?.lineNumber;
        if (!line || line === hovered || !LINE_TARGETS.has(target.type)) return;
        if (opposite?.editor.getSelection()?.isEmpty() === false) return;
        hovered = line;
        if (editor.getSelection()?.isEmpty()) update();
      }),
      editor.onMouseLeave(() => {
        hovered = undefined;
      }),
      editor.onDidChangeCursorSelection(onChange),
      editor.onDidChangeModelContent(onChange),
    ];
    return () => {
      for (const listener of listeners) listener.dispose();
      report(null);
    };
  }, [side, report, diffSide, opposite]);
}

/**
 * 让一个编辑器显示 `props` 的行区域、行操作与整行标记；返回渲染行区域内容的 portal。
 * Makes one editor show the line zones, line action and marks of `props`; returns the portals of the zone content.
 */
export function useCodeViewSide(
  side: EditorSide | null,
  props: CodeViewSideProps | CodeDiffSide,
  opposite?: EditorSide,
): React.ReactNode {
  const [containers, setContainers] = React.useState(NO_CONTAINERS);
  useCodeViewLocation(side, "label" in props ? props.label : undefined, opposite);

  React.useLayoutEffect(() => {
    if (side === null) return;
    const next = side.zones.sync(props.lineZones);
    setContainers((current) => (sameContainers(current, next) ? current : next));
  }, [side, props.lineZones]);

  React.useLayoutEffect(() => {
    side?.actions.setAction(props.lineZoneAction);
  }, [side, props.lineZoneAction]);

  React.useLayoutEffect(() => {
    side?.actions.setMarkedLines(props.markedLines);
  }, [side, props.markedLines]);

  // 只为当前仍存在的区域渲染 portal：区域移除时，React 先卸载内容，再由上面的 effect 移除容器。Portals render only
  // for zones still present, so a removed zone's content unmounts before the effect above removes its container.
  return props.lineZones.flatMap((zone) => {
    const container = containers.get(zone.key);
    return container === undefined
      ? []
      : [createPortal(props.renderLineZone(zone), container, zone.key)];
  });
}
