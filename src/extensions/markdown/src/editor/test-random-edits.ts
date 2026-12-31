// 测试用：随机编辑（设计“测试”中的随机编辑）。使用编辑器自身的事务与命令；每个操作带一组 [0, 1) 的数，执行时按当前文档
// 选择目标。
// For tests: random edits (the random editing case of the design's tests). Real editor transactions and commands;
// each operation carries numbers in [0, 1) and picks its target from the current document when it runs.
import assert from "node:assert/strict";

import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import fc from "fast-check";

import { composeMarkdown, writeMarkdown } from "./markdown-writer";
import { openMarkdown } from "./test-editor";

const ALPHABET = "abc XYZ 12.,!?*_[]#>-+|\\:/()&<~`=";
const MARKS = ["bold", "italic", "strike", "code", "highlight"] as const;
const BLOCK_TYPES = [
  "paragraph",
  "heading",
  "codeBlock",
  "bulletList",
  "orderedList",
  "blockquote",
  "callout",
] as const;

export type Operation =
  | { kind: "insertText"; at: number; offset: number; text: string }
  | { kind: "deleteText"; at: number; from: number; length: number }
  | {
      kind: "toggleMark";
      at: number;
      from: number;
      length: number;
      mark: (typeof MARKS)[number] | "link";
    }
  | { kind: "setBlockType"; at: number; type: (typeof BLOCK_TYPES)[number]; level: number }
  | { kind: "moveBlock"; at: number; to: number }
  | { kind: "deleteBlock"; at: number }
  | { kind: "toggleTask"; at: number }
  | { kind: "toggleTodoCell" | "addRow"; at: number }
  | { kind: "editRawBlock"; at: number; text: string }
  | { kind: "editDefinition"; at: number; path: number }
  | { kind: "insertCode"; at: number; offset: number; text: string; marks: EnclosingMark[] };

// 可以包住行内代码的标记。Marks that can enclose inline code.
const ENCLOSING_MARKS = ["link", "bold", "italic", "strike", "highlight"] as const;
type EnclosingMark = (typeof ENCLOSING_MARKS)[number];

const unit = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const text = fc.string({
  unit: fc.constantFrom(...ALPHABET.split("")),
  minLength: 1,
  maxLength: 6,
});
// 行内代码常含反引号、分隔符与 `\|`。Exercise backticks, delimiters and `\|` in inline code.
const codeText = fc.oneof(
  fc.constantFrom("a`b", "`", "x\\|y", "a`*b", "a`_b", "a`*_b", "a`~~b", "a`~b~~"),
  fc.string({ unit: fc.constantFrom(..."ab`*_~\\| "), minLength: 1, maxLength: 5 }),
);

export const operationArbitrary: fc.Arbitrary<Operation> = fc.oneof(
  fc.record({ kind: fc.constant("insertText" as const), at: unit, offset: unit, text }),
  fc.record({ kind: fc.constant("deleteText" as const), at: unit, from: unit, length: unit }),
  fc.record({
    kind: fc.constant("toggleMark" as const),
    at: unit,
    from: unit,
    length: unit,
    mark: fc.constantFrom(...MARKS, "link" as const),
  }),
  fc.record({
    kind: fc.constant("setBlockType" as const),
    at: unit,
    type: fc.constantFrom(...BLOCK_TYPES),
    level: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({ kind: fc.constant("moveBlock" as const), at: unit, to: unit }),
  fc.record({ kind: fc.constant("deleteBlock" as const), at: unit }),
  fc.record({ kind: fc.constant("toggleTask" as const), at: unit }),
  fc.record({ kind: fc.constantFrom("toggleTodoCell" as const, "addRow" as const), at: unit }),
  fc.record({
    kind: fc.constant("editRawBlock" as const),
    at: unit,
    text: fc.string({ unit: fc.constantFrom(..."abcxyz"), minLength: 1, maxLength: 4 }),
  }),
  fc.record({
    kind: fc.constant("editDefinition" as const),
    at: unit,
    path: fc.integer({ min: 0, max: 99 }),
  }),
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("insertCode" as const),
      at: unit,
      offset: unit,
      text: codeText,
      marks: fc.subarray([...ENCLOSING_MARKS]),
    }),
  },
);

type Located = { node: ProseMirrorNode; pos: number };

function collect(editor: Editor, predicate: (node: ProseMirrorNode) => boolean): Located[] {
  const found: Located[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (predicate(node)) found.push({ node, pos });
  });
  return found;
}

function pick<T>(items: readonly T[], fraction: number): T | undefined {
  return items.length ? items[Math.floor(fraction * items.length)] : undefined;
}

// 可以输入文字的块：paragraph、标题与代码块（原文块与 front matter 由专门的操作编辑）。
// Blocks that take typed text: paragraphs, headings and code blocks (raw blocks and front matter have their own
// operations).
function editableTextblock(node: ProseMirrorNode): boolean {
  return ["paragraph", "heading", "codeBlock"].includes(node.type.name);
}

function topLevelBlocks(editor: Editor): Located[] {
  const blocks: Located[] = [];
  editor.state.doc.forEach((node, offset) => {
    if (node.type.name !== "frontMatter") blocks.push({ node, pos: offset });
  });
  return blocks;
}

function applyOperation(editor: Editor, op: Operation): void {
  const { state } = editor;
  switch (op.kind) {
    case "insertText": {
      const target = pick(collect(editor, editableTextblock), op.at);
      if (!target) return;
      const position = target.pos + 1 + Math.floor(op.offset * (target.node.content.size + 1));
      editor.view.dispatch(state.tr.insertText(op.text, position));
      return;
    }
    case "deleteText": {
      const target = pick(collect(editor, editableTextblock), op.at);
      if (!target || !target.node.content.size) return;
      const size = target.node.content.size;
      const from = Math.floor(op.from * size);
      const to = Math.min(size, from + 1 + Math.floor(op.length * (size - from)));
      editor.view.dispatch(state.tr.delete(target.pos + 1 + from, target.pos + 1 + to));
      return;
    }
    case "toggleMark": {
      const target = pick(
        collect(
          editor,
          (node) => ["paragraph", "heading"].includes(node.type.name) && node.content.size > 0,
        ),
        op.at,
      );
      if (!target) return;
      const size = target.node.content.size;
      const from = target.pos + 1 + Math.floor(op.from * size);
      const to = Math.min(target.pos + 1 + size, from + 1 + Math.floor(op.length * size));
      const chain = editor.chain().setTextSelection({ from, to });
      if (op.mark === "link") {
        chain.toggleMark("link", { href: "/linked" }).run();
      } else {
        chain.toggleMark(op.mark).run();
      }
      return;
    }
    case "setBlockType": {
      const target = pick(
        topLevelBlocks(editor).filter(({ node }) =>
          ["paragraph", "heading"].includes(node.type.name),
        ),
        op.at,
      );
      if (!target) return;
      const chain = editor.chain().setTextSelection(target.pos + 1);
      if (op.type === "paragraph") chain.setParagraph().run();
      else if (op.type === "heading") chain.setHeading({ level: op.level as 1 | 2 | 3 }).run();
      else if (op.type === "codeBlock") chain.toggleCodeBlock().run();
      else if (op.type === "bulletList") chain.toggleBulletList().run();
      else if (op.type === "orderedList") chain.toggleOrderedList().run();
      else if (op.type === "callout") {
        const { callout, calloutTitle } = state.schema.nodes;
        const block = callout.createChecked({ kind: "note", fold: "" }, [
          calloutTitle.create(),
          target.node,
        ]);
        editor.view.dispatch(
          state.tr.replaceWith(target.pos, target.pos + target.node.nodeSize, block),
        );
      } else chain.toggleBlockquote().run();
      return;
    }
    case "moveBlock": {
      const blocks = topLevelBlocks(editor);
      const target = pick(blocks, op.at);
      if (!target || blocks.length < 2) return;
      const tr = state.tr.delete(target.pos, target.pos + target.node.nodeSize);
      const positions: number[] = [];
      tr.doc.forEach((node, offset) => {
        if (node.type.name !== "frontMatter") positions.push(offset);
      });
      positions.push(tr.doc.content.size);
      tr.insert(pick(positions, op.to)!, target.node);
      editor.view.dispatch(tr);
      return;
    }
    case "deleteBlock": {
      const blocks = topLevelBlocks(editor);
      const target = pick(blocks, op.at);
      if (!target || blocks.length < 2) return;
      editor.view.dispatch(state.tr.delete(target.pos, target.pos + target.node.nodeSize));
      return;
    }
    case "toggleTask": {
      const target = pick(
        collect(editor, (node) => node.type.name === "listItem" && node.attrs.checked !== null),
        op.at,
      );
      if (!target) return;
      editor.view.dispatch(
        state.tr.setNodeMarkup(target.pos, undefined, {
          ...target.node.attrs,
          checked: !target.node.attrs.checked,
        }),
      );
      return;
    }
    case "toggleTodoCell":
    case "addRow": {
      const target = pick(
        collect(editor, (node) => node.type.name === "tableCell"),
        op.at,
      );
      if (!target) return;
      if (op.kind === "addRow") {
        editor
          .chain()
          .setTextSelection(target.pos + 2)
          .addRowAfter()
          .run();
      } else {
        editor.view.dispatch(
          state.tr.setNodeAttribute(target.pos, "checked", !target.node.attrs.checked),
        );
      }
      return;
    }
    case "editRawBlock": {
      // 在 HTML 块或脚注定义的末尾输入文字，块仍是同一种原文块。Typing at the end of an HTML block or footnote
      // definition keeps it the same kind of raw block.
      const target = pick(
        collect(
          editor,
          (node) => node.type.name === "rawBlock" && node.attrs.kind !== "definition",
        ),
        op.at,
      );
      if (!target) return;
      editor.view.dispatch(state.tr.insertText(op.text, target.pos + 1 + target.node.content.size));
      return;
    }
    case "editDefinition": {
      const target = pick(
        collect(
          editor,
          (node) => node.type.name === "rawBlock" && node.attrs.kind === "definition",
        ),
        op.at,
      );
      if (!target) return;
      const label = /^\s*\[([^\]]+)\]:/.exec(target.node.textContent)![1];
      editor.view.dispatch(
        state.tr.insertText(
          `[${label}]: /changed/${op.path}`,
          target.pos + 1,
          target.pos + 1 + target.node.content.size,
        ),
      );
      return;
    }
    case "insertCode": {
      // 在 paragraph（包括表格单元格中的）或标题中插入一段行内代码，外面带上选中的标记。Inserts inline code into a
      // paragraph (table cells included) or heading, enclosed by the chosen marks.
      const target = pick(
        collect(editor, (node) => ["paragraph", "heading"].includes(node.type.name)),
        op.at,
      );
      if (!target) return;
      const { schema } = state;
      const marks = [
        schema.marks.code.create(),
        ...op.marks.map((name) =>
          name === "link"
            ? schema.marks.link.create({ href: "/linked" })
            : schema.marks[name].create(),
        ),
      ];
      const position = target.pos + 1 + Math.floor(op.offset * (target.node.content.size + 1));
      editor.view.dispatch(state.tr.insert(position, schema.text(op.text, marks)));
      return;
    }
  }
}

// 每轮保存并沿用前一次的基线。Save each round against the preceding result.
export function editAndSave(
  source: string,
  rounds: readonly (readonly Operation[])[],
): (string | undefined)[] {
  const loaded = openMarkdown(source);
  const { editor } = loaded;
  let { baseline } = loaded;
  const outcomes: (string | undefined)[] = [];
  try {
    for (const operations of rounds) {
      for (const op of operations) applyOperation(editor, op);
      const { doc } = editor.state;
      const saved = writeMarkdown(baseline, doc);
      if (saved) {
        for (const span of composeMarkdown(baseline, doc).preserved) {
          assert.ok(saved.text.includes(baseline.source.slice(span.source.from, span.source.to)));
        }
      }
      outcomes.push(saved?.text);
      baseline = saved?.baseline ?? { ...baseline, doc };
    }
    return outcomes;
  } finally {
    editor.destroy();
  }
}
