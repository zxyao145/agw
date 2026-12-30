import assert from "node:assert/strict";
import test from "node:test";

import { Marked } from "marked";

import { calloutDefinition, createCalloutTokenizer } from "./callout";
import { parseEditorMarkdown } from "../editor/markdown-parser";
import { parseMarkdown } from "./parse-markdown";

function calloutNode(source: string) {
  return parseMarkdown(source).content?.find((node) => node.type === "callout");
}

test("the tokenizer keeps the quoted source range and parses callout bodies once", () => {
  const source = "> [!NOTE]+ **Header**\n> - [x] task\n> > [!tip]- Nested\n> > body";
  const marked = new Marked({ extensions: [createCalloutTokenizer()] });
  const token = marked.lexer(source).find((item) => item.type === "callout");
  assert.ok(token);
  assert.equal(token.type, "callout");
  assert.equal(token.raw, source);

  for (const document of [parseMarkdown(source), parseEditorMarkdown(source)]) {
    const callout = document.content?.find((node) => node.type === "callout");
    assert.equal(callout?.type, "callout");
    assert.deepEqual(callout?.attrs, { kind: "NOTE", fold: "+" });
    assert.equal(callout?.content?.[0]?.type, "calloutTitle");
    assert.equal(callout?.content?.[0]?.content?.[0]?.marks?.[0]?.type, "bold");
    assert.equal(callout?.content?.[1]?.type, "bulletList");
    assert.equal(callout?.content?.[1]?.content?.[0]?.attrs?.checked, true);
    const nested = callout?.content?.[2];
    assert.equal(nested?.type, "callout");
    assert.deepEqual(nested?.attrs, { kind: "tip", fold: "-" });
  }
});

test("only a quoted first-line header becomes a callout", () => {
  for (const source of [
    "> [!NOTE]text\n> body",
    "> \\[!NOTE]\n> body",
    "> [!NOTE+]\n> body",
    "> text\n> [!NOTE]\n> body",
  ]) {
    assert.equal(
      parseMarkdown(source).content?.find((node) => node.type === "blockquote")?.type,
      "blockquote",
      source,
    );
  }
});

test("aliases, unknown types, case and fold markers retain their documented meanings", () => {
  assert.equal(calloutDefinition("INFO").title, "Info");
  assert.equal(calloutDefinition("summary").title, "Summary");
  assert.equal(calloutDefinition("constructor").title, "Constructor");
  assert.equal(calloutDefinition("CuStOm").title, "CuStOm");

  for (const [source, fold] of [
    ["> [!tip]+\n> body", "+"],
    ["> [!tip]-\n> body", "-"],
    ["> [!tip]\n> body", ""],
  ] as const) {
    assert.equal(calloutNode(source)?.attrs?.fold, fold);
  }
});
