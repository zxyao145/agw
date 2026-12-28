import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import test from "node:test";

import { ZipFile } from "yazl";

import { downloadDesktopUpdate, serveMacUpdate } from "./update-download";

test("serveMacUpdate streams the verified ZIP only for the current update", async (t) => {
  await mkdir(".scratch", { recursive: true });
  const directory = await mkdtemp(".scratch/desktop-update-");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "update.zip");
  const zip = new ZipFile();
  zip.addFile("assets/agw-logo.icns", "Agw Desktop.app/Contents/Resources/agw-logo.icns");
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(archive));
  const bytes = await readFile(archive);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  let url = "";
  await serveMacUpdate(archive, bytes.length, "0.2.1", async (feed) => {
    assert.equal(new URL(feed).hostname, "127.0.0.1");
    assert.equal((await fetch(new URL("/", feed))).status, 404);
    const release = await (await fetch(feed)).json();
    assert.equal(release.version, "0.2.1");
    assert.equal(release.url, `${feed}/update.zip`);
    url = release.url;
    const asset = { name: "update.zip", url, size: bytes.length, digest };
    const destination = join(directory, "download.zip");
    const progress: number[] = [];
    await downloadDesktopUpdate(fetch, asset, destination, (percent) => progress.push(percent));
    assert.deepEqual(await readFile(destination), bytes);
    assert.equal(progress.at(-1), 100);
    assert.ok(progress.every((value, index) => value > (progress[index - 1] ?? 0)));
    for (const [key, invalid] of [
      ["oversized", { size: asset.size - 1 }],
      ["truncated", { size: asset.size + 1 }],
      ["corrupt", { digest: `sha256:${"0".repeat(64)}` }],
    ] as const) {
      await assert.rejects(
        downloadDesktopUpdate(fetch, { ...asset, ...invalid }, join(directory, key), () => {}),
        /exceeds|verification/u,
      );
    }
  });
  await assert.rejects(fetch(url));
});
