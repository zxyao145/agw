import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createScratchDirectory } from "../scratch-directory.test-helper";
import {
  MAX_EXTENSION_MANIFEST_BYTES,
  MAX_ICON_BYTES,
  mergeExtensionCatalogs,
  readExtensionDirectory,
  scanExtensionDirectory,
  toInstalledExtension,
} from "./extension-catalog";
import { MAX_THEME_FILE_BYTES } from "./extension-theme-file";
import { TEST_ICON_SVG, testManifest, writeTestExtension } from "./extension-fixture.test-helper";

const APP_VERSION = "0.5.0";
const EXTENSION_ID = "01a173c6-4933-766f-8182-77f77ba5b946";
const DEFAULT_PACKAGE_FILES = {
  "background.js": 'import { defineBackground } from "/__agw/sdk.js";\ndefineBackground({});\n',
  "icon.svg": TEST_ICON_SVG,
  "index.html": '<!doctype html><script type="module" src="./main.js"></script>',
};

function fileChecksums(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      createHash("sha256").update(content).digest("hex"),
    ]),
  );
}

test("scanning lists valid extensions with icon data URLs matching the files", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), testManifest(EXTENSION_ID));
    await mkdir(join(scratch.path, ".staging", "abc"), { recursive: true });
    await writeFile(join(scratch.path, "notes.txt"), "not an extension");

    const entries = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");

    assert.deepEqual(
      entries.map((entry) => [entry.id, entry.validation]),
      [[EXTENSION_ID, "valid"]],
    );
    const dataUrl = entries[0].icons["icon.svg"];
    assert.match(dataUrl, /^data:image\/svg\+xml;base64,/u);
    assert.deepEqual(
      Buffer.from(dataUrl.split(",")[1], "base64"),
      await readFile(join(scratch.path, EXTENSION_ID, "icon.svg")),
    );
  } finally {
    await scratch.dispose();
  }
});

test("v2 checksum maps are verified when a Server package is scanned", async () => {
  const scratch = await createScratchDirectory("catalog-v2-checksum");
  try {
    const entry = "<!doctype html><main>Calendar</main>";
    const manifest = {
      manifestVersion: 2,
      id: EXTENSION_ID,
      name: "calendar",
      displayName: "Calendar",
      version: "1.0.0",
      targets: 2,
      files: fileChecksums({ ...DEFAULT_PACKAGE_FILES, "desktop/index.html": entry }),
      desktop: {
        apiVersion: 1,
        contributes: {
          mainViews: [
            { id: "app", title: "Calendar", icon: "Calendar", entry: "desktop/index.html" },
          ],
        },
      },
    };
    await writeTestExtension(join(scratch.path, EXTENSION_ID), manifest, {
      "desktop/index.html": entry,
    });

    const [extension] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");

    assert.equal(extension.validation, "valid");
    assert.deepEqual(extension.errors, []);
  } finally {
    await scratch.dispose();
  }
});

test("v2 checksum mismatch invalidates the package file", async () => {
  const scratch = await createScratchDirectory("catalog-v2-checksum-mismatch");
  try {
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      {
        manifestVersion: 2,
        id: EXTENSION_ID,
        name: "calendar",
        displayName: "Calendar",
        version: "1.0.0",
        targets: 2,
        files: {
          ...fileChecksums(DEFAULT_PACKAGE_FILES),
          "desktop/index.html": "0".repeat(64),
        },
        desktop: {
          apiVersion: 1,
          contributes: {
            mainViews: [
              { id: "app", title: "Calendar", icon: "Calendar", entry: "desktop/index.html" },
            ],
          },
        },
      },
      { "desktop/index.html": "<!doctype html><main>Calendar</main>" },
    );

    const [extension] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");

    assert.equal(extension.validation, "invalid");
    assert.deepEqual(
      extension.errors.map((error) => [error.code, error.path]),
      [["PACKAGE_CHECKSUM_MISMATCH", "files.desktop/index.html"]],
    );
  } finally {
    await scratch.dispose();
  }
});

test("a directory name that differs from the manifest id is an error", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, "renamed"), testManifest(EXTENSION_ID));
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.id, "renamed");
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(
      entry.errors.map((error) => error.code),
      ["DIRECTORY_NAME_MISMATCH"],
    );
  } finally {
    await scratch.dispose();
  }
});

test("a manifest that is not valid JSON has a null manifest", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, "broken"), "{ not json");
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.manifest, null);
    assert.equal(entry.validation, "invalid");
    assert.equal(entry.errors[0].code, "MANIFEST_PARSE_FAILED");
  } finally {
    await scratch.dispose();
  }
});

test("a manifest larger than 64 KiB is rejected by the catalog", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const manifest = `${JSON.stringify(testManifest(EXTENSION_ID))}${" ".repeat(MAX_EXTENSION_MANIFEST_BYTES)}`;
    await writeTestExtension(join(scratch.path, EXTENSION_ID), manifest);
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");

    assert.equal(entry.validation, "invalid");
    assert.deepEqual(
      entry.errors.map((error) => [error.code, error.path]),
      [["MANIFEST_TOO_LARGE", null]],
    );
    assert.match(entry.errors[0].message, /64 KiB/u);
  } finally {
    await scratch.dispose();
  }
});

test("missing package files and missing manifests are errors", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      testManifest(EXTENSION_ID, {
        contributes: {
          mainViews: [{ id: "app", title: "App", icon: "Box", entry: "missing.html" }],
        },
      }),
    );
    await mkdir(join(scratch.path, "empty"));
    const entries = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.deepEqual(
      entries.map((entry) => [entry.id, entry.errors.map((error) => [error.code, error.path])]),
      [
        [EXTENSION_ID, [["PACKAGE_FILE_NOT_FOUND", "contributes.mainViews[0].entry"]]],
        ["empty", [["MANIFEST_NOT_FOUND", null]]],
      ],
    );
  } finally {
    await scratch.dispose();
  }
});

test("symbolic links that resolve outside the root are errors", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeFile(join(scratch.path, "outside.js"), "export {};");
    const directory = join(scratch.path, "extensions", EXTENSION_ID);
    await writeTestExtension(directory, testManifest(EXTENSION_ID));
    await rm(join(directory, "background.js"));
    await symlink(join(scratch.path, "outside.js"), join(directory, "background.js"));

    const [entry] = await scanExtensionDirectory(
      join(scratch.path, "extensions"),
      APP_VERSION,
      "user",
    );
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(
      entry.errors.map((error) => [error.code, error.path]),
      [["PACKAGE_PATH_OUTSIDE_ROOT", "background"]],
    );
  } finally {
    await scratch.dispose();
  }
});

test("icons larger than 256 KB are errors", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), testManifest(EXTENSION_ID), {
      "icon.svg": `<svg xmlns="http://www.w3.org/2000/svg"><!--${"x".repeat(MAX_ICON_BYTES)}--></svg>`,
    });
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(
      entry.errors.map((error) => [error.code, error.path]),
      [
        ["ICON_TOO_LARGE", "icon"],
        ["ICON_TOO_LARGE", "contributes.ribbon[0].icon"],
      ],
    );
  } finally {
    await scratch.dispose();
  }
});

test("the catalog rejects a package whose icons exceed the combined byte limit", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const icons = ["first.svg", "second.svg", "third.svg"];
    const icon = TEST_ICON_SVG.padEnd(MAX_ICON_BYTES, " ");
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      testManifest(EXTENSION_ID, {
        icon: icons[0],
        contributes: {
          mainViews: icons.slice(1).map((path, index) => ({
            id: `view-${index}`,
            title: path,
            icon: path,
            entry: "index.html",
          })),
        },
      }),
      Object.fromEntries(icons.map((path) => [path, icon])),
    );

    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(entry.icons, {});
    assert.deepEqual(
      entry.errors.map((error) => error.code),
      ["EXTENSION_ICON_SIZE_LIMIT_EXCEEDED"],
    );
  } finally {
    await scratch.dispose();
  }
});

test("image icons become data URLs with the MIME type of their extension", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const images: [path: string, mimeType: string][] = [
      ["icon.png", "image/png"],
      ["photo.jpg", "image/jpeg"],
      ["photo.jpeg", "image/jpeg"],
      ["picture.webp", "image/webp"],
    ];
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      testManifest(EXTENSION_ID, {
        icon: "icon.png",
        contributes: {
          ribbon: images.slice(1).map(([icon], index) => ({
            id: `open-${index}`,
            title: "Open",
            icon,
            action: { type: "openMainView", view: "app" },
          })),
          mainViews: [{ id: "app", title: "App", icon: "Box", entry: "index.html" }],
        },
      }),
      Object.fromEntries(images.map(([path]) => [path, new TextEncoder().encode(path)])),
    );
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "valid");
    assert.deepEqual(
      entry.icons,
      Object.fromEntries(
        images.map(([path, mimeType]) => [
          path,
          `data:${mimeType};base64,${Buffer.from(path).toString("base64")}`,
        ]),
      ),
    );
  } finally {
    await scratch.dispose();
  }
});

const THEME_MANIFEST = {
  manifestVersion: 1,
  id: EXTENSION_ID,
  name: "Themes",
  version: "1.0.0",
  contributes: {
    themes: [
      { id: "night", title: "Night", path: "themes/night.json" },
      { id: "day", title: "Day", path: "themes/day.json" },
    ],
  },
};

test("theme files are read after the package checks and merged into the entry", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), THEME_MANIFEST, {
      "themes/night.json": JSON.stringify({
        common: { "--radius": "0.75rem" },
        dark: { "--background": "#212121" },
      }),
      "themes/day.json": JSON.stringify({ light: { "--background": "#ffffff" } }),
    });
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.deepEqual(entry.errors, []);
    assert.equal(entry.validation, "valid");
    assert.deepEqual(entry.themes, [
      {
        format: "json",
        id: "night",
        title: "Night",
        common: { "--radius": "0.75rem" },
        light: {},
        dark: { "--background": "#212121" },
      },
      {
        format: "json",
        id: "day",
        title: "Day",
        common: {},
        light: { "--background": "#ffffff" },
        dark: {},
      },
    ]);
    assert.deepEqual(toInstalledExtension(entry, undefined).themes, entry.themes);
  } finally {
    await scratch.dispose();
  }
});

test("the bundled mountain paper theme loads from its manifest", async () => {
  const directory = join(process.cwd(), "../../extensions/mountain-paper-theme");
  const entry = await readExtensionDirectory(directory, APP_VERSION, null);
  assert.deepEqual(entry.errors, []);
  assert.equal(entry.themes[0]?.format, "css");
  assert.equal(entry.themes[0]?.title, "暖纸山居");
});

test("the optional CSS themes load from their manifests", async () => {
  for (const [slug, id, title] of [
    ["turrell-halo-theme", "turrell-halo", "浮光掠影"],
    ["urushi-makie-theme", "urushi-makie", "漆器莳绘"],
    ["svalbard-fjord-theme", "svalbard-fjord", "极昼冰川"],
  ] as const) {
    const directory = join(process.cwd(), `../../extensions/${slug}`);
    const entry = await readExtensionDirectory(directory, APP_VERSION, null);
    assert.deepEqual(entry.errors, [], slug);
    assert.equal(entry.themes[0]?.format, "css", slug);
    assert.equal(entry.themes[0]?.id, id, slug);
    assert.equal(entry.themes[0]?.title, title, slug);
  }
});

const CSS_THEME_MANIFEST = {
  ...THEME_MANIFEST,
  contributes: { themes: [{ id: "paper", title: "Paper", path: "themes/paper.css" }] },
};

test("CSS themes preserve custom variables, mode selectors, component rules and media queries", async () => {
  const scratch = await createScratchDirectory("catalog");
  const css = [
    ":root { --paper-gap: 8px; --background: #fafafa; }",
    ":root.dark { --background: #202020; }",
    ".agw-ribbon { display: grid; gap: var(--paper-gap, 4px); }",
    "@media (min-width: 800px) { .agw-settings-nav-item:hover { font-weight: 600; } }",
  ].join("\n");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), CSS_THEME_MANIFEST, {
      "themes/paper.css": css,
    });
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.deepEqual(entry.errors, []);
    assert.equal(entry.validation, "valid");
    assert.deepEqual(entry.themes, [{ format: "css", id: "paper", title: "Paper", css }]);
    assert.deepEqual(toInstalledExtension(entry, undefined).themes, entry.themes);
  } finally {
    await scratch.dispose();
  }
});

test("CSS themes reject broken styles and resource loads, including escapes and custom properties", async () => {
  const scratch = await createScratchDirectory("catalog");
  const styles = [
    "/* empty */",
    ".agw-ribbon { color: red;",
    ".agw-ribbon { invalid }",
    '@import "https://example.com/theme.css"; :root { --radius: 0; }',
    '@im\\70ort "file:///theme.css"; :root { --radius: 0; }',
    ".hero { background: url(https://example.com/hero.png); }",
    ':root { --image: u\\72l("file:///image.png"); }',
    ':root { --image: var(--fallback, URL("image.png")); }',
    '.icon { background: -webkit-image-set("icon.png" 1x); }',
    '.icon { background: image-set("https://example.com/icon.png" 1x); }',
    '@font-face { font-family: Test; src: url("test.woff2"); }',
  ];
  const themes = styles.map((_, index) => ({
    id: `style-${index}`,
    title: `Style ${index}`,
    path: `themes/style-${index}.css`,
  }));
  try {
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      { ...THEME_MANIFEST, contributes: { themes } },
      Object.fromEntries(themes.map(({ path }, index) => [path, styles[index]])),
    );
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(entry.themes, []);
    assert.deepEqual(
      entry.errors.map(({ code, path }) => [code, path]),
      themes.map((_, index) => ["THEME_PARSE_FAILED", `contributes.themes[${index}].path`]),
    );
  } finally {
    await scratch.dispose();
  }
});

test("a JSON theme file larger than 64 KiB is rejected with its contribution path", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const largeTheme = `${JSON.stringify({ light: { "--background": "#ffffff" } })}${" ".repeat(MAX_THEME_FILE_BYTES)}`;
    await writeTestExtension(join(scratch.path, EXTENSION_ID), THEME_MANIFEST, {
      "themes/night.json": largeTheme,
      "themes/day.json": JSON.stringify({ light: { "--background": "#ffffff" } }),
    });
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");

    assert.equal(entry.validation, "invalid");
    assert.deepEqual(
      entry.errors.map((error) => [error.code, error.path]),
      [["THEME_SIZE_LIMIT_EXCEEDED", "contributes.themes[0].path"]],
    );
    assert.match(entry.errors[0].message, /64 KiB/u);
  } finally {
    await scratch.dispose();
  }
});

test("the catalog rejects a package whose JSON themes exceed the combined byte limit", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const themes = Array.from({ length: 5 }, (_, index) => ({
      id: `theme-${index}`,
      title: `Theme ${index}`,
      path: `theme-${index}.json`,
    }));
    const theme = JSON.stringify({ light: { "--background": "#ffffff" } }).padEnd(
      MAX_THEME_FILE_BYTES,
      " ",
    );
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      { ...THEME_MANIFEST, contributes: { themes } },
      Object.fromEntries(themes.map(({ path }) => [path, theme])),
    );

    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "invalid");
    assert.deepEqual(entry.themes, []);
    assert.deepEqual(
      entry.errors.map((error) => error.code),
      ["EXTENSION_THEME_SIZE_LIMIT_EXCEEDED"],
    );
  } finally {
    await scratch.dispose();
  }
});

test("invalid or missing theme files make the extension invalid without themes", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), THEME_MANIFEST, {
      "themes/night.json": JSON.stringify({ light: { "--background": "nope", "--bg": "#fff" } }),
    });
    const [missing] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(missing.validation, "invalid");
    assert.deepEqual(missing.themes, []);
    assert.deepEqual(
      missing.errors.map((error) => [error.code, error.path]),
      [
        ["PACKAGE_FILE_NOT_FOUND", "contributes.themes[1].path"],
        ["INVALID_THEME_VALUE", "contributes.themes[0].light.--background"],
        ["UNKNOWN_THEME_VARIABLE", "contributes.themes[0].light.--bg"],
      ],
    );

    await writeFile(join(scratch.path, EXTENSION_ID, "themes", "day.json"), "{ not json");
    const [broken] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.deepEqual(
      broken.errors.map((error) => [error.code, error.path]),
      [
        ["INVALID_THEME_VALUE", "contributes.themes[0].light.--background"],
        ["UNKNOWN_THEME_VARIABLE", "contributes.themes[0].light.--bg"],
        ["THEME_PARSE_FAILED", "contributes.themes[1].path"],
      ],
    );
  } finally {
    await scratch.dispose();
  }
});

test("theme paths that resolve outside the root are errors", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeFile(join(scratch.path, "outside.json"), '{"light":{"--background":"#fff"}}');
    const directory = join(scratch.path, "extensions", EXTENSION_ID);
    await writeTestExtension(directory, {
      ...THEME_MANIFEST,
      contributes: { themes: [THEME_MANIFEST.contributes.themes[0]] },
    });
    await mkdir(join(directory, "themes"));
    await symlink(join(scratch.path, "outside.json"), join(directory, "themes", "night.json"));
    const [entry] = await scanExtensionDirectory(
      join(scratch.path, "extensions"),
      APP_VERSION,
      "user",
    );
    assert.deepEqual(
      entry.errors.map((error) => [error.code, error.path]),
      [["PACKAGE_PATH_OUTSIDE_ROOT", "contributes.themes[0].path"]],
    );
    assert.deepEqual(entry.themes, []);
  } finally {
    await scratch.dispose();
  }
});

test("incompatible versions keep the manifest and report the reason", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(
      join(scratch.path, EXTENSION_ID),
      testManifest(EXTENSION_ID, { minAppVersion: "9.0.0" }),
    );
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(entry.validation, "incompatible");
    assert.equal(entry.manifest?.id, EXTENSION_ID);
    assert.equal(entry.errors[0].code, "APP_VERSION_TOO_OLD");
  } finally {
    await scratch.dispose();
  }
});

test("installed extensions report when the declaration exceeds the approved grants", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    await writeTestExtension(join(scratch.path, EXTENSION_ID), testManifest(EXTENSION_ID));
    const [entry] = await scanExtensionDirectory(scratch.path, APP_VERSION, "user");
    assert.equal(toInstalledExtension(entry, undefined).permissionApprovalRequired, false);
    assert.equal(
      toInstalledExtension(entry, {
        enabled: false,
        grantedPermissions: [],
        grantedHostPermissions: ["https://api.example.com"],
        lastActivatedVersion: "0.9.0",
      }).permissionApprovalRequired,
      true,
    );
    const approved = toInstalledExtension(entry, {
      enabled: true,
      grantedPermissions: ["context.project"],
      grantedHostPermissions: ["https://api.example.com"],
      lastActivatedVersion: null,
    });
    assert.equal(approved.permissionApprovalRequired, false);
    assert.equal(approved.enabled, true);
  } finally {
    await scratch.dispose();
  }
});

test("bundled and user directories merge with user copies winning and uninstalled bundled ones left out", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    const bundledDirectory = join(scratch.path, "bundled");
    const userDirectory = join(scratch.path, "user");
    for (const id of ["shared", "kept", "removed"]) {
      await writeTestExtension(join(bundledDirectory, id), testManifest(id));
    }
    await writeTestExtension(join(userDirectory, "shared"), testManifest("shared"));
    await writeTestExtension(join(userDirectory, "added"), testManifest("added"));

    const merged = mergeExtensionCatalogs(
      await scanExtensionDirectory(bundledDirectory, APP_VERSION, "bundled"),
      await scanExtensionDirectory(userDirectory, APP_VERSION, "user"),
      ["removed"],
    );

    assert.deepEqual(
      merged.map((entry) => [entry.id, entry.source, entry.directory]),
      [
        ["added", "user", join(userDirectory, "added")],
        ["kept", "bundled", join(bundledDirectory, "kept")],
        ["shared", "user", join(userDirectory, "shared")],
      ],
    );
    assert.equal(toInstalledExtension(merged[1], undefined).source, "bundled");

    // 卸载用户副本后内置副本重新出现。Removing the user copy brings the bundled copy back.
    await rm(join(userDirectory, "shared"), { recursive: true });
    const afterUninstall = mergeExtensionCatalogs(
      await scanExtensionDirectory(bundledDirectory, APP_VERSION, "bundled"),
      await scanExtensionDirectory(userDirectory, APP_VERSION, "user"),
      ["removed"],
    );
    assert.equal(
      afterUninstall.find((entry) => entry.id === "shared")?.directory,
      join(bundledDirectory, "shared"),
    );
  } finally {
    await scratch.dispose();
  }
});

test("available Server copies preserve instances from every Server source", async () => {
  const scratch = await createScratchDirectory("catalog-server-sources");
  try {
    const userDirectory = join(scratch.path, "user");
    await writeTestExtension(join(userDirectory, EXTENSION_ID), testManifest(EXTENSION_ID));
    const [userEntry] = await scanExtensionDirectory(userDirectory, APP_VERSION, "user");
    const serverEntries = ["server-a", "server-b"].map((instanceId, index) => ({
      ...userEntry,
      instanceId,
      origin: { serverId: instanceId, userId: "user-a" },
      releaseHash: String(index + 1).repeat(64),
      source: "server" as const,
      serverAvailable: true,
    }));

    const merged = mergeExtensionCatalogs([], [userEntry], [], serverEntries);

    assert.deepEqual(
      merged.map((entry) => entry.instanceId),
      ["server-a", "server-b"],
    );
  } finally {
    await scratch.dispose();
  }
});

test("an active Server copy takes precedence over a local copy with the same id", async () => {
  const scratch = await createScratchDirectory("catalog-server-copy");
  try {
    const localDirectory = join(scratch.path, "local");
    const serverDirectory = join(scratch.path, "server");
    await writeTestExtension(join(localDirectory, EXTENSION_ID), testManifest(EXTENSION_ID));
    await writeTestExtension(
      join(serverDirectory, EXTENSION_ID),
      testManifest(EXTENSION_ID, { version: "2.0.0" }),
    );
    const server = (await scanExtensionDirectory(serverDirectory, APP_VERSION, "server")).map(
      (entry) => ({
        ...entry,
        instanceId: "server-" + "a".repeat(64),
        origin: { serverId: "server-a", userId: "user-a" },
        releaseHash: "b".repeat(64),
        serverAvailable: true,
      }),
    );

    const merged = mergeExtensionCatalogs(
      [],
      await scanExtensionDirectory(localDirectory, APP_VERSION, "user"),
      [],
      server,
    );

    assert.equal(merged.length, 1);
    assert.equal(merged[0].source, "server");
    assert.equal(merged[0].instanceId, server[0].instanceId);
    assert.equal((await scanExtensionDirectory(localDirectory, APP_VERSION, "user")).length, 1);
  } finally {
    await scratch.dispose();
  }
});

test("a missing bundled directory scans as empty", async () => {
  const scratch = await createScratchDirectory("catalog");
  try {
    assert.deepEqual(
      await scanExtensionDirectory(join(scratch.path, "absent"), APP_VERSION, "bundled"),
      [],
    );
  } finally {
    await scratch.dispose();
  }
});
