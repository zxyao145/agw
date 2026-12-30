import assert from "node:assert/strict";
import test from "node:test";

import { renderMarkdown } from "./markdown-pipeline";
import { taskOffsets, toggleTask } from "./task-source";

test("Preview ignores task-like YAML entries and keeps the original front matter on save", () => {
  const prefix = "---\r\ndescription: |\r\n  - [x] metadata\r\n---\r\n";
  const source = prefix + "\r\n- [ ] body\r\n";
  const parsed = renderMarkdown(source);
  const offsets = taskOffsets(source);
  assert.equal(parsed.tasks.length, 1);
  assert.deepEqual(offsets, [source.indexOf("[ ]") + 1]);
  assert.equal(
    toggleTask(source, parsed, offsets, 0, renderMarkdown)!.text,
    prefix + "\r\n- [x] body\r\n",
  );
});

test("Preview updates only the selected marker, ignoring code, headers, links and footnotes", () => {
  const source = [
    "- [ ] first",
    "  - [X] second",
    "",
    "> - [x] third",
    "",
    "| [ ] | Header |",
    "|---|---|",
    "| [ ] hello | `[x]` |",
    "",
    "```",
    "- [x] code",
    "```",
    "",
    "note[^a]",
    "",
    "[^a]:",
    "    - [x] footnote",
  ].join("\r\n");
  const parsed = renderMarkdown(source);
  const offsets = taskOffsets(source);
  assert.equal(offsets.length, 4);
  assert.equal(parsed.tasks.length, 4);
  for (const [index, offset] of offsets.entries()) {
    const next = toggleTask(source, parsed, offsets, index, renderMarkdown)!;
    assert.equal(
      next.text,
      source.slice(0, offset) + (source[offset] === " " ? "x" : " ") + source.slice(offset + 1),
    );
  }
  assert.equal(toggleTask(source, parsed, offsets.slice(1), 0, renderMarkdown), null);
  assert.equal(toggleTask(source, parsed, offsets.toReversed(), 9, renderMarkdown), null);
});

test("nested tables and Callout tasks keep their order and offsets", () => {
  const text = "> [!tip]- **Title**\n> - [ ] first\n\n- item\n\n  | Done |\n  | --- |\n  | [x] |\n";
  const offsets = taskOffsets(text);
  const parsed = renderMarkdown(text);
  assert.deepEqual(offsets, [text.indexOf("[ ]") + 1, text.indexOf("[x]") + 1]);
  assert.equal(
    toggleTask(text, parsed, offsets, 1, renderMarkdown)!.text,
    text.replace("[x]", "[ ]"),
  );
});

test("a reference link in a table is not a task", () => {
  const source = "| Header |\n|---|\n| [x] |\n| [ ] ready |\n\n[x]: ./a.md";
  assert.deepEqual(taskOffsets(source), [source.indexOf("[ ]") + 1]);
});

test("a changed parse blocks the update even when the marker count agrees", () => {
  const source = "- [ ] first\n";
  assert.equal(
    toggleTask(source, renderMarkdown("- [ ] changed\n"), taskOffsets(source), 0, renderMarkdown),
    null,
  );
});
