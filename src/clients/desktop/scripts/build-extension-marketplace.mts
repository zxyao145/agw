import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ZipFile } from "yazl";

import { readExtensionDirectory } from "../src/main/extensions/extension-catalog";
import {
  MARKETPLACE_TARGETS,
  marketplaceDownloadUrl,
  marketplaceIndexSchema,
  type MarketplaceRelease,
} from "../src/shared/extension-marketplace";
import { publishMarketplace } from "./extension-marketplace-publication.mjs";

export async function buildMarketplace(
  sources: string,
  output: string,
  names: string[],
  r2Domain?: string,
  previous: string[] = [],
) {
  await mkdir(output, { recursive: true });
  const existing = await readdir(output);
  if (existing.includes("marketplace") || existing.includes("index.json"))
    previous = [output, ...previous];
  const staging = await mkdtemp(join(output, ".staging-"));
  const extensions: MarketplaceRelease[] = [];
  const packages: { release: MarketplaceRelease; archive: string }[] = [];
  try {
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
        if (entry.validation !== "valid")
          throw new Error(`${slug}: ${JSON.stringify(entry.errors)}`);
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
      const archive = join(staging, `${slug}.zip`);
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
      extensions.push(release);
      packages.push({ release, archive });
    }
    const index = marketplaceIndexSchema.parse({ schemaVersion: 1, extensions, r2Domain });
    await publishMarketplace(
      output,
      packages.map(({ archive }, i) => ({ archive, release: index.extensions[i] })),
      previous,
      index.r2Domain,
    );
    const releaseBase = index.r2Domain
      ? `https://${index.r2Domain}/extensions/`
      : "https://github.com/zxyao145/agw/releases/download/extension-marketplace/";
    const notes = [
      "Install Desktop extensions in **Settings → Extensions → Marketplace**.",
      "Administrators of a single Standalone Server can install and enable extensions from **Server extensions → Marketplace**. For manual deployment, stop all participating Hosts, extract each ZIP under `Extensions:Directory`, restart the Hosts and enable the extension.",
      ...index.extensions.map((item) => {
        const target = MARKETPLACE_TARGETS[item.targets];
        const url = marketplaceDownloadUrl(item, releaseBase);
        return `- [${item.displayName} ${item.version}](${url}) · ${target} · SHA-256 \`${item.sha256}\``;
      }),
    ];
    await writeFile(join(output, "README.md"), notes.join("\n\n") + "\n");
    await writeFile(join(output, "index.json"), JSON.stringify(index, null, 2) + "\n");
    return index;
  } finally {
    await rm(staging, { recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sources = resolve(import.meta.dirname, "../../../extensions");
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "r2-domain": { type: "string" }, previous: { type: "string", multiple: true } },
  });
  const [output, ...names] = positionals;
  if (!output) throw new Error("An output directory is required.");
  const selected = names.length
    ? names
    : (await readdir(sources, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .sort();
  const index = await buildMarketplace(
    sources,
    output,
    selected,
    values["r2-domain"],
    values.previous,
  );
  execFileSync(
    "dotnet",
    ["run", "--file", join(sources, "verify-marketplace.cs"), "--", resolve(output)],
    { stdio: "inherit" },
  );
  console.log(`Packaged ${index.extensions.length} marketplace extensions in ${output}.`);
}
