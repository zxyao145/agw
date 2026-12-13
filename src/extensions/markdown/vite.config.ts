import { fileURLToPath } from "node:url";

import { desktopPackageManifest } from "@agw/extension-sdk/desktop-package";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const SDK_PACKAGE = "@agw/extension-sdk";

export default defineConfig({
  base: "./",
  plugins: [react(), desktopPackageManifest(new URL("./manifest.json", import.meta.url))],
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
