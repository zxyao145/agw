import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import electron from "electron";
import { build } from "esbuild";
import { build as buildExtension } from "vite";

import { floatingChatBuildOptions, mainBuildOptions } from "./build-main.mjs";
import { buildExtensionSdk, extensionSdkDirectory } from "./build-extension-sdk.mjs";

if (process.platform !== "darwin") throw new Error("The native input test requires macOS.");
const scratch = resolve(".scratch");
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(join(scratch, "extension-floating-button-"));
const entry = join(directory, "main.cjs");
const example = resolve("examples", "floating-translator");
const translator = JSON.parse(await readFile(join(example, "manifest.json"), "utf8"));

await Promise.all([
  build({ ...mainBuildOptions, outdir: join(directory, "dist") }),
  build({ ...floatingChatBuildOptions, outdir: join(directory, "dist", "floating-chat") }),
  build({
    ...mainBuildOptions,
    entryPoints: ["src/main/extension-floating-button.integration.ts"],
    outdir: undefined,
    outfile: entry,
  }),
  buildExtensionSdk(),
  buildExtension({
    configFile: join(example, "vite.config.mts"),
    build: { outDir: join(directory, "resources", "extensions", translator.id) },
  }),
  promisify(execFile)("xcrun", [
    "swiftc",
    "scripts/native-mouse.swift",
    "-o",
    join(directory, "native-mouse"),
  ]),
]);
await Promise.all([
  cp(extensionSdkDirectory, join(directory, "resources", "extension-sdk"), { recursive: true }),
  cp("renderer/out", join(directory, "resources", "renderer"), { recursive: true }),
  cp("assets", join(directory, "assets"), { recursive: true }),
]);

const [code, signal] = await once(
  spawn(electron, [entry], { stdio: "inherit", timeout: 60_000 }),
  "exit",
);
if (code !== 0)
  throw new Error(`Floating button test exited with ${signal ?? code}. Files: ${directory}`);
await rm(directory, { recursive: true, force: true });
