import assert from "node:assert/strict";
import test from "node:test";

import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { renderMarkdown } from "./markdown-pipeline";
import { previewChatLocation } from "./preview-chat-location";

function render(source: string): Document {
  const html = renderToStaticMarkup(renderMarkdown(source).element);
  return new JSDOM(html).window.document;
}

test("Preview shows callout aliases, rich titles, nested tasks and the default fold state", () => {
  const document = render("> [!tip]- **Quick** note\n> - [x] ready\n> - [ ] next");
  const details = document.querySelector<HTMLDetailsElement>("details.callout");
  assert.ok(details);
  assert.equal(details.open, false);
  assert.equal(details.dataset.calloutKind, "tip");
  assert.equal(details.dataset.calloutColor, "green");
  assert.equal(details.querySelector(".callout-title")?.textContent, "Quick note");
  assert.ok(details.querySelector(".callout-summary .callout-fold"));
  assert.equal(details.querySelectorAll(".callout-content input[type=checkbox]").length, 2);
  assert.equal(
    (details.querySelectorAll("input[type=checkbox]")[0] as HTMLInputElement).checked,
    true,
  );
});

test("expanded callouts use details and callouts without body blocks use a div", () => {
  const expanded = render("> [!warning]+ Review\n> body").querySelector<HTMLDetailsElement>(
    "details.callout",
  );
  assert.ok(expanded);
  assert.equal(expanded.open, true);

  const empty = render("> [!warning]-").querySelector(".callout");
  assert.equal(empty?.tagName, "DIV");
  assert.equal(empty?.querySelector(".callout-title")?.textContent, "Warning");
  assert.equal(empty?.querySelector(".callout-fold"), null);
});

test("a user's details state survives rendering the same file again", async () => {
  const testGlobals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = {
    window: testGlobals.window,
    document: testGlobals.document,
    HTMLElement: testGlobals.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: testGlobals.IS_REACT_ACT_ENVIRONMENT,
  };
  const dom = new JSDOM("<!doctype html><div></div>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.window.document.querySelector("div")!;
  const root = createRoot(container);
  const source = "> [!tip]- Collapsed\n> body";
  try {
    await act(async () => root.render(renderMarkdown(source).element));
    const details = container.querySelector<HTMLDetailsElement>("details.callout")!;
    details.open = true;
    await act(async () => root.render(renderMarkdown(source).element));
    assert.equal(container.querySelector("details.callout"), details);
    assert.equal(details.open, true);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous);
  }
});

test("Preview Chat line numbers start Callout bodies after their header lines", () => {
  for (const [source, text, expected] of [
    ["> [!note] Heading\n> body", "body", 2],
    ["> [!note]\n> > [!tip]\n> > inner", "inner", 3],
  ] as const) {
    const document = new JSDOM(
      `<article>${renderToStaticMarkup(renderMarkdown(source).element)}</article>`,
    ).window.document;
    const article = document.querySelector<HTMLElement>("article")!;
    const textNode = article.querySelector(".callout-content p")?.firstChild;
    assert.ok(textNode);
    assert.equal(textNode.textContent, text);
    const location = previewChatLocation(article, source)(textNode, 0);
    assert.equal(location.lineNumber, String(expected), source);
  }
});

test("invalid alert headers remain blockquotes", () => {
  const document = render("> [!NOTE]text\n> body");
  assert.equal(document.querySelector("blockquote")?.textContent, "[!NOTE]text\nbody");
  assert.equal(document.querySelector(".callout"), null);
});
