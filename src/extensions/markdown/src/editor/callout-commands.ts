import { InputRule, type Editor } from "@tiptap/core";
import { Fragment, type ResolvedPos } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";

// Callout 输入与键盘操作。Callout input and keyboard actions.

function calloutDepth(position: ResolvedPos): number {
  for (let depth = position.depth; depth > 0; depth -= 1) {
    if (position.node(depth).type.name === "callout") return depth;
  }
  return -1;
}

function ancestorDepth(position: ResolvedPos, name: string): number {
  for (let depth = position.depth; depth > 0; depth -= 1) {
    if (position.node(depth).type.name === name) return depth;
  }
  return -1;
}

export function calloutEnter(editor: Editor): boolean {
  const { state, view } = editor;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;

  if ($from.parent.type.name === "calloutTitle" && calloutDepth($from) > 0) {
    const title = $from.parent;
    const titlePosition = $from.before();
    const before = title.content.cut(0, $from.parentOffset);
    const after = title.content.cut($from.parentOffset);
    const nextTitle = title.type.create(title.attrs, before);
    const paragraph = state.schema.nodes.paragraph.create(null, after);
    const tr = state.tr.replaceWith(
      titlePosition,
      titlePosition + title.nodeSize,
      Fragment.fromArray([nextTitle, paragraph]),
    );
    tr.setSelection(TextSelection.create(tr.doc, titlePosition + nextTitle.nodeSize + 1));
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  if ($from.parent.type.name !== "paragraph" || $from.parent.content.size !== 0) return false;
  const depth = calloutDepth($from);
  if (
    depth < 1 ||
    $from.index(depth) !== $from.node(depth).childCount - 1 ||
    $from.node(depth).lastChild !== $from.parent
  ) {
    return false;
  }
  const position = $from.after(depth);
  const paragraph = state.schema.nodes.paragraph.create();
  const tr = state.tr.insert(position, paragraph);
  tr.setSelection(TextSelection.create(tr.doc, position + 1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function calloutBackspace(editor: Editor): boolean {
  const { state, view } = editor;
  const { selection } = state;
  if (!(selection instanceof TextSelection) || !selection.empty) return false;
  const { $from } = selection;
  if ($from.parent.type.name !== "calloutTitle" || $from.parentOffset !== 0) return false;

  const depth = calloutDepth($from);
  if (depth < 1) return false;
  const callout = $from.node(depth);
  const position = $from.before(depth);
  const paragraph = state.schema.nodes.paragraph.create(null, callout.child(0).content);
  const content = [paragraph, ...callout.content.content.slice(1)];
  const blockquote = state.schema.nodes.blockquote.create(null, Fragment.fromArray(content));
  const tr = state.tr.replaceWith(position, position + callout.nodeSize, blockquote);
  tr.setSelection(TextSelection.create(tr.doc, position + 2));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export const calloutInputRule = new InputRule({
  find: /^\[!([a-z][a-z0-9_-]*)\] $/i,
  handler: ({ state, range, match }) => {
    const { doc, schema, tr } = state;
    if (
      doc.rangeHasMark(range.from, range.to, schema.marks.code) ||
      doc.rangeHasMark(range.from, range.to, schema.marks.link)
    ) {
      return null;
    }
    const $start = tr.doc.resolve(range.from);
    const depth = ancestorDepth($start, "blockquote");
    if (
      depth < 1 ||
      $start.parent.type.name !== "paragraph" ||
      $start.parentOffset !== 0 ||
      $start.index(depth) !== 0 ||
      $start.node(depth).type.name !== "blockquote"
    ) {
      return null;
    }
    const quote = $start.node(depth);
    if (
      quote.firstChild?.type.name !== "paragraph" ||
      quote.firstChild.textContent.trimEnd() !== match[0].trimEnd()
    ) {
      return null;
    }
    const position = $start.before(depth);
    const callout = schema.nodes.callout.create({ kind: match[1].toLowerCase(), fold: "" }, [
      schema.nodes.calloutTitle.create(),
      ...quote.content.content.slice(1),
    ]);
    tr.replaceWith(position, position + quote.nodeSize, callout);
    tr.setSelection(TextSelection.create(tr.doc, position + 2));
  },
});
