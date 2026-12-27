import { contextBridge, ipcRenderer } from "electron";
import { EXTENSION_HOST_PORT_CHANNEL } from "../shared/extension-process";
import { createExtensionIframePreload } from "./extension-iframe";

import type {
  AgwDesktopBridge,
  AgwFloatingChatHostBridge,
  DesktopRuntimeState,
  DesktopSettingsUpdate,
  DesktopUpdateCheckResult,
  DesktopUpdateProgress,
  DesktopNotificationFrame,
  ExtensionEvent,
  ExtensionPortMessage,
  ImageContextMenuRequest,
  LocalSkillPackage,
  LocalSkillScan,
  TurnNotificationRequest,
  UninstallRequest,
  UninstallResult,
  WorkspaceCommand,
} from "../shared/contracts";

const embedded = process.isMainFrame ? createExtensionIframePreload() : null;

// 主进程交付的 extension 端口转交给宿主页面。Hands extension ports from the main process to the host page.
ipcRenderer.on("agw:extension-port", (event, data: Omit<ExtensionPortMessage, "type">) => {
  const message: ExtensionPortMessage = {
    type: "agw:extension-port",
    instanceId: data.instanceId,
    extensionId: data.extensionId,
    origin: data.origin,
    releaseHash: data.releaseHash,
    frameId: data.frameId,
    pageId: data.pageId,
  };
  window.postMessage(message, location.origin, event.ports);
});

ipcRenderer.on(
  EXTENSION_HOST_PORT_CHANNEL,
  (event, { hostInstanceId }: { hostInstanceId: string }) => {
    window.postMessage(
      { type: EXTENSION_HOST_PORT_CHANNEL, hostInstanceId },
      location.origin,
      event.ports,
    );
  },
);

const runtimeChannel = "agw:local-server-runtime-changed";
const reportedStartupStages = new Set<string>();
const bridge: AgwDesktopBridge = {
  getRuntimeState: () =>
    ipcRenderer.invoke(
      "agw:get-runtime-state",
      ipcRenderer.listenerCount(runtimeChannel) > 0,
    ) as Promise<DesktopRuntimeState>,
  onLocalServerRuntimeChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on(runtimeChannel, handler);
    return () => {
      ipcRenderer.off(runtimeChannel, handler);
      if (ipcRenderer.listenerCount(runtimeChannel) === 0)
        void ipcRenderer
          .invoke("agw:stop-watching-local-server-runtime")
          .catch((error) =>
            console.warn("Unable to stop watching the local Server runtime", error),
          );
    };
  },
  scanLocalSkills: () => ipcRenderer.invoke("agw:scan-local-skills") as Promise<LocalSkillScan>,
  packLocalSkill: (directoryName: string) =>
    ipcRenderer.invoke("agw:pack-local-skill", directoryName) as Promise<LocalSkillPackage>,
  checkForUpdates: () =>
    ipcRenderer.invoke("agw:check-for-updates") as Promise<DesktopUpdateCheckResult>,
  installUpdate: (version) => ipcRenderer.invoke("agw:install-update", version),
  onUpdateProgress: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: DesktopUpdateProgress) =>
      listener(progress);
    ipcRenderer.on("agw:update-progress", handler);
    return () => ipcRenderer.off("agw:update-progress", handler);
  },
  waitForLocalDaemon: () => ipcRenderer.invoke("agw:wait-for-local-daemon"),
  markStartup: (stage) => {
    if (reportedStartupStages.has(stage)) return;
    reportedStartupStages.add(stage);
    void ipcRenderer
      .invoke("agw:startup-stage", stage)
      .catch((error) => console.warn("Unable to report Desktop startup timing", error));
  },
  saveSettings: (settings: DesktopSettingsUpdate) =>
    ipcRenderer.invoke("agw:save-settings", settings) as Promise<DesktopRuntimeState>,
  getWorkspaceTabs: (serverId, projectId) =>
    ipcRenderer.invoke("agw:get-workspace-tabs", serverId, projectId),
  saveWorkspaceTabs: (serverId, projectId, group) =>
    ipcRenderer.invoke("agw:save-workspace-tabs", serverId, projectId, group),
  pruneWorkspaceTabs: (serverId, projectIds) =>
    ipcRenderer.invoke("agw:prune-workspace-tabs", serverId, projectIds),
  onWorkspaceCommand: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, command: WorkspaceCommand) =>
      listener(command);
    ipcRenderer.on("agw:workspace-command", handler);
    return () => ipcRenderer.off("agw:workspace-command", handler);
  },
  getFileViewerDefaults: () => ipcRenderer.invoke("agw:get-file-viewer-defaults"),
  setFileViewerDefault: (fileType, viewerId) =>
    ipcRenderer.invoke("agw:set-file-viewer-default", fileType, viewerId),
  saveToken: (profileId: string, token: string) =>
    ipcRenderer.invoke("agw:save-token", profileId, token) as Promise<void>,
  deleteToken: (profileId: string) =>
    ipcRenderer.invoke("agw:delete-token", profileId) as Promise<void>,
  provisionLocalToken: () => ipcRenderer.invoke("agw:provision-local-token") as Promise<string>,
  getOidcProviders: (profileId: string) => ipcRenderer.invoke("agw:oidc-providers", profileId),
  loginWithOidc: (profileId: string, providerId: string) =>
    ipcRenderer.invoke("agw:oidc-login", profileId, providerId),
  cancelOidcLogin: (profileId: string) => ipcRenderer.invoke("agw:oidc-cancel", profileId),
  logoutOidc: (profileId: string) => ipcRenderer.invoke("agw:oidc-logout", profileId),
  openExternal: (url: string) => ipcRenderer.invoke("agw:open-external", url) as Promise<void>,
  showImageContextMenu: (request: ImageContextMenuRequest) =>
    ipcRenderer.invoke("agw:image-context-menu", request) as Promise<void>,
  openSetup: (baseUrl: string) => ipcRenderer.invoke("agw:open-setup", baseUrl) as Promise<void>,
  setActiveTaskCount: (count: number) =>
    ipcRenderer.invoke("agw:set-active-task-count", count) as Promise<void>,
  prepareUninstall: (request: UninstallRequest) =>
    ipcRenderer.invoke("agw:prepare-uninstall", request) as Promise<UninstallResult>,
  showWindow: () => ipcRenderer.invoke("agw:show-window") as Promise<void>,
  showTurnNotification: (request: TurnNotificationRequest) =>
    ipcRenderer.invoke("agw:show-turn-notification", request) as Promise<void>,
  onNotification: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, frame: DesktopNotificationFrame) =>
      listener(frame);
    ipcRenderer.on("agw:notification", handler);
    return () => ipcRenderer.off("agw:notification", handler);
  },
  quitDesktop: () => ipcRenderer.invoke("agw:quit-desktop") as Promise<void>,

  attachExtensionHost: (hostInstanceId) =>
    ipcRenderer.invoke("agw:attach-extension-host", hostInstanceId),
  listExtensions: () => ipcRenderer.invoke("agw:list-extensions"),
  listMarketplaceExtensions: () => ipcRenderer.invoke("agw:list-marketplace-extensions"),
  prepareMarketplaceInstall: (selection) =>
    ipcRenderer.invoke("agw:prepare-marketplace-install", selection),
  markServerExtensionsUnavailable: (hostInstanceId) =>
    ipcRenderer.invoke("agw:mark-server-extensions-unavailable", hostInstanceId),
  hasServerExtensionRelease: (origin, extensionId, releaseHash) =>
    ipcRenderer.invoke("agw:has-server-extension-release", origin, extensionId, releaseHash),
  syncServerExtensionCatalog: (hostInstanceId, request) =>
    ipcRenderer.invoke("agw:sync-server-extension-catalog", hostInstanceId, request),
  listExtensionRecoveryNotices: () => ipcRenderer.invoke("agw:list-extension-recovery-notices"),
  prepareExtensionInstall: (request) =>
    ipcRenderer.invoke("agw:prepare-extension-install", request),
  approveExtensionInstall: (installId) =>
    ipcRenderer.invoke("agw:approve-extension-install", installId),
  commitExtensionInstall: (installId) =>
    ipcRenderer.invoke("agw:commit-extension-install", installId),
  cancelExtensionInstall: (installId) =>
    ipcRenderer.invoke("agw:cancel-extension-install", installId),
  uninstallExtension: (extensionId, options) =>
    ipcRenderer.invoke("agw:uninstall-extension", extensionId, options),
  setExtensionEnabled: (extensionId, enabled) =>
    ipcRenderer.invoke("agw:set-extension-enabled", extensionId, enabled),
  beginExtensionActivation: (hostInstanceId, extensionId) =>
    ipcRenderer.invoke("agw:begin-extension-activation", hostInstanceId, extensionId),
  endExtensionActivation: (hostInstanceId, extensionId) =>
    ipcRenderer.invoke("agw:end-extension-activation", hostInstanceId, extensionId),
  recordExtensionActivation: (hostInstanceId, extensionId, version) =>
    ipcRenderer.invoke("agw:record-extension-activation", hostInstanceId, extensionId, version),
  releaseExtensionFrameResources: (hostInstanceId, extensionId, frameId) =>
    ipcRenderer.invoke(
      "agw:release-extension-frame-resources",
      hostInstanceId,
      extensionId,
      frameId,
    ),
  releaseExtensionResources: (hostInstanceId, extensionId) =>
    ipcRenderer.invoke("agw:release-extension-resources", hostInstanceId, extensionId),
  resumeExtensions: () => ipcRenderer.invoke("agw:resume-extensions"),
  openExtensionsDirectory: () => ipcRenderer.invoke("agw:open-extensions-directory"),
  openExtensionDataDirectory: (extensionId) =>
    ipcRenderer.invoke("agw:open-extension-data-directory", extensionId),
  cancelExtensionHttpRequest: (requestId) =>
    ipcRenderer.invoke("agw:cancel-extension-http-request", requestId),
  saveExtensionSdkTypes: () => ipcRenderer.invoke("agw:save-extension-sdk-types"),
  reloadExtension: (extensionId) => ipcRenderer.invoke("agw:reload-extension", extensionId),
  confirmHostAction: (request) => ipcRenderer.invoke("agw:confirm-host-action", request),
  dismissHostConfirmation: (clientId) =>
    ipcRenderer.invoke("agw:dismiss-host-confirmation", clientId),
  createExtensionFrame: (hostInstanceId, request) =>
    ipcRenderer.invoke("agw:create-extension-frame", hostInstanceId, request),
  mountExtensionFrame: (frameId, mount) => {
    if (!embedded) throw new Error("Only the workbench can mount an extension iframe.");
    return embedded.mount(frameId, mount);
  },
  updateExtensionFrameLayout: (hostInstanceId, updates) =>
    ipcRenderer.invoke("agw:update-extension-frame-layout", hostInstanceId, updates),
  obscureExtensionFrames: (hostInstanceId, frameIds) =>
    ipcRenderer.invoke("agw:obscure-extension-frames", hostInstanceId, frameIds),
  hideObscuredExtensionFrames: (hostInstanceId, requests) =>
    ipcRenderer.invoke("agw:hide-obscured-extension-frames", hostInstanceId, requests),
  revealExtensionFrames: (hostInstanceId, frameIds) =>
    ipcRenderer.invoke("agw:reveal-extension-frames", hostInstanceId, frameIds),
  focusExtensionFrame: (hostInstanceId, frameId) =>
    ipcRenderer.invoke("agw:focus-extension-frame", hostInstanceId, frameId),
  openExtensionWorkspaceMenu: (hostInstanceId, request) =>
    ipcRenderer.invoke("agw:open-extension-workspace-menu", hostInstanceId, request),
  closeExtensionWorkspaceMenu: (hostInstanceId, id, restoreFocus) =>
    ipcRenderer.invoke("agw:close-extension-workspace-menu", hostInstanceId, id, restoreFocus),
  setExtensionFrameBackground: (hostInstanceId, color) =>
    ipcRenderer.invoke("agw:set-extension-frame-background", hostInstanceId, color),
  destroyExtensionFrame: (hostInstanceId, frameId) =>
    ipcRenderer.invoke("agw:destroy-extension-frame", hostInstanceId, frameId),
  terminateExtensionFrameProcess: (hostInstanceId, frameId) =>
    ipcRenderer.invoke("agw:terminate-extension-frame-process", hostInstanceId, frameId),
  openExtensionFrameDevTools: (hostInstanceId, frameId) =>
    ipcRenderer.invoke("agw:open-extension-frame-dev-tools", hostInstanceId, frameId),

  extensionFileSystem: (caller, request) =>
    ipcRenderer.invoke("agw:extension-file-system", caller, request),
  extensionWatch: (caller, request) => ipcRenderer.invoke("agw:extension-watch", caller, request),
  extensionUnwatch: (caller, watchId) =>
    ipcRenderer.invoke("agw:extension-unwatch", caller, watchId),
  createExtensionFloatingButton: (caller, options) =>
    ipcRenderer.invoke("agw:create-extension-floating-button", caller, options),
  disposeExtensionFloatingButton: (caller, buttonId) =>
    ipcRenderer.invoke("agw:dispose-extension-floating-button", caller, buttonId),
  closeExtensionFloatingPopup: (caller) =>
    ipcRenderer.invoke("agw:close-extension-floating-popup", caller),
  showExtensionOpenDialog: (caller, options) =>
    ipcRenderer.invoke("agw:extension-open-dialog", caller, options),
  showExtensionSaveDialog: (caller, options) =>
    ipcRenderer.invoke("agw:extension-save-dialog", caller, options),
  revealExtensionPath: (caller, uri) =>
    ipcRenderer.invoke("agw:reveal-extension-path", caller, uri),
  extensionHttpRequest: (caller, request) =>
    ipcRenderer.invoke("agw:extension-http-request", caller, request),

  decodeText: (bytes, encoding) => ipcRenderer.invoke("agw:decode-text", bytes, encoding),
  encodeText: (text, options) => ipcRenderer.invoke("agw:encode-text", text, options),
  listTextEncodings: () => ipcRenderer.invoke("agw:list-text-encodings"),

  onExtensionEvent: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, extensionEvent: ExtensionEvent) =>
      listener(extensionEvent);
    ipcRenderer.on("agw:extension-event", handler);
    return () => ipcRenderer.off("agw:extension-event", handler);
  },
};

if (process.isMainFrame) contextBridge.exposeInMainWorld("agwDesktop", bridge);

const floatingChatHost: AgwFloatingChatHostBridge = {
  update: (hostInstanceId, request) =>
    ipcRenderer.invoke("agw:update-floating-chat-button", hostInstanceId, request),
  onOpen: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, owner: string) => listener(owner);
    ipcRenderer.on("agw:floating-chat-open", handler);
    return () => ipcRenderer.off("agw:floating-chat-open", handler);
  },
};
if (process.isMainFrame) contextBridge.exposeInMainWorld("agwFloatingChatHost", floatingChatHost);
