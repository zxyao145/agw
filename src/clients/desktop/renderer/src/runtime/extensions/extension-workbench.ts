import { createExtensionError, RpcEndpoint } from "@agw/extension-sdk";
import {
  createExtensionRpcPort,
  MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
} from "@desktop/shared/extension-transport";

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
  private documents: RpcEndpoint | null = null;
  private contextReady: Promise<unknown> | null = null;
  private readonly pending = new Map<string, (sha256: string) => void>();
  private readonly queue: PendingAction[] = [];
  private flushPending = false;
  private portReady!: () => void;
  private ready = this.waitForPort();

  public constructor(private readonly actions: ReadonlyMap<string, WorkbenchAction>) {}

  public attach(port: MessagePort, documents?: MessagePort): void {
    this.close();
    if (documents)
      this.documents = new RpcEndpoint(
        createExtensionRpcPort(documents, {
          maxBulkBytes: MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
        }),
        {
          request: (method, args, signal) => {
            if (method !== "documents.draft")
              throw createExtensionError("ERR_UNKNOWN_METHOD", "Unknown document request.");
            return this.enqueue(method, args, signal);
          },
          event: (name, data) => {
            if (name !== "documents.unconfirmed") return;
            const { uri, sha256 } = data as { uri: string; sha256: string };
            this.pending.get(uri)?.(sha256);
          },
        },
      );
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

  public async document<T>(method: string, args: unknown, signal?: AbortSignal): Promise<T> {
    if (!this.endpoint) await this.ready;
    const documents = this.documents;
    if (!documents) throw createExtensionError("ERR_FRAME_GONE", "The document port is closed.");
    // 两个端口独立传输。等宿主确认当前 Project，始终使用本次请求所属的文档端口。
    // The ports are independent. Wait for the host to acknowledge the project and keep the original document port.
    if (this.contextReady) await this.contextReady;
    return documents.request<T>(method, args, { signal });
  }

  public async saveDocument(request: { uri: string }, unconfirmed: (sha256: string) => void) {
    this.pending.set(request.uri, unconfirmed);
    try {
      return await this.document<string>("documents.saveCurrent", request);
    } finally {
      this.pending.delete(request.uri);
    }
  }

  public get attached(): boolean {
    return this.endpoint !== null;
  }

  public request<T>(method: string, ...args: unknown[]): Promise<T> {
    if (!this.endpoint)
      return Promise.reject(
        createExtensionError("ERR_FRAME_GONE", "The extension host is unavailable."),
      );
    const response = this.endpoint.request<T>(method, args);
    if (method === "setContext") this.contextReady = response;
    return response;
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
    this.documents?.close("ERR_FRAME_GONE", "The extension host is unavailable.");
    this.documents = null;
    this.contextReady = null;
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
    const replaceable =
      method === "setSaveStatus" ||
      method === "setFileHeaderItems" ||
      method === "setTabToolbarItems";
    if (replaceable) {
      const index = this.queue.findIndex(
        (action) =>
          action.method === method && action.args[0] === args[0] && action.args[1] === args[1],
      );
      if (index >= 0) this.queue.splice(index, 1)[0].resolve(null);
    }
    if (method === "setSaveStatus" && args[2] === "saving")
      return Promise.resolve(this.actions.get(method)!(...(args as never[]), signal as never));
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
