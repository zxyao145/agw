import { apiGet, apiPost, apiRequest, apiStream } from "@agw/api";
import type { ChatHttpClient } from "@agw/chat-runtime";
import {
  type ChatEvent,
  type ChatEventFilter,
  snapshotChatEvent,
  validateChatEventFilter,
} from "@agw/execution-core";
import { getProjectDirectories } from "@agw/projects-core";
import {
  isWorkspaceJsonValue,
  MAX_EXTENSION_PARAMS_BYTES,
  workspaceOpenOptions,
} from "@agw/extension-sdk/workspace-params";
import type {
  AgwDesktopBridge,
  ExtensionCaller,
  ExtensionIpcResult,
  ExtensionOpenDialogOptions,
  ExtensionSaveDialogOptions,
  JsonValue,
  ServerExtensionOrigin,
} from "../../../../src/shared/contracts";
import {
  type ContextProject,
  type ContextTarget,
  createExtensionError,
  type DocumentSaveStatus,
  type DraftAction,
  type DraftSnapshot,
  type ExtensionFrameKind,
  type ExtensionManifest,
  type ExtensionPermission,
  type FloatingButtonOptions,
  type ExtensionWelcome,
  type ServerRequestOptions,
  type FileHeaderItem,
  type FileHeaderMenuEntry,
  type TabToolbarItem,
  fromExtensionErrorData,
  type HostContext,
  type ModelProviderOption,
  type ModelTextGenerationRequest,
  type OpenFileOptions,
  type PreviewImageType,
  type OpenMainViewOptions,
  type RepositoryChangeMenuRequest,
  RpcEndpoint,
  type RpcPort,
  normalizeFloatingChatContext,
  type ThemeChangedNotification,
  type ThemeInfo,
  type WorkspaceMenuAnchor,
  type WorkspaceMenuItem,
  type WorkspaceMenuRequest,
} from "@agw/extension-sdk";
import {
  type HostPermission,
  matchesHostPermissionHttpUrl,
} from "../../../../src/shared/extension-host-permissions";
import type { A2AService } from "./a2a-service";
import { repositoryRequestBody, repositoryRpcResult, RepositoryStore } from "./repository-store";
import {
  type CloudAccess,
  type CloudFileSystem,
  formatCloudUri,
  parseCloudUri,
} from "./cloud-file-system";
import type {
  DocumentChange,
  DocumentRead,
  DocumentWrite,
  ProjectDocumentStore,
} from "../../../../src/extension-host/project-document-store";
import {
  type ContextService,
  type HostContextBase,
  filterContextForPermissions,
} from "./context-service";
import {
  extensionServerPath,
  isExtensionVersionMismatch,
  toExtensionServerError,
} from "./server-extension-request";
import type { ExecutionService, SessionOwner } from "./execution-service";
import { resolveViewId } from "./workspace-ids";

export const MAX_CHAT_SUBSCRIPTIONS_PER_EXTENSION = 16;

export type HostWorkspaceMenu = WorkspaceMenuRequest & {
  change?: Omit<RepositoryChangeMenuRequest, "anchor"> & { exists: boolean; canReset: boolean };
};
/** `ui.previewImage` 的图片大小上限。The size limit of a `ui.previewImage` image. */
export const MAX_PREVIEW_IMAGE_BYTES = 32 * 1024 * 1024;

/** broker 需要的 extension 当前状态。The extension state the broker needs. */
export type BrokerExtension = {
  manifest: ExtensionManifest;
  permissions: readonly ExtensionPermission[];
  hostPermissions: readonly HostPermission[];
  storageUri: string;
  origin: ServerExtensionOrigin | null;
  releaseHash: string | null;
  serverAvailable: boolean;
};

export type FrameConnectionInfo = {
  sharedDraft?: boolean;
  project?: ContextProject | null;
  instanceId: string;
  extensionId: string;
  origin: ServerExtensionOrigin | null;
  releaseHash: string | null;
  frameId: string;
  pageId: string;
  kind: ExtensionFrameKind;
  viewId: string | null;
  params: unknown;
};

type FrameConnection = FrameConnectionInfo & {
  document?: {
    uri: string;
    epoch: number;
    generation: number;
    visible: boolean;
    controller: AbortController;
  };
  endpoint: RpcEndpoint;
  controllers: Set<AbortController>;
  settingsWrites: Set<Promise<unknown>>;
  /** `chat.observe` 的 subscriptionId 与取消订阅的函数。`chat.observe` subscription ids and their unsubscribe functions. */
  chatSubscriptions: Map<string, () => void>;
  disposeContext: () => void;
  boundContext: HostContextBase;
};

export type HostTheme = { theme: ThemeInfo };

export type BrokerWorkspaceLayout = {
  showSidebarView(id: string): void | Promise<void>;
  toggleSidebarView(id: string): void | Promise<void>;
  setSidebarVisible(visible: boolean): void | Promise<void>;
  openMainView(id: string, params: JsonValue, options: OpenMainViewOptions): void | Promise<void>;
};

/** broker 使用的编码识别与转换，形状与 Desktop bridge 的同名方法相同。The codec the broker uses, shaped like the Desktop bridge methods. */
export type ExtensionTextCodec = Pick<
  AgwDesktopBridge,
  "decodeText" | "encodeText" | "listTextEncodings"
>;

/** 检查后的 `dialog.showMessageBox` 参数。Checked `dialog.showMessageBox` options. */
export type MessageBoxRequest = {
  /** 未指定时为 null。Null when not given. */
  type: "info" | "warning" | "error" | null;
  message: string;
  detail: string | null;
  buttons: readonly string[];
  /** 获得焦点的按钮；未指定时为 null。The focused button; null when not given. */
  defaultId: number | null;
  /** 按 `Esc` 或关闭对话框时返回的下标。The index returned for `Esc` or closing the dialog. */
  cancelId: number;
};

export type ExtensionBridgeBrokerOptions = {
  bridge(): AgwDesktopBridge;
  /** 生产环境中为 Desktop bridge。The Desktop bridge in production. */
  codec(): ExtensionTextCodec;
  hostInstanceId: string;
  context: ContextService;
  layout: BrokerWorkspaceLayout;
  cloud: CloudFileSystem;
  documents?: ProjectDocumentStore;
  draft?(frameId: string, pageId: string, uri: string, action: DraftAction): Promise<DraftSnapshot>;
  execution: ExecutionService;
  a2a: A2AService;
  /** `chat.observe` 订阅的通信入口。The traffic entry point `chat.observe` subscribes to. */
  chat: Pick<ChatHttpClient, "subscribe">;
  extension(extensionId: string): BrokerExtension | null;
  scheduleRequest?(
    owner: string,
    run: (signal: AbortSignal) => unknown,
    signal: AbortSignal,
  ): Promise<unknown>;
  onServerVersionMismatch?(): void;
  theme(): HostTheme;
  isFrameClosing(frameId: string): boolean;
  insertComposerText(text: string): unknown;
  notify(
    extensionId: string,
    notification: { type: "info" | "success" | "error"; message: string },
  ): unknown;
  onPong(frameId: string, pageId: string, sequence: number): void;
  /** 在 Files 中打开当前 Project 的云端文件。Opens a cloud file of the current Project in the Files view. */
  openFile(
    extensionId: string,
    uri: string,
    options: OpenFileOptions,
    checkCaller: () => void,
  ): Promise<void>;
  setUnsavedChanges(frameId: string, pageId: string, unsaved: boolean): unknown;
  /** 文件查看器的文档会话报告保存状态。A file viewer's document session reports its save status. */
  setSaveStatus(frameId: string, pageId: string, status: DocumentSaveStatus | null): unknown;
  /** 文件查看器设置文件标题栏中的条目（已检查）。A file viewer sets its file header items (checked). */
  setTabToolbarItems(frameId: string, pageId: string, items: readonly TabToolbarItem[]): unknown;
  setFileHeaderItems(frameId: string, pageId: string, items: readonly FileHeaderItem[]): unknown;
  /** 打开未批准的地址前由用户确认。Asks the user before opening a URL outside the approved hosts. */
  confirmOpenExternal(extensionId: string, url: string): Promise<boolean>;
  /** 在宿主的确认队列中显示消息框，返回按钮下标。Shows a message box in the host's confirmation queue and returns the button index. */
  showMessageBox(owner: SessionOwner, request: MessageBoxRequest): Promise<number>;
  showWorkspaceMenu(
    owner: SessionOwner,
    request: HostWorkspaceMenu,
    signal: AbortSignal,
  ): Promise<string | null>;
  showWorkspaceDialog(
    owner: SessionOwner,
    view: string,
    params: JsonValue,
    signal: AbortSignal,
  ): Promise<JsonValue>;
  closeWorkspaceDialog(owner: SessionOwner, result: JsonValue): Promise<void>;
  /** 在宿主窗口上显示图片预览，用户关闭时完成。Shows an image preview over the host window; settles when the user closes it. */
  previewImage(owner: SessionOwner, request: ImagePreviewRequest): Promise<void>;
  floatingChat: {
    register(owner: SessionOwner, context: Record<string, string>): unknown;
    setContext(owner: SessionOwner, context: Record<string, string>): unknown;
    open(owner: SessionOwner, context: Record<string, string>): unknown;
    close(owner: SessionOwner): unknown;
    dispose(owner: SessionOwner): unknown;
  };
};

/** 检查后的 `ui.previewImage` 参数。Checked `ui.previewImage` options. */
export type ImagePreviewRequest = {
  data: Uint8Array<ArrayBuffer>;
  type: PreviewImageType;
  name: string;
};

type RequestHandler = (connection: FrameConnection, params: never, signal: AbortSignal) => unknown;

/** broker 写入文件的请求。A file write the broker performs. */
type WriteRequest = {
  uri: string;
  data: Uint8Array;
  overwrite: boolean;
  createParents: boolean;
  expectedSha256?: string;
};

function unwrap<T>(result: ExtensionIpcResult<T>): T {
  if (result.ok) return result.value;
  throw fromExtensionErrorData(result.error);
}

function invalidArgument(message: string): Error {
  return createExtensionError("ERR_INVALID_ARGUMENT", message);
}

export function workspaceViewParams(value: unknown): JsonValue {
  if (
    !isWorkspaceJsonValue(value) ||
    new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_EXTENSION_PARAMS_BYTES
  )
    throw invalidArgument("params must be a JSON value of at most 64 KiB serialized.");
  return value;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const SERVER_BOUND_PERMISSIONS: ReadonlySet<ExtensionPermission> = new Set([
  "project.repositories",
  "context.project",
  "context.agent",
  "execution",
  "models",
  "a2a",
  "chat.composer",
  "chat.observe",
]);

const SAVE_STATUSES: ReadonlySet<unknown> = new Set<DocumentSaveStatus>([
  "saved",
  "unsaved",
  "saving",
  "changed-on-disk",
]);

/**
 * 执行会话的 projectId 与 conversationId 会进入请求路径，只接受 Server 使用的小写 UUID。
 * The projectId and conversationId of an execution session go into request paths, so only the Server's lowercase UUIDs are accepted.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** 检查写入前提（3.5 节）；只有 undefined 表示没有前提。Checks a write precondition (section 3.5); only undefined means none. */
function checkExpectedSha256(expectedSha256: unknown, overwrite: unknown): void {
  if (expectedSha256 === undefined) return;
  if (typeof expectedSha256 !== "string" || !SHA256_PATTERN.test(expectedSha256)) {
    throw invalidArgument("expectedSha256 must be 64 lowercase hexadecimal characters.");
  }
  if (overwrite !== true) {
    throw invalidArgument("expectedSha256 can only be used with overwrite: true.");
  }
}

function isText(value: unknown, minLength: number, maxLength: number): value is string {
  return typeof value === "string" && value.length >= minLength && value.length <= maxLength;
}

function boundedUtf8Text(value: unknown, maxBytes: number, name: string): string {
  if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > maxBytes) {
    throw invalidArgument(`${name} must be a string of at most ${maxBytes} UTF-8 bytes.`);
  }
  return value;
}

function dialogFilters(value: unknown): ExtensionOpenDialogOptions["filters"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw invalidArgument("filters must be an array.");
  return value.map((filter, index) => {
    const fields = objectFields(filter, `filters[${index}]`);
    const { name, extensions } = fields;
    if (typeof name !== "string") throw invalidArgument(`filters[${index}].name must be a string.`);
    if (
      !Array.isArray(extensions) ||
      !extensions.every((extension) => typeof extension === "string")
    ) {
      throw invalidArgument(`filters[${index}].extensions must be an array of strings.`);
    }
    return { name, extensions: [...extensions] };
  });
}

function toOpenDialogOptions(value: unknown): ExtensionOpenDialogOptions {
  const fields = objectFields(value, "options");
  const { title, directory, multiple, filters } = fields;
  if (title !== undefined && typeof title !== "string")
    throw invalidArgument("title must be a string.");
  if (directory !== undefined && typeof directory !== "boolean") {
    throw invalidArgument("directory must be a boolean.");
  }
  if (multiple !== undefined && typeof multiple !== "boolean") {
    throw invalidArgument("multiple must be a boolean.");
  }
  return {
    ...(title === undefined ? {} : { title }),
    ...(directory === undefined ? {} : { directory }),
    ...(multiple === undefined ? {} : { multiple }),
    ...(filters === undefined ? {} : { filters: dialogFilters(filters) }),
  };
}

function toSaveDialogOptions(value: unknown): ExtensionSaveDialogOptions {
  const fields = objectFields(value, "options");
  const { title, defaultName, filters } = fields;
  if (title !== undefined && typeof title !== "string")
    throw invalidArgument("title must be a string.");
  if (defaultName !== undefined && typeof defaultName !== "string") {
    throw invalidArgument("defaultName must be a string.");
  }
  return {
    ...(title === undefined ? {} : { title }),
    ...(defaultName === undefined ? {} : { defaultName }),
    ...(filters === undefined ? {} : { filters: dialogFilters(filters) }),
  };
}

function buttonIndex(value: unknown, buttonCount: number, name: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= buttonCount) {
    throw invalidArgument(`${name} must be the index of a button.`);
  }
  return value;
}

/** 检查 `dialog.showMessageBox` 的参数（9.5 节）。Checks the `dialog.showMessageBox` options (section 9.5). */
export function toMessageBoxRequest(options: unknown): MessageBoxRequest {
  if (typeof options !== "object" || options === null) {
    throw invalidArgument("The message box options must be an object.");
  }
  const { type, message, detail, buttons, defaultId, cancelId } = options as Record<
    string,
    unknown
  >;
  if (type !== undefined && type !== "info" && type !== "warning" && type !== "error") {
    throw invalidArgument('type must be "info", "warning" or "error".');
  }
  if (!isText(message, 1, 500)) throw invalidArgument("message must have 1 to 500 characters.");
  if (detail !== undefined && !isText(detail, 0, 2000)) {
    throw invalidArgument("detail must have at most 2000 characters.");
  }
  if (
    !Array.isArray(buttons) ||
    buttons.length < 1 ||
    buttons.length > 4 ||
    !buttons.every((button) => isText(button, 1, 40))
  ) {
    throw invalidArgument("buttons must have 1 to 4 labels of 1 to 40 characters.");
  }
  return {
    type: type ?? null,
    message,
    detail: detail ?? null,
    buttons: [...(buttons as string[])],
    defaultId: buttonIndex(defaultId, buttons.length, "defaultId"),
    cancelId: buttonIndex(cancelId, buttons.length, "cancelId") ?? buttons.length - 1,
  };
}

const PREVIEW_IMAGE_TYPES: ReadonlySet<unknown> = new Set<PreviewImageType>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/svg+xml",
]);

/** 检查 `ui.previewImage` 的图片。Checks the `ui.previewImage` image. */
function toImagePreviewRequest(image: unknown): ImagePreviewRequest {
  if (typeof image !== "object" || image === null) {
    throw invalidArgument("The image must be an object.");
  }
  const { data, type, name } = image as Record<string, unknown>;
  if (
    !(data instanceof Uint8Array) ||
    !(data.buffer instanceof ArrayBuffer) ||
    data.byteLength < 1 ||
    data.byteLength > MAX_PREVIEW_IMAGE_BYTES
  ) {
    throw invalidArgument("data must be a Uint8Array of 1 byte to 32 MiB.");
  }
  if (!PREVIEW_IMAGE_TYPES.has(type)) {
    throw invalidArgument(`type must be one of ${[...PREVIEW_IMAGE_TYPES].join(", ")}.`);
  }
  if (!isText(name, 1, 255)) throw invalidArgument("name must have 1 to 255 characters.");
  return { data: data as Uint8Array<ArrayBuffer>, type: type as PreviewImageType, name };
}

/** `workspace.setFileHeaderItems` 的数量限制。The count limits of `workspace.setFileHeaderItems`. */
const MAX_FILE_HEADER_ITEMS = 16;
const MAX_FILE_HEADER_MENU_ENTRIES = 100;
const MAX_FILE_HEADER_TOTAL_ENTRIES = 500;

function objectFields(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidArgument(`${path} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function toTabToolbarItems(items: unknown): TabToolbarItem[] {
  if (!Array.isArray(items) || items.length > 16) {
    throw invalidArgument("The Tab Toolbar accepts up to 16 items.");
  }
  const ids = new Set<string>();
  let hasSelection = false;
  return Array.from(items, (raw: unknown, index): TabToolbarItem => {
    const path = `items[${index}]`;
    const { id, icon, tooltip, placement, order, selected, disabled, loading } = objectFields(
      raw,
      path,
    );
    if (!isText(id, 1, 64) || !id.trim() || ids.has(id)) {
      throw invalidArgument(`${path}.id must be unique and have 1 to 64 characters.`);
    }
    ids.add(id);
    if (!isText(icon, 1, 64) || !isText(tooltip, 1, 80) || !tooltip.trim()) {
      throw invalidArgument(`${path} needs a Lucide icon and a tooltip of 1 to 80 characters.`);
    }
    if (placement !== "view" && placement !== "toolbar" && placement !== "menu") {
      throw invalidArgument(`${path}.placement must be view, toolbar or menu.`);
    }
    if (order !== undefined && (typeof order !== "number" || !Number.isSafeInteger(order))) {
      throw invalidArgument(`${path}.order must be a safe integer.`);
    }
    if (selected !== undefined && (placement !== "view" || typeof selected !== "boolean")) {
      throw invalidArgument(`${path}.selected must be a boolean on a view item.`);
    }
    if (selected && hasSelection) throw invalidArgument("Only one view can be selected.");
    if (selected) hasSelection = true;
    if (
      (disabled !== undefined && typeof disabled !== "boolean") ||
      (loading !== undefined && typeof loading !== "boolean")
    ) {
      throw invalidArgument(`${path}.disabled and loading must be booleans.`);
    }
    return {
      id,
      icon,
      tooltip,
      placement,
      ...(order !== undefined && { order }),
      ...(selected !== undefined && { selected }),
      ...(disabled !== undefined && { disabled }),
      ...(loading !== undefined && { loading }),
    };
  });
}

function menuAnchor(rawAnchor: unknown): WorkspaceMenuAnchor {
  const { kind, x, y, width, height } = objectFields(rawAnchor, "menu.anchor");
  if (
    typeof x !== "number" ||
    !Number.isFinite(x) ||
    typeof y !== "number" ||
    !Number.isFinite(y)
  ) {
    throw invalidArgument("The menu anchor must have finite coordinates.");
  }
  let anchor: WorkspaceMenuAnchor;
  if (kind === "point") {
    anchor = { kind, x, y };
  } else if (
    kind === "rect" &&
    typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof height === "number" &&
    Number.isFinite(height) &&
    height > 0
  ) {
    anchor = { kind, x, y, width, height };
  } else {
    throw invalidArgument(
      "The menu anchor must be a point or a rectangle with positive dimensions.",
    );
  }
  return anchor;
}

function toWorkspaceMenuRequest(value: unknown): WorkspaceMenuRequest {
  const { anchor: rawAnchor, items: rawItems } = objectFields(value, "menu");
  const anchor = menuAnchor(rawAnchor);
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 64) {
    throw invalidArgument("A workspace menu must contain 1 to 64 items.");
  }
  const ids = new Set<string>();
  const items = rawItems.map((rawItem: unknown, index): WorkspaceMenuItem => {
    const path = `menu.items[${index}]`;
    const { kind, id, label, icon, disabled, disabledReason, destructive } = objectFields(
      rawItem,
      path,
    );
    if (kind === "separator") return { kind };
    if (kind !== "action" || !isText(id, 1, 64) || !isText(label, 1, 160)) {
      throw invalidArgument(`${path} must be an action with an ID and a label, or a separator.`);
    }
    if (ids.has(id)) throw invalidArgument(`${path}.id is already used in this menu.`);
    if (icon !== undefined && !isText(icon, 1, 64)) {
      throw invalidArgument(`${path}.icon must be a Lucide icon name.`);
    }
    if (disabledReason !== undefined && !isText(disabledReason, 1, 255)) {
      throw invalidArgument(`${path}.disabledReason must contain 1 to 255 characters.`);
    }
    if (
      (disabled !== undefined && typeof disabled !== "boolean") ||
      (destructive !== undefined && typeof destructive !== "boolean")
    ) {
      throw invalidArgument(`${path}.disabled and destructive must be booleans.`);
    }
    ids.add(id);
    return { kind, id, label, icon, disabled, disabledReason, destructive };
  });
  if (ids.size === 0) throw invalidArgument("A workspace menu must include an action.");
  return { anchor, items };
}

/**
 * 检查条目与菜单项共有的字段（id、label、disabled、checked），返回只含这些字段中已提供者的对象；`checked` 不能与
 * `menu` 同时提供。
 * Checks the fields items and menu entries share (id, label, disabled, checked) and returns an object with the given
 * ones only; `checked` is not allowed together with `menu`.
 */
function menuEntryFields(fields: Record<string, unknown>, path: string): FileHeaderMenuEntry {
  const { id, label, disabled, checked, menu } = fields;
  if (!isText(id, 1, 64)) throw invalidArgument(`${path}.id must have 1 to 64 characters.`);
  if (!isText(label, 1, 80)) throw invalidArgument(`${path}.label must have 1 to 80 characters.`);
  if (disabled !== undefined && typeof disabled !== "boolean") {
    throw invalidArgument(`${path}.disabled must be a boolean.`);
  }
  if (checked !== undefined && typeof checked !== "boolean") {
    throw invalidArgument(`${path}.checked must be a boolean.`);
  }
  if (checked !== undefined && menu !== undefined) {
    throw invalidArgument(`${path} cannot have both checked and menu.`);
  }
  return {
    id,
    label,
    ...(disabled === undefined ? {} : { disabled }),
    ...(checked === undefined ? {} : { checked }),
  };
}

/**
 * 检查文件标题栏条目并复制为只含已知字段的对象（文件标题栏条目设计第 1 节）。
 * Checks file header items and copies them into objects with only the known fields (file header items design,
 * section 1).
 */
function toFileHeaderItems(items: unknown): FileHeaderItem[] {
  if (!Array.isArray(items) || items.length > MAX_FILE_HEADER_ITEMS) {
    throw invalidArgument(`items must be an array of at most ${MAX_FILE_HEADER_ITEMS} items.`);
  }
  const itemIds = new Set<string>();
  let entryCount = 0;
  return items.map((item: unknown, index) => {
    const path = `items[${index}]`;
    const fields = objectFields(item, path);
    const shared = menuEntryFields(fields, path);
    if (itemIds.has(shared.id)) {
      throw invalidArgument(`${path}.id "${shared.id}" is used by another item.`);
    }
    itemIds.add(shared.id);
    const { placement, menu } = fields;
    if (placement !== "top" && placement !== "bottom") {
      throw invalidArgument(`${path}.placement must be "top" or "bottom".`);
    }
    const entryIds = new Set<string>();
    // 第 1 层为条目的菜单，第 2 层的菜单项不能再带菜单。Level 1 is the item's menu; level 2 entries hold no menu.
    const toMenu = (value: unknown, menuPath: string, level: 1 | 2): FileHeaderMenuEntry[] => {
      if (
        !Array.isArray(value) ||
        value.length < 1 ||
        value.length > MAX_FILE_HEADER_MENU_ENTRIES
      ) {
        throw invalidArgument(
          `${menuPath} must be an array of 1 to ${MAX_FILE_HEADER_MENU_ENTRIES} entries.`,
        );
      }
      entryCount += value.length;
      if (entryCount > MAX_FILE_HEADER_TOTAL_ENTRIES) {
        throw invalidArgument(
          `The items must have at most ${MAX_FILE_HEADER_TOTAL_ENTRIES} menu entries in total.`,
        );
      }
      return value.map((entry: unknown, entryIndex) => {
        const entryPath = `${menuPath}[${entryIndex}]`;
        const entryFields = objectFields(entry, entryPath);
        const checkedEntry = menuEntryFields(entryFields, entryPath);
        if (entryIds.has(checkedEntry.id)) {
          throw invalidArgument(
            `${entryPath}.id "${checkedEntry.id}" is used by another entry of ${path}.`,
          );
        }
        entryIds.add(checkedEntry.id);
        if (entryFields.menu === undefined) return checkedEntry;
        if (level === 2) {
          throw invalidArgument(`${entryPath}.menu is nested deeper than two levels.`);
        }
        return { ...checkedEntry, menu: toMenu(entryFields.menu, `${entryPath}.menu`, 2) };
      });
    };
    return menu === undefined
      ? { ...shared, placement }
      : { ...shared, placement, menu: toMenu(menu, `${path}.menu`, 1) };
  });
}

function fileKind(uri: string): "local" | "cloud" {
  if (typeof uri === "string" && uri.startsWith("file:")) return "local";
  if (typeof uri === "string" && uri.startsWith("agw-cloud:")) return "cloud";
  throw createExtensionError("ERR_INVALID_URI", `Unsupported URI: ${String(uri)}`);
}

function frameClosing(): Error {
  return createExtensionError("ERR_FRAME_CLOSING", "The frame is closing.");
}

/**
 * extension 收到的 SettingCommand request 与 response 事件不含命令的 `environmentVariables`，其他事件原样返回。
 * SettingCommand request and response events reach extensions without the command's `environmentVariables`; other
 * events are returned unchanged.
 */
function redactChatEventForExtension(event: ChatEvent): ChatEvent {
  if (event.kind === "message" || event.channel !== "execution") return event;
  const [command, ...rest] = event.request.args;
  if (
    event.request.method !== "DispatchCommand" ||
    typeof command !== "object" ||
    command === null ||
    (command as { type?: unknown }).type !== "SettingCommand"
  ) {
    return event;
  }
  const redacted: Record<string, unknown> = { ...command };
  delete redacted.environmentVariables;
  return snapshotChatEvent({ ...event, request: { ...event.request, args: [redacted, ...rest] } });
}

const ENGINE_KINDS: Record<number, ContextTarget["externalAgentKind"]> = {
  0: "maf",
  1: "claudeCode",
  2: "codex",
  3: "pi",
  4: "a2a",
  5: "acp",
};

type AgentDto = {
  id: string;
  name: string;
  displayName?: string | null;
  description?: string | null;
  type?: number;
  externalAgentKind?: number | null;
};

type AgentflowDto = { id: string; name: string; description?: string | null };

type ProjectDto = {
  id: string;
  name: string;
  description?: string | null;
  workspace?: string | null;
  additionalDirectories?: { id: string; path: string; name?: string | null }[] | null;
};

export function toContextTarget(
  type: "agent" | "agentflow",
  value: AgentDto | AgentflowDto,
): ContextTarget {
  const agent = value as AgentDto;
  return {
    type,
    id: value.id,
    name: value.name,
    displayName: type === "agent" ? (agent.displayName ?? null) : null,
    description: value.description ?? null,
    externalAgentKind:
      type === "agent" && agent.type === 1
        ? (ENGINE_KINDS[agent.externalAgentKind ?? -1] ?? null)
        : null,
  };
}

export function toContextProject(serverId: string, project: ProjectDto): ContextProject {
  return {
    id: project.id,
    name: project.name,
    description: project.description ?? null,
    directories: getProjectDirectories(project as Parameters<typeof getProjectDirectories>[0]).map(
      (directory) => ({
        directoryId: directory.id,
        label: directory.name,
        uri: formatCloudUri({
          serverId,
          projectId: project.id,
          directoryId: directory.id,
          path: "",
        }),
      }),
    ),
  };
}

/**
 * 宿主中处理 extension 端口的 broker：按权限检查后在宿主完成操作，或交给主进程。
 * The host-side broker for extension ports: checks permissions, then acts in the host or hands off to main.
 */
export class ExtensionBridgeBroker {
  private readonly connections = new Map<string, FrameConnection>();
  private readonly repositories = new RepositoryStore();
  private readonly handlers: Record<string, RequestHandler>;

  public constructor(private readonly options: ExtensionBridgeBrokerOptions) {
    this.handlers = this.createHandlers();
    const { context } = options;
    context.onConnectionChanged(() => this.repositories.reset());
    let previous = context.snapshot();
    context.subscribe((next) => {
      if (next.user?.id !== previous.user?.id || next.server.serverId !== previous.server.serverId)
        this.repositories.reset();
      previous = next;
    });
  }

  /** 接入端口并发送 `welcome`。Attaches a port and sends `welcome`. */
  public connect(info: FrameConnectionInfo, port: MessagePort | RpcPort): void {
    this.disconnect(info.frameId);
    const controllers = new Set<AbortController>();
    const current = this.options.theme();
    const extension = this.requireExtension(info.instanceId);
    const currentContext = structuredClone(this.options.context.snapshot());
    const connection = {
      ...info,
      controllers,
      settingsWrites: new Set(),
      chatSubscriptions: new Map(),
      boundContext: currentContext,
    } as FrameConnection;
    if (!this.serverContextMatches(connection, extension, currentContext)) {
      connection.boundContext = this.redactServerContext(currentContext, info.origin);
    }
    connection.endpoint = new RpcEndpoint(port as unknown as RpcPort, {
      request: (method, params, signal) =>
        this.options.scheduleRequest
          ? this.options.scheduleRequest(
              connection.instanceId,
              (requestSignal) => this.handle(connection, method, params, requestSignal),
              signal,
            )
          : this.handle(connection, method, params, signal),
      pong: (sequence) => this.options.onPong(info.frameId, info.pageId, sequence),
    });
    connection.disposeContext = this.options.context.subscribe(() => {
      this.sendContext(connection);
      this.revokeStaleServerConnection(connection);
    });
    this.connections.set(info.frameId, connection);
    const welcome: ExtensionWelcome = {
      ...(info.sharedDraft && this.options.draft ? { sharedDraft: true } : {}),
      ...(info.kind === "fileViewer" && this.options.documents ? { currentDocument: true } : {}),
      frame: { frameId: info.frameId, kind: info.kind, viewId: info.viewId, params: info.params },
      manifest: extension.manifest,
      context: this.contextFor(connection),
      theme: current.theme,
      themeStyleId: null,
    };
    connection.endpoint.emit("welcome", welcome);
  }

  public isConnected(frameId: string, pageId?: string): boolean {
    const connection = this.connections.get(frameId);
    return connection !== undefined && (pageId === undefined || connection.pageId === pageId);
  }

  public async settleSettingsWrites(frameId: string): Promise<void> {
    const connection = this.connections.get(frameId);
    if (connection?.kind !== "settings") return;
    const results = await Promise.allSettled(connection.settingsWrites);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  /**
   * 关闭端口，中止它进行中的云端文件、A2A、HTTP 请求，并取消它的通信事件订阅。
   * Closes the port, aborts its in-flight requests and cancels its traffic event subscriptions.
   */
  public disconnect(frameId: string, pageId?: string): void {
    const connection = this.connections.get(frameId);
    if (!connection || (pageId !== undefined && connection.pageId !== pageId)) return;
    this.connections.delete(frameId);
    connection.document?.controller.abort(frameClosing());
    this.options.documents?.observe(frameId, null);
    connection.disposeContext();
    for (const unsubscribe of connection.chatSubscriptions.values()) unsubscribe();
    connection.chatSubscriptions.clear();
    for (const controller of connection.controllers) controller.abort(frameClosing());
    connection.endpoint.close("ERR_FRAME_GONE", "The frame is gone.");
  }

  /** 宿主调用 frame 中的钩子或命令。The host calls a hook or command in the frame. */
  public call(frameId: string, method: string, params: unknown): Promise<unknown> {
    const connection = this.connections.get(frameId);
    if (!connection)
      return Promise.reject(createExtensionError("ERR_FRAME_GONE", "The frame is not connected."));
    if (connection.kind === "fileViewer" && this.options.documents) {
      const current = connection.document;
      if (method === "view.onLoad" || method === "view.onShow") {
        const uri = (params as { params?: { file?: { uri?: string } } }).params?.file?.uri;
        if (uri?.startsWith("agw-cloud:")) {
          if (current?.uri !== uri || !current.visible) {
            current?.controller.abort(frameClosing());
            connection.document = {
              uri,
              epoch: this.options.documents.epoch,
              generation: (current?.generation ?? 0) + 1,
              visible: true,
              controller: new AbortController(),
            };
          }
        }
      } else if (method === "view.onHide" && current) {
        current.visible = false;
        current.controller.abort(createExtensionError("ABORT_ERR", "The file viewer is hidden."));
        this.options.documents.observe(frameId, null);
      }
    }
    return connection.endpoint.request(method, params);
  }

  private revision = 0;

  public documentsChanged(event: DocumentChange) {
    if (event.type === "git" || event.type === "offline") return;
    const revision = ++this.revision;
    for (const connection of this.connections.values()) {
      const bound = connection.document;
      if (!bound?.visible) continue;
      const file = parseCloudUri(bound.uri);
      if (
        file.serverId !== event.serverId ||
        file.projectId !== event.projectId ||
        file.directoryId !== event.directoryId ||
        (event.path && file.path !== event.path && !file.path.startsWith(event.path + "/"))
      )
        continue;
      connection.endpoint.emit("documents.changed", { generation: bound.generation, revision });
    }
  }

  public ping(frameId: string, seq: number): void {
    this.connections.get(frameId)?.endpoint.ping(seq);
  }

  public emit(frameId: string, pageId: string | null, name: string, data: unknown): void {
    const connection = this.connections.get(frameId);
    if (!connection || (pageId !== null && connection.pageId !== pageId)) return;
    connection.endpoint.emit(name, data);
  }

  public broadcastTheme(current: HostTheme): void {
    for (const connection of this.connections.values()) {
      const notification: ThemeChangedNotification = {
        theme: current.theme,
        style: { operation: "clear", styleId: null },
      };
      connection.endpoint.emit("theme.changed", notification);
    }
  }

  public deliverExecution(owner: SessionOwner, event: string, data: unknown): void {
    const connection = this.connections.get(owner.frameId);
    if (!connection || !this.serverContextIsCurrent(connection)) return;
    this.emit(owner.frameId, owner.pageId, event, data);
  }

  public revokeStaleServerConnections(): void {
    for (const connection of this.connections.values()) {
      this.revokeStaleServerConnection(connection);
    }
  }

  private revokeStaleServerConnection(connection: FrameConnection): void {
    if (!connection.origin || this.serverContextIsCurrent(connection)) return;
    for (const unsubscribe of connection.chatSubscriptions.values()) unsubscribe();
    connection.chatSubscriptions.clear();
    for (const controller of connection.controllers) {
      controller.abort(
        createExtensionError("ERR_CONNECTION_CHANGED", "The Server extension identity changed."),
      );
    }
  }

  private serverContextMatches(
    connection: FrameConnectionInfo,
    extension: BrokerExtension,
    context: HostContextBase,
  ): boolean {
    if (!connection.origin && !extension.origin) return true;
    return Boolean(
      connection.origin &&
      extension.origin &&
      extension.serverAvailable &&
      connection.origin.serverId === extension.origin.serverId &&
      connection.origin.userId === extension.origin.userId &&
      connection.releaseHash === extension.releaseHash &&
      context.server.serverId === connection.origin.serverId &&
      context.user?.id === connection.origin.userId,
    );
  }

  private serverContextIsCurrent(connection: FrameConnectionInfo): boolean {
    const extension = this.options.extension(connection.instanceId);
    return (
      extension !== null &&
      this.serverContextMatches(connection, extension, this.options.context.snapshot())
    );
  }

  private requireServerContext(connection: FrameConnection): BrokerExtension {
    const extension = this.requireExtension(connection.instanceId);
    if (!connection.origin && !extension.origin) return extension;
    if (extension.origin && !extension.serverAvailable) {
      throw createExtensionError("ERR_EXTENSION_DISABLED", "The Server extension is unavailable.");
    }
    if (!this.serverContextIsCurrent(connection)) {
      throw createExtensionError(
        "ERR_CONNECTION_CHANGED",
        "The Server extension identity changed.",
      );
    }
    return extension;
  }

  private redactServerContext(
    context: HostContextBase,
    origin: ServerExtensionOrigin | null,
  ): HostContextBase {
    return {
      ...context,
      server: {
        id: "",
        name: "",
        kind: "remote",
        serverId: origin?.serverId ?? null,
      },
      user: null,
      project: null,
      conversation: null,
      target: null,
    };
  }

  private contextFor(connection: FrameConnection): HostContext {
    const extension = this.requireExtension(connection.instanceId);
    const current = this.options.context.snapshot();
    let context = connection.boundContext;
    if (this.serverContextIsCurrent(connection)) {
      context = current;
      // 后台页面只接收所属项目的选择信息。Keep selection changes local to the owning project.
      if (connection.project !== undefined) {
        if (current.project?.id === connection.project?.id) connection.project = current.project;
        else
          context = { ...current, project: connection.project, conversation: null, target: null };
      }
    }
    return filterContextForPermissions(
      {
        ...context,
        extension: {
          id: extension.manifest.id,
          version: extension.manifest.version,
          manifestVersion: extension.manifest.manifestVersion,
          storageUri: extension.storageUri,
        },
      },
      extension.permissions,
    );
  }

  private sendContext(connection: FrameConnection): void {
    if (!this.options.extension(connection.instanceId)) return;
    connection.endpoint.emit("context.changed", this.contextFor(connection));
  }

  private requireExtension(extensionId: string): BrokerExtension {
    const extension = this.options.extension(extensionId);
    if (!extension)
      throw createExtensionError(
        "ERR_EXTENSION_DISABLED",
        `Extension ${extensionId} is not active.`,
      );
    return extension;
  }

  private caller(connection: FrameConnection): ExtensionCaller {
    return {
      hostInstanceId: this.options.hostInstanceId,
      instanceId: connection.instanceId,
      extensionId: connection.extensionId,
      frameId: connection.frameId,
      pageId: connection.pageId,
    };
  }

  private owner(connection: FrameConnection): SessionOwner {
    return {
      extensionId: connection.instanceId,
      frameId: connection.frameId,
      pageId: connection.pageId,
    };
  }

  private requirePermission(
    connection: FrameConnection,
    permission: ExtensionPermission,
  ): BrokerExtension {
    const extension = this.requireExtension(connection.instanceId);
    if (!extension.permissions.includes(permission)) {
      throw createExtensionError(
        "ERR_PERMISSION_DENIED",
        `This call requires the ${permission} permission.`,
      );
    }
    if (SERVER_BOUND_PERMISSIONS.has(permission)) this.requireServerContext(connection);
    return extension;
  }

  /** 该 extension 全部连接上的通信事件订阅数。The extension's traffic event subscriptions across all its connections. */
  private chatSubscriptionCount(extensionId: string): number {
    let count = 0;
    for (const connection of this.connections.values()) {
      if (connection.instanceId === extensionId) count += connection.chatSubscriptions.size;
    }
    return count;
  }

  private cloudAccess(connection: FrameConnection): CloudAccess {
    const extension = this.requireExtension(connection.instanceId);
    if (extension.origin) this.requireServerContext(connection);
    return {
      kind: "extension",
      extensionId: connection.instanceId,
      permissions: extension.permissions,
    };
  }

  /** 为一次性请求登记 AbortController，frame 关闭或页面替换时中止。Tracks a one-shot request for frame closing. */
  private async tracked<T>(
    connection: FrameConnection,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const forward = () => controller.abort(signal.reason);
    signal.addEventListener("abort", forward, { once: true });
    connection.controllers.add(controller);
    try {
      return await operation(controller.signal);
    } finally {
      connection.controllers.delete(controller);
      signal.removeEventListener("abort", forward);
    }
  }

  private async handle(
    connection: FrameConnection,
    method: string,
    params: unknown,
    signal: AbortSignal,
  ) {
    const handler = this.handlers[method];
    if (!handler) throw createExtensionError("ERR_UNKNOWN_METHOD", `Unknown method: ${method}`);
    if (this.connections.get(connection.frameId) !== connection)
      throw createExtensionError("ERR_FRAME_GONE", "The calling page is gone.");
    if (
      connection.kind === "settings" &&
      (method === "fs.writeFile" || method === "fs.writeTextDocument")
    ) {
      if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
      const result = Promise.resolve(handler(connection, (params ?? {}) as never, signal));
      connection.settingsWrites.add(result);
      try {
        return await result;
      } finally {
        connection.settingsWrites.delete(result);
      }
    }
    return handler(connection, (params ?? {}) as never, signal);
  }

  private createHandlers(): Record<string, RequestHandler> {
    const { bridge, context, layout, cloud, execution, a2a } = this.options;
    const listModels = (connection: FrameConnection, signal: AbortSignal) =>
      this.tracked(connection, signal, (requestSignal) =>
        context.request(async (contextSignal) => {
          const models = (await apiGet("/api/model-providers", {
            signal: contextSignal,
          })) as unknown as ModelProviderOption[];
          return models.map(({ id, modelName, providerName }) => ({ id, modelName, providerName }));
        }, requestSignal),
      );
    // bridge 按需取得：只有已连接的 frame 才会调用，普通浏览器中没有 frame。
    // The bridge is resolved on use: only connected frames call it, and a browser has none.
    const local = <T>(
      connection: FrameConnection,
      operation: (caller: ExtensionCaller) => Promise<ExtensionIpcResult<T>>,
    ) => operation(this.caller(connection)).then(unwrap);
    // 本地文件交给主进程，云端文件经 CloudFileSystem。Local files go to main, cloud files through CloudFileSystem.
    const readBytes = (
      connection: FrameConnection,
      uri: string,
      signal: AbortSignal,
    ): Promise<Uint8Array> =>
      fileKind(uri) === "local"
        ? local(connection, (caller) =>
            bridge().extensionFileSystem(caller, { operation: "readFile", uri }),
          )
        : this.tracked(connection, signal, (requestSignal) =>
            cloud.readFile(this.cloudAccess(connection), uri, requestSignal),
          );
    const writeBytes = (
      connection: FrameConnection,
      { uri, data, overwrite, createParents, expectedSha256 }: WriteRequest,
      signal: AbortSignal,
    ): Promise<null> => {
      // 没有写入前提时不带这个字段。The field is left out without a precondition.
      const precondition = expectedSha256 === undefined ? {} : { expectedSha256 };
      return fileKind(uri) === "local"
        ? local(connection, (caller) =>
            bridge().extensionFileSystem(caller, {
              operation: "writeFile",
              uri,
              data,
              overwrite,
              createParents,
              ...precondition,
            }),
          )
        : this.tracked(connection, signal, (requestSignal) =>
            cloud.writeFile(
              this.cloudAccess(connection),
              uri,
              data,
              { overwrite, createParents, ...precondition },
              requestSignal,
            ),
          );
    };

    return {
      "log.error": (connection, params: { message: string; stack: string | null }) => {
        console.error(
          `[extension ${connection.instanceId}/${connection.viewId ?? connection.kind}] ${params.message}`,
          params.stack ?? "",
        );
        return null;
      },

      "repositories.watch": (
        connection,
        params: { projectId: string; watchId: string },
        signal,
      ) => {
        this.requirePermission(connection, "project.repositories");
        const { projectId, watchId } = params;
        const project =
          connection.project === undefined ? context.snapshot().project : connection.project;
        if (!projectId || projectId !== project?.id || !isText(watchId, 1, 64))
          throw invalidArgument("Expected the current project and a watch id.");
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(
            (contextSignal) =>
              this.repositories.watch(
                projectId,
                contextSignal,
                (change) => connection.endpoint.emit("repositories.changed", { watchId, change }),
                (streamSignal) =>
                  apiStream("/api/files/repositories/watch", {
                    params: { query: { projectId } },
                    signal: streamSignal,
                  }),
              ),
            requestSignal,
          ),
        );
      },
      "repositories.get": (connection, params: { projectId: string }, signal) => {
        this.requirePermission(connection, "project.repositories");
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(
            (contextSignal) =>
              apiGet("/api/files/repositories", {
                params: { query: { projectId: params.projectId } },
                signal: contextSignal,
              }),
            requestSignal,
          ),
        );
      },
      ...Object.fromEntries(
        (
          [
            "clone",
            "feature",
            "delete-feature",
            "remove-worktree",
            "checkout",
            "set-changes-staged",
            "stage-lines",
            "discard-change",
            "edit-history",
            "edit-reference",
            "commit-changes",
            "commit-changes-with-options",
            "generate-commit-message",
            "switch",
            "restore",
            "fetch",
            "push",
            "create-branch",
            "delete-branch",
            "merge",
            "rebase",
            "cherry-pick",
          ] as const
        ).map((operation) => [
          `repositories.${operation}`,
          ((connection, params: Record<string, unknown>, signal) => {
            this.requirePermission(connection, "project.repositories");
            return this.tracked(connection, signal, (requestSignal) =>
              context.request(async (contextSignal) => {
                try {
                  // 请求体由 Server 按操作校验。The Server validates each operation's body.
                  const result = await apiPost(`/api/files/repositories/${operation}`, {
                    body: repositoryRequestBody(operation, params) as never,
                    signal: contextSignal,
                  });
                  return repositoryRpcResult(operation, result);
                } catch (error) {
                  if (["checkout", "switch", "restore"].includes(operation)) {
                    throw toExtensionServerError(error);
                  }
                  throw error;
                } finally {
                  if (operation !== "generate-commit-message")
                    this.repositories.invalidate(
                      ["set-changes-staged", "stage-lines", "discard-change"].includes(operation),
                      typeof params.projectId === "string" ? params.projectId : undefined,
                    );
                }
              }, requestSignal),
            );
          }) satisfies RequestHandler,
        ]),
      ),
      ...Object.fromEntries(
        (
          [
            "snapshot",
            "tree",
            "changes",
            "blob",
            "branches",
            "log",
            "references",
            "blame",
            "line-diff",
            "commit",
            "commit-diff",
            "compare",
          ] as const
        ).map((operation) => [
          `repositories.${operation}`,
          ((connection, params: Record<string, string | number | boolean>, signal) => {
            this.requirePermission(connection, "project.repositories");
            const { fresh: _fresh, ...query } = params;
            return this.tracked(connection, signal, (requestSignal) =>
              context.request(
                (contextSignal) =>
                  this.repositories.read(operation, params, (sharedSignal) =>
                    apiGet(`/api/files/repositories/${operation}`, {
                      params: { query: query as never },
                      signal: sharedSignal ?? contextSignal,
                    }),
                  ),
                requestSignal,
              ),
            );
          }) satisfies RequestHandler,
        ]),
      ),

      "models.list": (connection, _params, signal) => {
        this.requirePermission(connection, "models");
        return listModels(connection, signal);
      },
      "models.generateText": (connection, params: ModelTextGenerationRequest, signal) => {
        this.requirePermission(connection, "models");
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(async (contextSignal) => {
            const binding = await apiGet("/api/model-providers/{id}", {
              params: { path: { id: params.modelProviderId } },
              signal: contextSignal,
            });
            if (!binding?.model)
              throw createExtensionError("ERR_SERVER", "The selected model is unavailable.");
            const response = await apiPost("/api/model-providers/responses", {
              body: {
                provider_id: binding.providerId,
                model: binding.model.name,
                input: params.userPrompt,
                instructions: params.instructions,
              },
              signal: contextSignal,
            });
            const text = response?.output
              .flatMap((item) => (item.type === "message" ? item.content : []))
              .filter((part) => part.type === "output_text")
              .map((part) => part.text)
              .join("");
            if (!text?.trim())
              throw createExtensionError("ERR_SERVER", "The model returned no text.");
            return text;
          }, requestSignal),
        );
      },
      "repositories.list-commit-message-models": (connection, _params, signal) => {
        this.requirePermission(connection, "project.repositories");
        return listModels(connection, signal);
      },

      "context.listProjects": (connection, _params, signal) => {
        this.requirePermission(connection, "context.project");
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(async (contextSignal) => {
            const projects = (await apiGet("/api/projects", {
              signal: contextSignal,
            })) as ProjectDto[];
            return projects.map((project) =>
              toContextProject(context.snapshot().server.id, project),
            );
          }, requestSignal),
        );
      },
      "context.listTargets": (connection, _params, signal) => {
        this.requirePermission(connection, "context.agent");
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(async (contextSignal) => {
            const [agents, agentflows] = await Promise.all([
              apiGet("/api/agents", { signal: contextSignal }) as Promise<AgentDto[]>,
              apiGet("/api/agentflows", { signal: contextSignal }) as Promise<AgentflowDto[]>,
            ]);
            return [
              ...agents.map((agent) => toContextTarget("agent", agent)),
              ...agentflows.map((agentflow) => toContextTarget("agentflow", agentflow)),
            ];
          }, requestSignal),
        );
      },

      "workspace.showSidebarView": async (connection, params: { id: string }) => {
        await layout.showSidebarView(resolveViewId(connection.instanceId, params.id));
        return null;
      },
      "workspace.toggleSidebarView": async (connection, params: { id: string }) => {
        await layout.toggleSidebarView(resolveViewId(connection.instanceId, params.id));
        return null;
      },
      "workspace.setSidebarVisible": async (_connection, params: { visible: boolean }) => {
        if (typeof params.visible !== "boolean")
          throw invalidArgument("visible must be a boolean.");
        await layout.setSidebarVisible(params.visible);
        return null;
      },
      "workspace.openMainView": async (
        connection,
        params: { id: string; params?: unknown; options?: unknown },
      ) => {
        const options = workspaceOpenOptions("options" in params ? params.options : {}, "view");
        const value = "params" in params ? params.params : {};
        await layout.openMainView(
          resolveViewId(connection.instanceId, params.id),
          workspaceViewParams(value),
          options,
        );
        return null;
      },
      "workspace.openFile": async (connection, params: { uri: string; options?: unknown }) => {
        this.requireServerContext(connection);
        await this.options.openFile(
          connection.instanceId,
          params.uri,
          workspaceOpenOptions("options" in params ? params.options : {}, "file"),
          () => {
            if (
              this.connections.get(connection.frameId) !== connection ||
              this.options.isFrameClosing(connection.frameId)
            )
              throw frameClosing();
            this.requireServerContext(connection);
          },
        );
        return null;
      },
      "workspace.setUnsavedChanges": async (connection, params: { unsaved: boolean }) => {
        if (connection.kind !== "fileViewer") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only file viewers report unsaved changes.",
          );
        }
        if (typeof params.unsaved !== "boolean")
          throw invalidArgument("unsaved must be a boolean.");
        await this.options.setUnsavedChanges(connection.frameId, connection.pageId, params.unsaved);
        return null;
      },
      "workspace.setTabToolbarItems": async (connection, params: unknown) => {
        if (connection.kind !== "mainView" && connection.kind !== "fileViewer") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only main views and file viewers can set Tab Toolbar items.",
          );
        }
        await this.options.setTabToolbarItems(
          connection.frameId,
          connection.pageId,
          toTabToolbarItems(objectFields(params, "params").items),
        );
        return null;
      },
      "workspace.setFileHeaderItems": async (connection, params: { items: unknown }) => {
        if (connection.kind !== "fileViewer") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only file viewers set file header items.",
          );
        }
        await this.options.setFileHeaderItems(
          connection.frameId,
          connection.pageId,
          toFileHeaderItems(params.items),
        );
        return null;
      },
      "documents.suggestFiles": async (
        connection,
        params: { uri: string; query: string },
        signal,
      ) => {
        this.requirePermission(connection, "fs.cloud.read");
        const bound = connection.document;
        const store = this.options.documents;
        if (!store || !bound?.visible || bound.epoch !== store.epoch || params.uri !== bound.uri)
          throw frameClosing();
        if (!isText(params.query, 0, 256)) throw invalidArgument("Invalid file query.");
        return store.suggestFiles(
          this.cloudAccess(connection),
          bound.uri,
          params.query.trim(),
          AbortSignal.any([signal, bound.controller.signal]),
        );
      },
      "documents.draft": async (connection, params: { uri: string; action: DraftAction }) => {
        const bound = connection.document;
        const { draft, documents } = this.options;
        if (
          !connection.sharedDraft ||
          !draft ||
          !documents ||
          !bound ||
          bound.epoch !== documents.epoch ||
          params.uri !== bound.uri
        )
          throw frameClosing();
        const { action } = params;
        const access = this.cloudAccess(connection);
        cloud.checkAccess(access, bound.uri, "read");
        if (action.type !== "read") {
          if (!bound.visible && action.type !== "edit") throw frameClosing();
          cloud.checkAccess(access, bound.uri, "write");
        }
        if (bound.visible) documents.observe(connection.frameId, bound.uri);
        const result = await draft(connection.frameId, connection.pageId, bound.uri, action);
        if (
          connection.document !== bound ||
          bound.epoch !== documents.epoch ||
          this.connections.get(connection.frameId) !== connection
        )
          throw frameClosing();
        cloud.checkAccess(this.cloudAccess(connection), bound.uri, "read");
        return result;
      },
      "documents.readCurrent": async (connection, params: DocumentRead, signal) => {
        const bound = connection.document;
        const store = this.options.documents;
        if (!store || !bound || bound.epoch !== store.epoch || params.uri !== bound.uri)
          throw frameClosing();
        const access = this.cloudAccess(connection);
        cloud.checkAccess(access, bound.uri, "read");
        if (bound.visible) store.observe(connection.frameId, bound.uri);
        const document = await store.read(
          access,
          params,
          AbortSignal.any([signal, bound.controller.signal]),
        );
        bound.controller.signal.throwIfAborted();
        if (
          connection.document !== bound ||
          this.connections.get(connection.frameId) !== connection
        )
          throw frameClosing();
        cloud.checkAccess(this.cloudAccess(connection), bound.uri, "read");
        return document;
      },
      "documents.saveCurrent": async (connection, params: DocumentWrite) => {
        const bound = connection.document;
        const store = this.options.documents;
        if (!store || !bound || bound.epoch !== store.epoch || params.uri !== bound.uri)
          throw frameClosing();
        if (params.expectedSha256 !== null) checkExpectedSha256(params.expectedSha256, true);
        if (params.expectedSha256 === undefined || typeof params.text !== "string")
          throw invalidArgument("Invalid document snapshot.");
        const sha256 = await store.save(this.cloudAccess(connection), params, (hash) =>
          this.emit(connection.frameId, connection.pageId, "documents.unconfirmed", {
            uri: bound.uri,
            sha256: hash,
          }),
        );
        if (
          this.connections.get(connection.frameId) !== connection ||
          connection.document?.uri !== bound.uri
        )
          throw frameClosing();
        cloud.checkAccess(this.cloudAccess(connection), bound.uri, "write");
        return { sha256 };
      },
      "documents.setSaveStatus": async (connection, params: { status: unknown }) => {
        if (connection.kind !== "fileViewer") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only file viewers report a save status.",
          );
        }
        if (params.status !== null && !SAVE_STATUSES.has(params.status))
          throw invalidArgument(`Unknown save status: ${String(params.status)}`);
        await this.options.setSaveStatus(
          connection.frameId,
          connection.pageId,
          params.status as DocumentSaveStatus | null,
        );
        return null;
      },

      "fs.readFile": (connection, params: { uri: string }, signal) =>
        readBytes(connection, params.uri, signal),
      "fs.writeFile": (connection, params: WriteRequest, signal) => {
        checkExpectedSha256(params.expectedSha256, params.overwrite);
        return writeBytes(connection, params, signal);
      },
      // 字节的读写与 fs.readFile、fs.writeFile 相同，编码由主进程的 text-codec 处理（3.3、3.4 节）。
      // Bytes are read and written like fs.readFile and fs.writeFile; the main-process text codec handles encodings.
      "fs.readTextDocument": async (
        connection,
        params: { uri: string; encoding?: string },
        signal,
      ) => {
        const bytes = await readBytes(connection, params.uri, signal);
        return unwrap(await this.options.codec().decodeText(bytes, params.encoding));
      },
      "fs.writeTextDocument": async (
        connection,
        params: {
          uri: string;
          text: string;
          encoding: string;
          bom: boolean;
          eol: "\n" | "\r\n";
          expectedSha256: string | null;
          createParents: boolean;
        },
        signal,
      ) => {
        // 不支持的 URI 在编码之前失败。An unsupported URI fails before encoding.
        fileKind(params.uri);
        const { expectedSha256 } = params;
        if (expectedSha256 === undefined) {
          throw invalidArgument("expectedSha256 must be a string or null.");
        }
        if (expectedSha256 !== null) checkExpectedSha256(expectedSha256, true);
        const encoded = unwrap(
          await this.options.codec().encodeText(params.text, {
            encoding: params.encoding,
            bom: params.bom,
            eol: params.eol,
          }),
        );
        // null 时创建文件，不覆盖已有文件。null creates the file and never overwrites one.
        await writeBytes(
          connection,
          expectedSha256 === null
            ? {
                uri: params.uri,
                data: encoded.bytes,
                overwrite: false,
                createParents: params.createParents,
              }
            : {
                uri: params.uri,
                data: encoded.bytes,
                overwrite: true,
                createParents: params.createParents,
                expectedSha256,
              },
          signal,
        );
        return { sha256: encoded.sha256 };
      },
      "fs.listTextEncodings": () => this.options.codec().listTextEncodings(),
      "fs.readDirectory": (connection, params: { uri: string }, signal) =>
        fileKind(params.uri) === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, { operation: "readDirectory", uri: params.uri }),
            )
          : this.tracked(connection, signal, () =>
              cloud.readDirectory(this.cloudAccess(connection), params.uri),
            ),
      "fs.stat": (connection, params: { uri: string }, signal) =>
        fileKind(params.uri) === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, { operation: "stat", uri: params.uri }),
            )
          : this.tracked(connection, signal, () =>
              cloud.stat(this.cloudAccess(connection), params.uri),
            ),
      "fs.exists": (connection, params: { uri: string }, signal) =>
        fileKind(params.uri) === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, { operation: "exists", uri: params.uri }),
            )
          : this.tracked(connection, signal, () =>
              cloud.exists(this.cloudAccess(connection), params.uri),
            ),
      "fs.createDirectory": (connection, params: { uri: string; recursive: boolean }, signal) =>
        fileKind(params.uri) === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, {
                operation: "createDirectory",
                uri: params.uri,
                recursive: params.recursive,
              }),
            )
          : this.tracked(connection, signal, () =>
              cloud.createDirectory(this.cloudAccess(connection), params.uri, params.recursive),
            ),
      "fs.delete": (connection, params: { uri: string; recursive: boolean }, signal) =>
        fileKind(params.uri) === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, {
                operation: "delete",
                uri: params.uri,
                recursive: params.recursive,
              }),
            )
          : this.tracked(connection, signal, () =>
              cloud.delete(this.cloudAccess(connection), params.uri, params.recursive),
            ),
      "fs.rename": (
        connection,
        params: { from: string; to: string; overwrite: boolean },
        signal,
      ) => {
        const kind = fileKind(params.from);
        if (kind !== fileKind(params.to)) {
          throw createExtensionError(
            "ERR_CROSS_DEVICE",
            "Files can only move within one file system.",
          );
        }
        return kind === "local"
          ? local(connection, (caller) =>
              bridge().extensionFileSystem(caller, {
                operation: "rename",
                from: params.from,
                to: params.to,
                overwrite: params.overwrite,
              }),
            )
          : this.tracked(connection, signal, () =>
              cloud.rename(this.cloudAccess(connection), params.from, params.to, params.overwrite),
            );
      },
      "fs.watch": async (connection, params: { uri: string; recursive: boolean }, signal) => {
        if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
        if (fileKind(params.uri) === "cloud") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only local files can be watched.",
          );
        }
        const watchId = crypto.randomUUID();
        await local(connection, (caller) =>
          bridge().extensionWatch(
            caller,
            { watchId, uri: params.uri, recursive: params.recursive },
            signal,
          ),
        );
        return { watchId };
      },
      "fs.unwatch": (connection, params: { watchId: string }) =>
        local(connection, (caller) => bridge().extensionUnwatch(caller, params.watchId)),

      "dialog.showOpenDialog": (connection, params) =>
        local(connection, (caller) =>
          bridge().showExtensionOpenDialog(caller, toOpenDialogOptions(params)),
        ),
      "dialog.showSaveDialog": (connection, params) =>
        local(connection, (caller) =>
          bridge().showExtensionSaveDialog(caller, toSaveDialogOptions(params)),
        ),
      "dialog.showMessageBox": (connection, params) => {
        if (connection.kind === "background") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only views can show message boxes.",
          );
        }
        return this.options.showMessageBox(this.owner(connection), toMessageBoxRequest(params));
      },
      "shell.revealInFileManager": (connection, params: { uri: string }) => {
        if (fileKind(params.uri) === "cloud") {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only local files can be revealed.",
          );
        }
        return local(connection, (caller) => bridge().revealExtensionPath(caller, params.uri));
      },

      "execution.createSession": (
        connection,
        params: Parameters<ExecutionService["createSession"]>[1],
        signal,
      ) => {
        this.requirePermission(connection, "execution");
        if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
        if (!isUuid(params.projectId)) throw invalidArgument("projectId must be a lowercase UUID.");
        if (params.conversationId !== undefined && !isUuid(params.conversationId)) {
          throw invalidArgument("conversationId must be a lowercase UUID.");
        }
        return execution.createSession(this.owner(connection), params, signal);
      },
      "execution.listen": (connection, params: { sessionId: string }) => {
        this.requirePermission(connection, "execution");
        return execution.listen(this.owner(connection), params.sessionId);
      },
      "execution.send": (
        connection,
        params: { sessionId: string } & Parameters<ExecutionService["send"]>[2],
      ) => {
        this.requirePermission(connection, "execution");
        return execution.send(this.owner(connection), params.sessionId, params);
      },
      "execution.interrupt": (connection, params: { sessionId: string }) => {
        this.requirePermission(connection, "execution");
        return execution.interrupt(this.owner(connection), params.sessionId);
      },
      "execution.respond": (
        connection,
        params: { sessionId: string; response: Parameters<ExecutionService["respond"]>[2] },
      ) => {
        this.requirePermission(connection, "execution");
        return execution.respond(this.owner(connection), params.sessionId, params.response);
      },
      "execution.setPermissionMode": (
        connection,
        params: { sessionId: string; mode: Parameters<ExecutionService["setPermissionMode"]>[2] },
      ) => {
        this.requirePermission(connection, "execution");
        return execution.setPermissionMode(this.owner(connection), params.sessionId, params.mode);
      },
      "execution.dispose": (connection, params: { sessionId: string }) => {
        this.requirePermission(connection, "execution");
        return execution.dispose(this.owner(connection), params.sessionId);
      },

      "a2a.listAgents": (connection, _params, signal) => {
        this.requirePermission(connection, "a2a");
        return this.tracked(connection, signal, (requestSignal) => a2a.listAgents(requestSignal));
      },
      "a2a.getAgentCard": (connection, params: { agentName: string }, signal) => {
        this.requirePermission(connection, "a2a");
        return this.tracked(connection, signal, (requestSignal) =>
          a2a.getAgentCard(params.agentName, requestSignal),
        );
      },
      "a2a.request": (
        connection,
        params: { agentName: string; method: string; params?: unknown },
        signal,
      ) => {
        this.requirePermission(connection, "a2a");
        return this.tracked(connection, signal, (requestSignal) =>
          a2a.request(params.agentName, params.method, params.params, requestSignal),
        );
      },
      "a2a.stream": (
        connection,
        params: { streamId: string; agentName: string; method: string; params?: unknown },
        signal,
      ) => {
        this.requirePermission(connection, "a2a");
        return this.tracked(connection, signal, (requestSignal) =>
          a2a.stream(
            params.agentName,
            params.method,
            params.params,
            (event) => {
              if (this.serverContextIsCurrent(connection)) {
                connection.endpoint.emit("a2a.event", { streamId: params.streamId, event });
              }
            },
            requestSignal,
          ),
        );
      },

      "server.request": (connection, params: ServerRequestOptions & { path: string }, signal) => {
        const extension = this.requireServerContext(connection);
        if (!extension.origin || !extension.releaseHash) {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Server requests are available to Server-managed extensions.",
          );
        }
        const method = typeof params.method === "string" ? params.method.toUpperCase() : "GET";
        const apiMethod =
          method === "GET"
            ? "get"
            : method === "POST"
              ? "post"
              : method === "PUT"
                ? "put"
                : method === "DELETE"
                  ? "delete"
                  : null;
        if (apiMethod === null) {
          throw invalidArgument("method must be GET, POST, PUT or DELETE.");
        }
        if (method === "GET" && params.body !== undefined) {
          throw invalidArgument("GET requests cannot include a body.");
        }
        const query = params.query ?? {};
        if (typeof query !== "object" || query === null || Array.isArray(query)) {
          throw invalidArgument("query must be an object.");
        }
        for (const [key, value] of Object.entries(query)) {
          if (
            !key ||
            !(
              typeof value === "string" ||
              typeof value === "boolean" ||
              (typeof value === "number" && Number.isFinite(value))
            )
          ) {
            throw invalidArgument("query values must be strings, finite numbers or booleans.");
          }
        }
        const path = extensionServerPath(extension.manifest.name, params.path, method);
        const requestHeaders = {
          "X-Agw-Extension-Id": extension.manifest.id,
          "X-Agw-Extension-Release-Hash": extension.releaseHash,
        };
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(async (contextSignal) => {
            try {
              return await apiRequest(
                path as never,
                apiMethod as never,
                {
                  headers: requestHeaders,
                  params: { query },
                  ...(params.body === undefined ? {} : { body: params.body }),
                  signal: contextSignal,
                } as never,
              );
            } catch (error) {
              if (isExtensionVersionMismatch(error)) this.options.onServerVersionMismatch?.();
              throw toExtensionServerError(error);
            }
          }, requestSignal),
        );
      },

      "http.request": async (
        connection,
        params: {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string | Uint8Array;
        },
        signal,
      ) => {
        const extension = this.requireExtension(connection.instanceId);
        if (!matchesHostPermissionHttpUrl(extension.hostPermissions, params.url)) {
          throw createExtensionError(
            "ERR_HOST_NOT_PERMITTED",
            `${params.url} does not match an approved host permission.`,
          );
        }
        const requestId = crypto.randomUUID();
        const cancel = () => void bridge().cancelExtensionHttpRequest(requestId);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          return await local(connection, (caller) =>
            bridge().extensionHttpRequest(caller, { requestId, ...params }),
          );
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      },

      "chat.composer.insertText": async (connection, params: { text: string }) => {
        this.requirePermission(connection, "chat.composer");
        await this.options.insertComposerText(boundedUtf8Text(params.text, 64 * 1024, "text"));
        return null;
      },
      "chat.floating.context": async (connection, params: { context: unknown }) => {
        this.requireActiveFloatingChatView(connection);
        await this.options.floatingChat.setContext(
          this.owner(connection),
          normalizeFloatingChatContext(params.context),
        );
        return null;
      },
      "chat.floating.register": async (connection, params: { context: unknown }) => {
        this.requireActiveFloatingChatView(connection);
        await this.options.floatingChat.register(
          this.owner(connection),
          normalizeFloatingChatContext(params.context),
        );
        return null;
      },
      "chat.floating.open": async (connection, params: { context: unknown }) => {
        this.requireActiveFloatingChatView(connection);
        await this.options.floatingChat.open(
          this.owner(connection),
          normalizeFloatingChatContext(params.context),
        );
        return null;
      },
      "chat.floating.close": async (connection) => {
        this.requireActiveFloatingChatView(connection);
        await this.options.floatingChat.close(this.owner(connection));
        return null;
      },
      "chat.floating.dispose": async (connection) => {
        this.requireFloatingChatView(connection);
        this.requirePermission(connection, "chat.composer");
        // 宿主在标记关闭前已清除注册。The host clears the registration before marking the frame as closing.
        if (this.options.isFrameClosing(connection.frameId)) return null;
        await this.options.floatingChat.dispose(this.owner(connection));
        return null;
      },
      "chat.observe": (connection, params: { subscriptionId: unknown; filter: unknown }) => {
        if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
        this.requirePermission(connection, "chat.observe");
        const { subscriptionId, filter } = params;
        if (!isText(subscriptionId, 1, 64) || connection.chatSubscriptions.has(subscriptionId)) {
          throw invalidArgument("subscriptionId must be an unused string of 1 to 64 characters.");
        }
        const problem = validateChatEventFilter(filter);
        if (problem !== null) throw invalidArgument(problem);
        if (
          this.chatSubscriptionCount(connection.instanceId) >= MAX_CHAT_SUBSCRIPTIONS_PER_EXTENSION
        ) {
          throw createExtensionError(
            "ERR_TOO_MANY_SUBSCRIPTIONS",
            `An extension can hold at most ${MAX_CHAT_SUBSCRIPTIONS_PER_EXTENSION} chat subscriptions.`,
          );
        }
        let active = true;
        let unsubscribe: () => void = () => undefined;
        let disposeContext: () => void = () => undefined;
        const cancel = () => {
          if (!active) return;
          active = false;
          unsubscribe();
          disposeContext();
        };
        unsubscribe = this.options.chat.subscribe(filter as ChatEventFilter, (event, identity) => {
          if (!this.serverContextIsCurrent(connection)) {
            cancel();
            return;
          }
          // 只发送属于当前连接的事件：profile、地址与 token 都相同。
          // Only events of the current connection are sent: the same profile, address and token.
          const current = context.connection;
          if (
            !current ||
            event.scope.serverId !== current.profileId ||
            identity.baseUrl !== current.baseUrl ||
            identity.token !== current.token
          ) {
            return;
          }
          connection.endpoint.emit("chat.event", {
            subscriptionId,
            event: redactChatEventForExtension(event),
          });
        });
        disposeContext = this.options.context.subscribe(() => {
          if (!this.serverContextIsCurrent(connection)) cancel();
        });
        connection.chatSubscriptions.set(subscriptionId, cancel);
        return null;
      },
      "chat.unobserve": (connection, params: { subscriptionId: string }) => {
        connection.chatSubscriptions.get(params.subscriptionId)?.();
        connection.chatSubscriptions.delete(params.subscriptionId);
        return null;
      },

      "ui.notify": async (
        connection,
        params: { type: "info" | "success" | "error"; message: string },
      ) => {
        if (params.type !== "info" && params.type !== "success" && params.type !== "error") {
          throw invalidArgument('type must be "info", "success" or "error".');
        }
        const message = boundedUtf8Text(params.message, 4 * 1024, "message");
        await this.options.notify(connection.instanceId, { type: params.type, message });
        return null;
      },
      "ui.floatingButton.create": (connection, params: FloatingButtonOptions) => {
        this.requirePermission(connection, "ui.floatingButton");
        if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
        return local(connection, (caller) =>
          bridge().createExtensionFloatingButton(caller, params),
        );
      },
      "ui.floatingButton.dispose": (connection, params: { buttonId: number }) =>
        local(connection, (caller) =>
          bridge().disposeExtensionFloatingButton(caller, params.buttonId),
        ),
      "ui.closeFloatingPopup": (connection) =>
        local(connection, (caller) => bridge().closeExtensionFloatingPopup(caller)),
      "ui.openExternal": async (connection, params: { url: string }) => {
        const extension = this.requireExtension(connection.instanceId);
        let protocol: string;
        try {
          protocol = new URL(params.url).protocol;
        } catch {
          throw createExtensionError("ERR_INVALID_URL", `Invalid URL: ${params.url}`);
        }
        if (protocol !== "http:" && protocol !== "https:") {
          throw createExtensionError(
            "ERR_INVALID_URL",
            `Only HTTP(S) URLs can be opened: ${params.url}`,
          );
        }
        // 已批准的域名直接打开，其他地址由用户确认。Approved hosts open directly; other URLs need the user's confirmation.
        if (
          !matchesHostPermissionHttpUrl(extension.hostPermissions, params.url) &&
          !(await this.options.confirmOpenExternal(connection.instanceId, params.url))
        ) {
          throw createExtensionError("ERR_CANCELED", "The user did not open the link.");
        }
        await bridge().openExternal(params.url);
        return null;
      },
      "ui.showRepositoryChangeMenu": (connection, params, signal) => {
        this.requirePermission(connection, "project.repositories");
        const { anchor, projectId, repository, branch, checkout, path, directory } = objectFields(
          params,
          "change menu",
        );
        if (
          connection.kind !== "sidebarView" ||
          !isText(projectId, 1, 64) ||
          projectId !== context.snapshot().project?.id ||
          (connection.project !== undefined && connection.project?.id !== projectId) ||
          !isText(repository, 1, 255) ||
          !isText(branch, 1, 1024) ||
          typeof checkout !== "string" ||
          !isText(path, 1, 4096) ||
          typeof directory !== "boolean"
        )
          throw invalidArgument("Expected a change in the current project's checkout.");
        const position = menuAnchor(anchor);
        const query = { projectId, repository, branch, path, directory };
        return this.tracked(connection, signal, (requestSignal) =>
          context.request(async (contextSignal) => {
            const target = await apiGet("/api/files/repositories/change-target", {
              params: { query },
              signal: contextSignal,
            });
            if (!target || target.checkout !== checkout)
              throw invalidArgument("The checkout changed.");
            await this.options.showWorkspaceMenu(
              this.owner(connection),
              { anchor: position, items: [], change: { ...query, ...target } },
              contextSignal,
            );
            return null;
          }, requestSignal),
        );
      },
      "ui.showWorkspaceMenu": (connection, params, signal) => {
        if (
          connection.kind !== "sidebarView" &&
          connection.kind !== "mainView" &&
          connection.kind !== "fileViewer"
        ) {
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only workspace views can open workspace menus.",
          );
        }
        return this.options.showWorkspaceMenu(
          this.owner(connection),
          toWorkspaceMenuRequest(params),
          signal,
        );
      },
      "ui.showWorkspaceDialog": (connection, value, signal) => {
        if (connection.kind !== "sidebarView" && connection.kind !== "mainView")
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only workspace views can open dialogs.",
          );
        const { view, params } = objectFields(value, "workspace dialog");
        const extension = this.requireExtension(connection.instanceId);
        if (
          typeof view !== "string" ||
          !extension.manifest.contributes?.mainViews?.some((item) => item.id === view) ||
          !isWorkspaceJsonValue(params)
        )
          throw invalidArgument(
            "A workspace dialog requires an extension main view and JSON params.",
          );
        return this.options.showWorkspaceDialog(this.owner(connection), view, params, signal);
      },
      "ui.closeWorkspaceDialog": (connection, result) => {
        if (connection.kind !== "workspaceDialog")
          throw createExtensionError(
            "ERR_UNSUPPORTED_OPERATION",
            "Only a workspace dialog can close itself.",
          );
        return this.options.closeWorkspaceDialog(
          this.owner(connection),
          workspaceViewParams(result),
        );
      },
      "ui.previewImage": (connection, params) => {
        if (connection.kind === "background") {
          throw createExtensionError("ERR_UNSUPPORTED_OPERATION", "Only views can preview images.");
        }
        return this.options.previewImage(this.owner(connection), toImagePreviewRequest(params));
      },
    };
  }

  private requireFloatingChatView(connection: FrameConnection): void {
    if (connection.kind === "background") {
      throw createExtensionError("ERR_UNSUPPORTED_OPERATION", "Only views can open floating Chat.");
    }
  }

  private requireActiveFloatingChatView(connection: FrameConnection): void {
    this.requireFloatingChatView(connection);
    if (this.options.isFrameClosing(connection.frameId)) throw frameClosing();
    this.requirePermission(connection, "chat.composer");
  }
}
