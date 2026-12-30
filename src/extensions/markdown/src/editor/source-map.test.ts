import assert from "node:assert/strict";
import test from "node:test";

import { openMarkdown, readTestInputs } from "./test-editor";

const { splitFrontMatter } = await import("../markdown/front-matter");
const { withoutTrailingNewlines } = await import("../markdown/markdown-syntax");
const { recordBlock } = await import("../markdown/markdown-blocks");
const { lexEditorMarkdown, parseEditorMarkdown } = await import("./markdown-parser");
const {
  MarkdownSourceMapError,
  footnoteContainerText,
  mapSourceBlocks,
  normalizeSourceLineEndings,
  pairSourceBlocks,
} = await import("./source-map");
const { writeMarkdown } = await import("./markdown-writer");

function nonSpaceTokens(body: string) {
  return lexEditorMarkdown(body).filter(
    (token) => token.type !== "space" && token.type !== "footnotes",
  );
}

test("every input file's block and list item ranges hold their token's raw text without trailing newlines", () => {
  for (const { name, source } of readTestInputs()) {
    const normalized = normalizeSourceLineEndings(source);
    const { prefix, body } = splitFrontMatter(normalized.text);
    const blocks = mapSourceBlocks(normalized, prefix.length, lexEditorMarkdown(body));
    const tokens = nonSpaceTokens(body);
    assert.equal(blocks.length, tokens.length, name);
    blocks.forEach((block, index) => {
      const token = tokens[index];
      assert.equal(
        normalizeSourceLineEndings(source.slice(block.range.from, block.range.to)).text,
        withoutTrailingNewlines(token.raw),
        `${name} block ${index}`,
      );
      const items = (token as { items?: { raw: string }[] }).items;
      assert.deepEqual(
        block.items?.map(
          (range) => normalizeSourceLineEndings(source.slice(range.from, range.to)).text,
        ),
        items?.map((item) => withoutTrailingNewlines(item.raw)),
        `${name} items of block ${index}`,
      );
    });
  }
});

test("CRLF input maps source ranges and an unchanged document is not written", () => {
  const source = "---\r\ntitle: note\r\n---\r\nFirst paragraph.\r\n\r\nSecond paragraph.\r\n";
  const { baseline } = openMarkdown(source);

  assert.equal(baseline.source, source);
  assert.equal(writeMarkdown(baseline, baseline.doc), null);
});

test("documents with and without footnotes map their blocks; the footnote container takes no position", () => {
  for (const [source, texts] of [
    ["hello\n", ["hello"]],
    ["\nhello\n", ["hello"]],
    ["a[^1]\n\n[^1]: note\n", ["a[^1]", "[^1]: note"]],
    ["", []],
  ] as const) {
    const blocks = mapSourceBlocks(
      normalizeSourceLineEndings(source),
      0,
      lexEditorMarkdown(source),
    );
    assert.deepEqual(
      blocks.map((block) => source.slice(block.range.from, block.range.to)),
      texts,
      JSON.stringify(source),
    );
  }
});

test("the parser exposes the original table and footnote tokens once per document", () => {
  const body = "# 章节\n| a | b |\n| --- | --- |\n| `x|y` | 1 |\n\nNote[^1]\n\n[^1]: detail\n";
  for (const text of [body, "Plain.\n", body]) {
    let calls = 0;
    const parsed = parseEditorMarkdown(text, (tokens) => {
      calls++;
      assert.deepEqual(
        tokens.map((t) => t.raw),
        lexEditorMarkdown(text).map((t) => t.raw),
      );
    });
    assert.equal(calls, 1);
    assert.deepEqual(parsed, parseEditorMarkdown(text));
  }
  const source = ("---\ntitle: Doc\n---\n" + body).replaceAll("\n", "\r\n");
  const { baseline } = openMarkdown(source);
  const { from, to } = baseline.blocks[2].range;
  assert.equal(source.slice(from, to), "| a | b |\r\n| --- | --- |\r\n| `x|y` | 1 |");
});

test("a width comment and its table occupy one source range including original line endings", () => {
  const table =
    "<!-- agw:table-widths [250,400] -->\r\n| x | y |\r\n| --- | --- |\r\n| `a|b` | c |";
  const source = `Intro.\r\n\r\n${table}\r\n\r\nEnd.\r\n`;
  const { baseline } = openMarkdown(source);
  assert.equal(baseline.blocks.length, 3);
  const { from, to } = baseline.blocks[1].range;
  assert.equal(source.slice(from, to), table);
  const node = baseline.doc.child(1);
  assert.equal(node.type.name, "table");
  node.forEach((row) => {
    assert.deepEqual(row.child(0).attrs.colwidth, [250]);
    assert.deepEqual(row.child(1).attrs.colwidth, [400]);
  });
  assert.equal(writeMarkdown(baseline, baseline.doc), null);
});

test("the baseline maps every block of the loaded document to its source range", () => {
  for (const { name, source } of readTestInputs()) {
    const { baseline } = openMarkdown(source);
    assert.equal(baseline.blocks.length, baseline.doc.childCount, name);
    baseline.doc.forEach((node, _offset, index) => {
      const { range } = baseline.blocks[index];
      const text = normalizeSourceLineEndings(source.slice(range.from, range.to)).text;
      if (node.type.name === "frontMatter") {
        assert.match(text, /^---\n[\s\S]*---$/, name);
      } else {
        assert.ok(text.length > 0, `${name} block ${index}`);
      }
    });
  }
});

test("blocks that do not pair with the source tokens throw MarkdownSourceMapError", () => {
  const source = "- a\n- b\n";
  const blocks = mapSourceBlocks(normalizeSourceLineEndings(source), 0, lexEditorMarkdown(source));
  const list = { type: "bulletList", content: [{ type: "listItem" }] };
  assert.throws(() => pairSourceBlocks([], blocks), MarkdownSourceMapError);
  assert.throws(() => pairSourceBlocks([recordBlock(list)], blocks), MarkdownSourceMapError);
  assert.deepEqual(
    pairSourceBlocks(
      [recordBlock({ ...list, content: [{ type: "listItem" }, { type: "listItem" }] })],
      blocks,
    ),
    [
      {
        range: { from: 0, to: 7 },
        items: [
          { from: 0, to: 3 },
          { from: 4, to: 7 },
        ],
      },
    ],
  );
});

test("only whitespace may follow the footnote container's caption", () => {
  assert.equal(footnoteContainerText("Footnotes"), "");
  assert.equal(footnoteContainerText("Footnotes\n"), "\n");
  assert.throws(() => footnoteContainerText("Footnotesx"), MarkdownSourceMapError);
  assert.throws(() => footnoteContainerText("Notes\n"), MarkdownSourceMapError);
});

test("an empty document gets one empty paragraph that has no source text", () => {
  const { baseline } = openMarkdown("");
  assert.equal(baseline.doc.childCount, 1);
  assert.deepEqual(baseline.blocks, [{ range: { from: 0, to: 0 }, items: null }]);
});
