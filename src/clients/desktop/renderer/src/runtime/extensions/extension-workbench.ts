import { createExtensionError, RpcEndpoint } from "@agw/extension-sdk";
import { createExtensionRpcPort } from "@desktop/shared/extension-transport";

const MAX_UI_REQUESTS = 128;
const MAX_UI_REQUESTS_PER_FRAME = 4;
const UI_BUDGET_MS = 4;

type WorkbenchAction = (...args: never[]) => unknown;

type PendingAction = {
  method: string;
  args: never[];
  signal: AbortSignal;
  resolve(result: unknown): void;
  reject(error: unknown): void;
};

/** 主窗口只接收宿主进程的界面指令。Only the extension host process sends workbench commands. */
export class ExtensionWorkbench {
  private endpoint: RpcEndpoint | null = null;
  private readonly queue: PendingAction[] = [];
  private flushPending = false;
  private portReady!: () => void;
  private ready = this.waitForPort();

  public constructor(private readonly actions: ReadonlyMap<string, WorkbenchAction>) {}

  public attach(port: MessagePort): void {
    this.close();
    this.endpoint = new RpcEndpoint(
      createExtensionRpcPort(port, {
        maxBulkBytes: 0,
        onClose: (error) => {
          if (error) this.close();
        },
      }),
      {
        request: (method, args, signal) => this.enqueue(method, args, signal),
      },
    );
    this.portReady();
  }

  public whenAttached(): Promise<void> {
    return this.ready;
  }

  public get attached(): boolean {
    return this.endpoint !== null;
  }

  public request<T>(method: string, ...args: unknown[]): Promise<T> {
    if (!this.endpoint)
      return Promise.reject(
        createExtensionError("ERR_FRAME_GONE", "The extension host is unavailable."),
      );
    return this.endpoint.request<T>(method, args);
  }

  public reportChatTraffic(args: unknown[]): void {
    try {
      this.endpoint?.emit("chatTraffic", args);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (
        code !== "ERR_EXTENSION_BUSY" &&
        code !== "ERR_INVALID_ARGUMENT" &&
        code !== "ERR_CONNECTION_CLOSED"
      )
        throw error;
    }
  }

  public close(): void {
    if (!this.endpoint) return;
    this.endpoint.close("ERR_FRAME_GONE", "The extension host is unavailable.");
    this.endpoint = null;
    this.ready = this.waitForPort();
    for (const action of this.queue.splice(0)) {
      action.reject(createExtensionError("ERR_FRAME_GONE", "The extension host is unavailable."));
    }
  }

  private waitForPort(): Promise<void> {
    return new Promise((resolve) => {
      this.portReady = resolve;
    });
  }

  private enqueue(method: string, args: unknown, signal: AbortSignal): Promise<unknown> {
    if (!this.actions.has(method) || !Array.isArray(args)) {
      return Promise.reject(
        createExtensionError("ERR_UNKNOWN_METHOD", `Unknown workbench command: ${method}`),
      );
    }
    const replaceable = method === "setSaveStatus" || method === "setFileHeaderItems";
    if (replaceable) {
      const index = this.queue.findIndex(
        (action) =>
          action.method === method && action.args[0] === args[0] && action.args[1] === args[1],
      );
      if (index >= 0) this.queue.splice(index, 1)[0].resolve(null);
    }
    if (this.queue.length >= MAX_UI_REQUESTS) {
      return Promise.reject(
        createExtensionError("ERR_EXTENSION_BUSY", "Desktop's extension UI queue is full."),
      );
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ method, args: args as never[], signal, resolve, reject });
      this.scheduleFlush();
    });
  }

  private scheduleFlush(): void {
    if (this.flushPending) return;
    this.flushPending = true;
    // 隐藏窗口仍需处理状态与浮动窗口更新。Hidden windows still process state and floating-window updates.
    if (
      typeof document === "undefined" ||
      document.hidden ||
      typeof window.requestAnimationFrame !== "function"
    ) {
      setTimeout(() => this.flush(), 0);
      return;
    }
    const flush = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      this.flush();
    };
    const frame = window.requestAnimationFrame(flush);
    function onVisibilityChange() {
      if (!document.hidden) return;
      window.cancelAnimationFrame(frame);
      setTimeout(flush, 0);
    }
    document.addEventListener("visibilitychange", onVisibilityChange, { once: true });
  }

  private flush(): void {
    this.flushPending = false;
    const deadline = performance.now() + UI_BUDGET_MS;
    for (
      let count = 0;
      count < MAX_UI_REQUESTS_PER_FRAME && performance.now() < deadline;
      count++
    ) {
      const action = this.queue.shift();
      if (!action) break;
      if (action.signal.aborted) {
        action.reject(
          action.signal.reason ?? createExtensionError("ABORT_ERR", "The request was cancelled."),
        );
        continue;
      }
      try {
        action.resolve(this.actions.get(action.method)!(...action.args, action.signal as never));
      } catch (error) {
        action.reject(error);
      }
    }
    if (this.queue.length > 0) this.scheduleFlush();
  }
}
