import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError, apiGet, apiStream } from "@agw/api";
import { createExtensionError } from "@agw/extension-sdk";
import { createParser } from "eventsource-parser";

import {
  type CloudAccess,
  type CloudFileSystem,
  type CloudLocation,
  formatCloudUri,
  parseCloudUri,
} from "../../renderer/src/runtime/extensions/cloud-file-system";
import {
  connectionChangedError,
  type ContextService,
} from "../../renderer/src/runtime/extensions/context-service";
import { decodeText, encodeText } from "../main/extensions/text-codec";
import type { DecodedText, EncodeTextOptions } from "../shared/contracts";

type Saved = {
  bytes: Uint8Array;
  sha256: string;
  decoded: Map<string, DecodedText>;
  stale: boolean;
  size: number;
};
type Read = {
  controller: AbortController;
  validateAfterReady?: boolean;
  waiters: number;
  result: Promise<Saved>;
};
type Watch = { controller: AbortController; ready: boolean };
type Change = {
  type: "ready" | "heartbeat" | "changed" | "directory" | "git" | "resync";
  path?: string;
};
export type DocumentChange = CloudLocation & {
  type: Change["type"] | "offline" | "revoked" | "saved";
};
export type DocumentRead = {
  uri: string;
  encoding?: string;
  knownSha256?: string;
  reload?: boolean;
};
export type DocumentWrite = EncodeTextOptions & {
  uri: string;
  text: string;
  expectedSha256: string | null;
};

const rootOf = (location: CloudLocation) => formatCloudUri({ ...location, path: "" });
const limit = 64 * 1024 * 1024;

/** 一个连接代次内只保留已保存字节。Only saved bytes are shared within one connection generation. */
export class ProjectDocumentStore {
  private readonly cache = new Map<string, Saved>();
  private readonly reads = new Map<string, Read>();
  private readonly writes = new Map<string, Promise<string>>();
  private readonly changedDuringWrite = new Set<string>();
  private readonly watchers = new Map<string, Watch>();
  private readonly roots = new Map<string, string>();
  private recentFiles: CloudLocation[] = [];
  private readonly unsubscribe: (() => void)[];
  private generation = 0;
  private lifetime = new AbortController();
  private bytes = 0;

  public get epoch() {
    return this.generation;
  }

  public get statistics() {
    return {
      files: this.cache.size,
      bytes: this.bytes,
      reads: this.reads.size,
      writes: this.writes.size,
      subscriptions: this.watchers.size,
      ready: [...this.watchers.values()].filter((watch) => watch.ready).length,
    };
  }

  public constructor(
    private readonly context: ContextService,
    private readonly cloud: CloudFileSystem,
    private readonly notify: (event: DocumentChange) => void,
  ) {
    let identity = this.scope();
    let serverId = context.snapshot().server.serverId;
    this.unsubscribe = [
      context.onConnectionChanged(() => this.clear()),
      context.subscribe(({ server }) => {
        const scope = this.scope();
        // 扩展目录可能在首次读取期间才解析出 Server ID。Only a change to an already resolved Server ID invalidates reads.
        if (scope !== identity || (serverId !== null && serverId !== server.serverId)) this.clear();
        serverId = server.serverId;
        identity = scope;
      }),
    ];
  }

  private scope() {
    const { server, user, project } = this.context.snapshot();
    return JSON.stringify([server.id, user?.id, project?.id]);
  }

  private clear() {
    this.generation++;
    this.lifetime.abort(connectionChangedError());
    this.lifetime = new AbortController();
    for (const watch of this.watchers.values()) watch.controller.abort();
    for (const read of this.reads.values()) read.controller.abort(connectionChangedError());
    this.watchers.clear();
    this.roots.clear();
    this.recentFiles = [];
    this.cache.clear();
    this.reads.clear();
    this.writes.clear();
    this.changedDuringWrite.clear();
    this.bytes = 0;
  }

  public dispose() {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.clear();
  }

  public resync() {
    for (const root of this.watchers.keys())
      this.invalidate({ ...parseCloudUri(root), type: "resync" });
  }

  private authorize(access: CloudAccess, uri: string, mode: "read" | "write", generation: number) {
    const location = this.cloud.checkAccess(access, uri, mode);
    const { project } = this.context.snapshot();
    if (
      generation !== this.generation ||
      !project ||
      project.id !== location.projectId ||
      !project.directories.some((d) => d.directoryId === location.directoryId)
    )
      throw connectionChangedError();
    return location;
  }

  public observe(owner: string, uri: string | null) {
    if (uri) {
      const location = this.authorize({ kind: "host" }, uri, "read", this.generation);
      if (owner === "visible") {
        this.recentFiles = [
          location,
          ...this.recentFiles.filter(
            (file) => file.directoryId !== location.directoryId || file.path !== location.path,
          ),
        ].slice(0, 50);
      }
      const root = rootOf(location);
      this.roots.set(owner, root);
      if (!this.watchers.has(root)) {
        const watch = { controller: new AbortController(), ready: false };
        this.watchers.set(root, watch);
        void this.watch({ ...location, path: "" }, watch);
      }
    } else this.roots.delete(owner);
    for (const [root, watch] of this.watchers) {
      if ([...this.roots.values()].includes(root)) continue;
      watch.controller.abort();
      this.watchers.delete(root);
      this.invalidate({ ...parseCloudUri(root), type: "resync" }, false);
    }
  }

  public async suggestFiles(access: CloudAccess, uri: string, query: string, signal: AbortSignal) {
    const generation = this.generation;
    const { projectId, directoryId, path } = this.authorize(access, uri, "read", generation);
    if (!query) {
      return this.recentFiles
        .filter((file) => file.directoryId === directoryId && file.path !== path)
        .map((file) => file.path);
    }
    const result = await this.context.request(
      (requestSignal) =>
        apiGet("/api/files/search", {
          params: {
            query: { projectId, directoryId: directoryId ?? undefined, keyword: query, limit: 100 },
          },
          signal: requestSignal,
        }),
      AbortSignal.any([signal, this.lifetime.signal]),
    );
    this.authorize(access, uri, "read", generation);
    return (result?.results ?? [])
      .filter((entry) => entry.type === "file" && entry.relativePath !== path)
      .map((entry) => entry.relativePath);
  }

  private async watch(root: CloudLocation, watch: Watch) {
    const signal = watch.controller.signal;
    let retry = 1000;
    let connected = false;
    while (!signal.aborted) {
      const controller = new AbortController();
      const expire = () => controller.abort();
      let timeout = setTimeout(expire, 45000);
      try {
        const response = await apiStream("/api/files/watch", {
          params: {
            query: { projectId: root.projectId, directoryId: root.directoryId ?? undefined },
          },
          signal: AbortSignal.any([signal, controller.signal]),
        });
        if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
          throw new Error("File change stream unavailable.");
        const parser = createParser({
          onEvent: ({ data }) => {
            if (signal.aborted) return;
            const event = JSON.parse(data) as Change;
            clearTimeout(timeout);
            timeout = setTimeout(expire, 45000);
            if (event.type === "heartbeat") return;
            if (event.type === "ready") {
              retry = 1000;
              watch.ready = true;
              if (!connected) {
                connected = true;
                const prefix = rootOf(root);
                for (const [uri, task] of this.reads) {
                  if (uri.startsWith(prefix)) task.validateAfterReady = true;
                }
                for (const [uri, saved] of this.cache) {
                  if (!uri.startsWith(prefix) || this.reads.has(uri)) continue;
                  saved.stale = true;
                  this.notify({ ...parseCloudUri(uri), type: "changed" });
                }
                return;
              }
            }
            this.invalidate({
              ...root,
              type: event.type === "ready" ? "resync" : event.type,
              path: event.path ?? "",
            });
          },
        });
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parser.feed(value);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (
          error instanceof ApiError &&
          ([401, 403].includes(error.status) ||
            (error.status === 404 && (error.body as { code?: number } | null)?.code === 4040007))
        ) {
          this.invalidate({ ...root, type: "revoked" });
        }
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
      if (signal.aborted) return;
      if (watch.ready || retry === 1000) this.invalidate({ ...root, type: "offline" });
      watch.ready = false;
      await delay(retry, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
      retry = Math.min(30000, retry * 2);
    }
  }

  public invalidate(event: DocumentChange, announce = true) {
    if (event.type !== "git") {
      const uri = formatCloudUri(event);
      const prefix = event.path ? uri + "/" : rootOf(event);
      for (const key of new Set([
        ...this.cache.keys(),
        ...this.reads.keys(),
        ...this.writes.keys(),
      ])) {
        if (key !== uri && !key.startsWith(prefix)) continue;
        if (announce && this.writes.has(key)) this.changedDuringWrite.add(key);
        const saved = this.cache.get(key);
        if (saved) saved.stale = true;
        // 读取完成时检查任务身份，过期结果只参与重试。An obsolete read retries without publishing its result.
        if (event.type === "revoked")
          this.reads
            .get(key)
            ?.controller.abort(createExtensionError("EACCES", "File access revoked."));
        this.reads.delete(key);
        if (event.type === "revoked") this.remove(key);
      }
    }
    if (announce) this.notify(event);
  }

  private remove(uri: string) {
    this.bytes -= this.cache.get(uri)?.size ?? 0;
    this.cache.delete(uri);
  }

  private retain(uri: string, saved: Saved) {
    this.remove(uri);
    saved.size = saved.bytes.byteLength;
    for (const value of new Set(saved.decoded.values())) saved.size += value.text.length * 2;
    if (saved.size > limit) return;
    this.cache.set(uri, saved);
    this.bytes += saved.size;
    while (this.bytes > limit || this.cache.size > 64) this.remove(this.cache.keys().next().value!);
  }

  public async read(access: CloudAccess, request: DocumentRead, signal: AbortSignal) {
    const generation = this.generation;
    const location = this.authorize(access, request.uri, "read", generation);
    const uri = formatCloudUri(location);
    if (request.reload) {
      this.remove(uri);
      this.reads.delete(uri);
    }
    for (;;) {
      signal.throwIfAborted();
      this.authorize(access, uri, "read", generation);
      let saved = this.cache.get(uri);
      if (!saved || saved.stale || !this.watchers.get(rootOf(location))?.ready) {
        let task = this.reads.get(uri);
        if (!task) {
          const controller = new AbortController();
          const previous = saved;
          const result = (async () => {
            const bytes = previous
              ? await this.cloud.validateFile(access, uri, previous.sha256, controller.signal)
              : await this.cloud.readFile(access, uri, controller.signal);
            if (bytes === null) return { ...previous!, stale: false };
            return {
              bytes,
              sha256: "",
              size: 0,
              decoded: new Map<string, DecodedText>(),
              stale: false,
            };
          })();
          task = { controller, waiters: 0, result };
          this.reads.set(uri, task);
        }
        task.waiters++;
        let abort!: () => void;
        try {
          saved = await Promise.race([
            task.result,
            new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener("abort", abort, { once: true });
            }),
          ]);
          this.authorize(access, uri, "read", generation);
          if (this.reads.get(uri) !== task) continue;
          if (task.validateAfterReady) {
            task.validateAfterReady = false;
            saved.stale = true;
            queueMicrotask(() => {
              if (generation === this.generation) this.notify({ ...location, type: "changed" });
            });
          }
        } catch (error) {
          if (!signal.aborted && !task.controller.signal.aborted && this.reads.get(uri) !== task)
            continue;
          if (this.reads.get(uri) === task && !signal.aborted) {
            const code = (error as { code?: string }).code;
            if (code === "ERR_FILE_CHANGED") {
              this.reads.delete(uri);
              continue;
            }
            if (code === "ENOENT" || code === "EACCES") this.remove(uri);
          }
          throw error;
        } finally {
          signal.removeEventListener("abort", abort);
          if (!--task.waiters) {
            if (this.reads.get(uri) === task) this.reads.delete(uri);
            task.controller.abort();
          }
        }
      }
      const encoding = request.encoding ?? "";
      let text = saved.decoded.get(encoding);
      if (!text) {
        text = decodeText(saved.bytes, request.encoding);
        saved.sha256 = text.sha256;
        saved.decoded.set(encoding, text);
        saved.decoded.set(text.encoding, text);
      }
      this.retain(uri, saved);
      return request.knownSha256 === text.sha256 ? null : text;
    }
  }

  public async save(
    access: CloudAccess,
    request: DocumentWrite,
    unconfirmed: (hash: string) => void,
  ) {
    const generation = this.generation;
    const location = this.authorize(access, request.uri, "write", generation);
    const uri = formatCloudUri(location);
    const previous = this.writes.get(uri);
    const result = (async () => {
      if (previous) await previous.catch(() => undefined);
      this.authorize(access, uri, "write", generation);
      this.changedDuringWrite.delete(uri);
      const { bytes, sha256 } = encodeText(request.text, request);
      const expected = request.expectedSha256;
      try {
        await this.cloud.writeFile(
          access,
          uri,
          bytes,
          expected === null
            ? { overwrite: false, createParents: false }
            : { overwrite: true, createParents: false, expectedSha256: expected },
          this.lifetime.signal,
        );
      } catch (error) {
        if ((error as { code?: string }).code !== "ERR_NETWORK") throw error;
        this.authorize(access, uri, "read", generation);
        this.invalidate({ ...location, type: "changed" }, false);
        unconfirmed(sha256);
        // 只重试校验，禁止重发写入。Retry verification only, never the write.
        for (let wait = 1000; ; wait = Math.min(30000, wait * 2)) {
          await delay(wait, undefined, { signal: this.lifetime.signal });
          this.authorize(access, uri, "read", generation);
          let current;
          try {
            current = await this.cloud.validateFile(access, uri, sha256, this.lifetime.signal);
          } catch (check) {
            const code = (check as { code?: string }).code;
            if (code === "ERR_NETWORK" || code === "ERR_FILE_CHANGED") continue;
            if (code === "ENOENT" && expected === null) throw error;
            if (code === "ENOENT")
              throw createExtensionError("ERR_FILE_CHANGED", "The file was deleted.");
            throw check;
          }
          if (current === null) break;
          const actual = createHash("sha256").update(current).digest("hex");
          if (actual === sha256) break;
          if (actual === expected) throw error;
          throw createExtensionError("ERR_FILE_CHANGED", "The file changed during save.");
        }
      }
      this.authorize(access, uri, "write", generation);
      this.reads.delete(uri);
      this.retain(uri, {
        bytes,
        sha256,
        decoded: new Map(),
        stale: this.changedDuringWrite.has(uri),
        size: 0,
      });
      this.notify({ ...location, type: "saved" });
      return sha256;
    })();
    this.writes.set(uri, result);
    try {
      return await result;
    } finally {
      if (this.writes.get(uri) === result) {
        this.writes.delete(uri);
        this.changedDuringWrite.delete(uri);
      }
    }
  }
}
