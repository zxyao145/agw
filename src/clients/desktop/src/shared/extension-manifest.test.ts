import assert from "node:assert/strict";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  evaluateExtensionManifest,
  extensionManifestJsonSchema,
  manifestPackagePaths,
} from "./extension-manifest";
import {
  matchesConnectTarget,
  matchesHostPermissionHttpUrl,
  parseHostPermission,
  toCspSource,
} from "./extension-host-permissions";

const APP_VERSION = "0.5.0";
const EXTENSION_ID = "01a173b5-526c-74d8-864c-1effa3c5a7ce";

function sampleManifest(): Record<string, unknown> {
  return {
    $schema: "./agw/manifest.schema.json",
    manifestVersion: 1,
    id: EXTENSION_ID,
    name: "Hello World",
    version: "1.2.0",
    minAppVersion: "0.5.0",
    description: "Adds a greeting app.",
    author: "Agw",
    authorUrl: "https://example.com",
    icon: "icon.svg",
    background: "background.js",
    contributes: {
      commands: [{ id: "insert-greeting", title: "Insert greeting" }],
      ribbon: [
        {
          id: "open",
          title: "Hello",
          icon: "icon.svg",
          action: { type: "openMainView", view: "app" },
        },
        {
          id: "list",
          title: "Greetings",
          icon: "Hand",
          action: { type: "toggleSidebarView", view: "list" },
        },
      ],
      sidebarViews: [{ id: "list", title: "Greetings", icon: "Hand", entry: "sidebar.html" }],
      mainViews: [
        {
          id: "app",
          title: "Hello",
          icon: "icon.svg",
          entry: "index.html",
          retainContextWhenHidden: true,
        },
      ],
      settings: { entry: "settings.html" },
      chat: {
        composerActions: [
          {
            id: "greet",
            title: "Insert greeting",
            icon: "Hand",
            action: { type: "command", command: "insert-greeting" },
          },
        ],
        messageActions: [
          {
            id: "open-in-app",
            title: "Open in Hello",
            icon: "icon.svg",
            action: { type: "openMainView", view: "app" },
          },
        ],
        conversationActions: [],
      },
      explorerActions: [],
      fileViewers: [
        {
          id: "preview",
          title: "Preview",
          icon: "BookOpen",
          patterns: ["*.md", "README"],
          entry: "preview.html",
        },
      ],
    },
    permissions: ["context.project", "fs.cloud.read", "chat.composer"],
    hostPermissions: ["https://api.example.com"],
  };
}

function sampleManifestV2(): Record<string, unknown> {
  return {
    manifestVersion: 2,
    id: EXTENSION_ID,
    name: "calendar",
    displayName: "Calendar",
    version: "1.0.0",
    targets: 3,
    files: {
      "desktop/index.html": "a".repeat(64),
      "server/Calendar.Extension.dll": "b".repeat(64),
    },
    desktop: {
      apiVersion: 1,
      minHostVersion: "0.5.0",
      permissions: ["context.project"],
      contributes: {
        mainViews: [
          { id: "appointments", title: "Calendar", icon: "Calendar", entry: "desktop/index.html" },
        ],
      },
    },
    server: {
      apiVersion: 1,
      entryAssembly: "server/Calendar.Extension.dll",
      entryType: "Calendar.Extension.Entry",
    },
  };
}

function withServerPermissions(permissions: unknown): Record<string, unknown> {
  const manifest = sampleManifestV2();
  (manifest.server as Record<string, unknown>).permissions = permissions;
  return manifest;
}

function withChange(change: (manifest: Record<string, unknown>) => void): Record<string, unknown> {
  const manifest = sampleManifest();
  change(manifest);
  return manifest;
}

function contributes(manifest: Record<string, unknown>): Record<string, unknown> {
  return manifest.contributes as Record<string, unknown>;
}

function errorCodes(raw: unknown): string[] {
  return evaluateExtensionManifest(raw, APP_VERSION).errors.map((error) => error.code);
}

test("a complete manifest passes validation", () => {
  const result = evaluateExtensionManifest(sampleManifest(), APP_VERSION);
  assert.deepEqual(result.errors, []);
  assert.equal(result.validation, "valid");
  assert.equal(result.manifest?.id, EXTENSION_ID);
});

test("a manifest v2 uses Desktop-specific contributions while preserving its technical name", () => {
  const result = evaluateExtensionManifest(sampleManifestV2(), APP_VERSION);

  assert.deepEqual(result.errors, []);
  assert.equal(result.validation, "valid");
  assert.equal(result.manifest?.name, "calendar");
  assert.equal(result.manifest?.displayName, "Calendar");
  assert.deepEqual(manifestPackagePaths(result.manifest!), [
    { path: "desktop/index.html", field: "contributes.mainViews[0].entry", kind: "entry" },
  ]);
});

test("a manifest v2 accepts the TaskPilot and Feishu Server permission objects", () => {
  const manifests = [
    ["TaskPilot", { events: { publish: ["taskpilot.*"], publishRoot: true } }],
    ["Feishu", { events: { publish: [], publishRoot: false } }],
  ] as const;

  for (const [name, permissions] of manifests) {
    const result = evaluateExtensionManifest(withServerPermissions(permissions), APP_VERSION);

    assert.deepEqual(result.errors, [], name);
    assert.equal(result.validation, "valid", name);
  }
});

test("a manifest v2 rejects malformed Server event permissions", () => {
  const cases = [
    ["permissions array", ["taskpilot.*"]],
    ["events array", { events: [] }],
    ["publish string", { events: { publish: "taskpilot.*", publishRoot: true } }],
    ["publishRoot string", { events: { publish: ["taskpilot.*"], publishRoot: "true" } }],
    [
      "unknown event permission",
      { events: { publish: ["taskpilot.*"], publishRoot: true, unknownPermission: true } },
    ],
  ] as const;

  for (const [name, permissions] of cases) {
    const result = evaluateExtensionManifest(withServerPermissions(permissions), APP_VERSION);

    assert.equal(result.validation, "invalid", name);
    assert.ok(
      result.errors.some(
        (error) =>
          error.path === "server.permissions" || error.path?.startsWith("server.permissions."),
      ),
      name,
    );
  }
});

test("manifest v2 preserves unknown top-level and Server metadata", () => {
  const raw = sampleManifestV2();
  const topLevelMetadata = { owner: "Agw", flags: ["future"] };
  const serverMetadata = { capabilities: ["calendar"] };
  raw.metadata = topLevelMetadata;
  (raw.server as Record<string, unknown>).metadata = serverMetadata;

  const result = evaluateExtensionManifest(raw, APP_VERSION);

  assert.deepEqual(result.errors, []);
  assert.ok(result.manifest?.server);
  assert.deepEqual(
    (result.manifest as unknown as Record<string, unknown>).metadata,
    topLevelMetadata,
  );
  assert.deepEqual(
    (result.manifest.server as unknown as Record<string, unknown>).metadata,
    serverMetadata,
  );
});

test("manifest v2 reports unsupported target flags", () => {
  const manifest = sampleManifestV2();
  manifest.targets = 16;

  assert.ok(errorCodes(manifest).includes("INVALID_TARGET"));
});

test("Server host requirements do not decide Desktop compatibility", () => {
  const raw = sampleManifestV2();
  (raw.server as Record<string, unknown>).minHostVersion = "99.0.0";

  const result = evaluateExtensionManifest(raw, APP_VERSION);

  assert.deepEqual(result.errors, []);
  assert.equal(result.validation, "valid");
  assert.ok(result.manifest?.server);
  assert.equal((result.manifest.server as Record<string, unknown>).minHostVersion, "99.0.0");
});

test("manifest v2 requires a Desktop target and file checksums", () => {
  const noDesktopTargetManifest = sampleManifestV2();
  noDesktopTargetManifest.targets = 1;
  const noDesktopTarget = evaluateExtensionManifest(noDesktopTargetManifest, APP_VERSION);
  assert.ok(noDesktopTarget.errors.some((error) => error.code === "DESKTOP_TARGET_REQUIRED"));

  const missingChecksumsManifest = sampleManifestV2();
  delete missingChecksumsManifest.files;
  const missingChecksums = evaluateExtensionManifest(missingChecksumsManifest, APP_VERSION);
  assert.ok(missingChecksums.errors.some((error) => error.code === "FILE_CHECKSUMS_REQUIRED"));
});

test("Desktop API version is checked independently from the manifest format", () => {
  const manifest = sampleManifestV2();
  (manifest.desktop as { apiVersion: number }).apiVersion = 2;
  assert.equal(evaluateExtensionManifest(manifest, APP_VERSION).validation, "valid");
  (manifest.desktop as { apiVersion: number }).apiVersion = 3;
  const result = evaluateExtensionManifest(manifest, APP_VERSION);

  assert.equal(result.validation, "incompatible");
  assert.equal(result.errors[0].code, "DESKTOP_API_VERSION_TOO_NEW");
});

test("extension ids must be lowercase GUID v7", () => {
  for (const id of [
    "hello-world",
    "host",
    "data",
    "packages",
    EXTENSION_ID.toUpperCase(),
    // version 4。Version 4.
    "0199c1f2-8f1a-4b2c-9d3e-1234567890ab",
    // variant 不是 RFC 9562。A variant other than RFC 9562.
    "01a173b5-526c-74d8-c64c-1effa3c5a7ce",
    EXTENSION_ID.replaceAll("-", ""),
    `{${EXTENSION_ID}}`,
    ` ${EXTENSION_ID}`,
  ]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (manifest.id = id)),
      APP_VERSION,
    );
    assert.equal(result.validation, "invalid", id);
    assert.deepEqual(
      result.errors.map((error) => error.path),
      ["id"],
      id,
    );
  }
  for (const id of [EXTENSION_ID, "01a173c2-a2d2-7731-8616-73338f39b8b2"]) {
    assert.deepEqual(errorCodes(withChange((manifest) => (manifest.id = id))), [], id);
  }
});

test("host is reserved for the host's conversations as an extension name", () => {
  for (const name of ["host", "Host", " HOST "]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (manifest.name = name)),
      APP_VERSION,
    );
    assert.equal(result.validation, "invalid", name);
    assert.deepEqual(
      result.errors.map((error) => error.path),
      ["name"],
      name,
    );
  }
  for (const name of ["Host Tools", "My host", "hosts"]) {
    assert.deepEqual(errorCodes(withChange((manifest) => (manifest.name = name))), [], name);
  }
});

test("unknown top-level and contributes fields are rejected with their paths", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => {
      manifest.permision = [];
      contributes(manifest).views = [];
    }),
    APP_VERSION,
  );
  assert.equal(result.validation, "invalid");
  assert.deepEqual(result.errors.map((error) => [error.code, error.path]).sort(), [
    ["UNKNOWN_FIELD", "contributes.views"],
    ["UNKNOWN_FIELD", "permision"],
  ]);
});

test("package paths cannot leave the root or use the reserved __agw prefix", () => {
  for (const background of [
    "../background.js",
    "/background.js",
    "lib/../background.js",
    "./background.js",
    "__agw/background.js",
    "lib\\background.js",
    "lib//background.js",
  ]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (manifest.background = background)),
      APP_VERSION,
    );
    assert.equal(result.validation, "invalid", background);
    assert.equal(result.errors[0]?.path, "background", background);
  }
  const entry = evaluateExtensionManifest(
    withChange((manifest) => {
      (contributes(manifest).mainViews as Record<string, unknown>[])[0].entry = "../index.html";
    }),
    APP_VERSION,
  );
  assert.equal(entry.errors[0]?.path, "contributes.mainViews[0].entry");
});

test("entry, background and icon files need the allowed extensions", () => {
  assert.deepEqual(errorCodes(withChange((manifest) => (manifest.background = "background.ts"))), [
    "INVALID_FIELD",
  ]);
  assert.deepEqual(errorCodes(withChange((manifest) => (manifest.icon = "icon.gif"))), [
    "INVALID_FIELD",
  ]);
  assert.deepEqual(
    errorCodes(withChange((manifest) => (manifest.background = "background.mjs"))),
    [],
  );
  for (const icon of ["icon.png", "icon.jpg", "icon.jpeg", "icon.webp"]) {
    assert.deepEqual(errorCodes(withChange((manifest) => (manifest.icon = icon))), [], icon);
  }
});

test("actions must reference declared views and commands", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => {
      const ribbon = contributes(manifest).ribbon as Record<string, unknown>[];
      ribbon[0].action = { type: "openMainView", view: "missing" };
      ribbon[1].action = { type: "toggleSidebarView", view: "app" };
      const chat = contributes(manifest).chat as Record<string, Record<string, unknown>[]>;
      chat.composerActions[0].action = { type: "command", command: "missing" };
    }),
    APP_VERSION,
  );
  assert.deepEqual(
    result.errors.map((error) => [error.code, error.path]),
    [
      ["UNKNOWN_VIEW", "contributes.ribbon[0].action.view"],
      ["UNKNOWN_VIEW", "contributes.ribbon[1].action.view"],
      ["UNKNOWN_COMMAND", "contributes.chat.composerActions[0].action.command"],
    ],
  );
});

test("command actions require a background script", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => delete manifest.background),
    APP_VERSION,
  );
  assert.deepEqual(
    result.errors.map((error) => [error.code, error.path]),
    [["BACKGROUND_REQUIRED", "contributes.chat.composerActions[0].action"]],
  );
});

test("duplicate ids and permissions are rejected", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => {
      const commands = contributes(manifest).commands as Record<string, unknown>[];
      commands.push({ id: "insert-greeting", title: "Again" });
      manifest.permissions = ["execution", "execution"];
      manifest.hostPermissions = ["https://a.example.com", "https://a.example.com"];
    }),
    APP_VERSION,
  );
  assert.deepEqual(
    result.errors.map((error) => [error.code, error.path]),
    [
      ["DUPLICATE_ID", "contributes.commands[1].id"],
      ["DUPLICATE_VALUE", "permissions[1]"],
      ["DUPLICATE_VALUE", "hostPermissions[1]"],
    ],
  );
});

test("chat.observe is a valid permission", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => {
      manifest.permissions = ["chat.composer", "chat.observe"];
    }),
    APP_VERSION,
  );
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.manifest?.permissions, ["chat.composer", "chat.observe"]);
});

test("file viewers need name patterns without path separators", () => {
  const viewer = (manifest: Record<string, unknown>) =>
    (contributes(manifest).fileViewers as Record<string, unknown>[])[0];
  assert.deepEqual(errorCodes(withChange((manifest) => (viewer(manifest).patterns = []))), [
    "INVALID_FIELD",
  ]);
  assert.deepEqual(
    errorCodes(withChange((manifest) => (viewer(manifest).patterns = ["docs/*.md"]))),
    ["INVALID_FIELD"],
  );
  assert.deepEqual(
    errorCodes(withChange((manifest) => (viewer(manifest).patterns = ["*.md\\x"]))),
    ["INVALID_FIELD"],
  );
  assert.deepEqual(
    errorCodes(
      withChange((manifest) => (viewer(manifest).patterns = ["*.excalidraw", "?.txt", "*"])),
    ),
    [],
  );
  const duplicate = evaluateExtensionManifest(
    withChange((manifest) => (viewer(manifest).patterns = ["*.md", "*.md"])),
    APP_VERSION,
  );
  assert.deepEqual(
    duplicate.errors.map((error) => [error.code, error.path]),
    [["DUPLICATE_VALUE", "contributes.fileViewers[0].patterns[1]"]],
  );
});

test("file viewer priority accepts default and option only", () => {
  const viewer = (manifest: Record<string, unknown>) =>
    (contributes(manifest).fileViewers as Record<string, unknown>[])[0];
  for (const priority of ["default", "option"]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (viewer(manifest).priority = priority)),
      APP_VERSION,
    );
    assert.deepEqual(result.errors, [], priority);
    assert.equal(result.manifest?.contributes?.fileViewers?.[0].priority, priority);
  }
  assert.equal(
    evaluateExtensionManifest(sampleManifest(), APP_VERSION).manifest?.contributes?.fileViewers?.[0]
      .priority,
    undefined,
  );
  for (const priority of ["primary", "Option", "", 1, null]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (viewer(manifest).priority = priority)),
      APP_VERSION,
    );
    assert.deepEqual(
      result.errors.map((error) => [error.code, error.path]),
      [["INVALID_FIELD", "contributes.fileViewers[0].priority"]],
      String(priority),
    );
  }
});

test("sidebar views, main views and file viewers cannot share an id", () => {
  const result = evaluateExtensionManifest(
    withChange((manifest) => {
      (contributes(manifest).fileViewers as Record<string, unknown>[])[0].id = "app";
      (contributes(manifest).sidebarViews as Record<string, unknown>[]).push({
        id: "app",
        title: "Hello",
        icon: "Hand",
        entry: "sidebar.html",
      });
    }),
    APP_VERSION,
  );
  assert.deepEqual(
    result.errors.map((error) => [error.code, error.path]),
    [
      ["DUPLICATE_ID", "contributes.mainViews[0].id"],
      ["DUPLICATE_ID", "contributes.fileViewers[0].id"],
    ],
  );
});

test("only HTTPS allows a wildcard host and the port still limits CONNECT", () => {
  for (const [pattern, ports] of [
    ["https://*", [443]],
    ["https://*:8443", [8443]],
    ["https://*:*", [443, 8443, 80]],
  ] as const) {
    const permission = parseHostPermission(pattern)!;
    assert.equal(permission.host, "*");
    assert.equal(toCspSource(permission), pattern);
    for (const port of [443, 8443, 80]) {
      const allowed = ports.some((value) => value === port);
      assert.equal(matchesConnectTarget([permission], "cdn.example.org", port), allowed);
      assert.equal(
        matchesHostPermissionHttpUrl([permission], `https://example.org:${port}/a`),
        allowed,
      );
      assert.equal(
        matchesHostPermissionHttpUrl([permission], `http://example.org:${port}/a`),
        false,
      );
    }
  }
});

test("host permissions accept origins and reject paths, unsafe schemes and IP wildcards", () => {
  for (const value of [
    "https://api.example.com",
    "http://localhost:3000",
    "wss://*.example.com",
    "ws://127.0.0.1:*",
    "https://intranet",
    "https://api.example.com:8443",
    "https://*",
    "https://*:8443",
    "https://*:*",
  ]) {
    assert.deepEqual(
      errorCodes(withChange((manifest) => (manifest.hostPermissions = [value]))),
      [],
      value,
    );
  }
  for (const value of [
    "https://api.example.com/path",
    "https://api.example.com/",
    "*",
    "http://*",
    "http://*:*",
    "ws://*:8443",
    "wss://*",
    "https://*.com",
    "https://*.1.2.3",
    "https://*.127.0.0.1",
    "ftp://example.com",
    "https://example.com:0",
    "https://example.com:65536",
    "https://Example.com",
    "https://[::1]",
  ]) {
    const result = evaluateExtensionManifest(
      withChange((manifest) => (manifest.hostPermissions = [value])),
      APP_VERSION,
    );
    assert.equal(result.validation, "invalid", value);
    assert.equal(result.errors[0]?.path, "hostPermissions[0]", value);
  }
});

test("host permissions match connect targets by host and port", () => {
  const permissions = ["https://api.example.com", "http://*.example.net:8080"].map((value) =>
    parseHostPermission(value)!,
  );
  assert.equal(matchesConnectTarget(permissions, "api.example.com", 443), true);
  assert.equal(matchesConnectTarget(permissions, "api.example.com", 80), false);
  assert.equal(matchesConnectTarget(permissions, "a.b.example.net", 8080), true);
  assert.equal(matchesConnectTarget(permissions, "example.net", 8080), false);
});

test("manifest versions outside the supported range are incompatible", () => {
  const old = evaluateExtensionManifest(
    withChange((manifest) => (manifest.manifestVersion = 0)),
    APP_VERSION,
  );
  assert.equal(old.validation, "incompatible");
  assert.equal(old.errors[0].code, "MANIFEST_VERSION_UNSUPPORTED");
  assert.equal(
    old.errors[0].message,
    "This extension uses manifest format 0. This Desktop supports format 1 and later.",
  );

  const newer = evaluateExtensionManifest(
    withChange((manifest) => {
      manifest.manifestVersion = 3;
      manifest.futureField = true;
    }),
    APP_VERSION,
  );
  assert.equal(newer.validation, "incompatible");
  assert.deepEqual(
    newer.errors.map((error) => error.code),
    ["MANIFEST_VERSION_TOO_NEW"],
  );
  assert.equal(newer.manifest, null);
});

test("minAppVersion above the running Desktop is incompatible, including preview builds", () => {
  const newer = evaluateExtensionManifest(
    withChange((manifest) => (manifest.minAppVersion = "0.6.0")),
    APP_VERSION,
  );
  assert.equal(newer.validation, "incompatible");
  assert.equal(newer.errors[0].code, "APP_VERSION_TOO_OLD");
  assert.equal(newer.manifest?.id, EXTENSION_ID);

  const preview = evaluateExtensionManifest(
    withChange((manifest) => (manifest.minAppVersion = "1.2.0")),
    "1.2.0-preview.1",
  );
  assert.equal(preview.validation, "incompatible");

  const release = evaluateExtensionManifest(
    withChange((manifest) => (manifest.minAppVersion = "1.2.0-preview.1")),
    "1.2.0",
  );
  assert.equal(release.validation, "valid");
  assert.deepEqual(errorCodes(withChange((manifest) => (manifest.minAppVersion = "1.2"))), [
    "INVALID_FIELD",
  ]);
});

test("version must be a semantic version", () => {
  assert.deepEqual(errorCodes(withChange((manifest) => (manifest.version = "1.2"))), [
    "INVALID_FIELD",
  ]);
  assert.deepEqual(errorCodes(withChange((manifest) => (manifest.version = "1.2.0-beta.1"))), []);
});

test("a manifest that contributes only themes is valid without a background or views", () => {
  const result = evaluateExtensionManifest(
    {
      manifestVersion: 1,
      id: EXTENSION_ID,
      name: "Only themes",
      version: "1.0.0",
      contributes: { themes: [{ id: "soft", title: "Soft", path: "themes/soft.json" }] },
    },
    APP_VERSION,
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.validation, "valid");
  assert.deepEqual(manifestPackagePaths(result.manifest!), [
    { path: "themes/soft.json", field: "contributes.themes[0].path", kind: "theme" },
  ]);
});

test("theme paths are package JSON or CSS files and theme ids are unique", () => {
  const withThemes = (themes: unknown[]) =>
    withChange((manifest) => (contributes(manifest).themes = themes));
  const pathErrors = (path: string) =>
    evaluateExtensionManifest(withThemes([{ id: "soft", title: "Soft", path }]), APP_VERSION)
      .errors;
  assert.deepEqual(pathErrors("themes/soft.json"), []);
  assert.deepEqual(pathErrors("themes/soft.css"), []);
  for (const path of [
    "themes/soft.scss",
    "themes/soft.html",
    "../soft.json",
    "/soft.css",
    "__agw/soft.css",
  ]) {
    assert.deepEqual(
      pathErrors(path).map((error) => [error.code, error.path]),
      [["INVALID_FIELD", "contributes.themes[0].path"]],
      path,
    );
  }
  assert.deepEqual(
    evaluateExtensionManifest(
      withThemes([
        { id: "soft", title: "Soft", path: "a.json" },
        { id: "soft", title: "Soft 2", path: "b.json" },
      ]),
      APP_VERSION,
    ).errors.map((error) => [error.code, error.path]),
    [["DUPLICATE_ID", "contributes.themes[1].id"]],
  );
});

test("package paths referenced by the manifest are listed with their fields", () => {
  const manifest = evaluateExtensionManifest(sampleManifest(), APP_VERSION).manifest!;
  assert.deepEqual(manifestPackagePaths(manifest), [
    { path: "icon.svg", field: "icon", kind: "icon" },
    { path: "background.js", field: "background", kind: "background" },
    { path: "icon.svg", field: "contributes.ribbon[0].icon", kind: "icon" },
    { path: "sidebar.html", field: "contributes.sidebarViews[0].entry", kind: "entry" },
    { path: "icon.svg", field: "contributes.mainViews[0].icon", kind: "icon" },
    { path: "index.html", field: "contributes.mainViews[0].entry", kind: "entry" },
    { path: "preview.html", field: "contributes.fileViewers[0].entry", kind: "entry" },
    { path: "settings.html", field: "contributes.settings.entry", kind: "entry" },
    { path: "icon.svg", field: "contributes.chat.messageActions[0].icon", kind: "icon" },
  ]);
});

test("the generated JSON Schema validates the same samples", () => {
  const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
  const validate = ajv.compile(extensionManifestJsonSchema());
  const taskPilotPermissions = withServerPermissions({
    events: { publish: ["taskpilot.*"], publishRoot: true },
  });
  const feishuPermissions = withServerPermissions({ events: { publish: [], publishRoot: false } });
  const malformedServerPermissions = withServerPermissions({
    events: { publish: "taskpilot.*", publishRoot: true },
  });
  const unknownServerEventPermission = withServerPermissions({
    events: { publish: ["taskpilot.*"], publishRoot: true, unknownPermission: true },
  });
  const samples: [string, Record<string, unknown>, boolean][] = [
    ["complete", sampleManifest(), true],
    ["unified v2", sampleManifestV2(), true],
    ["TaskPilot Server permissions", taskPilotPermissions, true],
    ["Feishu Server permissions", feishuPermissions, true],
    ["malformed Server event permissions", malformedServerPermissions, false],
    ["unknown Server event permission", unknownServerEventPermission, false],
    ["v2 metadata", { ...sampleManifestV2(), metadata: { owner: "Agw" } }, true],
    ["unknown field", withChange((manifest) => (manifest.permision = [])), false],
    [
      "unknown contributes field",
      withChange((manifest) => (contributes(manifest).views = [])),
      false,
    ],
    ["id name", withChange((manifest) => (manifest.id = "hello-world")), false],
    ["id host", withChange((manifest) => (manifest.id = "host")), false],
    ["uppercase id", withChange((manifest) => (manifest.id = EXTENSION_ID.toUpperCase())), false],
    [
      "id GUID v4",
      withChange((manifest) => (manifest.id = "0199c1f2-8f1a-4b2c-9d3e-1234567890ab")),
      false,
    ],
    ["reserved name host", withChange((manifest) => (manifest.name = " HOST ")), false],
    ["name containing host", withChange((manifest) => (manifest.name = "Host Tools")), true],
    [
      "file viewer pattern with a path",
      withChange(
        (manifest) =>
          ((contributes(manifest).fileViewers as Record<string, unknown>[])[0].patterns = [
            "a/*.md",
          ]),
      ),
      false,
    ],
    [
      "file viewer priority option",
      withChange(
        (manifest) =>
          ((contributes(manifest).fileViewers as Record<string, unknown>[])[0].priority = "option"),
      ),
      true,
    ],
    [
      "file viewer priority value",
      withChange(
        (manifest) =>
          ((contributes(manifest).fileViewers as Record<string, unknown>[])[0].priority =
            "primary"),
      ),
      false,
    ],
    ["path escape", withChange((manifest) => (manifest.background = "../background.js")), false],
    ["absolute path", withChange((manifest) => (manifest.background = "/background.js")), false],
    [
      "reserved path",
      withChange((manifest) => (manifest.background = "__agw/background.js")),
      false,
    ],
    [
      "host path",
      withChange((manifest) => (manifest.hostPermissions = ["https://a.example.com/x"])),
      false,
    ],
    ["bare wildcard", withChange((manifest) => (manifest.hostPermissions = ["*"])), false],
    [
      "IP wildcard",
      withChange((manifest) => (manifest.hostPermissions = ["https://*.1.2.3"])),
      false,
    ],
    [
      "unknown permission",
      withChange((manifest) => (manifest.permissions = ["fs.everything"])),
      false,
    ],
    [
      "action type",
      withChange((manifest) => {
        (contributes(manifest).ribbon as Record<string, unknown>[])[0].action = { type: "open" };
      }),
      false,
    ],
  ];
  for (const [name, sample, valid] of samples) {
    assert.equal(validate(sample), valid, name);
    assert.equal(
      evaluateExtensionManifest(sample, APP_VERSION).validation === "valid",
      valid,
      name,
    );
  }
});
