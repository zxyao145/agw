import assert from "node:assert/strict";
import test from "node:test";
import { highlightLines, languageForPath } from "./highlight";

function classNames(
  nodes: readonly { type: string; properties?: { className?: string[] }; children?: unknown[] }[],
): string[] {
  return nodes.flatMap((node) => [
    ...(node.properties?.className ?? []),
    ...classNames((node.children ?? []) as typeof nodes),
  ]);
}

test("LanguageForPath_KnownExtensionsAndSpecialNames_UsesRegisteredLanguages", () => {
  assert.equal(languageForPath("src/app.tsx"), "tsx");
  assert.equal(languageForPath("Dockerfile"), "dockerfile");
  assert.equal(languageForPath("Makefile"), "makefile");
  assert.equal(languageForPath("notes.unknown-extension"), null);
});

test("HighlightLines_BlockCommentAcrossLines_PreservesElementAncestors", () => {
  const lines = highlightLines("/* first\nsecond */", "example.ts");

  assert.ok(lines);
  assert.equal(lines.length, 2);
  assert.ok(classNames(lines[0] as never).includes("hljs-comment"));
  assert.ok(classNames(lines[1] as never).includes("hljs-comment"));
});

test("HighlightLines_ContentOver512KiB_ReturnsNull", () => {
  assert.equal(highlightLines("x".repeat(512 * 1024 + 1), "example.ts"), null);
});

test("HighlightLines_MultilineString_PreservesStringClassesOnEachLine", () => {
  const lines = highlightLines("const label = `first\nsecond`;", "example.ts");

  assert.ok(lines);
  assert.equal(lines.length, 2);
  assert.ok(classNames(lines[0] as never).includes("hljs-string"));
  assert.ok(classNames(lines[1] as never).includes("hljs-string"));
});

test("HighlightLines_UnknownExtension_ReturnsNull", () => {
  assert.equal(highlightLines("plain", "README"), null);
});

test("LanguageForPath_PlainText_NeedsNoSourceForHighlighting", () => {
  for (const path of ["file.txt", "file.TEXT", "file.plaintext"]) {
    assert.equal(languageForPath(path), null);
  }
});
