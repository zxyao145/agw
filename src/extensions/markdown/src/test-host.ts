// 测试用：SDK 的 `createExtensionApi` 与 `RpcEndpoint` 原样经 Node 的 MessageChannel 调用测试给出的宿主端 RPC 处理函数。
// For tests: the real SDK `createExtensionApi` and `RpcEndpoint` call a host-side RPC handler given by the test over a
// Node MessageChannel.
import {
  createExtensionApi,
  RpcEndpoint,
  type EventRouter,
  type ExtensionApi,
  type RpcRequestHandler,
  type ThemeChangedNotification,
  type ThemeInfo,
} from "@agw/extension-sdk";

export type TestHost = {
  api: ExtensionApi;
  /** 页面一端的端口。The page end of the channel. */
  pagePort: MessagePort;
  /** 宿主推送主题变量。The host publishes theme tokens. */
  changeTheme(theme: ThemeInfo): void;
  /**
   * 宿主文件名后的 Reload（`documents.reloadRequested` 事件）。
   * The Reload after the host's file name (the `documents.reloadRequested` event).
   */
  requestDocumentReload(): void;
  /**
   * 用户在宿主文件标题栏中选择了条目（`workspace.fileHeaderItemSelected` 事件）。
   * The user chose an item in the host's file header (the `workspace.fileHeaderItemSelected` event).
   */
  selectFileHeaderItem(itemId: string, entryId: string | null): void;
  close(): void;
};

export function connectTestHost(request: RpcRequestHandler): TestHost {
  const channel = new MessageChannel();
  const host = new RpcEndpoint(channel.port2, { request });
  // 页面一端把宿主事件交给 API 的监听器，与 SDK 的 connection 相同。
  // The page end hands host events to the API's listeners, as the SDK connection does.
  const router: EventRouter = new Map();
  const page = new RpcEndpoint(channel.port1, {
    event: (name, data) => {
      for (const listener of router.get(name) ?? []) listener(data);
    },
  });
  const api = createExtensionApi(
    page,
    {
      frame: {
        frameId: "frame-1",
        kind: "fileViewer",
        viewId: "01a173b5-526c-74d8-864c-2fa2035185e4:preview",
        params: null,
      },
      manifest: {
        manifestVersion: 1,
        id: "01a173b5-526c-74d8-864c-2fa2035185e4",
        name: "Markdown",
        version: "1.0.0",
      },
      context: {
        app: { version: "0.1.0", platform: "darwin", architecture: "arm64" },
        extension: {
          id: "01a173b5-526c-74d8-864c-2fa2035185e4",
          version: "1.0.0",
          manifestVersion: 1,
          storageUri: "file:///storage/01a173b5-526c-74d8-864c-2fa2035185e4",
        },
        server: { id: "local", name: "Local", kind: "local" },
        workspace: {
          sidebarVisible: true,
          activeSidebarViewId: "agw.files",
          activeMainViewId: "agw.chat",
        },
      },
      theme: {
        id: "default",
        title: "Default",
        kind: "light",
        tokens: {
          "--agw-font-size-base": "16px",
        },
      },
      themeStyleId: null,
    },
    router,
  );
  return {
    api,
    pagePort: channel.port1,
    changeTheme(theme) {
      const notification: ThemeChangedNotification = { theme };
      host.emit("theme.changed", notification);
    },
    requestDocumentReload() {
      host.emit("documents.reloadRequested", null);
    },
    selectFileHeaderItem(itemId, entryId) {
      host.emit("workspace.fileHeaderItemSelected", { itemId, entryId });
    },
    close() {
      page.close();
      host.close();
    },
  };
}
