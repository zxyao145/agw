import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** 为构建输出中的每个资源写入 manifest 校验值。Checksums every resource in the built extension package. */
export function desktopPackageManifest(source: URL) {
  return {
    name: "agw-extension-package",
    apply: "build" as const,
    async writeBundle({ dir }: { dir?: string }) {
      if (!dir) throw new Error("A Desktop extension package requires an output directory.");
      const manifest = JSON.parse(await readFile(source, "utf8"));
      const paths = (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .filter((path) => path !== "manifest.json")
        .sort();
      const checksums: Array<[string, string]> = [];
      for (const path of paths) {
        const bytes = await readFile(join(dir, path));
        checksums.push([path, createHash("sha256").update(bytes).digest("hex")]);
      }
      const files = Object.fromEntries(checksums);
      await writeFile(join(dir, "manifest.json"), `${JSON.stringify({ ...manifest, files }, null, 2)}\n`);
    },
  };
}
