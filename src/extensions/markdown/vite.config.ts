import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { desktopPackageManifest } from "@agw/extension-sdk/desktop-package";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const SDK_PACKAGE = "@agw/extension-sdk";
const require = createRequire(import.meta.url);
const PDFJS_ROOT = resolve(dirname(require.resolve("pdfjs-dist")), "..");

function copyPdfJsAssets(): Plugin {
  return {
    name: "agw-markdown-pdfjs-assets",
    async generateBundle() {
      for (const directory of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
        const source = join(PDFJS_ROOT, directory);
        const entries = await readdir(source, { recursive: true, withFileTypes: true });
        for (const entry of entries.filter((item) => item.isFile())) {
          const path = join(entry.parentPath, entry.name);
          this.emitFile({
            type: "asset",
            fileName: `pdfjs/${directory}/${relative(source, path).split(sep).join("/")}`,
            source: await readFile(path),
          });
        }
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    desktopPackageManifest(new URL("./manifest.json", import.meta.url)),
    copyPdfJsAssets(),
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      // 每个文件查看器是一个 HTML 入口，只加载自己用到的模块。Each file viewer is an HTML entry that loads only its own modules.
      input: {
        markdown: fileURLToPath(new URL("./markdown.html", import.meta.url)),
        preview: fileURLToPath(new URL("./preview.html", import.meta.url)),
        settings: fileURLToPath(new URL("./settings.html", import.meta.url)),
      },
      // SDK 由 Desktop 在运行时提供。Desktop serves the SDK at runtime.
      external: [SDK_PACKAGE],
      output: { paths: { [SDK_PACKAGE]: "/__agw/sdk.js" } },
    },
  },
});
