import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  MessageChannelMain,
  utilityProcess,
  type MessagePortMain,
  type UtilityProcess,
  type WebContents,
} from "electron";
import { createExtensionError, RpcEndpoint, type RpcRequestHandler } from "@agw/extension-sdk";
import {
  EXTENSION_HEARTBEAT_INTERVAL_MS,
  EXTENSION_HEARTBEAT_TIMEOUT_MS,
  EXTENSION_HOST_PORT_CHANNEL,
  extensionNativePort,
  type ExtensionProcessMessage,
  type ExtensionProcessPage,
  type ExtensionProcessPong,
} from "../../shared/extension-process";
import {
  createExtensionRpcPort,
  MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
} from "../../shared/extension-transport";
import { extensionPreviewName } from "../../shared/extension-preview";

type RunningHost = {
  child: UtilityProcess;
  native: RpcEndpoint | null;
  ready: Promise<void>;
  lastPong: number;
  sequence: number;
  lastAcknowledged: number;
  previewDirectory: string;
  timer: ReturnType<typeof setInterval>;
};

export class ExtensionHostProcess {
  private host: RunningHost | null = null;
  private stopping = false;
  private sleeping = false;

  public constructor(
    private readonly previewRoot: string,
    private readonly requestFromHost: RpcRequestHandler,
    private readonly onExit: () => void,
  ) {}

  public async attachWorkbench(contents: WebContents, hostInstanceId: string): Promise<void> {
    const host = await this.running();
    if (contents.isDestroyed()) throw createExtensionError("ERR_FRAME_GONE", "Desktop has closed.");
    const { port1, port2 } = new MessageChannelMain();
    const documents = new MessageChannelMain();
    this.post(host, { type: "workbench", hostInstanceId }, [port1, documents.port1]);
    contents.postMessage(EXTENSION_HOST_PORT_CHANNEL, { hostInstanceId }, [port2, documents.port2]);
  }

  public attachPage(page: ExtensionProcessPage, port: MessagePortMain): void {
    const host = this.host;
    if (!host?.native) {
      port.close();
      throw createExtensionError("ERR_FRAME_GONE", "The extension host is not available.");
    }
    this.post(host, { type: "page", page }, [port]);
  }

  public emit(name: string, data: unknown): void {
    this.host?.native?.emit(name, data);
  }

  public setSleeping(sleeping: boolean): void {
    this.sleeping = sleeping;
    if (!sleeping && this.host) this.host.lastPong = performance.now();
    this.emit("setSleeping", sleeping);
  }

  public async request<T>(method: string, args: unknown, signal?: AbortSignal): Promise<T> {
    const host = await this.running();
    if (!host.native)
      throw createExtensionError("ERR_FRAME_GONE", "The extension host has exited.");
    return host.native.request<T>(method, args, { signal });
  }

  public dispose(): void {
    this.stopping = true;
    this.host?.child.kill();
  }

  public get active(): boolean {
    return this.host?.native != null;
  }

  public previewPath(url: URL): string | null {
    const name = extensionPreviewName(url);
    return name !== null && this.host ? join(this.host.previewDirectory, name) : null;
  }

  public httpTransferPaths(ticket: string): { upload: string; response: string } {
    const host = this.host;
    if (!host || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(ticket)) {
      throw createExtensionError("ERR_INVALID_ARGUMENT", "The HTTP transfer ticket is invalid.");
    }
    const dir = join(host.previewDirectory, "http");
    return { upload: join(dir, `${ticket}.upload`), response: join(dir, `${ticket}.response`) };
  }

  private async running(): Promise<RunningHost> {
    if (this.stopping) throw createExtensionError("ERR_FRAME_GONE", "Desktop is closing.");
    const host = (this.host ??= this.start());
    await host.ready;
    if (host !== this.host)
      throw createExtensionError("ERR_FRAME_GONE", "The extension host has exited.");
    return host;
  }

  private start(): RunningHost {
    const child = utilityProcess.fork(join(__dirname, "../extension-host/index.js"), [], {
      serviceName: "Agw Extension Host",
    });
    let onReady!: () => void;
    let onExit!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      onReady = resolve;
      onExit = reject;
    });
    const host: RunningHost = {
      child,
      native: null,
      ready,
      lastPong: performance.now(),
      sequence: 0,
      lastAcknowledged: 0,
      previewDirectory: join(this.previewRoot, randomUUID()),
      timer: setInterval(() => this.ping(host), EXTENSION_HEARTBEAT_INTERVAL_MS),
    };
    host.timer.unref();
    child.once("spawn", () => {
      const { port1, port2 } = new MessageChannelMain();
      host.native = new RpcEndpoint(
        createExtensionRpcPort(extensionNativePort(port1), {
          maxBulkBytes: MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
          onClose: (error) => {
            if (!error) return;
            host.native?.close("ERR_CONNECTION_CLOSED", error.message);
            host.child.kill();
          },
        }),
        {
          request: this.requestFromHost,
        },
      );
      this.post(host, { type: "native", previewDirectory: host.previewDirectory }, [port2]);
      onReady();
    });
    child.on("message", (data: Partial<ExtensionProcessPong> | null) => {
      if (
        data?.type === "pong" &&
        typeof data.sequence === "number" &&
        data.sequence > host.lastAcknowledged &&
        data.sequence <= host.sequence
      ) {
        host.lastAcknowledged = data.sequence;
        host.lastPong = performance.now();
      }
    });
    child.once("exit", () => {
      clearInterval(host.timer);
      host.native?.close("ERR_FRAME_GONE", "The extension host has exited.");
      void rm(host.previewDirectory, { recursive: true, force: true }).catch((error: unknown) =>
        console.error("Unable to remove extension previews", error),
      );
      onExit(createExtensionError("ERR_FRAME_GONE", "The extension host could not start."));
      if (this.host !== host) return;
      this.host = null;
      if (!this.stopping) this.onExit();
    });
    return host;
  }

  private ping(host: RunningHost): void {
    if (this.sleeping) return;
    if (performance.now() - host.lastPong >= EXTENSION_HEARTBEAT_TIMEOUT_MS) {
      host.child.kill();
    } else if (host.native) {
      this.post(host, { type: "ping", sequence: ++host.sequence });
    }
  }

  private post(
    host: RunningHost,
    message: ExtensionProcessMessage,
    transfer?: MessagePortMain[],
  ): void {
    host.child.postMessage(message, transfer);
  }
}
