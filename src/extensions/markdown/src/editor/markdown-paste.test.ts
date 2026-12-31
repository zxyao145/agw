import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { connectTestHost } from "../test-host";
import { openMarkdown } from "./test-editor";
import { insertImageFiles } from "./markdown-paste";
import { writeMarkdown } from "./markdown-writer";

const ROOT = "agw-cloud://local/project/workspace/";
const icon = await readFile(new URL("../../public/icon.svg", import.meta.url));
const image = new File([icon], "diagram.svg", { type: "image/svg+xml" });

async function setup(t: TestContext, text: string) {
  const scratch = join(import.meta.dirname, "../../.scratch");
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, "paste-"));
  const host = connectTestHost(async (method, params) => {
    assert.equal(method, "fs.writeFile");
    const { uri, data, createParents, overwrite } = params as {
      uri: string;
      data: Uint8Array;
      createParents: boolean;
      overwrite: boolean;
    };
    assert.ok(uri.startsWith(ROOT));
    const path = join(directory, decodeURIComponent(uri.slice(ROOT.length)));
    if (createParents) await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data, { flag: overwrite ? "w" : "wx" });
  });
  const { editor, baseline } = openMarkdown(text);
  t.after(async () => {
    editor.destroy();
    host.close();
    await rm(directory, { recursive: true });
  });
  const options = { api: host.api, fileUri: () => ROOT + "notes/guide.md" };
  const paste = (...files: File[]) => insertImageFiles(editor, options, files);
  const markdown = () => writeMarkdown(baseline, editor.state.doc)?.text ?? text;
  return { directory, editor, options, paste, markdown };
}

test("pasting images writes their bytes beside the document and replaces the selection with relative links", async (t) => {
  const { directory, editor, options, paste, markdown } = await setup(t, "A selection.\n");
  options.fileUri = () => ROOT + "notes/guide%20%23.v2.markdown";
  editor.commands.setTextSelection({ from: 3, to: 12 });
  await paste(image, new File([icon], "图 1", { type: "image/svg+xml" }));
  const base = "./assets/guide%20%23.v2/";
  assert.equal(markdown(), `A ![](${base}diagram.svg)![](${base}%E5%9B%BE%201.svg).\n`);
  for (const name of ["diagram.svg", "图 1.svg"]) {
    assert.deepEqual(await readFile(join(directory, "notes/assets/guide #.v2", name)), icon);
  }
});

test("pasting audio, video and PDF files writes media beside the document", async (t) => {
  const { directory, editor, paste, markdown } = await setup(t, "Media.\n");
  editor.commands.setTextSelection(6);
  const files = [
    new File(["audio"], "call.m4a", { type: "audio/mp4" }),
    new File(["video"], "demo.mp4", { type: "video/mp4" }),
    new File(["pdf"], "spec.pdf", { type: "application/pdf" }),
  ];
  await paste(...files);
  assert.equal(
    markdown(),
    "Media![](./assets/guide/call.m4a)![](./assets/guide/demo.mp4)![](./assets/guide/spec.pdf).\n",
  );
  for (const file of files) {
    assert.deepEqual(
      [...(await readFile(join(directory, "notes/assets/guide", file.name)))],
      [...new Uint8Array(await file.arrayBuffer())],
    );
  }
});

test("dropping images uses the drop position and the same assets directory as paste", async (t) => {
  const { directory, editor, options, markdown } = await setup(t, "Keep this.\n\nHere.\n");
  editor.commands.setTextSelection({ from: 1, to: 5 });
  const files = [image, new File([icon], "图 2.svg", { type: "image/svg+xml" })];
  await insertImageFiles(editor, options, files, 17);
  const base = "./assets/guide/";
  assert.equal(
    markdown(),
    `Keep this.\n\nHere![](${base}diagram.svg)![](${base}%E5%9B%BE%202.svg).\n`,
  );
  for (const file of files) {
    assert.deepEqual(await readFile(join(directory, "notes/assets/guide", file.name)), icon);
  }
  assert.equal(editor.state.selection.head, 19);
});

test("dropping at the end of an empty document inserts into its empty paragraph", async (t) => {
  const { editor, options, markdown } = await setup(t, "");
  await insertImageFiles(editor, options, [image], editor.state.doc.content.size);
  assert.equal(markdown(), "![](./assets/guide/diagram.svg)");
});

test("a duplicate name keeps the existing image and writes the new image under a distinct name", async (t) => {
  const { directory, editor, paste, markdown } = await setup(t, "Here\n");
  editor.commands.setTextSelection(5);
  const assets = join(directory, "notes/assets/guide");
  await mkdir(assets, { recursive: true });
  await writeFile(join(assets, image.name), "original");
  await paste(image);
  const match = /^Here!\[\]\(\.\/assets\/guide\/(diagram-[\da-f]+\.svg)\)\n$/u.exec(markdown());
  assert.ok(match);
  assert.equal(await readFile(join(assets, image.name), "utf8"), "original");
  assert.deepEqual(await readFile(join(assets, match[1])), icon);
});

test("a pending paste keeps later typing and cannot insert into a different document", async (t) => {
  const { editor, options, paste, markdown } = await setup(t, "A word.\n");
  editor.commands.setTextSelection({ from: 3, to: 7 });
  const pending = paste(image);
  editor.commands.insertContent("change");
  await pending;
  assert.equal(markdown(), "A ![](./assets/guide/diagram.svg)change.\n");
  const next = paste(image);
  options.fileUri = () => ROOT + "other.md";
  await next;
  assert.equal(markdown(), "A ![](./assets/guide/diagram.svg)change.\n");
});

test("a failed write leaves the selection intact and non-images and code blocks skip image paste", async (t) => {
  const { directory, editor, paste, markdown } = await setup(t, "Keep\n\n~~~\ncode\n~~~\n");
  editor.commands.setTextSelection(8);
  assert.equal(paste(image), null);
  editor.commands.setTextSelection({ from: 1, to: 5 });
  assert.equal(paste(new File(["text"], "note.txt", { type: "text/plain" })), null);
  await writeFile(join(directory, "notes"), "blocked");
  await assert.rejects(paste(image)!);
  assert.equal(markdown(), "Keep\n\n~~~\ncode\n~~~\n");
  assert.equal(editor.state.selection.to, 5);
});
