import assert from "node:assert/strict";
import test from "node:test";

import { JSDOM } from "jsdom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { MermaidBlockProps } from "./markdown-pipeline";

// 浏览器中有 window.DOMParser，测试与浏览器走同一条 HTML 解析路径。
// Browsers have window.DOMParser, so the tests take the browser's HTML parsing path.
const { window } = new JSDOM("");
Object.assign(globalThis, { window, DOMParser: window.DOMParser });

const { indexRenderedHeadings, renderMarkdown } = await import("./markdown-pipeline");

function render(markdown: string): string {
  return renderToStaticMarkup(renderMarkdown(markdown).element);
}

const FENCE = "```";

test("Preview starts with the first real heading after YAML front matter", () => {
  const source =
    "---\ncreated: 2026-12-27 14:33\ntags: []\n---\n\n  \n\n# 物模型白皮书\n\n## 术语解释";
  for (const text of [source, "\uFEFF" + source.replaceAll("\n", "\r\n")]) {
    const { element, outline } = renderMarkdown(text);
    assert.equal(
      renderToStaticMarkup(element),
      '<h1 id="物模型白皮书">物模型白皮书</h1><h2 id="术语解释">术语解释</h2>',
    );
    assert.deepEqual(outline, [
      { level: 1, label: "物模型白皮书", id: "物模型白皮书" },
      { level: 2, label: "术语解释", id: "术语解释" },
    ]);
  }
});

test("Preview keeps the body readable during YAML edits and preserves Markdown separators", () => {
  assert.equal(render("---\ntags: [\n---\n# Body\n"), '<h1 id="body">Body</h1>');
  assert.equal(render("---\ntags: []\n---"), "");
  assert.equal(render("---\n\n# Body"), '<hr/><h1 id="body">Body</h1>');
  assert.equal(render("Intro\n\n---\n\nTitle\n---"), '<p>Intro</p><hr/><h2 id="title">Title</h2>');
});

test("relative file references link to the named file and keep code and escaped text literal", () => {
  const path = "../资料/A #1?.md";
  const html = render("See [[" + path + "]] and [[./note.txt]]");
  const links = [...JSDOM.fragment(html).querySelectorAll("a")];
  assert.deepEqual(
    links.map((link) => [link.textContent, link.getAttribute("href")]),
    [
      ["A #1?.md", "../" + encodeURIComponent("资料") + "/A%20%231%3F.md"],
      ["note.txt", "./note.txt"],
    ],
  );
  assert.doesNotMatch(
    render("`[[./inline.md]]` \\[[./literal.md]] [[unrelated]]\n\n```\n[[./code.md]]\n```"),
    /<a /,
  );
  assert.equal(
    render("[[./label.md]](./target.md)"),
    '<p><a href="./target.md">[./label.md]</a></p>',
  );
});

test("heading references render links to local and other note anchors", () => {
  const html = render("[[#Getting Started!]] [[../notes/A #1.md#中文 API]] [[./A.md%23B.md]]");
  const links = [...JSDOM.fragment(html).querySelectorAll("a")];
  assert.deepEqual(
    links.map((link) => [link.textContent, link.getAttribute("href")]),
    [
      ["#Getting Started!", "#getting-started"],
      ["A #1.md#中文 API", "../notes/A%20%231.md#" + encodeURIComponent("中文-api")],
      ["A.md#B.md", "./A.md%23B.md"],
    ],
  );
});

test("headings get GitHub-style ids", () => {
  const html = render(
    "# Hello World\n\n## Hello World\n\n### 中文 标题\n\n#### API: `get()` & more!",
  );
  assert.match(html, /<h1 id="hello-world">/);
  assert.match(html, /<h2 id="hello-world-1">/);
  assert.match(html, /<h3 id="中文-标题">/);
  assert.match(html, /<h4 id="api-get--more">/);
});

test("raw HTML is shown as text and never rendered", () => {
  const html = render('<script>alert(1)</script>\n\n<b onclick="x()">bold</b>');
  assert.doesNotMatch(html, /<script|<b[ >]/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test("only editor-generated inline HTML is interpreted as formatting", () => {
  assert.equal(render("<u data-agw>按顺序</u>"), "<p><u>按顺序</u></p>");
  assert.equal(render("<mark data-agw>重点</mark>"), "<p><mark>重点</mark></p>");
  const table = render("| Code |\n| --- |\n| <code data-agw>x&#92;&#124;y</code> |");
  assert.match(table, /<td><code>x\\\|y<\/code><\/td>/);
  assert.equal(
    render("[run <code data-agw>a&#96;b</code> now](/u)"),
    render("[run `example` now](/u)").replace("example", "a`b"),
  );
  assert.equal(
    render("<strong data-agw><em><del>a&#42;b</del></em></strong>"),
    "<p><strong><em><del>a*b</del></em></strong></p>",
  );
  const escaped = render("<code data-agw>&#60;script&#62;alert(1)&#60;/script&#62;</code>");
  assert.equal(escaped, "<p><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></p>");
  for (const raw of [
    "<code>ordinary</code>",
    '<code data-agw onclick="run()">x</code>',
    '<strong data-agw><img src="x"></strong>',
    '<em data-agw><a href="javascript:run()">x</a></em>',
    "<del data-agw>unclosed",
  ]) {
    const html = render(`Before ${raw} after`);
    assert.doesNotMatch(html, /<(?:code|strong|em|del|img|a)\b/);
    assert.ok(html.includes("&lt;"));
  }
});

test("GFM tables, task lists, strikethrough and autolinks render", () => {
  const html = render(
    "| a | b |\n| - | - |\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\n~~old~~ www.example.com",
  );
  assert.match(html, /<table>/);
  assert.match(html, /<td>1<\/td>/);
  assert.match(html, /<input type="checkbox" disabled="" checked=""\/> done/);
  assert.match(html, /<del>old<\/del>/);
  assert.match(html, /<a href="http:\/\/www\.example\.com">www\.example\.com<\/a>/);
});

test("fenced code with a language is highlighted", () => {
  const html = render("```ts\nconst answer = 42;\n```\n\n```\nplain\n```");
  assert.match(html, /<code class="hljs language-ts"><span class="hljs-keyword">const<\/span>/);
  assert.match(html, /<pre><code>plain\n<\/code><\/pre>/);
});

test("Mermaid code blocks stay code blocks without a mermaid component and go to it with one", () => {
  const markdown = "```mermaid\nflowchart LR\n```";
  assert.match(
    render(markdown),
    /<pre><code class="language-mermaid">flowchart LR\n<\/code><\/pre>/,
  );
  const figure = ({ source, children }: MermaidBlockProps) =>
    createElement("figure", { "data-source": source }, children);
  assert.equal(
    renderToStaticMarkup(renderMarkdown(markdown, { mermaid: figure }).element),
    '<figure data-source="flowchart LR"><pre><code class="language-mermaid">flowchart LR\n</code></pre></figure>',
  );
});

test("only valid image width suffixes set preview widths and height stays automatic", () => {
  const html = render(
    '![a](a.png "A"){width=240px} ![b][logo]{width=80px} ![c](c.png){width=0px}\n\n[logo]: b.png',
  );
  assert.match(html, /<img src="a\.png" alt="a" title="A" width="240"\/>/);
  assert.match(html, /<img src="b\.png" alt="b" width="80"\/>/);
  assert.match(html, /<img src="c\.png" alt="c"\/>\{width=0px\}/);
});

test("image sources stay unchanged while unsafe link URLs are removed", () => {
  const html = render(
    "![logo](../images/logo.png) ![dot](data:image/png;base64,AAAA) [x](javascript:alert(1))",
  );
  assert.match(html, /<img src="\.\.\/images\/logo\.png" alt="logo"\/>/);
  assert.match(html, /<img src="data:image\/png;base64,AAAA" alt="dot"\/>/);
  assert.match(html, /<a href="">x<\/a>/);
});

test("footnotes render the same DOM as remark", () => {
  const html = render(
    "A[^Note] b[^x] c[^Note].\n\n[^x]: X text.\n[^Note]: Note **text**.\n\n    more",
  );
  // remark-gfm 对同一输入的输出，去掉了元素之间的换行。remark-gfm's output for the same input, without newlines between elements.
  const remark = [
    '<p>A<sup><a href="#user-content-fn-note" id="user-content-fnref-note" data-footnote-ref="true" aria-describedby="footnote-label">1</a></sup>',
    ' b<sup><a href="#user-content-fn-x" id="user-content-fnref-x" data-footnote-ref="true" aria-describedby="footnote-label">2</a></sup>',
    ' c<sup><a href="#user-content-fn-note" id="user-content-fnref-note-2" data-footnote-ref="true" aria-describedby="footnote-label">1</a></sup>.</p>',
    '<section data-footnotes="true" class="footnotes"><h2 class="sr-only" id="footnote-label">Footnotes</h2><ol>',
    '<li id="user-content-fn-note"><p>Note <strong>text</strong>.</p>',
    '<p>more <a href="#user-content-fnref-note" data-footnote-backref="" aria-label="Back to reference 1" class="data-footnote-backref">↩</a>',
    ' <a href="#user-content-fnref-note-2" data-footnote-backref="" aria-label="Back to reference 1-2" class="data-footnote-backref">↩<sup>2</sup></a></p></li>',
    '<li id="user-content-fn-x"><p>X text. <a href="#user-content-fnref-x" data-footnote-backref="" aria-label="Back to reference 2" class="data-footnote-backref">↩</a></p></li>',
    "</ol></section>",
  ].join("");
  assert.equal(html, remark);
});

test("only loose list items wrap their content in paragraphs", () => {
  assert.equal(render("- a\n- b"), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(render("- a\n\n- b"), "<ul><li><p>a</p></li><li><p>b</p></li></ul>");
});

test("task lists mark the list and the task items as remark-gfm does", () => {
  assert.equal(
    render("- [ ] a\n\n- [ ] b"),
    '<ul class="contains-task-list">' +
      '<li class="task-list-item"><p><input type="checkbox" disabled=""/> a</p></li>' +
      '<li class="task-list-item"><p><input type="checkbox" disabled=""/> b</p></li></ul>',
  );
  assert.equal(
    render("1. [x] a\n2. b"),
    '<ol class="contains-task-list">' +
      '<li class="task-list-item"><input type="checkbox" disabled="" checked=""/> a</li>' +
      "<li>b</li></ol>",
  );
});

test("width comments size only the following table and preserve column alignment", () => {
  const table = "| a | b |\n| :--- | ---: |\n| 1 | 2 |";
  const html = render(`<!-- agw:table-widths [250,400] -->\n${table}\n\n${table}`);
  const root = JSDOM.fragment(html);
  const [fixed, auto] = root.querySelectorAll("table");
  assert.doesNotMatch(html, /agw:table-widths/);
  assert.equal(fixed.style.width, "650px");
  assert.deepEqual(
    Array.from(fixed.querySelectorAll("col"), (col) => col.style.width),
    ["250px", "400px"],
  );
  assert.equal(fixed.rows[1].cells[1].style.textAlign, "right");
  assert.equal(auto.querySelector("colgroup"), null);
  assert.equal(auto.style.width, "");
});

test("unrelated, invalid and detached width comments remain literal text", () => {
  const table = "| a | b |\n| --- | --- |";
  for (const comment of [
    "<!-- agw:table-widths [120] -->",
    "<!-- agw:table-widths [1,-2] -->",
    "<!-- agw:table-widths [0,2] -->",
    "<!-- agw:table-widths [12.5,20] -->",
    "<!-- agw:table-widths [one,2] -->",
    "<!-- agw:table-widths [120,240] -->\n",
    "<!-- example agw:table-widths [120,240] -->",
  ]) {
    const html = render(`${comment}\n${table}`);
    assert.match(html, /agw:table-widths/);
    assert.doesNotMatch(html, /<colgroup>/);
    assert.match(html, /<table>/);
  }
  const code = render(`${FENCE}\n<!-- agw:table-widths [120,240] -->\n${table}\n${FENCE}`);
  assert.match(code, /agw:table-widths/);
  assert.doesNotMatch(code, /<table/);
});

test("tables split the head row, align cells and keep cell text bare", () => {
  assert.equal(
    render("| a | b |\n| :- | -: |\n| 1 | 2 |"),
    '<table><thead><tr><th style="text-align:left">a</th><th style="text-align:right">b</th></tr></thead>' +
      '<tbody><tr><td style="text-align:left">1</td><td style="text-align:right">2</td></tr></tbody></table>',
  );
});

test("indented fences, plus signs, inline images and blank lines render cleanly", () => {
  assert.equal(render("  " + FENCE + "\nx\n  " + FENCE), "<pre><code>x\n</code></pre>");
  assert.equal(render("C++ and C++"), "<p>C++ and C++</p>");
  assert.match(render("see ![i](i.png) here"), /<p>see <img src="i\.png" alt="i"\/> here<\/p>/);
  assert.equal(render("\n\na\n\n\n\nb\n\n"), "<p>a</p><p>b</p>");
});

test("python code keeps its indentation", () => {
  const html = render(FENCE + "py\nif ready:\n    run()\n" + FENCE);
  assert.match(html, /<span class="hljs-keyword">if<\/span> ready:\n {4}run\(\)\n<\/code>/);
});

test("text entities decode while HTML stays verbatim", () => {
  assert.equal(render("a &amp; b"), "<p>a &amp; b</p>");
  assert.equal(render("<div>x &amp; y</div>"), "<p>&lt;div&gt;x &amp;amp; y&lt;/div&gt;</p>");
});

test("code in an unregistered language is not highlighted", () => {
  assert.equal(
    render(FENCE + "nosuchlang\nx\n" + FENCE),
    '<pre><code class="language-nosuchlang">x\n</code></pre>',
  );
});

function outline(markdown: string) {
  return renderMarkdown(markdown).outline;
}

test("the outline lists all six heading levels in document order", () => {
  assert.deepEqual(outline("# A\n\n## B\n\n### C\n\n#### D\n\n##### E\n\n###### F\n\n## G"), [
    { level: 1, label: "A", id: "a" },
    { level: 2, label: "B", id: "b" },
    { level: 3, label: "C", id: "c" },
    { level: 4, label: "D", id: "d" },
    { level: 5, label: "E", id: "e" },
    { level: 6, label: "F", id: "f" },
    { level: 2, label: "G", id: "g" },
  ]);
});

test("the outline includes documents with only level 5 and 6 headings", () => {
  assert.deepEqual(outline("##### E\n\n###### F"), [
    { level: 5, label: "E", id: "e" },
    { level: 6, label: "F", id: "f" },
  ]);
});

test("highlight markup renders nested inline formatting and leaves comparison operators alone", () => {
  const html = render("A ==highlight== and ==strong **text**==; if a == b, a === b, and `==`.");
  assert.match(html, /<mark>highlight<\/mark>/);
  assert.match(html, /<mark>strong <\/mark>/);
  assert.match(html, /<mark><strong>text<\/strong><\/mark>/);
  assert.match(html, /if a == b, a === b, and <code>==<\/code>/);
});

test("setext headings and headings in blockquotes and list items are outline items", () => {
  assert.deepEqual(outline("Title\n=====\n\nSub\n---\n\n> ## Quoted\n\n- item\n\n  ### Listed\n"), [
    { level: 1, label: "Title", id: "title" },
    { level: 2, label: "Sub", id: "sub" },
    { level: 2, label: "Quoted", id: "quoted" },
    { level: 3, label: "Listed", id: "listed" },
  ]);
});

test("outline labels keep the text of marks, drop images and footnote references and collapse spaces", () => {
  const labels = outline(
    "## **Bold** *it* ~~old~~ `code` [link](https://example.com) ![img](i.png) note[^n]\n\n" +
      "### Spaced   out\ttext\n\n[^n]: Note.\n",
  ).map(({ label }) => label);
  assert.deepEqual(labels, ["Bold it old code link note", "Spaced out text"]);
});

test("empty headings are not outline items", () => {
  assert.deepEqual(outline("#\n\n## Kept\n\n###   \n"), [{ level: 2, label: "Kept", id: "kept" }]);
});

test("outline ids match the rendered heading ids, with suffixes for repeated headings", () => {
  const { element, outline: items } = renderMarkdown("# Intro\n\n## Intro\n\n### 中文 标题");
  assert.deepEqual(
    items.map(({ id }) => id),
    ["intro", "intro-1", "中文-标题"],
  );
  const html = renderToStaticMarkup(element);
  for (const { id } of items) assert.match(html, new RegExp(`<h\\d id="${id}">`));
});

test("the footnotes section and headings in footnote definitions are not outline items", () => {
  const { element, outline: items } = renderMarkdown(
    "# Doc\n\nText[^a].\n\n[^a]: Note.\n\n    ## Inside note\n",
  );
  // 确认脚注定义渲染出了标题。Make sure the footnote definition renders a heading.
  assert.match(
    renderToStaticMarkup(element),
    /<li id="user-content-fn-a">.*<h2 id="inside-note">/su,
  );
  assert.deepEqual(items, [{ level: 1, label: "Doc", id: "doc" }]);
});

test("heading lookup prefers the document heading when the footnotes label shares its id", () => {
  const article = window.document.createElement("article");
  article.innerHTML = render("# Footnote label\n\nText[^a].\n\n[^a]: Note.\n");
  assert.equal(article.querySelectorAll('[id="footnote-label"]').length, 2);
  assert.equal(indexRenderedHeadings(article).get("footnote-label")?.textContent, "Footnote label");
});

test("lines starting with # inside code blocks are not outline items", () => {
  assert.deepEqual(
    outline(FENCE + "sh\n# comment\n" + FENCE + "\n\n    # indented code\n\n## Real\n"),
    [{ level: 2, label: "Real", id: "real" }],
  );
});

test("inline HTML in a heading stays in the outline label as written", () => {
  assert.deepEqual(
    outline("## Install <kbd>npm</kbd>").map(({ label }) => label),
    ["Install <kbd>npm</kbd>"],
  );
});
