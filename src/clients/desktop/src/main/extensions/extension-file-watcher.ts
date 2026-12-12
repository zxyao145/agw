import { type FSWatcher, watch } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import type { ExtensionEvent } from "../../shared/contracts";
import { TEMPORARY_FILE_PATTERN } from "./extension-file-system";
import { ExtensionOperationError } from "./extension-ipc-result";
import { ExtensionResourceTracker, type ResourceOwner } from "./extension-resource-tracker";
import { ReadWriteLock } from "./read-write-lock";
import type { ReplacedFileRegistry } from "./replaced-file-registry";

export const MAX_WATCHERS_PER_EXTENSION = 32;

/** Agw 写入时的临时文件不报告。Agw's own temporary files are never reported. */
function isTemporaryFile(filename: string | null): boolean {
  return filename !== null && TEMPORARY_FILE_PATTERN.test(basename(filename));
}

/** 一个监听的状态，键都是 realpath 解析后的路径。One watch's state, keyed by resolved paths. */
type WatchState = {
  startedAt: number;
  generation: symbol;
  /** 按接收顺序处理监听事件。Processes watch events in arrival order. */
  events: ReadWriteLock;
  /** 已知存在的路径。Paths known to exist. */
  existing: Set<string>;
  /** 这个监听已经用过的替换记录编号。Replacement record numbers this watch already used. */
  usedReplacements: Map<string, number>;
};

/** 本地文件监听，每个 extension 最多 32 个。Local file watching, at most 32 per extension. */
export class ExtensionFileWatcher {
  private readonly watchers = new ExtensionResourceTracker<FSWatcher>((watcher) => watcher.close());
  private readonly registrations = new Map<
    string,
    { owner: ResourceOwner; watchId: string; generation: symbol }
  >();

  public constructor(
    private readonly emit: (event: Extract<ExtensionEvent, { type: "file-change" }>) => void,
    private readonly replacedFiles: ReplacedFileRegistry,
  ) {}

  public async add(
    owner: ResourceOwner,
    watchId: string,
    path: string,
    recursive: boolean,
  ): Promise<symbol> {
    const isDirectory = (await stat(path)).isDirectory();
    const real = await realpath(path);
    const key = this.key(owner.extensionId, watchId);
    if (this.watchers.get(key)) throw new Error(`Resource ${key} is already registered.`);
    if (
      this.watchers.count((item) => item.extensionId === owner.extensionId) >=
      MAX_WATCHERS_PER_EXTENSION
    ) {
      throw new ExtensionOperationError(
        "ERR_TOO_MANY_WATCHERS",
        `An extension can watch at most ${MAX_WATCHERS_PER_EXTENSION} paths.`,
      );
    }
    const state: WatchState = {
      startedAt: Date.now(),
      generation: Symbol(),
      events: new ReadWriteLock(),
      existing: new Set(),
      usedReplacements: new Map(),
    };
    let watcher: FSWatcher;
    if (isDirectory) {
      // 按 realpath 解析后的目录检查文件，与替换记录的路径一致；事件仍使用请求的路径。
      // Files are checked under the resolved directory, matching the replacement records; events keep the requested path.
      watcher = watch(path, { recursive }, (eventType, filename) => {
        if (isTemporaryFile(filename)) return;
        const statPath = filename ? join(real, filename) : real;
        const uriPath = filename ? join(path, filename) : path;
        void state.events.write(() =>
          this.translate(owner, watchId, eventType, statPath, uriPath, state),
        );
      });
    } else {
      // 单个文件通过 realpath 解析后所在的目录监听，只取它的事件：原子写入用 rename 替换文件，直接监听文件会停留在旧的 inode 上。
      // realpath 解析符号链接，并给出磁盘上的大小写与 Unicode 形式，与目录事件中的文件名一致；事件仍使用请求的 URI。
      // A single file is watched through the directory of its real path, keeping only its events: atomic writes replace
      // the file by rename, and a watch on the file itself would stay on the old inode. realpath resolves symbolic links
      // and gives the on-disk case and Unicode form that directory events use; events keep the requested URI.
      const name = basename(real);
      state.existing.add(real);
      watcher = watch(dirname(real), (eventType, filename) => {
        if (isTemporaryFile(filename) || (filename && filename !== name)) return;
        void state.events.write(() => this.translate(owner, watchId, eventType, real, path, state));
      });
    }
    const generation = state.generation;
    this.watchers.add(key, owner, watcher);
    this.registrations.set(key, { owner, watchId, generation });
    watcher.on("error", () => this.remove(owner.extensionId, watchId, generation));
    return generation;
  }

  public remove(extensionId: string, watchId: string, generation?: symbol): void {
    const key = this.key(extensionId, watchId);
    const registration = this.registrations.get(key);
    if (!registration || (generation !== undefined && registration.generation !== generation))
      return;
    this.registrations.delete(key);
    this.watchers.remove(key);
  }

  public count(predicate: (owner: ResourceOwner) => boolean): number {
    return this.watchers.count(predicate);
  }

  public releasePage(frameId: string, pageId: string): void {
    this.releaseWhere((owner) => owner.frameId === frameId && owner.pageId === pageId);
  }

  public releaseFrame(extensionId: string, frameId: string): void {
    this.releaseWhere((owner) => owner.extensionId === extensionId && owner.frameId === frameId);
  }

  public releaseExtension(extensionId: string): void {
    this.releaseWhere((owner) => owner.extensionId === extensionId);
  }

  public releaseAll(): void {
    this.releaseWhere(() => true);
  }

  private releaseWhere(predicate: (owner: ResourceOwner) => boolean): void {
    for (const registration of this.registrations.values()) {
      if (predicate(registration.owner)) {
        this.remove(registration.owner.extensionId, registration.watchId, registration.generation);
      }
    }
  }

  private key(extensionId: string, watchId: string): string {
    return `${extensionId}\u0000${watchId}`;
  }

  /**
   * Agw 在时间窗内用 rename 替换了这个文件、并且这个监听还没有用过这条记录时返回 true，每条记录对每个监听只用一次。
   * 等待进行中的提交完成后读取记录。
   * True when Agw replaced this file with a rename within the window and this watch has not used that record yet; each
   * record is used once per watch. Reads records after any pending commit completes.
   */
  private async takeReplacement(statPath: string, state: WatchState): Promise<boolean> {
    const replacement = await this.replacedFiles.latest(statPath);
    if (replacement === null) {
      state.usedReplacements.delete(statPath);
      return false;
    }
    if (state.usedReplacements.get(statPath) === replacement) return false;
    state.usedReplacements.set(statPath, replacement);
    return true;
  }

  /**
   * 如果目录监听在 macOS 先收到新文件的 `change` 事件，仍按文件创建时间报告 created。Linux 的普通路径依据
   * 事件和已有路径判断，文件时间可能早于 `Date.now()`。
   * `statPath` 是检查是否存在的、经过 realpath 解析的路径，`uriPath` 是事件中报告的路径。
   * On macOS a new file may first produce a `change` event. Use its creation time to report created. On Linux
   * ordinary paths use the event and path state because file timestamps can lag `Date.now()`.
   * `statPath` is the resolved path checked for existence. Events report `uriPath`.
   */
  private async translate(
    owner: ResourceOwner,
    watchId: string,
    eventType: string,
    statPath: string,
    uriPath: string,
    state: WatchState,
  ): Promise<void> {
    let type: "created" | "changed" | "deleted";
    try {
      const info = await lstat(statPath);
      const replaced = await this.takeReplacement(statPath, state);
      const createdAt = info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs;
      const predatesWatch =
        (process.platform !== "linux" || info.isSymbolicLink()) && createdAt < state.startedAt;
      const linuxChange = process.platform === "linux" && eventType === "change";
      type =
        linuxChange || replaced || state.existing.has(statPath) || predatesWatch
          ? "changed"
          : "created";
      state.existing.add(statPath);
    } catch {
      await this.takeReplacement(statPath, state);
      type = "deleted";
      state.existing.delete(statPath);
    }
    const current = this.registrations.get(this.key(owner.extensionId, watchId));
    if (current?.generation !== state.generation) return;
    this.emit({
      type: "file-change",
      extensionId: owner.extensionId,
      frameId: owner.frameId,
      pageId: owner.pageId,
      watchId,
      event: { type, uri: pathToFileURL(uriPath).toString() },
    });
  }
}
