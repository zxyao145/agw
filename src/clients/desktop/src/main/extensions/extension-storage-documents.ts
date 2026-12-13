import { randomUUID } from "node:crypto";
import {
  BrowserWindow,
  ipcMain,
  MessageChannelMain,
  type Session,
  type WebFrameMain,
  webFrameMain,
} from "electron";
import { RpcEndpoint, type RpcPort } from "@agw/extension-sdk";
import { extensionNativePort } from "../../shared/extension-process";
import { EXTENSION_STORAGE_PAGE, EXTENSION_STORAGE_PORT } from "../../shared/extension-storage";
import { extensionOrigin } from "../../shared/extension-urls";
import { isExtensionInstanceId } from "./extension-instance";

export type StorageArea = "legacy" | "workbench";

type StorageDocument = {
  url: string;
  area: StorageArea;
  node: number | null;
  navigating: boolean;
};

type StorageDocumentOptions = {
  containerUrl: string;
  hostOrigin: string;
  storagePreloadPath: string;
  session(area: StorageArea, instanceId: string): Session;
};

const TIMEOUT = 15_000;

/** 为维护操作提供固定页面，每个窗口只允许已登记的文档。Serves fixed maintenance documents to their registered windows. */
export class ExtensionStorageDocuments {
  private readonly documents = new Map<number, StorageDocument>();

  public constructor(private readonly options: StorageDocumentOptions) {}

  public registerIpc(): void {
    const owner = (event: Electron.IpcMainInvokeEvent) => {
      const document = this.documents.get(event.sender.id);
      const root = event.senderFrame;
      if (
        !document ||
        document.area !== "workbench" ||
        !root ||
        root !== event.sender.mainFrame ||
        root.url !== this.options.containerUrl ||
        root.origin !== this.options.hostOrigin ||
        document.node !== null
      )
        throw new Error("The storage mount is unavailable.");
      return { document, root };
    };
    ipcMain.handle("agw:extension-storage-mount", (event) => owner(event).document.url);
    ipcMain.handle("agw:bind-extension-storage", (event, token: string) => {
      const { document, root } = owner(event);
      const frame =
        typeof token === "string" ? webFrameMain.fromFrameToken(root.processId, token) : null;
      if (
        !frame ||
        frame.parent !== root ||
        frame.processId !== root.processId ||
        (frame.url !== "" && frame.url !== "about:blank")
      )
        throw new Error("The initial storage iframe could not be verified.");
      document.node = frame.frameTreeNodeId;
    });
  }

  public response(request: Request): Response | undefined {
    if (new URL(request.url).pathname !== EXTENSION_STORAGE_PAGE) return undefined;
    const document = [...this.documents.values()].find((item) => item.url === request.url);
    if (
      !document ||
      request.method !== "GET" ||
      (document.area === "workbench" && !document.navigating)
    )
      return new Response(null, { status: 404 });
    const ancestor = document.area === "workbench" ? this.options.hostOrigin : "'none'";
    return new Response('<!doctype html><meta charset="utf-8"><title>Extension storage</title>', {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; frame-ancestors ${ancestor}; base-uri 'none'; form-action 'none'`,
        "Connection-Allowlist": "(); webrtc=block",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  public allowRequest(details: Electron.OnBeforeRequestListenerDetails): boolean | undefined {
    const document = this.documents.get(details.webContentsId ?? -1);
    if (!document) return undefined;
    if (details.resourceType === "mainFrame")
      return (
        details.url === (document.area === "legacy" ? document.url : this.options.containerUrl)
      );
    return (
      document.area === "workbench" &&
      document.navigating &&
      details.resourceType === "subFrame" &&
      details.url === document.url &&
      details.frame?.frameTreeNodeId === document.node
    );
  }

  public async use<T>(
    instanceId: string,
    area: StorageArea,
    action: (port: RpcEndpoint) => Promise<T>,
  ): Promise<T> {
    if (!isExtensionInstanceId(instanceId)) throw new Error("Invalid extension instance id.");
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: this.options.storagePreloadPath,
        session: this.options.session(area, instanceId),
        backgroundThrottling: false,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: area === "workbench",
        navigateOnDragDrop: false,
      },
    });
    const owner = window.webContents;
    const origin = extensionOrigin(instanceId);
    const url = `${origin}${EXTENSION_STORAGE_PAGE}?operation=${randomUUID()}`;
    const document: StorageDocument = { url, area, node: null, navigating: false };
    this.documents.set(owner.id, document);
    owner.setWindowOpenHandler(() => ({ action: "deny" }));
    owner.on("will-frame-navigate", (event) => {
      if (
        area === "workbench" &&
        !event.isMainFrame &&
        !document.navigating &&
        document.node !== null &&
        event.frame?.frameTreeNodeId === document.node &&
        event.initiator === owner.mainFrame &&
        event.url === url
      )
        document.navigating = true;
      else event.preventDefault();
    });
    owner.on("will-redirect", (event) => event.preventDefault());
    let resolveReady!: (frame: WebFrameMain) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<WebFrameMain>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const timer = setTimeout(
      () => rejectReady(new Error("The extension storage document did not load.")),
      TIMEOUT,
    );
    const closed = () => rejectReady(new Error("The extension storage window closed."));
    window.once("closed", closed);
    owner.on("did-frame-finish-load", (_event, main, processId, routingId) => {
      if (main !== (area === "legacy")) return;
      const frame = webFrameMain.fromId(processId, routingId);
      if (frame?.url !== url || frame.origin !== origin) return;
      if (
        main
          ? frame === owner.mainFrame
          : document.navigating &&
            frame.frameTreeNodeId === document.node &&
            frame.parent === owner.mainFrame
      )
        resolveReady(frame);
    });
    let endpoint: RpcEndpoint | undefined;
    const id = owner.id;
    try {
      const [, frame] = await Promise.all([
        window.loadURL(area === "legacy" ? url : this.options.containerUrl),
        ready,
      ]);
      const { port1, port2 } = new MessageChannelMain();
      endpoint = new RpcEndpoint(
        { ...extensionNativePort(port1), transfersSupported: false } as RpcPort,
        {},
      );
      port1.once("close", () =>
        endpoint?.close("ERR_CONNECTION_CLOSED", "The storage document was closed."),
      );
      frame.postMessage(EXTENSION_STORAGE_PORT, null, [port2]);
      return await action(endpoint);
    } catch (cause) {
      throw new Error(`The ${area} extension storage document could not complete its operation.`, {
        cause,
      });
    } finally {
      clearTimeout(timer);
      window.removeListener("closed", closed);
      endpoint?.close();
      this.documents.delete(id);
      if (!window.isDestroyed()) window.destroy();
    }
  }
}
