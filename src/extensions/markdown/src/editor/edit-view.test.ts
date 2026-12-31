import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

import { outlineItems } from "../test-layout";
import { createEditHost, fileUri, pressKey, settle, typeText, until } from "./test-edit-host";

// React 在 jsdom 的 document 中渲染；react-dom 在全局对象准备好之后才导入。
// React renders into jsdom's document; react-dom is imported only after the globals are ready.
const { act, createElement, Profiler } = await import("react");
const { createRoot } = await import("react-dom/client");
const { EditDocument } = await import("./edit-document");
const { EditView, unmountEditView } = await import("./edit-view");
const { TABLE_ACTIONS } = await import("./table-commands");
const { tableToolbarCell } = await import("./table-toolbar");

const host = createEditHost();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
after(() => host.close());

async function mount(name: string, text: string | Uint8Array) {
  host.files.set(name, text);
  const document = new EditDocument(host.api, { uri: fileUri(name), name });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container);
  // Mixed 视图中每次 React 提交都调用 onRender。onRender runs for every React commit in the Mixed view.
  const commits = { count: 0 };
  await act(async () =>
    root.render(
      createElement(
        Profiler,
        { id: "edit", onRender: () => (commits.count += 1) },
        createElement(EditView, { api: host.api, editDocument: document }),
      ),
    ),
  );
  cleanups.push(async () => {
    await act(async () => root.unmount());
    document.dispose();
    container.remove();
  });
  await act(() => until(() => document.session.state !== "loading", `${name} to load`));
  return { document, container, commits };
}

/** `/` 菜单中的项目文字，选中项在前面加 "> "。The `/` menu entries, the selected one prefixed with "> ". */
function slashMenu(): string[] {
  const menu = window.document.querySelector(".slash-menu");
  if (!menu) return [];
  return [...menu.querySelectorAll("[role=option]")].map(
    (option) =>
      `${option.getAttribute("aria-selected") === "true" ? "> " : ""}${option.textContent}`,
  );
}

test("the editing area uses the shared Markdown typography in document density", async () => {
  const { container } = await mount("typography.md", "# Title\n\nText.\n");
  const editorElement = container.querySelector(".ProseMirror")!;
  assert.ok(editorElement.classList.contains("agw-prose"));
  assert.equal(editorElement.getAttribute("data-density"), "document");
});

test("only the focused empty paragraph shows the command hint", async () => {
  const { document } = await mount("placeholder.md", "");
  const { editor } = document;
  const hint = "Type '/' for commands";
  const hints = () =>
    [...editor.view.dom.querySelectorAll("p")].map((p) =>
      p.matches(".is-empty.has-focus") ? p.dataset.placeholder : null,
    );

  assert.deepEqual(hints(), [null]);
  await act(async () => {
    editor.view.focus();
    pressKey(editor, "Enter");
  });
  assert.deepEqual(hints(), [null, hint]);
  await act(async () => editor.commands.setTextSelection(1));
  assert.deepEqual(hints(), [hint, null]);
  await act(async () => editor.view.dom.blur());
  assert.deepEqual(hints(), [null, null]);
});

test("the @ menu distinguishes same-named files and inserts the keyboard or mouse selection", async () => {
  const { document } = await mount("work/index.md", "");
  const { editor, fileMenu } = document;
  const menu = () => window.document.querySelector(".file-menu");
  const items = ["work/Task List.md", "notes/active/Task List.md"];
  function showFiles() {
    const { query, choose } = fileMenu.getSnapshot()!;
    fileMenu.show({ query, items, command: choose, loading: false });
  }
  act(() => {
    typeText(editor, "@");
    showFiles();
  });
  assert.equal(menu()?.getAttribute("aria-label"), "Recent files");
  assert.deepEqual(
    [...menu()!.querySelectorAll(".file-menu-directory")].map((entry) => entry.textContent),
    ["work", "notes / active"],
  );
  act(() => {
    pressKey(editor, "ArrowDown");
  });
  assert.equal(menu()?.querySelector('[aria-selected="true"]')?.getAttribute("title"), items[1]);
  act(() => {
    pressKey(editor, "Enter");
  });
  assert.equal(menu(), null);
  assert.equal(editor.state.doc.firstChild!.firstChild!.attrs.path, "../notes/active/Task List.md");
  act(() => {
    typeText(editor, " @Task List");
    showFiles();
  });
  assert.equal(fileMenu.getSnapshot()?.query, "Task List");
  assert.equal(menu()?.getAttribute("aria-label"), "Link to file");
  act(() => menu()!.querySelector<HTMLElement>('[role="option"]')!.click());
  assert.equal(menu(), null);
  assert.equal(editor.state.doc.firstChild!.lastChild!.attrs.path, "./Task List.md");
  await act(async () => {
    await document.session.save();
    await settle();
  });
  assert.equal(
    host.writes.at(-1)?.text.trim(),
    "[[../notes/active/Task List.md]] [[./Task List.md]]",
  );
});

test("[[ offers notes and headings, then # narrows the menu to the current note", async () => {
  const { document } = await mount("guide.md", "See\n\n## 安装指南\n\n###### More\n");
  const { editor, fileMenu } = document;
  const menu = () => window.document.querySelector(".file-menu");
  act(() => {
    editor.commands.setTextSelection(4);
    typeText(editor, "[[");
  });
  assert.equal(menu()?.getAttribute("aria-label"), "Notes and headings");
  await act(async () => {
    typeText(editor, "#安装");
    await until(() => fileMenu.getSnapshot()?.items.length === 1, "a matching heading");
  });
  assert.equal(menu()?.getAttribute("aria-label"), "Headings");
  const option = menu()!.querySelector<HTMLElement>('[role="option"]')!;
  assert.equal(option.title, "#安装指南");
  assert.equal(option.querySelector(".file-menu-directory")?.textContent, "This note · H2");
  await act(async () => {
    option.click();
    await document.session.save();
    await settle();
  });
  assert.equal(menu(), null);
  assert.equal(host.writes.at(-1)?.text, "See[[#安装指南]]\n\n## 安装指南\n\n###### More\n");
});

test("the / menu filters by the typed text and is driven by the arrow keys and Enter", async () => {
  const { document } = await mount("slash.md", "First.\n");
  const { editor } = document;
  await act(async () => {
    editor.commands.setTextSelection(1 + "First.".length);
    pressKey(editor, "Enter");
    typeText(editor, "/");
    await settle();
  });
  assert.deepEqual(slashMenu(), [
    "> Text",
    "Heading 1",
    "Heading 2",
    "Heading 3",
    "Bulleted list",
    "Numbered list",
    "To-do list",
    "Quote",
    "Callout",
    "Code block",
    "Table",
    "Divider",
    "Image",
    "HTML block",
  ]);
  await act(async () => {
    typeText(editor, "head");
    await settle();
  });
  assert.deepEqual(slashMenu(), ["> Heading 1", "Heading 2", "Heading 3"]);
  await act(async () => {
    pressKey(editor, "ArrowDown");
    pressKey(editor, "ArrowDown");
    pressKey(editor, "ArrowUp");
    await settle();
  });
  assert.deepEqual(slashMenu(), ["Heading 1", "> Heading 2", "Heading 3"]);
  await act(async () => {
    pressKey(editor, "Enter");
    await settle();
  });
  assert.deepEqual(slashMenu(), []);
  const second = editor.state.doc.child(1);
  assert.equal(second.type.name, "heading");
  assert.equal(second.attrs.level, 2);
  assert.equal(second.textContent, "");

  // 没有匹配项时不显示列表；Esc 关闭菜单并保留文字。No list without matches; Esc closes it and keeps the text.
  await act(async () => {
    typeText(editor, "Title ");
    typeText(editor, "/zzz");
    await settle();
  });
  assert.deepEqual(slashMenu(), []);
  await act(async () => {
    const { from } = editor.state.selection;
    editor.commands.deleteRange({ from: from - "/zzz".length, to: from });
    typeText(editor, "/quo");
    await settle();
  });
  assert.deepEqual(slashMenu(), ["> Quote"]);
  await act(async () => {
    pressKey(editor, "Escape");
    await settle();
  });
  assert.deepEqual(slashMenu(), []);
  assert.equal(editor.state.doc.child(1).textContent, "Title /quo");
});

test("the / menu shows leading icons and clicking a filtered icon runs its command", async () => {
  const { document } = await mount("slash-icons.md", "First.\n");
  const { editor } = document;
  await act(async () => {
    editor.commands.setTextSelection(1 + "First.".length);
    pressKey(editor, "Enter");
    typeText(editor, "/");
    await settle();
  });
  const menu = window.document.querySelector(".slash-menu")!;
  const options = menu.querySelectorAll("[role=option]");
  assert.equal(options.length, 14);
  assert.ok(menu.querySelector(".lucide-info"));
  for (const option of options) {
    assert.ok(option.firstElementChild?.matches('svg[width="16"][aria-hidden="true"]'));
  }
  assert.ok(menu.querySelector(".lucide-heading-2"));
  assert.ok(menu.querySelector(".lucide-table"));
  assert.ok(menu.querySelector(".lucide-image"));
  assert.ok(menu.querySelector(".lucide-code-xml"));

  await act(async () => {
    typeText(editor, "div");
    await settle();
  });
  assert.deepEqual(slashMenu(), ["> Divider"]);
  const icon = window.document.querySelector(".slash-menu .lucide-minus")!;
  await act(async () => {
    icon.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await settle();
  });
  assert.deepEqual(slashMenu(), []);
  assert.equal(editor.state.doc.child(1).type.name, "horizontalRule");
});

test("moving the mouse over a / menu entry selects it for the arrow keys and Enter", async () => {
  const { document } = await mount("slash-hover.md", "First.\n");
  const { editor } = document;
  await act(async () => {
    editor.commands.setTextSelection(1 + "First.".length);
    pressKey(editor, "Enter");
    typeText(editor, "/");
    await settle();
  });
  const option = [...window.document.querySelectorAll(".slash-menu [role=option]")].find(
    (element) => element.textContent === "Numbered list",
  )!;
  await act(async () => {
    option.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true }));
  });
  const selected = () => slashMenu().filter((entry) => entry.startsWith("> "));
  assert.deepEqual(selected(), ["> Numbered list"]);
  await act(async () => {
    pressKey(editor, "ArrowDown");
    await settle();
  });
  assert.deepEqual(selected(), ["> To-do list"]);
  await act(async () => {
    option.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true }));
    pressKey(editor, "Enter");
    await settle();
  });
  assert.deepEqual(slashMenu(), []);
  assert.equal(editor.state.doc.child(1).type.name, "orderedList");
});

test("the table toolbar shows icon buttons whose tooltips name the operations", async () => {
  const { document } = await mount("table-toolbar.md", "| a | b |\n| --- | --- |\n| 1 | 2 |\n");
  const { editor } = document;
  let cell = -1;
  editor.state.doc.descendants((node, position) => {
    if (cell < 0 && node.isText && node.text === "1") cell = position;
  });
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(cell + 1);
  });
  await waitForPopovers();
  const toolbar = window.document.querySelector(".table-toolbar")!;
  const buttons = [...toolbar.querySelectorAll("button")];
  assert.deepEqual(
    buttons.map((element) => [
      element.getAttribute("aria-label"),
      element.textContent,
      element.querySelector("svg") !== null,
    ]),
    TABLE_ACTIONS.map((action) => [action.title, "", true]),
  );

  const insertBelow = buttons[TABLE_ACTIONS.findIndex(({ title }) => title === "Insert row below")];
  await act(async () => {
    insertBelow.dispatchEvent(
      new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
    );
    await settle();
  });
  assert.equal(window.document.querySelector(".tooltip")?.textContent, "Insert row below");
  await act(async () => {
    insertBelow.click();
    await settle();
  });
  assert.equal(window.document.querySelector(".tooltip"), null);
  assert.equal(editor.state.doc.child(0).childCount, 3);
});

test("the table toolbar follows the active cell and gives way to the text selection menu", async () => {
  const rows = Array.from({ length: 60 }, (_, i) => `| row ${i} | value ${i} |`);
  const { document } = await mount(
    "long-table.md",
    ["| key | value |", "| --- | --- |", ...rows, "", "After."].join("\n"),
  );
  const { editor } = document;
  const table = editor.view.dom.querySelector("table")!;
  const header = table.rows[0].cells[0];
  const last = table.rows[60].cells[1];
  const start = editor.view.posAtDOM(last.querySelector("p")!, 0);
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(editor.view.posAtDOM(header.querySelector("p")!, 0));
  });
  assert.equal(tableToolbarCell(editor), header);
  await act(async () => editor.commands.setTextSelection(start));
  assert.equal(tableToolbarCell(editor), last);
  assert.ok(window.document.querySelector(".table-toolbar"));

  await act(async () => editor.commands.setTextSelection({ from: start, to: start + 5 }));
  await waitForPopovers();
  assert.ok(window.document.querySelector(".formatting-menu"));
  assert.equal(window.document.querySelector(".table-toolbar"), null);

  await act(async () =>
    editor.commands.setCellSelection({
      anchorCell: editor.view.posAtDOM(table.rows[59], 0),
      headCell: editor.view.posAtDOM(table.rows[60], 1),
    }),
  );
  await waitForPopovers();
  assert.equal(tableToolbarCell(editor), last);
  assert.ok(window.document.querySelector(".table-toolbar"));
  assert.equal(window.document.querySelector(".formatting-menu"), null);

  await act(async () => editor.commands.setTextSelection(editor.state.doc.content.size - 1));
  assert.equal(tableToolbarCell(editor), null);
  assert.equal(window.document.querySelector(".table-toolbar"), null);
});

test("the formatting toolbar keeps the selection and updates the block icon after Turn into", async () => {
  const { document } = await mount("formatting.md", "Select me.\n");
  const { editor } = document;
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection({ from: 1, to: 7 });
  });
  await waitForPopovers();
  const toolbar = window.document.querySelector(".formatting-menu")!;
  const buttons = [...toolbar.querySelectorAll("button")];
  assert.deepEqual(
    buttons.map((item) => item.getAttribute("aria-label")),
    [
      "Bold",
      "Italic",
      "Underline",
      "Strikethrough",
      "Highlight",
      "Inline code",
      "Link",
      "Turn into",
    ],
  );
  for (const item of buttons) {
    assert.equal(item.textContent, "");
    assert.ok(item.querySelector('svg[aria-hidden="true"]'));
  }
  const [bold, , underline, , highlight, , link, turnInto] = buttons;
  assert.ok(turnInto.querySelector(".lucide-type"));
  assert.ok(turnInto.querySelector(".lucide-chevron-down"));
  await act(async () => {
    bold.dispatchEvent(
      new window.PointerEvent("pointermove", { bubbles: true, pointerType: "mouse" }),
    );
    await settle();
  });
  assert.equal(window.document.querySelector(".tooltip")?.textContent, "Bold");
  await act(async () => bold.click());
  assert.equal(bold.getAttribute("aria-pressed"), "true");
  assert.equal(editor.isActive("bold"), true);
  await act(async () => underline.click());
  assert.equal(underline.getAttribute("aria-pressed"), "true");
  assert.equal(editor.view.dom.querySelector("u")?.textContent, "Select");
  await act(async () => highlight.click());
  assert.equal(highlight.getAttribute("aria-pressed"), "true");
  assert.equal(editor.view.dom.querySelector("mark")?.textContent, "Select");
  await act(async () => highlight.click());
  assert.equal(highlight.getAttribute("aria-pressed"), "false");
  assert.equal(editor.view.dom.querySelector("mark"), null);
  assert.equal(editor.isActive("underline"), true);
  await act(async () => underline.click());
  assert.equal(underline.getAttribute("aria-pressed"), "false");
  assert.equal(editor.view.dom.querySelector("u"), null);
  assert.equal(editor.isActive("bold"), true);
  assert.equal(editor.state.selection.from, 1);
  assert.equal(editor.state.selection.to, 7);

  await act(async () => turnInto.click());
  assert.equal(turnInto.getAttribute("aria-expanded"), "true");
  const items = toolbar.querySelectorAll('[role="menuitem"]');
  assert.equal(items.length, 10);
  assert.ok(button(toolbar, "Callout").querySelector(".lucide-info"));
  for (const item of items) assert.ok(item.firstElementChild?.matches('svg[aria-hidden="true"]'));
  const heading = button(toolbar, "Heading 2");
  assert.ok(heading.querySelector(".lucide-heading-2"));
  await act(async () => heading.click());
  assert.equal(turnInto.getAttribute("aria-expanded"), "false");
  assert.ok(turnInto.querySelector(".lucide-heading-2"));
  assert.equal(editor.isActive("heading", { level: 2 }), true);
  assert.equal(editor.view.hasFocus(), true);
  await act(async () => link.click());
  assert.ok(toolbar.querySelector('input[aria-label="Link address"]'));
});

test("Turn into follows the innermost block at the start of a selection", async () => {
  const { document } = await mount(
    "block-icons.md",
    "#### Title\n\n> Quote\n>\n> - Bullet\n> - [ ] Pending\n> - [x] Done\n\n1. Number\n\n| Cell |\n| --- |\n",
  );
  const { editor } = document;
  const positions = new Map<string, number>();
  editor.state.doc.descendants((node, pos) => {
    if (node.isText) positions.set(node.textContent, pos);
  });
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection({
      from: positions.get("Title")!,
      to: positions.get("Quote")! + 2,
    });
  });
  await waitForPopovers();
  const toolbar = window.document.querySelector(".formatting-menu")!;
  const trigger = () => toolbar.querySelector('button[aria-label="Turn into"]');
  assert.ok(trigger()?.querySelector(".lucide-heading-4"));
  for (const [text, icon] of [
    ["Quote", "text-quote"],
    ["Bullet", "list"],
    ["Pending", "list-todo"],
    ["Done", "list-todo"],
    ["Number", "list-ordered"],
    ["Cell", null],
  ] as const) {
    const from = positions.get(text)!;
    await act(async () => {
      editor.commands.setTextSelection({ from, to: from + text.length });
    });
    if (icon) assert.ok(trigger()?.querySelector(`.lucide-${icon}`), text);
    else assert.equal(trigger(), null);
  }
});

test("the / menu's image address input follows later edits and closes once its position is gone", async () => {
  const { document } = await mount("image-insert.md", "First.\n\nSecond.\n");
  const { editor } = document;
  const openImageInput = async () => {
    await act(async () => {
      editor.commands.setTextSelection(1 + editor.state.doc.child(0).content.size);
      pressKey(editor, "Enter");
      typeText(editor, "/image");
      await settle();
    });
    assert.deepEqual(slashMenu(), ["> Image"]);
    await act(async () => {
      pressKey(editor, "Enter");
      await settle();
    });
    const input = window.document.querySelector<HTMLInputElement>(
      '.image-insert input[aria-label="Image address"]',
    );
    assert.ok(input, "the / menu's Image opens the address input");
    return input;
  };

  // 输入框打开后在前面输入文字：图片仍插入在空 paragraph 中。Text typed before the position while the input is open:
  // the image still goes into the empty paragraph.
  const input = await openImageInput();
  await act(async () => {
    editor.view.dispatch(editor.state.tr.insertText("Very ", 1));
  });
  await act(async () => {
    setInput(input, "a.png");
    input.form!.querySelector("button")!.click();
  });
  assert.deepEqual(
    [editor.state.doc.child(0).textContent, editor.state.doc.child(1).firstChild?.attrs.src],
    ["Very First.", "a.png"],
  );

  // 输入框所在的 paragraph 被删除：输入框关闭。The input's paragraph is deleted: the input closes.
  await openImageInput();
  const empty = editor.state.doc.child(0).nodeSize;
  assert.equal(editor.state.doc.child(1).content.size, 0);
  await act(async () => {
    editor.view.dispatch(editor.state.tr.delete(empty, empty + editor.state.doc.child(1).nodeSize));
  });
  assert.equal(window.document.querySelector(".image-insert"), null);

  // 输入框所在的 paragraph 改为代码块，那里不能放图片：输入框关闭。The input's paragraph becomes a code block, which
  // cannot hold an image: the input closes.
  await openImageInput();
  await act(async () => {
    editor.view.dispatch(
      editor.state.tr.setBlockType(empty + 1, empty + 1, editor.schema.nodes.codeBlock),
    );
  });
  assert.equal(editor.state.doc.child(1).type.name, "codeBlock");
  assert.equal(window.document.querySelector(".image-insert"), null);
});

test("a load failure shows the error panel and hides the editor", async () => {
  const { container } = await mount("broken.md", "---\ntitle: [unclosed\n---\n");
  const panel = container.querySelector(".document-error");
  assert.ok(panel);
  assert.match(
    panel.textContent ?? "",
    /^Could not read broken\.mdFront matter isn't valid YAML: /,
  );
  assert.equal(container.querySelector<HTMLElement>(".edit-scroll")?.hidden, true);
  assert.equal(
    container.querySelector(".edit-scroll")?.contains(container.querySelector("nav.outline")),
    true,
  );
});

/** 等待浮层（BubbleMenu 默认延迟 250 ms 更新）。Waits for the popovers (BubbleMenu updates after 250 ms). */
async function waitForPopovers(): Promise<void> {
  await act(() => new Promise((resolve) => setTimeout(resolve, 320)));
}

/** 像用户输入一样修改 React 管理的输入框。Changes a React-controlled input the way typing does. */
function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function button(root: Element, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find(
    (element) => element.textContent === text,
  );
  assert.ok(found, `No button "${text}" in "${root.textContent}".`);
  return found;
}

/** 文字为 `text` 的文本节点的链接标记属性。The link mark attributes of the text node reading `text`. */
function linkOf(document: InstanceType<typeof EditDocument>, text: string) {
  let attrs: Record<string, unknown> | null | undefined;
  document.editor.state.doc.descendants((node) => {
    if (attrs === undefined && node.isText && node.text === text) {
      attrs = node.marks.find((mark) => mark.type.name === "link")?.attrs ?? null;
    }
  });
  assert.notEqual(attrs, undefined, `No text node reads "${text}".`);
  return attrs;
}

test("Mod+K and the link popover add, open, edit and remove links", async () => {
  const { document } = await mount(
    "links.md",
    "See the docs here.\n\nA [reference][ref] link.\n\n[ref]: https://example.com/ref\n",
  );
  const { editor } = document;
  const docs = 1 + "See the ".length;
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection({ from: docs, to: docs + "docs".length });
  });
  await waitForPopovers();
  await act(async () => {
    pressKey(editor, "k", { mod: true });
  });
  const linkInput = window.document.querySelector<HTMLInputElement>(
    '.formatting-menu input[aria-label="Link address"]',
  );
  assert.ok(linkInput, "Mod+K opens the link input");
  await act(async () => {
    setInput(linkInput, "docs/guide.md");
    linkInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  assert.deepEqual(linkOf(document, "docs")?.href, "docs/guide.md");

  // 光标在链接中：地址、Open（相对路径打开项目文件）、Edit、Remove。
  // Cursor in the link: the address, Open (a relative path opens the project file), Edit, Remove.
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(docs + 2);
  });
  await waitForPopovers();
  let menu = window.document.querySelector(".link-menu")!;
  assert.equal(menu.textContent, "docs/guide.mdOpenEditRemove");
  host.opened.length = 0;
  await act(async () => {
    button(menu, "Open").click();
    await settle();
  });
  assert.deepEqual(host.opened, [
    { method: "workspace.openFile", target: fileUri("docs/guide.md") },
  ]);
  await act(async () => {
    button(menu, "Remove").click();
  });
  assert.equal(linkOf(document, "See the docs here."), null);

  // 引用式链接：显示解析的地址与标签，Open 打开外部地址，Edit 改为普通链接。
  // A reference link: the resolved address and the label, Open goes external, Edit makes a plain link.
  const reference = 1 + "See the docs here.".length + 2 + "A ".length;
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(reference + 3);
  });
  await waitForPopovers();
  menu = window.document.querySelector(".link-menu")!;
  assert.equal(menu.textContent, "https://example.com/ref[ref]OpenEditRemove");
  host.opened.length = 0;
  await act(async () => {
    button(menu, "Open").click();
    await settle();
  });
  assert.deepEqual(host.opened, [{ method: "ui.openExternal", target: "https://example.com/ref" }]);
  await act(async () => {
    button(menu, "Edit").click();
  });
  const editInput = menu.querySelector<HTMLInputElement>('input[aria-label="Link address"]')!;
  assert.equal(editInput.value, "https://example.com/ref");
  await act(async () => {
    setInput(editInput, "https://example.org/new");
    editInput.form!.requestSubmit();
  });
  const edited = linkOf(document, "reference")!;
  assert.deepEqual(
    [edited.href, edited.reference, edited.referenceKind],
    ["https://example.org/new", null, null],
  );
});

test("Mixed opens a relative Markdown link with its heading without editing the document", async () => {
  const { document } = await mount("a.md", "[Jump](b.md#section)\n");
  await act(async () => {
    document.editor.view.focus();
    document.editor.commands.setTextSelection(2);
  });
  await waitForPopovers();
  const count = host.opened.length;
  await act(async () => button(window.document.querySelector(".link-menu")!, "Open").click());
  await until(() => host.opened.length > count, "the linked file");
  assert.deepEqual(host.opened.at(-1), {
    method: "workspace.openFile",
    target: fileUri("b.md#section"),
  });
  assert.equal(document.session.state, "clean");
});

test("Open on a # reference returns to the start of Mixed without editing the document", async () => {
  const { document, container } = await mount("top.md", "Start\n\n[Back][top]\n\n[top]: #\n");
  const { editor } = document;
  const scroller = container.querySelector<HTMLElement>(".edit-scroll")!;
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(1 + "Start".length + 2 + 1);
  });
  await waitForPopovers();
  scroller.scrollTop = 200;
  await act(async () => button(window.document.querySelector(".link-menu")!, "Open").click());
  assert.equal(scroller.scrollTop, 0);
  assert.equal(editor.state.selection.from, 1);
  assert.equal(document.session.state, "clean");
});

test("applying the address a reference link resolves to keeps its reference spelling", async () => {
  const { document } = await mount(
    "keep-reference.md",
    "A [reference][ref] link.\n\n[ref]: https://example.com/ref\n",
  );
  const { editor } = document;
  const reference = 1 + "A ".length;
  const spelling = () => {
    const attrs = linkOf(document, "reference")!;
    return [attrs.href, attrs.reference, attrs.referenceKind];
  };
  const loaded = ["https://example.com/ref", "ref", "full"];
  assert.deepEqual(spelling(), loaded);
  // 链接浮层：Edit 后不改地址直接 Apply。The link popover: Edit, then Apply without changing the address.
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection(reference + 3);
  });
  await waitForPopovers();
  const menu = window.document.querySelector(".link-menu")!;
  await act(async () => {
    button(menu, "Edit").click();
  });
  const menuInput = menu.querySelector<HTMLInputElement>('input[aria-label="Link address"]')!;
  assert.equal(menuInput.value, "https://example.com/ref");
  await act(async () => {
    menuInput.form!.requestSubmit();
  });
  assert.deepEqual(spelling(), loaded);

  // 格式工具条：选中链接文字后 Mod+K，输入框显示解析的地址，直接 Apply。The formatting toolbar: Mod+K on the
  // selected link text shows the resolved address, then Apply.
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection({ from: reference, to: reference + "reference".length });
  });
  await waitForPopovers();
  await act(async () => {
    pressKey(editor, "k", { mod: true });
  });
  const toolbarInput = window.document.querySelector<HTMLInputElement>(
    '.formatting-menu input[aria-label="Link address"]',
  )!;
  assert.equal(toolbarInput.value, "https://example.com/ref");
  await act(async () => {
    toolbarInput.form!.requestSubmit();
  });
  assert.deepEqual(spelling(), loaded);
  assert.equal(document.session.state, "clean");

  // 定义修改后，工具条显示新定义的地址，直接 Apply 仍保留引用写法。After the definition changes, the toolbar shows
  // the new definition's address, and Apply still keeps the reference spelling.
  let definition = -1;
  editor.state.doc.forEach((node, offset) => {
    if (node.type.name === "rawBlock") definition = offset;
  });
  await act(async () => {
    const node = editor.state.doc.nodeAt(definition)!;
    editor.view.dispatch(
      editor.state.tr.insertText(
        "[ref]: https://example.com/new",
        definition + 1,
        definition + 1 + node.content.size,
      ),
    );
    editor.view.focus();
    editor.commands.setTextSelection({ from: reference, to: reference + "reference".length });
  });
  await waitForPopovers();
  await act(async () => {
    pressKey(editor, "k", { mod: true });
  });
  const changedInput = window.document.querySelector<HTMLInputElement>(
    '.formatting-menu input[aria-label="Link address"]',
  )!;
  assert.equal(changedInput.value, "https://example.com/new");
  await act(async () => {
    changedInput.form!.requestSubmit();
  });
  assert.deepEqual(spelling(), loaded);
});

test("Mod+K is left to the browser inside code blocks", async () => {
  const { document } = await mount("code-link.md", "```\ncode here\n```\n");
  let event: KeyboardEvent | null = null;
  await act(async () => {
    document.editor.commands.setTextSelection({ from: 2, to: 6 });
    event = pressKey(document.editor, "k", { mod: true });
  });
  assert.equal(event!.defaultPrevented, false);
});

test("the first edit after loading dispatches only its own transaction", async () => {
  // 未保存状态的出现不使编辑器中的菜单重新渲染，也不因此派发事务。The unsaved state appearing neither renders the
  // editor's menus again nor dispatches transactions.
  const { document } = await mount("transition.md", "Text.\n");
  const transactions: string[] = [];
  document.editor.on("transaction", ({ transaction }) =>
    transactions.push(transaction.docChanged ? "edit" : "other"),
  );
  await act(async () => {
    document.editor.commands.setTextSelection(3);
    await settle();
  });
  transactions.length = 0;
  await act(async () => {
    typeText(document.editor, "x");
    await settle();
  });
  assert.equal(document.session.state, "dirty");
  assert.deepEqual(transactions, ["edit"]);
});

test("the session reports every save state to the host without a React commit", async () => {
  const { document, commits } = await mount("states.md", "Text.\n");
  const seen: string[] = [];
  const record = () => {
    const { state, changedOnDisk } = document.session;
    seen.push(`${state}${changedOnDisk ? "+changed" : ""}`);
  };
  // 会话的监听按订阅顺序调用，组件的监听在前。Session listeners run in subscription order, the component's first.
  document.session.onDidChange(record);
  await act(async () => {
    document.editor.commands.setTextSelection(3);
    await settle();
  });
  const before = commits.count;
  const reported = host.saveStatuses.length;
  record();
  await act(async () => {
    typeText(document.editor, "x");
    await settle();
  });
  await act(async () => {
    await document.session.save();
    await settle();
  });
  // 刷新读取期间有输入：读取结果不替换内容，标记磁盘已变化。Typing during a refresh read keeps the content and marks the
  // disk as changed.
  host.files.set("states.md", "Changed on disk.\n");
  await act(async () => {
    const refresh = document.show({ uri: fileUri("states.md"), name: "states.md" });
    typeText(document.editor, "y");
    await refresh;
    await settle();
  });
  assert.deepEqual(seen, ["clean", "dirty", "saving", "clean", "dirty", "dirty+changed"]);
  assert.deepEqual(host.saveStatuses.slice(reported), [
    "unsaved",
    "saving",
    "saved",
    "unsaved",
    "changed-on-disk",
  ]);
  assert.equal(commits.count, before, "a session state change commits nothing in React");

  // 宿主文件名后的 Reload 先确认放弃修改。The Reload after the host's file name asks to discard the changes first.
  host.answers.push(1);
  const boxes = host.messageBoxes.length;
  await act(async () => {
    host.requestDocumentReload();
    await settle();
  });
  assert.equal(host.messageBoxes.length, boxes + 1);
  assert.deepEqual(host.messageBoxes.at(-1), {
    type: "warning",
    message: "Discard unsaved changes to states.md?",
    buttons: ["Discard", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
});

test("a document that fails to load reports no save status", async () => {
  const reported = host.saveStatuses.length;
  await mount("binary.md", new Uint8Array([0, 1, 2]));
  await act(settle);
  assert.deepEqual(host.saveStatuses.slice(reported), []);
});

test("the Mixed view has no top bar; Save and the encoding are in the host's More menu", async () => {
  const { container } = await mount("chrome.md", "Text.\n");
  const viewer = container.querySelector(".edit-viewer")!;
  assert.equal(viewer.querySelector("header"), null);
  assert.equal(viewer.firstElementChild?.className, "edit-scroll");
});

test("unloading Mixed with an outline destroys the editor without a redraw or errors", async () => {
  // 列表项、代码块与图片都由节点视图绘制。List items, code blocks and images are drawn by node views.
  host.files.set(
    "unload.md",
    "## Title\n\n- item one\n- item two\n\n```ts\nconst a = 1;\n```\n\n![alt](https://example.com/a.png)\n\nText.\n",
  );
  const document = new EditDocument(host.api, { uri: fileUri("unload.md"), name: "unload.md" });
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const errors: unknown[] = [];
  const root = createRoot(container, {
    onUncaughtError: (error) => errors.push(error),
    onCaughtError: (error) => errors.push(error),
  });
  await act(async () =>
    root.render(createElement(EditView, { api: host.api, editDocument: document })),
  );
  await act(() => until(() => document.session.state !== "loading", "unload.md to load"));
  const editorElement = container.querySelector(".ProseMirror")!;
  assert.ok(editorElement.querySelector(".edit-image"));
  assert.deepEqual(outlineItems(container), [["Title", "0"]]);
  const observer = new window.MutationObserver(() => undefined);
  observer.observe(editorElement, { childList: true, subtree: true });

  // act 会推迟 root.unmount()，在 act 外调用才能像 onUnload 一样同步卸载。
  // act defers root.unmount() until it ends. Calling outside act matches the synchronous onUnload.
  const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  scope.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    unmountEditView(root, document);
    assert.equal(
      observer.takeRecords().some((record) => record.addedNodes.length > 0),
      false,
    );
    // 等待一帧，让残留的测量回调可以执行。Wait one frame so any pending outline measurement can run.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  } finally {
    scope.IS_REACT_ACT_ENVIRONMENT = true;
    observer.disconnect();
    container.remove();
  }
  assert.equal(document.editor.isDestroyed, true);
  assert.equal(errors.length, 0, String(errors[0]));
});

test("the outline beside the editor lists the headings with their depth", async () => {
  const { container } = await mount(
    "outline.md",
    "## Install\n\n### Requirements\n\n#### Versions\n\n## Usage\n",
  );
  assert.deepEqual(outlineItems(container), [
    ["Install", "0"],
    ["Requirements", "1"],
    ["Versions", "2"],
    ["Usage", "0"],
  ]);
  const layout = container.querySelector(".edit-scroll > .edit-layout")!;
  assert.deepEqual(
    [...layout.children].map((child) => child.className),
    ["find-bar-anchor", "edit-column document-column", "outline"],
  );
});

test("the outline shows No headings before creating a heading and after deleting it", async () => {
  const { document, container } = await mount("no-headings.md", "Text.\n");
  const { editor } = document;
  const empty = () => container.querySelector("nav.outline .outline-empty")?.textContent ?? null;
  assert.equal(empty(), "No headings");
  await act(async () => {
    editor.commands.setTextSelection(1 + "Text.".length);
    pressKey(editor, "Enter");
    typeText(editor, "## Title");
    await settle();
  });
  assert.deepEqual(outlineItems(container), [["Title", "0"]]);
  assert.equal(empty(), null);
  await act(async () => {
    editor.commands.deleteNode("heading");
    await settle();
  });
  assert.equal(empty(), "No headings");
});

test("typing in a paragraph of a document with headings commits nothing in React", async () => {
  const { document, commits } = await mount("typing-outline.md", "## Title\n\nText.\n");
  await act(async () => {
    document.editor.commands.setTextSelection(document.editor.state.doc.content.size - 1);
    await settle();
  });
  const before = commits.count;
  await act(async () => {
    typeText(document.editor, "x");
    await settle();
  });
  assert.equal(commits.count, before);
});

/** 测试宿主的平台为 darwin，Mod 为 Meta。The test host's platform is darwin, so Mod is Meta. */
function keyDown(target: EventTarget, init: KeyboardEventInit): void {
  target.dispatchEvent(
    new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
  );
}

function findBar(container: Element) {
  const bar = container.querySelector(".find-bar");
  return {
    bar,
    count: () => bar?.querySelector(".find-count")?.textContent ?? null,
    input: (label: "Find" | "Replace") =>
      bar!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!,
    button: (label: string) =>
      bar!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!,
  };
}

test("Mod+F opens the find bar with the selected word; Enter, Shift+Enter, F3 and Esc drive it", async () => {
  const { document, container } = await mount("find.md", "A cat here.\n\nAnother cat and cat.\n");
  const { editor } = document;
  assert.equal(findBar(container).bar, null);
  await act(async () => {
    editor.view.focus();
    editor.commands.setTextSelection({ from: 3, to: 6 });
  });
  await act(async () => keyDown(editor.view.dom, { key: "f", code: "KeyF", metaKey: true }));
  let find = findBar(container);
  assert.equal(find.bar?.getAttribute("role"), "dialog");
  assert.equal(find.input("Find").value, "cat");
  assert.equal(window.document.activeElement, find.input("Find"));
  assert.equal(find.count(), "1 of 3");
  assert.equal(container.querySelectorAll(".ProseMirror-search-match").length, 2);
  assert.equal(container.querySelectorAll(".ProseMirror-active-search-match").length, 1);

  await act(async () => keyDown(find.input("Find"), { key: "Enter" }));
  assert.equal(find.count(), "2 of 3");
  await act(async () => keyDown(find.input("Find"), { key: "Enter", shiftKey: true }));
  assert.equal(find.count(), "1 of 3");
  await act(async () => keyDown(find.input("Find"), { key: "F3", code: "F3" }));
  await act(async () => keyDown(find.input("Find"), { key: "g", code: "KeyG", metaKey: true }));
  assert.equal(find.count(), "3 of 3");

  await act(async () => keyDown(find.input("Find"), { key: "Escape" }));
  find = findBar(container);
  assert.equal(find.bar, null);
  assert.equal(editor.view.hasFocus(), true);
  assert.equal(editor.state.selection.from, editor.state.doc.content.size - "cat.".length - 1);
  assert.equal(container.querySelectorAll(".ProseMirror-search-match").length, 0);
  // 搜索栏关闭时 F3 不做任何事。F3 does nothing while the bar is closed.
  const closedF3 = new window.KeyboardEvent("keydown", { key: "F3", code: "F3", cancelable: true });
  await act(async () => editor.view.dom.dispatchEvent(closedF3));
  assert.equal(closedF3.defaultPrevented, false);
});

test("the replace shortcut opens the replace row; Enter replaces one match and Mod+Enter all of them", async () => {
  const { document, container } = await mount("find-replace.md", "cat cat cat\n");
  const { editor } = document;
  await act(async () =>
    keyDown(window.document.body, { key: "ƒ", code: "KeyF", metaKey: true, altKey: true }),
  );
  const find = findBar(container);
  assert.equal(find.button("Toggle Replace").getAttribute("aria-expanded"), "true");
  assert.equal(window.document.activeElement, find.input("Find"), "an empty search focuses Find");
  await act(async () => setInput(find.input("Find"), "cat"));
  assert.equal(find.count(), "1 of 3");
  await act(async () => setInput(find.input("Replace"), "dog"));
  await act(async () => keyDown(find.input("Replace"), { key: "Enter" }));
  assert.equal(editor.state.doc.textContent, "dog cat cat");
  assert.equal(find.count(), "1 of 2");
  await act(async () => keyDown(find.input("Replace"), { key: "Enter", metaKey: true }));
  assert.equal(editor.state.doc.textContent, "dog dog dog");
  assert.equal(find.count(), "No results");
  for (const label of ["Previous Match", "Next Match", "Replace", "Replace All"]) {
    assert.equal(find.button(label).disabled, true, label);
  }
  assert.equal(document.session.state, "dirty");

  // 再次打开时搜索文字不为空，焦点进入替换框。Reopening with a search text focuses Replace.
  await act(async () => find.button("Close").click());
  await act(async () =>
    keyDown(window.document.body, { key: "ƒ", code: "KeyF", metaKey: true, altKey: true }),
  );
  assert.equal(window.document.activeElement, findBar(container).input("Replace"));
});

test("the options toggle by button and shortcut, an invalid expression shows, and reopening keeps them", async () => {
  const { document, container } = await mount("find-options.md", "Cat cat (cat)\n");
  await act(async () => keyDown(window.document.body, { key: "f", code: "KeyF", metaKey: true }));
  let find = findBar(container);
  await act(async () => setInput(find.input("Find"), "cat"));
  assert.equal(find.count(), "1 of 3");
  await act(async () =>
    keyDown(find.input("Find"), { key: "ç", code: "KeyC", metaKey: true, altKey: true }),
  );
  assert.equal(find.button("Match Case").getAttribute("aria-pressed"), "true");
  assert.equal(find.count(), "1 of 2");
  await act(async () => find.button("Use Regular Expression").click());
  await act(async () => setInput(find.input("Find"), "(cat"));
  assert.equal(find.count(), "Invalid regex");
  assert.equal(find.input("Find").getAttribute("aria-invalid"), "true");
  assert.equal(find.input("Find").parentElement!.hasAttribute("data-invalid"), true);

  await act(async () => keyDown(find.input("Find"), { key: "Escape" }));
  await act(async () => {
    document.editor.commands.setTextSelection(1);
    keyDown(window.document.body, { key: "f", code: "KeyF", metaKey: true });
  });
  find = findBar(container);
  assert.equal(find.input("Find").value, "(cat");
  assert.equal(find.button("Match Case").getAttribute("aria-pressed"), "true");
  assert.equal(find.button("Use Regular Expression").getAttribute("aria-pressed"), "true");
  assert.equal(find.count(), "Invalid regex");
});

test("typing in the editor with the find bar open commits in React only when the count changes", async () => {
  const { document, container, commits } = await mount("find-typing.md", "One cat.\n\nText.\n");
  const { editor } = document;
  await act(async () => keyDown(window.document.body, { key: "f", code: "KeyF", metaKey: true }));
  const find = findBar(container);
  await act(async () => setInput(find.input("Find"), "cat"));
  assert.equal(find.count(), "1 of 1");
  await act(async () => {
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    await settle();
  });
  assert.equal(find.count(), "? of 1");
  const before = commits.count;
  await act(async () => {
    typeText(editor, "x");
    await settle();
  });
  assert.equal(commits.count, before);
  await act(async () => {
    typeText(editor, " cat");
    await settle();
  });
  assert.equal(find.count(), "? of 2");
});
