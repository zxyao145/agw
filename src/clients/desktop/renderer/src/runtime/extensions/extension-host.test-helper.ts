// ExtensionHost 测试共用的主进程一侧：在测试进程中回答宿主用到的 bridge 通道，并像 preload 一样转交端口。
// The main-process side shared by ExtensionHost tests: answers the bridge channels the host uses inside the test
// process and hands ports over the way the preload does.
import {
  createExtensionApi,
  createExtensionError,
  type EventRouter,
  type ExtensionApi,
  type ExtensionFileViewerContribution,
  type ExtensionWelcome,
  RpcEndpoint,
} from "@agw/extension-sdk";
import { join } from "node:path";
import { ExtensionNativeServices } from "@desktop/extension-host/native-services";
import { ExtensionPreviewStore } from "@desktop/extension-host/preview-store";
import { UtilityExtensionBroker } from "@desktop/extension-host/utility-broker";
import { EXTENSION_HOST_PORT_CHANNEL } from "@desktop/shared/extension-process";
import { createExtensionRpcPort } from "@desktop/shared/extension-transport";
import { ConfirmationService } from "@desktop/main/confirmation/confirmation-service";
import { canceledAnswer, hostConfirmationView } from "@desktop/main/confirmation/host-confirmation";
import { WorkspaceTabsFile } from "@desktop/main/settings/workspace-tabs-file";
import type {
  AgwDesktopBridge,
  ConfirmationView,
  CreateExtensionFrameRequest,
  DesktopRuntimeState,
  ExtensionEvent,
  ExtensionFileSystemRequest,
  ExtensionPortMessage,
  InstalledExtension,
  WorkspaceCommand,
} from "@desktop/shared/contracts";
import type { DOMWindow } from "jsdom";
import type { ExtensionHost } from "./extension-host";

/** 测试中的 extension：id 为 `sample`、名称为 `Sample`，提供给定的文件查看器。The sample extension of the tests. */
export function sampleExtension(
  fileViewers: ExtensionFileViewerContribution[],
): InstalledExtension {
  return {
    id: "sample",
    instanceId: "sample",
    source: "user",
    directory: "/extensions/sample",
    manifest: {
      manifestVersion: 1,
      id: "sample",
      name: "Sample",
      version: "1.0.0",
      contributes: { fileViewers },
    },
    validation: "valid",
    errors: [],
    enabled: true,
    permissionApprovalRequired: false,
    grantedPermissions: [],
    grantedHostPermissions: [],
    lastActivatedVersion: "1.0.0",
    icons: {},
    themes: [],
  };
}

/** extension 页面一侧：SDK 的端点与 API，记录宿主调用的钩子。The page side: the SDK endpoint and API, recording host hooks. */
export type ExtensionPage = {
  calls: { method: string; params: unknown }[];
  api: Promise<ExtensionApi>;
  endpoint: RpcEndpoint;
  onUnload?(): Promise<void>;
};

function openExtensionPage(port: MessagePort): ExtensionPage {
  const calls: ExtensionPage["calls"] = [];
  const router: EventRouter = new Map();
  const welcome = new Promise<ExtensionWelcome>((resolve) =>
    router.set("welcome", new Set([(data) => resolve(data as ExtensionWelcome)])),
  );
  const endpoint = new RpcEndpoint(createExtensionRpcPort(port), {
    request: (method, params) => {
      calls.push({ method, params });
      if (method === "view.onUnload" && page.onUnload) return page.onUnload();
      return null;
    },
    event: (name, data) => {
      for (const listener of router.get(name) ?? []) listener(data);
    },
  });
  const api = welcome.then((data) => {
    router.delete("welcome");
    return createExtensionApi(endpoint, data, router);
  });
  const page: ExtensionPage = { calls, api, endpoint };
  return page;
}

/**
 * 主进程的确认服务，确认窗口由测试代替用户回答：`current()` 读取显示中的内容，`answer()` 以确认窗口的身份回答。
 * The main-process confirmation service with the test answering for the user: `current()` reads what is shown and
 * `answer()` answers as the confirmation window.
 */
function createConfirmations() {
  let shown: { contents: object; closed: boolean; onClosed: () => void } | null = null;
  const service = new ConfirmationService({
    openWindow: (_view, onClosed) => {
      const window = { contents: {}, closed: false, onClosed };
      shown = window;
      return {
        contents: window.contents,
        show: () => undefined,
        close: () => {
          window.closed = true;
        },
      };
    },
  });
  const active = () => (shown && !shown.closed ? shown : null);
  return {
    service,
    /** 显示中的确认内容。The confirmation shown. */
    current: (): ConfirmationView | null => {
      const window = active();
      return window ? service.requestFor(window.contents).view : null;
    },
    /** 显示中的确认的一次性标识。The one-time id of the confirmation shown. */
    requestId: (): string => {
      const window = active();
      if (!window) throw new Error("No confirmation is shown.");
      return service.requestFor(window.contents).requestId;
    },
    /** 以确认窗口的身份回答显示中的确认。Answers the shown confirmation as its window. */
    answer: async (answer: unknown): Promise<void> => {
      const window = active();
      if (!window) throw new Error("No confirmation is shown.");
      await service.answer(window.contents, service.requestFor(window.contents).requestId, answer);
    },
    /** 像用户关闭窗口那样取消。Cancels the way the user closes the window. */
    close: (): void => {
      const window = active();
      if (!window) throw new Error("No confirmation is shown.");
      window.closed = true;
      window.onClosed();
    },
  };
}

/**
 * 主进程一侧：创建 frame 时打开 MessageChannel，一端连接页面，另一端像 preload 一样以 `agw:extension-port` 消息交给
 * 宿主页面；销毁 frame 时关闭页面。`channels` 补充或替换 bridge 通道。
 * The main-process side: creating a frame opens a MessageChannel, connects one end to a page and hands the other to
 * the host page with an `agw:extension-port` message the way the preload does; destroying a frame closes the page.
 * `channels` adds or replaces bridge channels.
 */
export function createMainProcess(
  window: DOMWindow,
  options: {
    installed: InstalledExtension;
    storageDirectory: string;
    workspaceTabsDirectory: string;
    channels?: Partial<AgwDesktopBridge>;
    observeFileOperation?: (operation: ExtensionFileSystemRequest["operation"]) => void;
    afterFileOperation?: (operation: ExtensionFileSystemRequest["operation"]) => Promise<void>;
  },
) {
  const frames: CreateExtensionFrameRequest[] = [];
  const pages = new Map<string, ExtensionPage>();
  /** 每个 frame 当前页面的 pageId。The current page id of each frame. */
  const pageIds = new Map<string, string>();
  const destroyed: string[] = [];
  let eventListener: ((event: ExtensionEvent) => void) | null = null;
  const workspaceTabs = new WorkspaceTabsFile(options.workspaceTabsDirectory);
  const workspaceCommandListeners = new Set<(command: WorkspaceCommand) => void>();
  const confirmations = createConfirmations();
  // 宿主页面的 WebContents 身份，用于撤回它发起的确认。The host page's WebContents identity, for withdrawing its requests.
  const hostContents = {};
  let utility: UtilityExtensionBroker | undefined;
  let native: RpcEndpoint | undefined;
  let servicePort: RpcEndpoint | undefined;
  const displayPort = (data: unknown, port?: MessagePort) => {
    window.dispatchEvent(
      new window.MessageEvent("message", {
        origin: window.location.origin,
        data,
        source: window as unknown as Window,
        ports: port ? [port] : [],
      }),
    );
  };
  const dispose = () => {
    utility?.dispose();
    native?.close();
    servicePort?.close();
    for (const page of pages.values()) page.endpoint.close();
  };
  const state: DesktopRuntimeState = {
    isDesktop: true,
    platform: "darwin",
    architecture: "arm64",
    appVersion: "0.5.0",
    packageFlavor: "full",
    settings: {
      schemaVersion: 1,
      packageFlavor: "full",
      closeBehavior: "minimize-to-tray",
      profiles: [],
      activeServerId: "local",
      projectTabsByServer: {},
      extensions: {},
      removedBundledExtensions: [],
      fileViewerDefaults: {},
      appearance: { baseFontSize: 16, chatFontSize: null, codeFontSize: null, theme: "default" },
    },
    activeToken: null,
    localServerRuntime: null,
    extensionSafeMode: null,
  };
  const bridge: Partial<AgwDesktopBridge> = {
    getRuntimeState: async () => state,
    getWorkspaceTabs: (serverId, projectId) => workspaceTabs.read(serverId, projectId),
    saveWorkspaceTabs: (serverId, projectId, group) =>
      workspaceTabs.save(serverId, projectId, group),
    pruneWorkspaceTabs: (serverId, projectIds) => workspaceTabs.pruneProjects(serverId, projectIds),
    onWorkspaceCommand: (listener) => {
      workspaceCommandListeners.add(listener);
      return () => workspaceCommandListeners.delete(listener);
    },
    attachExtensionHost: async (hostInstanceId) => {
      const serviceChannel = new MessageChannel();
      native = new RpcEndpoint(createExtensionRpcPort(serviceChannel.port1), {});
      servicePort = new RpcEndpoint(createExtensionRpcPort(serviceChannel.port2), {
        request: (method, args) => {
          if (method === "extensionFileContext") {
            return {
              extensionId: options.installed.instanceId ?? options.installed.id,
              storageDirectory: options.storageDirectory,
              grantedPermissions: options.installed.grantedPermissions,
            };
          }
          const operation = bridge[method as keyof AgwDesktopBridge] as
            | ((...params: unknown[]) => unknown)
            | undefined;
          if (!operation)
            throw createExtensionError("ERR_UNKNOWN_METHOD", `Unknown native method: ${method}`);
          return operation(...(args as unknown[]));
        },
      });
      const workbench = new MessageChannel();
      const services = new ExtensionNativeServices(native);
      utility = new UtilityExtensionBroker(
        native,
        createExtensionRpcPort(workbench.port1),
        hostInstanceId,
        new ExtensionPreviewStore(join(options.workspaceTabsDirectory, "previews")),
        {
          request: async (method, args, signal) => {
            if (method !== "extensionFileSystem") return services.request(method, args, signal);
            const { request } = args as { request: ExtensionFileSystemRequest };
            options.observeFileOperation?.(request.operation);
            const result = await services.request(method, args, signal);
            await options.afterFileOperation?.(request.operation);
            return result;
          },
        },
        (caller, request) => native!.request("extensionHttpRequest", [caller, request]),
        (requestId) => native!.request("cancelExtensionHttpRequest", [requestId]),
      );
      displayPort({ type: EXTENSION_HOST_PORT_CHANNEL, hostInstanceId }, workbench.port2);
    },
    onExtensionEvent: (listener) => {
      eventListener = listener;
      return () => undefined;
    },
    listExtensions: async () => [options.installed],
    listExtensionRecoveryNotices: async () => [],
    setExtensionFrameBackground: async () => undefined,
    beginExtensionActivation: async () => ({ storageDirectory: options.storageDirectory }),
    recordExtensionActivation: async () => state,
    endExtensionActivation: async () => undefined,
    createExtensionFrame: async (_hostInstanceId, request) => {
      frames.push(request);
      const channel = new MessageChannel();
      pages.set(request.frameId, openExtensionPage(channel.port2));
      const message: ExtensionPortMessage = {
        type: "agw:extension-port",
        instanceId: request.instanceId,
        extensionId: request.extensionId,
        origin: request.origin,
        releaseHash: request.releaseHash,
        frameId: request.frameId,
        pageId: crypto.randomUUID(),
      };
      pageIds.set(request.frameId, message.pageId);
      // 页面加载后 preload 才转交端口。The preload hands the port over once the page has loaded.
      setTimeout(() => {
        const attached = utility!;
        attached.attachPage(
          { ...message, kind: request.kind },
          createExtensionRpcPort(channel.port1),
        );
        channel.port1.addEventListener(
          "close",
          () => attached.disconnectPage(message.frameId, message.pageId),
          { once: true },
        );
        displayPort(message);
      });
    },
    destroyExtensionFrame: async (_hostInstanceId, frameId) => {
      destroyed.push(frameId);
      utility?.disconnectPage(frameId);
      pages.get(frameId)?.endpoint.close();
    },
    releaseExtensionFrameResources: async () => undefined,
    // 测试主进程不创建 extension 代理或 watcher 资源。The test main process creates no extension proxy or watcher resources.
    releaseExtensionResources: async () => undefined,
    // 与主进程的 agw:confirm-host-action、agw:dismiss-host-confirmation 相同。The same as main's channels.
    confirmHostAction: async (request) => {
      const { view, clientId } = hostConfirmationView(request);
      const answer = await confirmations.service.request(view, {
        owner: hostContents,
        ...(clientId === null ? {} : { clientId }),
      });
      return answer ?? canceledAnswer(view);
    },
    dismissHostConfirmation: async (clientId) =>
      confirmations.service.dismiss(hostContents, clientId),
    ...options.channels,
  };
  return {
    bridge: bridge as AgwDesktopBridge,
    dispose,
    confirmations,
    frames,
    pages,
    pageIds,
    destroyed,
    /** 像主进程一样推送事件。Pushes an event the way the main process does. */
    emit: (event: ExtensionEvent) => eventListener!(event),
    emitWorkspaceCommand: (command: WorkspaceCommand) => {
      for (const listener of workspaceCommandListeners) listener(command);
    },
  };
}

/**
 * 启动宿主。心跳计时器建在 jsdom window 上，关闭 window 时一并清除，测试进程才能结束。
 * Starts the host. Its heartbeat timer is created on the jsdom window, so closing the window clears it and the test
 * process can exit.
 */
export async function startExtensionHost(host: ExtensionHost, _window: DOMWindow): Promise<void> {
  await host.start();
}
