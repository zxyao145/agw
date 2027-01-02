import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ZipFile } from "yazl";

import { readExtensionDirectory } from "../src/main/extensions/extension-catalog";
import {
  MARKETPLACE_TARGETS,
  marketplaceArchiveName,
  marketplaceDownloadUrl,
  marketplaceIndexSchema,
  type MarketplaceRelease,
} from "../src/shared/extension-marketplace";

export async function buildMarketplace(
  sources: string,
  output: string,
  names: string[],
  r2Domain?: string,
) {
  await mkdir(output, { recursive: true });
  const extensions: MarketplaceRelease[] = [];
  for (const slug of names) {
    const root = join(sources, slug, "dist");
    const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
    const targets = manifest.manifestVersion === 1 ? 2 : manifest.targets;
    if (targets & 2) {
      const entry = await readExtensionDirectory(
        root,
        manifest.desktop?.minHostVersion ?? manifest.minAppVersion ?? "0.1.0",
        null,
      );
      if (entry.validation !== "valid") throw new Error(`${slug}: ${JSON.stringify(entry.errors)}`);
    }
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const files = [];
    for (const item of entries) {
      if (item.isDirectory()) continue;
      if (!item.isFile()) throw new Error(`${slug}: unsupported package entry ${item.name}.`);
      const path = join(item.parentPath, item.name);
      files.push(relative(root, path).split(sep).join("/"));
    }
    const zip = new ZipFile();
    for (const name of files.sort()) {
      zip.addFile(join(root, name), name, { mtime: new Date("2000-01-01T00:00:00Z") });
    }
    zip.end();
    const archive = join(output, `${slug}.zip`);
    await pipeline(zip.outputStream, createWriteStream(archive));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const release = {
      id: manifest.id,
      slug,
      displayName: manifest.displayName ?? manifest.name,
      version: manifest.version,
      description: manifest.description ?? "",
      author: manifest.author ?? "",
      targets,
      size: (await stat(archive)).size,
      sha256: hash.digest("hex"),
    };
    await rename(archive, join(output, marketplaceArchiveName(release)));
    extensions.push(release);
  }
  const index = marketplaceIndexSchema.parse({ schemaVersion: 1, extensions, r2Domain });
  const releaseBase = index.r2Domain
    ? `https://${index.r2Domain}/extensions/`
    : "https://github.com/zxyao145/agw/releases/download/extension-marketplace/";
  const notes = [
    "Install Desktop extensions in **Settings → Extensions → Marketplace**.",
    "For Server and combined extensions, stop all hosts, extract each ZIP into a separate folder under `Extensions:Directory` on every host, then restart and enable it in **Server extensions**. Desktop views sync from the Server.",
    ...index.extensions.map((item) => {
      const target = MARKETPLACE_TARGETS[item.targets];
      const url = marketplaceDownloadUrl(item, releaseBase);
      return `- [${item.displayName} ${item.version}](${url}) · ${target} · SHA-256 \`${item.sha256}\``;
    }),
  ];
  await writeFile(join(output, "README.md"), notes.join("\n\n") + "\n");
  await writeFile(join(output, "index.json"), JSON.stringify(index, null, 2) + "\n");
  const current = new Set(index.extensions.map(marketplaceArchiveName));
  for (const file of await readdir(output)) {
    if (/^[a-z0-9-]+-[a-f0-9]{64}\.zip$/u.test(file) && !current.has(file)) {
      await unlink(join(output, file));
    }
  }
  return index;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sources = resolve(import.meta.dirname, "../../../extensions");
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "r2-domain": { type: "string" } },
  });
  const [output, ...names] = positionals;
  if (!output) throw new Error("An output directory is required.");
  const selected = names.length
    ? names
    : (await readdir(sources, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
  const index = await buildMarketplace(sources, output, selected, values["r2-domain"]);
  execFileSync(
    "dotnet",
    ["run", "--file", join(sources, "verify-marketplace.cs"), "--", resolve(output)],
    { stdio: "inherit" },
  );
  console.log(`Packaged ${index.extensions.length} marketplace extensions in ${output}.`);
}
