import assert from "node:assert/strict";
import test from "node:test";

import type { JSONContent } from "@tiptap/core";

import { parseEditorMarkdown } from "../editor/markdown-parser";
import { findHighlightInputMatch } from "./highlight";
import { parseMarkdown } from "./parse-markdown";

function textNodes(document: JSONContent): JSONContent[] {
  const found: JSONContent[] = [];
  function visit(node: JSONContent): void {
    if (node.type === "text") found.push(node);
    else node.content?.forEach(visit);
  }
  visit(document);
  return found;
}

function hasMark(node: JSONContent, type: string): boolean {
  return Boolean(node.marks?.some((mark) => mark.type === type));
}

test("Preview and Mixed parse highlight with nested formatting and inline code", () => {
  const source = "==one **bold** `==` two==";
  for (const document of [parseMarkdown(source), parseEditorMarkdown(source)]) {
    const nodes = textNodes(document);
    assert.equal(nodes.map((node) => node.text).join(""), "one bold == two");
    assert.ok(nodes.every((node) => hasMark(node, "highlight")));
    assert.ok(nodes.some((node) => node.text === "bold" && hasMark(node, "bold")));
    assert.ok(nodes.some((node) => node.text === "==" && hasMark(node, "code")));
  }
});

test("comparison operators, code, escaped delimiters and invalid boundaries stay unhighlighted", () => {
  const sources = [
    "if a == b && c == d",
    "a === b",
    "====",
    "`==text==`",
    String.raw`\==text==`,
    "== text==",
    "==text ==",
    "==text===",
  ];
  for (const source of sources) {
    for (const parse of [parseMarkdown, parseEditorMarkdown]) {
      assert.ok(
        textNodes(parse(source)).every((node) => !hasMark(node, "highlight")),
        source,
      );
    }
  }
});

test("the input rule uses the tokenizer boundaries and skips code and escaped delimiters", () => {
  const match = findHighlightInputMatch("before ==text==");
  assert.equal(match?.text, "==text==");
  assert.equal(match?.replaceWith, "text");
  assert.equal(match?.index, 7);
  assert.equal(findHighlightInputMatch("if a == b"), null);
  assert.equal(findHighlightInputMatch("a === b"), null);
  assert.equal(findHighlightInputMatch("`==text==`"), null);
  assert.equal(findHighlightInputMatch(String.raw`\==text==`), null);
  assert.equal(findHighlightInputMatch("== text=="), null);
  assert.equal(findHighlightInputMatch("==text =="), null);
});
