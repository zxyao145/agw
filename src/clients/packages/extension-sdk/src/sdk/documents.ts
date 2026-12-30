// 文档会话的运行时（第 4 节）：执行 document-state 给出的动作（读写、适配器、对话框、未保存报告、通知、快捷键），
// 把结果作为事件交回状态转换。这里不做任何决定。extension 页面通过 ExtensionApi 使用它，Desktop 的 Source 通过
// `openDocumentSession` 提供自己的平台接口与读写端口。
// The document session runtime (section 4): performs the actions document-state returns (reads and writes, adapter
// calls, dialogs, unsaved reports, notifications, the shortcut) and feeds the results back as events. It decides
// nothing. Extension pages use it through ExtensionApi; Desktop's Source supplies its own platform and port through
// `openDocumentSession`.
import type {
  BinaryDocumentAdapter,
  DocumentSaveStatus,
  DocumentSession,
  Eol,
  ExtensionApi,
  ExtensionError,
  HostContext,
  TextDocumentAdapter,
} from "../api";
import { openDraftSession } from "./draft-session";
import {
  ExtensionError as ExtensionErrorClass,
  fromExtensionErrorData,
  toExtensionErrorData,
} from "../rpc";
import {
  type DiskContent,
  type DocumentAction,
  type DocumentFile,
  type DocumentInput,
  type DocumentKind,
  type DocumentModel,
  type DocumentOperation,
  type EditorSample,
  isSaveShortcut,
  type MessageBoxOptions,
  openDocument,
  reduceDocument,
  sampleNeeds,
  type TextFormat,
} from "./document-state";

export type { DiskContent, DocumentFile, DocumentKind, TextFormat };

/**
 * 会话使用的宿主能力：读取字节（冲突与刷新时计算哈希）、消息框、错误通知与未保存报告。
 * The host capabilities a session uses: reading bytes (hashing on conflicts and refreshes), message boxes, error
 * notifications and unsaved reports.
 */
export type DocumentPlatform = {
  readFile(uri: string): Promise<Uint8Array>;
  showMessageBox(options: MessageBoxOptions): Promise<number>;
  notifyError(message: string): void;
  setUnsavedChanges(unsaved: boolean): Promise<void>;
};

/** 一种文档的读写与适配器调用。Reading, writing and adapter calls of one document kind. */
export type DocumentPort<Snapshot> = {
  read(
    uri: string,
    encoding: string | null,
    knownSha256?: string,
    reload?: boolean,
    signal?: AbortSignal,
  ): Promise<DiskContent | null>;
  subscribe?(refresh: () => void): { dispose(): void };
  composing?(): boolean;
  /** 序列化并写入，返回写入内容的哈希。Serializes and writes; returns the hash of the written content. */
  write(
    uri: string,
    snapshot: Snapshot,
    baseline: Snapshot,
    format: TextFormat | null,
    expectedSha256: string | null,
    unconfirmed: (sha256: string) => void,
  ): Promise<string>;
  load(content: DiskContent): void;
  snapshot(): Snapshot;
  matches(snapshot: Snapshot): boolean;
  version(): number;
  eol(): Eol | null;
};

type SessionOptions = { file: DocumentFile; saveShortcut?: boolean };

/**
 * `openDocumentSession` 的选项：`shortcutPlatform` 为 null 时不监听保存快捷键，由调用方处理。
 * `openDocumentSession` options: a null `shortcutPlatform` listens for no save shortcut; the caller handles it.
 */
export type DocumentSessionOptions = {
  file: DocumentFile;
  shortcutPlatform: HostContext["app"]["platform"] | null;
};

/** extension 页面的平台接口。The platform of extension pages. */
function extensionPlatform(api: ExtensionApi): DocumentPlatform {
  return {
    readFile: (uri) => api.fs.readFile(uri),
    showMessageBox: (options) => api.dialog.showMessageBox(options),
    notifyError: (message) => api.ui.notify({ type: "error", message }),
    setUnsavedChanges: (unsaved) => api.workspace.setUnsavedChanges(unsaved),
  };
}

function extensionSessionOptions(
  api: ExtensionApi,
  options: SessionOptions,
): DocumentSessionOptions {
  return {
    file: options.file,
    shortcutPlatform: options.saveShortcut === false ? null : api.context.get().app.platform,
  };
}

/**
 * 会话与宿主之间不属于公开 API 的部分：报告保存状态，以及登记未释放的会话（宿主请求重新读取时用到）。
 * The parts between sessions and the host outside the public API: reporting the save status, and the sessions not
 * yet disposed (used when the host asks for a reload).
 */
export type DocumentSessionHost = {
  setSaveStatus(status: DocumentSaveStatus | null): Promise<void>;
  readonly sessions: Set<DocumentSession>;
};

/**
 * 宿主文件名后的 Reload：磁盘内容已变化的会话重新读取，有未保存修改时先确认放弃。
 * The Reload after the host's file name: sessions whose file changed on disk read it again, confirming discarding
 * unsaved changes first.
 */
export function reloadChangedDocuments(host: DocumentSessionHost): void {
  for (const session of host.sessions) {
    if (session.changedOnDisk)
      void session.reload().catch((error: unknown) => console.error(error));
  }
}

export function openTextDocument<Snapshot>(
  api: ExtensionApi,
  host: DocumentSessionHost,
  options: SessionOptions & { adapter: TextDocumentAdapter<Snapshot>; current?: boolean },
): DocumentSession {
  const { adapter } = options;
  if (options.current && adapter.historyGroup && api.documents.draft)
    return openDraftSession(api, host, options, api.documents.draft, adapter.historyGroup);
  return openDocumentSession<Snapshot>(
    extensionPlatform(api),
    host,
    "text",
    extensionSessionOptions(api, options),
    {
      subscribe: options.current ? api.documents.onDidChangeCurrent : undefined,
      composing: adapter.composing,
      read: async (uri, encoding, knownSha256, reload, signal) => {
        const document =
          options.current && api.documents.readCurrent
            ? await api.documents.readCurrent(uri, {
                encoding: encoding ?? undefined,
                knownSha256,
                reload,
                signal,
              })
            : await api.fs.readTextDocument(uri, encoding === null ? undefined : { encoding });
        if (!document) return null;
        return {
          kind: "text",
          text: document.text,
          format: { encoding: document.encoding, bom: document.bom, eol: document.eol },
          sha256: document.sha256,
        };
      },
      write: async (uri, snapshot, baseline, format, expectedSha256, unconfirmed) => {
        if (options.current && api.documents.saveCurrent) {
          await new Promise<void>((resolve) => {
            // 隐藏的 iframe 可能暂停绘制。Hidden iframes may suspend animation frames.
            const timeout = setTimeout(resolve, 50);
            requestAnimationFrame(() => {
              clearTimeout(timeout);
              setTimeout(resolve, 0);
            });
          });
          performance.clearMarks("document-serialize-start");
          performance.clearMarks("document-serialize-end");
          performance.clearMarks("document-write-end");
          performance.mark("document-serialize-start");
          const text = adapter.serialize(snapshot, baseline);
          performance.mark("document-serialize-end");
          const { sha256 } = await api.documents.saveCurrent(
            uri,
            text,
            { ...requireFormat(format), expectedSha256 },
            unconfirmed,
          );
          performance.mark("document-write-end");
          return sha256;
        }
        const { sha256 } = await api.fs.writeTextDocument(
          uri,
          adapter.serialize(snapshot, baseline),
          {
            ...requireFormat(format),
            expectedSha256,
          },
        );
        return sha256;
      },
      load: (content) => {
        if (content.kind !== "text") throw new Error("A text document read binary content.");
        adapter.load({
          text: content.text,
          eol: content.format.eol,
          ...(options.current ? { sha256: content.sha256, encoding: content.format.encoding } : {}),
        });
      },
      snapshot: () => adapter.snapshot(),
      matches: (snapshot) => adapter.matches(snapshot),
      version: () => adapter.version(),
      eol: () => adapter.eol?.() ?? null,
    },
  );
}

export function openBinaryDocument<Snapshot>(
  api: ExtensionApi,
  host: DocumentSessionHost,
  options: SessionOptions & { adapter: BinaryDocumentAdapter<Snapshot> },
): DocumentSession {
  const { adapter } = options;
  return openDocumentSession<Snapshot>(
    extensionPlatform(api),
    host,
    "binary",
    extensionSessionOptions(api, options),
    {
      read: async (uri) => {
        const bytes = await api.fs.readFile(uri);
        return { kind: "binary", bytes, sha256: await sha256Of(bytes) };
      },
      write: async (uri, snapshot, baseline, _format, expectedSha256) => {
        const bytes = adapter.serialize(snapshot, baseline);
        // RPC 会转移字节的 buffer，先计算内容哈希。The RPC transfers the buffer, so the hash comes first.
        const sha256 = await sha256Of(bytes);
        await api.fs.writeFile(
          uri,
          bytes,
          expectedSha256 === null ? { overwrite: false } : { overwrite: true, expectedSha256 },
        );
        return sha256;
      },
      load: (content) => {
        if (content.kind !== "binary") throw new Error("A binary document read text content.");
        adapter.load(content.bytes);
      },
      snapshot: () => adapter.snapshot(),
      matches: (snapshot) => adapter.matches(snapshot),
      version: () => adapter.version(),
      eol: () => null,
    },
  );
}

/**
 * 用给定的平台接口与读写端口打开文档会话；状态转换与 extension 的会话相同。
 * Opens a document session over the given platform and port; the transitions are the same as extension sessions'.
 */
export function openDocumentSession<Snapshot>(
  platform: DocumentPlatform,
  host: DocumentSessionHost,
  kind: DocumentKind,
  options: DocumentSessionOptions,
  port: DocumentPort<Snapshot>,
): DocumentSession {
  const opened = openDocument<Snapshot>(kind, options.file);
  let model: DocumentModel<Snapshot> = opened.state;
  let disposed = false;
  let draining = false;
  let nextId = 1;
  /** 等待处理的事件；同步动作的结果放在最前面。Events waiting to be reduced; results of synchronous actions go first. */
  const inputs: DocumentInput<Snapshot>[] = [];
  const callers = new Map<number, { resolve(): void; reject(error: ExtensionError): void }>();
  const listeners = new Set<() => void>();
  const lifetime = new AbortController();

  /** 只取下一次状态转换要用的值。Samples only what the next transition uses. */
  const sample = (input: DocumentInput<Snapshot>): EditorSample => {
    const needs = sampleNeeds(model, input);
    return {
      version: needs.version ? port.version() : null,
      matchesBaseline: needs.matchesBaseline ? port.matches(requireBaseline(model)) : null,
      matchesPending: needs.matchesPending ? port.matches(requirePending(model)) : null,
    };
  };

  const drain = () => {
    if (draining) return;
    draining = true;
    try {
      while (!disposed && inputs.length > 0) {
        const input = inputs.shift()!;
        let editor: EditorSample;
        try {
          editor = sample(input);
        } catch (error) {
          // 写入结束后适配器的对比或版本调用失败：按保存失败处理，基线不变。
          // An adapter comparison or version call after the write failed: it counts as a failed save, keeping the baseline.
          if (input.type !== "write-succeeded") throw error;
          inputs.unshift({ type: "write-failed", error: toExtensionError(error) });
          continue;
        }
        const transition = reduceDocument(model, { ...input, editor });
        model = transition.state;
        for (const action of transition.actions) perform(action);
      }
    } finally {
      draining = false;
    }
  };

  const dispatch = (input: DocumentInput<Snapshot>) => {
    if (disposed) return;
    inputs.push(input);
    drain();
  };

  /** 同步动作的结果在其他事件之前处理。A synchronous action's result is reduced before other events. */
  const dispatchFirst = (input: DocumentInput<Snapshot>) => {
    inputs.unshift(input);
  };

  const perform = (action: DocumentAction<Snapshot>) => {
    if (disposed) return;
    switch (action.type) {
      case "read":
        void port
          .read(
            action.uri,
            action.encoding,
            model.running?.step.type === "refresh" ? model.baseline?.sha256 : undefined,
            model.running?.task.type === "reload" ||
              model.running?.task.type === "reopenWithEncoding",
            lifetime.signal,
          )
          .then(
            (content) =>
              dispatch(
                content
                  ? { type: "read-succeeded", content, composing: port.composing?.() }
                  : { type: "read-unchanged" },
              ),
            (error: unknown) => dispatch({ type: "read-failed", error: toExtensionError(error) }),
          );
        return;
      case "read-hash":
        void platform
          .readFile(action.uri)
          .then(sha256Of)
          .then(
            (sha256) => dispatch({ type: "hash-read", sha256 }),
            (error: unknown) =>
              dispatch({ type: "hash-read-failed", error: toExtensionError(error) }),
          );
        return;
      case "load": {
        // 适配器不能载入内容或给出快照时会话进入 Failed 并给出错误。
        // An adapter that cannot load or provide a snapshot puts the session in Failed.
        let snapshot: Snapshot;
        try {
          port.load(action.content);
          snapshot = port.snapshot();
        } catch (error) {
          dispatchFirst({ type: "load-failed", error: toExtensionError(error) });
          return;
        }
        dispatchFirst({ type: "loaded", snapshot });
        return;
      }
      case "check-save":
        dispatchFirst({ type: "save-checked" });
        return;
      case "capture": {
        // 适配器不能给出要保存的内容时保存失败。A save fails when the adapter cannot provide its content.
        let captured: DocumentInput<Snapshot>;
        try {
          captured = { type: "captured", snapshot: port.snapshot(), eol: port.eol() };
        } catch (error) {
          dispatchFirst({ type: "write-failed", error: toExtensionError(error) });
          return;
        }
        dispatchFirst(captured);
        return;
      }
      case "write":
        void port
          .write(
            action.uri,
            action.snapshot,
            action.baseline,
            action.format,
            action.expectedSha256,
            (sha256) => dispatch({ type: "write-unconfirmed", sha256 }),
          )
          .then(
            (sha256) => dispatch({ type: "write-succeeded", sha256 }),
            (error: unknown) => dispatch({ type: "write-failed", error: toExtensionError(error) }),
          );
        return;
      case "show-message-box":
        void platform.showMessageBox(action.options).then(
          (index) => dispatch({ type: "message-box-answered", index }),
          (error: unknown) =>
            dispatch({ type: "message-box-failed", error: toExtensionError(error) }),
        );
        return;
      case "notify":
        platform.notifyError(action.message);
        return;
      case "report-unsaved":
        void platform
          .setUnsavedChanges(action.unsaved)
          .catch((error: unknown) => console.error(error));
        return;
      case "report-save-status":
        void host.setSaveStatus(action.status).catch((error: unknown) => console.error(error));
        return;
      case "settle": {
        const caller = callers.get(action.id)!;
        callers.delete(action.id);
        if (action.error === null) caller.resolve();
        else caller.reject(action.error);
        return;
      }
      case "changed":
        for (const listener of listeners) listener();
        return;
    }
  };

  const request = (operation: DocumentOperation): Promise<void> => {
    if (disposed) return Promise.reject(new Error("The document session is disposed."));
    const id = nextId++;
    const settled = new Promise<void>((resolve, reject) => callers.set(id, { resolve, reject }));
    dispatch({ type: "request", id, operation });
    return settled;
  };

  const { shortcutPlatform } = options;
  const onKeyDown = (event: KeyboardEvent) => {
    if (shortcutPlatform === null || !isSaveShortcut(event, shortcutPlatform)) return;
    event.preventDefault();
    void session.save();
  };

  const session: DocumentSession = {
    get file() {
      return model.file;
    },
    get state() {
      return model.state;
    },
    get format() {
      return model.baseline?.format ?? null;
    },
    get changedOnDisk() {
      return model.changedOnDisk;
    },
    get error() {
      return model.error;
    },
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    edited: () => dispatch({ type: "edited" }),
    save: () => request({ type: "save" }),
    show: (file) => request({ type: "show", file }),
    validate: () => request({ type: "show", file: model.file, validate: true }),
    reload: () => request({ type: "reload" }),
    reopenWithEncoding: (encoding) => request({ type: "reopenWithEncoding", encoding }),
    saveWithEncoding: (encoding, bom) => request({ type: "saveWithEncoding", encoding, bom }),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      subscription?.dispose();
      host.sessions.delete(session);
      inputs.length = 0;
      if (shortcutPlatform !== null) window.removeEventListener("keydown", onKeyDown, true);
      // 未完成的操作随会话结束。Pending operations end with the session.
      for (const caller of callers.values()) caller.resolve();
      callers.clear();
      listeners.clear();
    },
  };

  if (shortcutPlatform !== null) window.addEventListener("keydown", onKeyDown, true);
  host.sessions.add(session);
  const subscription = port.subscribe?.(() => {
    void session.validate!().catch((error: unknown) => console.error(error));
  });
  for (const action of opened.actions) perform(action);
  return session;
}

function requireBaseline<Snapshot>(model: DocumentModel<Snapshot>): Snapshot {
  if (model.baseline === null) throw new Error("The document session has no baseline to compare.");
  return model.baseline.snapshot;
}

function requirePending<Snapshot>(model: DocumentModel<Snapshot>): Snapshot {
  if (model.pending === null) throw new Error("The document session has no pending snapshot.");
  return model.pending.snapshot;
}

function requireFormat(format: TextFormat | null): TextFormat {
  if (format === null) throw new Error("A text document is written without a text format.");
  return format;
}

/** RPC 失败为 ExtensionError；适配器抛出的值转换为 ExtensionError。Adapter throws become ExtensionError. */
function toExtensionError(error: unknown): ExtensionError {
  return error instanceof ExtensionErrorClass
    ? error
    : fromExtensionErrorData(toExtensionErrorData(error));
}

/** 内容哈希：SHA-256，64 位小写十六进制。The content hash: SHA-256 as 64 lowercase hex characters. */
async function sha256Of(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
