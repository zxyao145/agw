import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import semver from "semver";
import { openPromise } from "yauzl";
import { z } from "zod";

import { extensionIdSchema } from "../src/shared/extension-manifest";
import {
  marketplaceArchiveName,
  marketplaceIndexSchema,
  type MarketplaceRelease,
} from "../src/shared/extension-marketplace";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const version = z
  .string()
  .refine((value) => semver.valid(value) !== null)
  .describe("Semantic Versioning 2.0.0");
const target = z.literal([1, 2, 3]);
const slug = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
const url = z.string().min(1);
const metadata = z.strictObject({
  id: extensionIdSchema,
  slug,
  displayName: z.string().min(1).max(100),
  description: z.string().max(500),
  author: z.string().max(100),
  version,
  targets: target,
  types: z.array(z.string().min(1)),
});
const catalogEntry = metadata.extend({ versionsUrl: url });
const catalog = z.strictObject({ extensions: z.array(catalogEntry) });
const resourceIndex = z.strictObject({
  version: z.literal("1.0.0"),
  resources: z.tuple([
    z.strictObject({ "@type": z.literal("ExtensionCatalog/1.0.0"), "@id": url }),
  ]),
});
const releaseVersion = z.strictObject({
  version,
  sha256,
  releaseHash: sha256,
  size: z
    .number()
    .int()
    .positive()
    .max(256 * 1024 * 1024),
  packageUrl: url,
});
const versions = z.strictObject({
  id: extensionIdSchema,
  versions: z.array(releaseVersion).min(1),
});

const contribution = z.object({
  themes: z.array(z.unknown()).optional(),
  fileViewers: z.array(z.unknown()).optional(),
  sidebarViews: z.array(z.unknown()).optional(),
  mainViews: z.array(z.unknown()).optional(),
  commands: z.array(z.unknown()).optional(),
  ribbon: z.array(z.unknown()).optional(),
  explorerActions: z.array(z.unknown()).optional(),
  chat: z
    .object({
      composerActions: z.array(z.unknown()).optional(),
      messageActions: z.array(z.unknown()).optional(),
      conversationActions: z.array(z.unknown()).optional(),
    })
    .optional(),
});
const manifestSchema = z.object({
  manifestVersion: z.number(),
  id: extensionIdSchema,
  name: z.string(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  author: z.string().optional(),
  version,
  targets: target.optional(),
  contributes: contribution.optional(),
  desktop: z.object({ contributes: contribution.optional() }).optional(),
});

type Metadata = z.infer<typeof metadata>;
type ReleaseVersion = z.infer<typeof releaseVersion>;
type PublishedRelease = {
  metadata: Metadata;
  release: ReleaseVersion;
  archiveName: string;
  archivePath: string;
};
type Publication = Map<string, Map<string, PublishedRelease>>;

async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function readArchiveManifest(path: string) {
  const zip = await openPromise(path, { lazyEntries: true });
  let raw: Buffer | undefined;
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName !== "manifest.json") continue;
      if (raw || entry.uncompressedSize > 2 * 1024 * 1024)
        throw new Error(`Invalid manifest in ${path}.`);
      const chunks: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry))
        chunks.push(Buffer.from(chunk));
      raw = Buffer.concat(chunks);
    }
  } finally {
    zip.close();
  }
  if (!raw) throw new Error(`Missing manifest in ${path}.`);
  return {
    manifest: manifestSchema.parse(JSON.parse(raw.toString("utf8"))),
    releaseHash: createHash("sha256").update(raw).digest("hex"),
  };
}

async function archiveContents(path: string): Promise<string> {
  const zip = await openPromise(path, { lazyEntries: true });
  const files = new Map<string, string>();
  try {
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith("/")) continue;
      if (files.has(entry.fileName)) throw new Error(`Duplicate archive entry: ${entry.fileName}.`);
      const hash = createHash("sha256");
      for await (const chunk of await zip.openReadStreamPromise(entry)) hash.update(chunk);
      files.set(entry.fileName, hash.digest("hex"));
    }
  } finally {
    zip.close();
  }
  return JSON.stringify([...files].sort(([a], [b]) => a.localeCompare(b, "en")));
}

function manifestMetadata(
  manifest: z.infer<typeof manifestSchema>,
  name: string,
  serverTypes: Record<string, string>,
): Metadata {
  const c = manifest.contributes ?? manifest.desktop?.contributes ?? {};
  const types = [];
  if (c.themes?.length) types.push("themes");
  if (c.fileViewers?.length) types.push("file-viewers");
  if (c.sidebarViews?.length || c.mainViews?.length) types.push("views");
  if (
    c.commands?.length ||
    c.ribbon?.length ||
    c.explorerActions?.length ||
    c.chat?.composerActions?.length ||
    c.chat?.messageActions?.length ||
    c.chat?.conversationActions?.length
  )
    types.push("commands");
  if (serverTypes[name]) types.push(serverTypes[name]);
  return metadata.parse({
    id: manifest.id,
    slug: name,
    displayName: manifest.displayName ?? manifest.name,
    description: manifest.description ?? "",
    author: manifest.author ?? "",
    version: manifest.version,
    targets: manifest.manifestVersion === 1 ? 2 : manifest.targets,
    types,
  });
}

function archiveNameFromUrl(packageUrl: string, digest: string): string {
  const name = basename(
    new URL(packageUrl, "https://marketplace.invalid/marketplace/v1/versions/id.json").pathname,
  );
  if (!new RegExp(`^[a-z0-9]+(?:-[a-z0-9]+)*-${digest}\\.zip$`, "u").test(name)) {
    throw new Error(`Invalid marketplace archive URL: ${packageUrl}.`);
  }
  return name;
}

async function readRelease(
  path: string,
  name: string,
  packageUrl: string,
  serverTypes: Record<string, string>,
  expected?: ReleaseVersion,
): Promise<PublishedRelease> {
  const digest = await hashFile(path);
  const archiveName = archiveNameFromUrl(packageUrl, digest);
  if (archiveName !== `${name}-${digest}.zip`)
    throw new Error(`Archive name does not match ${path}.`);
  const { manifest, releaseHash } = await readArchiveManifest(path);
  const info = manifestMetadata(manifest, name, serverTypes);
  const release = releaseVersion.parse({
    version: info.version,
    sha256: digest,
    releaseHash,
    size: (await stat(path)).size,
    packageUrl,
  });
  if (
    expected &&
    (expected.version !== release.version ||
      expected.sha256 !== release.sha256 ||
      expected.releaseHash !== release.releaseHash ||
      expected.size !== release.size)
  ) {
    throw new Error(`Published archive does not match its listing: ${path}.`);
  }
  return { metadata: info, release, archiveName, archivePath: path };
}

function addRelease(publication: Publication, item: PublishedRelease): void {
  const { id, version } = item.metadata;
  let releases = publication.get(id);
  if (!releases) {
    releases = new Map();
    publication.set(id, releases);
  }
  const previous = releases.get(version);
  if (previous) {
    if (
      previous.release.sha256 !== item.release.sha256 ||
      previous.release.releaseHash !== item.release.releaseHash ||
      previous.release.size !== item.release.size ||
      previous.archiveName !== item.archiveName
    ) {
      throw new Error(`Marketplace release ${id} ${version} is immutable.`);
    }
    return;
  }
  releases.set(version, item);
}

function packageUrl(name: string, r2Domain?: string): string {
  return r2Domain ? `https://${r2Domain}/extensions/${name}` : `../../../extensions/${name}`;
}

function documentPath(document: string, reference: string, expected: string): void {
  const resolved = new URL(reference, `https://marketplace.invalid/${document}`);
  if (resolved.pathname !== `/marketplace/v1/${expected}` || resolved.search || resolved.hash) {
    throw new Error(`Unexpected marketplace document URL: ${reference}.`);
  }
}

async function loadPublication(
  directory: string,
  publication: Publication,
  serverTypes: Record<string, string>,
): Promise<void> {
  const entries = await readdir(directory);
  if (entries.includes("marketplace")) {
    const root = join(directory, "marketplace", "v1");
    const index = resourceIndex.parse(JSON.parse(await readFile(join(root, "index.json"), "utf8")));
    const catalogUrl = index.resources[0]["@id"];
    documentPath("marketplace/v1/index.json", catalogUrl, "catalog.json");
    const listing = catalog.parse(JSON.parse(await readFile(join(root, "catalog.json"), "utf8")));
    const ids = new Set<string>();
    for (const entry of listing.extensions) {
      if (ids.has(entry.id)) throw new Error(`Duplicate marketplace ID: ${entry.id}.`);
      ids.add(entry.id);
      documentPath("marketplace/v1/catalog.json", entry.versionsUrl, `versions/${entry.id}.json`);
      const history = versions.parse(
        JSON.parse(await readFile(join(root, "versions", `${entry.id}.json`), "utf8")),
      );
      if (history.id !== entry.id)
        throw new Error(`Marketplace history ID does not match ${entry.id}.`);
      const seen = new Set<string>();
      for (const release of history.versions) {
        if (seen.has(release.version))
          throw new Error(`Duplicate marketplace version: ${entry.id} ${release.version}.`);
        seen.add(release.version);
        const name = archiveNameFromUrl(release.packageUrl, release.sha256);
        const archiveSlug = name.slice(0, -69);
        const item = await readRelease(
          join(directory, name),
          archiveSlug,
          release.packageUrl,
          serverTypes,
          release,
        );
        if (item.metadata.id !== entry.id)
          throw new Error(`Marketplace archive ID does not match ${entry.id}.`);
        if (release.version === entry.version) {
          const { types, versionsUrl: _, ...declared } = entry;
          const { types: _types, ...actual } = item.metadata;
          if (JSON.stringify(actual) !== JSON.stringify(declared)) {
            throw new Error(`Marketplace catalog does not match the archive for ${entry.id}.`);
          }
          item.metadata.types = types;
        }
        addRelease(publication, item);
      }
      if (!seen.has(entry.version)) throw new Error(`Missing marketplace version for ${entry.id}.`);
    }
    return;
  }
  if (entries.includes("index.json")) {
    const legacy = marketplaceIndexSchema.parse(
      JSON.parse(await readFile(join(directory, "index.json"), "utf8")),
    );
    for (const entry of legacy.extensions) {
      const name = marketplaceArchiveName(entry);
      const item = await readRelease(
        join(directory, name),
        entry.slug,
        packageUrl(name, legacy.r2Domain),
        serverTypes,
      );
      checkLegacyMetadata(entry, item.metadata);
      if (entry.sha256 !== item.release.sha256 || entry.size !== item.release.size) {
        throw new Error(`Legacy marketplace archive does not match ${entry.id}.`);
      }
      addRelease(publication, item);
    }
  }
}

function checkLegacyMetadata(entry: MarketplaceRelease, actual: Metadata): void {
  if (
    entry.id !== actual.id ||
    entry.slug !== actual.slug ||
    entry.displayName !== actual.displayName ||
    entry.description !== actual.description ||
    entry.author !== actual.author ||
    entry.version !== actual.version ||
    entry.targets !== actual.targets
  ) {
    throw new Error(`Marketplace metadata does not match the archive for ${entry.id}.`);
  }
}

export async function publishMarketplace(
  output: string,
  current: { release: MarketplaceRelease; archive: string }[],
  previous: string[],
  r2Domain?: string,
): Promise<void> {
  const serverTypes = JSON.parse(
    await readFile(
      resolve(import.meta.dirname, "../../../../site/home/data/extensions/server.json"),
      "utf8",
    ),
  ) as Record<string, string>;
  const publication: Publication = new Map();
  for (const directory of previous) await loadPublication(directory, publication, serverTypes);
  for (const { release, archive } of current) {
    const name = marketplaceArchiveName(release);
    const item = await readRelease(archive, release.slug, packageUrl(name, r2Domain), serverTypes);
    checkLegacyMetadata(release, item.metadata);
    if (release.sha256 !== item.release.sha256 || release.size !== item.release.size) {
      throw new Error(`Marketplace archive does not match ${release.id}.`);
    }
    const existing = publication.get(release.id)?.get(release.version);
    if (existing && existing.release.sha256 !== item.release.sha256) {
      if (
        existing.metadata.slug !== release.slug ||
        (await archiveContents(existing.archivePath)) !== (await archiveContents(archive))
      ) {
        throw new Error(`Marketplace release ${release.id} ${release.version} is immutable.`);
      }
      release.sha256 = existing.release.sha256;
      release.size = existing.release.size;
      continue;
    }
    addRelease(publication, item);
  }

  const root = join(output, "marketplace", "v1");
  await mkdir(join(root, "versions"), { recursive: true });
  await mkdir(join(root, "schemas"), { recursive: true });
  for (const [name, schema] of Object.entries({ index: resourceIndex, catalog, versions })) {
    await writeFile(
      join(root, "schemas", `${name}.json`),
      JSON.stringify(z.toJSONSchema(schema), null, 2) + "\n",
    );
  }
  const extensions = [];
  for (const [id, releases] of [...publication].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    const history = [...releases.values()].sort((a, b) =>
      semver.rcompare(a.metadata.version, b.metadata.version),
    );
    for (const item of history) {
      const destination = join(output, item.archiveName);
      if (resolve(item.archivePath) !== resolve(destination))
        await copyFile(item.archivePath, destination);
    }
    const latest = history[0].metadata;
    extensions.push(catalogEntry.parse({ ...latest, versionsUrl: `versions/${id}.json` }));
    await writeFile(
      join(root, "versions", `${id}.json`),
      JSON.stringify(
        {
          id,
          versions: history.map((item) => item.release),
        },
        null,
        2,
      ) + "\n",
    );
  }
  await writeFile(
    join(root, "catalog.json"),
    JSON.stringify(catalog.parse({ extensions }), null, 2) + "\n",
  );
  await writeFile(
    join(root, "index.json"),
    JSON.stringify(
      resourceIndex.parse({
        version: "1.0.0",
        resources: [{ "@type": "ExtensionCatalog/1.0.0", "@id": "catalog.json" }],
      }),
      null,
      2,
    ) + "\n",
  );
}

export async function restoreMarketplace(baseUrl: string, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) throw new Error("The marketplace base URL must end with /.");
  const indexUrl = new URL("marketplace/v1/index.json", base);
  const indexResponse = await fetch(indexUrl);
  async function jsonResponse(response: Response) {
    if (!response.ok) throw new Error(`Cannot read ${response.url}: HTTP ${response.status}.`);
    return response.json();
  }
  async function download(name: string, source: URL, digest: string, size: number) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`Cannot read ${source}: HTTP ${response.status}.`);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length !== size || createHash("sha256").update(data).digest("hex") !== digest) {
      throw new Error(`Downloaded marketplace archive does not match ${name}.`);
    }
    await writeFile(join(directory, name), data);
  }
  if (indexResponse.status === 404) {
    const legacyUrl = new URL("extensions/index.json", base);
    const legacyResponse = await fetch(legacyUrl);
    if (legacyResponse.status === 404) return;
    const legacy = marketplaceIndexSchema.parse(await jsonResponse(legacyResponse));
    await writeFile(join(directory, "index.json"), JSON.stringify(legacy, null, 2) + "\n");
    for (const entry of legacy.extensions) {
      const name = marketplaceArchiveName(entry);
      await download(name, new URL(name, legacyUrl), entry.sha256, entry.size);
    }
    return;
  }
  const index = resourceIndex.parse(await jsonResponse(indexResponse));
  const catalogUrl = new URL(index.resources[0]["@id"], indexUrl);
  const listing = catalog.parse(await jsonResponse(await fetch(catalogUrl)));
  const root = join(directory, "marketplace", "v1");
  await mkdir(join(root, "versions"), { recursive: true });
  await writeFile(join(root, "index.json"), JSON.stringify(index, null, 2) + "\n");
  await writeFile(join(root, "catalog.json"), JSON.stringify(listing, null, 2) + "\n");
  const downloaded = new Set<string>();
  for (const entry of listing.extensions) {
    const historyUrl = new URL(entry.versionsUrl, catalogUrl);
    const history = versions.parse(await jsonResponse(await fetch(historyUrl)));
    if (history.id !== entry.id)
      throw new Error(`Marketplace history ID does not match ${entry.id}.`);
    await writeFile(
      join(root, "versions", `${entry.id}.json`),
      JSON.stringify(history, null, 2) + "\n",
    );
    for (const release of history.versions) {
      const name = archiveNameFromUrl(release.packageUrl, release.sha256);
      if (downloaded.has(name)) continue;
      await download(name, new URL(release.packageUrl, historyUrl), release.sha256, release.size);
      downloaded.add(name);
    }
  }
  const legacyResponse = await fetch(new URL("extensions/index.json", base));
  const legacy = marketplaceIndexSchema.parse(await jsonResponse(legacyResponse));
  await writeFile(join(directory, "index.json"), JSON.stringify(legacy, null, 2) + "\n");
  for (const entry of legacy.extensions) {
    const name = marketplaceArchiveName(entry);
    if (!downloaded.has(name))
      await download(name, new URL(`extensions/${name}`, base), entry.sha256, entry.size);
  }
}
