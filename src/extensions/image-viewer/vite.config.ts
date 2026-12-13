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
      // SDK 由 Desktop 在运行时提供。Desktop serves the SDK at runtime.
      external: [SDK_PACKAGE],
      output: { paths: { [SDK_PACKAGE]: "/__agw/sdk.js" } },
    },
  },
});
