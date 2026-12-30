import assert from "node:assert/strict";
import { test } from "node:test";

import { openMarkdown } from "./test-editor";
import { editChatLocation } from "./edit-chat-location";

test("Mixed maps selected text and pointer positions to Markdown source lines", () => {
  const source = [
    "---",
    "title: test",
    "---",
    "# Title",
    "",
    "one **bold**",
    "two",
    "",
    "- first",
    "- second",
    "",
    "~~~ts",
    "alpha",
    "beta",
    "~~~",
    "",
    "| Name |",
    "| --- |",
    "| Sample |",
  ].join("\r\n");
  const { editor, baseline } = openMarkdown(source);
  const locate = editChatLocation(baseline);
  const positions = new Map<string, number>();
  baseline.doc.descendants((node, position) => {
    if (node.isText) {
      for (const value of ["Title", "bold", "two", "second", "beta", "Sample"]) {
        const offset = node.text!.indexOf(value);
        if (offset !== -1) positions.set(value, position + offset);
      }
    }
  });
  for (const [value, line] of [
    ["Title", 4],
    ["two", 7],
    ["second", 10],
    ["beta", 14],
    ["Sample", 19],
  ] as const) {
    assert.deepEqual(locate(positions.get(value)!), {
      lineNumber: String(line),
      lineText: source.split("\r\n")[line - 1],
    });
  }
  assert.deepEqual(locate(positions.get("bold")!, positions.get("two")! + 3), {
    selectionStartLine: "6",
    selectionEndLine: "7",
    selectedText: "bold\ntwo",
  });
  editor.destroy();
});
