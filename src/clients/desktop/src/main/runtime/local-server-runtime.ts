import { statSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import type { LocalServerRuntime } from "../../shared/contracts";
import { getServerDataDirectory } from "./server-data-directory";

export function parseLocalServerRuntime(value: string): LocalServerRuntime | null {
  try {
    const runtime = JSON.parse(value) as Partial<LocalServerRuntime>;
    const url = new URL(runtime.baseUrl ?? "");
    const loopback =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (
      runtime.schemaVersion !== 1 ||
      runtime.apiMajorVersion !== 1 ||
      !Number.isSafeInteger(runtime.pid) ||
      !Number.isSafeInteger(runtime.port) ||
      runtime.port !== Number(url.port) ||
      url.protocol !== "http:" ||
      !loopback ||
      typeof runtime.serverVersion !== "string" ||
      typeof runtime.startedAt !== "string"
    ) {
      return null;
    }
    return runtime as LocalServerRuntime;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function readLocalServerRuntime(
  dataDirectory = getServerDataDirectory(),
): Promise<LocalServerRuntime | null> {
  try {
    const runtime = parseLocalServerRuntime(
      await readFile(join(dataDirectory, "runtime", "server.json"), "utf8"),
    );
    return runtime && isProcessAlive(runtime.pid) ? runtime : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function watchLocalServerRuntime(
  onChange: () => void,
  dataDirectory = getServerDataDirectory(),
): () => void {
  const runtime = join(dataDirectory, "runtime");
  let watcher: FSWatcher | undefined;

  // macOS 可能延迟报告订阅前的替换操作。macOS can report replacements made before subscription.
  function descriptorVersion(): string | undefined {
    try {
      const file = statSync(join(runtime, "server.json"), { bigint: true, throwIfNoEntry: false });
      return file ? `${file.ino}:${file.mtimeNs}:${file.size}` : undefined;
    } catch (error) {
      console.warn("Unable to inspect the local Server runtime", error);
      return undefined;
    }
  }

  // 首次启动时由 Server 创建目录。Watch the nearest existing parent until Server creates the directory.
  function subscribe(directory: string, name: string): void {
    try {
      let previous = directory === runtime ? descriptorVersion() : undefined;
      const active = watch(directory, (_, file) => {
        if (active !== watcher || (file !== null && file !== name)) return;
        if (directory !== runtime) {
          active.close();
          subscribe(runtime, "server.json");
        } else {
          const current = descriptorVersion();
          if (previous === current) return;
          previous = current;
        }
        onChange();
      });
      watcher = active;
      active.on("error", (error) => {
        active.close();
        console.warn("Unable to watch the local Server runtime", error);
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && dirname(directory) !== directory) {
        subscribe(dirname(directory), basename(directory));
        return;
      }
      console.warn("Unable to watch the local Server runtime", error);
    }
  }
  subscribe(runtime, "server.json");
  return () => {
    watcher?.close();
    watcher = undefined;
  };
}
