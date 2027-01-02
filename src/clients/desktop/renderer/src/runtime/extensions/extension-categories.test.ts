import assert from "node:assert/strict";
import test from "node:test";

import type { InstalledExtension } from "@desktop/shared/contracts";
import {
  extensionCategories,
  extensionsInCategory,
  sortExtensionsByName,
  themeTitles,
} from "./extension-categories";
import type { ExtensionState } from "./extension-host";
import { sampleExtension } from "./extension-host.test-helper";

function extension(installed: InstalledExtension): ExtensionState {
  return {
    id: installed.id,
    instanceId: installed.instanceId,
    extensionId: installed.id,
    installed,
    status: "inactive",
    error: null,
    pendingUpdate: false,
    blockedRequests: [],
    frames: [],
  };
}

const viewer = extension(
  sampleExtension([
    { id: "markdown", title: "Markdown", icon: "FileText", patterns: ["*.md"], entry: "md.html" },
  ]),
);
const commandsOnly = extension({
  ...sampleExtension([]),
  id: "snippets",
  instanceId: "snippets",
  manifest: {
    manifestVersion: 1,
    id: "snippets",
    name: "Snippets",
    version: "1.0.0",
    contributes: {
      chat: {
        composerActions: [
          {
            id: "insert",
            title: "Insert",
            icon: "Plus",
            action: { type: "command", command: "insert" },
          },
        ],
      },
    },
  },
});
const themeOnly = extension({
  ...sampleExtension([]),
  id: "soft-theme",
  instanceId: "soft-theme",
  enabled: false,
  manifest: {
    manifestVersion: 1,
    id: "soft-theme",
    name: "Soft Theme",
    version: "1.0.0",
    contributes: { themes: [{ id: "soft", title: "Soft", path: "themes/soft.json" }] },
  },
});
const themeWithViews = extension({
  ...sampleExtension([]),
  id: "studio",
  instanceId: "studio",
  validation: "invalid",
  manifest: {
    manifestVersion: 1,
    id: "studio",
    name: "Studio",
    version: "1.0.0",
    contributes: {
      mainViews: [{ id: "app", title: "App", icon: "Box", entry: "index.html" }],
      themes: [
        { id: "day", title: "Day", path: "themes/day.json" },
        { id: "night", title: "Night", path: "themes/night.json" },
      ],
    },
  },
});
const all = [themeOnly, viewer, themeWithViews, commandsOnly];

test("category=themes lists only extensions that contribute themes, enabled or not", () => {
  assert.deepEqual(
    extensionsInCategory(all, "themes")?.map((item) => item.id),
    ["soft-theme", "studio"],
  );
});

test("the file viewer, view and command categories follow the matching contributions", () => {
  assert.deepEqual(
    extensionsInCategory(all, "file-viewers")?.map((item) => item.id),
    ["sample"],
  );
  assert.deepEqual(
    extensionsInCategory(all, "views")?.map((item) => item.id),
    ["studio"],
  );
  assert.deepEqual(
    extensionsInCategory(all, "commands")?.map((item) => item.id),
    ["snippets"],
  );
});

test("an extension lists every category it belongs to, in category order", () => {
  assert.deepEqual(extensionCategories(themeWithViews), ["themes", "views"]);
  assert.deepEqual(extensionCategories(viewer), ["file-viewers"]);
  assert.deepEqual(extensionCategories(extension(sampleExtension([]))), []);
});

test("no category lists every extension and an unknown category lists none", () => {
  assert.deepEqual(extensionsInCategory(all, null), all);
  assert.equal(extensionsInCategory(all, "widgets"), null);
  assert.equal(extensionsInCategory(all, "toString"), null);
});

test("installed extensions exclude cached Server views after removal and retain package errors", () => {
  const managed = extension({ ...viewer.installed, source: "server", serverAvailable: true });
  const cached = extension({ ...managed.installed, serverAvailable: false });
  const failed = extension({ ...cached.installed, validation: "invalid" });
  assert.deepEqual(extensionsInCategory([managed], null), [managed]);
  assert.deepEqual(extensionsInCategory([viewer, cached], null), [viewer]);
  assert.deepEqual(extensionsInCategory([cached], "file-viewers"), []);
  assert.deepEqual(extensionsInCategory([failed], "file-viewers"), [failed]);
});

test("the Extensions page lists extensions by name, using the id without a manifest, then by id", () => {
  const unreadable = extension({
    ...sampleExtension([]),
    id: "broken",
    instanceId: "broken",
    manifest: null,
    validation: "invalid",
  });
  const sameName = extension({
    ...sampleExtension([]),
    id: "another-sample",
    instanceId: "another-sample",
  });
  const input = [...all, unreadable, sameName];
  assert.deepEqual(
    sortExtensionsByName(input).map((item) => item.id),
    ["broken", "another-sample", "sample", "snippets", "soft-theme", "studio"],
  );
  // 不改变传入的数组。The input array is left unchanged.
  assert.deepEqual(input, [...all, unreadable, sameName]);
});

test("theme titles come from the manifest for both JSON and CSS", () => {
  assert.deepEqual(themeTitles(themeWithViews.installed.manifest), ["Day", "Night"]);
  assert.deepEqual(
    themeTitles({
      ...themeOnly.installed.manifest!,
      contributes: { themes: [{ id: "paper", title: "Paper", path: "themes/paper.css" }] },
    }),
    ["Paper"],
  );
  assert.deepEqual(themeTitles(viewer.installed.manifest), []);
  assert.deepEqual(themeTitles(null), []);
});
