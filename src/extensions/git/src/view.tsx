import {
  defineView,
  type ContextProject,
  type ExtensionApi,
  type HostContext,
} from "@agw/extension-sdk";
import { Component, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

/** 每次打开视图的参数与序号。The params of each view open, with a sequence number. */
export type OpenRequest = { params: unknown; sequence: number };

let visible = true;
const visibilityListeners = new Set<() => void>();
function setVisible(value: boolean) {
  visible = value;
  for (const listener of visibilityListeners) listener();
}
function subscribeVisibility(listener: () => void) {
  visibilityListeners.add(listener);
  return () => visibilityListeners.delete(listener);
}
export function useViewVisible() {
  return useSyncExternalStore(subscribeVisibility, () => visible);
}

/** 只读文件主视图的参数。The params of the read-only file main view. */
export type FileParams = { repository: string; ref: string; path: string };

export function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

export function errorNotification(caught: unknown): { type: "error"; message: string } {
  const message = errorMessage(caught);
  const encoder = new TextEncoder();
  const bytes = encoder.encode(message);
  const limit = 4 * 1024;
  if (bytes.length <= limit) return { type: "error", message };

  // 在 Desktop 通知上限内保留命令和末尾的诊断信息。
  // Keep the command and final diagnostics within the Desktop notification limit.
  const separator = "\n…\n";
  const headBytes = 1024;
  const tailBytes = limit - headBytes - encoder.encode(separator).length;
  const decoder = new TextDecoder();
  const head = decoder.decode(bytes.subarray(0, headBytes)).replace(/\uFFFD$/u, "");
  const tail = decoder.decode(bytes.subarray(-tailBytes)).replace(/^\uFFFD+/u, "");
  return { type: "error", message: head + separator + tail };
}

/**
 * 渲染出错时显示错误而不是空白页，下一次打开请求时重试。Shows the error instead of a blank page when rendering fails, and
 * retries on the next open request.
 */
class ErrorBoundary extends Component<
  { resetKey: number; children: ReactNode },
  { error: unknown; resetKey: number }
> {
  public override state = { error: null as unknown, resetKey: this.props.resetKey };

  public static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  public static getDerivedStateFromProps(
    props: { resetKey: number },
    state: { error: unknown; resetKey: number },
  ) {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  public override render() {
    return this.state.error ? (
      <main className="centered">
        <p className="error" role="alert">
          {errorMessage(this.state.error)}
        </p>
      </main>
    ) : (
      this.props.children
    );
  }
}

function App({
  api,
  request,
  render,
}: {
  api: ExtensionApi;
  request: OpenRequest;
  render: (props: {
    api: ExtensionApi;
    context: HostContext;
    project: ContextProject;
    request: OpenRequest;
  }) => ReactNode;
}) {
  const [context, setContext] = useState(api.context.get());
  useEffect(() => {
    const subscription = api.context.onDidChange(setContext);
    return () => subscription.dispose();
  }, [api]);
  return context.project ? (
    <div key={`${context.server.id}/${context.project.id}`} className="view">
      {render({ api, context, project: context.project, request })}
    </div>
  ) : (
    <main className="centered">
      <p>Select a Project to work with its repositories.</p>
    </main>
  );
}

/** 挂载视图；`onLoad` 与 `onShow` 的参数作为打开请求传入。Mounts a view; `onLoad` and `onShow` params become open requests. */
export function startView(
  render: (props: {
    api: ExtensionApi;
    context: HostContext;
    project: ContextProject;
    request: OpenRequest;
  }) => ReactNode,
): void {
  const root = createRoot(document.getElementById("root")!);
  let api: ExtensionApi | null = null;
  let sequence = 0;
  let lastOpenRequestId: string | undefined;
  const show = (params: unknown) => {
    if (!api) return;
    // 标签重新显示时沿用打开请求的编号。Showing a tab again reuses its open request ID.
    const id = (params as { openRequestId?: unknown } | null)?.openRequestId;
    if (typeof id === "string" && id === lastOpenRequestId) return;
    lastOpenRequestId = typeof id === "string" ? id : undefined;
    root.render(
      <ErrorBoundary resetKey={++sequence}>
        <App api={api} request={{ params, sequence }} render={render} />
      </ErrorBoundary>,
    );
  };
  defineView({
    onLoad(loaded, params) {
      api = loaded;
      api.theme.apply();
      show(params);
    },
    onShow(params) {
      setVisible(true);
      show(params);
    },
    onHide() {
      setVisible(false);
    },
    onUnload() {
      root.unmount();
    },
  });
}
