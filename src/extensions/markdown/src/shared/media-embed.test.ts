import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { test, type TestContext } from "node:test";
import { JSDOM } from "jsdom";

import { connectTestHost } from "../test-host";
import { applyMediaSettings } from "./text-editor-settings";
import { MediaEmbed } from "./media-embed";

const FILE = "agw-cloud://local/project/workspace/docs/guide.md";
const MIB = 1024 * 1024;

function setupDom(t: TestContext): void {
  const dom = new JSDOM("<!doctype html><body></body>", {
    url: "https://extension.test/preview.html",
  });
  const previous = {
    document: globalThis.document,
  };
  Object.assign(globalThis, { document: dom.window.document });
  t.after(() => {
    Object.assign(globalThis, previous);
    dom.window.close();
  });
}

function applySettings(loadExternalImages: boolean): void {
  applyMediaSettings({ schemaVersion: 3, documentFontSize: null, loadExternalImages });
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for media rendering");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("a local image creates a Blob URL and releases it when its source changes", async (t) => {
  setupDom(t);
  applySettings(true);
  const calls: string[] = [];
  const host = connectTestHost(async (method, params) => {
    calls.push(method);
    assert.equal(method, "fs.readFile");
    assert.equal(
      (params as { uri: string }).uri,
      "agw-cloud://local/project/workspace/images/logo.png",
    );
    return new Uint8Array([1, 2, 3]);
  });
  t.after(() => host.close());

  const embed = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "../images/logo.png",
    alt: "logo",
  });
  document.body.append(embed.dom);
  assert.deepEqual(calls, []);
  await until(() => calls.length === 1);
  await until(() => embed.element?.tagName === "IMG");
  assert.deepEqual(calls, ["fs.readFile"]);
  assert.equal(embed.element?.getAttribute("alt"), "logo");
  const old = embed.element!;
  const url = old.src;
  assert.ok(url);
  assert.ok(url.startsWith("blob:"));
  assert.ok(resolveObjectURL(url));

  embed.update({ api: host.api, fileUri: FILE, src: "data:image/gif;base64,AA==", alt: "dot" });
  old.dispatchEvent(new document.defaultView!.Event("error"));
  assert.equal(resolveObjectURL(url), undefined);
  assert.equal(embed.element?.getAttribute("src"), "data:image/gif;base64,AA==");
  embed.destroy();
});

test("audio and video stat boundaries prompt above 20 MiB and block above 100 MiB", async (t) => {
  setupDom(t);
  applySettings(true);
  let size = 20 * MIB;
  const host = connectTestHost(async (method) => {
    if (method === "fs.stat") return { type: "file", size, modifiedTime: null };
    assert.equal(method, "fs.readFile");
    return new Uint8Array([1, 2, 3]);
  });
  t.after(() => host.close());

  const exact = new MediaEmbed({ api: host.api, fileUri: FILE, src: "./demo.mp4#t=10" });
  document.body.append(exact.dom);
  await until(() => exact.element?.tagName === "VIDEO");
  assert.equal(exact.element?.getAttribute("preload"), "metadata");
  assert.equal(exact.element?.getAttribute("controlslist"), "nodownload");
  assert.match(exact.element?.getAttribute("src") ?? "", /#t=10$/u);
  exact.destroy();

  size = 20 * MIB + 1;
  const large = new MediaEmbed({ api: host.api, fileUri: FILE, src: "./demo.mp4" });
  document.body.append(large.dom);
  await until(() => !!large.dom.querySelector("button"));
  assert.match(large.dom.querySelector("button")!.textContent!, /^Load video \(20 MB\)$/u);
  assert.equal(large.element, null);
  size = 100 * MIB;
  large.update({ api: host.api, fileUri: FILE, src: "./at-limit.mp4" });
  await until(() => !!large.dom.querySelector("button"));
  assert.match(large.dom.querySelector("button")!.textContent!, /^Load video \(100 MB\)$/u);
  large.dom.querySelector("button")!.click();
  await until(() => large.element?.tagName === "VIDEO");
  size = 100 * MIB + 1;
  large.update({ api: host.api, fileUri: FILE, src: "./large.mp4" });
  await until(() => large.dom.textContent?.includes("This file is larger than 100 MiB.") === true);
  assert.equal(large.dom.querySelector("button"), null);
  large.destroy();
});

test("destroying an embed aborts an active file read before creating a Blob URL", async (t) => {
  setupDom(t);
  applySettings(true);
  let reads = 0;
  const host = connectTestHost(async (method, _params, signal) => {
    assert.equal(method, "fs.readFile");
    reads += 1;
    await new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  t.after(() => host.close());
  const embed = new MediaEmbed({ api: host.api, fileUri: FILE, src: "./logo.png" });
  document.body.append(embed.dom);
  await until(() => reads === 1);
  embed.destroy();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(embed.element, null);
});

test("blocked HTTP media opens through the extension UI API", async (t) => {
  setupDom(t);
  applySettings(false);
  const opened: string[] = [];
  const host = connectTestHost(async (method, params) => {
    assert.equal(method, "ui.openExternal");
    opened.push((params as { url: string }).url);
  });
  t.after(() => host.close());

  const embed = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "http://example.com/logo.png",
  });
  document.body.append(embed.dom);
  assert.match(embed.dom.textContent ?? "", /Only HTTPS images can be loaded/u);
  embed.dom
    .querySelector("button")!
    .dispatchEvent(new document.defaultView!.MouseEvent("click", { bubbles: true }));
  await until(() => opened.length === 1);
  assert.deepEqual(opened, ["http://example.com/logo.png"]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  embed.destroy();
});

test("external image settings control automatic loading and HTTPS response type selects the element", async (t) => {
  setupDom(t);
  applySettings(false);
  let requests = 0;
  let status = 200;
  let contentType = "audio/mpeg";
  const host = connectTestHost(async (method) => {
    assert.equal(method, "http.request");
    requests += 1;
    return {
      status,
      headers: { "content-type": contentType },
      body: new Uint8Array([1, 2, 3]),
    };
  });
  t.after(() => host.close());

  const manual = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "https://example.com/audio.png",
  });
  document.body.append(manual.dom);
  assert.equal(requests, 0);
  assert.match(manual.dom.textContent ?? "", /Load image from example\.com/u);
  manual.dom
    .querySelector("button")!
    .dispatchEvent(new document.defaultView!.MouseEvent("click", { bubbles: true }));
  await until(() => manual.element?.tagName === "AUDIO");
  assert.equal(manual.dom.dataset.mediaType, "audio");
  assert.equal(requests, 1);
  assert.equal(manual.element?.hasAttribute("controls"), true);
  assert.equal(manual.element?.getAttribute("controlslist"), "nodownload");
  manual.element!.dispatchEvent(new document.defaultView!.Event("error"));
  assert.match(manual.dom.textContent!, /This format isn't supported/u);
  assert.equal(manual.dom.querySelector("button")?.textContent, "Open in browser");
  manual.destroy();

  status = 404;
  const missing = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "https://example.com/missing.png",
  });
  document.body.append(missing.dom);
  missing.dom
    .querySelector("button")!
    .dispatchEvent(new document.defaultView!.MouseEvent("click", { bubbles: true }));
  await until(
    () => missing.dom.querySelector<HTMLElement>(".image-placeholder")?.title === "HTTP 404",
  );
  assert.equal(missing.dom.querySelector("button")?.textContent, "Open in browser");
  missing.destroy();

  status = 200;
  contentType = "text/html";
  const unsupported = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "https://example.com/page.png",
  });
  document.body.append(unsupported.dom);
  unsupported.dom
    .querySelector("button")!
    .dispatchEvent(new document.defaultView!.MouseEvent("click", { bubbles: true }));
  await until(
    () =>
      unsupported.dom.querySelector<HTMLElement>(".image-placeholder")?.title ===
      "The address isn't an image, audio, video or PDF file.",
  );
  unsupported.destroy();

  applySettings(true);
  contentType = "audio/mpeg";
  const automatic = new MediaEmbed({
    api: host.api,
    fileUri: FILE,
    src: "https://example.com/photo.png",
  });
  document.body.append(automatic.dom);
  await until(() => requests === 4);
  automatic.destroy();
});
