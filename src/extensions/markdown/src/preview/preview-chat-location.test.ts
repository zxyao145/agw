import assert from "node:assert/strict";
import { test } from "node:test";

import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

const { window } = new JSDOM("<!doctype html><article></article>");
Object.assign(globalThis, { window, document: window.document, DOMParser: window.DOMParser });
const { renderMarkdown } = await import("./markdown-pipeline");
const { previewChatLocation, trackPreviewLocation } = await import("./preview-chat-location");

test("Preview maps body elements to original lines after YAML front matter", () => {
  const source = "---\r\ncreated: 2026-12-27 14:33\r\ntags: []\r\n---\r\n\r\n# Title\r\n\r\nBody";
  const article = document.querySelector("article")!;
  article.innerHTML = renderToStaticMarkup(renderMarkdown(source).element);
  const locate = previewChatLocation(article, source);
  assert.equal(locate(article.firstElementChild!.firstChild!, 0).lineNumber, "6");
  assert.equal(locate(article.querySelector("p")!.firstChild!, 0).lineNumber, "8");
});

test("Preview maps repeated text, lists, tables and code to source lines", () => {
  const source = [
    "# Title",
    "",
    "same",
    "",
    "[link]: /target",
    "",
    "same",
    "",
    "- first",
    "- second",
    "",
    "~~~",
    "one",
    "two",
    "~~~",
    "",
    "| Name |",
    "| --- |",
    "| Sample |",
  ].join("\r\n");
  const article = document.querySelector("article")!;
  article.innerHTML = renderToStaticMarkup(renderMarkdown(source).element);
  const locate = previewChatLocation(article, source);
  for (const [selector, offset, line] of [
    ["p:nth-of-type(2)", 0, 7],
    ["li:last-child", 2, 10],
    ["code", 5, 14],
    ["td", 3, 19],
  ] as const) {
    const text = article.querySelector(selector)!.firstChild!;
    assert.deepEqual(locate(text, offset), {
      lineNumber: String(line),
      lineText: source.split("\r\n")[line - 1],
    });
  }
});

test("text and line breaks inside a PDF do not shift the Markdown line", () => {
  const source = "Before ![pages](spec.pdf) after\nsecond";
  const article = document.querySelector("article")!;
  article.innerHTML =
    '<p>Before <span class="media-embed">page 1<br>line\nbreak</span><em> after</em>\nsecond</p>';
  const locate = previewChatLocation(article, source);
  assert.equal(locate(article.querySelector("em")!.firstChild!, 1).lineNumber, "1");
  assert.equal(locate(article.querySelector("p")!.lastChild!, 3).lineNumber, "2");
});

test("Preview reports only selections inside the article and clears them on deselection", () => {
  const source = "# Title\n\nOne **bold** and two";
  const article = document.querySelector("article")!;
  article.innerHTML = renderToStaticMarkup(renderMarkdown(source).element);
  const updates: Record<string, string>[] = [];
  const dispose = trackPreviewLocation(article, source, (value) => updates.push(value));
  const selected = window.getSelection()!;
  selected.selectAllChildren(article.querySelector("strong")!);
  document.dispatchEvent(new window.Event("selectionchange"));
  assert.deepEqual(updates.at(-1), {
    selectionStartLine: "3",
    selectionEndLine: "3",
    selectedText: "bold",
  });
  selected.removeAllRanges();
  document.dispatchEvent(new window.Event("selectionchange"));
  assert.deepEqual(updates.at(-1), {});
  dispose();
  const count = updates.length;
  document.dispatchEvent(new window.Event("selectionchange"));
  assert.equal(updates.length, count);
});
