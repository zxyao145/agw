import assert from "node:assert/strict";
import { after, test } from "node:test";

import { EditDocument } from "./edit-document";
import { headingPosition } from "./edit-outline";
import { createEditHost, fileUri, settle, typeText, until } from "./test-edit-host";

const host = createEditHost();
const opened: EditDocument[] = [];
after(async () => {
  for (const document of opened) document.dispose();
  await settle();
  host.close();
});

async function open(name: string, text: string): Promise<EditDocument> {
  host.files.set(name, text);
  const document = new EditDocument(host.api, { uri: fileUri(name), name });
  opened.push(document);
  await until(() => document.session.state !== "loading", `${name} to load`);
  return document;
}

/** 第一个文字等于 `text` 的文本块内容的末尾位置。The end of the first textblock whose text is `text`. */
function endOf(document: EditDocument, text: string): number {
  let found: number | null = null;
  document.editor.state.doc.descendants((node, pos) => {
    if (found === null && node.isTextblock && node.textContent === text) {
      found = pos + 1 + node.content.size;
    }
    return found === null;
  });
  assert.notEqual(found, null, `No textblock reads "${text}".`);
  return found!;
}

function positions(document: EditDocument): number[] {
  return document.outline.headings.map((_, index) => document.outline.position(index));
}

function count(document: EditDocument) {
  const calls = { count: 0 };
  const unsubscribe = document.outline.subscribe(() => (calls.count += 1));
  return { calls, unsubscribe };
}

test("the outline lists level 1-6 headings, nested ones included, each at its heading node", async () => {
  const document = await open(
    "levels.md",
    "# A\n\n## B\n\n### C\n\n#### D\n\n##### E\n\n###### F\n\n> ## Quoted\n\n- item\n\n  ### Listed\n\n" +
      "Setext\n---\n\n```sh\n# comment\n```\n",
  );
  assert.deepEqual(document.outline.headings, [
    { level: 1, label: "A" },
    { level: 2, label: "B" },
    { level: 3, label: "C" },
    { level: 4, label: "D" },
    { level: 5, label: "E" },
    { level: 6, label: "F" },
    { level: 2, label: "Quoted" },
    { level: 3, label: "Listed" },
    { level: 2, label: "Setext" },
  ]);
  document.outline.headings.forEach(({ level }, index) => {
    const node = document.editor.state.doc.nodeAt(document.outline.position(index));
    assert.equal(node?.type.name, "heading");
    assert.equal(node?.attrs.level, level);
  });
  assert.throws(() => document.outline.position(document.outline.headings.length), RangeError);
});

test("typing before the first heading keeps the headings array, notifies nobody and moves the positions", async () => {
  const document = await open("typing.md", "Intro.\n\n## First\n\n## Second\n");
  const headings = document.outline.headings;
  const before = positions(document);
  const { calls, unsubscribe } = count(document);
  document.editor.commands.setTextSelection(endOf(document, "Intro."));
  typeText(document.editor, "abc");
  assert.equal(document.outline.headings, headings);
  assert.equal(calls.count, 0);
  assert.deepEqual(
    positions(document),
    before.map((position) => position + 3),
  );
  unsubscribe();
});

test("multiple text edits shift only later headings and undo restores their positions", async () => {
  const document = await open("positions.md", "# A\n\nFirst\n\n## B\n\nSecond\n\n## C\n");
  const { editor, outline } = document;
  const before = positions(document);
  const headings = outline.headings;
  const first = endOf(document, "First");
  const second = endOf(document, "Second");
  editor.view.dispatch(editor.state.tr.insertText("abc", first).delete(second + 1, second + 3));
  assert.equal(outline.headings, headings);
  assert.deepEqual(positions(document), [before[0], before[1]! + 3, before[2]! + 1]);
  editor.commands.undo();
  assert.deepEqual(positions(document), before);
});

test("editing text, creating a heading, changing its level and deleting it each notify once", async () => {
  const document = await open("changes.md", "## First\n\nBody.\n");
  const { editor } = document;
  const { calls, unsubscribe } = count(document);

  editor.view.dispatch(editor.state.tr.insertText(" part", endOf(document, "First")));
  assert.deepEqual(document.outline.headings, [{ level: 2, label: "First part" }]);
  assert.equal(calls.count, 1);

  editor.chain().setTextSelection(endOf(document, "Body.")).setHeading({ level: 3 }).run();
  assert.deepEqual(document.outline.headings, [
    { level: 2, label: "First part" },
    { level: 3, label: "Body." },
  ]);
  assert.equal(calls.count, 2);

  editor.chain().setTextSelection(endOf(document, "First part")).setHeading({ level: 5 }).run();
  assert.deepEqual(document.outline.headings, [
    { level: 5, label: "First part" },
    { level: 3, label: "Body." },
  ]);
  assert.equal(calls.count, 3);

  const at = document.outline.position(0);
  editor.view.dispatch(editor.state.tr.delete(at, at + editor.state.doc.nodeAt(at)!.nodeSize));
  assert.deepEqual(document.outline.headings, [{ level: 3, label: "Body." }]);
  assert.equal(calls.count, 4);
  unsubscribe();
});

test("undo and redo bring the headings back", async () => {
  const document = await open("undo.md", "## First\n\nBody.\n");
  const { editor } = document;
  const { calls, unsubscribe } = count(document);
  const both = [
    { level: 2, label: "First" },
    { level: 3, label: "Body." },
  ];
  editor.chain().setTextSelection(endOf(document, "Body.")).setHeading({ level: 3 }).run();
  assert.deepEqual(document.outline.headings, both);
  editor.commands.undo();
  assert.deepEqual(document.outline.headings, [{ level: 2, label: "First" }]);
  editor.commands.redo();
  assert.deepEqual(document.outline.headings, both);
  assert.equal(calls.count, 3);
  unsubscribe();
});

test("headings with the same text are separate items at their own positions", async () => {
  const document = await open("same.md", "## Intro\n\nOne.\n\n## Intro\n\nTwo.\n");
  assert.deepEqual(document.outline.headings, [
    { level: 2, label: "Intro" },
    { level: 2, label: "Intro" },
  ]);
  const [first, second] = positions(document);
  assert.ok(first! < second!);
  assert.equal(document.editor.state.doc.nodeAt(second!)?.type.name, "heading");
});

test("anchors match GitHub heading ids across levels and follow unsaved edits", async () => {
  const document = await open(
    "anchors.md",
    "##### **中文** `API`!\n\n> ###### 中文 API\n\n~~~\n# Example\n~~~\n\n## 中文 API\n",
  );
  const { editor } = document;
  const position = (id: string) => headingPosition(editor.state.doc, id);
  assert.equal(position("中文-api"), document.outline.position(0));
  assert.equal(editor.state.doc.nodeAt(position("中文-api-1")!)?.attrs.level, 6);
  assert.equal(position("中文-api-2"), document.outline.position(2));
  assert.equal(position("example"), null);

  editor.view.dispatch(editor.state.tr.insertText("New ", 1));
  assert.equal(position("new-中文-api"), document.outline.position(0));
  assert.equal(position("中文-api"), document.outline.position(1));
  assert.equal(position("中文-api-1"), document.outline.position(2));
  assert.equal(position("中文-api-2"), null);
});

test("heading anchors use literal inline HTML and number footnotes in order of reference", async () => {
  const document = await open(
    "inline-anchor.md",
    "See[^a].\n\n## Use <kbd>Tab</kbd>[^b][^a]\n\n[^b]: Second\n\n[^a]: First\n",
  );
  assert.equal(
    headingPosition(document.editor.state.doc, "use-kbdtabkbd21"),
    document.outline.position(0),
  );
});

test("an empty heading is not an item until text is typed in it", async () => {
  const document = await open("empty.md", "Text.\n");
  const { editor } = document;
  const { calls, unsubscribe } = count(document);
  editor
    .chain()
    .setTextSelection(endOf(document, "Text."))
    .splitBlock()
    .setHeading({ level: 2 })
    .run();
  assert.deepEqual(document.outline.headings, []);
  assert.equal(calls.count, 0);
  typeText(editor, "New");
  assert.deepEqual(document.outline.headings, [{ level: 2, label: "New" }]);
  assert.equal(calls.count, 3);
  unsubscribe();
});

test("inline HTML keeps its source in the label and footnote definitions add no items", async () => {
  const document = await open(
    "raw.md",
    "## Install <kbd>npm</kbd>\n\nText[^a].\n\n[^a]: Note.\n\n    ## Inside note\n",
  );
  assert.deepEqual(document.outline.headings, [{ level: 2, label: "Install <kbd>npm</kbd>" }]);
});

test("a refresh that reads changed text updates the headings", async () => {
  const document = await open("refresh.md", "## Old\n");
  host.files.set("refresh.md", "## New\n\n### Added\n");
  await document.show({ uri: fileUri("refresh.md"), name: "refresh.md" });
  await until(() => document.outline.headings.length === 2, "the refreshed headings");
  assert.deepEqual(document.outline.headings, [
    { level: 2, label: "New" },
    { level: 3, label: "Added" },
  ]);
});

test("dispose stops notifications and a later unsubscribe still works", async () => {
  const document = await open("dispose.md", "## Title\n");
  const { calls, unsubscribe } = count(document);
  document.outline.dispose();
  document.editor.commands.setTextSelection(endOf(document, "Title"));
  typeText(document.editor, "s");
  assert.equal(calls.count, 0);
  unsubscribe();
});
