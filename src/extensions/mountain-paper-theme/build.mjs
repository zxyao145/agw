import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const dist = join(import.meta.dirname, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist);
for (const name of ["manifest.json", "themes"]) {
  await cp(join(import.meta.dirname, name), join(dist, name), { recursive: true });
}
