import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";

import {
  MARKETPLACE_URL,
  marketplaceDownloadUrl,
  marketplaceIndexSchema,
  type MarketplaceListing,
  type MarketplaceSelection,
} from "../../shared/extension-marketplace";
import { extensionDisplayName } from "../../shared/extension-manifest";
import type { PreparedExtensionInstall } from "./extension-installer";

async function* download(url: URL, limit: number, timeout: number, sha256?: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), credentials: "omit" });
  if (!response.ok || !response.body) {
    throw new Error(`Marketplace download failed (HTTP ${response.status}).`);
  }
  const hash = sha256 ? createHash("sha256") : null;
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("Marketplace download exceeds the size limit.");
    hash?.update(chunk);
    yield chunk;
  }
  if (hash && (size !== limit || hash.digest("hex") !== sha256)) {
    throw new Error("The downloaded package does not match the marketplace checksum.");
  }
}

export class ExtensionMarketplace {
  public constructor(private readonly baseUrl = MARKETPLACE_URL) {}

  public async list(): Promise<MarketplaceListing[]> {
    const url = new URL("index.json", this.baseUrl);
    const index = await json(download(url, 2 * 1024 * 1024, 15_000));
    const { extensions, r2Domain } = marketplaceIndexSchema.parse(index);
    return extensions.map((item) => ({
      ...item,
      downloadUrl: marketplaceDownloadUrl(item, r2Domain, this.baseUrl),
    }));
  }

  public async prepare(
    selection: MarketplaceSelection,
    packagesDirectory: string,
    prepareArchive: (file: string) => Promise<PreparedExtensionInstall>,
    cancel: (installId: string) => Promise<void>,
  ): Promise<PreparedExtensionInstall> {
    const release = (await this.list()).find(
      (item) => item.id === selection.id && item.sha256 === selection.sha256,
    );
    if (!release) throw new Error("This release is no longer available. Refresh the marketplace.");
    if (release.targets !== 2) throw new Error("Server extensions require manual installation.");

    const directory = join(packagesDirectory, ".staging", randomUUID());
    const file = join(directory, "package.zip");
    await mkdir(directory, { recursive: true });
    try {
      await pipeline(
        download(new URL(release.downloadUrl), release.size, 120_000, release.sha256),
        createWriteStream(file, { flags: "wx" }),
      );
      const prepared = await prepareArchive(file);
      const manifest = prepared.manifest;
      if (
        manifest &&
        (manifest.id !== release.id ||
          manifest.version !== release.version ||
          extensionDisplayName(manifest) !== release.displayName ||
          (manifest.manifestVersion === 2 && manifest.targets !== 2))
      ) {
        await cancel(prepared.installId);
        throw new Error("The package manifest does not match the marketplace release.");
      }
      return prepared;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
