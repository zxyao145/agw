// 构建 extension 内置 SDK：单文件 ES module、单文件类型定义与 manifest 的 JSON Schema。
// Builds the built-in extension SDK: a single ES module, a single type definition file and the manifest JSON Schema.
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateDtsBundle } from "dts-bundle-generator";
import { build } from "esbuild";

import {
  checkThemeTokenNames,
  compileHostCss,
  extractThemeDefaults,
  loadThemeTokenNames,
} from "./host-theme-css.mjs";

const desktopDirectory = resolve(fileURLToPath(new URL("..", import.meta.url)));
// 只导出 connect、defineBackground、defineView 的浏览器入口。The browser entry exporting only connect, defineBackground and defineView.
const sdkEntry = resolve(
  desktopDirectory,
  "..",
  "packages",
  "extension-sdk",
  "src",
  "sdk",
  "index.ts",
);
const desktopApiVersions = [1, 2];

export const extensionSdkDirectory = join(desktopDirectory, "resources", "extension-sdk");

// 排版样式只有一份源文件，extension 通过 `/__agw/typography.css` 使用它的副本。
// Typography has a single source file; extensions use its copy through `/__agw/typography.css`.
const typographyStylesheet = resolve(
  desktopDirectory,
  "..",
  "packages",
  "components",
  "src",
  "ui-tokens",
  "typography.css",
);

export async function copyTypographyStylesheet(outputDirectory) {
  await copyFile(typographyStylesheet, join(outputDirectory, "typography.css"));
}

/**
 * 从宿主 CSS 提取默认变量样式表：extension 调用 `theme.apply()` 且宿主使用 CSS 主题时，SDK 把它放在主题样式表之前。
 * Extracts the default variable stylesheet from the host CSS; when an extension calls `theme.apply()` under a CSS theme,
 * the SDK places it before the theme stylesheet.
 */
export async function writeThemeDefaults(outputDirectory) {
  const stylesheets = await compileHostCss();
  const names = await loadThemeTokenNames();
  checkThemeTokenNames(stylesheets, names, "The host CSS");
  await writeFile(
    join(outputDirectory, "theme-defaults.css"),
    extractThemeDefaults(stylesheets, names),
    "utf8",
  );
}

export async function buildExtensionSdk() {
  // SDK 的 tsconfig 把 `@agw/execution-types` 映射到源码，这些类型因此作为本地文件打包进 sdk.d.ts。
  // The SDK tsconfig maps `@agw/execution-types` to its sources, so those types are bundled into sdk.d.ts as local files.
  const [declarations] = generateDtsBundle(
    [{ filePath: sdkEntry, output: { noBanner: true, exportReferencedTypes: true } }],
    { preferredConfigPath: join(desktopDirectory, "scripts", "extension-sdk-dts.tsconfig.json") },
  );

  const schemaModule = join(
    desktopDirectory,
    ".scratch",
    "extension-sdk-build",
    "manifest-schema.mjs",
  );
  await build({
    entryPoints: [join(desktopDirectory, "src", "shared", "extension-manifest.ts")],
    outfile: schemaModule,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node24",
    logLevel: "warning",
  });
  const { extensionManifestJsonSchema } = await import(
    `${pathToFileURL(schemaModule).href}?t=${Date.now()}`
  );
  const schema = `${JSON.stringify(extensionManifestJsonSchema(), null, 2)}\n`;
  for (const apiVersion of desktopApiVersions) {
    const outputDirectory = join(extensionSdkDirectory, `v${apiVersion}`);
    await rm(outputDirectory, { recursive: true, force: true });
    await mkdir(outputDirectory, { recursive: true });
    await build({
      entryPoints: [sdkEntry],
      outfile: join(outputDirectory, "sdk.js"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      logLevel: "warning",
      define: { __AGW_DESKTOP_API_VERSION__: String(apiVersion) },
    });
    await writeFile(join(outputDirectory, "sdk.d.ts"), declarations, "utf8");
    await writeFile(join(outputDirectory, "manifest.schema.json"), schema, "utf8");
    await copyTypographyStylesheet(outputDirectory);
    await writeThemeDefaults(outputDirectory);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildExtensionSdk();
}
