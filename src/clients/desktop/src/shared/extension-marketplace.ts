import semver from "semver";
import { z } from "zod";

import { extensionIdSchema } from "./extension-manifest";

export const MARKETPLACE_URL =
  "https://github.com/zxyao145/agw/releases/download/extension-marketplace/";
export const MARKETPLACE_TARGETS = { 1: "Server", 2: "Desktop", 3: "Server + Desktop" };

const releaseSchema = z.strictObject({
  id: extensionIdSchema,
  slug: z
    .string()
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  displayName: z.string().trim().min(1).max(100),
  version: z.string().refine((value) => semver.valid(value) !== null),
  description: z.string().max(500),
  author: z.string().max(100),
  targets: z.literal([1, 2, 3]),
  size: z
    .number()
    .int()
    .positive()
    .max(256 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});

export const marketplaceIndexSchema = z.strictObject({
  schemaVersion: z.literal(1),
  r2Domain: z
    .hostname()
    .regex(/\.[a-z]{2,}$/iu)
    .optional(),
  extensions: z
    .array(releaseSchema)
    .max(1000)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      "Duplicate marketplace extension ID.",
    ),
});

export type MarketplaceRelease = z.infer<typeof releaseSchema>;
export type MarketplaceListing = MarketplaceRelease & { downloadUrl: string };
export type MarketplaceSelection = Pick<MarketplaceRelease, "id" | "sha256">;

export function marketplaceArchiveName(release: MarketplaceRelease): string {
  return `${release.slug}-${release.sha256}.zip`;
}

export function marketplaceDownloadUrl(
  release: MarketplaceRelease,
  r2Domain: string | undefined,
  indexBase = MARKETPLACE_URL,
): string {
  const base = r2Domain ? `https://${r2Domain}/extensions/` : indexBase;
  return new URL(marketplaceArchiveName(release), base).href;
}
