import {
  createExtensionError,
  type RepositoryEvent,
  type RepositorySnapshot,
} from "@agw/extension-sdk";
import { createParser } from "eventsource-parser";

type Listener = (change: RepositoryEvent) => void;
type Entry = { projectId: string; result: Promise<unknown>; size: number; mutable: boolean };
type Session = {
  projectId: string;
  controller: AbortController;
  listeners: Set<Listener>;
  ready: boolean;
  done: Promise<void>;
};

const MAX_CACHE_BYTES = 32 * 1024 * 1024;

// 大列表通过 RPC 的文本通道传输，缓存同一份 JSON。
// Send collections through the RPC text channel and cache the serialized JSON.
const jsonResults = new Set([
  "snapshot",
  "branches",
  "tree",
  "changes",
  "set-changes-staged",
  "log",
  "references",
  "line-diff",
  "commit",
  "compare",
]);

export function repositoryRpcResult(operation: string, value: unknown) {
  return jsonResults.has(operation) ? JSON.stringify(value) : value;
}

export function repositoryRequestBody(operation: string, params: Record<string, unknown>) {
  if (operation !== "stage-lines") return params;
  const invalid = () =>
    createExtensionError("ERR_INVALID_ARGUMENT", "Expected an array of line numbers.");
  if (typeof params.lines !== "string") throw invalid();
  let lines: unknown;
  try {
    lines = JSON.parse(params.lines);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(lines) || !lines.every(Number.isSafeInteger)) throw invalid();
  return { ...params, lines };
}

function cacheKey(operation: string, params: Record<string, unknown>) {
  return JSON.stringify([
    operation,
    Object.keys(params)
      .filter((key) => key !== "fresh" && params[key] !== undefined)
      .sort()
      .map((key) => [key, params[key]]),
  ]);
}

/** 同一项目共享一条事件流。Views of the same project share one stream. */
export class RepositoryStore {
  private readonly sessions = new Map<string, Session>();
  private readonly entries = new Map<string, Entry>();
  private size = 0;

  reset() {
    for (const session of this.sessions.values()) session.controller.abort();
    this.sessions.clear();
    this.invalidate();
  }

  private end(session: Session) {
    if (this.sessions.get(session.projectId) !== session) return;
    this.sessions.delete(session.projectId);
    session.controller.abort();
    this.invalidate(false, session.projectId);
  }

  invalidate(filesOnly = false, projectId?: string) {
    for (const [key, entry] of this.entries) {
      if (projectId !== undefined && entry.projectId !== projectId) continue;
      if (!filesOnly || entry.mutable) this.remove(key);
    }
  }

  private remove(key: string) {
    this.size -= this.entries.get(key)?.size ?? 0;
    this.entries.delete(key);
  }

  private save(entry: Entry, value: unknown) {
    entry.size = (typeof value === "string" ? value : JSON.stringify(value)).length * 2;
    this.size += entry.size;
    while (this.size > MAX_CACHE_BYTES || this.entries.size > 256) {
      this.remove(this.entries.keys().next().value!);
    }
  }

  private rememberSnapshot(projectId: string, snapshot: RepositorySnapshot) {
    const { repository, branch, branches, tree, changes } = snapshot;
    if (!repository || !branches) return;
    const remember = (operation: string, params: Record<string, unknown>, value: unknown) => {
      const key = cacheKey(operation, { projectId, repository, ...params });
      if (this.entries.has(key)) return;
      const result = repositoryRpcResult(operation, value);
      const entry = {
        projectId,
        result: Promise.resolve(result),
        size: 0,
        mutable: operation !== "branches",
      };
      this.entries.set(key, entry);
      this.save(entry, result);
    };
    remember("branches", {}, branches);
    if (branch && tree) {
      remember("tree", { ref: branch, path: "" }, tree);
      remember("changes", { branch }, changes);
    }
  }

  read(
    operation: string,
    params: Record<string, unknown>,
    load: (signal?: AbortSignal) => Promise<unknown>,
  ): Promise<unknown> {
    const session =
      typeof params.projectId === "string" ? this.sessions.get(params.projectId) : undefined;
    if (!session?.ready) return load().then((value) => repositoryRpcResult(operation, value));
    if (params.fresh && operation === "snapshot") this.invalidate(false, session.projectId);
    const key = cacheKey(operation, params);
    if (params.fresh) this.remove(key);
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.result;
    }
    const entry: Entry = {
      projectId: session.projectId,
      result: load(session.controller.signal).then((value) => {
        const result = repositoryRpcResult(operation, value);
        if (this.entries.get(key) === entry) {
          this.save(entry, result);
          if (operation === "snapshot")
            this.rememberSnapshot(session.projectId, value as RepositorySnapshot);
        }
        return result;
      }),
      size: 0,
      mutable: ["snapshot", "tree", "changes", "line-diff"].includes(operation),
    };
    this.entries.set(key, entry);
    void entry.result.catch(() => {
      if (this.entries.get(key) === entry) this.remove(key);
    });
    return entry.result;
  }

  async watch(
    projectId: string,
    signal: AbortSignal,
    notify: Listener,
    open: (signal: AbortSignal) => Promise<Response>,
  ) {
    signal.throwIfAborted();
    const session = this.sessions.get(projectId) ?? {
      projectId,
      controller: new AbortController(),
      listeners: new Set<Listener>(),
      ready: false,
      done: Promise.resolve(),
    };
    if (!session.listeners.size) {
      this.sessions.set(projectId, session);
      session.done = this.consume(session, open).finally(() => this.end(session));
    }
    session.listeners.add(notify);
    if (session.ready) notify("ready");
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    signal.addEventListener("abort", stop, { once: true });
    try {
      await Promise.race([session.done, stopped]);
    } finally {
      signal.removeEventListener("abort", stop);
      session.listeners.delete(notify);
      if (!session.listeners.size) this.end(session);
    }
  }

  private async consume(session: Session, open: (signal: AbortSignal) => Promise<Response>) {
    // 两次心跳后仍无数据就重新连接。Reconnect after two missed heartbeats.
    const expire = () => session.controller.abort();
    let timeout = setTimeout(expire, 45000);
    try {
      const response = await open(session.controller.signal);
      if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream"))
        throw new Error("Repository change stream unavailable.");
      const parser = createParser({
        onEvent: ({ data }) => {
          if (this.sessions.get(session.projectId) !== session || data === "heartbeat") return;
          if (data !== "ready" && data !== "refs" && data !== "files") return;
          this.invalidate(data === "files", session.projectId);
          session.ready = true;
          for (const listener of session.listeners) listener(data);
        },
      });
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        clearTimeout(timeout);
        timeout = setTimeout(expire, 45000);
        parser.feed(value);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}
