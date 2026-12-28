import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { app, autoUpdater, net } from "electron";

import type { DesktopUpdateProgress } from "../../shared/contracts";
import { waitForUpdatedServer, type DaemonManager } from "../daemon/daemon-manager";
import { parseDesktopPackageMetadata, type DesktopPackageMetadata } from "../package-metadata";
import {
  checkForDesktopUpdate,
  type DesktopFetcher,
  type DesktopUpdateCheckOptions,
} from "./github-release-updater";
import { downloadDesktopUpdate, serveMacUpdate } from "./update-download";

const execute = promisify(execFile);

function stageNativeUpdate(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      autoUpdater.off("error", failed);
      autoUpdater.off("update-not-available", unavailable);
      autoUpdater.off("update-downloaded", downloaded);
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const unavailable = () => failed(new Error("The installer found no applicable update."));
    const downloaded = () => {
      cleanup();
      resolve();
    };
    autoUpdater.once("error", failed);
    autoUpdater.once("update-not-available", unavailable);
    autoUpdater.once("update-downloaded", downloaded);
    try {
      autoUpdater.setFeedURL({ url });
      autoUpdater.checkForUpdates();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

async function startPortableInstaller(directory: string, version: string): Promise<void> {
  const unpacked = join(directory, "package");
  const metadata = parseDesktopPackageMetadata(
    JSON.parse(await readFile(join(unpacked, "resources", "package-flavor.json"), "utf8")),
  );
  if (metadata.packageFlavor !== "client" || metadata.appVersion !== version)
    throw new Error("The portable update does not match this installation.");
  await access(join(unpacked, "agw-desktop.exe"));
  const script = join(directory, "update-portable.ps1");
  await copyFile(join(process.resourcesPath, "update-portable.ps1"), script);
  const installer = spawn(
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-File", script, String(process.pid)],
    {
      cwd: dirname(process.execPath),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  await once(installer, "spawn");
  const ready = await Promise.race([
    once(installer.stdout, "data").then(([chunk]) => String(chunk).trim() === "ready"),
    once(installer, "exit").then(() => false),
  ]);
  installer.stdout.destroy();
  installer.unref();
  if (!ready) throw new Error("Could not start the portable update helper.");
}

function pendingUpdateFile(): string {
  return join(app.getPath("userData"), "pending-update.json");
}

export async function verifyDesktopUpdate(current: DesktopPackageMetadata): Promise<void> {
  const file = pendingUpdateFile();
  const expected = parseDesktopPackageMetadata(JSON.parse(await readFile(file, "utf8")));
  await rm(file);
  if (
    current.appVersion !== expected.appVersion ||
    current.packageFlavor !== expected.packageFlavor
  )
    throw new Error(
      `Agw Desktop ${expected.appVersion} (${expected.packageFlavor}) was not installed.`,
    );
  if (current.packageFlavor === "full") await waitForUpdatedServer(current.appVersion);
}

export function hasPendingUpdate(): boolean {
  return existsSync(pendingUpdateFile());
}

export async function installDesktopUpdate(
  options: DesktopUpdateCheckOptions,
  version: string,
  daemon: DaemonManager,
  report: (progress: DesktopUpdateProgress) => void,
  beforeInstall: () => void,
  beforeRestart: () => void,
): Promise<void> {
  if (!app.isPackaged) throw new Error("Install updates from a packaged copy of Agw Desktop.");
  // 主进程重新选择发布文件，页面只能指定已显示的版本号。
  // Resolve the asset again in main. The renderer supplies only the displayed version.
  const fetcher: DesktopFetcher = (input, init) => net.fetch(input, init);
  const release = await checkForDesktopUpdate(fetcher, options);
  if (release.status !== "available" || release.latestVersion !== version || !release.asset)
    throw new Error("This update is no longer available. Check for updates again.");
  const portable = options.platform === "win32" && options.windowsDistribution === "portable";
  const root = portable ? dirname(process.execPath) : app.getPath("userData");
  const directory = await mkdtemp(join(root, ".agw-update-"));
  const archive = join(directory, release.asset.name);
  const unpacked = join(directory, "package");
  let handedOff = false;
  try {
    await downloadDesktopUpdate(fetcher, release.asset, archive, (percent) =>
      report({ phase: "downloading", percent }),
    );
    report({ phase: "installing" });
    if (options.platform === "win32") {
      await mkdir(unpacked);
      await execute(
        join(process.env.SystemRoot!, "System32", "tar.exe"),
        ["-xf", archive, "-C", unpacked],
        { windowsHide: true },
      );
      if (!portable) {
        await access(join(unpacked, "RELEASES"));
        await access(join(unpacked, `agw_desktop-${version}-full.nupkg`));
      }
    } else if (options.platform === "linux") {
      await access("/usr/bin/pkexec");
      const { stdout } = await execute("/usr/bin/dpkg-deb", ["--field", archive, "Package"]);
      if (stdout.trim() !== "agw-desktop") throw new Error("Unexpected Debian update package.");
    }
    beforeInstall();
    await writeFile(
      pendingUpdateFile(),
      JSON.stringify({ appVersion: version, packageFlavor: options.packageFlavor }),
    );
    try {
      if (options.packageFlavor === "full") await daemon.stopForUpdate();
      if (options.platform === "darwin") {
        await serveMacUpdate(archive, release.asset.size, version, stageNativeUpdate);
      } else if (options.platform === "linux") {
        await execute("/usr/bin/pkexec", ["/usr/bin/dpkg", "--install", archive]);
      } else if (portable) {
        await startPortableInstaller(directory, version);
        handedOff = true;
      } else {
        await stageNativeUpdate(unpacked);
      }
    } catch (error) {
      if (options.packageFlavor === "full") await daemon.install();
      await rm(pendingUpdateFile(), { force: true });
      throw error;
    }
  } finally {
    if (!handedOff) {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch((error) =>
        console.warn("Unable to remove the Desktop update directory", error),
      );
    }
  }
  report({ phase: "restarting" });
  beforeRestart();
  if (portable) app.quit();
  else if (options.platform === "linux") {
    app.relaunch();
    app.quit();
  } else autoUpdater.quitAndInstall();
}
