import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyLink,
  classifyMedia,
  clipboardMediaName,
  resolveRelativeUri,
} from "./markdown-links";

const ROOT = "agw-cloud://server-1/project-1/workspace/";
const FILE = `${ROOT}docs/guide.md`;

test("resolveRelativeUri resolves against the file's directory and drops the query and fragment", () => {
  assert.equal(resolveRelativeUri(FILE, "notes.md"), `${ROOT}docs/notes.md`);
  assert.equal(resolveRelativeUri(FILE, "./sub/notes.md"), `${ROOT}docs/sub/notes.md`);
  assert.equal(resolveRelativeUri(FILE, "../images/logo.png"), `${ROOT}images/logo.png`);
  assert.equal(resolveRelativeUri(FILE, "logo.png?raw=1#top"), `${ROOT}docs/logo.png`);
  assert.equal(resolveRelativeUri(FILE, "my%20notes.md"), `${ROOT}docs/my%20notes.md`);
  assert.equal(resolveRelativeUri(FILE, "图片 1.png"), `${ROOT}docs/%E5%9B%BE%E7%89%87%201.png`);
  assert.equal(resolveRelativeUri(FILE, ".."), ROOT);
});

test("resolveRelativeUri keeps an additional directory as the root", () => {
  const file = "agw-cloud://server-1/project-1/dir-42/readme.md";
  assert.equal(
    resolveRelativeUri(file, "assets/a.png"),
    "agw-cloud://server-1/project-1/dir-42/assets/a.png",
  );
  assert.equal(resolveRelativeUri(file, "../workspace/a.png"), null);
});

test("resolveRelativeUri returns null for references that leave the root", () => {
  for (const reference of [
    "../../outside.md",
    "../../../outside.md",
    "%2e%2e/%2E%2e/outside.md",
    "/absolute.md",
    "//other-server/project-1/workspace/a.md",
    "..%2f..%2foutside.md",
    "..%5C..%5Coutside.md",
    "a\\..\\..\\outside.md",
  ]) {
    assert.equal(resolveRelativeUri(FILE, reference), null, reference);
  }
});

test("resolveRelativeUri returns null for references with a scheme", () => {
  assert.equal(resolveRelativeUri(FILE, "https://example.com/a.md"), null);
  assert.equal(resolveRelativeUri(FILE, `${ROOT}docs/a.md`), null);
});

test("resolveRelativeUri rejects a file URI that is not a cloud file", () => {
  assert.throws(() => resolveRelativeUri("file:///Users/me/a.md", "b.md"), /Not a cloud file URI/);
  assert.throws(
    () => resolveRelativeUri("agw-cloud://server-1/project-1", "b.md"),
    /Not a cloud file URI/,
  );
});

test("classifyLink returns decoded anchors", () => {
  assert.deepEqual(classifyLink(FILE, "#getting-started"), {
    kind: "anchor",
    id: "getting-started",
  });
  assert.deepEqual(classifyLink(FILE, "#%E4%B8%AD%E6%96%87-%E6%A0%87%E9%A2%98"), {
    kind: "anchor",
    id: "中文-标题",
  });
});

test("classifyLink opens relative files inside the root", () => {
  assert.deepEqual(classifyLink(FILE, "../readme.md"), { kind: "file", uri: `${ROOT}readme.md` });
  assert.deepEqual(classifyLink(FILE, "other.md#section"), {
    kind: "file",
    uri: `${ROOT}docs/other.md#section`,
  });
  assert.deepEqual(classifyLink(FILE, "./guide.md#section"), { kind: "anchor", id: "section" });
  assert.deepEqual(classifyLink(FILE, "../../outside.md"), { kind: "ignored" });
  assert.deepEqual(classifyLink(FILE, "//other-server/a.md"), { kind: "ignored" });
});

test("a heading stays separate from the file name, query and image source", () => {
  const heading = encodeURIComponent("中文-标题-1");
  const href = `../notes%231.md?raw=1#${heading}`;
  assert.deepEqual(classifyLink(FILE, href), {
    kind: "file",
    uri: `${ROOT}notes%231.md#${heading}`,
  });
  assert.deepEqual(classifyLink(FILE, `./guide.md#${heading}`), {
    kind: "anchor",
    id: "中文-标题-1",
  });
  assert.deepEqual(classifyLink(FILE, "../../outside.md#section"), { kind: "ignored" });
  assert.deepEqual(classifyLink(FILE, "b.MARKDOWN#section"), {
    kind: "file",
    uri: `${ROOT}docs/b.MARKDOWN#section`,
  });
  assert.deepEqual(classifyLink(FILE, "notes.txt#section"), {
    kind: "file",
    uri: `${ROOT}docs/notes.txt`,
  });
});

test("classifyLink sends only http and https links to the browser", () => {
  assert.deepEqual(classifyLink(FILE, "https://example.com/a?b=1#c"), {
    kind: "external",
    url: "https://example.com/a?b=1#c",
  });
  assert.deepEqual(classifyLink(FILE, "HTTP://example.com"), {
    kind: "external",
    url: "HTTP://example.com",
  });
  for (const href of [
    "mailto:someone@example.com",
    "ftp://example.com/file",
    "javascript:alert(1)",
    `${ROOT}docs/a.md`,
    "",
  ]) {
    assert.deepEqual(classifyLink(FILE, href), { kind: "ignored" }, href);
  }
});

test("classifyMedia recognizes the supported image, audio, video and PDF extensions", () => {
  const extensions = [
    ["png", "image"],
    ["jpg", "image"],
    ["jpeg", "image"],
    ["gif", "image"],
    ["svg", "image"],
    ["webp", "image"],
    ["avif", "image"],
    ["mp3", "audio"],
    ["m4a", "audio"],
    ["aac", "audio"],
    ["wav", "audio"],
    ["ogg", "audio"],
    ["oga", "audio"],
    ["opus", "audio"],
    ["flac", "audio"],
    ["mp4", "video"],
    ["m4v", "video"],
    ["webm", "video"],
    ["ogv", "video"],
    ["mov", "video"],
    ["pdf", "pdf"],
  ] as const;
  for (const [extension, type] of extensions) {
    assert.equal(classifyMedia(FILE, `./assets/a.${extension}`).type, type, extension);
  }
  assert.equal(classifyMedia(FILE, "./assets/a.MP4").type, "video");
  assert.equal(classifyMedia(FILE, "./assets/no-extension").type, "image");
  assert.equal(classifyMedia(FILE, "./assets/unknown.bin").type, "image");
  assert.equal(classifyMedia(FILE, "https://example.com/pdf").type, "image");
});

test("classifyMedia preserves media fragments and separates files from remote addresses", () => {
  assert.deepEqual(classifyMedia(FILE, "../docs/spec.pdf#page=3"), {
    type: "pdf",
    mimeType: "application/pdf",
    source: "file",
    address: `${ROOT}docs/spec.pdf`,
    fragment: "#page=3",
  });
  assert.deepEqual(classifyMedia(FILE, "https://example.com/demo.mp4?raw=1#t=10"), {
    type: "video",
    mimeType: "video/mp4",
    source: "remote",
    address: "https://example.com/demo.mp4?raw=1",
    fragment: "#t=10",
  });
  assert.equal(classifyMedia(FILE, "data:audio/mpeg;base64,AAAA").source, "data");
  assert.equal(classifyMedia(FILE, "data:application/pdf;base64,AAAA").reason, "data");
});

test("classifyMedia blocks insecure, unsupported and out-of-project addresses", () => {
  assert.equal(classifyMedia(FILE, "http://example.com/a.png").reason, "http");
  assert.equal(classifyMedia(FILE, "ftp://example.com/a.png").reason, "protocol");
  assert.equal(classifyMedia(FILE, "https://%/broken.pdf").reason, "protocol");
  assert.equal(classifyMedia(FILE, "https:example.com").source, "blocked");
  assert.equal(classifyMedia(FILE, "//example.com/a.png").reason, "protocol");
  assert.equal(classifyMedia(FILE, "../../outside/a.pdf").reason, "outside");
  assert.equal(classifyMedia(FILE, "").reason, "empty");
});

test("clipboardMediaName accepts the supported non-image media file types", () => {
  assert.equal(
    clipboardMediaName(new File(["video"], "demo.mp4", { type: "video/mp4" })),
    "demo.mp4",
  );
  assert.equal(
    clipboardMediaName(new File(["audio"], "call.m4a", { type: "audio/mp4" })),
    "call.m4a",
  );
  assert.equal(
    clipboardMediaName(new File(["pdf"], "spec.pdf", { type: "application/pdf" })),
    "spec.pdf",
  );
  assert.equal(clipboardMediaName(new File(["text"], "note.txt", { type: "text/plain" })), null);
});
