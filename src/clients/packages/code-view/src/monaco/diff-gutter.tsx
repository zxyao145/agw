import * as React from "react";
import type { CodeDiffTarget } from "../types";
import type { monaco } from "./setup";

type Side = "original" | "modified";
type Item = { top: number; target: CodeDiffTarget };

export function DiffGutter({
  editor,
  renderActions,
}: {
  editor: monaco.editor.IStandaloneDiffEditor;
  renderActions(target: CodeDiffTarget): React.ReactNode;
}) {
  const [layout, setLayout] = React.useState<{ left: number; items: Item[] }>({
    left: 0,
    items: [],
  });
  React.useLayoutEffect(() => {
    const original = editor.getOriginalEditor();
    const modified = editor.getModifiedEditor();
    let frame = 0;
    let side: Side = "modified";
    const update = () => {
      frame = 0;
      const changes = editor.getLineChanges() ?? [];
      const selection = (side === "original" ? original : modified).getSelection();
      const start = selection?.startLineNumber ?? 0;
      // 选区在下一行第一列结束时，排除该行。Exclude a trailing line when the selection ends in column one.
      const end = (selection?.endLineNumber ?? 0) - (selection?.endColumn === 1 ? 1 : 0);
      const selected =
        selection && !selection.isEmpty()
          ? changes.filter(
              (change) =>
                change[`${side}EndLineNumber`] >= start && change[`${side}StartLineNumber`] <= end,
            )
          : [];
      const items: Item[] = [];
      const { width, height } = original.getLayoutInfo();
      const add = (
        pane: monaco.editor.ICodeEditor,
        from: number,
        to: number,
        target: CodeDiffTarget,
      ) => {
        const top = pane.getTopForLineNumber(from) - pane.getScrollTop();
        const bottom = pane.getBottomForLineNumber(to) - pane.getScrollTop();
        if (bottom <= 0 || top >= height) return;
        items.push({ top: Math.max(0, Math.min(top, height - 40)), target });
      };
      if (selected.length) {
        add(
          side === "original" ? original : modified,
          Math.max(start, selected[0]![`${side}StartLineNumber`]),
          Math.min(end, selected.at(-1)![`${side}EndLineNumber`]),
          { changes: selected, selection: { side, start, end } },
        );
      }
      const active = new Set(selected);
      for (const change of changes) {
        if (active.has(change)) continue;
        const target = { changes: [change] };
        if (change.modifiedEndLineNumber === 0)
          add(original, change.originalStartLineNumber, change.originalEndLineNumber, target);
        else add(modified, change.modifiedStartLineNumber, change.modifiedEndLineNumber, target);
      }
      setLayout({ left: width - 28, items });
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(update);
    };
    const subscriptions = [
      editor.onDidUpdateDiff(schedule),
      ...([original, modified] as const).flatMap((pane) => [
        pane.onDidScrollChange(schedule),
        pane.onDidLayoutChange(schedule),
        pane.onDidContentSizeChange(schedule),
        pane.onDidChangeHiddenAreas(schedule),
        pane.onDidChangeViewZones(schedule),
        pane.onDidChangeCursorSelection(() => {
          side = pane === original ? "original" : "modified";
          schedule();
        }),
      ]),
    ];
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [editor]);
  return layout.items.map(({ top, target }) => (
    <div
      className="absolute z-10"
      style={{ left: layout.left, top }}
      key={`${target.changes[0]!.originalStartLineNumber}:${target.changes[0]!.modifiedStartLineNumber}`}
      onMouseDown={(event) => event.preventDefault()}
    >
      {renderActions(target)}
    </div>
  ));
}
