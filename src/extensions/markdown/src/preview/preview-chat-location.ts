import { Marked } from "marked";
import markedFootnote from "marked-footnote";

import {
  MarkdownLines,
  selectionContext,
  type ChatLocation,
} from "../editor/floating-chat-context";
import { mapSourceBlocks, normalizeSourceLineEndings } from "../editor/source-map";
import { definitionExtension } from "../markdown/parse-markdown";

export function previewChatLocation(article: HTMLElement, source: string) {
  const lines = new MarkdownLines(source);
  const normalized = normalizeSourceLineEndings(source);
  const parser = new Marked({ extensions: [definitionExtension] }, markedFootnote());
  const blocks = mapSourceBlocks(normalized, 0, parser.lexer(normalized.text)).filter(
    (block) => block.type !== "definition" && block.type !== "footnote",
  );
  const elements = new Map(
    Array.from(article.children, (element, index) => [element, blocks[index]]),
  );

  function lineAt(node: Node, offset: number): number | undefined {
    const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
    if (!element || !article.contains(element)) return;
    let root = element;
    while (root.parentElement && root.parentElement !== article) root = root.parentElement;
    const block = elements.get(root);
    if (!block) return;
    const row = element.closest("tr");
    if (row) {
      const start = lines.lineAt(block.range.from);
      return start + row.rowIndex + (row.rowIndex > 0 ? 1 : 0);
    }
    let range = block.range;
    if (block.items) {
      const index = Array.from(root.children).findIndex((entry) => entry.contains(element));
      if (index >= 0) {
        range = block.items[index];
        root = root.children[index];
      }
    }
    const prefix = article.ownerDocument.createRange();
    prefix.setStart(root, 0);
    prefix.setEnd(node, offset);
    const start = lines.lineAt(range.from);
    const fenced = block.type === "code" && !lines.lines[start - 1].startsWith("    ");
    const breaks = prefix.toString().split("\n").length - 1;
    let line = start + Number(fenced) + breaks;
    for (const br of root.querySelectorAll("br")) {
      if (prefix.intersectsNode(br)) line++;
    }
    return Math.min(line, lines.lineAt(range.to));
  }

  return (node: Node, offset: number, selection?: Selection): ChatLocation => {
    const start = lineAt(node, offset);
    if (!selection) return start ? lines.context(start) : {};
    const range = selection.getRangeAt(0);
    const end = lineAt(range.endContainer, range.endOffset);
    const selectedText = selection.toString();
    return start && end ? selectionContext(selectedText, start, end) : { selectedText };
  };
}

export function trackPreviewLocation(
  article: HTMLElement,
  source: string,
  update: (location: ChatLocation) => void,
) {
  const document = article.ownerDocument;
  let locate: ReturnType<typeof previewChatLocation> | undefined;
  const selection = () => {
    const current = document.getSelection();
    return current && article.contains(current.anchorNode) && article.contains(current.focusNode)
      ? current
      : null;
  };
  const onSelection = () => {
    const selected = selection();
    if (!selected) return update({});
    const range = selected.getRangeAt(0);
    locate ??= previewChatLocation(article, source);
    update(
      locate(range.startContainer, range.startOffset, selected.isCollapsed ? undefined : selected),
    );
  };
  const onMouseMove = (event: MouseEvent) => {
    if (selection()?.isCollapsed === false) return;
    const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
    if (!caret || !article.contains(caret.offsetNode)) return;
    locate ??= previewChatLocation(article, source);
    update(locate(caret.offsetNode, caret.offset));
  };
  onSelection();
  article.addEventListener("mousemove", onMouseMove);
  document.addEventListener("selectionchange", onSelection);
  return () => {
    article.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("selectionchange", onSelection);
    update({});
  };
}
