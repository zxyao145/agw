// extension 网络限制的集成测试：先构建主进程与 SDK，再在 Electron 中运行测试入口。
// Integration test for extension network limits: build main and the SDK, then run the entry in Electron.
import { spawn } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import electron from "electron";
import { build } from "esbuild";

import { buildDesktopMain } from "./build-main.mjs";
import { buildExtensionSdk } from "./build-extension-sdk.mjs";

const directory = resolve(".scratch/extension-network-build");
await mkdir(resolve(directory, "extension-host"), { recursive: true });
await buildDesktopMain();
await buildExtensionSdk();
await copyFile("dist/extension-host/index.js", resolve(directory, "extension-host/index.js"));
const entry = resolve(directory, "main", "index.cjs");
await build({
  entryPoints: ["src/main/extension-network.integration.ts"],
  outfile: entry,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  external: ["electron"],
  logLevel: "warning",
});
await build({
  entryPoints: ["renderer/src/runtime/extensions/extension-network.workbench.ts"],
  outfile: resolve(directory, "workbench.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome152",
  alias: { "@desktop": resolve("src") },
  logLevel: "warning",
});
for (const args of [
  ["--iframe"],
  ["--iframe", "--server-extension"],
  [],
  ["--server-extension"],
  ["--iframe", "--interrupt-storage"],
  ["--iframe", "--resume-storage"],
]) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(electron, [entry, ...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolvePromise()
        : reject(new Error(`Extension network tests exited with code ${code}.`)),
    );
  });
}
