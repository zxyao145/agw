import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { openMarkdown, readTestInputs, type LoadedEditor } from "./test-editor";

const { editAndSave, operationArbitrary } = await import("./test-random-edits");
const { writeMarkdown } = await import("./markdown-writer");

type Operations = Parameters<typeof editAndSave>[1][number];

const inputs = readTestInputs();

function input(name: string): string {
  return inputs.find((candidate) => candidate.name === name)!.source;
}

test("random edits saved up to three times in one editor pass both verifications", () => {
  let htmlSaves = 0;
  let laterSaves = 0;
  fc.assert(
    fc.property(
      fc.constantFrom(...inputs),
      fc.array(operationArbitrary, { minLength: 1, maxLength: 20 }),
      // 在这些位置把编辑分成几轮，每一轮之后保存一次。The edits are divided into rounds at these positions, with one
      // save after each round.
      fc.uniqueArray(fc.integer({ min: 1, max: 19 }), { maxLength: 2 }),
      (input, operations, cuts) => {
        const bounds = [0, ...cuts.filter((cut) => cut < operations.length).sort((a, b) => a - b)];
        const rounds = bounds.map((from, index) => operations.slice(from, bounds[index + 1]));
        for (const [index, text] of editAndSave(input.source, rounds).entries()) {
          if (text?.includes(" data-agw>")) htmlSaves++;
          if (index > 0 && text !== undefined) laterSaves++;
        }
      },
    ),
    { numRuns: 300, seed: 20261019 },
  );
  assert.ok(laterSaves > 0, "no later save in one editor wrote anything");
  assert.ok(htmlSaves > 0, "no edit exercised inline HTML");
});

// fast-check 缩小后的失败用例。Failing cases shrunk by fast-check.
const SHRUNK_CASES: [string, Operations][] = [
  // 行内代码标记加在脚注引用上。An inline code mark on a footnote reference.
  [
    "tiptap-samples.md",
    [
      { kind: "toggleMark", at: 0, from: 0.8333333333333333, length: 0, mark: "code" },
      { kind: "insertText", at: 0, offset: 0, text: "a" },
    ],
  ],
  // 含有 hardBreak 的 paragraph 改为 3 级标题。A paragraph with hard breaks turned into a level 3 heading.
  [
    "html-and-footnotes.md",
    [
      { kind: "setBlockType", at: 0, type: "heading", level: 3 },
      { kind: "toggleTask", at: 0 },
    ],
  ],
  // 删除第一行后 paragraph 以换行开始。A paragraph starting with a newline after its first line is deleted.
  [
    "tiptap-samples.md",
    [
      { kind: "deleteBlock", at: 0 },
      { kind: "deleteBlock", at: 0 },
      { kind: "deleteText", at: 0, from: 0, length: 0 },
    ],
  ],
  // 以标点结尾的 bold 紧挨删除线（marked 的 GFM 规则不把 `~` 当作标点）。Bold ending in punctuation right before
  // strikethrough (marked's GFM rules do not count `~` as punctuation).
  [
    "tiptap-samples.md",
    [
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "strike" },
      { kind: "insertText", at: 0, offset: 0, text: "," },
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "strike" },
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "bold" },
    ],
  ],
  // 斜体与 bold 相邻、外面是删除线：`_` 与 `__` 连在一起会被读成一串。Italic next to bold inside strikethrough:
  // adjoining `_` and `__` would read as one run.
  [
    "html-and-footnotes.md",
    [
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "bold" },
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "strike" },
      { kind: "insertText", at: 0, offset: 0, text: "a" },
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "bold" },
      { kind: "toggleMark", at: 0, from: 0, length: 0, mark: "italic" },
    ],
  ],
  // setext 标题的文字以 `#` 开头。Setext heading text starting with `#`.
  [
    "lists-and-emphasis.md",
    [
      { kind: "insertText", at: 0, offset: 0, text: "a#a" },
      { kind: "deleteText", at: 0, from: 0, length: 0 },
      { kind: "editDefinition", at: 0, path: 0 },
    ],
  ],
];

test("shrunk random edit failures save with both verifications passing", () => {
  for (const [name, operations] of SHRUNK_CASES) editAndSave(input(name), [operations]);
});

type Segment = [text: string, marks: string[]];

/** 把文字为 `target` 的文本块的内容换成 `segments`。Replaces the content of the textblock whose text is `target` with
 *  `segments`. */
function openSegments(source: string, target: string, segments: Segment[]): LoadedEditor {
  const loaded = openMarkdown(source);
  const { editor } = loaded;
  const { schema } = editor;
  let pos = -1;
  editor.state.doc.descendants((node, offset) => {
    if (pos < 0 && node.isTextblock && node.textContent === target) pos = offset;
  });
  const nodes = segments.map(([text, marks]) =>
    schema.text(
      text,
      marks.map((type) =>
        type === "link" ? schema.marks.link.create({ href: "/u" }) : schema.marks[type].create(),
      ),
    ),
  );
  editor.view.dispatch(
    editor.state.tr.replaceWith(
      pos + 1,
      pos + 1 + editor.state.doc.nodeAt(pos)!.content.size,
      nodes,
    ),
  );
  return loaded;
}

/** openSegments 之后保存；返回写出的文字，保存失败时抛出。Saves after openSegments; returns the written text and
 *  throws on failure. */
function saveSegments(source: string, target: string, segments: Segment[]): string | undefined {
  const { editor, baseline } = openSegments(source, target, segments);
  try {
    return writeMarkdown(baseline, editor.state.doc)?.text;
  } finally {
    editor.destroy();
  }
}

function checkHtmlSave(source: string, target: string, segments: Segment[]): string {
  const { editor, baseline } = openSegments(source, target, segments);
  const text = writeMarkdown(baseline, editor.state.doc)!.text;
  assert.match(text, / data-agw>/);
  const reopened = openMarkdown(text);
  try {
    assert.deepEqual(reopened.editor.getJSON(), editor.getJSON());
    assert.equal(writeMarkdown(reopened.baseline, reopened.editor.state.doc), null);
    reopened.editor.commands.insertContentAt(reopened.editor.state.doc.content.size, {
      type: "paragraph",
      content: [{ type: "text", text: "After." }],
    });
    assert.ok(
      writeMarkdown(reopened.baseline, reopened.editor.state.doc)!.text.includes(text.trim()),
    );
    return text;
  } finally {
    editor.destroy();
    reopened.editor.destroy();
  }
}

test("code containing a backtick or escaped pipe saves and reopens with the same marks", () => {
  const cases: [string, string, Segment[]][] = [
    // (a) 表格单元格中含有 `\|` 的行内代码。Inline code holding `\|` in a table cell.
    ["| a |\n| --- |\n| c |\n", "c", [["x\\|y", ["code"]]]],
    // (b) 链接文字中间含有反引号的行内代码。Inline code holding a backtick in the middle of link text.
    [
      "Text.\n",
      "Text.",
      [
        ["run ", ["link"]],
        ["a`b", ["link", "code"]],
        [" now", ["link"]],
      ],
    ],
    // (b) bold 与斜体中含有反引号、`*` 与 `_` 的行内代码。Inline code holding a backtick, `*` and `_` inside bold and
    // italic.
    [
      "Text.\n",
      "Text.",
      [
        ["x ", ["bold", "italic"]],
        ["a`*_b", ["bold", "italic", "code"]],
      ],
    ],
    // (b) 删除线中含有反引号、`~` 与 `~~` 的行内代码。Inline code holding a backtick, `~` and `~~` inside
    // strikethrough.
    [
      "Text.\n",
      "Text.",
      [
        ["x ", ["strike"]],
        ["a`~b~~", ["strike", "code"]],
      ],
    ],
    [
      "- item\n",
      "item",
      [
        ["~ _`", ["link", "bold", "code"]],
        ["plain item after code", []],
        ["a`*b", ["link", "bold", "code"]],
      ],
    ],
    [
      "- [ ] item\n",
      "item",
      [
        ["a`*_b", ["bold", "italic", "code"]],
        ["tight task one", []],
        ["_a`", ["bold", "italic", "strike", "code"]],
      ],
    ],
  ];
  for (const [source, target, segments] of cases) checkHtmlSave(source, target, segments);
});

test("dense marks around literal *, _ and ~ use HTML only within the affected run", () => {
  const segments: Segment[] = [
    ["*,a,b", []],
    ["!aa ", ["bold", "italic"]],
    ["~", ["italic", "strike"]],
    ["!", ["bold", "italic"]],
    ["aa, ,.*_", ["italic", "strike"]],
    ["ba*.,", ["bold", "italic"]],
    ["_*", ["strike"]],
    ["!b_ ", ["bold", "italic", "strike"]],
    ["* !", ["italic"]],
  ];
  checkHtmlSave("Text.\n", "Text.", segments);
  const text = checkHtmlSave("Text.\n", "Text.", [
    ["Before", ["bold"]],
    [" and ", []],
    ...segments,
    [" after ", []],
    ["end", ["italic"]],
  ]);
  assert.ok(text.startsWith("**Before** and "));
  assert.ok(text.endsWith(" after _end_\n"));
});

test("ordinary code on both sides of an ambiguous link keeps its Markdown spelling", () => {
  const text = checkHtmlSave("Text.\n", "Text.", [
    ["before`1", ["code"]],
    [" and ", []],
    ["run ", ["link"]],
    ["a`b", ["link", "code"]],
    [" now", ["link"]],
    [" then ", []],
    ["after`2", ["code"]],
  ]);
  assert.equal(
    text,
    "``before`1`` and [run <code data-agw>a&#96;b</code> now](/u) then ``after`2``\n",
  );
});

test("editing a recovered code span uses Markdown again once it can represent the value", () => {
  const source = checkHtmlSave("| h |\n| --- |\n| c |\n", "c", [["a\\|b", ["code"]]]);
  const { editor, baseline } = openSegments(source, "a\\|b", [["a|b", ["code"]]]);
  assert.equal(writeMarkdown(baseline, editor.state.doc)!.text, "| h |\n| --- |\n| `a\\|b` |\n");
  editor.destroy();
});

test("inline code holding a backtick saves when another delimiter or fence can express it", () => {
  const writable: [Segment[], string][] = [
    [
      [
        ["x ", ["bold"]],
        ["a`*b", ["bold", "code"]],
      ],
      "__x ``a`*b``__\n",
    ],
    [
      [
        ["x ", ["italic"]],
        ["a`_b", ["italic", "code"]],
      ],
      "*x ``a`_b``*\n",
    ],
    [
      [
        ["x ", ["strike"]],
        ["a`~~b", ["strike", "code"]],
      ],
      "~x ``a`~~b``~\n",
    ],
    [
      [
        ["see ", ["link"]],
        ["`a", ["link", "code"]],
      ],
      "[see `` `a ``](/u)\n",
    ],
  ];
  for (const [segments, expected] of writable) {
    assert.equal(saveSegments("Text.\n", "Text.", segments), expected);
  }
});
