import { conversationComposerStorage, conversationImageDrafts } from "@agw/chat";
import { getApiRuntime } from "@agw/api";
import type { FileItem } from "@agw/projects-core";
import { chatHttpClient } from "@agw/chat-runtime";
import { icons } from "lucide-react";
import { toast } from "sonner";
import type {
  AgwDesktopBridge,
  ExtensionEvent,
  ExtensionFrameBounds,
  ExtensionPortMessage,
  ExtensionRecoveryNotice,
  ExtensionSafeModeState,
  HostConfirmationRequest,
  InstalledExtension,
  JsonValue,
  ServerExtensionArchive,
  ServerExtensionCatalog,
  ServerExtensionOrigin,
  UnsavedFileItem,
} from "@desktop/shared/contracts";
import {
  createExtensionError,
  type DocumentSaveStatus,
  type DraftAction,
  type ExecutionCloseReason,
  type ExtensionAction,
  ExtensionError,
  type ExtensionFrameKind,
  type FileHeaderItem,
  type FileViewerFile,
  type FileViewerParams,
  type HostContext,
  type OpenFileOptions,
  normalizeFloatingChatContext,
  type TabToolbarItem,
  type WorkspaceMenuRequest,
} from "@agw/extension-sdk";
import { DEFAULT_THEME_ID } from "@desktop/shared/appearance";
import { desktopApiVersion, extensionDisplayName } from "@desktop/shared/extension-manifest";
import { parseHostPermissions } from "@desktop/shared/extension-host-permissions";
import { sameWorkspaceTabScope } from "@desktop/shared/contracts/workspace-tabs";
import { EXTENSION_HOST_PORT_CHANNEL } from "@desktop/shared/extension-process";
import { DEFAULT_THEME_TITLE } from "../appearance/resolve-theme";
import { SourceDocuments } from "../source/source-documents";
import type {
  DocumentChange,
  DocumentRead,
  DocumentWrite,
} from "../../../../src/extension-host/project-document-store";
import type { DecodedText } from "@desktop/shared/contracts";
import {
  CloudAccessGrants,
  CloudFileSystem,
  type FileWriteLocation,
  formatCloudUri,
  parseCloudUri,
} from "./cloud-file-system";
import { ContextService } from "./context-service";
import { extensionRegistration } from "./extension-contributions";
import {
  type BrokerExtension,
  type ExtensionTextCodec,
  type FrameConnectionInfo,
  type HostTheme,
  type MessageBoxRequest,
  workspaceViewParams,
} from "./extension-bridge-broker";
import type { SessionOwner } from "./execution-service";
import {
  EXTENSION_IFRAME_LAYER,
  iframeMenuAnchor,
  setIframeLayout,
} from "./extension-iframe-layout";
import { ExtensionWorkbench } from "./extension-workbench";
import {
  BUILT_IN_VIEWS,
  extensionViewId,
  isBuiltInViewId,
  settingsExtensionId,
  settingsInstanceKey,
  tabIdOfInstance,
} from "./workspace-ids";
import { WorkspaceLayoutStore } from "./workspace-layout-store";
import { activeViewIdOf, tabKey, type FileLocation } from "./workspace-tab";
import { activeTabOf, WorkspaceTabsStore, type TabGroupScope } from "./workspace-tabs-store";
import { fileViewerDefault, type WorkspaceView, WorkspaceRegistry } from "./workspace-registry";

export const HANDSHAKE_TIMEOUT_MS = 15_000;
export const ACTIVATION_HOOK_TIMEOUT_MS = 15_000;
export const DEACTIVATE_TIMEOUT_MS = 5_000;
export const UNLOAD_TIMEOUT_MS = 1_000;
const FOCUS_TIMEOUT_MS = 1_000;
const MAX_BLOCKED_REQUESTS = 20;

export type ExtensionRuntimeStatus =
  | "inactive"
  | "activating"
  | "active"
  | "deactivating"
  | "failed"
  | "invalid"
  | "incompatible";

export type ExtensionFailure = { code: string; message: string };

export type BlockedRequest = { url: string; resourceType: string; reason: string; time: string };

export type HostFrameState = {
  frameId: string;
  instanceKey: string;
  instanceId: string;
  extensionId: string;
  kind: ExtensionFrameKind;
  viewId: string | null;
  status: "loading" | "ready";
  snapshot: string | null;
};

export type ExtensionState = {
  id: string;
  instanceId: string;
  extensionId: string;
  installed: InstalledExtension;
  pendingUpdate: boolean;
  status: ExtensionRuntimeStatus;
  error: ExtensionFailure | null;
  blockedRequests: readonly BlockedRequest[];
  frames: readonly HostFrameState[];
};

/** 等待回答的消息框及发出它的页面；页面离开时撤回。A message box awaiting its answer and the page that asked; withdrawn when the page goes away. */
type PendingMessageBox = {
  frameId: string;
  pageId: string;
  reject(error: Error): void;
};

export type ExtensionHostSnapshot = {
  started: boolean;
  safeMode: ExtensionSafeModeState | null;
  serverSyncError: string | null;
  recoveryNotices: readonly ExtensionRecoveryNotice[];
  extensions: readonly ExtensionState[];
  /** 握手失败、崩溃或失去响应的视图。Views whose handshake failed, crashed or hung. */
  instanceErrors: Readonly<Record<string, ExtensionFailure>>;
  /** 有未保存修改的文件查看器。File viewers with unsaved changes. */
  unsavedInstanceKeys: readonly string[];
  unsavedSourceTabIds: readonly string[];
  pendingFileFragment?: { uri: string; extensionId: string; fragment: string };
  /** 各个查看器实例的保存状态。Save status by viewer instance. */
  saveStatuses: Readonly<Record<string, DocumentSaveStatus>>;
  /** 各个查看器实例的文件标题栏条目。File header items by viewer instance. */
  fileHeaderItems: Readonly<Record<string, readonly FileHeaderItem[]>>;
  tabToolbarItems: Readonly<Record<string, readonly TabToolbarItem[]>>;
  /** 视图请求的图片预览（`ui.previewImage`）；没有时为 null。The image preview a view requested (`ui.previewImage`), or null. */
  imagePreview: ExtensionImagePreview | null;
  workspaceMenu: (WorkspaceMenuRequest & { id: number }) | null;
  workspaceDialog: Pick<HostFrameState, "frameId" | "snapshot"> | null;
  iframeDialog?: { frameId: string; title: string };
  floatingChat: FloatingChatSnapshot | null;
  floatingChatButton: { owner: string; obscured: boolean } | null;
};

export type FloatingChatSnapshot = {
  open: boolean;
  context: Record<string, string>;
  ownerFrameId: string | null;
  ownerPageId: string | null;
};

type PendingWorkspaceDialog = {
  owner: SessionOwner;
  scope: { serverId: string; projectId: string | null };
  frame: HostFrame | null;
  focused: boolean;
  closing: boolean;
  failure?: ExtensionFailure;
  result: PromiseWithResolvers<JsonValue>;
  release(): void;
};

type FullViewFloatingChat = {
  scope: TabGroupScope;
  contextScope: { serverId: string; projectId: string | null };
  tabId: string | null;
  instanceKey: string;
  sidebarViewId: string | null;
  buttonOwner: string;
  chat: FloatingChatSnapshot;
};

/** 宿主显示的图片预览；`src` 为宿主页面中的 Blob URL。An image preview the host shows; `src` is a Blob URL in the host page. */
export type ExtensionImagePreview = { id: number; src: string; name: string };

type PendingImagePreview = {
  /** snapshot 中的对象，预览期间保持不变。The snapshot's object, unchanged while the preview shows. */
  preview: ExtensionImagePreview;
  frameId: string;
  pageId: string;
  resolve(): void;
  reject(error: Error): void;
};

type PendingWorkspaceMenu = {
  id: number;
  owner: SessionOwner;
  scope: { serverId: string; projectId: string | null };
  menu: ExtensionHostSnapshot["workspaceMenu"];
  release(): void;
  resolve(selection: string | null): void;
  reject(error: unknown): void;
};

type Deferred = {
  promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
  settled: boolean;
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const result: Deferred = {
    promise,
    settled: false,
    resolve: () => {
      result.settled = true;
      resolve();
    },
    reject: (error) => {
      result.settled = true;
      reject(error);
    },
  };
  promise.catch(() => undefined);
  return result;
}

type HostFrame = {
  sharedDraft?: boolean;
  flushDraft?: boolean;
  project?: HostContext["project"];
  tabKey?: string;
  canSwitchFile?: boolean;
  tabToolbarItems?: readonly TabToolbarItem[];
  frameId: string;
  instanceKey: string;
  tabId: string | null;
  releaseWhenClean: boolean;
  extensionId: string;
  instanceId: string;
  manifestId: string;
  origin: ServerExtensionOrigin | null;
  releaseHash: string | null;
  kind: ExtensionFrameKind;
  /** 完整视图 id；background 为 null，设置页为 `settings`。Full view id; null for background, `settings` for settings. */
  viewId: string | null;
  params: unknown;
  pageId: string | null;
  handshake: Deferred;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  closing: Promise<void> | null;
  shown: boolean;
  loaded: boolean;
  embedded: boolean;
  iframe?: HTMLIFrameElement;
  iframeSlot?: { element?: HTMLElement; bounds: ExtensionFrameBounds; visible: boolean };
  dialogMount?: PromiseWithResolvers<HTMLElement>;
  dialogTitle?: string;
  snapshot: string | null;
  /** 主进程遮挡请求的序号，画出截图后用它隐藏 view。The main-process obscure token used to hide the view once painted. */
  snapshotToken: number;
  wantsObscured: boolean;
  obscureRequest: number;
};

type ExtensionRecord = {
  installed: InstalledExtension;
  activeInstalled: InstalledExtension;
  status: ExtensionRuntimeStatus;
  error: ExtensionFailure | null;
  blocked: BlockedRequest[];
  activation: AbortController | null;
  storageUri: string | null;
  registered: boolean;
};

function isProjectView(kind: ExtensionFrameKind): boolean {
  return kind === "sidebarView" || kind === "mainView";
}

type FramePage = Pick<HostFrame, "extensionId" | "kind" | "viewId" | "params" | "tabKey"> & {
  entry: string | null;
  instanceKey?: string;
  floatingButtonId?: number;
};

export type ExtensionHostOptions = {
  /** 普通浏览器中为 null：布局照常工作，不加载 extension。Null in a browser: the layout works and no extension loads. */
  bridge: AgwDesktopBridge | null;
  app: HostContext["app"];
  notify(
    extensionName: string,
    notification: { type: "info" | "success" | "error"; message: string },
  ): void;
};

/** 本地绝对路径转换为 `file:` URI。Converts a local absolute path into a `file:` URI. */
export function toFileUri(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const prefixed = /^[A-Za-z]:\//u.test(normalized) ? `/${normalized}` : normalized;
  return `file://${prefixed
    .split("/")
    .map((segment, index) =>
      index === 1 && /^[A-Za-z]:$/u.test(segment) ? segment : encodeURIComponent(segment),
    )
    .join("/")}`;
}

function failureOf(error: unknown, fallbackCode: string): ExtensionFailure {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    code: typeof code === "string" ? code : fallbackCode,
    message: error instanceof Error ? error.message : String(error),
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  code: string,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(createExtensionError(code, message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      const fail = () =>
        reject(createExtensionError("ERR_ACTIVATION_CANCELED", "The activation was canceled."));
      if (signal.aborted) fail();
      else signal.addEventListener("abort", fail, { once: true });
    }),
  ]);
}

/** 等到下一帧画出之后。Resolves once the next frame has been painted. */
function afterNextPaint(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

/**
 * extension 的生命周期：激活、停用、frame 关闭流程、心跳、页面替换与进程结束。
 * The extension lifecycle: activation, deactivation, the frame close flow, heartbeats, page replacement and process exits.
 */
export class ExtensionHost {
  public readonly hostInstanceId = crypto.randomUUID();
  public readonly registry: WorkspaceRegistry;
  public readonly tabs: WorkspaceTabsStore;
  public readonly sourceDocuments = new SourceDocuments((tabId) => this.recordTabScope(tabId));
  public readonly layout: WorkspaceLayoutStore;
  public readonly context: ContextService;
  public readonly cloudGrants = new CloudAccessGrants();
  private readonly workbench: ExtensionWorkbench;
  private explorerRequest = 0;
  private readonly documentRoots = new Map<string, string>();
  private readonly desktopBridge: AgwDesktopBridge | null;

  private startPromise: Promise<void> | null = null;
  private started = false;
  private hostRecovery = Promise.resolve();
  private safeMode: ExtensionSafeModeState | null = null;
  private serverSyncError: string | null = null;
  private recoveryNotices: ExtensionRecoveryNotice[] = [];
  private readonly records = new Map<string, ExtensionRecord>();
  private readonly frames = new Map<string, HostFrame>();
  private readonly instanceFrames = new Map<string, HostFrame>();
  private readonly instanceHolds = new Map<string, { count: number; viewId: string }>();
  private readonly instanceReleaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly instanceErrors = new Map<
    string,
    { failure: ExtensionFailure; extensionId: string }
  >();
  private readonly tabScopes = new Map<string, TabGroupScope>();
  private readonly pendingLayout = new Map<
    string,
    { bounds: ExtensionFrameBounds; visible: boolean }
  >();
  private layoutFlushScheduled = false;
  private workspaceHolds = 0;
  private workspaceReleaseTimer: ReturnType<typeof setTimeout> | null = null;
  private theme: HostTheme = {
    theme: { id: DEFAULT_THEME_ID, title: DEFAULT_THEME_TITLE, kind: "light", tokens: {} },
  };
  private themeBackground = "#ffffff";
  private readonly composers: { insertText(text: string): void }[] = [];
  private serverVersionMismatchHandler: () => void = () => undefined;
  private refreshConversations: ((projectId: string) => void) | null = null;
  private fileWriteListener: ((location: FileWriteLocation & { item?: FileItem }) => void) | null =
    null;
  private documentListener: ((event: DocumentChange) => void) | null = null;
  /** 各个查看器实例显示的文件。The file shown by each viewer instance. */
  private readonly fileViewerFiles = new Map<string, FileViewerFile>();
  private pendingFileFragment: ExtensionHostSnapshot["pendingFileFragment"];
  /** 报告了未保存修改的 frame。Frames that reported unsaved changes. */
  private readonly unsavedFrames = new Set<string>();
  private readonly unsavedSources = new Map<string, string>();
  private readonly cloud: CloudFileSystem;
  /** frame 报告的保存状态：frameId → 状态。Save statuses frames reported: frameId → status. */
  private readonly saveStatuses = new Map<string, DocumentSaveStatus>();
  /** frame 设置的文件标题栏条目：frameId → 条目。File header items frames set: frameId → items. */
  private readonly fileHeaderItems = new Map<string, readonly FileHeaderItem[]>();
  /** 等待回答的消息框：clientId → 发出它的页面。Message boxes awaiting answers: clientId → the page that asked. */
  private readonly messageBoxes = new Map<string, PendingMessageBox>();
  private nextMessageBoxId = 1;
  /** 显示中的图片预览，同一时间只有一个。The image preview showing; only one at a time. */
  private imagePreview: PendingImagePreview | null = null;
  private nextImagePreviewId = 1;
  private workspaceMenu: PendingWorkspaceMenu | null = null;
  private nextWorkspaceMenuId = 1;
  private workspaceDialog: PendingWorkspaceDialog | null = null;
  private iframeFocusAfterModal: SessionOwner | null = null;
  private floatingChat: FloatingChatSnapshot | null = null;
  private fullViewFloatingChat: FullViewFloatingChat | null = null;
  private showingFullWorkspace = false;
  private sourceFloatingChatContext: Record<string, string> | null = null;
  private floatingChatButtonObscured = false;
  private readonly floatingChatContexts = new Map<string, Record<string, string>>();
  private readonly floatingChatContextScopes = new Map<
    string,
    { serverId: string; projectId: string | null }
  >();
  private floatingChatScope: { serverId: string; projectId: string | null } | null = null;
  private readonly listeners = new Set<() => void>();
  private snapshot: ExtensionHostSnapshot = {
    started: false,
    safeMode: null,
    serverSyncError: null,
    recoveryNotices: [],
    extensions: [],
    instanceErrors: {},
    unsavedInstanceKeys: [],
    unsavedSourceTabIds: [],
    saveStatuses: {},
    fileHeaderItems: {},
    tabToolbarItems: {},
    imagePreview: null,
    workspaceMenu: null,
    workspaceDialog: null,
    floatingChat: null,
    floatingChatButton: null,
  };

  public constructor(private readonly options: ExtensionHostOptions) {
    this.desktopBridge = options.bridge;
    const reportWorkspaceError = (message: string, error: unknown) => {
      console.error(message, error);
      toast.error(`${message}: ${error instanceof Error ? error.message : String(error)}`);
    };
    this.registry = new WorkspaceRegistry({
      views: [
        builtInView(BUILT_IN_VIEWS.conversations, "sidebar", "Conversations", "MessagesSquare"),
        builtInView(BUILT_IN_VIEWS.files, "sidebar", "Files", "FolderTree"),
        builtInView(BUILT_IN_VIEWS.chat, "main", "Chat", "MessageSquare"),
        builtInView(BUILT_IN_VIEWS.file, "main", "File", "FileText"),
        builtInView(BUILT_IN_VIEWS.jobs, "main", "Jobs", "Clock3"),
        builtInView(BUILT_IN_VIEWS.events, "main", "Events", "Activity"),
        builtInView(BUILT_IN_VIEWS.notifications, "main", "Notifications", "Bell"),
      ],
      entries: {
        ribbon: [
          {
            id: "agw.ribbon.conversations",
            extensionId: null,
            extensionName: null,
            title: "Conversations",
            icon: { kind: "lucide", name: "MessagesSquare" },
            action: { type: "toggleSidebarView", view: BUILT_IN_VIEWS.conversations },
          },
          {
            id: "agw.ribbon.files",
            extensionId: null,
            extensionName: null,
            title: "Files",
            icon: { kind: "lucide", name: "FolderTree" },
            action: { type: "toggleSidebarView", view: BUILT_IN_VIEWS.files },
          },
          {
            id: "agw.ribbon.jobs",
            extensionId: null,
            extensionName: null,
            title: "Jobs",
            icon: { kind: "lucide", name: "Clock3" },
            action: { type: "openMainView", view: BUILT_IN_VIEWS.jobs },
          },
          {
            id: "agw.ribbon.events",
            extensionId: null,
            extensionName: null,
            title: "Events",
            icon: { kind: "lucide", name: "Activity" },
            action: { type: "openMainView", view: BUILT_IN_VIEWS.events },
          },
          {
            id: "agw.ribbon.notifications",
            extensionId: null,
            extensionName: null,
            title: "Notifications",
            icon: { kind: "lucide", name: "Bell" },
            action: { type: "openMainView", view: BUILT_IN_VIEWS.notifications },
          },
        ],
      },
    });
    this.tabs = new WorkspaceTabsStore({
      bridge: {
        getWorkspaceTabs: (serverId, projectId) =>
          this.bridge.getWorkspaceTabs(serverId, projectId),
        saveWorkspaceTabs: (serverId, projectId, group) =>
          this.bridge.saveWorkspaceTabs(serverId, projectId, group),
      },
      resources: {
        confirmDiscard: (tabIds) => this.confirmDiscardUnsaved({ tabIds }),
        release: (tabIds, keepUnsaved) => this.releaseTabs(tabIds, keepUnsaved),
        discardDrafts: (scope, ids) => {
          for (const draftId of ids) {
            conversationComposerStorage.remove(scope, { draftId });
            void conversationImageDrafts
              .remove(scope, { draftId })
              .catch((error: unknown) =>
                reportWorkspaceError("Unable to remove draft images", error),
              );
          }
        },
      },
      reportError: reportWorkspaceError,
      retainedTabId: (scope, key) => {
        for (const frame of this.instanceFrames.values()) {
          if (frame.tabKey !== key || !frame.tabId || frame.closing) continue;
          const owner = this.tabScopes.get(frame.tabId);
          if (owner && sameWorkspaceTabScope(owner, scope)) return frame.tabId;
        }
      },
      onActivate: () => this.layout.leaveFullWorkspaceView(),
    });
    this.layout = new WorkspaceLayoutStore(this.registry, this.tabs);
    this.context = new ContextService(options.app, this.workspaceState());
    let activeTabId = activeTabOf(this.tabs.getSnapshot().group)?.id;
    const workspaceChanged = () => {
      const workspace = this.workspaceState();
      const previous = this.context.snapshot().workspace;
      const { group, scope } = this.tabs.getSnapshot();
      const nextTab = activeTabOf(group);
      const nextTabId = nextTab?.id;
      if (
        this.pendingFileFragment &&
        (!scope ||
          nextTab?.kind !== "file" ||
          this.pendingFileFragment.uri !== formatCloudUri({ ...scope, ...nextTab }))
      ) {
        this.pendingFileFragment = undefined;
        this.publish();
      }
      if (
        activeTabId !== nextTabId ||
        workspace.sidebarVisible !== previous.sidebarVisible ||
        workspace.activeSidebarViewId !== previous.activeSidebarViewId ||
        workspace.activeMainViewId !== previous.activeMainViewId
      ) {
        this.dismissWorkspaceMenu();
        this.dismissWorkspaceDialog();
      }
      activeTabId = nextTabId;
      this.updateFullViewFloatingChat();
      this.context.setWorkspace(workspace);
    };
    this.layout.subscribe(workspaceChanged);
    this.tabs.subscribe(workspaceChanged);
    this.context.onConnectionChanged(() => this.cloudGrants.clear());
    this.context.onConnectionChanged(() => this.clearFloatingChat());
    this.context.onConnectionChanged(() => this.markServerExtensionsUnavailableLocally());
    let connection = this.context.connectionKey;
    let userId = this.context.snapshot().user?.id;
    this.context.subscribe((context) => {
      if (
        (connection !== null && connection !== this.context.connectionKey) ||
        (userId !== undefined && userId !== context.user?.id)
      ) {
        for (const frame of this.instanceFrames.values()) {
          if (isProjectView(frame.kind)) void this.closeFrame(frame, "frame-unloaded", true);
        }
      }
      connection = this.context.connectionKey;
      userId = context.user?.id;
      const scopeChanged = (scope: { serverId: string; projectId: string | null }) =>
        scope.projectId !== (context.project?.id ?? null) || scope.serverId !== context.server.id;
      if (this.workspaceMenu && scopeChanged(this.workspaceMenu.scope)) this.dismissWorkspaceMenu();
      if (this.workspaceDialog && scopeChanged(this.workspaceDialog.scope))
        this.dismissWorkspaceDialog();
      if (
        (this.floatingChatScope && scopeChanged(this.floatingChatScope)) ||
        (this.fullViewFloatingChat && scopeChanged(this.fullViewFloatingChat.contextScope)) ||
        [...this.floatingChatContextScopes.values()].some(scopeChanged)
      ) {
        this.clearFloatingChat();
      }
    });
    const cloud = new CloudFileSystem(this.context, this.cloudGrants, (location, item) =>
      this.fileWriteListener?.({ ...location, item }),
    );
    this.cloud = cloud;
    const actions = {
      "layout.showSidebarView": this.layout.showSidebarView.bind(this.layout),
      "layout.toggleSidebarView": this.layout.toggleSidebarView.bind(this.layout),
      "layout.setSidebarVisible": this.layout.setSidebarVisible.bind(this.layout),
      "layout.openMainView": this.layout.openMainView.bind(this.layout),
      onServerVersionMismatch: () => this.serverVersionMismatchHandler(),
      refreshConversations: (projectId: string) => this.refreshConversations?.(projectId),
      fileWritten: (location: FileWriteLocation) => this.fileWriteListener?.(location),
      "documents.changed": (event: DocumentChange) => this.documentListener?.(event),
      "documents.draft": async (
        frameId: string,
        pageId: string,
        uri: string,
        action: DraftAction,
      ) => {
        const frame = this.frames.get(frameId);
        const file = frame && this.fileViewerFiles.get(frame.instanceKey);
        if (
          !frame?.tabId ||
          frame.pageId !== pageId ||
          frame.closing ||
          file?.uri !== uri ||
          (!frame.shown && action.type === "edit" && !this.unsavedFrames.has(frameId))
        )
          throw createExtensionError("ERR_FRAME_GONE", "The file viewer is no longer open.");
        const document = await this.openSourceDocument(frame.tabId, file);
        if (
          frame.pageId !== pageId ||
          frame.closing ||
          this.fileViewerFiles.get(frame.instanceKey) !== file
        )
          throw createExtensionError("ERR_FRAME_GONE", "The file viewer changed.");
        if (!frame.sharedDraft) {
          frame.sharedDraft = true;
          this.publish();
        }
        return document.draft(file, action);
      },
      insertComposerText: (text: string) => {
        const composer = this.composers.at(-1);
        if (!composer)
          throw createExtensionError("ERR_UNAVAILABLE", "No chat composer is visible.");
        composer.insertText(text);
      },
      notify: (extensionId: string, notification: Parameters<ExtensionHostOptions["notify"]>[1]) =>
        options.notify(
          extensionDisplayName(this.records.get(extensionId)?.installed.manifest) ?? extensionId,
          notification,
        ),
      openFile: (extensionId: string, uri: string, options: OpenFileOptions, callerToken: string) =>
        this.openFile(extensionId, uri, options, () =>
          this.workbench.request<void>("validateOpenFileCaller", callerToken),
        ),
      setUnsavedChanges: (frameId: string, pageId: string, unsaved: boolean) => {
        const frame = this.frames.get(frameId);
        if (frame?.kind === "fileViewer" && frame.pageId === pageId && frame.closing === null) {
          this.setUnsaved(frameId, unsaved);
        }
      },
      setSaveStatus: (frameId: string, pageId: string, status: DocumentSaveStatus | null) => {
        const frame = this.frames.get(frameId);
        if (frame?.kind === "fileViewer" && frame.pageId === pageId && frame.closing === null) {
          this.setSaveStatus(frameId, status);
        }
      },
      setTabToolbarItems: (frameId: string, pageId: string, items: readonly TabToolbarItem[]) => {
        const frame = this.frames.get(frameId);
        if (
          !frame ||
          (frame.kind !== "mainView" && frame.kind !== "fileViewer") ||
          frame.pageId !== pageId ||
          frame.closing
        )
          return;
        for (const item of items) {
          if (!Object.hasOwn(icons, item.icon)) {
            throw createExtensionError("ERR_INVALID_ARGUMENT", `Unknown Lucide icon: ${item.icon}`);
          }
        }
        frame.tabToolbarItems = items;
        if (frame.loaded) this.publish();
      },
      setFileHeaderItems: (frameId: string, pageId: string, items: readonly FileHeaderItem[]) => {
        const frame = this.frames.get(frameId);
        if (frame?.kind === "fileViewer" && frame.pageId === pageId && frame.closing === null) {
          this.setFileHeaderItems(frameId, items);
        }
      },
      confirmOpenExternal: (extensionId: string, url: string) =>
        this.confirm({
          kind: "open-link",
          extensionId,
          extensionName:
            extensionDisplayName(this.records.get(extensionId)?.installed.manifest) ?? extensionId,
          url,
        }),
      showMessageBox: (owner: SessionOwner, request: MessageBoxRequest) =>
        this.showMessageBox(owner, request),
      previewImage: (owner: SessionOwner, request: { src: string; name: string }) =>
        this.previewImage(owner, request),
      showWorkspaceMenu: (
        owner: SessionOwner,
        request: WorkspaceMenuRequest,
        signal: AbortSignal,
      ) => this.showWorkspaceMenu(owner, request, signal),
      showWorkspaceDialog: (
        owner: SessionOwner,
        view: string,
        params: JsonValue,
        signal: AbortSignal,
      ) => this.showWorkspaceDialog(owner, view, params, signal),
      closeWorkspaceDialog: (owner: SessionOwner, result: JsonValue) =>
        this.closeWorkspaceDialog(owner, result),
      "floatingChat.register": (owner: SessionOwner, context: Record<string, string>) =>
        this.registerExtensionFloatingChat(owner, context),
      "floatingChat.setContext": (owner: SessionOwner, context: Record<string, string>) =>
        this.setExtensionFloatingChatContext(owner, context),
      "floatingChat.open": (owner: SessionOwner, context: Record<string, string>) =>
        this.openExtensionFloatingChat(owner, context),
      "floatingChat.close": (owner: SessionOwner) =>
        this.closeFloatingChatOwner(owner.frameId, owner.pageId),
      "floatingChat.dispose": (owner: SessionOwner) =>
        this.disposeExtensionFloatingChat(owner.frameId, owner.pageId),
    };
    this.workbench = new ExtensionWorkbench(new Map(Object.entries(actions)));
    this.context.subscribe((context) => {
      this.sendToWorkbench(
        "setContext",
        this.context.connection,
        context,
        getApiRuntime().explicitAuth === true,
      );
      this.syncDocumentRoots();
    });
  }

  /** 只有 Desktop 中加载 extension 时才会用到。Only reached while extensions load in Desktop. */
  private get bridge(): AgwDesktopBridge {
    if (!this.desktopBridge) throw new Error("Extensions require Agw Desktop.");
    return this.desktopBridge;
  }

  /* ---------- 订阅 Subscription ---------- */

  public getSnapshot = (): ExtensionHostSnapshot => this.snapshot;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /* ---------- 启动 Startup ---------- */

  /** 幂等：StrictMode 下重复调用不会重复激活。Idempotent, so StrictMode never activates twice. */
  public start(): Promise<void> {
    if (!this.desktopBridge) return Promise.resolve();
    this.startPromise ??= this.startOnce();
    return this.startPromise;
  }

  public async resume(): Promise<void> {
    const state = await this.bridge.resumeExtensions();
    if (!this.workbench.attached) {
      await this.bridge.attachExtensionHost(this.hostInstanceId);
      await this.waitForWorkbench();
    }
    this.safeMode = state.extensionSafeMode;
    this.publish();
    await this.activateEnabled();
  }

  private async startOnce(): Promise<void> {
    window.addEventListener("message", this.onWindowMessage);
    window.addEventListener("beforeunload", this.onBeforeUnload);
    this.bridge.onExtensionEvent((event) => this.onMainEvent(event));
    await this.bridge.attachExtensionHost(this.hostInstanceId);
    await this.waitForWorkbench();
    const unsubscribeTraffic = chatHttpClient.subscribe({}, (event, identity) =>
      this.workbench.reportChatTraffic([event, identity]),
    );
    window.addEventListener(
      "pagehide",
      () => {
        unsubscribeTraffic();
        this.workbench.close();
      },
      { once: true },
    );
    const state = await this.bridge.getRuntimeState();
    this.safeMode = state.extensionSafeMode;
    this.recoveryNotices = await this.bridge.listExtensionRecoveryNotices();
    await this.refreshList();
    this.started = true;
    this.publish();
    await this.bridge.setExtensionFrameBackground(this.hostInstanceId, this.themeBackground);
    await this.activateEnabled();
  }

  private waitForWorkbench(): Promise<void> {
    return withTimeout(
      this.workbench.whenAttached(),
      HANDSHAKE_TIMEOUT_MS,
      "EXTENSION_HOST_UNAVAILABLE",
      "The extension host did not connect.",
    );
  }

  private async activateEnabled(): Promise<void> {
    if (this.safeMode) return;
    await Promise.all(
      [...this.records.values()]
        .filter(
          (record) =>
            record.installed.enabled &&
            record.installed.validation === "valid" &&
            (record.installed.source !== "server" || record.installed.serverAvailable !== false),
        )
        .map((record) => this.activate(record.installed.instanceId ?? record.installed.id)),
    );
  }

  /* ---------- Extensions 页面操作 Extensions page actions ---------- */

  public async rescan(): Promise<void> {
    await this.refreshList();
    await Promise.all(
      [...this.records.values()]
        .filter((record) => record.installed.source === "server" && record.status === "inactive")
        .map((record) => this.activate(record.installed.instanceId ?? record.installed.id)),
    );
  }

  public setServerVersionMismatchHandler(handler: () => void): void {
    this.serverVersionMismatchHandler = handler;
  }

  public setServerSyncError(error: string | null): void {
    if (this.serverSyncError === error) return;
    this.serverSyncError = error;
    this.publish();
  }

  public async markServerExtensionsUnavailable(): Promise<void> {
    this.markServerExtensionsUnavailableLocally();
    if (!this.desktopBridge) return;
    await this.bridge.markServerExtensionsUnavailable(this.hostInstanceId);
    await this.refreshList();
  }

  public hasServerExtensionRelease(
    origin: ServerExtensionOrigin,
    extensionId: string,
    releaseHash: string,
  ): Promise<boolean> {
    return this.bridge.hasServerExtensionRelease(origin, extensionId, releaseHash);
  }

  public async syncServerExtensionCatalog(request: {
    origin: ServerExtensionOrigin;
    catalog: ServerExtensionCatalog;
    archives: ServerExtensionArchive[];
    failures?: Array<{ extensionId: string; releaseHash: string; message: string }>;
  }): Promise<boolean> {
    const applied = await this.bridge.syncServerExtensionCatalog(this.hostInstanceId, request);
    await this.rescan();
    return applied;
  }

  /**
   * 启用：主进程在确认窗口中批准权限；用户取消时不激活。返回是否已经启用。
   * Enables: main approves the permissions in the confirmation window; nothing activates when the user cancels.
   * Returns whether the extension is enabled.
   */
  public async enable(extensionId: string): Promise<boolean> {
    const enabled = await this.bridge.setExtensionEnabled(extensionId, true);
    await this.refreshList();
    if (enabled) await this.activate(extensionId);
    return enabled;
  }

  public async disable(extensionId: string): Promise<void> {
    await this.deactivate(extensionId);
    await this.bridge.setExtensionEnabled(extensionId, false);
    await this.refreshList();
  }

  /** 停用 → 主进程重新校验 → 权限没有新增时重新激活。Deactivate, revalidate in main, reactivate unless grants grew. */
  public async reload(extensionId: string): Promise<void> {
    await this.deactivate(extensionId);
    for (const [key, error] of this.instanceErrors) {
      if (error.extensionId === extensionId) this.instanceErrors.delete(key);
    }
    await this.bridge.reloadExtension(extensionId);
    await this.refreshList();
    await this.activate(extensionId);
  }

  public async uninstall(extensionId: string, deleteData: boolean): Promise<void> {
    await this.deactivate(extensionId);
    await this.bridge.uninstallExtension(extensionId, { deleteData });
    await this.refreshList();
  }

  /** 替换安装前停用已安装版本。Deactivates the installed version before a replacement install. */
  public async prepareReplace(extensionId: string): Promise<void> {
    await this.deactivate(extensionId);
  }

  /** 提交安装后，仍为启用状态时激活新版本。Activates the new version after commit when still enabled. */
  public async afterInstall(extensionId: string): Promise<void> {
    await this.refreshList();
    await this.activate(extensionId);
  }

  /* ---------- 工作区 Workspace ---------- */

  /** 宿主计算的公共变量与页面背景色。Public variables and page background computed by the host. */
  public setTheme(theme: HostTheme, background: string): void {
    this.theme = theme;
    this.themeBackground = background;
    this.sendToWorkbench("setTheme", theme);
    if (this.started) void this.bridge.setExtensionFrameBackground(this.hostInstanceId, background);
    this.publish();
  }

  public registerComposer(composer: { insertText(text: string): void }): () => void {
    const registration = { insertText: (text: string) => composer.insertText(text) };
    this.composers.push(registration);
    return () => {
      const index = this.composers.indexOf(registration);
      if (index !== -1) this.composers.splice(index, 1);
    };
  }

  public openSourceFloatingChat(context: Record<string, string>): void {
    this.requireFloatingChatWorkspace();
    this.fullViewFloatingChat = null;
    this.floatingChat = {
      open: true,
      context: normalizeFloatingChatContext(context),
      ownerFrameId: null,
      ownerPageId: null,
    };
    this.floatingChatScope = this.currentFloatingChatScope();
    this.publish();
  }

  public hasFloatingChat(instanceKey: string): boolean {
    const frame = this.instanceFrames.get(instanceKey);
    return (
      !!frame?.pageId &&
      this.floatingChatContexts.has(this.floatingChatOwnerKey(frame.frameId, frame.pageId))
    );
  }

  public updateSourceFloatingChatLocation(context: Record<string, string>): void {
    if (!this.sourceFloatingChatContext) return;
    this.sourceFloatingChatContext = context;
    if (this.floatingChat?.open && this.floatingChat.ownerFrameId === null) {
      this.floatingChat = { ...this.floatingChat, context };
      this.publish();
    }
  }

  public setSourceFloatingChatContext(context: Record<string, string>): void {
    this.sourceFloatingChatContext = normalizeFloatingChatContext(context);
    const state = this.floatingChat;
    if (state?.ownerFrameId !== null && state?.ownerFrameId !== undefined) {
      this.publish();
      return;
    }
    this.floatingChat = {
      open: state?.open ?? false,
      context: normalizeFloatingChatContext(context),
      ownerFrameId: null,
      ownerPageId: null,
    };
    this.floatingChatScope = this.currentFloatingChatScope();
    this.publish();
  }

  public closeFloatingChat(): void {
    const full = this.fullViewFloatingChat;
    if (!full?.chat.open && !this.floatingChat?.open) return;
    if (full) {
      if (this.showingFullWorkspace) full.chat = { ...full.chat, open: false };
      else this.fullViewFloatingChat = null;
    }
    if (this.floatingChat?.open) this.floatingChat = { ...this.floatingChat, open: false };
    this.publish();
  }

  public closeSourceFloatingChat(): void {
    this.sourceFloatingChatContext = null;
    if (this.floatingChat?.ownerFrameId === null) {
      this.floatingChat = null;
      this.floatingChatScope = null;
    }
    this.publish();
  }

  public openFloatingChatButton(owner: string): void {
    if (this.floatingChatButtonObscured || this.workspaceDialog?.frame?.loaded) return;
    if (this.showingFullWorkspace) {
      const full = this.fullViewFloatingChat;
      if (full?.buttonOwner === owner) {
        full.chat = { ...full.chat, open: true };
        this.publish();
      }
      return;
    }
    const offer = this.offeredFloatingChat();
    if (offer?.owner !== owner) return;
    const frame = offer.frame;
    if (frame === null) {
      this.openSourceFloatingChat(offer.context);
      return;
    }
    this.openExtensionFloatingChat(
      { extensionId: frame.extensionId, frameId: frame.frameId, pageId: frame.pageId! },
      offer.context,
    );
  }

  private windowFloatingChatButton(): { owner: string; obscured: boolean } | null {
    const owner = this.showingFullWorkspace
      ? this.fullViewFloatingChat?.buttonOwner
      : this.offeredFloatingChat()?.owner;
    return owner
      ? {
          owner,
          obscured: this.floatingChatButtonObscured || this.workspaceDialog?.frame?.loaded === true,
        }
      : null;
  }

  private offeredFloatingChat() {
    if (this.sourceFloatingChatContext) {
      return { owner: "source", frame: null, context: this.sourceFloatingChatContext };
    }
    const frames = [...this.frames.values()].filter(
      (frame) =>
        frame.shown &&
        frame.closing === null &&
        frame.pageId !== null &&
        this.floatingChatContexts.has(this.floatingChatOwnerKey(frame.frameId, frame.pageId)),
    );
    const frame = frames.find((item) => item.kind !== "sidebarView") ?? frames[0];
    if (!frame?.pageId) return null;
    const owner = this.floatingChatOwnerKey(frame.frameId, frame.pageId);
    return { owner, frame, context: this.floatingChatContexts.get(owner)! };
  }

  private updateFullViewFloatingChat(): void {
    const layout = this.layout.getSnapshot();
    const full = layout.fullWorkspaceViewId !== null;
    const { group, scope } = this.tabs.getSnapshot();
    const previous = this.fullViewFloatingChat;
    const changedTab =
      previous && (previous.scope !== scope || previous.tabId !== group?.activeTabId);
    const changedSidebar =
      !full &&
      previous?.sidebarViewId &&
      (!layout.sidebarVisible || previous.sidebarViewId !== layout.activeSidebarViewId);
    if (changedTab || changedSidebar) this.fullViewFloatingChat = null;
    if (this.showingFullWorkspace === full && this.fullViewFloatingChat === previous) return;
    if (full && !this.showingFullWorkspace && group && scope) {
      this.fullViewFloatingChat ??= this.captureFullViewChat(scope, group.activeTabId);
      if (this.floatingChat?.open) this.floatingChat = { ...this.floatingChat, open: false };
    }
    const returningToChat = !full && activeTabOf(group)?.kind === "chat";
    if (returningToChat || (!full && !this.fullViewFloatingChat?.chat.open))
      this.fullViewFloatingChat = null;
    this.showingFullWorkspace = full;
    this.publish();
  }

  private captureFullViewChat(
    scope: TabGroupScope,
    tabId: string | null,
  ): FullViewFloatingChat | null {
    const open = this.floatingChat?.open ? this.floatingChat : null;
    const offered = this.offeredFloatingChat();
    const ownerFrameId = open ? open.ownerFrameId : offered?.frame?.frameId;
    const frame = ownerFrameId ? this.frames.get(ownerFrameId) : null;
    const context = open?.context ?? offered?.context;
    if (!context) return null;
    return {
      scope,
      tabId,
      contextScope: this.currentFloatingChatScope(),
      instanceKey: frame?.instanceKey ?? "source",
      sidebarViewId: frame?.kind === "sidebarView" ? frame.viewId : null,
      buttonOwner: crypto.randomUUID(),
      chat: { open: open !== null, context: { ...context }, ownerFrameId: null, ownerPageId: null },
    };
  }

  private resumeFloatingChatOwner(): void {
    const previous = this.fullViewFloatingChat;
    if (this.showingFullWorkspace || !previous) return;
    const frame = this.instanceFrames.get(previous.instanceKey);
    let context = this.sourceFloatingChatContext;
    if (previous.instanceKey !== "source") {
      if (!frame?.shown || frame.closing || !frame.pageId) return;
      context =
        this.floatingChatContexts.get(this.floatingChatOwnerKey(frame.frameId, frame.pageId)) ??
        null;
    }
    if (context === null) return;
    this.floatingChat = {
      ...previous.chat,
      context:
        frame?.kind === "mainView" || Object.keys(context).length ? context : previous.chat.context,
      ownerFrameId: frame?.frameId ?? null,
      ownerPageId: frame?.pageId ?? null,
    };
    this.floatingChatScope = this.currentFloatingChatScope();
    this.fullViewFloatingChat = null;
  }

  private registerExtensionFloatingChat(
    owner: SessionOwner,
    context: Record<string, string>,
  ): void {
    this.assertFloatingChatOwner(owner);
    const ownerKey = this.floatingChatOwnerKey(owner.frameId, owner.pageId);
    if (this.floatingChatContexts.has(ownerKey)) {
      throw createExtensionError(
        "ERR_INVALID_ARGUMENT",
        "This view already has a floating Chat component.",
      );
    }
    this.floatingChatContexts.set(ownerKey, normalizeFloatingChatContext(context));
    this.floatingChatContextScopes.set(ownerKey, this.currentFloatingChatScope());
    this.publish();
  }

  private setExtensionFloatingChatContext(
    owner: SessionOwner,
    context: Record<string, string>,
  ): void {
    this.assertFloatingChatOwner(owner);
    const ownerKey = this.floatingChatOwnerKey(owner.frameId, owner.pageId);
    if (!this.floatingChatContexts.has(ownerKey)) {
      throw createExtensionError("ERR_UNAVAILABLE", "Create the floating Chat component first.");
    }
    const normalized = normalizeFloatingChatContext(context);
    this.floatingChatContexts.set(ownerKey, normalized);
    this.floatingChatContextScopes.set(ownerKey, this.currentFloatingChatScope());
    if (this.floatingChat?.open && this.isFloatingChatOwner(owner.frameId, owner.pageId)) {
      this.floatingChat = { ...this.floatingChat, context: normalized };
      this.publish();
    }
  }

  private openExtensionFloatingChat(owner: SessionOwner, context: Record<string, string>): void {
    const frame = this.assertFloatingChatOwner(owner);
    if (!frame.shown) throw createExtensionError("ERR_UNAVAILABLE", "The Chat view is hidden.");
    this.requireFloatingChatWorkspace();
    this.fullViewFloatingChat = null;
    const ownerKey = this.floatingChatOwnerKey(owner.frameId, owner.pageId);
    if (!this.floatingChatContexts.has(ownerKey)) {
      throw createExtensionError("ERR_UNAVAILABLE", "Create the floating Chat component first.");
    }
    const normalized = normalizeFloatingChatContext(context);
    this.floatingChatContexts.set(ownerKey, normalized);
    this.floatingChatContextScopes.set(ownerKey, this.currentFloatingChatScope());
    this.floatingChat = {
      open: true,
      context: normalized,
      ownerFrameId: owner.frameId,
      ownerPageId: owner.pageId,
    };
    this.floatingChatScope = this.currentFloatingChatScope();
    this.publish();
  }

  private closeFloatingChatOwner(frameId: string, pageId: string | null): void {
    if (pageId && this.isFloatingChatOwner(frameId, pageId) && this.floatingChat?.open)
      this.floatingChat = { ...this.floatingChat, open: false };
    this.publish();
  }

  private disposeExtensionFloatingChat(frameId: string, pageId: string): void {
    this.floatingChatContexts.delete(this.floatingChatOwnerKey(frameId, pageId));
    this.floatingChatContextScopes.delete(this.floatingChatOwnerKey(frameId, pageId));
    if (this.isFloatingChatOwner(frameId, pageId)) {
      this.floatingChat = null;
      this.floatingChatScope = null;
    }
    this.publish();
  }

  private assertFloatingChatOwner(owner: SessionOwner): HostFrame {
    const frame = this.frames.get(owner.frameId);
    if (
      !frame ||
      frame.closing !== null ||
      frame.pageId !== owner.pageId ||
      frame.kind === "background"
    ) {
      throw createExtensionError(
        "ERR_FRAME_GONE",
        "The floating Chat view is no longer available.",
      );
    }
    return frame;
  }

  private requireFloatingChatWorkspace(): void {
    if (this.showingFullWorkspace)
      throw createExtensionError("ERR_UNAVAILABLE", "The Chat view is hidden.");
    if (!this.tabs.getSnapshot().group) {
      throw createExtensionError("ERR_UNAVAILABLE", "The Chat workspace is not available.");
    }
  }

  private isFloatingChatOwner(frameId: string, pageId: string): boolean {
    return this.floatingChat?.ownerFrameId === frameId && this.floatingChat.ownerPageId === pageId;
  }

  private floatingChatOwnerKey(frameId: string, pageId: string): string {
    return `${frameId}\0${pageId}`;
  }

  private currentFloatingChatScope(): { serverId: string; projectId: string | null } {
    const context = this.context.snapshot();
    return { serverId: context.server.id, projectId: context.project?.id ?? null };
  }

  private clearFloatingChatOwner(
    frameId: string,
    pageId?: string,
    preserveRegistration = false,
  ): void {
    for (const ownerKey of this.floatingChatContexts.keys()) {
      const [ownerFrameId, ownerPageId] = ownerKey.split("\0", 2);
      if (ownerFrameId === frameId && (pageId === undefined || ownerPageId === pageId)) {
        if (preserveRegistration) {
          this.floatingChatContexts.set(ownerKey, {});
          this.floatingChatContextScopes.set(ownerKey, this.currentFloatingChatScope());
          this.sendToWorkbench("emit", frameId, ownerPageId, "chat.floating.contextCleared", {});
        } else {
          this.floatingChatContexts.delete(ownerKey);
          this.floatingChatContextScopes.delete(ownerKey);
        }
      }
    }
    const state = this.floatingChat;
    if (state?.ownerFrameId === frameId && (pageId === undefined || state.ownerPageId === pageId)) {
      if (preserveRegistration) {
        this.floatingChat = { ...state, open: false, context: {} };
        this.floatingChatScope = null;
      } else {
        this.floatingChat = null;
        this.floatingChatScope = null;
      }
    }
    this.publish();
  }

  private clearFloatingChat(): void {
    this.fullViewFloatingChat = null;
    this.sourceFloatingChatContext = null;
    this.floatingChat = null;
    this.floatingChatScope = null;
    const scope = this.currentFloatingChatScope();
    for (const ownerKey of this.floatingChatContexts.keys()) {
      const [frameId, pageId] = ownerKey.split("\0", 2);
      this.floatingChatContexts.set(ownerKey, {});
      this.floatingChatContextScopes.set(ownerKey, scope);
      this.sendToWorkbench("emit", frameId, pageId, "chat.floating.contextCleared", {});
    }
    this.publish();
  }

  public setConversationRefresher(refresh: ((projectId: string) => void) | null): void {
    this.refreshConversations = refresh;
  }

  /** extension 经云端文件系统写入文件成功后调用。Called after an extension wrote a file through the cloud file system. */
  public setFileWriteListener(
    listener: ((location: FileWriteLocation & { item?: FileItem }) => void) | null,
  ): void {
    this.fileWriteListener = listener;
  }

  /** 贡献点被点击：打开视图或在 background 中执行命令。Runs a contribution: open a view or execute a background command. */
  public async runAction(
    extensionId: string | null,
    action: ExtensionAction,
    args: unknown,
  ): Promise<void> {
    if (action.type === "openMainView") {
      return this.layout.openMainView(action.view, workspaceViewParams(args));
    }
    if (action.type === "toggleSidebarView") {
      this.layout.toggleSidebarView(action.view);
      return;
    }
    const background = [...this.frames.values()].find(
      (frame) => frame.extensionId === extensionId && frame.kind === "background",
    );
    const name =
      (extensionId && extensionDisplayName(this.records.get(extensionId)?.installed.manifest)) ??
      extensionId ??
      "";
    const run = background
      ? this.workbench.request("call", background.frameId, "commands.execute", {
          command: action.command,
          args,
        })
      : Promise.reject(
          createExtensionError("ERR_FRAME_GONE", "The extension has no running background."),
        );
    await run.catch((error: unknown) => {
      console.error(`[extension ${extensionId}] Command ${action.command} failed.`, error);
      this.options.notify(name, { type: "error", message: "Command failed" });
    });
  }

  /** 文件浏览器右键菜单授予读取授权。Grants read access from the file explorer context menu. */
  public grantCloudRead(extensionId: string, uri: string, directory: boolean): void {
    const key = this.context.connectionKey;
    if (key !== null && !this.cloudGrants.allows(extensionId, uri, key)) {
      this.cloudGrants.grant(extensionId, uri, directory, key);
      this.sendToWorkbench("grantCloudRead", extensionId, uri, directory);
    }
  }

  public checkExplorerMove(directoryId: string | null, source: string, destination: string): void {
    const dirty = new Set(this.snapshot.unsavedSourceTabIds);
    for (const key of this.snapshot.unsavedInstanceKeys) {
      const id = tabIdOfInstance(key);
      if (id) dirty.add(id);
    }
    for (const tab of this.tabs.getSnapshot().group?.tabs ?? []) {
      if (tab.kind !== "file" || tab.directoryId !== directoryId) continue;
      if (tab.path === destination || tab.path.startsWith(destination + "/"))
        throw new Error(`Close the existing tab for "${tab.path}" first.`);
      if (dirty.has(tab.id) && (tab.path === source || tab.path.startsWith(source + "/")))
        throw new Error(`Save changes to "${tab.path}" before moving or renaming it.`);
    }
    this.explorerRequest++;
  }

  public openExplorerSource(directoryId: string | null, path: string): void {
    this.explorerRequest++;
    this.tabs.openFile(
      { directoryId, path, diffScope: null },
      { preview: false, replaceDiffView: true, diffFileView: true },
    );
  }

  public async openExplorerFile(
    file: FileLocation,
    pinned: boolean,
    onlyDiff: boolean,
    defaults: Readonly<Record<string, string>>,
  ) {
    const request = ++this.explorerRequest;
    const { group, scope } = this.tabs.getSnapshot();
    if (!group || !scope) return;
    const previous = activeTabOf(group);
    const existing = group.tabs.some(
      (tab) =>
        tab.kind === "file" && tab.directoryId === file.directoryId && tab.path === file.path,
    );
    if (
      !existing &&
      previous?.kind === "file" &&
      previous.preview &&
      previous.directoryId === file.directoryId &&
      !previous.diffScope &&
      !file.diffScope &&
      !onlyDiff &&
      !this.sourceDocuments.hasUnsaved(previous.id)
    ) {
      const frames = [...this.instanceFrames.values()].filter(
        (frame) => frame.tabId === previous.id,
      );
      const frame = frames[0];
      const filename = file.path.split("/").at(-1)!;
      const viewer = this.registry.fileViewersFor(filename, defaults)[0];
      if (
        frames.length === 1 &&
        frame.loaded &&
        frame.shown &&
        !frame.closing &&
        frame.pageId &&
        frame.viewId === viewer?.id &&
        fileViewerDefault(defaults, filename) !== "source" &&
        this.records.get(frame.instanceId)?.installed.source === "bundled" &&
        frame.canSwitchFile &&
        (!this.sourceDocuments.get(previous.id) || frame.sharedDraft)
      ) {
        const page = frame.pageId;
        const prepare = this.workbench.request<boolean>(
          "call",
          frame.frameId,
          "view.prepareSwitch",
          { request },
        );
        const ready = await prepare.catch(() => false);
        if (
          ready &&
          request === this.explorerRequest &&
          frame.pageId === page &&
          !frame.closing &&
          !this.unsavedFrames.has(frame.frameId) &&
          !this.sourceDocuments.hasUnsaved(previous.id) &&
          this.tabs.reuseFilePreview(previous, file)
        ) {
          if (pinned) this.tabs.pin(previous.id);
          return;
        }
        if (ready && frame.pageId === page)
          this.sendToWorkbench("call", frame.frameId, "view.cancelSwitch", { request });
        if (request !== this.explorerRequest || this.tabs.getSnapshot().scope !== scope) return;
        if (this.tabs.getSnapshot().group?.tabs.includes(previous)) this.tabs.pin(previous.id);
      }
    }
    this.tabs.openFile(file, { preview: !pinned, replaceDiffView: onlyDiff });
  }

  /**
   * 文件视图把文件交给文件查看器：授予读取权限；frame 已加载且文件变化时发送 `view.onShow`。
   * The Files view hands a file to a viewer: grants read access, and sends `view.onShow` when a loaded frame gets
   * another file.
   */
  public setFileViewerFile(instanceKey: string, viewId: string, file: FileViewerFile): void {
    const view = this.registry.view(viewId);
    if (view?.location !== "file" || view.extensionId === null) return;
    const { group, scope } = this.tabs.getSnapshot();
    const tabId = tabIdOfInstance(instanceKey);
    if (
      !scope ||
      scope.projectId !== file.projectId ||
      !group?.tabs.some((tab) => tab.id === tabId && tab.kind === "file")
    )
      return;
    const location = parseCloudUri(file.uri);
    if (!sameWorkspaceTabScope(scope, location)) return;
    const frame = this.instanceFrames.get(instanceKey);
    const sameFile = this.fileViewerFiles.get(instanceKey)?.uri === file.uri;
    if (!sameFile && frame && this.unsavedFrames.has(frame.frameId)) return;
    this.grantCloudRead(view.extensionId, file.uri, false);
    if (sameFile) return;
    this.fileViewerFiles.set(instanceKey, file);
    if (!frame || frame.closing !== null) return;
    const params: FileViewerParams = { file };
    frame.params = params;
    this.setSaveStatus(frame.frameId, null);
    if (frame.loaded) {
      void this.workbench
        .request("call", frame.frameId, "view.onShow", { params })
        .catch((error: unknown) => {
          console.error(`[extension ${frame.extensionId}/${viewId}] onShow failed.`, error);
        });
    }
  }

  private recordTabScope(tabId: string): void {
    const { scope, group } = this.tabs.getSnapshot();
    if (scope && group?.tabs.some((tab) => tab.id === tabId)) this.tabScopes.set(tabId, scope);
  }

  private releaseTabs(tabIds: readonly string[], keepUnsaved: boolean): void {
    const ids = new Set(tabIds);
    const retained = new Set<string>();
    for (const key of this.instanceHolds.keys()) {
      const id = tabIdOfInstance(key);
      if (id !== null && ids.has(id)) this.instanceHolds.delete(key);
    }
    for (const frame of this.instanceFrames.values()) {
      if (frame.tabId === null || !ids.has(frame.tabId)) continue;
      if (frame.kind === "mainView" || (keepUnsaved && this.unsavedFrames.has(frame.frameId))) {
        retained.add(frame.tabId);
        frame.releaseWhenClean = frame.kind !== "mainView";
        void this.hideView(frame.instanceKey);
      } else {
        void this.closeFrame(frame, "frame-unloaded", true);
      }
    }
    for (const key of this.fileViewerFiles.keys()) {
      const id = tabIdOfInstance(key);
      const frame = this.instanceFrames.get(key);
      if (
        id !== null &&
        ids.has(id) &&
        !(keepUnsaved && frame && this.unsavedFrames.has(frame.frameId))
      )
        this.fileViewerFiles.delete(key);
    }
    for (const key of this.instanceErrors.keys()) {
      const id = tabIdOfInstance(key);
      if (id !== null && ids.has(id)) this.instanceErrors.delete(key);
    }
    for (const id of ids) {
      if (!keepUnsaved || (!this.unsavedSources.has(id) && !this.hasPendingInput(id)))
        this.sourceDocuments.release(id, keepUnsaved);
      if (!keepUnsaved) this.unsavedSources.delete(id);
      if (!retained.has(id) && !this.unsavedSources.has(id)) this.tabScopes.delete(id);
    }
    this.publish();
  }

  private tabIdsForScope(scope: TabGroupScope): string[] {
    return [...this.tabScopes].flatMap(([id, owner]) =>
      sameWorkspaceTabScope(owner, scope) ? [id] : [],
    );
  }

  public confirmDiscardScope(scope: TabGroupScope): Promise<boolean> {
    return this.confirmDiscardUnsaved({ tabIds: this.tabIdsForScope(scope) });
  }

  public releaseScope(scope: TabGroupScope): void {
    if (sameWorkspaceTabScope(this.fullViewFloatingChat?.scope, scope))
      this.fullViewFloatingChat = null;
    this.releaseTabs(this.tabIdsForScope(scope), false);
  }

  public hasUnsavedChanges(): boolean {
    return this.unsavedFrames.size > 0 || this.unsavedSources.size > 0;
  }

  public openSourceDocument(tabId: string, file: FileViewerFile) {
    return this.sourceDocuments.open(tabId, file, {
      readFile: (uri) => this.readHostFile(uri),
      readDocument: (request, signal) => this.readDocument(request, signal),
      saveDocument: (request, unconfirmed) => this.saveDocument(request, unconfirmed),
      codec: () => this.textCodec(),
      showMessageBox: (request, signal) => this.showHostMessageBox(request, signal),
      notifyError: (message) => toast.error(message),
      setUnsaved: (name) => this.setSourceUnsaved(tabId, name),
      pendingInput: () => this.hasPendingInput(tabId),
      platform: this.context.snapshot().app.platform,
    });
  }

  private hasPendingInput(tabId: string): boolean {
    return [...this.unsavedFrames].some((id) => {
      const frame = this.frames.get(id);
      return frame?.tabId === tabId && frame.sharedDraft;
    });
  }

  public sharesDraft(instanceKey: string): boolean {
    return this.instanceFrames.get(instanceKey)?.sharedDraft === true;
  }

  public async flushDraft(instanceKey: string): Promise<boolean> {
    const frame = this.instanceFrames.get(instanceKey);
    if (!frame?.flushDraft || !frame.loaded || frame.closing) return true;
    try {
      await this.workbench.request("call", frame.frameId, "view.flushDraft", {});
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /**
   * 宿主 Source 的未保存文件（设计文档 5.5 节），null 表示没有未保存修改。
   * The unsaved file of the host's Source (design section 5.5); null means no unsaved changes.
   */
  public setSourceUnsaved(tabId: string, fileName: string | null): void {
    if ((this.unsavedSources.get(tabId) ?? null) === fileName) return;
    if (fileName === null) {
      this.unsavedSources.delete(tabId);
      const document = this.sourceDocuments.get(tabId);
      if (document)
        queueMicrotask(() => {
          if (
            this.sourceDocuments.get(tabId) === document &&
            !this.tabs.getSnapshot().group?.tabs.some((tab) => tab.id === tabId)
          ) {
            this.sourceDocuments.release(tabId, true);
            this.forgetUnusedScope(tabId);
          }
        });
    } else {
      this.recordTabScope(tabId);
      this.unsavedSources.set(tabId, fileName);
      this.pinIfCurrent(tabId);
    }
    this.publish();
  }

  private pinIfCurrent(tabId: string): void {
    if (this.tabs.getSnapshot().group?.tabs.some((tab) => tab.id === tabId && tab.preview))
      this.tabs.pin(tabId);
  }

  private forgetUnusedScope(tabId: string): void {
    if (
      !this.sourceDocuments.get(tabId) &&
      !this.unsavedSources.has(tabId) &&
      ![...this.instanceFrames.values()].some((frame) => frame.tabId === tabId && !frame.closing)
    )
      this.tabScopes.delete(tabId);
  }

  public confirmDiscardUnsaved(
    scope?: { tabIds: readonly string[] } | { instanceKeys: readonly string[] },
  ): Promise<boolean> {
    const unsaved = new Set(this.unsavedFrames);
    const sharedTabs = new Set<string>();
    for (const frame of this.instanceFrames.values()) {
      if (!frame.tabId || frame.closing || !frame.sharedDraft || !frame.flushDraft) continue;
      if (
        this.unsavedSources.has(frame.tabId) &&
        (frame.shown || (scope && "instanceKeys" in scope))
      ) {
        unsaved.add(frame.frameId);
      }
      if (unsaved.has(frame.frameId)) sharedTabs.add(frame.tabId);
    }
    const items: UnsavedFileItem[] = [...unsaved].flatMap((frameId) => {
      const frame = this.frames.get(frameId);
      const view = frame?.viewId ? this.registry.view(frame.viewId) : undefined;
      if (
        !frame ||
        frame.closing ||
        (scope &&
          ("tabIds" in scope
            ? !frame.tabId || !scope.tabIds.includes(frame.tabId)
            : !scope.instanceKeys.includes(frame.instanceKey)))
      )
        return [];
      return [
        {
          fileName: (frame.params as FileViewerParams).file.name,
          viewerTitle: view?.title ?? frame.viewId!,
          origin: {
            kind: "extension" as const,
            extensionId: frame.extensionId,
            extensionName: view?.extensionName ?? frame.extensionId,
          },
        },
      ];
    });
    for (const [tabId, fileName] of this.unsavedSources) {
      if (scope && (!("tabIds" in scope) || !scope.tabIds.includes(tabId))) continue;
      if (sharedTabs.has(tabId)) continue;
      items.push({
        fileName,
        viewerTitle: "Source",
        origin: { kind: "host" },
      });
    }
    return items.length === 0
      ? Promise.resolve(true)
      : this.confirm({ kind: "discard-unsaved", items });
  }

  /** 宿主读取云端文件的字节（Source）。Reads a cloud file's bytes for the host (Source). */
  public readHostFile(uri: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.cloud.readFile({ kind: "host" }, uri, signal);
  }

  public readDocument(request: DocumentRead, signal?: AbortSignal) {
    return this.workbench.document<DecodedText | null>("documents.readCurrent", request, signal);
  }

  public saveDocument(request: DocumentWrite, unconfirmed: (sha256: string) => void) {
    return this.workbench.saveDocument(request, unconfirmed);
  }

  public observeDocuments(owner: string, uri: string | null) {
    if (uri) this.documentRoots.set(owner, uri);
    else this.documentRoots.delete(owner);
    if (!uri || this.context.snapshot().project?.id === parseCloudUri(uri).projectId)
      this.sendToWorkbench("documents.observe", owner, uri);
  }

  private syncDocumentRoots() {
    const { project, server } = this.context.snapshot();
    for (const [owner, uri] of this.documentRoots) {
      const location = parseCloudUri(uri);
      if (server.id === location.serverId && project?.id === location.projectId)
        this.sendToWorkbench("documents.observe", owner, uri);
    }
  }

  public refreshDocument(uri: string) {
    this.sendToWorkbench("documents.refresh", { ...parseCloudUri(uri), type: "changed" });
  }

  public setDocumentListener(listener: ((event: DocumentChange) => void) | null) {
    this.documentListener = listener;
  }

  /**
   * 宿主写入云端文件（Source）；成功后文件树按写入的路径刷新，与 extension 的写入相同。
   * Writes a cloud file for the host (Source); the file tree refreshes the written path afterwards, as for extension
   * writes.
   */
  public writeHostFile(
    uri: string,
    data: Uint8Array,
    options: { overwrite: boolean; createParents: boolean; expectedSha256?: string },
  ): Promise<null> {
    return this.cloud.writeFile({ kind: "host" }, uri, data, options);
  }

  /** 主进程的文本编码转换。The main process's text encoding conversion. */
  public textCodec(): ExtensionTextCodec {
    return this.bridge;
  }

  /**
   * 宿主来源的消息框（Source 的冲突与放弃修改），在确认窗口中显示并返回按钮下标；`signal` 中止时撤回消息框并以
   * `ERR_CANCELED` 结束。
   * A host message box (Source's conflicts and discards) shown in the confirmation window, resolving with the button
   * index; aborting `signal` withdraws it and ends with `ERR_CANCELED`.
   */
  public showHostMessageBox(request: MessageBoxRequest, signal: AbortSignal): Promise<number> {
    const canceled = () => createExtensionError("ERR_CANCELED", "The message box was withdrawn.");
    if (signal.aborted) return Promise.reject(canceled());
    const clientId = `${this.hostInstanceId}:${this.nextMessageBoxId++}`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const withdraw = () => {
        if (settled) return;
        settled = true;
        reject(canceled());
        this.bridge
          .dismissHostConfirmation(clientId)
          .catch((error: unknown) => console.error("Unable to withdraw a message box.", error));
      };
      signal.addEventListener("abort", withdraw, { once: true });
      this.bridge
        .confirmHostAction({
          kind: "message",
          clientId,
          origin: { kind: "host" },
          type: request.type,
          message: request.message,
          detail: request.detail,
          buttons: [...request.buttons],
          defaultId: request.defaultId,
          cancelId: request.cancelId,
        })
        .then(
          (answer) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", withdraw);
            resolve(answer as number);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener("abort", withdraw);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
    });
  }

  /** 连接页临时替换工作台时保留未保存文件。Keep unsaved files when the connection screen temporarily replaces the workspace. */
  public attachWorkspace(isWorkspaceRoute: () => boolean): () => void {
    this.workspaceHolds += 1;
    if (this.workspaceReleaseTimer !== null) {
      clearTimeout(this.workspaceReleaseTimer);
      this.workspaceReleaseTimer = null;
    }
    return () => {
      this.workspaceHolds -= 1;
      if (this.workspaceHolds > 0) return;
      this.workspaceReleaseTimer = setTimeout(() => {
        this.workspaceReleaseTimer = null;
        this.clearFloatingChat();
        const keepUnsaved = isWorkspaceRoute();
        for (const frame of this.instanceFrames.values()) {
          if (frame.kind === "settings" || frame.kind === "floatingPopup") continue;
          if (isProjectView(frame.kind) || (keepUnsaved && this.unsavedFrames.has(frame.frameId))) {
            frame.releaseWhenClean = !isProjectView(frame.kind);
            void this.hideView(frame.instanceKey);
          } else void this.closeFrame(frame, "frame-unloaded", true);
        }
        this.sourceDocuments.dispose(keepUnsaved);
      }, 0);
    };
  }

  /** 视图占位组件挂载。A view slot mounted. */
  public acquireView(instanceKey: string, viewId: string): () => void {
    const hold = this.instanceHolds.get(instanceKey) ?? { count: 0, viewId };
    hold.count += 1;
    this.instanceHolds.set(instanceKey, hold);
    const timer = this.instanceReleaseTimers.get(instanceKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.instanceReleaseTimers.delete(instanceKey);
    }
    if (hold.count === 1) void this.showView(instanceKey, viewId);
    return () => {
      if (this.instanceHolds.get(instanceKey) !== hold || --hold.count > 0) return;
      this.instanceHolds.delete(instanceKey);
      this.instanceReleaseTimers.set(
        instanceKey,
        setTimeout(() => {
          this.instanceReleaseTimers.delete(instanceKey);
          void this.hideView(instanceKey);
        }, 0),
      );
    };
  }

  /** 视图已经显示时再次打开。The view is opened again while shown. */
  public reopenView(instanceKey: string, params: unknown): void {
    const frame = this.instanceFrames.get(instanceKey);
    if (!frame || frame.closing) return;
    frame.params = params;
    if (!frame.loaded) return;
    void this.workbench
      .request("call", frame.frameId, "view.onShow", { params })
      .catch((error: unknown) => {
        console.error(`[extension ${frame.extensionId}/${frame.viewId}] onShow failed.`, error);
      });
  }

  /** 错误面板的 "Reload view"。The error panel's "Reload view". */
  public async reloadView(instanceKey: string): Promise<void> {
    this.instanceErrors.delete(instanceKey);
    const frame = this.instanceFrames.get(instanceKey);
    if (frame) await this.closeFrame(frame, "frame-unloaded", false);
    if (
      frame?.sharedDraft &&
      frame.flushDraft &&
      frame.tabId &&
      this.sourceDocuments.hasUnsaved(frame.tabId)
    )
      this.sourceDocuments.release(frame.tabId, false);
    this.publish();
    const hold = this.instanceHolds.get(instanceKey);
    if (hold) await this.showView(instanceKey, hold.viewId);
  }

  /**
   * 文件名后 "Changed on disk" 的 Reload：文件查看器重新读取磁盘内容已变化的文档，有未保存修改时先确认放弃。
   * The Reload after "Changed on disk" next to the file name: the file viewer reads its documents changed on disk
   * again, confirming discarding unsaved changes first.
   */
  public reloadFileViewerDocument(instanceKey: string): void {
    const frame = this.instanceFrames.get(instanceKey);
    if (frame?.kind !== "fileViewer" || !frame.loaded || frame.closing !== null) return;
    if (frame.sharedDraft && frame.tabId && !frame.flushDraft) {
      const file = this.fileViewerFiles.get(instanceKey);
      const document = this.sourceDocuments.get(frame.tabId);
      if (file && document) {
        void document.draft(file, { type: "reload" }).then(
          () => this.reopenView(instanceKey, { file }),
          (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
        );
      }
      return;
    }
    this.sendToWorkbench("emit", frame.frameId, frame.pageId, "documents.reloadRequested", null);
  }

  /**
   * 用户在文件标题栏中选择了文件查看器的条目或它的菜单项，交给查看器页面。
   * The user chose a file viewer's file header item or one of its menu entries; hands the choice to the viewer page.
   */
  public selectFileHeaderItem(instanceKey: string, itemId: string, entryId: string | null): void {
    const frame = this.instanceFrames.get(instanceKey);
    if (frame?.kind !== "fileViewer" || !frame.loaded || frame.closing !== null) return;
    this.sendToWorkbench("emit", frame.frameId, frame.pageId, "workspace.fileHeaderItemSelected", {
      itemId,
      entryId,
    });
  }

  public selectTabToolbarItem(instanceKey: string, item: TabToolbarItem): void {
    const frame = this.instanceFrames.get(instanceKey);
    if (
      !frame?.loaded ||
      frame.closing ||
      frame.tabId !== this.tabs.getSnapshot().group?.activeTabId ||
      !this.instanceHolds.has(instanceKey) ||
      !frame.tabToolbarItems?.includes(item) ||
      item.disabled ||
      item.loading
    )
      return;
    this.sendToWorkbench("emit", frame.frameId, frame.pageId, "workspace.tabToolbarItemSelected", {
      id: item.id,
    });
  }

  public frameIdOf(instanceKey: string): string | null {
    return this.instanceFrames.get(instanceKey)?.frameId ?? null;
  }

  public isIframe(frameId: string): boolean {
    return this.frames.get(frameId)?.embedded === true;
  }

  public setIframeModal(modal: boolean): void {
    const layer = document.getElementById(EXTENSION_IFRAME_LAYER);
    if (layer && layer.inert !== modal) layer.inert = modal;
    if (!modal && this.iframeFocusAfterModal) {
      const owner = this.iframeFocusAfterModal;
      this.iframeFocusAfterModal = null;
      void this.restoreIframeFocus(owner);
    }
  }

  public attachIframeDialog(frameId: string, element: HTMLElement | null): void {
    if (element) this.frames.get(frameId)?.dialogMount?.resolve(element);
  }

  public focusIframe(frameId: string): boolean {
    const frame = this.frames.get(frameId);
    const iframe = frame?.iframe;
    if (!frame?.loaded || frame.closing || !iframe?.isConnected || iframe.closest("[inert]"))
      return false;
    iframe.focus();
    return document.activeElement === iframe;
  }

  public restoreFileViewerFocus(instanceKey: string): boolean {
    const frame = this.instanceFrames.get(instanceKey);
    if (frame?.kind !== "fileViewer" || !frame.shown || !frame.pageId) return false;
    return this.restoreIframeFocus({ frameId: frame.frameId, pageId: frame.pageId }) !== null;
  }

  private restoreIframeFocus({
    frameId,
    pageId,
  }: Pick<SessionOwner, "frameId" | "pageId">): Promise<void> | null {
    if (this.frames.get(frameId)?.pageId !== pageId || !this.focusIframe(frameId)) return null;
    return withTimeout(
      this.workbench.request<void>("call", frameId, "view.restoreFocus", {}),
      FOCUS_TIMEOUT_MS,
      "FOCUS_TIMEOUT",
      "Restoring extension focus timed out.",
    ).catch((error: unknown) => console.warn("Could not restore extension focus.", error));
  }

  public cancelIframeDialog(frameId: string): void {
    const pending = this.workspaceDialog;
    if (pending?.frame?.frameId === frameId) void this.finishWorkspaceDialog(pending, null, true);
  }

  private updateIframeLayout(frame: HostFrame): void {
    if (!frame.iframe || !frame.iframeSlot) return;
    const { bounds, element, visible } = frame.iframeSlot;
    const shown = frame.shown && frame.loaded && !frame.closing && visible && element?.isConnected;
    setIframeLayout(frame.iframe, bounds, shown ? element : undefined);
  }

  public reportLayout(
    frameId: string,
    bounds: ExtensionFrameBounds,
    visible: boolean,
    element?: HTMLElement,
  ): void {
    if (!this.desktopBridge) return;
    if (!visible) {
      this.dismissWorkspaceMenu(frameId);
      const dialog = this.workspaceDialog;
      if (dialog?.frame?.frameId !== frameId || dialog.focused)
        this.dismissWorkspaceDialog(frameId);
    }
    const frame = this.frames.get(frameId);
    if (frame?.embedded) {
      frame.iframeSlot = { bounds, visible, element };
      this.dismissWorkspaceMenu(frameId);
      this.updateIframeLayout(frame);
      return;
    }
    this.pendingLayout.set(frameId, { bounds, visible });
    if (this.layoutFlushScheduled) return;
    this.layoutFlushScheduled = true;
    requestAnimationFrame(() => {
      this.layoutFlushScheduled = false;
      const updates = [...this.pendingLayout].map(([id, layout]) => ({ frameId: id, ...layout }));
      this.pendingLayout.clear();
      if (updates.length === 0) return;
      const updated = this.bridge.updateExtensionFrameLayout(this.hostInstanceId, updates);
      const dialog = this.workspaceDialog;
      const dialogFrame = dialog?.frame;
      if (
        dialog &&
        dialogFrame &&
        !dialog.focused &&
        updates.some((update) => update.frameId === dialogFrame.frameId && update.visible)
      ) {
        dialog.focused = true;
        void updated.then(() => {
          if (this.workspaceDialog === dialog)
            return this.bridge.focusExtensionFrame(this.hostInstanceId, dialogFrame.frameId);
        });
      } else void updated;
    });
  }

  /**
   * 弹出层遮挡的 frame 换成截图。截图在占位组件中画出后才隐藏 view（`snapshotShown`），恢复时 view 显示后才移除截图，
   * 切换期间不出现空白。
   * Frames under host overlays are swapped for snapshots. The view hides only after its slot painted the snapshot
   * (`snapshotShown`), and on reveal the snapshot goes only after the view shows, so no blank shows in between.
   */
  public setObscuredFrames(frameIds: ReadonlySet<string>, buttonObscured = false): void {
    if (this.floatingChatButtonObscured !== buttonObscured) {
      this.floatingChatButtonObscured = buttonObscured;
      this.publish();
    }
    for (const frame of this.frames.values()) {
      if (frame.embedded || frame.kind === "background" || frame.kind === "floatingPopup") continue;
      const wanted = frameIds.has(frame.frameId);
      if (wanted && !frame.wantsObscured) {
        frame.wantsObscured = true;
        const request = ++frame.obscureRequest;
        void this.bridge
          .obscureExtensionFrames(this.hostInstanceId, [frame.frameId])
          .then(([result]) => {
            if (!frame.wantsObscured || frame.obscureRequest !== request || !result?.snapshot)
              return;
            frame.snapshot = result.snapshot;
            frame.snapshotToken = result.token;
            this.publish();
          })
          .catch((error: unknown) => console.error("Unable to obscure an extension view.", error));
      } else if (!wanted && frame.wantsObscured) {
        frame.wantsObscured = false;
        const request = ++frame.obscureRequest;
        void this.bridge
          .revealExtensionFrames(this.hostInstanceId, [frame.frameId])
          .then(afterNextPaint)
          .then(() => {
            if (frame.obscureRequest !== request) return;
            if (frame.snapshot !== null) {
              frame.snapshot = null;
              this.publish();
            }
          })
          .catch((error: unknown) => console.error("Unable to reveal an extension view.", error));
      }
    }
  }

  /**
   * 占位组件已加载截图：截图画出后隐藏 view。截图已过期（遮挡已结束或有更新的截图）时不处理。
   * The slot loaded the snapshot: hide the view once it is painted. Stale snapshots (the overlay ended or a newer
   * snapshot arrived) are ignored.
   */
  public snapshotShown(frameId: string, snapshot: string): void {
    const frame = this.frames.get(frameId);
    if (!frame || frame.snapshot !== snapshot) return;
    const request = frame.obscureRequest;
    void afterNextPaint()
      .then(() => {
        if (!frame.wantsObscured || frame.obscureRequest !== request || frame.snapshot !== snapshot)
          return;
        return this.bridge.hideObscuredExtensionFrames(this.hostInstanceId, [
          { frameId, token: frame.snapshotToken },
        ]);
      })
      .catch((error: unknown) =>
        console.error("Unable to hide an obscured extension view.", error),
      );
  }

  public visibleFrameIds(): string[] {
    return [...this.frames.values()]
      .filter(
        (frame) =>
          frame.kind !== "background" &&
          frame.kind !== "floatingPopup" &&
          frame.shown &&
          frame.closing === null,
      )
      .map((frame) => frame.frameId);
  }

  public openDevTools(frameId: string): void {
    void this.bridge.openExtensionFrameDevTools(this.hostInstanceId, frameId);
  }

  /** Extensions 设置页显示的设置页 frame。The settings frame shown on the extension settings page. */
  public acquireSettings(extensionId: string): () => void {
    const id = settingsInstanceKey(extensionId);
    return this.acquireView(id, id);
  }

  /* ---------- 生命周期 Lifecycle ---------- */

  private async activate(extensionId: string): Promise<void> {
    const record = this.records.get(extensionId);
    if (!record || this.safeMode) return;
    if (record.status !== "inactive" && record.status !== "failed") return;
    const installed = record.activeInstalled;
    const manifest = installed.manifest;
    if (
      !installed.enabled ||
      installed.permissionApprovalRequired ||
      installed.validation !== "valid" ||
      (installed.source === "server" && installed.serverAvailable === false) ||
      !manifest
    )
      return;

    if (record.status === "failed") this.unregister(record);
    record.status = "activating";
    record.error = null;
    const abort = new AbortController();
    record.activation = abort;
    this.publish();
    try {
      const { storageDirectory } = await abortable(
        this.bridge.beginExtensionActivation(this.hostInstanceId, extensionId),
        abort.signal,
      );
      record.storageUri = toFileUri(storageDirectory);
      if (manifest.background !== undefined) {
        const frame = await this.createFrame({
          extensionId,
          kind: "background",
          viewId: null,
          entry: null,
          params: {},
        });
        await abortable(frame.handshake.promise, abort.signal);
        const previous = installed.lastActivatedVersion;
        const reason =
          previous === null ? "install" : previous !== manifest.version ? "update" : null;
        if (reason !== null) {
          await this.activationHook(
            frame,
            "lifecycle.onInstalled",
            {
              reason,
              previousVersion: reason === "update" ? previous : null,
            },
            abort.signal,
          );
        }
        await this.activationHook(frame, "lifecycle.activate", {}, abort.signal);
      }
      if (abort.signal.aborted) return;
      this.registry.registerExtension(extensionId, extensionRegistration(installed));
      record.registered = true;
      record.status = "active";
      this.publish();
      await this.bridge.recordExtensionActivation(
        this.hostInstanceId,
        extensionId,
        manifest.version,
      );
      record.activeInstalled = {
        ...record.activeInstalled,
        lastActivatedVersion: manifest.version,
      };
      record.installed = { ...record.installed, lastActivatedVersion: manifest.version };
    } catch (error) {
      if (!abort.signal.aborted)
        await this.fail(extensionId, failureOf(error, "ACTIVATION_FAILED"));
    } finally {
      if (abort.signal.aborted) {
        // 取消时主进程可能刚完成 beginExtensionActivation，再释放一次出站代理与授权。
        // Main may have just finished beginExtensionActivation when canceled, so release once more.
        await this.releaseExtension(extensionId).catch(() => undefined);
      }
      if (record.activation === abort) record.activation = null;
      await this.bridge
        .endExtensionActivation(this.hostInstanceId, extensionId)
        .catch(() => undefined);
      this.publish();
    }
  }

  private async activationHook(
    frame: HostFrame,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await abortable(
        withTimeout(
          this.workbench.request("call", frame.frameId, method, params),
          ACTIVATION_HOOK_TIMEOUT_MS,
          "ACTIVATION_TIMEOUT",
          `${method} did not finish within ${ACTIVATION_HOOK_TIMEOUT_MS / 1000} seconds.`,
        ),
        signal,
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "ACTIVATION_TIMEOUT" || code === "ERR_ACTIVATION_CANCELED") throw error;
      throw createExtensionError(
        "ACTIVATION_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /** disable、reload、uninstall、替换安装。Disable, reload, uninstall or replacement install. */
  private async deactivate(extensionId: string): Promise<void> {
    const record = this.records.get(extensionId);
    if (!record) return;
    if (record.status === "activating") {
      record.activation?.abort();
      await this.cleanUpWithoutHooks(record);
      record.status = "inactive";
      this.publish();
      return;
    }
    if (record.status === "failed") {
      this.unregister(record);
      record.status = "inactive";
      record.error = null;
      this.publish();
      return;
    }
    if (record.status !== "active") return;

    record.status = "deactivating";
    this.unregister(record);
    this.publish();
    const frames = [...this.frames.values()].filter((frame) => frame.extensionId === extensionId);
    for (const frame of frames.filter((item) => item.kind !== "background")) {
      await this.closeFrame(frame, "deactivated", true);
    }
    for (const frame of frames.filter((item) => item.kind === "background")) {
      await this.closeFrame(frame, "deactivated", true);
    }
    await this.releaseExtension(extensionId);
    record.status = "inactive";
    this.publish();
  }

  /** 进入 failed：不调用钩子、不发送 `execution.closed`。Enter failed without hooks or `execution.closed`. */
  private async fail(extensionId: string, failure: ExtensionFailure): Promise<void> {
    const record = this.records.get(extensionId);
    if (!record || record.status === "failed") return;
    const wasRegistered = record.registered;
    record.activation?.abort();
    record.status = "failed";
    record.error = failure;
    if (wasRegistered) {
      const views = this.registry.getSnapshot().views;
      this.registry.markExtensionFailed(
        extensionId,
        failure,
        [...views.values()].filter((view) => view.extensionId === extensionId),
      );
    }
    console.error(`[extension ${extensionId}] ${failure.code}: ${failure.message}`);
    this.publish();
    await this.cleanUpWithoutHooks(record);
    this.publish();
  }

  private async cleanUpWithoutHooks(record: ExtensionRecord): Promise<void> {
    const extensionId = record.installed.instanceId ?? record.installed.id;
    await this.cleanupWorkbench("execution.closeExtension", extensionId, "deactivated", false);
    for (const frame of [...this.frames.values()].filter(
      (item) => item.extensionId === extensionId,
    )) {
      await this.closeFrame(frame, "deactivated", false);
    }
    await this.releaseExtension(extensionId);
  }

  private async releaseExtension(extensionId: string): Promise<void> {
    this.cloudGrants.release(extensionId);
    await this.cleanupWorkbench("releaseExtension", extensionId);
    await this.bridge.releaseExtensionResources(this.hostInstanceId, extensionId);
  }

  private unregister(record: ExtensionRecord): void {
    if (!record.registered && record.status !== "failed") return;
    record.registered = false;
    this.registry.unregisterExtension(record.installed.instanceId ?? record.installed.id);
  }

  private markServerExtensionsUnavailableLocally(): void {
    let changed = false;
    for (const record of this.records.values()) {
      if (record.installed.source !== "server" || record.installed.serverAvailable === false)
        continue;
      record.installed = { ...record.installed, serverAvailable: false };
      this.sendToWorkbench(
        "setExtensionAvailability",
        record.installed.instanceId ?? record.installed.id,
        record.installed.releaseHash ?? null,
        false,
      );
      this.unregister(record);
      changed = true;
    }
    if (!changed) return;
    this.publish();
  }

  /* ---------- frame ---------- */

  private async toggleFloatingPopup(
    owner: HostFrame,
    event: Extract<ExtensionEvent, { type: "floating-button-popup" }>,
  ): Promise<void> {
    const instanceKey = `floating-popup:${event.buttonId}`;
    const closing = this.instanceFrames.get(instanceKey)?.closing;
    if (closing) await closing;
    if (owner.closing || owner.pageId !== event.pageId) return;
    const existing = this.instanceFrames.get(instanceKey);
    if (existing) {
      await this.closeFrame(existing, "frame-unloaded", true);
      return;
    }
    const view = this.records
      .get(owner.extensionId)
      ?.activeInstalled.manifest?.contributes?.mainViews?.find((item) => item.id === event.view);
    if (!view) return;
    this.instanceErrors.delete(instanceKey);
    const frame = await this.createFrame({
      extensionId: owner.extensionId,
      kind: "floatingPopup",
      viewId: extensionViewId(owner.extensionId, view.id),
      entry: view.entry,
      params: { floatingPopup: true },
      instanceKey,
      floatingButtonId: event.buttonId,
    });
    await frame.handshake.promise;
    if (frame.closing) return;
    await this.loadView(frame);
    if (frame.closing) return;
    if (frame.loaded) await this.bridge.focusExtensionFrame(this.hostInstanceId, frame.frameId);
    else await this.closeFrame(frame, "frame-unloaded", true);
  }

  private async createFrame(page: FramePage): Promise<HostFrame> {
    const { extensionId, kind, viewId, entry } = page;
    const installed = this.records.get(extensionId)?.activeInstalled;
    if (!installed) throw new Error(`Extension instance ${extensionId} is not installed.`);
    const frame = this.registerFrame(page, installed);
    const dialog = kind === "workspaceDialog" ? this.workspaceDialog : null;
    if (dialog) dialog.frame = frame;
    try {
      const mount = await this.bridge.createExtensionFrame(this.hostInstanceId, {
        instanceId: frame.instanceId,
        extensionId: installed.id,
        origin: frame.origin,
        releaseHash: frame.releaseHash,
        frameId: frame.frameId,
        kind,
        viewId: viewId === null ? null : localViewId(viewId),
        entry,
        backgroundColor: this.themeBackground,
        ...(page.floatingButtonId === undefined ? {} : { floatingButtonId: page.floatingButtonId }),
      });
      if (mount && !frame.closing) {
        let layer = document.getElementById(EXTENSION_IFRAME_LAYER);
        if (dialog) {
          frame.dialogMount = Promise.withResolvers<HTMLElement>();
          frame.dialogTitle = mount.title;
          this.publish();
          layer = await Promise.race([
            frame.dialogMount.promise,
            frame.handshake.promise.then(() => {
              throw new Error("The workspace dialog lost its mount.");
            }),
          ]);
        }
        if (frame.closing) return frame;
        if (!layer?.isConnected) throw new Error("The extension iframe container is unavailable.");
        const iframe = document.createElement("iframe");
        iframe.dataset.extensionIframe = frame.frameId;
        iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
        iframe.className = dialog ? "block size-full border-0" : "fixed border-0";
        iframe.inert = true;
        iframe.tabIndex = -1;
        iframe.style.visibility = "hidden";
        frame.iframe = iframe;
        layer.append(iframe);
        await this.bridge.mountExtensionFrame(frame.frameId, mount);
      }
    } catch (error) {
      if (frame.kind !== "background" && !frame.closing)
        await this.frameFailed(frame, failureOf(error, "LOAD_FAILED"));
      throw error;
    }
    return frame;
  }

  private registerFrame(page: FramePage, installed: InstalledExtension): HostFrame {
    const { extensionId, kind, viewId, params, instanceKey } = page;
    const instanceId = installed.instanceId ?? installed.id;
    const origin = installed.source === "server" ? (installed.origin ?? null) : null;
    const releaseHash = installed.source === "server" ? (installed.releaseHash ?? null) : null;
    if (installed.source === "server" && (!origin || !releaseHash)) {
      throw createExtensionError(
        "LOAD_FAILED",
        "A Server extension frame requires its source and release identity.",
      );
    }
    const frameId = crypto.randomUUID();
    const frame: HostFrame = {
      frameId,
      instanceKey: instanceKey ?? frameId,
      tabId: instanceKey ? tabIdOfInstance(instanceKey) : null,
      tabKey: page.tabKey,
      project: isProjectView(kind) ? this.context.snapshot().project : undefined,
      releaseWhenClean: false,
      extensionId,
      instanceId,
      manifestId: installed.id,
      origin,
      releaseHash,
      kind,
      viewId,
      params,
      pageId: null,
      handshake: deferred(),
      handshakeTimer: null,
      closing: null,
      shown: kind !== "background",
      loaded: false,
      embedded:
        kind !== "background" &&
        !!installed.manifest &&
        desktopApiVersion(installed.manifest) === 2,
      snapshot: null,
      snapshotToken: 0,
      wantsObscured: false,
      obscureRequest: 0,
    };
    this.frames.set(frame.frameId, frame);
    if (instanceKey !== undefined) this.instanceFrames.set(instanceKey, frame);
    if (frame.tabId !== null) this.recordTabScope(frame.tabId);
    this.startHandshakeTimer(frame);
    this.publish();
    return frame;
  }

  private startHandshakeTimer(frame: HostFrame): void {
    if (frame.handshakeTimer !== null) clearTimeout(frame.handshakeTimer);
    frame.handshakeTimer = setTimeout(() => {
      frame.handshakeTimer = null;
      void this.frameFailed(frame, {
        code: "HANDSHAKE_TIMEOUT",
        message: `The page did not connect within ${HANDSHAKE_TIMEOUT_MS / 1000} seconds. Make sure it loads /__agw/sdk.js.`,
      });
    }, HANDSHAKE_TIMEOUT_MS);
  }

  /**
   * frame 关闭流程：标记关闭 → 关闭会话 → 钩子 → 销毁 → 释放资源。没有钩子时跳过第 2、3 步的通知与钩子。
   * The frame close flow: mark closing, close sessions, hooks, destroy, release resources.
   */
  private closeFrame(
    frame: HostFrame,
    reason: ExecutionCloseReason,
    hooks: boolean,
  ): Promise<void> {
    frame.closing ??= (async () => {
      if (frame.iframe) frame.iframe.inert = true;
      delete frame.tabToolbarItems;
      this.clearFloatingChatOwner(frame.frameId);
      this.publish();
      this.dismissMessageBoxes(frame.frameId);
      this.dismissImagePreview(frame.frameId);
      this.dismissWorkspaceMenu(frame.frameId);
      // 让待处理的 RPC 拒绝响应先发出，再销毁页面。Let pending RPC rejections be sent before destroying the page.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (frame.handshakeTimer !== null) clearTimeout(frame.handshakeTimer);
      if (!frame.handshake.settled)
        frame.handshake.reject(createExtensionError("ERR_FRAME_CLOSING", "The frame is closing."));
      await this.cleanupWorkbench("setClosing", frame.frameId);
      const connected = frame.pageId !== null && this.workbench.attached;
      if (frame.kind === "settings" && connected && hooks) {
        await withTimeout(
          this.workbench.request("settleSettingsWrites", frame.frameId),
          UNLOAD_TIMEOUT_MS,
          "SETTINGS_SAVE_TIMEOUT",
          "Saving extension settings did not finish.",
        ).catch(() => toast.error("Could not finish saving extension settings."));
      }
      await this.cleanupWorkbench(
        "execution.closeFrame",
        frame.frameId,
        reason,
        hooks && connected,
      );
      if (hooks && connected) {
        const [method, timeout] =
          frame.kind === "background"
            ? (["lifecycle.deactivate", DEACTIVATE_TIMEOUT_MS] as const)
            : (["view.onUnload", UNLOAD_TIMEOUT_MS] as const);
        await withTimeout(
          this.workbench.request("call", frame.frameId, method, {}),
          timeout,
          "HOOK_TIMEOUT",
          `${method} timed out.`,
        ).catch((error: unknown) =>
          console.warn(`[extension ${frame.extensionId}] ${method}:`, error),
        );
      }
      await this.bridge
        .destroyExtensionFrame(this.hostInstanceId, frame.frameId)
        .catch(() => undefined);
      frame.iframe?.remove();
      this.sendToWorkbench("disconnect", frame.frameId);
      await this.bridge
        .releaseExtensionFrameResources(this.hostInstanceId, frame.extensionId, frame.frameId)
        .catch(() => undefined);
      this.frames.delete(frame.frameId);
      this.unsavedFrames.delete(frame.frameId);
      this.saveStatuses.delete(frame.frameId);
      this.fileHeaderItems.delete(frame.frameId);
      if (this.instanceFrames.get(frame.instanceKey) === frame)
        this.instanceFrames.delete(frame.instanceKey);
      if (frame.tabId !== null && (frame.releaseWhenClean || frame.kind === "mainView"))
        this.forgetUnusedScope(frame.tabId);
      this.publish();
    })();
    this.dismissWorkspaceDialog(frame.frameId);
    return frame.closing;
  }

  /** 视图 frame 失败：只影响该视图。A view frame failure affects only that view. */
  private async frameFailed(frame: HostFrame, failure: ExtensionFailure): Promise<void> {
    if (frame.closing) return;
    if (!frame.handshake.settled)
      frame.handshake.reject(createExtensionError(failure.code, failure.message));
    if (frame.kind === "background") {
      const record = this.records.get(frame.extensionId);
      if (record?.status === "activating") {
        await this.closeFrame(frame, "deactivated", false);
        return;
      }
      await this.fail(frame.extensionId, failure);
      return;
    }
    if (frame.kind === "workspaceDialog") {
      if (this.workspaceDialog?.frame === frame) this.workspaceDialog.failure = failure;
    } else {
      this.instanceErrors.set(frame.instanceKey, { extensionId: frame.extensionId, failure });
    }
    await this.closeFrame(frame, "frame-unloaded", false);
  }

  private async showView(instanceKey: string, viewId: string): Promise<void> {
    const view = this.registry.view(viewId) ?? this.settingsView(viewId);
    if (!view || view.extensionId === null || view.failure || this.instanceErrors.has(instanceKey))
      return;
    const record = this.records.get(view.extensionId);
    if (!record || record.status !== "active") return;
    const tabId = tabIdOfInstance(instanceKey);
    const tab = this.tabs.getSnapshot().group?.tabs.find((item) => item.id === tabId);
    if (tabId !== null && !tab) return;
    const file = this.fileViewerFiles.get(instanceKey);
    if (view.location === "file" && !file) return;
    // 锚点只交给本次打开的查看器，文件的读取和保存始终使用原 URI。
    // Consume the fragment once and keep the document URI unchanged for reads and saves.
    const fragment =
      file && this.pendingFileFragment?.uri === file.uri
        ? this.pendingFileFragment.fragment
        : undefined;
    if (fragment) {
      this.pendingFileFragment = undefined;
      this.publish();
    }
    const params: unknown =
      view.location === "file"
        ? ({ file, ...(fragment ? { fragment } : {}) } satisfies Partial<FileViewerParams>)
        : tab?.kind === "extension"
          ? tab.params
          : (this.layout.getSnapshot().openRequests[viewId]?.params ?? {});
    const existing = this.instanceFrames.get(instanceKey);
    if (existing && existing.closing === null) {
      const wasShown = existing.shown;
      existing.releaseWhenClean = false;
      existing.shown = true;
      if (!wasShown) {
        this.updateIframeLayout(existing);
        this.publish();
      }
      // 文件查看器从隐藏变为显示时收到 onShow；释放计时器被取消时 frame 一直显示，不重复发送。
      // File viewers get onShow when they go from hidden to shown; after a canceled release timer the frame stayed
      // shown, so nothing is sent again.
      if (fragment || (existing.loaded && (existing.kind !== "fileViewer" || !wasShown)))
        this.reopenView(instanceKey, params);
      return;
    }
    const kind: ExtensionFrameKind =
      viewId === settingsInstanceKey(view.extensionId)
        ? "settings"
        : view.location === "main"
          ? "mainView"
          : view.location === "file"
            ? "fileViewer"
            : "sidebarView";
    await this.loadNewView({
      extensionId: view.extensionId,
      kind,
      viewId,
      entry: view.entry,
      tabKey: tab?.kind === "extension" ? tabKey(tab) : undefined,
      params,
      instanceKey,
    });
  }

  private async loadNewView(page: FramePage & { instanceKey: string }): Promise<void> {
    const { instanceKey, extensionId } = page;
    const hold = this.instanceHolds.get(instanceKey);
    let frame: HostFrame;
    try {
      frame = await this.createFrame(page);
    } catch (error) {
      const stillHeld = hold !== undefined && this.instanceHolds.get(instanceKey) === hold;
      if (stillHeld && !this.instanceErrors.has(instanceKey)) {
        this.instanceErrors.set(instanceKey, {
          extensionId,
          failure: failureOf(error, "LOAD_FAILED"),
        });
        this.publish();
        if (error instanceof ExtensionError && error.code === "LOAD_FAILED") return;
      }
      console.error(`Unable to create extension view ${instanceKey}.`, error);
      return;
    }
    if (frame.closing) return;
    try {
      await frame.handshake.promise;
    } catch (error) {
      if (failureOf(error, "HANDSHAKE_FAILED").code !== "ERR_FRAME_CLOSING")
        console.error(`Extension view ${instanceKey} could not connect.`, error);
      return;
    }
    await this.loadView(frame);
  }

  private async loadView(frame: HostFrame): Promise<void> {
    try {
      const loadedParams = frame.params;
      const capabilities = await this.workbench.request<{
        canSwitchFile?: boolean;
        flushDraft?: boolean;
      } | null>("call", frame.frameId, "view.onLoad", { params: loadedParams });
      frame.canSwitchFile = capabilities?.canSwitchFile === true;
      frame.flushDraft = capabilities?.flushDraft === true;
      if (frame.closing) return;
      frame.loaded = true;
      if (frame.tabToolbarItems?.length) this.publish();
      if (frame.iframe) {
        if (frame.kind === "workspaceDialog") {
          frame.iframe.inert = false;
          frame.iframe.tabIndex = 0;
          frame.iframe.style.visibility = "visible";
        } else this.updateIframeLayout(frame);
      }
      // 文件查看器在 onLoad 中收到文件；onLoad 期间文件变化时补发 onShow。
      // File viewers get their file in onLoad; a file change during onLoad is sent with onShow.
      if (frame.kind === "fileViewer") {
        if (frame.params !== loadedParams)
          await this.workbench.request("call", frame.frameId, "view.onShow", {
            params: frame.params,
          });
      } else if (frame.shown) {
        await this.workbench.request("call", frame.frameId, "view.onShow", {
          params: frame.params,
        });
      } else if (isProjectView(frame.kind)) {
        await this.workbench.request("call", frame.frameId, "view.onHide", {});
      }
    } catch (error) {
      console.error(`[extension ${frame.extensionId}/${frame.viewId}] view hook failed.`, error);
    }
  }

  private async hideView(instanceKey: string): Promise<void> {
    const frame = this.instanceFrames.get(instanceKey);
    if (!frame || frame.closing || !frame.shown) return;
    frame.shown = false;
    this.updateIframeLayout(frame);
    const view = frame.viewId && this.registry.view(frame.viewId);
    if ((view && view.retainContextWhenHidden) || frame.kind === "fileViewer") {
      if (frame.kind === "mainView") this.closeFloatingChatOwner(frame.frameId, frame.pageId);
      else this.clearFloatingChatOwner(frame.frameId, frame.pageId ?? undefined, true);
      if (frame.loaded) {
        void this.workbench
          .request("call", frame.frameId, "view.onHide", {})
          .catch((error: unknown) => {
            console.error(`[extension ${frame.extensionId}/${frame.viewId}] onHide failed.`, error);
          });
      }
      return;
    }
    await this.closeFrame(frame, "frame-unloaded", true);
  }

  /* ---------- 主进程事件与端口 Main events and ports ---------- */

  private readonly onWindowMessage = (event: MessageEvent) => {
    const data = event.data as
      | (
          | Partial<ExtensionPortMessage>
          | {
              type: typeof EXTENSION_HOST_PORT_CHANNEL;
              hostInstanceId: string;
            }
        )
      | null;
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (
      data?.type === EXTENSION_HOST_PORT_CHANNEL &&
      data.hostInstanceId === this.hostInstanceId &&
      (event.ports.length === 1 || event.ports.length === 2)
    ) {
      this.workbench.attach(event.ports[0], event.ports[1]);
      this.sendToWorkbench(
        "setContext",
        this.context.connection,
        this.context.snapshot(),
        getApiRuntime().explicitAuth === true,
      );
      this.sendToWorkbench("setTheme", this.theme);
      this.syncDocumentRoots();
    } else if (data?.type === "agw:extension-port" && event.ports.length === 0) {
      void this.connectPage(data as ExtensionPortMessage);
    }
  };

  private async connectPage(message: ExtensionPortMessage): Promise<void> {
    const frame = this.frames.get(message.frameId);
    if (
      !frame ||
      frame.closing ||
      frame.instanceId !== message.instanceId ||
      frame.manifestId !== message.extensionId ||
      frame.releaseHash !== message.releaseHash ||
      frame.origin?.serverId !== message.origin?.serverId ||
      frame.origin?.userId !== message.origin?.userId
    ) {
      return;
    }
    const extension = this.brokerExtension(frame.instanceId);
    if (!extension) return;
    const reloaded = frame.handshake.settled;
    frame.pageId = message.pageId;
    try {
      const info: FrameConnectionInfo = {
        sharedDraft:
          frame.kind === "fileViewer" &&
          this.records.get(frame.instanceId)?.activeInstalled.source === "bundled",
        instanceId: frame.instanceId,
        extensionId: frame.manifestId,
        origin: message.origin,
        releaseHash: message.releaseHash,
        frameId: frame.frameId,
        pageId: message.pageId,
        kind: frame.kind,
        viewId: frame.viewId === null ? null : localViewId(frame.viewId),
        params: frame.params,
        project: frame.project,
      };
      await this.workbench.request("connect", info, extension);
    } catch (error) {
      if (frame.pageId === message.pageId)
        await this.frameFailed(frame, failureOf(error, "EXTENSION_HOST_UNAVAILABLE"));
      return;
    }
    if (frame.closing || frame.pageId !== message.pageId) return;
    if (frame.handshakeTimer !== null) {
      clearTimeout(frame.handshakeTimer);
      frame.handshakeTimer = null;
    }
    if (!reloaded) frame.handshake.resolve();
    else if (frame.kind !== "background") void this.loadView(frame);
    this.publish();
  }

  private onMainEvent(event: ExtensionEvent): void {
    const instanceId = event.instanceId ?? event.extensionId;
    switch (event.type) {
      case "workspace-menu-dismissed":
        this.closeWorkspaceMenu(event.id);
        return;
      case "file-change":
        this.sendToWorkbench("emit", event.frameId, event.pageId, "fs.changed", {
          watchId: event.watchId,
          event: event.event,
        });
        return;
      case "floating-button-command":
      case "floating-button-popup": {
        const frame = this.frames.get(event.frameId);
        if (
          frame?.kind === "background" &&
          frame.instanceId === instanceId &&
          frame.pageId === event.pageId &&
          frame.closing === null
        ) {
          if (event.type === "floating-button-command") {
            void this.runAction(instanceId, { type: "command", command: event.command }, undefined);
          } else {
            void this.toggleFloatingPopup(frame, event).catch((error: unknown) => {
              if (failureOf(error, "LOAD_FAILED").code !== "ERR_FRAME_CLOSING")
                console.error(
                  `[extension ${instanceId}] Unable to toggle the floating popup.`,
                  error,
                );
            });
          }
        }
        return;
      }
      case "floating-popup-closed": {
        const frame = this.frames.get(event.frameId);
        if (frame?.kind === "floatingPopup") void this.closeFrame(frame, "frame-unloaded", true);
        return;
      }
      case "iframe-dialog-escape":
        if (this.frames.get(event.frameId)?.pageId === event.pageId)
          this.cancelIframeDialog(event.frameId);
        return;
      case "request-blocked": {
        const record = this.records.get(instanceId);
        if (!record) return;
        record.blocked = [
          {
            url: event.url,
            resourceType: event.resourceType,
            reason: event.reason,
            time: new Date().toISOString(),
          },
          ...record.blocked,
        ].slice(0, MAX_BLOCKED_REQUESTS);
        this.publish();
        return;
      }
      case "frame-failed": {
        const frame = this.frames.get(event.frameId);
        if (frame) void this.frameFailed(frame, { code: event.code, message: event.message });
        return;
      }
      case "frame-page-replaced": {
        const frame = this.frames.get(event.frameId);
        if (frame) void this.pageReplaced(frame, event.pageId);
        return;
      }
      case "frame-gone": {
        const frame = this.frames.get(event.frameId);
        if (!frame) return;
        void this.frameFailed(frame, {
          code: event.reason === "unresponsive" ? "UNRESPONSIVE" : "CRASHED",
          message:
            event.reason === "unresponsive"
              ? "The page stopped responding and its process was ended."
              : `The page process exited (${event.reason}).`,
        });
        return;
      }
      case "extension-failed":
        void this.fail(instanceId, { code: event.code, message: event.message });
        return;
      case "extension-host-exited":
        this.dismissWorkspaceMenu();
        this.dismissWorkspaceDialog();
        this.workbench.close();
        this.hostRecovery = this.clearExitedHost(event.restarting);
        return;
      case "extension-host-restarted":
        void this.hostRecovery
          .then(() => this.waitForWorkbench())
          .then(() => this.activateEnabled())
          .catch((error: unknown) => console.error("Unable to restart extensions.", error));
        return;
    }
  }

  /**
   * 在主进程的独立确认窗口中确认，得到用户是否同意；主题不会作用于这个窗口。
   * Confirms in the main process's separate confirmation window and resolves with whether the user agreed; themes
   * never reach that window.
   */
  private async confirm(
    request: Exclude<HostConfirmationRequest, { kind: "message" }>,
  ): Promise<boolean> {
    return (await this.bridge.confirmHostAction(request)) === true;
  }

  /** 视图页面的消息框在确认窗口中显示（9.5 节）。A view page's message box shows in the confirmation window (section 9.5). */
  private showMessageBox(owner: SessionOwner, request: MessageBoxRequest): Promise<number> {
    const frame = this.frames.get(owner.frameId);
    if (!frame || frame.closing !== null || frame.pageId !== owner.pageId) {
      return Promise.reject(createExtensionError("ERR_FRAME_GONE", "The frame is gone."));
    }
    const clientId = `${this.hostInstanceId}:${this.nextMessageBoxId++}`;
    return new Promise((resolve, reject) => {
      const pending: PendingMessageBox = {
        frameId: owner.frameId,
        pageId: owner.pageId,
        reject,
      };
      this.messageBoxes.set(clientId, pending);
      this.bridge
        .confirmHostAction({
          kind: "message",
          clientId,
          origin: {
            kind: "extension",
            extensionId: owner.extensionId,
            extensionName:
              extensionDisplayName(this.records.get(owner.extensionId)?.installed.manifest) ??
              owner.extensionId,
          },
          type: request.type,
          message: request.message,
          detail: request.detail,
          buttons: [...request.buttons],
          defaultId: request.defaultId,
          cancelId: request.cancelId,
        })
        .then(
          (answer) => {
            if (this.messageBoxes.get(clientId) !== pending) return;
            this.messageBoxes.delete(clientId);
            resolve(answer as number);
          },
          (error: unknown) => {
            if (this.messageBoxes.get(clientId) !== pending) return;
            this.messageBoxes.delete(clientId);
            reject(error instanceof Error ? error : new Error(String(error)));
          },
        );
    });
  }

  /**
   * 撤回 frame（指定 `pageId` 时只限该页面）等待回答的消息框，调用以 `ERR_FRAME_GONE` 结束。
   * Withdraws the message boxes of a frame (of one page when `pageId` is given) awaiting answers; the calls fail with
   * `ERR_FRAME_GONE`.
   */
  private dismissMessageBoxes(frameId: string, pageId?: string): void {
    for (const [clientId, pending] of this.messageBoxes) {
      if (pending.frameId !== frameId || (pageId !== undefined && pending.pageId !== pageId))
        continue;
      this.messageBoxes.delete(clientId);
      pending.reject(createExtensionError("ERR_FRAME_GONE", "The frame is gone."));
      this.bridge
        .dismissHostConfirmation(clientId)
        .catch((error: unknown) => console.error("Unable to withdraw a message box.", error));
    }
  }

  /** 图片由独立的预览地址提供。Image contents are served from the preview origin. */
  private previewImage(owner: SessionOwner, request: { src: string; name: string }): Promise<void> {
    const frame = this.frames.get(owner.frameId);
    if (!frame || frame.closing !== null || frame.pageId !== owner.pageId) {
      return Promise.reject(createExtensionError("ERR_FRAME_GONE", "The frame is gone."));
    }
    this.endImagePreview()?.resolve();
    return new Promise((resolve, reject) => {
      this.imagePreview = {
        preview: {
          id: this.nextImagePreviewId++,
          src: request.src,
          name: request.name,
        },
        frameId: owner.frameId,
        pageId: owner.pageId,
        resolve,
        reject,
      };
      this.publish();
    });
  }

  /** 用户关闭了 `id` 的图片预览。The user closed the image preview `id`. */
  public closeImagePreview(id: number): void {
    if (this.imagePreview?.preview.id !== id) return;
    this.endImagePreview()!.resolve();
  }

  /**
   * frame（指定 `pageId` 时只限该页面）关闭时关闭它的图片预览，调用以 `ERR_FRAME_GONE` 结束。
   * Closes the image preview of a closing frame (of one page when `pageId` is given); the call fails with
   * `ERR_FRAME_GONE`.
   */
  private dismissImagePreview(frameId: string, pageId?: string): void {
    const preview = this.imagePreview;
    if (
      !preview ||
      preview.frameId !== frameId ||
      (pageId !== undefined && preview.pageId !== pageId)
    )
      return;
    this.endImagePreview()!.reject(createExtensionError("ERR_FRAME_GONE", "The frame is gone."));
  }

  /** 移除当前图片预览。Removes the current image preview. */
  private endImagePreview(): PendingImagePreview | null {
    const preview = this.imagePreview;
    if (!preview) return null;
    this.imagePreview = null;
    this.publish();
    return preview;
  }

  private showWorkspaceMenu(
    owner: SessionOwner,
    request: WorkspaceMenuRequest,
    signal: AbortSignal,
  ): Promise<string | null> {
    const frame = this.frames.get(owner.frameId);
    if (!frame?.loaded || frame.closing !== null || frame.pageId !== owner.pageId) {
      throw createExtensionError("ERR_FRAME_GONE", "The frame is gone.");
    }
    if (signal.aborted || this.workspaceDialog) return Promise.resolve(null);
    const embeddedAnchor =
      frame.iframe && frame.iframeSlot?.element
        ? iframeMenuAnchor(frame.iframe, frame.iframeSlot.element, request.anchor)
        : null;
    if (frame.embedded && !embeddedAnchor) return Promise.resolve(null);
    this.dismissWorkspaceMenu();
    const { server, project } = this.context.snapshot();
    const id = this.nextWorkspaceMenuId++;
    return new Promise((resolve, reject) => {
      const abort = () => this.closeWorkspaceMenu(id);
      const focusLeftMenu = (event: FocusEvent) => {
        if (event.target instanceof HTMLIFrameElement) abort();
      };
      const pending: PendingWorkspaceMenu = {
        id,
        owner,
        scope: { serverId: server.id, projectId: project?.id ?? null },
        menu: null,
        release: () => {
          signal.removeEventListener("abort", abort);
          if (frame.embedded) {
            window.removeEventListener("blur", abort);
            document.removeEventListener("focusin", focusLeftMenu);
          }
        },
        resolve,
        reject,
      };
      this.workspaceMenu = pending;
      signal.addEventListener("abort", abort, { once: true });
      if (frame.embedded) {
        window.addEventListener("blur", abort);
        document.addEventListener("focusin", focusLeftMenu);
      }
      const position = frame.embedded
        ? Promise.resolve(embeddedAnchor)
        : this.bridge.openExtensionWorkspaceMenu(this.hostInstanceId, {
            id,
            frameId: owner.frameId,
            pageId: owner.pageId,
            anchor: request.anchor,
          });
      void position.then(
        (anchor) => {
          if (this.workspaceMenu !== pending) return;
          if (!anchor) {
            this.closeWorkspaceMenu(id);
            return;
          }
          pending.menu = { id, anchor, items: request.items };
          this.publish();
        },
        (error: unknown) => {
          if (this.workspaceMenu !== pending) return;
          this.workspaceMenu = null;
          pending.release();
          reject(error);
        },
      );
    });
  }

  public closeWorkspaceMenu(
    id: number,
    selection: string | null = null,
    restoreFocus = false,
  ): void {
    const pending = this.workspaceMenu;
    if (pending?.id !== id) return;
    if (
      selection !== null &&
      !pending.menu?.items.some(
        (item) => item.kind === "action" && item.id === selection && !item.disabled,
      )
    )
      return;
    this.workspaceMenu = null;
    pending.release();
    if (pending.menu) this.publish();
    if (this.frames.get(pending.owner.frameId)?.embedded) {
      if (restoreFocus) {
        requestAnimationFrame(() => {
          if (this.workspaceMenu) pending.resolve(selection);
          else
            void Promise.resolve(this.restoreIframeFocus(pending.owner)).then(() =>
              pending.resolve(selection),
            );
        });
      } else pending.resolve(selection);
      return;
    }
    void this.bridge
      .closeExtensionWorkspaceMenu(this.hostInstanceId, id, restoreFocus)
      .then((closed) => pending.resolve(closed ? selection : null), pending.reject);
  }

  private dismissWorkspaceMenu(frameId?: string, pageId?: string): void {
    const pending = this.workspaceMenu;
    if (
      pending &&
      (frameId === undefined || pending.owner.frameId === frameId) &&
      (pageId === undefined || pending.owner.pageId === pageId)
    )
      this.closeWorkspaceMenu(pending.id);
  }

  private async showWorkspaceDialog(
    owner: SessionOwner,
    viewId: string,
    params: JsonValue,
    signal: AbortSignal,
  ): Promise<JsonValue> {
    const source = this.frames.get(owner.frameId);
    if (!source?.loaded || !source.shown || source.closing || source.pageId !== owner.pageId)
      throw createExtensionError(
        "ERR_FRAME_GONE",
        "The view that opened the dialog is unavailable.",
      );
    const view = this.records
      .get(source.instanceId)
      ?.activeInstalled.manifest?.contributes?.mainViews?.find((entry) => entry.id === viewId);
    if (!view) throw createExtensionError("ERR_INVALID_ARGUMENT", "Unknown workspace dialog view.");
    if (signal.aborted) return null;
    this.dismissWorkspaceMenu();
    while (this.workspaceDialog) {
      const previous = this.workspaceDialog;
      void this.finishWorkspaceDialog(previous, null, false);
      await previous.result.promise;
      if (signal.aborted) return null;
    }
    if (!source.shown || source.closing || source.pageId !== owner.pageId)
      throw createExtensionError(
        "ERR_FRAME_GONE",
        "The view that opened the dialog is unavailable.",
      );
    const { server, project } = this.context.snapshot();
    const abort = () => void this.finishWorkspaceDialog(pending, null, false);
    const pending: PendingWorkspaceDialog = {
      owner,
      scope: { serverId: server.id, projectId: project?.id ?? null },
      frame: null,
      focused: false,
      closing: false,
      result: Promise.withResolvers(),
      release: () => signal.removeEventListener("abort", abort),
    };
    this.workspaceDialog = pending;
    signal.addEventListener("abort", abort, { once: true });
    try {
      const frame = await this.createFrame({
        extensionId: source.instanceId,
        kind: "workspaceDialog",
        viewId: extensionViewId(source.instanceId, view.id),
        entry: view.entry,
        params,
      });
      if (pending.closing || this.workspaceDialog !== pending) {
        await this.closeFrame(frame, "frame-unloaded", true);
        return null;
      }
      pending.frame = frame;
      await frame.handshake.promise;
      if (this.workspaceDialog === pending && !pending.closing) await this.loadView(frame);
      if (this.workspaceDialog === pending && !frame.loaded)
        throw createExtensionError("ERR_UNAVAILABLE", "The workspace dialog did not load.");
      if (this.workspaceDialog === pending) this.publish();
    } catch (error) {
      if (
        !pending.failure &&
        (signal.aborted || pending.closing || this.workspaceDialog !== pending)
      )
        return null;
      await this.finishWorkspaceDialog(pending, null, true);
      throw error;
    }
    const result = await pending.result.promise;
    if (pending.failure) throw createExtensionError(pending.failure.code, pending.failure.message);
    return result;
  }

  private closeWorkspaceDialog(owner: SessionOwner, result: JsonValue): void {
    const pending = this.workspaceDialog;
    if (pending?.frame?.frameId !== owner.frameId || pending.frame.pageId !== owner.pageId)
      throw createExtensionError("ERR_FRAME_GONE", "The workspace dialog is gone.");
    void this.finishWorkspaceDialog(pending, result, true);
  }

  public dismissWorkspaceDialog(frameId?: string, pageId?: string): void {
    const pending = this.workspaceDialog;
    if (!pending) return;
    const matches = (id: string, page: string | null) =>
      frameId === id && (pageId === undefined || pageId === page);
    if (
      frameId === undefined ||
      matches(pending.owner.frameId, pending.owner.pageId) ||
      (pending.frame && matches(pending.frame.frameId, pending.frame.pageId))
    )
      void this.finishWorkspaceDialog(pending, null, false);
  }

  private async finishWorkspaceDialog(
    pending: PendingWorkspaceDialog,
    result: JsonValue,
    restoreFocus: boolean,
  ): Promise<void> {
    if (this.workspaceDialog !== pending || pending.closing) return;
    pending.closing = true;
    pending.release();
    try {
      // 保留挂载点直到 onUnload 和端口清理结束。Keep the mount until onUnload and port cleanup finish.
      if (pending.frame)
        await this.closeFrame(pending.frame, "frame-unloaded", true).catch((error: unknown) => {
          console.error("Could not release a workspace dialog.", error);
        });
      this.workspaceDialog = null;
      this.publish();
      const source = this.frames.get(pending.owner.frameId);
      if (
        restoreFocus &&
        !this.workspaceDialog &&
        source?.shown &&
        !source.closing &&
        source.pageId === pending.owner.pageId
      )
        if (source.embedded) {
          if (source.iframe?.closest("[inert]")) this.iframeFocusAfterModal = pending.owner;
          else await this.restoreIframeFocus(pending.owner);
        } else await this.bridge.focusExtensionFrame(this.hostInstanceId, source.frameId);
    } catch (error) {
      console.error("Could not close a workspace dialog.", error);
    } finally {
      pending.result.resolve(result);
    }
  }

  private setUnsaved(frameId: string, unsaved: boolean): void {
    if (this.unsavedFrames.has(frameId) === unsaved) return;
    const frame = this.frames.get(frameId);
    if (unsaved) {
      this.unsavedFrames.add(frameId);
      if (frame?.tabId) this.pinIfCurrent(frame.tabId);
    } else this.unsavedFrames.delete(frameId);
    this.publish();
    if (!unsaved) {
      if (frame?.releaseWhenClean) {
        this.fileViewerFiles.delete(frame.instanceKey);
        void this.closeFrame(frame, "frame-unloaded", true);
      }
      const record = frame ? this.records.get(frame.instanceId) : undefined;
      const hasUnsavedFrame = frame
        ? [...this.frames.values()].some(
            (candidate) =>
              candidate.instanceId === frame.instanceId &&
              this.unsavedFrames.has(candidate.frameId),
          )
        : false;
      if (
        record?.activeInstalled.source === "server" &&
        record.activeInstalled.releaseHash !== record.installed.releaseHash &&
        !hasUnsavedFrame
      ) {
        void this.refreshList().catch((error: unknown) =>
          console.error("Unable to apply the pending Server extension release.", error),
        );
      }
    }
  }

  private setSaveStatus(frameId: string, status: DocumentSaveStatus | null): void {
    if ((this.saveStatuses.get(frameId) ?? null) === status) return;
    if (status === null) this.saveStatuses.delete(frameId);
    else this.saveStatuses.set(frameId, status);
    this.publish();
  }

  private setFileHeaderItems(frameId: string, items: readonly FileHeaderItem[]): void {
    if (items.length === 0 && !this.fileHeaderItems.has(frameId)) return;
    if (items.length === 0) this.fileHeaderItems.delete(frameId);
    else this.fileHeaderItems.set(frameId, items);
    this.publish();
  }

  private readonly onBeforeUnload = (event: BeforeUnloadEvent) => {
    // 主进程在 will-prevent-unload 中由用户确认。The main process asks the user in will-prevent-unload.
    if (this.hasUnsavedChanges()) event.preventDefault();
  };

  private async openFile(
    extensionId: string,
    uri: string,
    options: OpenFileOptions,
    checkCaller: () => void | Promise<void>,
  ): Promise<void> {
    const location = parseCloudUri(uri);
    if (location.path === "" || !sameWorkspaceTabScope(this.currentProjectScope(), location)) {
      throw createExtensionError(
        "ERR_INVALID_URI",
        `${uri} is not a file of the current Project on the current Server.`,
      );
    }
    const key = this.context.connectionKey;
    const expectedScope = this.tabs.getSnapshot().scope;
    if (!sameWorkspaceTabScope(expectedScope, location))
      throw createExtensionError("ERR_UNAVAILABLE", "The tab group for this file is unavailable.");
    await this.tabs.whenLoaded();
    await checkCaller();
    const { group, scope } = this.tabs.getSnapshot();
    const currentCaller =
      this.context.connectionKey === key &&
      sameWorkspaceTabScope(this.currentProjectScope(), location);
    if (!group || scope !== expectedScope || !currentCaller)
      throw createExtensionError(
        "ERR_UNAVAILABLE",
        `The tab group for this file is unavailable (${extensionId}).`,
      );
    const diffScope = options.diffScope ?? null;
    const hash = new URL(uri).hash;
    const target =
      hash && !diffScope
        ? {
            uri: formatCloudUri(location),
            extensionId,
            fragment: decodeURIComponent(hash.slice(1)),
          }
        : undefined;
    this.pendingFileFragment = target;
    this.tabs.openFile(
      { directoryId: location.directoryId, path: location.path, diffScope },
      {
        preview: options.preview ?? false,
        replaceDiffView: diffScope !== null || !!target,
      },
    );
    if (target !== this.snapshot.pendingFileFragment) this.publish();
    // 已显示的查看器不会再次挂载。An already visible viewer will not acquire the view again.
    if (target && this.pendingFileFragment === target) {
      for (const [instanceKey, hold] of this.instanceHolds) {
        if (this.fileViewerFiles.get(instanceKey)?.uri !== target.uri) continue;
        await this.showView(instanceKey, hold.viewId);
        break;
      }
    }
  }

  private currentProjectScope(): TabGroupScope | null {
    const { project, server } = this.context.snapshot();
    return project ? { serverId: server.id, projectId: project.id } : null;
  }

  /** 已完成握手的页面被新文档替换。A connected page was replaced by a new document. */
  private async pageReplaced(frame: HostFrame, pageId: string): Promise<void> {
    if (frame.pageId !== pageId) return;
    this.dismissWorkspaceDialog(frame.frameId, pageId);
    if (frame.closing) return;
    frame.pageId = null;
    this.clearFloatingChatOwner(frame.frameId, pageId);
    frame.loaded = false;
    if (frame.tabToolbarItems?.length) {
      delete frame.tabToolbarItems;
      this.publish();
    }
    this.dismissMessageBoxes(frame.frameId, pageId);
    this.dismissImagePreview(frame.frameId, pageId);
    this.dismissWorkspaceMenu(frame.frameId, pageId);
    this.setUnsaved(frame.frameId, false);
    this.setSaveStatus(frame.frameId, null);
    this.setFileHeaderItems(frame.frameId, []);
    await this.cleanupWorkbench("execution.closePage", frame.frameId, pageId);
    this.sendToWorkbench("disconnect", frame.frameId, pageId);
    if (frame.kind === "background") {
      await this.fail(frame.extensionId, {
        code: "BACKGROUND_RELOADED",
        message: "The background page was reloaded.",
      });
      return;
    }
    this.startHandshakeTimer(frame);
  }

  private sendToWorkbench(method: string, ...args: unknown[]): void {
    void this.cleanupWorkbench(method, ...args);
  }

  private async clearExitedHost(restarting: boolean): Promise<void> {
    for (const record of this.records.values()) {
      record.activation?.abort();
      if (
        record.status === "active" ||
        record.status === "activating" ||
        record.status === "deactivating"
      ) {
        this.unregister(record);
        record.status = "inactive";
        record.storageUri = null;
      }
    }
    await Promise.all(
      [...this.frames.values()].map((frame) => this.closeFrame(frame, "deactivated", false)),
    );
    this.cloudGrants.clear();
    if (!restarting) this.safeMode = (await this.bridge.getRuntimeState()).extensionSafeMode;
    this.publish();
  }

  private async cleanupWorkbench(method: string, ...args: unknown[]): Promise<void> {
    if (!this.workbench.attached) return;
    try {
      await this.workbench.request(method, ...args);
    } catch (error) {
      if (this.workbench.attached) console.warn(`Extension host ${method}`, error);
    }
  }

  /* ---------- 状态 State ---------- */

  private async refreshList(): Promise<void> {
    const list = await this.bridge.listExtensions();
    const ids = new Set(list.map((item) => item.instanceId ?? item.id));
    for (const id of this.records.keys()) {
      if (ids.has(id)) continue;
      await this.deactivate(id);
      this.records.delete(id);
    }
    for (const installed of list) {
      const instanceId = installed.instanceId ?? installed.id;
      const record = this.records.get(instanceId);
      const fixedStatus: ExtensionRuntimeStatus | null =
        installed.validation === "invalid"
          ? "invalid"
          : installed.validation === "incompatible"
            ? "incompatible"
            : null;
      if (!record) {
        this.records.set(instanceId, {
          installed,
          activeInstalled: installed,
          status: fixedStatus ?? "inactive",
          error: null,
          blocked: [],
          activation: null,
          storageUri: null,
          registered: false,
        });
        continue;
      }
      const releaseChanged =
        record.activeInstalled.source === "server" &&
        installed.source === "server" &&
        record.activeInstalled.releaseHash !== installed.releaseHash;
      const hasUnsavedFrame = [...this.frames.values()].some(
        (frame) => frame.instanceId === instanceId && this.unsavedFrames.has(frame.frameId),
      );
      const releaseDeferred = releaseChanged && hasUnsavedFrame;
      if (
        !releaseDeferred &&
        (fixedStatus !== null || releaseChanged) &&
        (record.status === "active" || record.status === "activating")
      ) {
        await this.deactivate(instanceId);
      }
      record.installed = installed;
      if (!releaseDeferred) record.activeInstalled = installed;
      if (fixedStatus !== null && !releaseDeferred) record.status = fixedStatus;
      else if (record.status === "invalid" || record.status === "incompatible")
        record.status = "inactive";
      const serverAvailable = installed.source !== "server" || installed.serverAvailable !== false;
      this.sendToWorkbench(
        "setExtensionAvailability",
        instanceId,
        installed.releaseHash ?? null,
        serverAvailable,
      );
      if (!serverAvailable) this.unregister(record);
      if (
        releaseChanged &&
        !hasUnsavedFrame &&
        installed.enabled &&
        fixedStatus === null &&
        serverAvailable
      ) {
        await this.activate(instanceId);
      } else if (serverAvailable && record.status === "active" && !record.registered) {
        this.registry.registerExtension(instanceId, extensionRegistration(record.activeInstalled));
        record.registered = true;
      }
    }
    this.publish();
  }

  private brokerExtension(extensionId: string): BrokerExtension | null {
    const record = this.records.get(extensionId);
    if (!record || !record.activeInstalled.manifest || record.storageUri === null) return null;
    if (
      record.status !== "active" &&
      record.status !== "activating" &&
      record.status !== "deactivating"
    )
      return null;
    return {
      manifest: record.activeInstalled.manifest,
      permissions: record.activeInstalled.grantedPermissions,
      hostPermissions: parseHostPermissions(record.activeInstalled.grantedHostPermissions),
      storageUri: record.storageUri,
      origin: record.activeInstalled.origin ?? null,
      releaseHash: record.installed.releaseHash ?? null,
      serverAvailable:
        record.installed.source !== "server" || (record.installed.serverAvailable ?? true),
    };
  }

  private settingsView(viewId: string): WorkspaceView | undefined {
    const extensionId = settingsExtensionId(viewId);
    if (extensionId === null) return undefined;
    const record = this.records.get(extensionId);
    const installed = record?.activeInstalled;
    if (record?.installed.source === "server" && record.installed.serverAvailable === false)
      return undefined;
    const entry = installed?.manifest?.contributes?.settings?.entry;
    if (!installed?.manifest || !entry) return undefined;
    return {
      id: viewId,
      location: "main",
      title: "Settings",
      icon: { kind: "lucide", name: "Settings" },
      extensionId,
      extensionName: extensionDisplayName(installed.manifest) ?? installed.id,
      entry,
      retainContextWhenHidden: false,
      failure: null,
      priority: "default",
    };
  }

  private workspaceState() {
    const layout = this.layout.getSnapshot();
    const active = activeTabOf(this.tabs.getSnapshot().group);
    return {
      sidebarVisible: layout.sidebarVisible,
      activeSidebarViewId: layout.activeSidebarViewId,
      activeMainViewId: layout.fullWorkspaceViewId ?? (active && activeViewIdOf(active)) ?? null,
    };
  }

  private publish(): void {
    this.resumeFloatingChatOwner();
    const dialog = this.workspaceDialog?.frame;
    this.snapshot = {
      started: this.started,
      safeMode: this.safeMode,
      serverSyncError: this.serverSyncError,
      recoveryNotices: this.recoveryNotices,
      instanceErrors: Object.fromEntries(
        [...this.instanceErrors].map(([key, error]) => [key, error.failure]),
      ),
      unsavedSourceTabIds: [...this.unsavedSources.keys()],
      pendingFileFragment: this.pendingFileFragment,
      unsavedInstanceKeys: [...this.unsavedFrames].flatMap((frameId) => {
        const frame = this.frames.get(frameId);
        return frame && !frame.closing ? [frame.instanceKey] : [];
      }),
      saveStatuses: Object.fromEntries(
        [...this.saveStatuses].flatMap(([frameId, status]) => {
          const frame = this.frames.get(frameId);
          return frame && !frame.closing ? [[frame.instanceKey, status]] : [];
        }),
      ),
      tabToolbarItems: Object.fromEntries(
        [...this.instanceFrames.values()].flatMap((frame) =>
          frame.loaded && !frame.closing && frame.tabToolbarItems?.length
            ? [[frame.instanceKey, frame.tabToolbarItems]]
            : [],
        ),
      ),
      fileHeaderItems: Object.fromEntries(
        [...this.fileHeaderItems].flatMap(([frameId, items]) => {
          const frame = this.frames.get(frameId);
          return frame && !frame.closing ? [[frame.instanceKey, items]] : [];
        }),
      ),
      imagePreview: this.imagePreview?.preview ?? null,
      workspaceMenu: this.workspaceMenu?.menu ?? null,
      workspaceDialog: dialog?.loaded
        ? { frameId: dialog.frameId, snapshot: dialog.snapshot }
        : null,
      ...(dialog?.dialogTitle
        ? {
            iframeDialog: { frameId: dialog.frameId, title: dialog.dialogTitle },
          }
        : {}),
      floatingChat: this.showingFullWorkspace
        ? (this.fullViewFloatingChat?.chat ?? null)
        : this.floatingChat,
      floatingChatButton: this.windowFloatingChatButton(),
      extensions: [...this.records.values()]
        .sort((left, right) =>
          (left.installed.instanceId ?? left.installed.id).localeCompare(
            right.installed.instanceId ?? right.installed.id,
          ),
        )
        .map((record) => {
          const instanceId = record.installed.instanceId ?? record.installed.id;
          const frames = [...this.frames.values()].filter(
            (frame) => frame.instanceId === instanceId && frame.closing === null,
          );
          return {
            id: instanceId,
            instanceId,
            extensionId: record.installed.id,
            installed: record.installed,
            pendingUpdate: frames.some(
              (frame) =>
                this.unsavedFrames.has(frame.frameId) &&
                frame.releaseHash !== (record.installed.releaseHash ?? null),
            ),
            status: record.status,
            error: record.error,
            blockedRequests: record.blocked,
            frames: frames.map((frame) => ({
              frameId: frame.frameId,
              instanceKey: frame.instanceKey,
              extensionId: frame.manifestId,
              instanceId: frame.instanceId,
              kind: frame.kind,
              viewId: frame.viewId,
              status: frame.pageId === null ? "loading" : "ready",
              snapshot: frame.snapshot,
            })),
          };
        }),
    };
    for (const listener of this.listeners) listener();
  }
}

function localViewId(viewId: string): string {
  return settingsExtensionId(viewId) !== null ? "settings" : viewId.slice(viewId.indexOf(":") + 1);
}

function builtInView(
  id: string,
  location: "sidebar" | "main",
  title: string,
  icon: string,
): WorkspaceView {
  if (!isBuiltInViewId(id)) throw new Error(`${id} is not a built-in view id.`);
  return {
    id,
    location,
    title,
    icon: { kind: "lucide", name: icon },
    extensionId: null,
    extensionName: null,
    entry: null,
    retainContextWhenHidden: false,
    failure: null,
    priority: "default",
  };
}
