import type {
  ChatEvent,
  DirectoryEntry,
  Disposable,
  DraftAction,
  DraftSnapshot,
  ExecutionCloseReason,
  ExecutionMessage,
  ExecutionSessionApi,
  ExtensionApi,
  ExtensionWelcome,
  FileChangeEvent,
  FileHeaderItemSelection,
  FileKind,
  FileStat,
  HostContext,
  HttpResponse,
  TabToolbarItemSelection,
  TextDocument,
  ThemeChangedNotification,
  ThemeInfo,
} from "../api";
import { createExtensionError, type RpcEndpoint } from "../rpc";
import type { RepositoryEvent } from "../repositories";
import { isWorkspaceJsonValue, workspaceOpenOptions } from "../workspace-params";
import {
  type DocumentSessionHost,
  openBinaryDocument,
  openTextDocument,
  reloadChangedDocuments,
} from "./documents";
import { applyTheme, createThemeState, mergeThemeChange, type ThemeState } from "./theme";
import { createFloatingChat } from "./floating-chat";

export type EventRouter = Map<string, Set<(data: unknown) => void>>;

function subscribe(
  router: EventRouter,
  name: string,
  listener: (data: unknown) => void,
): Disposable {
  let listeners = router.get(name);
  if (!listeners) {
    listeners = new Set();
    router.set(name, listeners);
  }
  listeners.add(listener);
  return { dispose: () => listeners.delete(listener) };
}

function fileKind(uri: string): FileKind {
  if (uri.startsWith("file:")) return "local";
  if (uri.startsWith("agw-cloud:")) return "cloud";
  throw createExtensionError("ERR_INVALID_URI", `Unsupported URI: ${uri}`);
}

function decodeText(data: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: false }).decode(data);
}

export function createExtensionApi(
  endpoint: RpcEndpoint,
  welcome: ExtensionWelcome,
  router: EventRouter,
): ExtensionApi {
  let context: HostContext = welcome.context;
  let themeState: ThemeState = createThemeState(welcome.theme);
  const themeListeners = new Set<(theme: ThemeInfo) => void>();
  subscribe(router, "context.changed", (data) => (context = data as HostContext));
  // 公开事件之前完成状态合并；协议错误报告给宿主，状态保持不变。The state merges before public events; protocol errors
  // are reported to the host and the state stays.
  subscribe(router, "theme.changed", (data) => {
    try {
      themeState = mergeThemeChange(themeState, data as ThemeChangedNotification);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      void endpoint.request("log.error", { message, stack: null }).catch(() => undefined);
      return;
    }
    for (const listener of themeListeners) listener(themeState.theme);
  });
  const onThemeChange = (listener: (theme: ThemeInfo) => void): Disposable => {
    themeListeners.add(listener);
    return { dispose: () => themeListeners.delete(listener) };
  };
  const applyCurrentTheme = () =>
    applyTheme(themeState.theme, document, {
      extensionId: welcome.manifest.id,
    });

  const call = <T>(method: string, params: unknown = {}, signal?: AbortSignal) =>
    endpoint.request<T>(method, params, { signal });
  const repositoryJson = async <T>(operation: string, params: unknown): Promise<T> =>
    JSON.parse(await call<string>(`repositories.${operation}`, params)) as T;

  const documentHost: DocumentSessionHost = {
    setSaveStatus: (status) => call("documents.setSaveStatus", { status }),
    sessions: new Set(),
  };
  subscribe(router, "documents.reloadRequested", () => reloadChangedDocuments(documentHost));
  const documentListeners = new Set<() => void>();
  const documentWrites = new Map<string, (hash: string) => void>();
  let prepared:
    | { uri: string; controller: AbortController; result: Promise<TextDocument> }
    | undefined;
  subscribe(router, "documents.unconfirmed", (data) => {
    const { uri, sha256 } = data as { uri: string; sha256: string };
    documentWrites.get(uri)?.(sha256);
  });
  subscribe(router, "documents.changed", () => {
    prepared?.controller.abort();
    prepared = undefined;
    for (const listener of documentListeners) listener();
  });

  const createSession = (
    sessionId: string,
    conversationId: string,
    readOnly: boolean,
  ): ExecutionSessionApi => {
    let listening = false;
    return {
      conversationId,
      readOnly,
      send: (input) => call("execution.send", { sessionId, ...input }),
      interrupt: () => call("execution.interrupt", { sessionId }),
      respond: (response) => call("execution.respond", { sessionId, response }),
      setPermissionMode: (mode) => call("execution.setPermissionMode", { sessionId, mode }),
      onMessage: (listener) => {
        const subscription = subscribe(router, "execution.message", (data) => {
          const event = data as { sessionId: string; message: ExecutionMessage };
          if (event.sessionId === sessionId) listener(event.message);
        });
        if (!listening) {
          listening = true;
          void call("execution.listen", { sessionId }).catch((error) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(message);
            void endpoint.request("log.error", { message, stack: null }).catch(() => undefined);
          });
        }
        return subscription;
      },
      onClose: (listener) =>
        subscribe(router, "execution.closed", (data) => {
          const event = data as { sessionId: string; reason: ExecutionCloseReason };
          if (event.sessionId === sessionId) listener(event.reason);
        }),
      dispose: () => call("execution.dispose", { sessionId }),
    };
  };

  const api: ExtensionApi = {
    manifest: welcome.manifest,
    context: {
      get: () => context,
      onDidChange: (listener) =>
        subscribe(router, "context.changed", (data) => listener(data as HostContext)),
      listProjects: () => call("context.listProjects"),
      listTargets: () => call("context.listTargets"),
    },
    workspace: {
      showSidebarView: (id) => call("workspace.showSidebarView", { id }),
      toggleSidebarView: (id) => call("workspace.toggleSidebarView", { id }),
      setSidebarVisible: (visible) => call("workspace.setSidebarVisible", { visible }),
      openMainView: async (id, params = {}, options = {}) => {
        if (!isWorkspaceJsonValue(params))
          throw createExtensionError("ERR_INVALID_ARGUMENT", "params must be a JSON value.");
        await call("workspace.openMainView", {
          id,
          params,
          options: workspaceOpenOptions(options, "view"),
        });
      },
      openFile: async (uri, options = {}) => {
        await call("workspace.openFile", { uri, options: workspaceOpenOptions(options, "file") });
      },
      setUnsavedChanges: (unsaved) => call("workspace.setUnsavedChanges", { unsaved }),
      setTabToolbarItems: (items) => call("workspace.setTabToolbarItems", { items }),
      onDidSelectTabToolbarItem: (listener) =>
        subscribe(router, "workspace.tabToolbarItemSelected", (data) =>
          listener(data as TabToolbarItemSelection),
        ),
      setFileHeaderItems: (items) => call("workspace.setFileHeaderItems", { items }),
      onDidSelectFileHeaderItem: (listener) =>
        subscribe(router, "workspace.fileHeaderItemSelected", (data) =>
          listener(data as FileHeaderItemSelection),
        ),
    },
    fs: {
      kind: fileKind,
      readFile: (uri, options) => call<Uint8Array>("fs.readFile", { uri }, options?.signal),
      readTextFile: async (uri, options) =>
        decodeText(await call<Uint8Array>("fs.readFile", { uri }, options?.signal)),
      writeFile: (uri, data, options) =>
        call(
          "fs.writeFile",
          {
            uri,
            data: typeof data === "string" ? new TextEncoder().encode(data) : data,
            overwrite: options?.overwrite ?? true,
            createParents: options?.createParents ?? true,
            expectedSha256: options?.expectedSha256,
          },
          options?.signal,
        ),
      readTextDocument: (uri, options) =>
        call<TextDocument>(
          "fs.readTextDocument",
          { uri, encoding: options?.encoding },
          options?.signal,
        ),
      writeTextDocument: (uri, text, options) =>
        call<{ sha256: string }>(
          "fs.writeTextDocument",
          {
            uri,
            text,
            encoding: options.encoding,
            bom: options.bom,
            eol: options.eol,
            expectedSha256: options.expectedSha256,
            createParents: options.createParents ?? true,
          },
          options.signal,
        ),
      listTextEncodings: () => call("fs.listTextEncodings"),
      readDirectory: (uri) => call<DirectoryEntry[]>("fs.readDirectory", { uri }),
      stat: (uri) => call<FileStat>("fs.stat", { uri }),
      exists: (uri) => call<boolean>("fs.exists", { uri }),
      createDirectory: (uri, options) =>
        call("fs.createDirectory", { uri, recursive: options?.recursive ?? false }),
      delete: (uri, options) => call("fs.delete", { uri, recursive: options?.recursive ?? false }),
      rename: (from, to, options) =>
        call("fs.rename", { from, to, overwrite: options?.overwrite ?? false }),
      watch: async (uri, options, listener) => {
        const { watchId } = await call<{ watchId: string }>("fs.watch", {
          uri,
          recursive: options.recursive ?? false,
        });
        const subscription = subscribe(router, "fs.changed", (data) => {
          const event = data as { watchId: string; event: FileChangeEvent };
          if (event.watchId === watchId) listener(event.event);
        });
        return {
          dispose: () => {
            subscription.dispose();
            void call("fs.unwatch", { watchId }).catch(() => undefined);
          },
        };
      },
    },
    dialog: {
      showOpenDialog: (options) => call("dialog.showOpenDialog", options),
      showSaveDialog: (options) => call("dialog.showSaveDialog", options),
      showMessageBox: (options) => call("dialog.showMessageBox", options),
    },
    documents: {
      suggestFiles: (uri, query, options) =>
        call("documents.suggestFiles", { uri, query }, options?.signal),
      ...(welcome.sharedDraft
        ? {
            draft: (uri: string, action: DraftAction) =>
              call<DraftSnapshot>("documents.draft", { uri, action }),
          }
        : {}),
      ...(welcome.currentDocument
        ? {
            prepareCurrent: (uri) => {
              prepared?.controller.abort();
              const controller = new AbortController();
              const result = call<TextDocument>(
                "documents.readCurrent",
                { uri },
                controller.signal,
              );
              void result.catch(() => undefined);
              prepared = { uri, controller, result };
            },
            readCurrent: (uri, { signal, ...options }) => {
              const initial = prepared;
              prepared = undefined;
              if (
                initial?.uri === uri &&
                !options.encoding &&
                !options.reload &&
                !options.knownSha256
              ) {
                if (!signal) return initial.result;
                const cancel = () => initial.controller.abort(signal.reason);
                if (signal.aborted) cancel();
                else signal.addEventListener("abort", cancel, { once: true });
                return initial.result.finally(() => signal.removeEventListener("abort", cancel));
              }
              initial?.controller.abort();
              return call("documents.readCurrent", { uri, ...options }, signal);
            },
            saveCurrent: async (uri, text, options, unconfirmed) => {
              documentWrites.set(uri, unconfirmed);
              try {
                return await call<{ sha256: string }>("documents.saveCurrent", {
                  uri,
                  text,
                  ...options,
                });
              } finally {
                documentWrites.delete(uri);
              }
            },
            onDidChangeCurrent: (listener) => {
              documentListeners.add(listener);
              return { dispose: () => documentListeners.delete(listener) };
            },
          }
        : {}),
      openText: (options) => openTextDocument(api, documentHost, options),
      openBinary: (options) => openBinaryDocument(api, documentHost, options),
    },
    shell: {
      revealInFileManager: (uri) => call("shell.revealInFileManager", { uri }),
    },
    execution: {
      createSession: async (options) => {
        const { sessionId, conversationId, readOnly } = await call<{
          sessionId: string;
          conversationId: string;
          readOnly: boolean;
        }>("execution.createSession", options);
        return createSession(sessionId, conversationId, readOnly);
      },
    },
    models: {
      list: (options) => call("models.list", {}, options?.signal),
      generateText: (request, options) => call("models.generateText", request, options?.signal),
    },
    repositories: {
      get: (projectId) => call("repositories.get", { projectId }),
      snapshot: (input) => repositoryJson("snapshot", input),
      watch: async (projectId, listener, signal) => {
        const watchId = crypto.randomUUID();
        const subscription = subscribe(router, "repositories.changed", (data) => {
          const event = data as { watchId: string; change: RepositoryEvent };
          if (event.watchId === watchId) listener(event.change);
        });
        try {
          await call("repositories.watch", { projectId, watchId }, signal);
        } finally {
          subscription.dispose();
        }
      },
      clone: (input, options) => call("repositories.clone", input, options?.signal),
      createFeature: (input) => call("repositories.feature", input),
      deleteFeature: (input) => call("repositories.delete-feature", input),
      removeWorktree: (input) => call("repositories.remove-worktree", input),
      checkout: (input) => call("repositories.checkout", input),
      switchBranch: (input) => call("repositories.switch", input),
      fetch: (input, options) => call("repositories.fetch", input, options?.signal),
      push: (input) => call("repositories.push", input),
      createBranch: (input) => call("repositories.create-branch", input),
      deleteBranch: (input) => call("repositories.delete-branch", input),
      merge: (input) => call("repositories.merge", input),
      rebase: (input) => call("repositories.rebase", input),
      cherryPick: (input) => call("repositories.cherry-pick", input),
      restoreDefaultBranch: (input) => call("repositories.restore", input),
      branches: (input) => repositoryJson("branches", input),
      log: (input) => repositoryJson("log", input),
      references: (input) => repositoryJson("references", input),
      editReference: (input) => call("repositories.edit-reference", input),
      editHistory: (input) => call("repositories.edit-history", input),
      blame: (input) => call("repositories.blame", input),
      lineDiff: (input) => repositoryJson("line-diff", input),
      stageLines: (input) =>
        call("repositories.stage-lines", { ...input, lines: JSON.stringify(input.lines) }),
      discardChange: (input) => call("repositories.discard-change", input),
      commit: (input) => repositoryJson("commit", input),
      commitDiff: (input) => call("repositories.commit-diff", input),
      compare: (input) => repositoryJson("compare", input),
      tree: (input) => repositoryJson("tree", input),
      changes: (input) => repositoryJson("changes", input),
      setChangesStaged: (input) => repositoryJson("set-changes-staged", input),
      commitChanges: (input) => call("repositories.commit-changes", input),
      commitChangesWithOptions: (input) => call("repositories.commit-changes-with-options", input),
      listCommitMessageModels: () => call("repositories.list-commit-message-models", {}),
      generateCommitMessage: (input) => call("repositories.generate-commit-message", input),
      blob: (input) => call("repositories.blob", input),
    },
    a2a: {
      listAgents: (options) => call("a2a.listAgents", {}, options?.signal),
      getAgentCard: (agentName, options) =>
        call("a2a.getAgentCard", { agentName }, options?.signal),
      request: (agentName, request, options) =>
        call(
          "a2a.request",
          { agentName, method: request.method, params: request.params },
          options?.signal,
        ),
      stream: async (agentName, request, listener, options) => {
        const streamId = crypto.randomUUID();
        const subscription = subscribe(router, "a2a.event", (data) => {
          const event = data as { streamId: string; event: unknown };
          if (event.streamId === streamId) listener(event.event);
        });
        try {
          await call(
            "a2a.stream",
            { streamId, agentName, method: request.method, params: request.params },
            options?.signal,
          );
        } finally {
          subscription.dispose();
        }
      },
    },
    server: {
      request: (path, options) => {
        const { signal, ...rest } = options ?? {};
        return call("server.request", { path, ...rest }, signal);
      },
    },
    http: {
      request: async (request) => {
        const { signal, ...rest } = request;
        const response = await call<Omit<HttpResponse, "text" | "json">>(
          "http.request",
          rest,
          signal,
        );
        return {
          ...response,
          text: () => decodeText(response.body),
          json: <T>() => JSON.parse(decodeText(response.body)) as T,
        };
      },
    },
    chat: {
      composer: { insertText: (text) => call("chat.composer.insertText", { text }) },
      createFloatingChat: async (options) =>
        createFloatingChat(call, options, (listener) =>
          subscribe(router, "chat.floating.contextCleared", listener),
        ),
      observe: async (filter, listener) => {
        const subscriptionId = crypto.randomUUID();
        const subscription = subscribe(router, "chat.event", (data) => {
          const event = data as { subscriptionId: string; event: ChatEvent };
          if (event.subscriptionId === subscriptionId) listener(event.event);
        });
        try {
          await call("chat.observe", { subscriptionId, filter });
        } catch (error) {
          subscription.dispose();
          throw error;
        }
        return {
          dispose: () => {
            subscription.dispose();
            void call("chat.unobserve", { subscriptionId }).catch((error: unknown) =>
              console.error(error),
            );
          },
        };
      },
    },
    ui: {
      notify: (notification) => {
        void call("ui.notify", notification).catch((error: unknown) => console.error(error));
      },
      createFloatingButton: async (options) => {
        const buttonId = await call<number>("ui.floatingButton.create", options);
        let disposal: Promise<void> | undefined;
        return { dispose: () => (disposal ??= call("ui.floatingButton.dispose", { buttonId })) };
      },
      closeFloatingPopup: () => call("ui.closeFloatingPopup"),
      openExternal: (url) => call("ui.openExternal", { url }),
      showWorkspaceMenu: (request, options) =>
        call("ui.showWorkspaceMenu", request, options?.signal),
      showRepositoryChangeMenu: (request, options) =>
        call("ui.showRepositoryChangeMenu", request, options?.signal),
      showWorkspaceDialog: (view, params, options) =>
        call("ui.showWorkspaceDialog", { view, params: params ?? null }, options?.signal),
      closeWorkspaceDialog: (result) => call("ui.closeWorkspaceDialog", result ?? null),
      previewImage: (image) => call("ui.previewImage", image),
    },
    theme: {
      get: () => themeState.theme,
      onDidChange: onThemeChange,
      apply: () => {
        applyCurrentTheme();
        return onThemeChange(applyCurrentTheme);
      },
    },
  };
  return api;
}
