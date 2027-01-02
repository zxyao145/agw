import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import { once } from "node:events";
import test from "node:test";

import { buildMarketplace } from "../../src/clients/desktop/scripts/build-extension-marketplace.mjs";
import { restoreMarketplace } from "../../src/clients/desktop/scripts/extension-marketplace-publication.mjs";

const id = "019a3c78-3400-70a0-8000-92e2e6c877bd";

test("publication preserves releases, validates archives, and restores a static mirror", async () => {
  const cache = join(import.meta.dirname, "../.cache");
  await mkdir(cache, { recursive: true });
  const directory = await mkdtemp(join(cache, "marketplace-test-"));
  const sources = join(directory, "sources");
  const dist = join(sources, "example", "dist");
  const output = join(directory, "output");
  const restored = join(directory, "restored");
  const next = join(directory, "next");
  await mkdir(dist, { recursive: true });
  async function source(version: string, content: string) {
    const manifest = JSON.stringify(
      {
        manifestVersion: 2,
        id,
        name: "example",
        displayName: "Example",
        description: "Example extension",
        author: "Agw",
        version,
        targets: 1,
      },
      null,
      2,
    );
    await writeFile(join(dist, "manifest.json"), manifest);
    await writeFile(join(dist, "content.txt"), content);
    return createHash("sha256").update(manifest).digest("hex");
  }
  async function json(path: string) {
    return JSON.parse(await readFile(path, "utf8"));
  }
  const server = createServer(async (request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    const relative = path.startsWith("/mirror/") ? path.slice("/mirror/".length) : "";
    if (
      !/^(?:marketplace\/v1\/(?:index\.json|catalog\.json|versions\/[a-f0-9-]+\.json)|extensions\/(?:index\.json|[a-z0-9-]+\.zip))$/u.test(
        relative,
      )
    ) {
      response.writeHead(404).end();
      return;
    }
    const file = relative.startsWith("extensions/")
      ? join(output, basename(relative))
      : join(output, relative);
    await stat(file);
    createReadStream(file).pipe(response);
  });
  try {
    const firstHash = await source("1.0.0", "first");
    const first = await buildMarketplace(sources, output, ["example"]);
    for (const name of ["index", "catalog", "versions"]) {
      const schema = await json(join(output, "marketplace", "v1", "schemas", `${name}.json`));
      assert.equal(schema.type, "object");
      assert.ok(schema.required.length > 0);
    }
    const firstArchive = `example-${first.extensions[0].sha256}.zip`;
    const firstBytes = await readFile(join(output, firstArchive));
    await buildMarketplace(sources, output, ["example"]);
    const legacyZip = join(directory, "alternate.zip");
    execFileSync("zip", [
      "-q",
      "-j",
      legacyZip,
      join(dist, "manifest.json"),
      join(dist, "content.txt"),
    ]);
    const alternate = await readFile(legacyZip);
    const alternateHash = createHash("sha256").update(alternate).digest("hex");
    const alternateHistory = join(directory, "alternate-history");
    await mkdir(alternateHistory);
    const alternateIndex = structuredClone(first);
    alternateIndex.extensions[0].sha256 = alternateHash;
    alternateIndex.extensions[0].size = alternate.length;
    await writeFile(join(alternateHistory, `example-${alternateHash}.zip`), alternate);
    await writeFile(join(alternateHistory, "index.json"), JSON.stringify(alternateIndex));
    const reused = await buildMarketplace(
      sources,
      join(directory, "reused"),
      ["example"],
      undefined,
      [alternateHistory],
    );
    assert.equal(reused.extensions[0].sha256, alternateHash);
    await source("1.1.0", "second");
    const second = await buildMarketplace(sources, output, ["example"]);
    const historyPath = join(output, "marketplace", "v1", "versions", `${id}.json`);
    const history = await json(historyPath);
    assert.deepEqual(
      history.versions.map((item: { version: string }) => item.version),
      ["1.1.0", "1.0.0"],
    );
    assert.equal(history.versions[1].releaseHash, firstHash);
    assert.equal(history.versions[1].sha256, first.extensions[0].sha256);
    assert.equal(history.versions[0].sha256, second.extensions[0].sha256);
    assert.deepEqual(await readFile(join(output, firstArchive)), firstBytes);
    const before = await readFile(historyPath);
    await source("1.1.0", "changed");
    await assert.rejects(buildMarketplace(sources, output, ["example"]), /immutable/u);
    assert.deepEqual(await readFile(historyPath), before);

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert(address && typeof address !== "string");
    await restoreMarketplace(`http://127.0.0.1:${address.port}/mirror/`, restored);
    await source("2.0.0", "third");
    await buildMarketplace(sources, next, ["example"], undefined, [restored]);
    const nextHistory = await json(join(next, "marketplace", "v1", "versions", `${id}.json`));
    assert.deepEqual(
      nextHistory.versions.map((item: { version: string }) => item.version),
      ["2.0.0", "1.1.0", "1.0.0"],
    );
    assert.deepEqual(await readFile(join(next, firstArchive)), firstBytes);

    const legacy = join(directory, "legacy");
    await mkdir(legacy);
    await copyFile(join(output, "index.json"), join(legacy, "index.json"));
    const secondArchive = `example-${second.extensions[0].sha256}.zip`;
    await copyFile(join(output, secondArchive), join(legacy, secondArchive));
    const migrated = join(directory, "migrated");
    await buildMarketplace(sources, migrated, ["example"], undefined, [legacy]);
    const migratedHistory = await json(
      join(migrated, "marketplace", "v1", "versions", `${id}.json`),
    );
    assert.deepEqual(
      migratedHistory.versions.map((item: { version: string }) => item.version),
      ["2.0.0", "1.1.0"],
    );
  } finally {
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    await rm(directory, { recursive: true });
  }
});
