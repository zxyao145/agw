import { toExtensionErrorData } from "@agw/extension-sdk";
import { createExtensionRpcPort, ExtensionRpcScheduler } from "../shared/extension-transport";

/** 原生端口留在隔离环境中。The native port stays in the isolated world. */
export function relayExtensionPage(port: MessagePort) {
  const { port1, port2 } = new MessageChannel();
  const scheduler = new ExtensionRpcScheduler();
  const queuedRequests = new Map<number, AbortController>();
  const host = createExtensionRpcPort(port, { onClose: () => close() });
  const close = () => {
    scheduler.cancelOwner("page");
    queuedRequests.clear();
    port1.close();
    host.close();
  };
  host.addEventListener("message", ({ data }) => port1.postMessage(data));
  port1.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!data || typeof data !== "object" || !("kind" in data)) return;
    const id =
      "id" in data && typeof data.id === "number" && Number.isSafeInteger(data.id) ? data.id : null;
    if (data.kind === "cancel" || data.kind === "pong") {
      if (data.kind === "cancel" && id !== null) {
        const queued = queuedRequests.get(id);
        if (queued) {
          queued.abort();
          return;
        }
      }
      try {
        host.postMessage(data, []);
      } catch {
        close();
      }
      return;
    }
    const requestId = data.kind === "request" ? id : null;
    if (requestId === null) {
      void scheduler.schedule("page", () => host.postMessage(data, [])).catch(close);
      return;
    }
    if (queuedRequests.has(requestId)) return;
    const controller = new AbortController();
    queuedRequests.set(requestId, controller);
    void scheduler
      .schedule(
        "page",
        () => {
          queuedRequests.delete(requestId);
          host.postMessage(data, []);
        },
        { signal: controller.signal },
      )
      .catch((error: unknown) => {
        if (queuedRequests.get(requestId) === controller) queuedRequests.delete(requestId);
        if (!controller.signal.aborted) {
          port1.postMessage({
            kind: "response",
            id: requestId,
            ok: false,
            error: toExtensionErrorData(error),
          });
        }
      });
  };
  port1.addEventListener("close", close, { once: true });
  host.start();
  return { port: port2, close };
}
