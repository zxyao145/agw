import type {
  DocumentSession,
  DraftAction,
  DraftSnapshot,
  ExtensionApi,
  TextDocumentAdapter,
} from "../api";
import { fromExtensionErrorData, toExtensionErrorData } from "../rpc";
import { isSaveShortcut } from "./document-state";
import type { DocumentFile, DocumentSessionHost } from "./documents";

type Edit<T> = { id: number; snapshot: T; sealed: boolean };

// 保存或切换只提交发出命令时已有的编辑。A command includes only edits made before it was issued.
export class DraftEdits<T> {
  private readonly groups: Edit<T>[] = [];

  public append(id: number, snapshot: T) {
    const last = this.groups.at(-1);
    if (last && !last.sealed && last.id === id) last.snapshot = snapshot;
    else this.groups.push({ id, snapshot, sealed: false });
  }

  public capture() {
    const last = this.groups.at(-1);
    if (last) last.sealed = true;
    return last;
  }

  public get pending() {
    return this.groups.length > 0;
  }

  public *through(last: Edit<T> | undefined) {
    if (!last || !this.groups.includes(last)) return;
    while (this.groups.length) {
      const group = this.groups[0];
      yield group.snapshot;
      this.groups.shift();
      if (group === last) break;
    }
  }
}

// 宿主管理保存、冲突和历史。这里只保留编辑器尚未提交的输入。
// The host owns saving, conflicts and history. Only unfinished input stays in the viewer.
export function openDraftSession<T>(
  api: ExtensionApi,
  host: DocumentSessionHost,
  options: { file: DocumentFile; adapter: TextDocumentAdapter<T>; saveShortcut?: boolean },
  draft: NonNullable<ExtensionApi["documents"]["draft"]>,
  historyGroup: () => number,
): DocumentSession {
  const { adapter } = options;
  let file = options.file;
  let current: DraftSnapshot = {
    state: "loading",
    version: 0,
    format: null,
    changedOnDisk: false,
    error: null,
  };
  let baseline: T;
  let loaded = false;
  let disposed = false;
  let pending = false;
  let saving = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let edits = new DraftEdits<T>();
  let invalid = false;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const notify = (error: unknown) => {
    if (!disposed) api.ui.notify({ type: "error", message: toExtensionErrorData(error).message });
  };
  const setPending = (value: boolean) => {
    if (pending === value) return;
    pending = value;
    void api.workspace.setUnsavedChanges(value).catch(notify);
    changed();
  };

  async function flush(last: Edit<T> | undefined) {
    for (const snapshot of edits.through(last)) {
      if (adapter.composing?.()) throw new Error("Finish composing text before switching views.");
      let text: string;
      try {
        text = adapter.serialize(snapshot, baseline);
      } catch (error) {
        // 允许下一次修改修复暂时无法转换的内容。Let the next edit repair an unrepresentable draft.
        invalid = true;
        throw error;
      }
      const result = await draft(file.uri, { type: "edit", text, version: current.version });
      if (disposed) return;
      baseline = snapshot;
      current = result;
    }
    if (!disposed && !edits.pending) setPending(false);
  }

  async function perform(action?: DraftAction, target = file) {
    if (!action || disposed) return;
    const switching = target.uri !== file.uri;
    if (switching) {
      file = target;
      loaded = false;
      current = { state: "loading", version: 0, format: null, changedOnDisk: false, error: null };
      changed();
    }
    const result = await draft(
      file.uri,
      action.type === "read" && loaded ? { type: "read", version: current.version } : action,
    );
    if (disposed) return;
    if (pending && result.version !== current.version) {
      if (action.type === "undo" || action.type === "redo") current = result;
      return;
    }
    if (result.state === "failed") loaded = false;
    if (
      result.text !== undefined &&
      result.format &&
      (!loaded || result.version !== current.version)
    ) {
      loaded = false;
      adapter.load({
        text: result.text,
        eol: result.format.eol,
        encoding: result.format.encoding,
      });
      baseline = adapter.snapshot();
      loaded = true;
    }
    current = result;
    changed();
  }

  // 快速连续撤销、保存和切换时，按命令的发出顺序处理回复。
  // Serialize commands so rapid undo, save and viewer switches cannot reorder replies.
  let queue = Promise.resolve();
  function run(action?: DraftAction, target?: DocumentFile) {
    clearTimeout(timer);
    const last = edits.capture();
    const next = queue.then(async () => {
      if (disposed) return;
      const save = action?.type === "save" || action?.type === "saveAs";
      if (save) {
        saving = true;
        changed();
        void host.setSaveStatus("saving").catch(notify);
        performance.clearMarks("document-serialize-start");
        performance.clearMarks("document-serialize-end");
        performance.clearMarks("document-write-end");
        performance.mark("document-serialize-start");
      }
      try {
        await flush(last);
        if (save) performance.mark("document-serialize-end");
        await perform(action, target);
        if (save) performance.mark("document-write-end");
      } finally {
        if (save && !disposed) {
          saving = false;
          changed();
          void host.setSaveStatus(null).catch(notify);
        }
      }
    });
    queue = next.catch((error: unknown) => {
      if (!loaded && !disposed) {
        current = { ...current, state: "failed", error: toExtensionErrorData(error) };
        changed();
      }
    });
    return next;
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isSaveShortcut(event, api.context.get().app.platform)) return;
    event.preventDefault();
    void session.save().catch(notify);
  };
  const subscription = api.documents.onDidChangeCurrent?.(() => {
    if (!adapter.composing?.()) void run({ type: "read" }).catch(notify);
  });
  const session: DocumentSession = {
    get file() {
      return file;
    },
    get state() {
      return saving ? "saving" : pending ? "dirty" : current.state;
    },
    get format() {
      return current.format;
    },
    get changedOnDisk() {
      return current.changedOnDisk;
    },
    get error() {
      return current.error && fromExtensionErrorData(current.error);
    },
    onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    edited() {
      if (invalid) {
        edits = new DraftEdits<T>();
        invalid = false;
      }
      edits.append(historyGroup(), adapter.snapshot());
      setPending(true);
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!adapter.composing?.()) void run().catch(notify);
      }, 500);
    },
    flushDraft: () => run(),
    history: (type) => run({ type }),
    save: () => run({ type: "save" }),
    show: (target) => run({ type: "read" }, target),
    validate: () => run({ type: "read" }),
    reload: () => run({ type: "reload" }),
    reopenWithEncoding: (encoding) => run({ type: "reopen", encoding }),
    saveWithEncoding: (encoding, bom) => run({ type: "saveAs", encoding, bom }),
    dispose() {
      disposed = true;
      clearTimeout(timer);
      subscription?.dispose();
      host.sessions.delete(session);
      listeners.clear();
      if (options.saveShortcut !== false) window.removeEventListener("keydown", onKeyDown, true);
    },
  };
  host.sessions.add(session);
  if (options.saveShortcut !== false) window.addEventListener("keydown", onKeyDown, true);
  void run({ type: "read" }).catch(notify);
  return session;
}
