import assert from "node:assert/strict";
import { test } from "node:test";

import { isChatFileLink, parseChatFileLink } from "./chat-file-link-path";

test("project file links identify their path type before decoding", () => {
  const cases = [
    ["docs/notes.md", "docs/notes.md", false],
    ["./docs/notes.md", "./docs/notes.md", false],
    ["/work/agw/docs/notes.md", "/work/agw/docs/notes.md", true],
    ["C:/work/agw/docs/notes.md", "C:/work/agw/docs/notes.md", true],
    ["C:\\work\\agw\\docs\\notes.md", "C:\\work\\agw\\docs\\notes.md", true],
    ["~/work/agw/docs/notes.md", "~/work/agw/docs/notes.md", true],
    ["file:///work/agw/docs/notes.md", "/work/agw/docs/notes.md", true],
    ["file://localhost/work/agw/docs/notes.md", "/work/agw/docs/notes.md", true],
    ["file:///C:/work/agw/docs/notes.md", "C:/work/agw/docs/notes.md", true],
  ] as const;

  for (const [href, path, absolute] of cases) {
    assert.equal(isChatFileLink(href), true, href);
    assert.deepEqual(parseChatFileLink(href), { path, absolute }, href);
  }
});

test("queries, fragments and line and column numbers are removed before decoding", () => {
  assert.equal(isChatFileLink("notes.md:12:4"), true);
  assert.deepEqual(parseChatFileLink("notes.md:12:4"), { path: "notes.md", absolute: false });
  assert.equal(isChatFileLink("./README:12"), true);
  assert.deepEqual(parseChatFileLink("./README:12"), { path: "./README", absolute: false });
  assert.deepEqual(
    parseChatFileLink("./工作区/会议%20记录%23%3F%3A42.md:12:4?view=source#section"),
    { path: "./工作区/会议 记录#?:42.md", absolute: false },
  );
  assert.deepEqual(parseChatFileLink("file:///work/notes%2523:12#section"), {
    path: "/work/notes%23",
    absolute: true,
  });
  assert.deepEqual(parseChatFileLink("file:///work/%2e%2e/notes.md"), {
    path: "/work/../notes.md",
    absolute: true,
  });
});

test("extensionless files in the project root accept line and column numbers", () => {
  for (const [href, path] of [
    ["Makefile:12", "Makefile"],
    ["Dockerfile:5:2#section", "Dockerfile"],
    ["LICENSE:3?view=source", "LICENSE"],
    ["configure:8", "configure"],
  ]) {
    assert.equal(isChatFileLink(href), true, href);
    assert.deepEqual(parseChatFileLink(href), { path, absolute: false }, href);
  }
});

test("web links, standalone fragments and other schemes have no workspace action", () => {
  for (const href of [
    "",
    "#notes",
    "?view=source",
    "https://example.com/a",
    "http://example.com",
    "mailto:a@example.com",
    "tel:12345",
    "vscode://file/work/notes.md:12",
    "custom:notes.md:12",
    "data:text/plain,a",
  ]) {
    assert.equal(isChatFileLink(href), false, href);
  }
});

test("malformed paths and non-local file URIs fail before requesting resolution", () => {
  for (const href of [
    "file://other-host/a.md",
    "file://localhost:9/a.md",
    "file://C:/a.md",
    "file:notes.md",
    "notes%ZZ.md",
    "notes%C0%AF.md",
    "notes%2fhidden.md",
    "notes%5Chidden.md",
    "notes\u0000.md",
    "notes%09.md",
    "file:///work/%2f/../notes.md",
  ]) {
    assert.throws(() => parseChatFileLink(href), /Invalid file link/u, href);
  }
});

test("malformed path encoding preserves the decoder error", () => {
  assert.throws(
    () => parseChatFileLink("notes%ZZ.md"),
    (error) =>
      error instanceof Error &&
      error.message === "Invalid file link." &&
      error.cause instanceof URIError,
  );
});
