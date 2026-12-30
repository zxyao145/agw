import { isDeepStrictEqual } from "node:util";
import { configureApiRuntime } from "@agw/api";
import {
  chatHttpClient,
  configureExecutionRuntime,
  type ChatConnectionIdentity,
} from "@agw/chat-runtime";
import {
  matchesChatEvent,
  snapshotChatEvent,
  type ChatEvent,
  type ChatEventFilter,
} from "@agw/execution-core";
import {
  createExtensionError,
  type DraftSnapshot,
  RpcEndpoint,
  type ExecutionCloseReason,
  type HostContext,
  type OpenFileOptions,
  type OpenMainViewOptions,
  type RpcPort,
  type WorkspaceState,
} from "@agw/extension-sdk";
import { toExtensionIpcResult } from "../main/extensions/extension-ipc-result";
import type {
  AgwDesktopBridge,
  ExtensionCaller,
  ExtensionEvent,
  ExtensionFileSystemRequest,
  ExtensionFileSystemResult,
  ExtensionIpcResult,
  ExtensionWatchRequest,
  JsonValue,
} from "../shared/contracts";
import type { ExtensionProcessPage } from "../shared/extension-process";
import {
  ExtensionRpcScheduler,
  MAX_EXTENSION_RPC_CONTROL_BYTES,
  prepareExtensionRpcMessage,
} from "../shared/extension-transport";
import type { FileAccessContext, ExtensionNativeServices } from "./native-services";
import {
  ExtensionBridgeBroker as RendererExtensionBridgeBroker,
  type BrokerExtension,
  type FrameConnectionInfo,
  type HostTheme,
  type ImagePreviewRequest,
} from "../../renderer/src/runtime/extensions/extension-bridge-broker";
import {
  ContextService as ExtensionContextService,
  connectionChangedError,
  connectionKeyOf,
  type ConnectionIdentity,
  type HostContextBase,
} from "../../renderer/src/runtime/extensions/context-service";
import { A2AService as ExtensionA2AService } from "../../renderer/src/runtime/extensions/a2a-service";
import {
  CloudAccessGrants as ExtensionCloudAccessGrants,
  CloudFileSystem as ExtensionCloudFileSystem,
} from "../../renderer/src/runtime/extensions/cloud-file-system";
import {
  ProjectDocumentStore,
  type DocumentRead,
  type DocumentWrite,
} from "./project-document-store";
import {
  ExecutionService as ExtensionExecutionService,
  type SessionOwner,
} from "../../renderer/src/runtime/extensions/execution-service";

const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;

const DEFAULT_WORKSPACE: WorkspaceState = {
  sidebarVisible: true,
  activeSidebarViewId: "agw.conversations",
  activeMainViewId: null,
};

const DEFAULT_THEME: HostTheme = {
  theme: { id: "default", title: "Default", kind: "light", tokens: {} },
};

type PreviewStore = {
  store(request: ImagePreviewRequest): Promise<string>;
  release(src: string): Promise<void>;
};

type PendingConnection = {
  info: FrameConnectionInfo;
  resolve(value: null): void;
  reject(error: unknown): void;
};
type PendingPage = { page: ExtensionProcessPage; port: RpcPort };
type ActivePage = {
  pageId: string;
  instanceId: string;
  sequence: number;
  lastAcknowledged: number;
  lastPong: number;
  terminating: boolean;
  heartbeatPaused: boolean;
};
type OpenFileCheck = { check(): void };
type ChatListener = {
  filter: ChatEventFilter;
  listener(event: ChatEvent, identity: ChatConnectionIdentity): void;
};

const NATIVE_UI_METHODS = new Set([
  "showExtensionOpenDialog",
  "showExtensionSaveDialog",
  "createExtensionFloatingButton",
  "disposeExtensionFloatingButton",
  "closeExtensionFloatingPopup",
  "openExternal",
]);

function invalidArgument(message: string): Error {
  return createExtensionError("ERR_INVALID_ARGUMENT", message);
}

function pageKey(frameId: string, pageId: string): string {
  return JSON.stringify([frameId, pageId]);
}

function sameOrigin(
  left: FrameConnectionInfo["origin"],
  right: FrameConnectionInfo["origin"],
): boolean {
  return left === null
    ? right === null
    : right !== null && left.serverId === right.serverId && left.userId === right.userId;
}

function matchesPage(info: FrameConnectionInfo, page: ExtensionProcessPage): boolean {
  return (
    info.instanceId === page.instanceId &&
    info.extensionId === page.extensionId &&
    info.frameId === page.frameId &&
    info.pageId === page.pageId &&
    info.kind === page.kind &&
    info.releaseHash === page.releaseHash &&
    sameOrigin(info.origin, page.origin)
  );
}

function initialPlatform(): HostContext["app"]["platform"] {
  if (process.platform === "win32" || process.platform === "linux") return process.platform;
  return "darwin";
}

function assertRpcControlOnly(message: Parameters<typeof prepareExtensionRpcMessage>[0]): void {
  const prepared = prepareExtensionRpcMessage(message);
  if (prepared.transfers.length > 0 || prepared.controlBytes > MAX_EXTENSION_RPC_CONTROL_BYTES) {
    throw invalidArgument("The UI callback payload exceeds the control message limit.");
  }
}

function tuple<T extends unknown[]>(value: unknown, length: number): T {
  if (!Array.isArray(value) || value.length !== length) {
    throw invalidArgument(`Expected ${length} RPC arguments.`);
  }
  return value as T;
}

function tupleWithOptional<T extends unknown[]>(
  value: unknown,
  minimum: number,
  maximum: number,
): T {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) {
    throw invalidArgument("The RPC argument count is invalid.");
  }
  return value as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class UtilityExtensionBroker {
  private readonly context = new ExtensionContextService(
    { version: "", platform: initialPlatform(), architecture: process.arch },
    DEFAULT_WORKSPACE,
  );
  private readonly cloudGrants = new ExtensionCloudAccessGrants();
  private readonly extensions = new Map<string, BrokerExtension>();
  private readonly availability = new Map<
    string,
    { releaseHash: string | null; available: boolean }
  >();
  private readonly pendingConnections = new Map<string, PendingConnection>();
  private readonly pendingPages = new Map<string, PendingPage>();
  private readonly activePages = new Map<string, ActivePage>();
  private readonly closingFrames = new Set<string>();
  private readonly openFileChecks = new Map<string, OpenFileCheck>();
  private readonly chatListeners = new Set<ChatListener>();
  private readonly scheduler = new ExtensionRpcScheduler();
  private readonly broker: RendererExtensionBridgeBroker;
  private readonly executionService: ExtensionExecutionService;
  private readonly workbench: RpcEndpoint;
  private readonly documents: ProjectDocumentStore;
  private readonly documentPort?: RpcEndpoint;
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;
  private sleeping = false;
  private readonly native: RpcEndpoint;
  private readonly hostInstanceId: string;
  private readonly previews: PreviewStore;
  private readonly services: Pick<ExtensionNativeServices, "request">;
  private readonly httpRequest: AgwDesktopBridge["extensionHttpRequest"];
  private readonly cancelHttp: AgwDesktopBridge["cancelExtensionHttpRequest"];
  private theme: HostTheme = DEFAULT_THEME;
  private explicitAuth: boolean | null = null;
  private nextOpenFileCheckId = 0;
  private disposed = false;

  public constructor(
    native: RpcEndpoint,
    port: RpcPort,
    hostInstanceId: string,
    previews: PreviewStore,
    services: Pick<ExtensionNativeServices, "request">,
    httpRequest: AgwDesktopBridge["extensionHttpRequest"],
    cancelHttp: AgwDesktopBridge["cancelExtensionHttpRequest"],
    documentPort?: RpcPort,
  ) {
    this.native = native;
    this.hostInstanceId = hostInstanceId;
    this.previews = previews;
    this.services = services;
    this.httpRequest = httpRequest;
    this.cancelHttp = cancelHttp;
    this.context.onConnectionChanged(() => this.cloudGrants.clear());

    const bridge = this.createBridge();
    const cloud = new ExtensionCloudFileSystem(this.context, this.cloudGrants, (location, item) => {
      this.documents.invalidate(
        { ...location, serverId: this.context.snapshot().server.id, type: "changed" },
        false,
      );
      this.fireWorkbench("fileWritten", [{ ...location, item }]);
    });
    this.documents = new ProjectDocumentStore(this.context, cloud, (event) => {
      this.broker.documentsChanged(event);
      this.fireWorkbench("documents.changed", [event]);
    });
    if (documentPort)
      this.documentPort = new RpcEndpoint(documentPort, {
        request: (method, args, signal) => {
          if (method === "documents.readCurrent")
            return this.documents.read({ kind: "host" }, args as DocumentRead, signal);
          if (method === "documents.saveCurrent") {
            const snapshot = args as DocumentWrite;
            return this.documents.save({ kind: "host" }, snapshot, (sha256) =>
              this.documentPort?.emit("documents.unconfirmed", { uri: snapshot.uri, sha256 }),
            );
          }
          throw invalidArgument("Unknown document method.");
        },
      });
    const execution = new ExtensionExecutionService({
      context: this.context,
      deliver: (owner, event, data) => this.broker.deliverExecution(owner, event, data),
      refreshConversations: (projectId) => this.fireWorkbench("refreshConversations", [projectId]),
      chat: chatHttpClient,
    });
    this.executionService = execution;
    const layout = {
      showSidebarView: (id: string) => this.requestWorkbench<void>("layout.showSidebarView", [id]),
      toggleSidebarView: (id: string) =>
        this.requestWorkbench<void>("layout.toggleSidebarView", [id]),
      setSidebarVisible: (visible: boolean) =>
        this.requestWorkbench<void>("layout.setSidebarVisible", [visible]),
      openMainView: (id: string, params: JsonValue, options: OpenMainViewOptions) =>
        this.requestWorkbench<void>("layout.openMainView", [id, params, options]),
    };
    const drafts = this.documentPort;
    this.broker = new RendererExtensionBridgeBroker({
      bridge: () => bridge,
      codec: () => bridge,
      hostInstanceId,
      context: this.context,
      layout,
      cloud,
      documents: this.documents,
      draft:
        drafts &&
        ((frameId, pageId, uri, action) =>
          drafts.request<DraftSnapshot>("documents.draft", [frameId, pageId, uri, action])),
      execution,
      a2a: new ExtensionA2AService(this.context),
      chat: this.chatSource(),
      extension: (extensionId) => this.extensions.get(extensionId) ?? null,
      scheduleRequest: (owner, run, signal) => this.scheduler.schedule(owner, run, { signal }),
      onServerVersionMismatch: () => this.fireWorkbench("onServerVersionMismatch", []),
      theme: () => this.theme,
      isFrameClosing: (frameId) => this.closingFrames.has(frameId),
      insertComposerText: (text) => this.requestWorkbench<void>("insertComposerText", [text]),
      notify: (extensionId, notification) =>
        this.requestWorkbench<void>("notify", [extensionId, notification]),
      onPong: (frameId, pageId, sequence) => this.onPagePong(frameId, pageId, sequence),
      openFile: (extensionId, uri, options, checkCaller) =>
        this.requestOpenFile(extensionId, uri, options, checkCaller),
      setUnsavedChanges: (frameId, pageId, unsaved) =>
        this.requestWorkbench<void>("setUnsavedChanges", [frameId, pageId, unsaved]),
      setSaveStatus: (frameId, pageId, status) =>
        this.requestWorkbench<void>("setSaveStatus", [frameId, pageId, status]),
      setTabToolbarItems: (frameId, pageId, items) =>
        this.requestWorkbench<void>("setTabToolbarItems", [frameId, pageId, items]),
      setFileHeaderItems: (frameId, pageId, items) =>
        this.requestWorkbench<void>("setFileHeaderItems", [frameId, pageId, items]),
      confirmOpenExternal: (extensionId, url) =>
        this.requestWorkbench<boolean>("confirmOpenExternal", [extensionId, url]),
      showMessageBox: (owner, request) =>
        this.requestWorkbench<number>("showMessageBox", [owner, request]),
      showWorkspaceMenu: (owner, request, signal) =>
        this.requestWorkbench<string | null>("showWorkspaceMenu", [owner, request], signal),
      showWorkspaceDialog: (owner, view, params, signal) =>
        this.requestWorkbench("showWorkspaceDialog", [owner, view, params], signal),
      closeWorkspaceDialog: (owner, result) =>
        this.requestWorkbench("closeWorkspaceDialog", [owner, result]),
      previewImage: (owner, request) => this.previewImage(owner, request),
      floatingChat: {
        register: (owner, context) =>
          this.requestWorkbench<void>("floatingChat.register", [owner, context]),
        setContext: (owner, context) =>
          this.requestWorkbench<void>("floatingChat.setContext", [owner, context]),
        open: (owner, context) =>
          this.requestWorkbench<void>("floatingChat.open", [owner, context]),
        close: (owner) => this.requestWorkbench<void>("floatingChat.close", [owner]),
        dispose: (owner) => this.requestWorkbench<void>("floatingChat.dispose", [owner]),
      },
    });
    this.workbench = new RpcEndpoint(port, {
      request: (method, args) => this.handleWorkbenchRequest(method, args),
      event: (name, args) => this.handleWorkbenchEvent(name, args),
    });
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  public attachPage(page: ExtensionProcessPage, port: RpcPort): void {
    if (this.disposed) {
      port.close();
      return;
    }
    if (this.closingFrames.has(page.frameId)) {
      port.close();
      this.terminatePage(page.frameId, page.pageId);
      return;
    }
    const key = pageKey(page.frameId, page.pageId);
    this.pendingPages.get(key)?.port.close();
    this.pendingPages.set(key, { page, port });
    this.tryAttach(key);
  }

  public disconnectPage(frameId: string, pageId?: string): void {
    for (const [key, pending] of this.pendingPages) {
      if (
        pending.page.frameId === frameId &&
        (pageId === undefined || pending.page.pageId === pageId)
      ) {
        pending.port.close();
        this.pendingPages.delete(key);
      }
    }
    for (const [key, pending] of this.pendingConnections) {
      if (
        pending.info.frameId === frameId &&
        (pageId === undefined || pending.info.pageId === pageId)
      ) {
        this.rejectPendingConnection(key);
      }
    }
    const active = this.activePages.get(frameId);
    if (!active || (pageId !== undefined && active.pageId !== pageId)) {
      if (pageId === undefined) this.closingFrames.delete(frameId);
      return;
    }
    this.broker.disconnect(frameId, active.pageId);
    this.activePages.delete(frameId);
    if (pageId === undefined) this.closingFrames.delete(frameId);
    void this.executionClosePage(frameId, active.pageId).catch((error: unknown) => {
      console.error(`Unable to close execution sessions for ${frameId}.`, error);
    });
  }

  public pauseHeartbeat(frameId: string, pageId: string, paused: boolean): void {
    const pending = this.pendingPages.get(pageKey(frameId, pageId));
    if (pending) pending.page.heartbeatPaused = paused;
    const page = this.activePages.get(frameId);
    if (page?.pageId === pageId && page.heartbeatPaused !== paused) {
      page.heartbeatPaused = paused;
      page.lastPong = performance.now();
    }
  }

  public setSleeping(sleeping: boolean): void {
    if (this.sleeping && !sleeping) this.documents.resync();
    this.sleeping = sleeping;
    if (!sleeping) {
      const now = performance.now();
      for (const page of this.activePages.values()) page.lastPong = now;
    }
  }

  public fileChanged(event: Extract<ExtensionEvent, { type: "file-change" }>): void {
    const active = this.activePages.get(event.frameId);
    if (!active || active.pageId !== event.pageId || active.instanceId !== event.extensionId) {
      return;
    }
    this.broker.emit(event.frameId, event.pageId, "fs.changed", {
      watchId: event.watchId,
      event: event.event,
    });
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.heartbeatTimer);
    for (const pending of this.pendingPages.values()) pending.port.close();
    this.pendingPages.clear();
    for (const key of this.pendingConnections.keys()) this.rejectPendingConnection(key);
    for (const [frameId, active] of this.activePages) {
      this.broker.disconnect(frameId, active.pageId);
      this.scheduler.cancelOwner(active.instanceId);
      void this.executionCloseFrame(frameId).catch((error: unknown) => {
        console.error(`Unable to close execution sessions for ${frameId}.`, error);
      });
    }
    this.activePages.clear();
    this.cloudGrants.clear();
    this.extensions.clear();
    this.availability.clear();
    this.openFileChecks.clear();
    this.workbench.close("ERR_FRAME_GONE", "The workbench port was closed.");
    this.documentPort?.close("ERR_FRAME_GONE", "The document port was closed.");
    this.documents.dispose();
  }

  private createBridge(): AgwDesktopBridge {
    return new Proxy({} as AgwDesktopBridge, {
      get: (_target, property) => {
        if (typeof property !== "string") return undefined;
        switch (property) {
          case "extensionFileSystem":
            return (caller: ExtensionCaller, request: ExtensionFileSystemRequest) =>
              this.fileSystem(caller, request);
          case "extensionWatch":
            return (
              caller: ExtensionCaller,
              request: ExtensionWatchRequest,
              signal?: AbortSignal,
            ) => this.watch(caller, request, signal);
          case "extensionUnwatch":
            return (caller: ExtensionCaller, watchId: string) => this.unwatch(caller, watchId);
          case "revealExtensionPath":
            return (caller: ExtensionCaller, uri: string) => this.reveal(caller, uri);
          case "decodeText":
            return (bytes: Uint8Array, encoding?: string) =>
              this.serviceCapability("decodeText", { bytes, encoding });
          case "encodeText":
            return (text: string, options: unknown) =>
              this.serviceCapability("encodeText", { text, options });
          case "listTextEncodings":
            return () => this.serviceRequest("listTextEncodings", {});
          case "extensionHttpRequest":
            return this.httpRequest;
          case "cancelExtensionHttpRequest":
            return this.cancelHttp;
          default:
            return (...args: unknown[]) =>
              NATIVE_UI_METHODS.has(property)
                ? this.requestNativeUi(property, args)
                : this.native.request(property, args);
        }
      },
    });
  }

  private async fileSystem<R extends ExtensionFileSystemRequest>(
    caller: ExtensionCaller,
    request: R,
  ): Promise<ExtensionIpcResult<ExtensionFileSystemResult[R["operation"]]>> {
    return toExtensionIpcResult(async () => {
      const context = await this.native.request<FileAccessContext>("extensionFileContext", [
        caller,
      ]);
      return (await this.serviceRequest<ExtensionFileSystemResult[R["operation"]]>(
        "extensionFileSystem",
        { context, request },
      )) as ExtensionFileSystemResult[R["operation"]];
    });
  }

  private async watch(
    caller: ExtensionCaller,
    request: ExtensionWatchRequest,
    signal?: AbortSignal,
  ): Promise<ExtensionIpcResult<null>> {
    return toExtensionIpcResult(async () => {
      const context = await this.native.request<FileAccessContext>(
        "extensionFileContext",
        [caller],
        { signal },
      );
      return await this.serviceRequest<null>(
        "extensionWatch",
        {
          context,
          owner: {
            extensionId: caller.instanceId,
            frameId: caller.frameId,
            pageId: caller.pageId,
          },
          request,
        },
        signal,
      );
    });
  }

  private async unwatch(
    caller: ExtensionCaller,
    watchId: string,
  ): Promise<ExtensionIpcResult<null>> {
    return toExtensionIpcResult(async () => {
      await this.native.request<FileAccessContext>("extensionFileContext", [caller]);
      return (await this.serviceRequest<null>("extensionUnwatch", {
        extensionId: caller.instanceId,
        watchId,
      })) as null;
    });
  }

  private async reveal(caller: ExtensionCaller, uri: string): Promise<ExtensionIpcResult<null>> {
    return toExtensionIpcResult(async () => {
      const context = await this.native.request<FileAccessContext>("extensionFileContext", [
        caller,
      ]);
      return (await this.serviceRequest<null>("extensionRevealPath", { context, uri })) as null;
    });
  }

  private serviceCapability<T>(method: string, args: unknown): Promise<ExtensionIpcResult<T>> {
    return toExtensionIpcResult(() => this.serviceRequest<T>(method, args));
  }

  private serviceRequest<T>(
    method: string,
    args: unknown,
    signal = new AbortController().signal,
  ): Promise<T> {
    return this.services.request(method, args, signal) as Promise<T>;
  }

  private async requestNativeUi<T>(method: string, args: unknown[]): Promise<T> {
    assertRpcControlOnly({ kind: "request", id: 1, method, params: args });
    const value = await this.native.request<T>(method, args);
    assertRpcControlOnly({ kind: "response", id: 1, ok: true, value });
    return value;
  }

  private async requestWorkbench<T>(
    method: string,
    args: unknown[],
    signal?: AbortSignal,
  ): Promise<T> {
    assertRpcControlOnly({ kind: "request", id: 1, method, params: args });
    const value = await this.workbench.request<T>(method, args, { signal });
    assertRpcControlOnly({ kind: "response", id: 1, ok: true, value });
    return value;
  }

  private fireWorkbench(method: string, args: unknown[]): void {
    void this.requestWorkbench(method, args).catch((error: unknown) => {
      console.error(`Workbench callback ${method} failed.`, error);
    });
  }

  private async requestOpenFile(
    extensionId: string,
    uri: string,
    options: OpenFileOptions,
    checkCaller: () => void,
  ): Promise<void> {
    const token = `open-file-${++this.nextOpenFileCheckId}`;
    this.openFileChecks.set(token, { check: checkCaller });
    try {
      await this.requestWorkbench("openFile", [extensionId, uri, options, token]);
    } finally {
      this.openFileChecks.delete(token);
    }
  }

  private async previewImage(owner: SessionOwner, request: ImagePreviewRequest): Promise<void> {
    const src = await this.previews.store(request);
    try {
      await this.requestWorkbench("previewImage", [owner, { src, name: request.name }]);
    } finally {
      await this.previews.release(src);
    }
  }

  private chatSource(): Pick<typeof chatHttpClient, "subscribe"> {
    return {
      subscribe: (filter, listener) => {
        const unsubscribe = chatHttpClient.subscribe(filter, listener);
        const remote: ChatListener = { filter, listener };
        this.chatListeners.add(remote);
        return () => {
          unsubscribe();
          this.chatListeners.delete(remote);
        };
      },
    };
  }

  private dispatchChatTraffic(value: unknown): void {
    const [event, identity] = tuple<[unknown, unknown]>(value, 2);
    if (!isRecord(identity) || typeof identity.baseUrl !== "string") {
      throw invalidArgument("The chat traffic identity is invalid.");
    }
    if (identity.token !== null && typeof identity.token !== "string") {
      throw invalidArgument("The chat traffic token is invalid.");
    }
    const snapshot = snapshotChatEvent(event as ChatEvent);
    const connection = identity as ChatConnectionIdentity;
    for (const subscription of this.chatListeners) {
      if (matchesChatEvent(subscription.filter, snapshot)) {
        subscription.listener(snapshot, connection);
      }
    }
  }

  private async handleWorkbenchRequest(method: string, value: unknown): Promise<unknown> {
    switch (method) {
      case "connect": {
        const [info, extension] = tuple<[FrameConnectionInfo, BrokerExtension]>(value, 2);
        if (this.closingFrames.has(info.frameId)) {
          throw createExtensionError("ERR_FRAME_CLOSING", "The frame is closing.");
        }
        if (extension.manifest.id !== info.extensionId) {
          throw invalidArgument("The connected extension metadata does not match its frame.");
        }
        const override = this.availability.get(info.instanceId);
        const current = override
          ? { ...extension, releaseHash: override.releaseHash, serverAvailable: override.available }
          : extension;
        this.extensions.set(info.instanceId, current);
        const key = pageKey(info.frameId, info.pageId);
        for (const [pendingKey, pending] of this.pendingPages) {
          if (pending.page.frameId === info.frameId && pendingKey !== key) {
            pending.port.close();
            this.pendingPages.delete(pendingKey);
          }
        }
        for (const [pendingKey, pending] of this.pendingConnections) {
          if (pending.info.frameId === info.frameId) this.rejectPendingConnection(pendingKey);
        }
        return new Promise<null>((resolve, reject) => {
          this.pendingConnections.set(key, { info, resolve, reject });
          this.tryAttach(key);
        });
      }
      case "documents.observe": {
        const [owner, uri] = tuple<[string, string | null]>(value, 2);
        this.documents.observe(owner, uri);
        return null;
      }
      case "documents.refresh": {
        const [event] = tuple<[Parameters<ProjectDocumentStore["invalidate"]>[0]]>(value, 1);
        this.documents.invalidate(event);
        return null;
      }
      case "call": {
        const [frameId, methodName, params] = tuple<[string, string, unknown]>(value, 3);
        return this.broker.call(frameId, methodName, params);
      }
      case "disconnect": {
        const [frameId, pageId] = tupleWithOptional<[string, string | null | undefined]>(
          value,
          1,
          2,
        );
        this.disconnectPage(frameId, pageId ?? undefined);
        return null;
      }
      case "emit": {
        const [frameId, pageId, name, data] = tuple<[string, string | null, string, unknown]>(
          value,
          4,
        );
        this.broker.emit(frameId, pageId, name, data);
        return null;
      }
      case "setContext": {
        const [identity, snapshot, explicitAuth] = tuple<
          [ConnectionIdentity | null, HostContextBase, boolean]
        >(value, 3);
        this.setContext(identity, snapshot, explicitAuth);
        return null;
      }
      case "setExtensionAvailability": {
        const [extensionId, releaseHash, available] = tuple<[string, string | null, boolean]>(
          value,
          3,
        );
        this.availability.set(extensionId, { releaseHash, available });
        const current = this.extensions.get(extensionId);
        if (current) {
          this.extensions.set(extensionId, { ...current, releaseHash, serverAvailable: available });
        }
        this.broker.revokeStaleServerConnections();
        return null;
      }
      case "setTheme": {
        const [theme] = tuple<[HostTheme]>(value, 1);
        this.theme = theme;
        this.broker.broadcastTheme(theme);
        return null;
      }
      case "grantCloudRead": {
        const [extensionId, uri, directory] = tuple<[string, string, boolean]>(value, 3);
        const key = this.context.connectionKey;
        if (key !== null && !this.cloudGrants.allows(extensionId, uri, key)) {
          this.cloudGrants.grant(extensionId, uri, directory, key);
        }
        return null;
      }
      case "releaseExtension": {
        const [extensionId] = tuple<[string]>(value, 1);
        this.extensions.delete(extensionId);
        this.availability.delete(extensionId);
        this.cloudGrants.release(extensionId);
        this.scheduler.cancelOwner(extensionId);
        this.broker.revokeStaleServerConnections();
        return null;
      }
      case "setClosing": {
        const [frameId] = tuple<[string]>(value, 1);
        this.markClosing(frameId);
        return null;
      }
      case "settleSettingsWrites": {
        const [frameId] = tuple<[string]>(value, 1);
        await this.broker.settleSettingsWrites(frameId);
        return null;
      }
      case "execution.abortPendingCreations": {
        const [frameId, reason] = tuple<[string, Error]>(value, 2);
        this.executionAbortPendingCreations(frameId, reason);
        return null;
      }
      case "execution.closeFrame": {
        const [frameId, reason, notify] = tuple<[string, ExecutionCloseReason, boolean]>(value, 3);
        await this.executionCloseFrame(frameId, reason, notify);
        return null;
      }
      case "execution.closePage": {
        const [frameId, pageId] = tuple<[string, string]>(value, 2);
        await this.executionClosePage(frameId, pageId);
        return null;
      }
      case "execution.closeExtension": {
        const [extensionId, reason, notify] = tuple<[string, ExecutionCloseReason, boolean]>(
          value,
          3,
        );
        await this.executionCloseExtension(extensionId, reason, notify);
        return null;
      }
      case "validateOpenFileCaller": {
        const [token] = tuple<[string]>(value, 1);
        const check = this.openFileChecks.get(token);
        if (!check) throw connectionChangedError();
        check.check();
        return null;
      }
      case "chatTraffic":
        this.dispatchChatTraffic(value);
        return null;
      default:
        throw createExtensionError("ERR_UNKNOWN_METHOD", `Unknown workbench method: ${method}`);
    }
  }

  private handleWorkbenchEvent(name: string, value: unknown): void {
    if (name === "chatTraffic") this.dispatchChatTraffic(value);
  }

  private setContext(
    identity: ConnectionIdentity | null,
    snapshot: HostContextBase,
    explicitAuth: boolean,
  ): void {
    if (!isRecord(snapshot) || typeof explicitAuth !== "boolean") {
      throw invalidArgument("The workbench context is invalid.");
    }
    if (
      this.explicitAuth === explicitAuth &&
      this.context.connectionKey === (identity ? connectionKeyOf(identity) : null) &&
      isDeepStrictEqual(this.context.snapshot(), snapshot)
    )
      return;

    const baseUrl = identity?.baseUrl ?? "";
    const token = identity?.token ?? null;
    configureApiRuntime({ baseUrl, token, explicitAuth });
    configureExecutionRuntime({
      baseUrl,
      token: explicitAuth && !token ? "agw_signed_out" : token,
    });
    const authChanged = this.explicitAuth !== null && this.explicitAuth !== explicitAuth;
    this.explicitAuth = explicitAuth;
    this.context.applySnapshot(identity, snapshot, authChanged);
  }

  private rejectPendingConnection(key: string, error?: unknown): void {
    const connection = this.pendingConnections.get(key);
    if (!connection) return;
    this.pendingConnections.delete(key);
    connection.reject(
      error ?? createExtensionError("ERR_FRAME_GONE", "The extension page was disconnected."),
    );
  }

  private tryAttach(key: string): void {
    const connection = this.pendingConnections.get(key);
    const pending = this.pendingPages.get(key);
    if (!connection || !pending) return;
    if (this.closingFrames.has(connection.info.frameId)) {
      pending.port.close();
      this.pendingPages.delete(key);
      this.rejectPendingConnection(
        key,
        createExtensionError("ERR_FRAME_CLOSING", "The frame is closing."),
      );
      this.terminatePage(connection.info.frameId, connection.info.pageId);
      return;
    }
    if (!matchesPage(connection.info, pending.page)) {
      pending.port.close();
      this.pendingPages.delete(key);
      this.rejectPendingConnection(
        key,
        createExtensionError("ERR_CONNECTION_CHANGED", "The extension page identity changed."),
      );
      this.terminatePage(pending.page.frameId, pending.page.pageId);
      return;
    }
    const previous = this.activePages.get(connection.info.frameId);
    if (previous) {
      void this.executionClosePage(connection.info.frameId, previous.pageId).catch(
        (error: unknown) => {
          console.error(
            `Unable to close execution sessions for ${connection.info.frameId}.`,
            error,
          );
        },
      );
    }
    try {
      this.broker.connect(connection.info, pending.port);
    } catch (error) {
      pending.port.close();
      this.pendingPages.delete(key);
      this.rejectPendingConnection(key, error);
      this.terminatePage(pending.page.frameId, pending.page.pageId);
      return;
    }
    this.pendingConnections.delete(key);
    this.pendingPages.delete(key);
    this.activePages.set(connection.info.frameId, {
      pageId: connection.info.pageId,
      instanceId: connection.info.instanceId,
      sequence: 0,
      lastAcknowledged: 0,
      lastPong: performance.now(),
      terminating: false,
      heartbeatPaused: pending.page.heartbeatPaused === true,
    });
    connection.resolve(null);
  }

  private markClosing(frameId: string): void {
    this.closingFrames.add(frameId);
    for (const [key, connection] of this.pendingConnections) {
      if (connection.info.frameId === frameId)
        this.rejectPendingConnection(
          key,
          createExtensionError("ERR_FRAME_CLOSING", "The frame is closing."),
        );
    }
    for (const [key, pending] of this.pendingPages) {
      if (pending.page.frameId !== frameId) continue;
      pending.port.close();
      this.pendingPages.delete(key);
      this.terminatePage(frameId, pending.page.pageId);
    }
    this.executionAbortPendingCreations(frameId);
  }

  private onPagePong(frameId: string, pageId: string, sequence: number): void {
    const active = this.activePages.get(frameId);
    if (
      !active ||
      active.pageId !== pageId ||
      sequence <= active.lastAcknowledged ||
      sequence > active.sequence
    ) {
      return;
    }
    active.lastAcknowledged = sequence;
    active.lastPong = performance.now();
  }

  private heartbeat(): void {
    if (this.sleeping) return;
    const now = performance.now();
    for (const [frameId, active] of this.activePages) {
      if (active.terminating || active.heartbeatPaused) continue;
      if (now - active.lastPong >= HEARTBEAT_TIMEOUT_MS) {
        active.terminating = true;
        this.terminatePage(frameId, active.pageId);
        continue;
      }
      active.sequence++;
      this.broker.ping(frameId, active.sequence);
    }
  }

  private terminatePage(frameId: string, pageId: string): void {
    void this.native
      .request("terminateExtensionFrameProcess", [this.hostInstanceId, frameId, pageId])
      .catch((error: unknown) =>
        console.error(`Unable to terminate extension frame ${frameId}.`, error),
      );
  }

  private executionAbortPendingCreations(
    frameId: string,
    reason: Error = createExtensionError("ERR_FRAME_CLOSING", "The frame is closing."),
  ): void {
    this.executionService.abortPendingCreations(frameId, reason);
  }

  private executionClosePage(frameId: string, pageId: string): Promise<void> {
    return this.executionService.closePage(frameId, pageId);
  }

  private executionCloseFrame(
    frameId: string,
    reason: ExecutionCloseReason = "connection-lost",
    notify = false,
  ): Promise<void> {
    return this.executionService.closeFrame(frameId, reason, notify);
  }

  private executionCloseExtension(
    extensionId: string,
    reason: ExecutionCloseReason,
    notify: boolean,
  ): Promise<void> {
    return this.executionService.closeExtension(extensionId, reason, notify);
  }
}
