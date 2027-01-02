import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { marketplaceIndexSchema } from "../src/shared/extension-marketplace";
import { publishMarketplace } from "./extension-marketplace-publication.mjs";

const [output, ...previous] = process.argv.slice(2);
if (!output || !previous.length)
  throw new Error("An output directory and published histories are required.");
await mkdir(output, { recursive: true });
const legacySources: string[] = [];
for (const directory of previous) {
  if ((await readdir(directory)).includes("index.json")) legacySources.push(directory);
}
if (!legacySources.length) throw new Error("No published marketplace is available.");
await publishMarketplace(output, [], previous);
const legacy = marketplaceIndexSchema.parse(
  JSON.parse(await readFile(join(legacySources[0], "index.json"), "utf8")),
);
for (const entry of legacy.extensions) {
  await copyFile(
    join(legacySources[0], `${entry.slug}-${entry.sha256}.zip`),
    join(output, `${entry.slug}-${entry.sha256}.zip`),
  );
}
await copyFile(join(legacySources[0], "index.json"), join(output, "index.json"));
