import type { RepositoryEvent, RepositorySnapshot } from "@agw/extension-sdk";
import { createParser } from "eventsource-parser";

type Listener = (change: RepositoryEvent) => void;
type Entry = { result: Promise<unknown>; size: number; mutable: boolean };
type Session = {
  projectId: string;
  controller: AbortController;
  listeners: Set<Listener>;
  ready: boolean;
  done: Promise<void>;
};

const MAX_CACHE_BYTES = 32 * 1024 * 1024;

function cacheKey(operation: string, params: Record<string, unknown>) {
  return JSON.stringify([
    operation,
    Object.keys(params)
      .filter((key) => key !== "fresh" && params[key] !== undefined)
      .sort()
      .map((key) => [key, params[key]]),
  ]);
}

/** 一个宿主连接共享一条项目事件流。One project stream per host connection. */
export class RepositoryStore {
  private session?: Session;
  private readonly entries = new Map<string, Entry>();
  private size = 0;

  reset() {
    this.session?.controller.abort();
    this.session = undefined;
    this.invalidate();
  }

  invalidate(filesOnly = false) {
    for (const [key, entry] of this.entries) {
      if (!filesOnly || entry.mutable) this.remove(key);
    }
  }

  private remove(key: string) {
    this.size -= this.entries.get(key)?.size ?? 0;
    this.entries.delete(key);
  }

  private save(key: string, entry: Entry, value: unknown) {
    entry.size = JSON.stringify(value).length * 2;
    this.size += entry.size;
    while (this.size > MAX_CACHE_BYTES || this.entries.size > 256) {
      this.remove(this.entries.keys().next().value!);
    }
  }

  private rememberSnapshot(projectId: unknown, snapshot: RepositorySnapshot) {
    const { repository, branch, branches, tree, changes } = snapshot;
    if (!repository || !branches) return;
    const remember = (operation: string, params: Record<string, unknown>, value: unknown) => {
      const key = cacheKey(operation, { projectId, repository, ...params });
      if (this.entries.has(key)) return;
      const entry = { result: Promise.resolve(value), size: 0, mutable: operation !== "branches" };
      this.entries.set(key, entry);
      this.save(key, entry, value);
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
    if (!this.session?.ready || params.projectId !== this.session.projectId) return load();
    if (params.fresh && operation === "snapshot") this.invalidate();
    const key = cacheKey(operation, params);
    if (params.fresh) this.remove(key);
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.result;
    }
    const entry: Entry = {
      result: load(this.session.controller.signal),
      size: 0,
      mutable: ["snapshot", "tree", "changes"].includes(operation),
    };
    this.entries.set(key, entry);
    void entry.result.then(
      (value) => {
        if (this.entries.get(key) !== entry) return;
        this.save(key, entry, value);
        if (operation === "snapshot")
          this.rememberSnapshot(params.projectId, value as RepositorySnapshot);
      },
      () => {
        if (this.entries.get(key) === entry) this.remove(key);
      },
    );
    return entry.result;
  }

  async watch(
    projectId: string,
    signal: AbortSignal,
    notify: Listener,
    open: (signal: AbortSignal) => Promise<Response>,
  ) {
    signal.throwIfAborted();
    if (this.session?.projectId !== projectId) this.reset();
    const session = (this.session ??= {
      projectId,
      controller: new AbortController(),
      listeners: new Set<Listener>(),
      ready: false,
      done: Promise.resolve(),
    });
    if (!session.listeners.size) {
      session.done = this.consume(session, open).finally(() => {
        if (this.session === session) this.reset();
      });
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
      if (!session.listeners.size && this.session === session) this.reset();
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
          if (this.session !== session || data === "heartbeat") return;
          if (data !== "ready" && data !== "refs" && data !== "files") return;
          this.invalidate(data === "files");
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
