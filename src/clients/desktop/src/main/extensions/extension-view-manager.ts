import {
  BrowserWindow,
  type IpcMainEvent,
  MessageChannelMain,
  type MessagePortMain,
  WebContentsView,
} from "electron";
import type { WorkspaceMenuAnchor } from "@agw/extension-sdk";

import type {
  CreateExtensionFrameRequest,
  ExtensionEvent,
  ExtensionFrameLayoutUpdate,
  ExtensionFrameObscureRequest,
  ExtensionFrameSnapshot,
  OpenExtensionWorkspaceMenu,
} from "../../shared/contracts";
import type { HostPermission } from "../../shared/extension-host-permissions";
import type { ExtensionProcessPage } from "../../shared/extension-process";
import { installWorkspaceCloseShortcut } from "../app-menu";
import {
  FLOATING_POPUP_MIN_SIZE,
  floatingPopupBounds,
  setFloatingButtonExpanded,
} from "./extension-floating-button";
import type { ExtensionSessionFactory } from "./extension-session";
import { type ExtensionFrameRegistry, type RegisteredFrame } from "./extension-frame-registry";
import { FrameVisibility } from "./extension-frame-visibility";
import { extensionSessionId } from "./extension-session-identity";
import { EXTENSION_SCHEME, isNavigationAllowed } from "./extension-network-rules";
import { serverExtensionOriginUrl, serverExtensionReleaseUrl } from "../../shared/extension-urls";

export type ExtensionViewManagerOptions = {
  getMainWindow(): BrowserWindow | null;
  registry: ExtensionFrameRegistry;
  sessions: ExtensionSessionFactory;
  preloadPath: string;
  apiVersion(instanceId: string, releaseHash: string | null): number;
  hostPermissions(instanceId: string, webContentsId?: number): readonly HostPermission[];
  attachPage(page: ExtensionProcessPage, port: MessagePortMain): void;
  emit(event: ExtensionEvent): void;
  /** 旧页面被替换：主进程释放它的监听与请求。An old page was replaced: release its watchers and requests. */
  onPageReplaced(frame: RegisteredFrame, pageId: string): void;
  onViewAdded?(): void;
};

type FloatingPopupTarget = {
  anchor: BrowserWindow;
  title: string;
  width: number;
  height: number;
  resizable: boolean;
};

type FrameView = {
  frameId: string;
  instanceId: string;
  extensionId: string;
  origin: CreateExtensionFrameRequest["origin"];
  releaseHash: string | null;
  sessionId: string;
  kind: CreateExtensionFrameRequest["kind"];
  view: WebContentsView;
  visibility: FrameVisibility;
  inWindow: boolean;
  popup:
    | (FloatingPopupTarget & { window: BrowserWindow; anchoredBounds: Electron.Rectangle | null })
    | null;
  osProcessId: number;
};

type WorkspaceMenuOwner = { frame: FrameView; pageId: string; window: BrowserWindow };

const JPEG_QUALITY = 85;

/** 主进程持有的 extension frame。Extension frames owned by the main process. */
export class ExtensionViewManager {
  private readonly frames = new Map<string, FrameView>();
  private readonly terminatedProcesses = new Set<number>();
  private workspaceMenu: (WorkspaceMenuOwner & { id: number }) | null = null;
  private workspaceMenuFocus: WorkspaceMenuOwner | null = null;

  public constructor(private readonly options: ExtensionViewManagerOptions) {}

  public get(frameId: string): FrameView | undefined {
    return this.frames.get(frameId);
  }

  public list(): FrameView[] {
    return [...this.frames.values()];
  }

  public create(request: CreateExtensionFrameRequest, popupTarget?: FloatingPopupTarget): void {
    const window = this.options.getMainWindow();
    if (!window || window.isDestroyed()) throw new Error("The main window is not available.");
    if (this.frames.has(request.frameId))
      throw new Error(`Frame ${request.frameId} already exists.`);
    const isBackground = request.kind === "background";
    if (isBackground !== (request.entry === null))
      throw new Error("Only background frames have no entry.");
    const sessionId = extensionSessionId(request.instanceId);

    const view = new WebContentsView({
      webPreferences: {
        session: this.options.sessions.get(sessionId),
        preload: this.options.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        // background 不在窗口中，关闭节流以保证定时器正常运行。Background is not in the window, so throttling is off.
        backgroundThrottling: !isBackground,
      },
    });
    const contents = view.webContents;
    contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    let popup: FrameView["popup"] = null;
    if (popupTarget) {
      const bounds = floatingPopupBounds(popupTarget.anchor, popupTarget.width, popupTarget.height);
      const { resizable } = popupTarget;
      popup = {
        ...popupTarget,
        anchoredBounds: null,
        window: new BrowserWindow({
          ...bounds,
          title: popupTarget.title,
          show: false,
          frame: false,
          transparent: !resizable,
          backgroundColor: resizable ? request.backgroundColor : "#00000000",
          alwaysOnTop: true,
          skipTaskbar: true,
          resizable,
          fullscreenable: false,
          ...(resizable && {
            maximizable: false,
            minWidth: Math.min(bounds.width, FLOATING_POPUP_MIN_SIZE.width),
            minHeight: Math.min(bounds.height, FLOATING_POPUP_MIN_SIZE.height),
          }),
        }),
      };
    }

    const frame: FrameView = {
      frameId: request.frameId,
      instanceId: request.instanceId,
      extensionId: request.extensionId,
      origin: request.origin,
      releaseHash: request.releaseHash,
      sessionId,
      kind: request.kind,
      view,
      visibility: new FrameVisibility(),
      inWindow: !isBackground && !popup,
      popup,
      osProcessId: 0,
    };
    this.frames.set(request.frameId, frame);
    this.options.registry.register({
      frameId: request.frameId,
      instanceId: request.instanceId,
      extensionId: request.extensionId,
      origin: request.origin,
      releaseHash: request.releaseHash,
      kind: request.kind,
      viewId: request.viewId,
      webContentsId: contents.id,
    });
    this.attachListeners(frame);

    if (popup) {
      const { window: popupWindow, anchor } = popup;
      view.setBackgroundColor("#00000000");
      popupWindow.contentView.addChildView(view);
      const fillPopup = () => {
        const [width, height] = popupWindow.getContentSize();
        view.setBounds({ x: 0, y: 0, width, height });
      };
      fillPopup();
      popupWindow.on("resize", fillPopup);
      const followAnchor = () => {
        if (popupWindow.isVisible()) this.positionFloatingPopup(frame);
      };
      anchor.on("move", followAnchor);
      popupWindow.on("show", () => setFloatingButtonExpanded(anchor, true));
      popupWindow.once("closed", () => {
        anchor.off("move", followAnchor);
        setFloatingButtonExpanded(anchor, false);
        if (!this.frames.has(frame.frameId)) return;
        this.options.emit({
          type: "floating-popup-closed",
          extensionId: frame.instanceId,
          frameId: frame.frameId,
        });
      });
    } else if (frame.inWindow) {
      if (frame.kind !== "workspaceDialog") installWorkspaceCloseShortcut(contents, window);
      view.setBackgroundColor(
        frame.kind === "workspaceDialog" ? "#00000000" : request.backgroundColor,
      );
      view.setVisible(false);
      window.contentView.addChildView(view);
      this.options.onViewAdded?.();
      const dialog = this.list().findLast(
        (item) => item.kind === "workspaceDialog" && item.view.getVisible(),
      );
      if (dialog) window.contentView.addChildView(dialog.view);
    }
    const url =
      request.releaseHash === null
        ? new URL(
            isBackground ? "__agw/background.html" : request.entry!,
            `${EXTENSION_SCHEME}://${sessionId}/`,
          ).toString()
        : isBackground
          ? new URL(
              `/__agw/releases/${request.releaseHash}/${request.extensionId}/__agw/background.html`,
              serverExtensionOriginUrl(request.instanceId),
            ).toString()
          : serverExtensionReleaseUrl(
              request.instanceId,
              request.extensionId,
              request.releaseHash,
              request.entry!,
            );
    contents.loadURL(url).catch((error: Error) => {
      if (!this.frames.has(request.frameId)) return;
      this.options.emit({
        type: "frame-failed",
        extensionId: request.instanceId,
        frameId: request.frameId,
        code: "LOAD_FAILED",
        message: error.message,
      });
    });
  }

  /** `agw-extension:hello`：核对 API 版本，生成 pageId 并交付端口。Checks the API version, creates the pageId and hands out ports. */
  public handleHello(event: IpcMainEvent, payload: unknown): void {
    const contents = event.sender;
    if (event.senderFrame === null || event.senderFrame !== contents.mainFrame) return;
    const registered = this.options.registry.findByWebContents(contents.id);
    const frame = registered ? this.frames.get(registered.frameId) : undefined;
    if (!registered || !frame) return;

    const apiVersion = (payload as { manifestVersion?: unknown } | null)?.manifestVersion;
    const expected = this.options.apiVersion(registered.instanceId, registered.releaseHash);
    if (apiVersion !== expected) {
      this.destroy(registered.frameId);
      this.options.emit({
        type: "frame-failed",
        extensionId: registered.instanceId,
        frameId: registered.frameId,
        code: "MANIFEST_VERSION_MISMATCH",
        message: `The page uses Desktop API version ${String(apiVersion)}, but the manifest declares ${expected}.`,
      });
      return;
    }

    const hello = this.options.registry.recordHello(contents.id);
    if (!hello) return;
    if (hello.replacement)
      this.pageReplaced(hello.replacement.frame, hello.replacement.replacedPageId);
    frame.osProcessId = contents.getOSProcessId();

    const window = this.options.getMainWindow();
    if (!window || window.isDestroyed()) return;
    const { port1, port2 } = new MessageChannelMain();
    const page = {
      type: "agw:extension-port",
      extensionId: registered.extensionId,
      instanceId: registered.instanceId,
      origin: registered.origin,
      releaseHash: registered.releaseHash,
      frameId: registered.frameId,
      pageId: hello.pageId,
      kind: registered.kind,
    } as const;
    try {
      this.options.attachPage(page, port1);
    } catch (error) {
      port2.close();
      this.options.emit({
        type: "frame-failed",
        extensionId: registered.instanceId,
        frameId: registered.frameId,
        code: "EXTENSION_HOST_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    window.webContents.send("agw:extension-port", page);
    contents.postMessage("agw-extension:port", null, [port2]);
  }

  /** 页面中被 CSP 拒绝的网络请求记录为被拦截的请求。Network requests refused by the page CSP become blocked requests. */
  public handleCspViolation(event: IpcMainEvent, payload: unknown): void {
    const contents = event.sender;
    if (event.senderFrame === null || event.senderFrame !== contents.mainFrame) return;
    const registered = this.options.registry.findByWebContents(contents.id);
    if (!registered) return;
    const { blockedUri, directive } = (payload ?? {}) as {
      blockedUri?: unknown;
      directive?: unknown;
    };
    if (typeof blockedUri !== "string" || typeof directive !== "string") return;
    let url: URL;
    try {
      url = new URL(blockedUri);
    } catch {
      return;
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return;
    this.options.emit({
      type: "request-blocked",
      extensionId: registered.instanceId,
      url: blockedUri,
      resourceType: directive,
      reason: "host-not-permitted",
    });
  }

  public updateLayout(updates: readonly ExtensionFrameLayoutUpdate[]): void {
    const window = this.options.getMainWindow();
    if (!window || window.isDestroyed()) return;
    const zoom = window.webContents.getZoomFactor();
    for (const update of updates) {
      const frame = this.frames.get(update.frameId);
      if (!frame || !frame.inWindow) continue;
      const bounds = {
        x: Math.round(update.bounds.x * zoom),
        y: Math.round(update.bounds.y * zoom),
        width: Math.max(0, Math.round(update.bounds.width * zoom)),
        height: Math.max(0, Math.round(update.bounds.height * zoom)),
      };
      if (this.workspaceMenu?.frame === frame) {
        const previous = frame.view.getBounds();
        if (
          !update.visible ||
          previous.x !== bounds.x ||
          previous.y !== bounds.y ||
          previous.width !== bounds.width ||
          previous.height !== bounds.height
        ) {
          this.dismissWorkspaceMenu();
        }
      }
      if (!update.visible && this.workspaceMenuFocus?.frame === frame)
        this.clearWorkspaceMenuFocus();
      frame.view.setBounds(bounds);
      if (frame.kind === "workspaceDialog" && update.visible && !frame.view.getVisible())
        window.contentView.addChildView(frame.view);
      frame.view.setVisible(frame.visibility.setLayoutVisible(update.visible));
    }
  }

  /**
   * 截取被遮挡 view 的截图，view 仍然显示；宿主画出截图后调用 `hideObscured`。没有截图时直接隐藏。
   * Captures obscured views while they still show; the host calls `hideObscured` once it painted the snapshot.
   * Without a snapshot the view hides at once.
   */
  public obscure(frameIds: readonly string[]): Promise<ExtensionFrameSnapshot[]> {
    return Promise.all(
      frameIds.map(async (frameId): Promise<ExtensionFrameSnapshot> => {
        const frame = this.frames.get(frameId);
        if (!frame || !frame.inWindow) return { frameId, snapshot: null, token: 0 };
        const token = frame.visibility.beginObscure();
        const hideNow = () => {
          if (frame.visibility.hide(token)) frame.view.setVisible(frame.visibility.visible);
        };
        if (!frame.view.getVisible()) {
          hideNow();
          return { frameId, snapshot: null, token };
        }
        let image: Electron.NativeImage;
        try {
          image = await frame.view.webContents.capturePage();
        } catch (error) {
          console.error(`Unable to capture extension frame ${frameId}.`, error);
          hideNow();
          return { frameId, snapshot: null, token };
        }
        if (!this.frames.has(frameId) || !frame.visibility.completeObscure(token)) {
          return { frameId, snapshot: null, token };
        }
        const snapshot =
          frame.kind === "workspaceDialog"
            ? `data:image/png;base64,${image.toPNG().toString("base64")}`
            : `data:image/jpeg;base64,${image.toJPEG(JPEG_QUALITY).toString("base64")}`;
        return {
          frameId,
          snapshot,
          token,
        };
      }),
    );
  }

  /** 宿主画出截图后隐藏 view；过期的请求不生效。Hides views once the host painted their snapshots; stale requests are ignored. */
  public hideObscured(requests: readonly ExtensionFrameObscureRequest[]): void {
    for (const request of requests) {
      const frame = this.frames.get(request.frameId);
      if (!frame || !frame.inWindow) continue;
      if (frame.visibility.hide(request.token)) frame.view.setVisible(frame.visibility.visible);
    }
  }

  public reveal(frameIds: readonly string[]): void {
    for (const frameId of frameIds) {
      const frame = this.frames.get(frameId);
      if (!frame || !frame.inWindow) continue;
      frame.view.setVisible(frame.visibility.reveal());
      if (this.workspaceMenuFocus?.frame === frame) this.restoreWorkspaceMenuFocus();
    }
  }

  public openWorkspaceMenu(request: OpenExtensionWorkspaceMenu): WorkspaceMenuAnchor | null {
    const { frameId, pageId, id, anchor } = request;
    const window = this.options.getMainWindow();
    const frame = this.frames.get(frameId);
    if (
      !window ||
      window.isDestroyed() ||
      !window.isFocused() ||
      !frame?.inWindow ||
      !frame.view.getVisible() ||
      !this.options.registry.isCurrentPage(frameId, pageId)
    )
      return null;

    // 原生视图的 bounds 使用 DIP，锚点在两个页面中使用各自的 CSS 像素。
    // Native view bounds use DIP; the anchor uses the CSS pixels of each page.
    const bounds = frame.view.getBounds();
    const viewZoom = frame.view.webContents.getZoomFactor();
    const hostZoom = window.webContents.getZoomFactor();
    const x = anchor.x * viewZoom;
    const y = anchor.y * viewZoom;
    let position: WorkspaceMenuAnchor;
    if (anchor.kind === "point") {
      if (x < 0 || y < 0 || x > bounds.width || y > bounds.height) return null;
      position = { kind: "point", x: (bounds.x + x) / hostZoom, y: (bounds.y + y) / hostZoom };
    } else {
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      const right = Math.min(bounds.width, x + anchor.width * viewZoom);
      const bottom = Math.min(bounds.height, y + anchor.height * viewZoom);
      if (right <= left || bottom <= top) return null;
      position = {
        kind: "rect",
        x: (bounds.x + left) / hostZoom,
        y: (bounds.y + top) / hostZoom,
        width: (right - left) / hostZoom,
        height: (bottom - top) / hostZoom,
      };
    }

    this.dismissWorkspaceMenu();
    this.workspaceMenu = { frame, pageId, window, id };
    window.once("blur", this.dismissWorkspaceMenu);
    window.webContents.focus();
    return position;
  }

  public closeWorkspaceMenu(id: number, restoreFocus: boolean): boolean {
    const menu = this.workspaceMenu;
    if (menu?.id !== id) return false;
    this.workspaceMenu = null;
    menu.window.off("blur", this.dismissWorkspaceMenu);
    if (restoreFocus) {
      this.workspaceMenuFocus = menu;
      if (menu.frame.visibility.isObscured) {
        menu.window.webContents.on("input-event", this.cancelWorkspaceMenuFocusOnInput);
        menu.window.once("blur", this.clearWorkspaceMenuFocus);
      } else {
        this.restoreWorkspaceMenuFocus();
      }
    }
    return true;
  }

  private dismissWorkspaceMenu = (): void => {
    this.clearWorkspaceMenuFocus();
    const menu = this.workspaceMenu;
    if (!menu) return;
    this.closeWorkspaceMenu(menu.id, false);
    this.options.emit({
      type: "workspace-menu-dismissed",
      extensionId: menu.frame.instanceId,
      id: menu.id,
    });
  };

  private cancelWorkspaceMenuFocusOnInput = (_event: Electron.Event, input: Electron.InputEvent) => {
    if (input.type === "mouseDown" || input.type === "keyDown") this.clearWorkspaceMenuFocus();
  };

  private clearWorkspaceMenuFocus = (): void => {
    const owner = this.workspaceMenuFocus;
    this.workspaceMenuFocus = null;
    if (owner && !owner.window.isDestroyed()) {
      owner.window.webContents.off("input-event", this.cancelWorkspaceMenuFocusOnInput);
      owner.window.off("blur", this.clearWorkspaceMenuFocus);
    }
  };

  private restoreWorkspaceMenuFocus(): void {
    const owner = this.workspaceMenuFocus;
    this.clearWorkspaceMenuFocus();
    if (
      owner &&
      !owner.window.isDestroyed() &&
      owner.window.isFocused() &&
      owner.window.webContents.isFocused() &&
      this.options.registry.isCurrentPage(owner.frame.frameId, owner.pageId)
    ) {
      this.focus(owner.frame.frameId);
    }
  }

  public focus(frameId: string): void {
    const frame = this.frames.get(frameId);
    if (frame?.popup) {
      const { anchor, window } = frame.popup;
      if (anchor.isDestroyed() || window.isDestroyed()) return;
      this.positionFloatingPopup(frame);
      window.show();
      window.focus();
      frame.view.webContents.focus();
      return;
    }
    if (
      !frame ||
      !frame.inWindow ||
      !frame.view.getVisible() ||
      frame.view.webContents.isDestroyed()
    )
      return;
    frame.view.webContents.focus();
  }

  private positionFloatingPopup(frame: FrameView): void {
    const popup = frame.popup;
    if (!popup || popup.anchor.isDestroyed() || popup.window.isDestroyed()) return;
    const current = popup.window.getBounds();
    const anchored = popup.anchoredBounds;
    if (
      popup.resizable &&
      anchored &&
      (current.x !== anchored.x ||
        current.y !== anchored.y ||
        current.width !== anchored.width ||
        current.height !== anchored.height)
    )
      return;

    const bounds = floatingPopupBounds(popup.anchor, popup.width, popup.height);
    if (current.width === bounds.width && current.height === bounds.height) {
      popup.window.setPosition(bounds.x, bounds.y);
    } else {
      popup.window.setBounds(bounds);
    }
    popup.anchoredBounds = popup.window.getBounds();
  }

  public setBackground(color: string): void {
    for (const frame of this.frames.values()) {
      if (frame.inWindow && frame.kind !== "workspaceDialog") frame.view.setBackgroundColor(color);
    }
  }

  public closeFloatingPopup(frameId: string): void {
    const window = this.frames.get(frameId)?.popup?.window;
    if (window && !window.isDestroyed()) window.close();
  }

  public closeFloatingPopupsFor(anchor: BrowserWindow): void {
    for (const frame of this.frames.values()) {
      if (frame.popup?.anchor === anchor) this.closeFloatingPopup(frame.frameId);
    }
  }

  /** 从窗口移除并关闭 WebContents；不存在时不做任何事情。Removes and closes the WebContents; no-op when missing. */
  public destroy(frameId: string): void {
    const frame = this.frames.get(frameId);
    if (!frame) return;
    if (this.workspaceMenu?.frame === frame) this.dismissWorkspaceMenu();
    if (this.workspaceMenuFocus?.frame === frame) this.clearWorkspaceMenuFocus();
    this.frames.delete(frameId);
    this.options.registry.unregister(frameId);
    frame.visibility.destroy();
    const window = this.options.getMainWindow();
    if (frame.inWindow && window && !window.isDestroyed()) {
      window.contentView.removeChildView(frame.view);
    }
    if (frame.popup && !frame.popup.window.isDestroyed()) frame.popup.window.destroy();
    if (!frame.view.webContents.isDestroyed()) frame.view.webContents.close();
  }

  public destroyExtension(extensionId: string): void {
    for (const frame of this.frames.values()) {
      if (frame.instanceId === extensionId) this.destroy(frame.frameId);
    }
  }

  public destroyAll(): void {
    for (const frameId of this.frames.keys()) this.destroy(frameId);
  }

  /** 心跳超时或 `unresponsive`：结束该 frame 所在的进程。Heartbeat timeout or `unresponsive`: end the frame's process. */
  public terminateProcess(frameId: string): void {
    const frame = this.frames.get(frameId);
    if (!frame || frame.view.webContents.isDestroyed()) return;
    const processId = frame.view.webContents.getOSProcessId();
    if (
      processId <= 0 ||
      processId === this.options.getMainWindow()?.webContents.getOSProcessId()
    ) {
      return;
    }
    this.terminatedProcesses.add(processId);
    frame.view.webContents.forcefullyCrashRenderer();
  }

  public openDevTools(frameId: string): void {
    const frame = this.frames.get(frameId);
    if (frame) frame.view.webContents.openDevTools({ mode: "detach" });
  }

  private pageReplaced(registered: RegisteredFrame, pageId: string): void {
    this.options.onPageReplaced(registered, pageId);
    this.options.emit({
      type: "frame-page-replaced",
      extensionId: registered.instanceId,
      frameId: registered.frameId,
      pageId,
    });
  }

  private attachListeners(frame: FrameView): void {
    const contents = frame.view.webContents;
    if (frame.inWindow) {
      contents.on("before-mouse-event", (_event, mouse) => {
        if (mouse.type === "mouseDown" || mouse.type === "mouseWheel") this.dismissWorkspaceMenu();
      });
    }
    const blockNavigation = (url: string, isMainFrame: boolean, preventDefault: () => void) => {
      if (
        isNavigationAllowed(
          frame.instanceId,
          this.options.hostPermissions(frame.instanceId, contents.id),
          url,
          isMainFrame,
        )
      ) {
        return;
      }
      preventDefault();
      this.options.emit({
        type: "request-blocked",
        extensionId: frame.instanceId,
        url,
        resourceType: isMainFrame ? "mainFrame" : "subFrame",
        reason: "navigation-blocked",
      });
    };
    contents.on("will-navigate", (event) =>
      blockNavigation(event.url, true, () => event.preventDefault()),
    );
    contents.on("will-frame-navigate", (event) => {
      if (event.isMainFrame) return;
      blockNavigation(event.url, false, () => event.preventDefault());
    });
    contents.on("did-navigate", () => {
      const replacement = this.options.registry.recordNavigation(contents.id);
      if (replacement) this.pageReplaced(replacement.frame, replacement.replacedPageId);
      frame.osProcessId = contents.getOSProcessId();
    });
    contents.on("did-fail-load", (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 || !this.frames.has(frame.frameId)) return;
      this.options.emit({
        type: "frame-failed",
        extensionId: frame.instanceId,
        frameId: frame.frameId,
        code: "LOAD_FAILED",
        message: `${errorDescription} (${errorCode})`,
      });
    });
    contents.on("unresponsive", () => this.terminateProcess(frame.frameId));
    contents.on("render-process-gone", (_event, details) => {
      if (!this.frames.has(frame.frameId)) return;
      const osProcessId = frame.osProcessId;
      this.options.emit({
        type: "frame-gone",
        extensionId: frame.instanceId,
        frameId: frame.frameId,
        reason: this.terminatedProcesses.has(osProcessId) ? "unresponsive" : details.reason,
        osProcessId,
      });
    });
  }
}
