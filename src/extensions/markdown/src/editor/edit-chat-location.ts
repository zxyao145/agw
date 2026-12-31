import type { ResolvedPos } from "@tiptap/pm/model";

import type { EditDocument } from "./edit-document";
import { MarkdownLines, selectionContext, type ChatLocation } from "./floating-chat-context";
import type { MarkdownBaseline } from "./markdown-loader";

export function editChatLocation(markdown: MarkdownBaseline) {
  const lines = new MarkdownLines(markdown.source);
  function lineAt(pos: ResolvedPos): number {
    const block = markdown.blocks[pos.index(0)];
    if (!block) return lines.lines.length;
    const item = pos.depth > 1 ? block.items?.[pos.index(1)] : undefined;
    const start = lines.lineAt((item ?? block.range).from);
    if (pos.depth === 0) return start;
    const node = pos.node(1);
    if (node.type.name === "table") {
      const row = pos.index(1);
      return start + row + (row > 0 ? 1 : 0);
    }
    const prefix = pos.doc.textBetween(pos.start(item ? 2 : 1), pos.pos, "\n", (child) =>
      child.type.name === "hardBreak" ? "\n" : "",
    );
    let fencedCode = false;
    let calloutBodyLines = 0;
    for (let depth = 1; depth <= pos.depth; depth += 1) {
      const ancestor = pos.node(depth);
      if (ancestor.type.name === "codeBlock") fencedCode = ancestor.attrs.fenced !== false;
      if (ancestor.type.name === "callout" && pos.index(depth) > 0) calloutBodyLines += 1;
    }
    const opening = node.type.name === "frontMatter" || fencedCode;
    const line = start + Number(opening) + calloutBodyLines + prefix.split("\n").length - 1;
    return Math.min(line, lines.lineAt((item ?? block.range).to));
  }
  return (from: number, to = from): ChatLocation => {
    const start = lineAt(markdown.doc.resolve(from));
    if (from === to) return lines.context(start);
    const text = markdown.doc.textBetween(from, to, "\n", (node) =>
      node.type.name === "hardBreak" ? "\n" : "",
    );
    return selectionContext(text, start, lineAt(markdown.doc.resolve(to)));
  };
}

export function trackEditLocation(
  document: EditDocument,
  update: (location: ChatLocation) => void,
) {
  const { editor, session } = document;
  const { dom } = editor.view;
  let snapshot: MarkdownBaseline | null = null;
  let locate: ReturnType<typeof editChatLocation> | undefined;
  function report(position?: number) {
    const { doc, selection } = editor.state;
    if (
      session.state === "loading" ||
      session.state === "failed" ||
      (selection.empty && position === undefined)
    ) {
      update({});
      return;
    }
    // 每个文档版本只在需要定位时计算一次。Compute positions lazily once per document version.
    if (doc !== snapshot?.doc) {
      snapshot = document.currentMarkdown();
      locate = snapshot ? editChatLocation(snapshot) : undefined;
    }
    if (!locate) return;
    update(selection.empty ? locate(position!) : locate(selection.from, selection.to));
  }
  const onMouseMove = (event: MouseEvent) => {
    if (!editor.state.selection.empty) return;
    const hit = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
    if (hit) report(hit.pos);
  };
  const onSelection = () => report();
  dom.addEventListener("mousemove", onMouseMove);
  dom.addEventListener("mouseup", onMouseMove);
  editor.on("selectionUpdate", onSelection);
  editor.on("update", onSelection);
  const subscription = session.onDidChange(() => {
    if (snapshot && snapshot.doc !== editor.state.doc) onSelection();
  });
  return {
    onSelection,
    dispose() {
      subscription.dispose();
      editor.off("selectionUpdate", onSelection);
      editor.off("update", onSelection);
      dom.removeEventListener("mousemove", onMouseMove);
      dom.removeEventListener("mouseup", onMouseMove);
    },
  };
}
