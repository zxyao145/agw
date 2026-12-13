import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { desktopPackageManifest } from "@agw/extension-sdk/desktop-package";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const require = createRequire(import.meta.url);
// Excalidraw 的 JS 按 `<EXCALIDRAW_ASSET_PATH>/fonts/<字体>/<文件>` 加载字体，这些路径不经过打包器。
// Excalidraw's JS loads fonts from `<EXCALIDRAW_ASSET_PATH>/fonts/<family>/<file>`, paths the bundler does not see.
const fontsDirectory = join(dirname(require.resolve("@excalidraw/excalidraw")), "fonts");

/**
 * 把 Excalidraw 字体（`fonts/`）放进产物。Emits the Excalidraw fonts (`fonts/`).
 */
function excalidrawFonts(): Plugin {
  return {
    name: "agw-excalidraw-fonts",
    async generateBundle() {
      const entries = await readdir(fontsDirectory, { recursive: true, withFileTypes: true });
      for (const entry of entries.filter((item) => item.isFile())) {
        const path = join(entry.parentPath, entry.name);
        this.emitFile({
          type: "asset",
          fileName: `fonts/${relative(fontsDirectory, path).split(sep).join("/")}`,
          source: await readFile(path),
        });
      }
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    excalidrawFonts(),
    desktopPackageManifest(new URL("./manifest.json", import.meta.url)),
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      // SDK 由 Desktop 在 `/__agw/sdk.js` 提供。Desktop serves the SDK at `/__agw/sdk.js`.
      external: ["@agw/extension-sdk"],
      output: { paths: { "@agw/extension-sdk": "/__agw/sdk.js" } },
    },
  },
});
