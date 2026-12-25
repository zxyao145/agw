import assert from "node:assert/strict";
import test from "node:test";

import { bundledExtensionNames } from "./build-bundled-extensions.mjs";

test("Desktop bundles only the five default extensions", () => {
  assert.deepEqual(bundledExtensionNames, [
    "git",
    "image-viewer",
    "markdown",
    "mountain-paper-theme",
    "soft-theme",
  ]);
});
