import assert from "node:assert/strict";
import { after, test } from "node:test";

import { NodeSelection } from "@tiptap/pm/state";
import { selectedRect } from "@tiptap/pm/tables";
import { act } from "react";

import {
  createEditHost,
  fileUri,
  paste,
  pressKey,
  settle,
  typeText,
  until,
} from "./test-edit-host";
import { TURN_INTO_ITEMS, turnInto } from "./block-commands";
import { EditDocument } from "./edit-document";
import { insertImage, updateImage } from "./image-commands";
import { applyLink, removeLink } from "./link-commands";
import { SLASH_ITEMS } from "./slash-items";
import { setTableWidths, TABLE_ACTIONS } from "./table-commands";

// 往返（设计第 1058 行）：编辑器能产生的每种结构执行后保存，两项校验都通过（会话保存成功，没有错误通知）。
// Round trips (design line 1058): every structure the editor can produce is saved with both verifications passing
// (the session saves and nothing is notified).

const host = createEditHost();
const opened: EditDocument[] = [];
after(async () => {
  act(() => {
    for (const document of opened) document.dispose();
  });
  await settle();
  host.close();
});

async function open(text: string): Promise<EditDocument> {
  const name = `round-trip-${opened.length}.md`;
  host.files.set(name, text);
  const document = new EditDocument(host.api, { uri: fileUri(name), name });
  opened.push(document);
  await until(() => document.session.state === "clean", `${name} to load`);
  return document;
}

/** 保存并返回磁盘上的文字；保存必须成功且没有通知。Saves and returns the disk text; the save must succeed silently. */
async function save(document: EditDocument): Promise<string> {
  host.notifications.length = 0;
  await document.session.save();
  assert.deepEqual(host.notifications, [], "the save notified an error");
  assert.equal(document.session.state, "clean");
  return host.files.get(document.session.file.name) as string;
}

/** 第一个文字等于 `text` 的文本块。The first textblock whose text is `text`. */
function block(document: EditDocument, text: string): { start: number; end: number; pos: number } {
  let found: { start: number; end: number; pos: number } | null = null;
  document.editor.state.doc.descendants((node, pos) => {
    if (found === null && node.isTextblock && node.textContent === text) {
      found = { pos, start: pos + 1, end: pos + 1 + node.content.size };
    }
    return found === null;
  });
  assert.notEqual(found, null, `No textblock reads "${text}".`);
  return found!;
}

const SLASH_OUTPUT: Record<string, string> = {
  Text: "Before.\n\ntyped\n\nAfter.\n",
  "Heading 1": "Before.\n\n# typed\n\nAfter.\n",
  "Heading 2": "Before.\n\n## typed\n\nAfter.\n",
  "Heading 3": "Before.\n\n### typed\n\nAfter.\n",
  "Bulleted list": "Before.\n\n- typed\n\nAfter.\n",
  "Numbered list": "Before.\n\n1. typed\n\nAfter.\n",
  "To-do list": "Before.\n\n- [ ] typed\n\nAfter.\n",
  Quote: "Before.\n\n> typed\n\nAfter.\n",
  Callout: "Before.\n\n> [!note]\n> typed\n\nAfter.\n",
  "Code block": "Before.\n\n```\ntyped\n```\n\nAfter.\n",
  Table: "Before.\n\n|  |  |  |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n\nAfter.\n",
  Divider: "Before.\n\n---\n\nAfter.\n",
  Image: "Before.\n\n![](images/a.png)\n\nAfter.\n",
  "HTML block": "Before.\n\n<div>typed</div>\n\nAfter.\n",
};

test("every / menu item saves", async () => {
  assert.deepEqual(
    SLASH_ITEMS.map((item) => item.title),
    Object.keys(SLASH_OUTPUT),
  );
  for (const item of SLASH_ITEMS) {
    const document = await open("Before.\n\nAfter.\n");
    const { editor, ui } = document;
    editor.commands.setTextSelection(block(document, "Before.").end);
    pressKey(editor, "Enter");
    typeText(editor, "/");
    const { from } = editor.state.selection;
    const imageRequests: number[] = [];
    const subscription = ui.onImageInsert((position) => imageRequests.push(position));
    act(() => item.run(editor, { from: from - 1, to: from }, ui));
    subscription.dispose();
    if (item.title === "Image") {
      assert.equal(imageRequests.length, 1);
      insertImage(editor, imageRequests[0], "images/a.png");
    } else if (!["Table", "Divider"].includes(item.title)) {
      typeText(editor, "typed");
    }
    assert.equal(await save(document), SLASH_OUTPUT[item.title], item.title);
  }
});

const TURN_INTO_OUTPUT: Record<string, string> = {
  Text: "Para.\n\nTurn me.\n\nEnd.\n",
  "Heading 1": "Para.\n\n# Turn me.\n\nEnd.\n",
  "Heading 2": "Para.\n\n## Turn me.\n\nEnd.\n",
  "Heading 3": "Para.\n\n### Turn me.\n\nEnd.\n",
  "Bulleted list": "Para.\n\n- Turn me.\n\nEnd.\n",
  "Numbered list": "Para.\n\n1. Turn me.\n\nEnd.\n",
  "To-do list": "Para.\n\n- [ ] Turn me.\n\nEnd.\n",
  Quote: "Para.\n\n> Turn me.\n\nEnd.\n",
  Callout: "Para.\n\n> [!note]\n> Turn me.\n\nEnd.\n",
  "Code block": "Para.\n\n```\nTurn me.\n```\n\nEnd.\n",
};

// 列表项中：列表类型直接切换（整个列表），其他类型先移出列表，前后的列表项仍是两个列表。
// From a list item: list types switch in place (the whole list); other types leave the list first, and the items
// before and after stay two lists.
const TURN_INTO_FROM_ITEM: Record<string, string> = {
  Text: "- one\n\ntwo\n\n- three\n",
  "Heading 1": "- one\n\n# two\n\n- three\n",
  "Heading 2": "- one\n\n## two\n\n- three\n",
  "Heading 3": "- one\n\n### two\n\n- three\n",
  "Bulleted list": "- one\n- two\n- three\n",
  "Numbered list": "1. one\n2. two\n3. three\n",
  "To-do list": "- one\n- [ ] two\n- three\n",
  Quote: "- one\n\n> two\n\n- three\n",
  Callout: "- one\n\n> [!note]\n> two\n\n- three\n",
  "Code block": "- one\n\n```\ntwo\n```\n\n- three\n",
};

test("every Turn into item saves, from a paragraph and from a list item", async () => {
  assert.deepEqual(
    TURN_INTO_ITEMS.map((item) => item.title),
    Object.keys(TURN_INTO_OUTPUT),
  );
  for (const item of TURN_INTO_ITEMS) {
    const fromParagraph = await open("Para.\n\nTurn me.\n\nEnd.\n");
    fromParagraph.editor.commands.setTextSelection(block(fromParagraph, "Turn me.").start + 2);
    act(() => turnInto(fromParagraph.editor, item.type));
    assert.equal(await save(fromParagraph), TURN_INTO_OUTPUT[item.title], item.title);

    const fromItem = await open("- one\n- two\n- three\n");
    fromItem.editor.commands.setTextSelection(block(fromItem, "two").start + 1);
    act(() => turnInto(fromItem.editor, item.type));
    assert.equal(await save(fromItem), TURN_INTO_FROM_ITEM[item.title], item.title);
  }
});

const TABLE = "Intro.\n\n| a | b |\n| :--- | ---: |\n| 1 | 2 |\n\nEnd.\n";

function tableCells(document: EditDocument) {
  const cells: { pos: number; type: string; text: string; checked: boolean | null }[] = [];
  document.editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "tableCell" || node.type.name === "tableHeader") {
      cells.push({
        pos,
        type: node.type.name,
        text: node.textContent,
        checked: node.attrs.checked as boolean | null,
      });
    }
  });
  return cells;
}

test("table Todo parsing recognizes only a leading plain marker", async () => {
  const document = await open(
    "| Done | Empty | Escaped | Code |\n| --- | --- | --- | --- |\n" +
      "| [X] done | [ ] | \\[x] | `[x]` |\n",
  );
  const cells = tableCells(document);
  assert.deepEqual(
    cells.slice(0, 4).map(({ checked }) => checked),
    [null, null, null, null],
  );
  assert.deepEqual(
    cells.slice(4).map(({ checked, text }) => [checked, text]),
    [
      [true, "done"],
      [false, ""],
      [null, "[x]"],
      [null, "[x]"],
    ],
  );
  const reference = await open("| Link |\n| --- |\n| [x] |\n\n[x]: /target\n");
  assert.deepEqual(
    tableCells(reference)
      .slice(1)
      .map(({ checked, text }) => [checked, text]),
    [[null, "x"]],
  );
});

test("table Todo column toggles, inherits into added rows, and writes markers", async () => {
  const source = "| Done | Item |\n| --- | --- |\n| [x] done | first |\n| [ ] wait | second |\n";
  const document = await open(source);
  const { editor } = document;
  editor.commands.setTextSelection(block(document, "first").start);
  const toggleColumn = TABLE_ACTIONS.find((action) => action.title === "To-do column")!;
  assert.ok(toggleColumn.run(editor));
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, false, false, false],
  );
  assert.ok(toggleColumn.run(editor));
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null],
  );

  editor.commands.addRowAfter();
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null, false, null],
  );
  editor.commands.setTextSelection(block(document, "second").start);
  editor.commands.addRowBefore();
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null, false, null, false, null],
  );
  const written = await save(document);
  assert.equal(
    written,
    "| Done | Item |\n| --- | --- |\n| [x] done | first |\n| [ ] |  |\n| [ ] |  |\n| [ ] wait | second |\n",
  );
  const reopened = await open(written);
  assert.deepEqual(
    tableCells(reopened)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null, false, null, false, null],
  );
});

test("inserting rows and resizing a mixed column leaves ordinary cells unmarked", async () => {
  const source = "| Done | Item |\n| --- | --- |\n| [x] kept | first |\n| pending | second |\n";
  const document = await open(source);
  const { editor } = document;
  editor.commands.setTextSelection(block(document, "pending").start);
  assert.ok(editor.commands.addRowBefore());
  setTableWidths(editor.view, 0, [160, 200]);
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, null, null, null, null],
  );
  const text = await save(document);
  assert.equal(text.match(/\[x\]|\[ \]/gu)?.length, 1);
});

test("To-do column conversion preserves checked cells in a mixed column", async () => {
  const document = await open(
    "| Done | Item |\n| --- | --- |\n| [x] kept | first |\n| pending | second |\n",
  );
  const { editor } = document;
  editor.commands.setTextSelection(block(document, "pending").start);
  const toggleColumn = TABLE_ACTIONS.find((action) => action.title === "To-do column")!;
  assert.ok(toggleColumn.run(editor));
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null],
  );
  assert.ok(toggleColumn.run(editor));
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [null, null, null, null],
  );
});

test("Tab adds unchecked cells in a Todo column and the widget preserves selection", async () => {
  const document = await open("| Done | Item |\n| --- | --- |\n| [ ] one | last |\n");
  const { editor } = document;
  editor.commands.setTextSelection(block(document, "last").end);
  const selection = editor.state.selection.from;
  editor.view.dom.querySelector<HTMLInputElement>("input.todo-cell-checkbox")!.click();
  assert.equal(editor.state.selection.from, selection);
  assert.equal(tableCells(document)[2].checked, true);

  pressKey(editor, "Tab");
  assert.deepEqual(
    tableCells(document)
      .slice(2)
      .map(({ checked }) => checked),
    [true, null, false, null],
  );
  assert.equal(
    await save(document),
    "| Done | Item |\n| --- | --- |\n| [x] one | last |\n| [ ] |  |\n",
  );
});

test("a Todo table cell can be created from text and cleared with Backspace", async () => {
  const document = await open("| Done | Item |\n| --- | --- |\n|  | one |\n|  | two |\n");
  const { editor } = document;
  const firstCell = tableCells(document)[2];
  editor.commands.setTextSelection(firstCell.pos + 2);
  typeText(editor, "[x] ");
  assert.equal(tableCells(document)[2].checked, true);
  assert.equal(tableCells(document)[2].text, "");
  const secondCell = tableCells(document)[4];
  editor.commands.setTextSelection(secondCell.pos + 2);
  typeText(editor, "[ ] ");
  assert.equal(tableCells(document)[4].checked, false);

  editor.commands.setTextSelection(firstCell.pos + 2);
  pressKey(editor, "Backspace");
  assert.equal(tableCells(document)[2].checked, null);
  assert.equal(await save(document), "| Done | Item |\n| --- | --- |\n|  | one |\n| [ ] | two |\n");
});

test("deleting the table header clears Todo state from the replacement header", async () => {
  const document = await open(
    "| Done | Item |\n| --- | --- |\n| [x] first | one |\n| [ ] second | two |\n",
  );
  const { editor } = document;
  editor.commands.setTextSelection(block(document, "Done").start);
  assert.ok(editor.commands.deleteRow());
  assert.deepEqual(
    tableCells(document).map(({ type, checked }) => [type, checked]),
    [
      ["tableHeader", null],
      ["tableHeader", null],
      ["tableCell", false],
      ["tableCell", null],
    ],
  );
});

test("column widths save, reopen, undo and reset as a single edit per operation", async () => {
  const document = await open(TABLE);
  const { editor } = document;
  const pos = editor.state.doc.firstChild!.nodeSize;
  const sized = TABLE.replace("| a", "<!-- agw:table-widths [250,400] -->\n| a");
  setTableWidths(editor.view, pos, [250, 400]);
  assert.equal(await save(document), sized);
  assert.ok(editor.commands.undo());
  assert.equal(await save(document), TABLE);
  assert.ok(editor.commands.redo());
  assert.equal(await save(document), sized);

  const reopened = await open(sized);
  const table = reopened.editor.view.dom.querySelector("table")!;
  assert.equal(table.style.width, "650px");
  assert.deepEqual(
    Array.from(table.querySelectorAll("col"), (col) => col.style.width),
    ["250px", "400px"],
  );
  setTableWidths(reopened.editor.view, pos, [275, 400]);
  assert.equal(await save(reopened), sized.replace("[250,400]", "[275,400]"));
  reopened.editor.commands.setTextSelection(block(reopened, "2").end);
  TABLE_ACTIONS.find((action) => action.title === "Reset column widths")!.run(reopened.editor);
  assert.equal(await save(reopened), TABLE);
  assert.equal(table.style.width, "");
  assert.ok(Array.from(table.querySelectorAll("col")).every((col) => !col.style.width));
  assert.ok(reopened.editor.commands.undo());
  assert.equal(await save(reopened), sized.replace("[250,400]", "[275,400]"));
});

test("table operations keep widths with their columns", async () => {
  const sized = TABLE.replace("| a", "<!-- agw:table-widths [120,300] -->\n| a");
  for (const [title, cell, expected] of [
    ["Insert row above", "a", "[120,300]"],
    ["Insert row below", "1", "[120,300]"],
    ["Delete row", "a", "[120,300]"],
    ["Align right", "1", "[120,300]"],
    ["Insert column left", "b", "[120,300,300]"],
    ["Insert column right", "1", "[120,120,300]"],
    ["Delete column", "1", "[300]"],
    ["Delete table", "1", null],
  ] as const) {
    const document = await open(sized);
    const { editor } = document;
    editor.commands.setTextSelection(block(document, cell).end);
    assert.ok(TABLE_ACTIONS.find((action) => action.title === title)!.run(editor));
    const text = await save(document);
    if (expected) assert.equal(text.split("\n")[2], `<!-- agw:table-widths ${expected} -->`, title);
    else assert.equal(text, "Intro.\n\nEnd.\n");
  }
});

test("widths follow nested tables through save and reopen without changing a second table", async () => {
  for (const [before, indent] of [
    ["", "> "],
    ["- Item\n\n", "  "],
  ]) {
    const table = ["| a | b |", "| :--- | ---: |", "| 1 | 2 |"];
    const second = "\n\n<!-- agw:table-widths [110, 220] -->\n|C|D|\n|---|---|\n";
    const source = before + table.map((line) => indent + line).join("\n") + second;
    const document = await open(source);
    const { editor } = document;
    editor.commands.setTextSelection(block(document, "a").start);
    setTableWidths(editor.view, selectedRect(editor.state).tableStart - 1, [200, 350]);
    const written = await save(document);
    assert.ok(
      written.includes(indent + "<!-- agw:table-widths [200,350] -->\n" + indent + "| a |"),
      written,
    );
    assert.ok(written.endsWith(second));
    const reopened = await open(written);
    assert.equal(reopened.editor.view.dom.querySelector("table")!.style.width, "550px");
  }
});

test("every table operation saves, with the column alignment kept", async () => {
  for (const action of TABLE_ACTIONS) {
    for (const cell of ["a", "1"]) {
      const document = await open(TABLE);
      document.editor.commands.setTextSelection(block(document, cell).end);
      assert.ok(action.run(document.editor), `${action.title} in cell ${cell}`);
      const written = await save(document);
      if (action.title.startsWith("Insert row")) {
        assert.match(written, /\| :--- \| ---: \|/, `${action.title} in cell ${cell}`);
      }
      if (action.title === "Delete table") assert.equal(written, "Intro.\n\nEnd.\n");
    }
  }
});

test("pasting a table expands merged cells without losing or repeating text", async () => {
  const document = await open("Before.\n");
  document.editor.commands.selectAll();
  paste(document.editor, {
    "text/html":
      '<table><tbody><tr><th colspan="2">Both</th><th>Last</th></tr>' +
      '<tr><td rowspan="2">Once</td><td data-colwidth="120">A</td><td>B</td></tr>' +
      "<tr><td>C</td><td>D</td></tr></tbody></table>",
  });
  assert.equal(
    await save(document),
    "| Both |  | Last |\n| --- | --- | --- |\n| Once | A | B |\n|  | C | D |\n",
  );
});

test("a table cell with a literal backslash and pipe saves twice through the document session", async () => {
  const document = await open(TABLE);
  const { editor } = document;
  const { start, end } = block(document, "1");
  const code = editor.schema.text("x\\|y", [editor.schema.marks.code.create()]);
  editor.view.dispatch(editor.state.tr.replaceWith(start, end, code));
  const written = await save(document);
  assert.ok(written.includes("| <code data-agw>x&#92;&#124;y</code> | 2 |"));
  const reopened = await open(written);
  const cell = block(reopened, "x\\|y");
  assert.equal(reopened.editor.state.doc.nodeAt(cell.start)?.marks[0].type.name, "code");
  reopened.editor.commands.setTextSelection(block(reopened, "End.").end);
  typeText(reopened.editor, " More.");
  assert.equal(await save(reopened), written.replace("End.", "End. More."));
});

test("Shift+Enter in a table cell writes <br>", async () => {
  const document = await open(TABLE);
  document.editor.commands.setTextSelection(block(document, "1").end);
  pressKey(document.editor, "Enter", { shift: true });
  typeText(document.editor, "x");
  assert.equal(
    await save(document),
    "Intro.\n\n| a | b |\n| :--- | ---: |\n| 1<br>x | 2 |\n\nEnd.\n",
  );
});

test("task shortcuts in an empty paragraph save as Markdown task items", async () => {
  const document = await open("");
  const { editor } = document;
  typeText(editor, "[] first");
  pressKey(editor, "Enter");
  typeText(editor, "[x] second");
  assert.equal(await save(document), "- [ ] first\n- [x] second");
});

test("toggling a task item and adding an empty task item save", async () => {
  const document = await open("- [ ] one\n- [ ] two\n");
  const boxes = document.editor.view.dom.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  boxes[1].click();
  assert.equal(await save(document), "- [ ] one\n- [x] two\n");
  document.editor.commands.setTextSelection(block(document, "two").end);
  pressKey(document.editor, "Enter");
  // 空任务项按规范化第 3 步写成文字 `[ ]`。An empty task item is written as the text `[ ]` (normalization step 3).
  assert.equal(await save(document), "- [ ] one\n- [x] two\n- \\[ ]\n");
});

test("resizing a linked image preserves its source, supports undo and survives reopening", async () => {
  host.files.set(
    "images/logo.svg",
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"/>'),
  );
  const source = '[![Logo](images/logo.svg "Detail")](/about)\n';
  const document = await open(source);
  const { editor } = document;
  await until(() => !!editor.view.dom.querySelector(".edit-image img"), "image to load");
  const image = editor.view.dom.querySelector<HTMLImageElement>(".edit-image img")!;
  const url = image.src;
  editor.view.dispatch(editor.state.tr.setNodeAttribute(1, "width", 320));
  assert.equal(editor.state.doc.nodeAt(1)?.attrs.width, 320);
  assert.equal(image.width, 320);
  assert.equal(image.src, url);
  assert.equal(image.hasAttribute("height"), false);
  editor.commands.undo();
  assert.equal(image.hasAttribute("width"), false);
  editor.commands.redo();
  const written = await save(document);
  assert.equal(written, '[![Logo](images/logo.svg "Detail"){width=320px}](/about)\n');
  const reopened = await open(written);
  const saved = () => reopened.editor.view.dom.querySelector<HTMLImageElement>(".edit-image img");
  await until(() => !!saved(), "saved image to load");
  assert.equal(saved()!.width, 320);
});

test("underlining text preserves other marks and literal plus signs through save and reopen", async () => {
  const original = "C++ and C++ 按**顺序**。\n";
  const document = await open(original);
  const selection = { from: 13, to: 16 };
  document.editor.chain().setTextSelection(selection).toggleUnderline().run();
  const reopened = await open(await save(document));
  const { editor } = reopened;
  assert.equal(editor.state.doc.textContent, "C++ and C++ 按顺序。");
  editor.commands.setTextSelection(selection);
  assert.equal(editor.isActive("underline"), true);
  editor.commands.toggleUnderline();
  assert.equal(await save(reopened), original);
});

test("highlights save and reopen with underline and can be removed independently", async () => {
  const document = await open("按顺序阅读。\n");
  const selection = { from: 1, to: 4 };
  document.editor
    .chain()
    .setTextSelection(selection)
    .toggleUnderline()
    .toggleMark("highlight")
    .run();
  const written = await save(document);
  assert.equal(written, "<mark data-agw><u>按顺序</u></mark>阅读。\n");
  const reopened = await open(written);
  const { editor } = reopened;
  editor.commands.setTextSelection(selection);
  assert.ok(editor.isActive("highlight"));
  assert.ok(editor.isActive("underline"));
  editor.commands.toggleMark("highlight");
  assert.equal(await save(reopened), "<u data-agw>按顺序</u>阅读。\n");
});

test("links and images are added, edited and removed", async () => {
  const document = await open("Some words here.\n");
  const { editor } = document;
  const words = block(document, "Some words here.").start + "Some ".length;
  editor.commands.setTextSelection({ from: words, to: words + "words".length });
  applyLink(editor, "https://example.com");
  assert.equal(await save(document), "Some [words](https://example.com) here.\n");
  editor.commands.setTextSelection(words + 2);
  applyLink(editor, "docs/a.md");
  assert.equal(await save(document), "Some [words](docs/a.md) here.\n");
  editor.commands.setTextSelection(words + 2);
  removeLink(editor);
  assert.equal(await save(document), "Some words here.\n");

  const end = block(document, "Some words here.").end;
  insertImage(editor, end, "img/a.png");
  assert.equal(await save(document), "Some words here.![](img/a.png)\n");
  updateImage(editor, end, { src: "img/b.png", alt: "B" });
  assert.equal(await save(document), "Some words here.![B](img/b.png)\n");
  editor.commands.deleteRange({ from: end, to: end + 1 });
  assert.equal(await save(document), "Some words here.\n");
});

test("editing the address of a reference link turns it into a plain link", async () => {
  const document = await open("See [the docs][ref] now.\n\n[ref]: /old\n");
  document.editor.commands.setTextSelection(block(document, "See the docs now.").start + 6);
  applyLink(document.editor, "/new");
  assert.equal(await save(document), "See [the docs](/new) now.\n\n[ref]: /old\n");
});

test("dragging a block into a list item saves", async () => {
  const document = await open("- item one\n- item two\n\nMove me.\n");
  const { editor } = document;
  // ProseMirror 放下拖动的块时的事务：删除选中的块，把它的内容放到目标位置。
  // The transaction ProseMirror makes when a dragged block is dropped: delete the selected block, insert its content
  // at the target.
  const moved = block(document, "Move me.");
  const tr = editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, moved.pos));
  const slice = tr.selection.content();
  const target = block(document, "item one").end + 1;
  tr.deleteSelection();
  tr.replaceRange(tr.mapping.map(target), tr.mapping.map(target), slice);
  editor.view.dispatch(tr);
  assert.equal(editor.state.doc.firstChild?.firstChild?.childCount, 2);
  const written = await save(document);
  assert.match(written, /^- item one\n\n {2}Move me\.\n/);
});

test("two adjacent bullet lists stay two lists", async () => {
  const document = await open("* a\n\nBetween.\n\n* b\n");
  const between = block(document, "Between.");
  document.editor.commands.deleteRange({ from: between.pos, to: between.end + 1 });
  assert.equal(await save(document), "* a\n\n- b\n");
});

function chooseLanguage(document: EditDocument, index: number, language: string): void {
  const select = document.editor.view.dom.querySelectorAll<HTMLSelectElement>("select")[index];
  // 选择框在获得焦点时列出全部语言。The select lists every language once it gets focus.
  select.dispatchEvent(new window.FocusEvent("focus"));
  select.value = language;
  assert.equal(select.value, language);
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
}

test("choosing a code block language replaces the first word of the info", async () => {
  const document = await open("```ts title=x\nconst a = 1;\n```\n\n```ts\nlet b;\n```\n");
  chooseLanguage(document, 0, "javascript");
  assert.equal(
    await save(document),
    "```javascript title=x\nconst a = 1;\n```\n\n```ts\nlet b;\n```\n",
  );
  chooseLanguage(document, 1, "");
  assert.equal(
    await save(document),
    "```javascript title=x\nconst a = 1;\n```\n\n```\nlet b;\n```\n",
  );
  chooseLanguage(document, 0, "");
  assert.equal(await save(document), "```text title=x\nconst a = 1;\n```\n\n```\nlet b;\n```\n");
});
