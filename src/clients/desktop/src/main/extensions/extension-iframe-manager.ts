import { randomUUID } from "node:crypto";
import {
  BrowserWindow,
  type IpcMainInvokeEvent,
  ipcMain,
  MessageChannelMain,
  type WebContents,
  type WebFrameMain,
  webFrameMain,
} from "electron";

import type {
  CreateExtensionFrameRequest,
  ExtensionFrameMount,
  ExtensionGrants,
} from "../../shared/contracts";
import type { ExtensionProcessPage } from "../../shared/extension-process";
import { extensionFrameUrl, extensionOrigin } from "../../shared/extension-urls";
import { installWorkspaceCloseShortcut } from "../app-menu";
import { isFloatingChatButtonDrag } from "../floating-chat/floating-chat-button";
import { createFloatingPopupWindow, type FloatingPopupTarget } from "./extension-floating-button";
import type { RegisteredFrame } from "./extension-frame-registry";
import { ExtensionOperationError } from "./extension-ipc-result";
import { isWebPermissionAllowed } from "./extension-network-rules";
import type { ExtensionViewManagerOptions } from "./extension-view-manager";

const HANDSHAKE_TIMEOUT = 15_000;

type EmbeddedPage = {
  frame: RegisteredFrame;
  owner: WebContents;
  hostInstanceId: string;
  mount: ExtensionFrameMount;
  popup: ReturnType<typeof createFloatingPopupWindow> | null;
  root: WebFrameMain | null;
  document: WebFrameMain | null;
  navigating: boolean;
  hello: boolean;
  connected: boolean;
  started: number;
  timeout: ReturnType<typeof setTimeout>;
};

type EmbeddedViewOptions = Pick<
  ExtensionViewManagerOptions,
  "getMainWindow" | "registry" | "emit" | "attachPage" | "onPageReplaced"
> & {
  hostOrigin: string;
  containerUrl: string;
  popupPreloadPath: string;
  pauseHeartbeat(frameId: string, pageId: string, paused: boolean): void;
  log(message: string): void;
};

/** 由可信顶层发起一次导航，再按 Electron 节点及文档交付页面端口。
 * Allows one navigation from the trusted top frame and delivers the page port to the registered document.
 */
export class ExtensionIframeManager {
  private readonly pages = new Map<string, EmbeddedPage>();
  private readonly mounts = new Map<string, EmbeddedPage>();
  private readonly windows = new WeakSet<WebContents>();

  public constructor(private readonly options: EmbeddedViewOptions) {}

  public create(
    hostInstanceId: string,
    request: CreateExtensionFrameRequest,
    title: string,
    grants: ExtensionGrants,
    popupTarget?: FloatingPopupTarget,
  ): ExtensionFrameMount | void {
    const main = this.options.getMainWindow();
    if (!main || main.isDestroyed()) throw new Error("The main window is unavailable.");
    if (!request.entry || this.options.registry.get(request.frameId))
      throw new Error("The iframe entry or frame id is invalid.");
    const popup = popupTarget
      ? createFloatingPopupWindow(popupTarget, request.backgroundColor, {
          session: main.webContents.session,
          preload: this.options.popupPreloadPath,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          navigateOnDragDrop: false,
        })
      : null;
    const owner = popup?.window.webContents ?? main.webContents;
    const frame = this.options.registry.register({ ...request, webContentsId: owner.id }, true);
    this.options.registry.approveGrants(frame.frameId, grants);
    const allowedFeatures = ["fullscreen"];
    if (grants.permissions.includes("clipboard.read")) allowedFeatures.push("clipboard-read");
    if (grants.permissions.includes("clipboard.write")) allowedFeatures.push("clipboard-write");
    const mount = {
      mountId: randomUUID(),
      url: extensionFrameUrl(
        request.instanceId,
        request.extensionId,
        request.releaseHash,
        request.entry,
      ),
      title,
      allow: allowedFeatures.map((feature) => `${feature} 'src'`).join("; "),
    };
    const page: EmbeddedPage = {
      frame,
      owner,
      mount,
      popup,
      hostInstanceId,
      root: null,
      document: null,
      navigating: false,
      hello: false,
      connected: false,
      started: performance.now(),
      timeout: setTimeout(
        () => this.fail(frame.frameId, "HANDSHAKE_TIMEOUT", "The iframe did not connect in time."),
        HANDSHAKE_TIMEOUT,
      ),
    };
    this.pages.set(frame.frameId, page);
    this.mounts.set(mount.mountId, page);
    this.watchWindow(owner);
    if (!popup) return mount;
    owner.setWindowOpenHandler(() => ({ action: "deny" }));
    owner.ipc.on("agw:extension-popup-drag", (event, drag: unknown) => {
      if (
        page.connected &&
        this.isCurrent(page) &&
        this.isOwner(event, page) &&
        isFloatingChatButtonDrag(drag)
      )
        popup.drag(drag);
    });
    popup.window.once("closed", () => {
      if (this.destroy(frame.frameId))
        this.options.emit({
          type: "floating-popup-closed",
          extensionId: frame.instanceId,
          frameId: frame.frameId,
        });
    });
    void popup.window
      .loadURL(this.options.containerUrl)
      .catch(() => this.fail(frame.frameId, "LOAD_FAILED", "The floating popup could not load."));
  }

  public registerIpc(): void {
    ipcMain.handle("agw:extension-popup-mount", (event) => {
      const page = [...this.mounts.values()].find(
        (item) => item.popup && item.owner === event.sender,
      );
      if (!page || !this.isOwner(event, page)) throw new Error("Invalid floating popup host.");
      return { frameId: page.frame.frameId, mount: page.mount };
    });
    ipcMain.handle("agw:bind-extension-iframe", (event, mountId: string, frameToken: string) => {
      const page = this.mounts.get(mountId);
      if (!page || !this.isOwner(event, page) || typeof frameToken !== "string")
        throw new Error("The iframe mount is unavailable.");
      const root = event.sender.mainFrame;
      const frame = webFrameMain.fromFrameToken(root.processId, frameToken);
      if (
        !frame ||
        frame.parent !== root ||
        frame.processId !== root.processId ||
        (frame.url !== "" && frame.url !== "about:blank") ||
        !this.options.registry.bindEmbedded(page.frame.frameId, frame.frameTreeNodeId)
      )
        throw new Error("The initial iframe could not be verified.");
      this.mounts.delete(mountId);
      page.root = root;
    });
    ipcMain.handle("agw:extension-iframe-hello", (event, frameId: string, mountId: string) => {
      const page = this.pages.get(frameId);
      if (
        !page ||
        page.mount.mountId !== mountId ||
        page.hello ||
        !page.root ||
        !this.isOwner(event, page) ||
        page.root !== event.senderFrame
      )
        throw new Error("The iframe handshake is unavailable.");
      page.hello = true;
      this.connect(page);
    });
    ipcMain.on("agw:extension-iframe-removed", (event, frameId: string, mountId: string) => {
      const page = this.pages.get(frameId);
      if (page && page.mount.mountId === mountId && this.isOwner(event, page))
        this.fail(frameId, "LOAD_FAILED", "The iframe was removed.");
    });
  }

  public watchWindow(owner: WebContents): void {
    if (this.windows.has(owner)) return;
    this.windows.add(owner);
    const window = BrowserWindow.fromWebContents(owner);
    if (window) {
      installWorkspaceCloseShortcut(owner, window, () => {
        const page = this.pageFor(owner.id, owner.focusedFrame);
        return !!page?.connected && !page.popup && this.isCurrent(page);
      });
      const update = () => this.updateHeartbeats(owner);
      window.on("show", update);
      window.on("hide", update);
      window.on("minimize", update);
      window.on("restore", update);
    }
    owner.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) {
        if (event.initiator && event.initiator !== owner.mainFrame) event.preventDefault();
        return;
      }
      const page = this.pageFor(owner.id, event.frame);
      if (
        !page ||
        page.navigating ||
        page.document ||
        page.mount.url !== event.url ||
        page.root !== owner.mainFrame ||
        event.initiator !== page.root ||
        !page.frame.approvedGrants
      ) {
        event.preventDefault();
        return;
      }
      page.navigating = true;
    });
    owner.on("will-redirect", (event) => {
      if (!event.isMainFrame) event.preventDefault();
    });
    owner.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "Escape" || input.isComposing) return;
      const page = this.pageFor(owner.id, owner.focusedFrame);
      if (!page?.connected || !this.isCurrent(page)) return;
      const { frame } = page;
      if (page.popup) {
        event.preventDefault();
        this.closePopup(frame.frameId);
      } else if (frame.kind === "workspaceDialog" && frame.pageId) {
        event.preventDefault();
        this.options.emit({
          type: "iframe-dialog-escape",
          extensionId: frame.instanceId,
          frameId: frame.frameId,
          pageId: frame.pageId,
        });
      }
    });
    owner.on(
      "did-frame-navigate",
      (_event, url, _code, _text, isMainFrame, processId, routingId) => {
        if (isMainFrame) return;
        const frame = webFrameMain.fromId(processId, routingId);
        const page = this.pageFor(owner.id, frame);
        if (!page || !frame) return;
        if (
          !page.navigating ||
          page.document ||
          url !== page.mount.url ||
          frame.parent !== page.root ||
          frame.origin !== extensionOrigin(page.frame.instanceId) ||
          !page.frame.approvedGrants ||
          !this.options.registry.commitEmbedded(page.frame.frameId)
        ) {
          this.fail(
            page.frame.frameId,
            "LOAD_FAILED",
            "The iframe document could not be verified.",
          );
          return;
        }
        page.document = frame;
        this.connect(page);
      },
    );
    owner.on(
      "did-fail-load",
      (_event, code, _description, _url, isMainFrame, processId, routingId) => {
        if (isMainFrame || code === -3) return;
        const page = this.pageFor(owner.id, webFrameMain.fromId(processId, routingId));
        if (page)
          this.fail(page.frame.frameId, "LOAD_FAILED", `The iframe failed to load (${code}).`);
      },
    );
    owner.once("destroyed", () => {
      for (const page of this.pages.values()) {
        if (page.owner === owner && !page.popup) this.destroy(page.frame.frameId);
      }
    });
  }

  public allowRequest(details: Electron.OnBeforeRequestListenerDetails): boolean {
    const { initiatorOrigin, webContentsId, url, resourceType } = details;
    const frame = details.frame && !details.frame.isDestroyed() ? details.frame : null;
    const extensionTarget = url.startsWith("agw-extension:");
    const extensionSource =
      initiatorOrigin?.startsWith("agw-extension:") || frame?.origin.startsWith("agw-extension:");
    if (!extensionTarget && !extensionSource) {
      if (!details.webContents || !this.windows.has(details.webContents)) return true;
      if (frame?.parent || initiatorOrigin === "null") return false;
      if (frame || initiatorOrigin) return true;
      const target = new URL(url);
      return (
        resourceType === "mainFrame" &&
        `${target.protocol}//${target.host}` === this.options.hostOrigin
      );
    }
    const page = this.pageFor(webContentsId, frame);
    if (
      !page ||
      !frame ||
      frame.isDestroyed() ||
      !page.frame.approvedGrants ||
      frame.parent !== page.root
    )
      return false;
    if (resourceType === "subFrame")
      return page.navigating && !page.document && page.mount.url === url;
    const origin = extensionOrigin(page.frame.instanceId);
    // 子文档可能在主进程收到提交事件前请求模块。The child can request modules before the main process observes its commit.
    if (
      initiatorOrigin !== origin ||
      !page.navigating ||
      (page.document && (page.document !== frame || frame.origin !== origin)) ||
      resourceType === "mainFrame"
    )
      return false;
    return (
      url.startsWith(`${origin}/`) || url.startsWith(`blob:${origin}/`) || url.startsWith("data:")
    );
  }

  public allowPermission(
    contents: WebContents | null,
    permission: string,
    requestingUrl: string | undefined,
    isMainFrame: boolean,
    requestingOrigin?: string,
  ): boolean {
    if (!contents || !requestingUrl) return false;
    if (isMainFrame)
      return (
        contents === this.options.getMainWindow()?.webContents &&
        contents.mainFrame.origin === this.options.hostOrigin &&
        (!requestingOrigin || requestingOrigin === this.options.hostOrigin)
      );
    const pages = [...this.pages.values()].filter(
      (page) =>
        page.owner === contents &&
        page.document?.url === requestingUrl &&
        page.connected &&
        this.isCurrent(page) &&
        (!requestingOrigin || requestingOrigin === extensionOrigin(page.frame.instanceId)),
    );
    const focused = pages.find((page) => page.document === contents.focusedFrame);
    if (focused)
      return isWebPermissionAllowed(permission, focused.frame.approvedGrants!.permissions);
    return (
      pages.length > 0 &&
      pages.every((page) =>
        isWebPermissionAllowed(permission, page.frame.approvedGrants!.permissions),
      )
    );
  }

  public activeReleaseHash(instanceId: string): string | null | undefined {
    return [...this.pages.values()].find(
      (page) =>
        page.frame.instanceId === instanceId && page.frame.approvedGrants && page.navigating,
    )?.frame.releaseHash;
  }

  public has(frameId: string): boolean {
    return this.pages.has(frameId);
  }

  public isCurrentPage(frameId: string): boolean {
    const page = this.pages.get(frameId);
    return !!page?.connected && this.isCurrent(page);
  }

  public revalidatePages(): void {
    for (const page of this.pages.values()) {
      if (page.connected && !this.isCurrent(page))
        this.fail(
          page.frame.frameId,
          "LOAD_FAILED",
          "The extension iframe is unavailable after resuming.",
        );
    }
  }

  public focusPopup(frameId: string): boolean {
    const popup = this.pages.get(frameId)?.popup;
    if (!popup || popup.window.isDestroyed() || popup.anchor.isDestroyed()) return false;
    popup.position();
    popup.window.show();
    popup.window.focus();
    popup.window.webContents.send("agw:focus-extension-iframe", frameId);
    return true;
  }

  public openDevTools(frameId: string): boolean {
    const page = this.pages.get(frameId);
    if (!page || page.owner.isDestroyed()) return false;
    page.owner.openDevTools({ mode: "detach" });
    return true;
  }

  public closePopup(frameId: string): void {
    const popup = this.pages.get(frameId)?.popup;
    if (popup && !popup.window.isDestroyed()) popup.window.close();
  }

  public closePopupsFor(anchor: BrowserWindow): void {
    for (const page of this.pages.values())
      if (page.popup?.anchor === anchor) this.closePopup(page.frame.frameId);
  }

  public destroy(frameId: string): boolean {
    const page = this.pages.get(frameId);
    if (!page) return false;
    this.pages.delete(frameId);
    this.mounts.delete(page.mount.mountId);
    this.options.registry.unregister(frameId);
    clearTimeout(page.timeout);
    if (page.frame.pageId) this.options.onPageReplaced(page.frame, page.frame.pageId);
    const root = page.root;
    if (root && !page.owner.isDestroyed() && !page.owner.isCrashed() && !root.isDestroyed())
      root.send("agw:remove-extension-iframe", frameId, page.mount.mountId);
    if (page.popup && !page.popup.window.isDestroyed()) page.popup.window.destroy();
    return true;
  }

  public destroyExtension(instanceId: string): void {
    for (const page of this.pages.values())
      if (page.frame.instanceId === instanceId) this.destroy(page.frame.frameId);
  }

  public destroyAll(): void {
    for (const frameId of this.pages.keys()) this.destroy(frameId);
  }

  public fail(frameId: string, code: string, message: string): void {
    const page = this.pages.get(frameId);
    if (page && this.destroy(frameId)) {
      this.options.log(
        `Extension ${page.frame.instanceId} ${page.frame.kind} iframe ${code} after ${Math.round(performance.now() - page.started)} ms`,
      );
      this.options.emit({
        type: "frame-failed",
        extensionId: page.frame.instanceId,
        frameId,
        code,
        message,
      });
    }
  }

  private updateHeartbeats(owner: WebContents): void {
    const window = BrowserWindow.fromWebContents(owner);
    if (!window) return;
    const paused = !window.isVisible() || window.isMinimized();
    for (const page of this.pages.values()) {
      if (page.owner !== owner || !page.connected || !page.frame.pageId) continue;
      if (!paused && !this.isCurrent(page)) {
        this.fail(
          page.frame.frameId,
          "LOAD_FAILED",
          "The extension iframe is unavailable after resuming.",
        );
        continue;
      }
      this.options.pauseHeartbeat(page.frame.frameId, page.frame.pageId, paused);
    }
  }

  private pageFor(contentsId: number | undefined, frame: WebFrameMain | null | undefined) {
    if (!contentsId || !frame || frame.isDestroyed()) return undefined;
    const registered = this.options.registry.findEmbedded(contentsId, frame.frameTreeNodeId);
    return registered && this.pages.get(registered.frameId);
  }

  private isOwner(event: Electron.IpcMainEvent | IpcMainInvokeEvent, page: EmbeddedPage): boolean {
    return (
      this.options.registry.isCurrentHost(page.hostInstanceId) &&
      event.sender === page.owner &&
      event.senderFrame !== null &&
      event.senderFrame === page.owner.mainFrame &&
      event.senderFrame.origin === this.options.hostOrigin &&
      (page.popup
        ? event.senderFrame.url === this.options.containerUrl
        : this.options.getMainWindow()?.webContents === page.owner)
    );
  }

  private isCurrent(page: EmbeddedPage): boolean {
    const { document, owner, root, frame } = page;
    return (
      !!frame.approvedGrants &&
      this.options.registry.isCurrentHost(page.hostInstanceId) &&
      !!document &&
      !document.isDestroyed() &&
      !owner.isDestroyed() &&
      owner.mainFrame === root &&
      document.parent === root &&
      document.origin === extensionOrigin(frame.instanceId)
    );
  }

  private connect(page: EmbeddedPage): void {
    const { owner, frame, mount } = page;
    if (!page.hello || !frame.pageId || page.connected || !this.isCurrent(page)) return;
    const main = this.options.getMainWindow();
    if (!main || main.isDestroyed())
      throw new ExtensionOperationError("ERR_FRAME_GONE", "The workbench is unavailable.");
    const window = BrowserWindow.fromWebContents(owner);
    const identity: ExtensionProcessPage = {
      type: "agw:extension-port",
      extensionId: frame.extensionId,
      instanceId: frame.instanceId,
      origin: frame.origin,
      releaseHash: frame.releaseHash,
      frameId: frame.frameId,
      pageId: frame.pageId,
      kind: frame.kind,
      heartbeatPaused: !window?.isVisible() || window.isMinimized(),
    };
    const { port1, port2 } = new MessageChannelMain();
    try {
      this.options.attachPage(identity, port1);
      page.connected = true;
      owner.mainFrame.postMessage(
        "agw:extension-iframe-port",
        { frameId: frame.frameId, mountId: mount.mountId },
        [port2],
      );
      main.webContents.send("agw:extension-port", identity);
      clearTimeout(page.timeout);
    } catch {
      port1.close();
      port2.close();
      this.fail(frame.frameId, "EXTENSION_HOST_UNAVAILABLE", "The iframe port could not connect.");
    }
  }
}
