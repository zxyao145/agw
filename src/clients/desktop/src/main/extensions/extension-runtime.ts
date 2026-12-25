import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { type BrowserWindow, dialog, type IpcMainEvent, session, shell } from "electron";

import { DEFAULT_THEME_ID, extensionThemeId } from "../../shared/appearance";
import type {
  CreateExtensionFrameRequest,
  ExtensionFrameMount,
  ExtensionActivation,
  DecodedText,
  EncodedText,
  EncodeTextOptions,
  ExtensionCaller,
  ExtensionEvent,
  ExtensionFileSystemRequest,
  ExtensionFileSystemResult,
  ExtensionFrameLayoutUpdate,
  ExtensionFrameObscureRequest,
  ExtensionFrameSnapshot,
  ExtensionGrants,
  ExtensionHttpRequest,
  ExtensionHttpResult,
  ExtensionInstallPreview,
  ExtensionInstallSource,
  ExtensionOpenDialogOptions,
  ExtensionRecoveryNotice,
  ExtensionSaveDialogOptions,
  ExtensionSettings,
  ExtensionWatchRequest,
  OpenExtensionWorkspaceMenu,
  TextEncodingInfo,
  InstalledExtension,
  SaveExtensionSdkTypesResult,
  ServerExtensionArchive,
  ServerExtensionCatalog,
  ServerExtensionOrigin,
} from "../../shared/contracts";
import {
  desktopApiVersion,
  EXTENSION_SDK_API_VERSION_CURRENT,
} from "../../shared/extension-manifest";
import { type HostPermission, parseHostPermissions } from "../../shared/extension-host-permissions";
import type { MarketplaceSelection } from "../../shared/extension-marketplace";
import type { ExtensionPermission } from "@agw/extension-sdk";
import type { ConfirmationService } from "../confirmation/confirmation-service";
import { permissionApprovalView } from "../confirmation/permission-approval";
import type { DesktopSettingsStore } from "../settings/settings-store";
import {
  type CatalogEntry,
  declaredGrants,
  mergeExtensionCatalogs,
  type SourcedCatalogEntry,
  toInstalledExtension,
} from "./extension-catalog";
import type { FileAccessContext } from "./extension-file-system";
import {
  createExtensionFloatingButtonWindow,
  type ExtensionFloatingButtonWindowOptions,
  type FloatingPopup,
  type FloatingPopupTarget,
  parseFloatingButtonOptions,
} from "./extension-floating-button";
import { ExtensionFrameRegistry } from "./extension-frame-registry";
import { ExtensionHostProcess } from "./extension-host-process";
import { ExtensionHttpClient } from "./extension-http";
import { ExtensionIframeManager } from "./extension-iframe-manager";
import type { ExtensionInstaller, PreparedExtensionInstall } from "./extension-installer";
import { ExtensionMarketplace } from "./extension-marketplace";
import { ExtensionOperationError, toExtensionIpcResult } from "./extension-ipc-result";
import { serviceWorkerRegistrationOutcome } from "./extension-network-rules";
import { ExtensionResourceTracker } from "./extension-resource-tracker";
import type { ServerExtensionPackageStore } from "./server-extension-package-store";
import { extensionInstanceId } from "./extension-instance";
import type { ExtensionProtocolState } from "./extension-protocol";
import { ExtensionRuntimeReset } from "./extension-runtime-reset";
import { ExtensionSafeModeGuard } from "./extension-safe-mode";
import { ExtensionSessionFactory } from "./extension-session";
import { ExtensionStorageDocuments } from "./extension-storage-documents";
import { ExtensionStorageMigration } from "./extension-storage-migration";
import { ExtensionViewManager } from "./extension-view-manager";
import { resolveServerExtensionCatalogEntries } from "./server-extension-catalog-sync";

export type ExtensionRuntimeOptions = {
  userDataDirectory: string;
  appVersion: string;
  sdkDirectory: string;
  /** 随 Desktop 提供的内置 extension 目录，只读。The read-only directory of extensions bundled with Desktop. */
  bundledExtensionsDirectory: string;
  extensionPreloadPath: string;
  iframeHost?: {
    hostOrigin: string;
    containerUrl: string;
    popupPreloadPath: string;
    storagePreloadPath: string;
  };
  floatingButtonPage: ExtensionFloatingButtonWindowOptions;
  settings: DesktopSettingsStore;
  /** 安装与启用的权限批准使用的确认服务。The confirmation service for install and enable approvals. */
  confirmations: ConfirmationService;
  getMainWindow(): BrowserWindow | null;
  onViewAdded?(): void;
  /** extension 设置写入后通知 index.ts 重新读取设置。Tells index.ts to reload settings after an extension settings write. */
  onSettingsChanged(): Promise<void>;
  log(message: string): void;
};

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item) => right.includes(item));
}

type ServerCatalogSyncRequest = {
  origin: ServerExtensionOrigin;
  catalog: ServerExtensionCatalog;
  archives: ServerExtensionArchive[];
  failures?: Array<{ extensionId: string; releaseHash: string; message: string }>;
};

type ResourceWindow = { start: number; count: number };
type ActivePackage = SourcedCatalogEntry & { manifest: NonNullable<CatalogEntry["manifest"]> };
const RESOURCE_REQUESTS_PER_SECOND = 256;
const BLOCKED_REPORTS_PER_SECOND = 8;

/** Electron 主进程中的 extension 运行时。The extension runtime in the Electron main process. */
export class ExtensionRuntime {
  /** 用户安装的 extension 包：`<userData>/extensions/packages/<id>`。User-installed packages. */
  public readonly packagesDirectory: string;
  /** extension 的持久数据：`<userData>/extensions/data/<id>`。Persistent extension data. */
  public readonly dataDirectory: string;
  public readonly safeMode = new ExtensionSafeModeGuard();
  public readonly registry = new ExtensionFrameRegistry();
  public readonly views: ExtensionViewManager;
  public readonly iframes: ExtensionIframeManager | null;
  public readonly storageDocuments: ExtensionStorageDocuments | null;
  public readonly reset: ExtensionRuntimeReset;

  private catalog = new Map<string, SourcedCatalogEntry>();
  private readonly serverInstances = new Map<string, SourcedCatalogEntry>();
  private readonly serverReleases = new Map<string, SourcedCatalogEntry>();
  private readonly serverCatalogRevisions = new Map<string, number>();
  private readonly serverCatalogInstances = new Map<string, Set<string>>();
  private serverSyncDepth = 0;
  private serverCatalogSyncSucceeded = false;
  private extensionSettings: Record<string, ExtensionSettings> = {};
  private recoveryNotices: ExtensionRecoveryNotice[] = [];
  /** 已经批准、尚未提交的安装：installId → 批准绑定的包摘要、版本与权限。Approved installs not yet committed: installId → the bound digest, version and grants. */
  private readonly installApprovals = new Map<
    string,
    { extensionId: string; digest: string; version: string; grants: ExtensionGrants }
  >();
  private readonly floatingButtons = new ExtensionResourceTracker<{
    window: BrowserWindow;
    popup: FloatingPopup | null;
  }>((button) => {
    if (!button.window.isDestroyed()) button.window.destroy();
  });
  private readonly http: ExtensionHttpClient;
  private readonly proxies = new Map<string, number>();
  private readonly activePackages = new Map<string, ActivePackage & { grants: ExtensionGrants }>();
  private readonly instanceOperations = new Map<string, Promise<unknown>>();
  private readonly sessions: ExtensionSessionFactory;
  private readonly storage: ExtensionStorageMigration | null;
  private workbenchSession: Electron.Session | null = null;
  private readonly hostProcess: ExtensionHostProcess;
  private readonly serverPackages: Pick<
    ServerExtensionPackageStore,
    "instanceId" | "has" | "load" | "cache" | "prune"
  >;
  private initialization: Promise<void> | null = null;
  private catalogRefresh: Promise<void> = Promise.resolve();
  private restartCount = 0;
  private readonly resourceWindows = new Map<string, ResourceWindow>();
  private readonly blockedWindows = new Map<string, ResourceWindow>();

  public constructor(private readonly options: ExtensionRuntimeOptions) {
    const extensionsDirectory = join(options.userDataDirectory, "extensions");
    this.packagesDirectory = join(extensionsDirectory, "packages");
    this.dataDirectory = join(extensionsDirectory, "data");
    this.hostProcess = new ExtensionHostProcess(
      join(extensionsDirectory, "previews"),
      (method, args, signal) => this.requestFromUtility(method, args, signal),
      () => {
        void this.recoverUtility().catch((error: unknown) => this.reportUtilityError(error));
      },
    );
    this.serverPackages = {
      instanceId: extensionInstanceId,
      has: (origin, extensionId, releaseHash) =>
        this.hostProcess.request("hasServerPackage", { origin, extensionId, releaseHash }),
      load: (origin, extensionId, releaseHash) =>
        this.hostProcess.request("loadServerPackage", {
          origin,
          release: { id: extensionId, releaseHash },
        }),
      cache: (origin, release, archive) =>
        this.hostProcess.request("cacheServerPackage", { origin, release, archive }),
      prune: (retainedReleaseHashes) =>
        this.hostProcess.request("pruneServerPackages", {
          retainedReleaseHashes: [...retainedReleaseHashes],
        }),
    };
    this.sessions = new ExtensionSessionFactory({
      sdkDirectory: options.sdkDirectory,
      protocolState: (id, releaseHash) => this.protocolState(id, releaseHash),
      grantedPermissions: (id, webContentsId) => this.grantedPermissions(id, webContentsId),
      hostPermissions: (id, webContentsId) => this.hostPermissions(id, webContentsId),
      restrictedRenderer: (id, contentsId) =>
        this.registry.findByWebContents(contentsId)?.instanceId === id &&
        !!this.activePackages.get(id) &&
        desktopApiVersion(this.activePackages.get(id)!.manifest) === 2,
      restrictedRelease: (id) => {
        const entry = this.activePackages.get(id);
        return entry && desktopApiVersion(entry.manifest) === 2
          ? (entry.releaseHash ?? null)
          : undefined;
      },
      storageRequest: (details) => this.storageDocuments?.allowRequest(details),
      storageResponse: (request) => this.storageDocuments?.response(request),
      admitRequest: (id) =>
        this.admitResource(this.resourceWindows, id, RESOURCE_REQUESTS_PER_SECOND),
      onRequestBlocked: (event) => this.reportBlocked(event),
      onServiceWorkerRegistered: (id, scope) => void this.serviceWorkerRegistered(id, scope),
    });
    this.http = new ExtensionHttpClient((id) => this.sessions.httpTransportFor(id));
    const pageOptions = {
      getMainWindow: options.getMainWindow,
      registry: this.registry,
      attachPage: (
        page: import("../../shared/extension-process").ExtensionProcessPage,
        port: Electron.MessagePortMain,
      ) => this.hostProcess.attachPage(page, port),
      emit: (event: ExtensionEvent) => {
        if (event.type === "request-blocked") this.reportBlocked(event);
        else this.emit(event);
      },
      onPageReplaced: (
        frame: import("./extension-frame-registry").RegisteredFrame,
        pageId: string,
      ) => {
        this.hostProcess.emit("dropPage", { frameId: frame.frameId, pageId });
        this.releasePageResources(frame.frameId, pageId);
        this.http.releasePage(frame.frameId, pageId);
        this.floatingButtons.releasePage(frame.frameId, pageId);
      },
    };
    this.iframes = options.iframeHost
      ? new ExtensionIframeManager({
          ...pageOptions,
          ...options.iframeHost,
          log: options.log,
          pauseHeartbeat: (frameId, pageId, paused) =>
            this.hostProcess.emit("pausePageHeartbeat", { frameId, pageId, paused }),
        })
      : null;
    this.storageDocuments = options.iframeHost
      ? new ExtensionStorageDocuments({
          ...options.iframeHost,
          session: (area, id) => {
            if (area === "legacy") return this.sessions.get(id);
            if (!this.workbenchSession)
              throw new Error("The extension workbench session is unavailable.");
            return this.workbenchSession;
          },
        })
      : null;
    this.storage =
      options.iframeHost && this.storageDocuments
        ? new ExtensionStorageMigration(
            join(
              extensionsDirectory,
              "ui-storage",
              createHash("sha256").update(options.iframeHost.hostOrigin).digest("hex"),
            ),
            this.storageDocuments,
          )
        : null;
    this.views = new ExtensionViewManager({
      ...pageOptions,
      onViewAdded: options.onViewAdded,
      sessions: this.sessions,
      preloadPath: options.extensionPreloadPath,
      apiVersion: (id, releaseHash) =>
        desktopApiVersion(
          this.activePackages.get(id)?.manifest ?? this.validEntry(id, releaseHash).manifest,
        ),
      hostPermissions: (id, webContentsId) => this.hostPermissions(id, webContentsId),
    });
    this.reset = new ExtensionRuntimeReset({
      destroyAllFrames: () => {
        this.iframes?.destroyAll();
        this.views.destroyAll();
      },
      releaseAllResources: () => {
        this.http.releaseAll();
        this.floatingButtons.releaseAll();
      },
      closeAllProxies: () => this.releaseUtilityResources(),
      clearActivations: () => this.safeMode.clearActivations(),
      clearHost: () => this.registry.clearHost(),
    });
  }

  public configureWorkbenchSession(workbench: Electron.Session): void {
    if (this.iframes && this.options.iframeHost) {
      this.workbenchSession = workbench;
      this.sessions.configureWorkbench(workbench, this.iframes, this.options.iframeHost.hostOrigin);
    }
  }

  public setSleeping(sleeping: boolean): void {
    if (!sleeping) this.iframes?.revalidatePages();
    this.hostProcess.setSleeping(sleeping);
  }

  /** 启动时先恢复未完成的安装与卸载，再扫描。At startup, recover unfinished installs and uninstalls, then scan. */
  public initialize(): Promise<void> {
    this.initialization ??= this.initializeUtility();
    return this.initialization;
  }

  public async dispose(): Promise<void> {
    // 请求方处理各自的错误，退出时等待最后一次扫描结束。
    // Callers handle their own errors. Wait for the last queued scan before terminating the host.
    let pending: Promise<void>;
    do {
      pending = this.catalogRefresh;
      await Promise.allSettled([this.initialization, pending]);
    } while (pending !== this.catalogRefresh);
    this.hostProcess.dispose();
  }

  public previewPath(url: URL): string | null {
    return this.hostProcess.previewPath(url);
  }

  public decodeText(bytes: Uint8Array, encoding?: string): Promise<DecodedText> {
    return this.hostProcess.request("decodeText", { bytes, encoding });
  }

  public encodeText(text: string, options: EncodeTextOptions): Promise<EncodedText> {
    return this.hostProcess.request("encodeText", { text, options });
  }

  public listTextEncodings(): Promise<TextEncodingInfo[]> {
    return this.hostProcess.request("listTextEncodings", {});
  }

  private async initializeUtility(): Promise<void> {
    const { userDataDirectory, appVersion, bundledExtensionsDirectory } = this.options;
    await this.hostProcess.request("initialize", {
      userDataDirectory,
      appVersion,
      bundledExtensionsDirectory,
    });
    this.recoveryNotices = await this.hostProcess.request("recover", {});
    await this.hostProcess.request("initializeServerPackages", {});
    await this.refresh();
  }

  /* ---------- 管理通道 Management channels ---------- */

  public async attachHost(hostInstanceId: string): Promise<void> {
    const state = this.registry.attachState(hostInstanceId);
    if (state === "unchanged") return;
    if (state === "reset-required") await this.reset.run();
    await this.initialize();
    const window = this.options.getMainWindow();
    if (!window || window.isDestroyed()) throw new Error("The main window is unavailable.");
    this.registry.setHost(hostInstanceId);
    await this.hostProcess.attachWorkbench(window.webContents, hostInstanceId);
  }

  public resume(): void {
    this.restartCount = 0;
    this.safeMode.resume();
  }

  /** 重新加载前清除 CSS 主题，立即恢复 extension 也能使用界面。
   * Clear a CSS theme before reload so controls stay usable even after an immediate Resume. */
  public async resetCssTheme(): Promise<void> {
    const { appearance } = await this.options.settings.load();
    for (const [instanceId, entry] of this.catalog) {
      const selected = entry.themes.find(
        (theme) => extensionThemeId(instanceId, theme.id) === appearance.theme,
      );
      if (selected?.format !== "css") continue;
      await this.options.settings.save({ appearance: { ...appearance, theme: DEFAULT_THEME_ID } });
      await this.options.onSettingsChanged();
      return;
    }
  }

  public async listExtensions(): Promise<InstalledExtension[]> {
    await this.initialize();
    await this.refresh();
    return [...this.catalog.values()].map((entry) =>
      toInstalledExtension(entry, this.extensionSettings[entry.instanceId ?? entry.id]),
    );
  }

  public hasServerExtensionRelease(
    origin: ServerExtensionOrigin,
    extensionId: string,
    releaseHash: string,
  ): Promise<boolean> {
    return this.serverPackages.has(origin, extensionId, releaseHash);
  }

  public async markServerExtensionsUnavailable(hostInstanceId: string): Promise<void> {
    this.registry.assertHost(hostInstanceId);
    for (const [instanceId, entry] of this.serverInstances) {
      if (entry.serverAvailable)
        this.serverInstances.set(instanceId, { ...entry, serverAvailable: false });
    }
    await this.refresh();
  }

  public async syncServerExtensionCatalog(
    hostInstanceId: string,
    request: ServerCatalogSyncRequest,
  ): Promise<boolean> {
    this.serverSyncDepth++;
    let applied: boolean;
    try {
      applied = await this.applyServerExtensionCatalog(hostInstanceId, request);
    } finally {
      this.serverSyncDepth--;
    }
    this.serverCatalogSyncSucceeded ||= applied;
    await this.pruneServerPackages();
    return applied;
  }

  private async applyServerExtensionCatalog(
    hostInstanceId: string,
    request: ServerCatalogSyncRequest,
  ): Promise<boolean> {
    this.registry.assertHost(hostInstanceId);
    if (request.catalog.serverId !== request.origin.serverId) {
      throw new Error("The Server catalog belongs to another Server.");
    }
    if (!Number.isSafeInteger(request.catalog.revision) || request.catalog.revision < 0) {
      throw new Error("The Server catalog revision is invalid.");
    }
    const originKey = JSON.stringify([request.origin.serverId, request.origin.userId]);
    const previousRevision = this.serverCatalogRevisions.get(originKey);
    if (
      previousRevision === request.catalog.revision &&
      request.catalog.extensions.length === 0 &&
      !request.failures?.length
    ) {
      const currentInstances = this.serverCatalogInstances.get(originKey) ?? new Set<string>();
      for (const [instanceId, entry] of this.serverInstances) {
        if (!entry.origin) continue;
        const sameOrigin =
          entry.origin.serverId === request.origin.serverId &&
          entry.origin.userId === request.origin.userId;
        const serverAvailable = sameOrigin && currentInstances.has(instanceId);
        if (entry.serverAvailable !== serverAvailable) {
          this.serverInstances.set(instanceId, { ...entry, serverAvailable });
        }
      }
      await this.refresh();
      return true;
    }

    const resolvedEntries = await resolveServerExtensionCatalogEntries({
      packages: this.serverPackages,
      origin: request.origin,
      catalog: request.catalog,
      archives: request.archives,
      failures: request.failures,
      previousInstances: this.serverInstances,
    });
    const currentInstances = new Set<string>();
    let available = true;
    for (const resolved of resolvedEntries) {
      const key = this.serverReleaseKey(resolved.instanceId, resolved.releaseHash);
      if (resolved.available) {
        this.serverReleases.set(key, resolved.entry);
        currentInstances.add(resolved.instanceId);
      } else available = false;
      this.serverInstances.set(resolved.instanceId, resolved.entry);
    }

    for (const [instanceId, entry] of this.serverInstances) {
      if (
        entry.origin &&
        (!currentInstances.has(instanceId) ||
          entry.origin.serverId !== request.origin.serverId ||
          entry.origin.userId !== request.origin.userId)
      ) {
        this.serverInstances.set(instanceId, { ...entry, serverAvailable: false });
      }
    }
    this.serverCatalogInstances.set(originKey, currentInstances);
    this.serverCatalogRevisions.set(originKey, request.catalog.revision);
    await this.refresh();
    return available;
  }

  public listRecoveryNotices(): ExtensionRecoveryNotice[] {
    return this.recoveryNotices;
  }

  /** 已经安装的版本；只有内置副本时为内置版本。The installed version; the bundled version when only a bundled copy exists. */
  private async installedVersion(extensionId: string): Promise<string | null> {
    await this.refresh();
    return this.catalog.get(extensionId)?.manifest?.version ?? null;
  }

  public marketplace = new ExtensionMarketplace();

  public async prepareMarketplaceInstall(
    selection: MarketplaceSelection,
  ): Promise<ExtensionInstallPreview> {
    await this.initialize();
    const prepared = await this.marketplace.prepare(
      selection,
      this.packagesDirectory,
      (file) => this.hostProcess.request<PreparedExtensionInstall>("prepareFromArchive", { file }),
      (installId) => this.cancelInstall(installId),
    );
    return this.installPreview(prepared);
  }

  public async prepareInstall(source: ExtensionInstallSource): Promise<ExtensionInstallPreview> {
    const window = this.options.getMainWindow();
    const options: Electron.OpenDialogOptions =
      source === "directory"
        ? { title: "Install extension from folder", properties: ["openDirectory"] }
        : {
            title: "Install extension from .zip",
            properties: ["openFile"],
            filters: [{ name: "Extension package", extensions: ["zip"] }],
          };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    const prepared =
      source === "directory"
        ? await this.hostProcess.request<PreparedExtensionInstall>("prepareFromDirectory", {
            source: result.filePaths[0],
          })
        : await this.hostProcess.request<PreparedExtensionInstall>("prepareFromArchive", {
            file: result.filePaths[0],
          });
    return this.installPreview(prepared);
  }

  private installPreview(prepared: PreparedExtensionInstall): ExtensionInstallPreview {
    // 只有内置副本时，确认弹窗显示内置 extension 的版本。With only a bundled copy, the confirmation shows the bundled version.
    const bundled = prepared.manifest ? this.catalog.get(prepared.manifest.id) : undefined;
    const installedVersion =
      prepared.installedVersion ??
      (bundled?.source === "bundled" ? (bundled.manifest?.version ?? null) : null);
    return { canceled: false, ...prepared, installedVersion };
  }

  /**
   * 在确认窗口中批准安装：批准绑定暂存包的摘要、版本与权限集合，批准之前复核摘要。
   * Approves an install in the confirmation window: the approval binds the staged package's digest, version and
   * permission set, and the digest is checked again before approval.
   */
  public async approveInstall(installId: string): Promise<boolean> {
    this.installApprovals.delete(installId);
    const { directory, entry } = await this.hostProcess.request<
      Awaited<ReturnType<ExtensionInstaller["inspect"]>>
    >("inspect", { installId });
    if (entry.errors.length > 0 || !entry.manifest) {
      throw new Error("An install with errors cannot be approved.");
    }
    const manifest = entry.manifest;
    const digest = await this.packageDigest(directory);
    const answer = await this.options.confirmations.request(
      permissionApprovalView("install", manifest, await this.installedVersion(manifest.id)),
      {
        owner: this.options.getMainWindow()?.webContents,
        verify: async () => (await this.packageDigest(directory)) === digest,
      },
    );
    if (answer !== true) return false;
    this.installApprovals.set(installId, {
      extensionId: manifest.id,
      digest,
      version: manifest.version,
      grants: declaredGrants(manifest),
    });
    return true;
  }

  public async commitInstall(installId: string): Promise<InstalledExtension> {
    const approval = this.installApprovals.get(installId);
    if (!approval) throw new Error("The install has not been approved.");
    this.installApprovals.delete(installId);
    return this.withInstance(approval.extensionId, async () => {
      if (this.activePackages.has(approval.extensionId))
        throw new Error("Close the active extension before replacing its package.");
      const entry = await this.hostProcess.request<CatalogEntry>("commit", { installId, approval });
      await this.refresh();
      return toInstalledExtension(
        this.catalog.get(entry.id) ?? { ...entry, source: "user" },
        this.extensionSettings[entry.instanceId ?? entry.id],
      );
    });
  }

  public cancelInstall(installId: string): Promise<void> {
    this.installApprovals.delete(installId);
    return this.hostProcess.request("cancel", { installId });
  }

  public async uninstall(extensionId: string, deleteData: boolean): Promise<void> {
    return this.withInstance(extensionId, async () => {
      const entry = this.catalog.get(extensionId);
      if (!entry) throw new Error(`Extension ${extensionId} is not installed.`);
      if (entry.source === "server") {
        throw new Error("Server-managed extensions are removed by the Server administrator.");
      }
      await this.releaseExtension(extensionId);
      try {
        await this.hostProcess.request(entry.source === "bundled" ? "removeBundled" : "uninstall", {
          extensionId,
          deleteData,
        });
      } finally {
        await this.refresh();
      }
    });
  }

  /** 显式 reload：重新读取全部依赖后再校验。An explicit reload: re-reads every dependency before validating. */
  public async reloadExtension(): Promise<void> {
    await this.refresh();
  }

  /**
   * 启用时在确认窗口中批准 manifest 声明的权限，批准绑定包摘要、版本与权限集合；只有批准结果能保存权限。返回之后是否为启用状态。
   * Enabling approves the permissions the manifest declares in the confirmation window; the approval binds the
   * package digest, version and permission set, and only an approval saves permissions. Returns whether the extension
   * is enabled afterwards.
   */
  public async setEnabled(extensionId: string, enabled: boolean): Promise<boolean> {
    if (!enabled) {
      this.registry.revokeGrants(extensionId);
      this.http.releaseExtension(extensionId);
      return this.withInstance(extensionId, async () => {
        await this.releaseExtension(extensionId);
        await this.options.settings.setExtensionEnabled(extensionId, false);
        await this.reloadSettings();
        return false;
      });
    }
    const entry = this.validEntry(extensionId);
    const declared = declaredGrants(entry.manifest);
    const digest = await this.packageDigest(entry.directory);
    const answer = await this.options.confirmations.request(
      permissionApprovalView("enable", entry.manifest, null),
      {
        owner: this.options.getMainWindow()?.webContents,
        verify: async () => {
          const current = this.catalog.get(extensionId);
          if (!current?.manifest || current.validation !== "valid") return false;
          const grants = declaredGrants(current.manifest);
          return (
            current.directory === entry.directory &&
            current.manifest.version === entry.manifest.version &&
            sameMembers(grants.permissions, declared.permissions) &&
            sameMembers(grants.hostPermissions, declared.hostPermissions) &&
            (await this.packageDigest(entry.directory)) === digest
          );
        },
      },
    );
    if (answer !== true) return false;
    await this.options.settings.setExtensionEnabled(extensionId, true, declared);
    await this.reloadSettings();
    return true;
  }

  public beginActivation(
    hostInstanceId: string,
    extensionId: string,
  ): Promise<ExtensionActivation> {
    return this.withInstance(extensionId, () => this.activateInstance(hostInstanceId, extensionId));
  }

  private async activateInstance(
    hostInstanceId: string,
    extensionId: string,
  ): Promise<ExtensionActivation> {
    this.registry.assertHost(hostInstanceId);
    const entry = this.validEntry(extensionId);
    const settings = this.extensionSettings[extensionId];
    if (
      this.safeMode.state ||
      !settings?.enabled ||
      (entry.source === "server" && !entry.serverAvailable)
    )
      throw new Error(`Extension ${extensionId} is not enabled.`);
    const declared = declaredGrants(entry.manifest);
    if (
      declared.permissions.some(
        (permission) => !settings.grantedPermissions.includes(permission),
      ) ||
      declared.hostPermissions.some(
        (permission) => !settings.grantedHostPermissions.includes(permission),
      )
    )
      throw new ExtensionOperationError(
        "ERR_PERMISSION_DENIED",
        "The extension permissions require approval.",
      );
    if (this.activePackages.has(extensionId)) throw new Error("The extension is already active.");
    const embedded = desktopApiVersion(entry.manifest) === 2;
    if (
      embedded &&
      (!this.iframes ||
        process.versions.electron !== "44.4.3" ||
        process.versions.chrome !== "152.0.7977.130")
    )
      throw new Error("The installed Electron runtime has not been verified for Desktop API 2.");
    this.safeMode.beginActivation(extensionId);
    await this.storage?.prepare(
      extensionId,
      embedded ? "workbench" : "legacy",
      entry.manifest.version,
      entry.releaseHash ?? null,
      settings.lastActivatedVersion,
    );
    this.registry.assertHost(hostInstanceId);
    const storageDirectory = join(this.dataDirectory, extensionId);
    await mkdir(storageDirectory, { recursive: true, mode: 0o700 });
    await chmod(storageDirectory, 0o700);
    const port = await this.hostProcess.request<number>("extensionProxyStart", {
      extensionId,
      permissions: parseHostPermissions(declared.hostPermissions),
    });
    try {
      await this.sessions.setProxy(extensionId, port);
      this.registry.assertHost(hostInstanceId);
    } catch (error) {
      if (this.hostProcess.active)
        await this.hostProcess.request("extensionProxyClose", { extensionId });
      throw error;
    }
    this.proxies.set(extensionId, port);
    this.activePackages.set(extensionId, { ...entry, grants: declared });
    return { storageDirectory };
  }

  public endActivation(hostInstanceId: string, extensionId: string): void {
    this.registry.assertHost(hostInstanceId);
    this.safeMode.endActivation(extensionId);
  }

  public async recordActivation(
    hostInstanceId: string,
    extensionId: string,
    version: string,
  ): Promise<void> {
    this.registry.assertHost(hostInstanceId);
    await this.options.settings.recordExtensionActivation(extensionId, version);
    await this.reloadSettings();
  }

  public async releaseFrameResources(
    hostInstanceId: string,
    extensionId: string,
    frameId: string,
  ): Promise<void> {
    this.registry.assertHost(hostInstanceId);
    this.http.releaseFrame(extensionId, frameId);
    this.floatingButtons.releaseFrame(extensionId, frameId);
    await this.hostProcess.request("extensionReleaseFrame", { extensionId, frameId });
  }

  public async releaseResources(hostInstanceId: string, extensionId: string): Promise<void> {
    this.registry.assertHost(hostInstanceId);
    await this.withInstance(extensionId, () => this.releaseExtension(extensionId));
    await this.pruneServerPackages();
  }

  public async openDirectory(directory: string): Promise<void> {
    await mkdir(directory, { recursive: true });
    const error = await shell.openPath(directory);
    if (error) throw new Error(error);
  }

  public cancelHttpRequest(requestId: string): void {
    this.http.cancel(requestId);
  }

  public async saveSdkTypes(): Promise<SaveExtensionSdkTypesResult> {
    const window = this.options.getMainWindow();
    const options: Electron.OpenDialogOptions = {
      title: "Save SDK types",
      properties: ["openDirectory", "createDirectory"],
    };
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) return { canceled: true };
    const directory = result.filePaths[0];
    const source = join(this.options.sdkDirectory, `v${EXTENSION_SDK_API_VERSION_CURRENT}`);
    await copyFile(join(source, "sdk.d.ts"), join(directory, "sdk.d.ts"));
    await copyFile(join(source, "manifest.schema.json"), join(directory, "manifest.schema.json"));
    return { canceled: false, directory };
  }

  /* ---------- frame 通道 Frame channels ---------- */

  public createFrame(
    hostInstanceId: string,
    request: CreateExtensionFrameRequest,
  ): ExtensionFrameMount | void {
    this.registry.assertHost(hostInstanceId);
    if (
      ![
        "background",
        "sidebarView",
        "mainView",
        "fileViewer",
        "settings",
        "workspaceDialog",
        "floatingPopup",
      ].includes(request.kind)
    )
      throw new Error("Unknown extension frame kind.");
    if (
      this.registry.all().length >= 128 ||
      this.registry.framesOf(request.instanceId).length >= 32
    ) {
      throw new ExtensionOperationError(
        "ERR_EXTENSION_BUSY",
        "The extension view limit was reached.",
      );
    }
    const active = this.activePackages.get(request.instanceId);
    const entry =
      active && (active.releaseHash ?? null) === request.releaseHash
        ? active
        : active && desktopApiVersion(active.manifest) === 1
          ? this.validEntry(request.instanceId, request.releaseHash)
          : null;
    if (
      !active ||
      !entry ||
      this.safeMode.state ||
      (active !== entry && desktopApiVersion(entry.manifest) !== 1)
    )
      throw new Error("The frame does not belong to the active extension release.");
    if (entry.id !== request.extensionId)
      throw new Error("The frame extension identity is invalid.");
    if (
      entry.source === "server"
        ? !entry.origin ||
          !this.sameOrigin(entry.origin, request.origin) ||
          entry.releaseHash !== request.releaseHash
        : request.origin !== null || request.releaseHash !== null
    ) {
      throw new Error("The frame source identity is invalid.");
    }
    const settings = this.extensionSettings[request.instanceId];
    if (!settings?.enabled) {
      throw new Error(`Extension ${request.instanceId} is not enabled.`);
    }
    if (!this.proxies.has(request.instanceId)) {
      throw new Error(`Extension ${request.instanceId} has not begun activation.`);
    }
    const contributes = entry.manifest.contributes;
    const view =
      request.kind === "settings"
        ? contributes?.settings
        : (request.kind === "sidebarView"
            ? contributes?.sidebarViews
            : request.kind === "fileViewer"
              ? contributes?.fileViewers
              : contributes?.mainViews
          )?.find((item) => item.id === request.viewId);
    if (
      request.kind === "background"
        ? !entry.manifest.background || request.viewId !== null || request.entry !== null
        : !view || request.entry !== view.entry
    )
      throw new Error("The frame must match a declared extension entry.");
    let popup: FloatingPopupTarget | undefined;
    if (request.kind === "floatingPopup") {
      const registration = this.floatingButtons.get(request.instanceId);
      const button = registration?.resource;
      if (
        !registration ||
        !button?.popup ||
        button.window.id !== request.floatingButtonId ||
        !this.registry.isCurrentPage(registration.owner.frameId, registration.owner.pageId) ||
        this.registry.get(registration.owner.frameId)?.kind !== "background"
      ) {
        throw new Error("The floating popup no longer belongs to a live button.");
      }
      const view = entry.manifest.contributes?.mainViews?.find(
        (item) => item.id === button.popup?.view,
      );
      if (!view || request.viewId !== view.id || request.entry !== view.entry) {
        throw new Error("The floating popup view does not match the registered button.");
      }
      popup = {
        anchor: button.window,
        title: view.title,
        width: button.popup.width,
        height: button.popup.height,
        resizable: button.popup.resizable,
      };
    }
    const grants =
      desktopApiVersion(entry.manifest) === 2
        ? active.grants
        : {
            permissions: settings.grantedPermissions,
            hostPermissions: settings.grantedHostPermissions,
          };
    if (request.kind !== "background" && desktopApiVersion(entry.manifest) === 2) {
      return this.iframes!.create(
        hostInstanceId,
        request,
        view && "title" in view && typeof view.title === "string"
          ? view.title
          : (entry.manifest.displayName ?? entry.manifest.name),
        grants,
        popup,
      );
    }
    this.views.create(request, popup);
    this.registry.approveGrants(request.frameId, grants);
  }

  public updateFrameLayout(
    hostInstanceId: string,
    updates: readonly ExtensionFrameLayoutUpdate[],
  ): void {
    this.registry.assertHost(hostInstanceId);
    this.views.updateLayout(updates);
  }

  public obscureFrames(
    hostInstanceId: string,
    frameIds: readonly string[],
  ): Promise<ExtensionFrameSnapshot[]> {
    this.registry.assertHost(hostInstanceId);
    return this.views.obscure(frameIds);
  }

  public hideObscuredFrames(
    hostInstanceId: string,
    requests: readonly ExtensionFrameObscureRequest[],
  ): void {
    this.registry.assertHost(hostInstanceId);
    this.views.hideObscured(requests);
  }

  public revealFrames(hostInstanceId: string, frameIds: readonly string[]): void {
    this.registry.assertHost(hostInstanceId);
    this.views.reveal(frameIds);
  }

  public focusFrame(hostInstanceId: string, frameId: string): void {
    this.registry.assertHost(hostInstanceId);
    if (!this.iframes?.focusPopup(frameId)) this.views.focus(frameId);
  }

  public openWorkspaceMenu(hostInstanceId: string, request: OpenExtensionWorkspaceMenu) {
    this.registry.assertHost(hostInstanceId);
    return this.views.openWorkspaceMenu(request);
  }

  public closeWorkspaceMenu(hostInstanceId: string, id: number, restoreFocus: boolean): boolean {
    this.registry.assertHost(hostInstanceId);
    return this.views.closeWorkspaceMenu(id, restoreFocus);
  }

  public setFrameBackground(hostInstanceId: string, color: string): void {
    this.registry.assertHost(hostInstanceId);
    this.views.setBackground(color);
  }

  public async destroyFrame(hostInstanceId: string, frameId: string): Promise<void> {
    this.registry.assertHost(hostInstanceId);
    const frame = this.registry.get(frameId);
    if (frame) this.floatingButtons.releaseFrame(frame.instanceId, frameId);
    if (!this.iframes?.destroy(frameId)) {
      this.hostProcess.emit("dropPage", { frameId });
      this.views.destroy(frameId);
    }
    if (frame) await this.updateProxyPermissions(frame.instanceId);
    await this.pruneServerPackages();
  }

  public terminateFrameProcess(hostInstanceId: string, frameId: string): void {
    this.registry.assertHost(hostInstanceId);
    if (this.iframes?.has(frameId))
      this.iframes.fail(frameId, "UNRESPONSIVE", "The extension iframe stopped responding.");
    else this.views.terminateProcess(frameId);
  }

  public openFrameDevTools(hostInstanceId: string, frameId: string): void {
    this.registry.assertHost(hostInstanceId);
    if (!this.iframes?.openDevTools(frameId)) this.views.openDevTools(frameId);
  }

  public handleHello(event: IpcMainEvent, payload: unknown): void {
    this.views.handleHello(event, payload);
  }

  public handleCspViolation(event: IpcMainEvent, payload: unknown): void {
    this.views.handleCspViolation(event, payload);
  }

  /** 某个 frame 当前持有的监听与 HTTP 请求数量。Watchers and HTTP requests a frame currently holds. */
  public async frameResources(
    frameId: string,
    pageId?: string,
  ): Promise<{ watchers: number; httpRequests: number }> {
    const owned = (owner: { frameId: string; pageId: string }) =>
      owner.frameId === frameId && (pageId === undefined || owner.pageId === pageId);
    const { watchers } = await this.hostProcess.request<{ watchers: number }>(
      "extensionFrameResources",
      { frameId, pageId },
    );
    return { watchers, httpRequests: this.http.count(owned) };
  }

  /** 正在运行的出站代理端口。Ports of the running egress proxies. */
  public egressProxyPorts(): number[] {
    return [...this.proxies.values()];
  }

  /* ---------- 能力通道 Capability channels ---------- */

  public fileSystem<R extends ExtensionFileSystemRequest>(caller: ExtensionCaller, request: R) {
    return this.hostProcess.request<ExtensionFileSystemResult[R["operation"]]>(
      "extensionFileSystem",
      { context: this.accessContext(caller), request },
    );
  }

  public async watch(caller: ExtensionCaller, request: ExtensionWatchRequest): Promise<null> {
    const context = this.accessContext(caller);
    await this.hostProcess.request("extensionWatch", {
      context,
      owner: { extensionId: caller.instanceId, frameId: caller.frameId, pageId: caller.pageId },
      request,
    });
    return null;
  }

  public async unwatch(caller: ExtensionCaller, watchId: string): Promise<null> {
    this.checkCaller(caller);
    await this.hostProcess.request("extensionUnwatch", { extensionId: caller.instanceId, watchId });
    return null;
  }

  public async createFloatingButton(caller: ExtensionCaller, request: unknown): Promise<number> {
    const grants = this.checkCaller(caller);
    const frame = this.registry.get(caller.frameId);
    if (frame?.kind !== "background") {
      throw new ExtensionOperationError(
        "ERR_UNSUPPORTED_OPERATION",
        "Only the background can create a system floating button.",
      );
    }
    if (!grants.permissions.includes("ui.floatingButton")) {
      throw new ExtensionOperationError(
        "ERR_PERMISSION_DENIED",
        "This call requires the ui.floatingButton permission.",
      );
    }
    const instanceId = caller.instanceId;
    if (this.floatingButtons.get(instanceId)) {
      throw new ExtensionOperationError(
        "ERR_TOO_MANY_FLOATING_BUTTONS",
        "The extension already has a system floating button.",
      );
    }
    const mainWindow = this.options.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new ExtensionOperationError("ERR_FRAME_GONE", "The main window is gone.");
    }
    const options = parseFloatingButtonOptions(request);
    const popup = "popup" in options ? options.popup : null;
    if (
      popup &&
      !this.validEntry(instanceId, frame.releaseHash).manifest.contributes?.mainViews?.some(
        (view) => view.id === popup.view,
      )
    ) {
      throw new ExtensionOperationError(
        "ERR_UNKNOWN_VIEW",
        `No main view is registered as "${popup.view}".`,
      );
    }
    const eventOwner = {
      extensionId: caller.extensionId,
      instanceId,
      frameId: caller.frameId,
      pageId: caller.pageId,
    };
    const { window, load } = createExtensionFloatingButtonWindow(
      this.options.floatingButtonPage,
      options,
      mainWindow.getBounds(),
      {
        runCommand: (command, revealDesktop) => {
          if (this.floatingButtons.get(instanceId)?.resource.window !== window) return;
          if (revealDesktop) {
            mainWindow.show();
            mainWindow.focus();
          }
          this.emit({ type: "floating-button-command", ...eventOwner, command });
        },
        togglePopup: (view) => {
          if (this.floatingButtons.get(instanceId)?.resource.window !== window) return;
          this.emit({ type: "floating-button-popup", ...eventOwner, view, buttonId: window.id });
        },
      },
    );
    const buttonId = window.id;
    this.floatingButtons.add(
      instanceId,
      { extensionId: instanceId, frameId: caller.frameId, pageId: caller.pageId },
      { window, popup },
    );
    window.once("closed", () => {
      if (this.floatingButtons.get(instanceId)?.resource.window === window) {
        this.floatingButtons.forget(instanceId);
      }
      this.views.closeFloatingPopupsFor(window);
      this.iframes?.closePopupsFor(window);
    });
    try {
      await load();
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
    return buttonId;
  }

  public disposeFloatingButton(caller: ExtensionCaller, buttonId: number): null {
    this.checkCaller(caller);
    const registration = this.floatingButtons.get(caller.instanceId);
    if (
      registration &&
      registration.resource.window.id === buttonId &&
      registration.owner.frameId === caller.frameId &&
      registration.owner.pageId === caller.pageId
    ) {
      this.floatingButtons.remove(caller.instanceId);
    }
    return null;
  }

  public closeFloatingPopup(caller: ExtensionCaller): null {
    this.checkCaller(caller);
    if (this.registry.get(caller.frameId)?.kind !== "floatingPopup") {
      throw new ExtensionOperationError(
        "ERR_UNSUPPORTED_OPERATION",
        "Only a floating popup can close itself.",
      );
    }
    this.views.closeFloatingPopup(caller.frameId);
    this.iframes?.closePopup(caller.frameId);
    return null;
  }

  public async showOpenDialog(
    caller: ExtensionCaller,
    options: ExtensionOpenDialogOptions,
  ): Promise<string[]> {
    this.checkCaller(caller);
    const properties: Electron.OpenDialogOptions["properties"] = [
      options.directory ? "openDirectory" : "openFile",
    ];
    if (options.multiple) properties.push("multiSelections");
    const dialogOptions: Electron.OpenDialogOptions = {
      title: options.title,
      properties,
      filters: options.filters,
    };
    const window = this.options.getMainWindow();
    const result = window
      ? await dialog.showOpenDialog(window, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled) return [];
    this.checkCaller(caller);
    for (const path of result.filePaths)
      await this.hostProcess.request("extensionGrantRead", {
        extensionId: caller.instanceId,
        path,
      });
    return result.filePaths.map((path) => pathToFileURL(path).toString());
  }

  public async showSaveDialog(
    caller: ExtensionCaller,
    options: ExtensionSaveDialogOptions,
  ): Promise<string | null> {
    this.checkCaller(caller);
    const dialogOptions: Electron.SaveDialogOptions = {
      title: options.title,
      defaultPath: options.defaultName,
      filters: options.filters,
    };
    const window = this.options.getMainWindow();
    const result = window
      ? await dialog.showSaveDialog(window, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);
    if (result.canceled || !result.filePath) return null;
    this.checkCaller(caller);
    await this.hostProcess.request("extensionGrantWrite", {
      extensionId: caller.instanceId,
      path: result.filePath,
    });
    return pathToFileURL(result.filePath).toString();
  }

  public async reveal(caller: ExtensionCaller, uri: string): Promise<null> {
    await this.hostProcess.request("extensionRevealPath", {
      context: this.accessContext(caller),
      uri,
    });
    return null;
  }

  public httpRequest(
    caller: ExtensionCaller,
    request: ExtensionHttpRequest,
  ): Promise<ExtensionHttpResult> {
    const grants = this.checkCaller(caller);
    return this.http
      .request(
        { extensionId: caller.instanceId, frameId: caller.frameId, pageId: caller.pageId },
        parseHostPermissions(grants.hostPermissions),
        request,
      )
      .then((result) => {
        this.checkCaller(caller);
        return result;
      });
  }

  /* ---------- 内部 Internal ---------- */

  /** 能力请求需要当前宿主和 frame 的已批准权限。Capability calls require the current host and the frame's approved grants. */
  private checkCaller(caller: ExtensionCaller): ExtensionGrants {
    if (!this.registry.isCurrentHost(caller.hostInstanceId)) {
      throw new ExtensionOperationError(
        "ERR_FRAME_GONE",
        "This extension host is no longer attached.",
      );
    }
    const grants = this.registry.requireGrants(
      caller,
      this.extensionSettings[caller.instanceId]?.enabled === true,
    );
    if (this.iframes?.has(caller.frameId) && !this.iframes.isCurrentPage(caller.frameId))
      throw new ExtensionOperationError("ERR_FRAME_GONE", "The iframe document no longer exists.");
    return grants;
  }

  private accessContext(caller: ExtensionCaller): FileAccessContext {
    const grants = this.checkCaller(caller);
    return {
      extensionId: caller.instanceId,
      grantedPermissions: grants.permissions,
      storageDirectory: join(this.dataDirectory, caller.instanceId),
    };
  }

  private requestFromUtility(method: string, args: unknown, signal: AbortSignal): unknown {
    signal.throwIfAborted();
    switch (method) {
      case "extensionFileContext": {
        const [caller] = args as [ExtensionCaller];
        return this.accessContext(caller);
      }
      case "extensionFileSystem": {
        const [caller, request] = args as [ExtensionCaller, ExtensionFileSystemRequest];
        return toExtensionIpcResult(() => this.fileSystem(caller, request));
      }
      case "extensionWatch": {
        const [caller, request] = args as [ExtensionCaller, ExtensionWatchRequest];
        return toExtensionIpcResult(() => this.watch(caller, request));
      }
      case "extensionUnwatch": {
        const [caller, watchId] = args as [ExtensionCaller, string];
        return toExtensionIpcResult(() => this.unwatch(caller, watchId));
      }
      case "showExtensionOpenDialog": {
        const [caller, options] = args as [ExtensionCaller, ExtensionOpenDialogOptions];
        return toExtensionIpcResult(() => this.showOpenDialog(caller, options));
      }
      case "showExtensionSaveDialog": {
        const [caller, options] = args as [ExtensionCaller, ExtensionSaveDialogOptions];
        return toExtensionIpcResult(() => this.showSaveDialog(caller, options));
      }
      case "revealExtensionPath": {
        const [caller, uri] = args as [ExtensionCaller, string];
        return toExtensionIpcResult(() => this.reveal(caller, uri));
      }
      case "extensionRevealPath":
        shell.showItemInFolder((args as { path: string }).path);
        return null;
      case "extensionHttpRequest": {
        const [caller, request] = args as [ExtensionCaller, ExtensionHttpRequest];
        return toExtensionIpcResult(() => this.httpRequest(caller, request));
      }
      case "extensionHttpToFile": {
        const [caller, request, ticket, hasUpload] = args as [
          ExtensionCaller,
          Omit<ExtensionHttpRequest, "body">,
          string,
          boolean,
        ];
        const grants = this.checkCaller(caller);
        const { upload, response } = this.hostProcess.httpTransferPaths(ticket);
        const cancel = () => this.cancelHttpRequest(request.requestId);
        signal.addEventListener("abort", cancel, { once: true });
        return this.http
          .transfer(
            { extensionId: caller.instanceId, frameId: caller.frameId, pageId: caller.pageId },
            parseHostPermissions(grants.hostPermissions),
            { ...request, body: hasUpload ? () => createReadStream(upload) : undefined },
            response,
          )
          .then((result) => {
            this.checkCaller(caller);
            return result;
          })
          .finally(() => signal.removeEventListener("abort", cancel));
      }
      case "cancelExtensionHttpRequest":
        return this.cancelHttpRequest((args as [string])[0]);
      case "createExtensionFloatingButton": {
        const [caller, options] = args as [ExtensionCaller, unknown];
        return toExtensionIpcResult(() => this.createFloatingButton(caller, options));
      }
      case "disposeExtensionFloatingButton": {
        const [caller, id] = args as [ExtensionCaller, number];
        return toExtensionIpcResult(async () => this.disposeFloatingButton(caller, id));
      }
      case "closeExtensionFloatingPopup": {
        const [caller] = args as [ExtensionCaller];
        return toExtensionIpcResult(async () => this.closeFloatingPopup(caller));
      }
      case "terminateExtensionFrameProcess": {
        const [hostInstanceId, frameId, pageId] = args as [string, string, string];
        if (
          this.registry.isCurrentHost(hostInstanceId) &&
          this.registry.get(frameId)?.pageId === pageId
        )
          this.terminateFrameProcess(hostInstanceId, frameId);
        return null;
      }
      case "openExternal":
        return shell.openExternal((args as [string])[0]);
      case "resolveExtensionProxy":
        return session.defaultSession.resolveProxy((args as { url: string }).url);
      case "extensionNetworkEvent":
        this.reportBlocked({
          type: "request-blocked",
          ...(args as Omit<Extract<ExtensionEvent, { type: "request-blocked" }>, "type">),
        });
        return null;
      case "extensionFileEvent":
        this.emit(args as ExtensionEvent);
        return null;
      case "clearExtensionSessionData": {
        const { extensionId } = args as { extensionId: string };
        return this.clearStorage(extensionId);
      }
      case "finishExtensionDataRemoval":
        return this.storage?.finishDeletion((args as { extensionId: string }).extensionId);
      case "extensionServiceLog":
        this.options.log((args as { message: string }).message);
        return null;
      case "extensionInstallerSetting": {
        const request = args as {
          method: "applyInstalledExtension" | "removeExtension" | "removeBundledExtension";
          args: { extensionId: string; declared: ExtensionGrants };
        };
        const { extensionId, declared } = request.args;
        if (request.method === "applyInstalledExtension")
          return this.options.settings.applyInstalledExtension(extensionId, declared);
        if (request.method === "removeBundledExtension")
          return this.options.settings.removeBundledExtension(extensionId);
        return this.options.settings.removeExtension(extensionId);
      }
      default:
        throw new ExtensionOperationError(
          "ERR_UNKNOWN_METHOD",
          `Unknown extension native method: ${method}`,
        );
    }
  }

  private async recoverUtility(): Promise<void> {
    const hostInstanceId = this.registry.hostInstanceId;
    const retry = this.restartCount++ === 0;
    this.initialization = null;
    this.installApprovals.clear();
    if (!retry) this.safeMode.enterManual();
    this.emit({ type: "extension-host-exited", extensionId: "", restarting: retry });
    await this.reset.run();
    if (hostInstanceId && retry) {
      await this.attachHost(hostInstanceId);
      this.emit({ type: "extension-host-restarted", extensionId: "" });
    }
  }

  private reportUtilityError(error: unknown): void {
    this.options.log(`Extension host: ${error instanceof Error ? error.message : String(error)}`);
  }

  private reportBlocked(event: Extract<ExtensionEvent, { type: "request-blocked" }>): void {
    if (this.admitResource(this.blockedWindows, event.extensionId, BLOCKED_REPORTS_PER_SECOND))
      this.emit({ ...event, url: event.url.slice(0, 2048) });
  }

  private admitResource(windows: Map<string, ResourceWindow>, id: string, limit: number): boolean {
    const now = performance.now();
    const current = windows.get(id);
    if (!current || now - current.start >= 1000) {
      windows.set(id, { start: now, count: 1 });
      return true;
    }
    if (current.count >= limit) return false;
    current.count++;
    return true;
  }

  private validEntry(
    instanceId: string,
    releaseHash?: string | null,
  ): SourcedCatalogEntry & { manifest: NonNullable<CatalogEntry["manifest"]> } {
    const entry =
      releaseHash === undefined || releaseHash === null
        ? this.catalog.get(instanceId)
        : this.serverReleases.get(this.serverReleaseKey(instanceId, releaseHash));
    if (!entry || entry.validation !== "valid" || !entry.manifest) {
      throw new Error(`Extension instance ${instanceId} is not installed or not valid.`);
    }
    return entry as SourcedCatalogEntry & { manifest: NonNullable<CatalogEntry["manifest"]> };
  }

  private protocolState(
    instanceId: string,
    releaseHash: string | null,
  ): ExtensionProtocolState | null {
    const available =
      releaseHash === null
        ? this.catalog.get(instanceId)
        : this.serverReleases.get(this.serverReleaseKey(instanceId, releaseHash));
    const active = this.activePackages.get(instanceId);
    const entry = active && (active.releaseHash ?? null) === releaseHash ? active : available;
    if (!entry || entry.validation !== "valid" || !entry.manifest) return null;
    if (desktopApiVersion(entry.manifest) === 2 && active !== entry) return null;
    const settings = this.extensionSettings[instanceId];
    const retainedGrants = this.registry
      .framesOf(instanceId)
      .find((frame) => frame.releaseHash === releaseHash && frame.approvedGrants)?.approvedGrants;
    return {
      manifest: entry.manifest,
      rootDirectory: entry.directory,
      enabled: settings?.enabled === true || retainedGrants != null,
      grantedHostPermissions:
        retainedGrants?.hostPermissions ??
        (settings?.enabled ? settings.grantedHostPermissions : []),
    };
  }

  private serverReleaseKey(instanceId: string, releaseHash: string): string {
    return instanceId + "\u0000" + releaseHash;
  }

  private sameOrigin(left: ServerExtensionOrigin, right: ServerExtensionOrigin | null): boolean {
    return right !== null && left.serverId === right.serverId && left.userId === right.userId;
  }

  private grantedPermissions(
    extensionId: string,
    webContentsId?: number,
  ): readonly ExtensionPermission[] {
    const frame =
      webContentsId === undefined ? undefined : this.registry.findByWebContents(webContentsId);
    return frame?.instanceId === extensionId ? (frame.approvedGrants?.permissions ?? []) : [];
  }

  private hostPermissions(extensionId: string, webContentsId?: number): readonly HostPermission[] {
    if (webContentsId !== undefined) {
      const frame = this.registry.findByWebContents(webContentsId);
      return parseHostPermissions(
        frame?.instanceId === extensionId ? (frame.approvedGrants?.hostPermissions ?? []) : [],
      );
    }
    const active = this.activePackages.get(extensionId);
    if (active && desktopApiVersion(active.manifest) === 2)
      return parseHostPermissions(active.grants.hostPermissions);
    const settings = this.extensionSettings[extensionId];
    return parseHostPermissions([
      ...new Set([
        ...(settings?.enabled ? settings.grantedHostPermissions : []),
        ...this.registry
          .framesOf(extensionId)
          .flatMap((frame) => frame.approvedGrants?.hostPermissions ?? []),
      ]),
    ]);
  }

  private async releaseExtension(extensionId: string): Promise<void> {
    this.activePackages.delete(extensionId);
    this.http.releaseExtension(extensionId);
    this.floatingButtons.releaseExtension(extensionId);
    this.views.destroyExtension(extensionId);
    this.iframes?.destroyExtension(extensionId);
    this.resourceWindows.delete(extensionId);
    this.blockedWindows.delete(extensionId);
    await this.hostProcess.request("extensionReleaseExtension", { extensionId });
    if (this.proxies.delete(extensionId)) {
      await this.hostProcess.request("extensionProxyClose", { extensionId });
    }
  }

  private async clearStorage(extensionId: string): Promise<void> {
    await this.storage?.clearWorkbench(extensionId);
    await this.sessions.clearData(extensionId);
  }

  private withInstance<T>(instanceId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.instanceOperations.get(instanceId) ?? Promise.resolve();
    const operation = previous.then(action, action);
    this.instanceOperations.set(instanceId, operation);
    return operation.finally(() => {
      if (this.instanceOperations.get(instanceId) === operation)
        this.instanceOperations.delete(instanceId);
    });
  }

  private async releaseUtilityResources(): Promise<void> {
    this.hostProcess.emit("dropWorkbench", null);
    this.proxies.clear();
    this.activePackages.clear();
    this.resourceWindows.clear();
    this.blockedWindows.clear();
    if (this.hostProcess.active) await this.hostProcess.request("extensionReleaseAll", {});
  }

  private releasePageResources(frameId: string, pageId: string): void {
    if (this.hostProcess.active) {
      void this.hostProcess
        .request("extensionReleasePage", { frameId, pageId })
        .catch((error: unknown) => this.reportUtilityError(error));
    }
  }

  private updateProxyPermissions(extensionId: string): Promise<unknown> {
    if (!this.proxies.has(extensionId)) return Promise.resolve();
    return this.hostProcess.request("extensionProxyPermissions", {
      extensionId,
      permissions: this.hostPermissions(extensionId),
    });
  }

  private packageDigest(directory: string): Promise<string> {
    return this.hostProcess.request("packageDigest", { directory });
  }

  // 每次刷新同时扫描两个目录，按顺序应用结果。Each refresh scans two directories and applies results in order.
  private refresh(): Promise<void> {
    const scan = () => this.refreshCatalog();
    this.catalogRefresh = this.catalogRefresh.then(scan, scan);
    return this.catalogRefresh;
  }

  private async refreshCatalog(): Promise<void> {
    const [bundled, user, settings] = await Promise.all([
      this.scanDirectory(this.options.bundledExtensionsDirectory, "bundled"),
      this.scanDirectory(this.packagesDirectory, "user"),
      this.options.settings.load(),
    ]);
    const entries = mergeExtensionCatalogs(bundled, user, settings.removedBundledExtensions, [
      ...this.serverInstances.values(),
    ]);
    this.catalog = new Map(entries.map((entry) => [entry.instanceId ?? entry.id, entry]));
    // 内置 extension 的声明视为已批准；用户 extension 有新增项时停用等待批准。
    // Bundled declarations count as approved; user extensions with new entries are disabled until approved.
    const declared: Record<"bundled" | "user" | "server", Map<string, ExtensionGrants>> = {
      bundled: new Map(),
      user: new Map(),
      server: new Map(),
    };
    for (const entry of entries) {
      if (entry.validation === "valid" && entry.manifest) {
        declared[entry.source].set(entry.instanceId ?? entry.id, declaredGrants(entry.manifest));
      }
    }
    await this.options.settings.applyBundledExtensions(declared.bundled);
    await this.options.settings.reconcileExtensionGrants(
      new Map([...declared.user, ...declared.server]),
    );
    await this.reloadSettings();
  }

  private async scanDirectory(
    directory: string,
    source: "bundled" | "user",
  ): Promise<SourcedCatalogEntry[]> {
    const { scanId, count } = await this.hostProcess.request<{ scanId: string; count: number }>(
      "beginExtensionScan",
      { directory, source, appVersion: this.options.appVersion },
    );
    try {
      const entries: SourcedCatalogEntry[] = [];
      for (let index = 0; index < count; index++) {
        const entry = await this.hostProcess.request<SourcedCatalogEntry | null>(
          "readExtensionScanEntry",
          { scanId, index },
        );
        if (!entry) throw new Error("The extension catalog scan expired.");
        entries.push(entry);
      }
      return entries;
    } finally {
      if (this.hostProcess.active)
        await this.hostProcess.request("releaseExtensionScan", { scanId });
    }
  }

  private async reloadSettings(): Promise<void> {
    const settings = await this.options.settings.load();
    this.extensionSettings = settings.extensions;
    await Promise.all([...this.proxies.keys()].map((id) => this.updateProxyPermissions(id)));
    await this.options.onSettingsChanged();
  }

  private async pruneServerPackages(): Promise<void> {
    if (this.serverSyncDepth > 0 || !this.serverCatalogSyncSucceeded) return;
    const retainedKeys = new Set<string>();
    const retainedHashes = new Set<string>();
    for (const instanceIds of this.serverCatalogInstances.values()) {
      for (const instanceId of instanceIds) {
        const hash = this.serverInstances.get(instanceId)?.releaseHash;
        if (hash) {
          retainedKeys.add(this.serverReleaseKey(instanceId, hash));
          retainedHashes.add(hash);
        }
      }
    }
    for (const frame of this.registry.all()) {
      if (frame.releaseHash) {
        retainedKeys.add(this.serverReleaseKey(frame.instanceId, frame.releaseHash));
        retainedHashes.add(frame.releaseHash);
      }
    }
    for (const key of this.serverReleases.keys()) {
      if (!retainedKeys.has(key)) this.serverReleases.delete(key);
    }
    await this.serverPackages.prune(retainedHashes);
  }

  private async serviceWorkerRegistered(extensionId: string, scope: string): Promise<void> {
    const outcome = serviceWorkerRegistrationOutcome(scope);
    this.options.log(`Extension ${extensionId}: ${outcome.message}`);
    await this.sessions.clearServiceWorkers(extensionId);
    this.emit({
      type: "extension-failed",
      extensionId,
      code: outcome.code,
      message: outcome.message,
    });
  }

  private emit(event: ExtensionEvent): void {
    const window = this.options.getMainWindow();
    if (window && !window.isDestroyed()) {
      const instanceId = event.instanceId ?? event.extensionId;
      const extensionId = this.catalog.get(instanceId)?.id ?? event.extensionId;
      window.webContents.send("agw:extension-event", { ...event, instanceId, extensionId });
    }
  }
}
