import { fileURLToPath } from "node:url";
import { desktopPackageManifest } from "@agw/extension-sdk/desktop-package";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "./",
  plugins: [react(), desktopPackageManifest(new URL("./manifest.json", import.meta.url))],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        translator: fileURLToPath(new URL("./index.html", import.meta.url)),
        settings: fileURLToPath(new URL("./settings.html", import.meta.url)),
        background: fileURLToPath(new URL("./src/background.ts", import.meta.url)),
      },
      external: ["@agw/extension-sdk"],
      output: {
        paths: { "@agw/extension-sdk": "/__agw/sdk.js" },
        entryFileNames: (entry) =>
          entry.name === "background" ? "background.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
