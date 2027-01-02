import { parseArgs } from "node:util";
import { restoreMarketplace } from "./extension-marketplace-publication.mjs";

const { positionals } = parseArgs({ allowPositionals: true });
const [baseUrl, directory] = positionals;
if (!baseUrl || !directory)
  throw new Error("A marketplace base URL and destination directory are required.");
await restoreMarketplace(baseUrl, directory);
