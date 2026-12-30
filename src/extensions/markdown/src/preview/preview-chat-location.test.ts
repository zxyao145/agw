import assert from "node:assert/strict";
import { test } from "node:test";

import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

const { window } = new JSDOM("<!doctype html><article></article>");
Object.assign(globalThis, { window, document: window.document, DOMParser: window.DOMParser });
const { renderMarkdown } = await import("./markdown-pipeline");
const { previewChatLocation, trackPreviewLocation } = await import("./preview-chat-location");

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
