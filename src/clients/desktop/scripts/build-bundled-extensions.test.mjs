import assert from "node:assert/strict";
import test from "node:test";

import { listDesktopExtensionNames } from "./build-bundled-extensions.mjs";

test("listDesktopExtensionNames_MixedTargets_SelectsDesktopExtensions", async () => {
  const names = await listDesktopExtensionNames();

  assert.ok(names.includes("markdown"));
  assert.ok(names.includes("mountain-paper-theme"));
  assert.ok(names.includes("feishu"));
  assert.ok(names.includes("taskpilot"));
  assert.equal(names.includes("linear"), false);
});
