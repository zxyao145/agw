// extension frame 的 preload：不暴露任何方法，只转交握手消息与端口，并报告被 CSP 拦截的请求。
// The extension frame preload exposes nothing; it relays the handshake and the port and reports CSP-blocked requests.
import { ipcRenderer } from "electron";
import { toExtensionErrorData } from "@agw/extension-sdk";
import { createExtensionRpcPort, ExtensionRpcScheduler } from "../shared/extension-transport";

let helloSent = false;
let nextCspReport = 0;

window.addEventListener("message", (event: MessageEvent) => {
  if (helloSent || event.source !== window) return;
  const data = event.data as { type?: unknown; manifestVersion?: unknown } | null;
  if (typeof data !== "object" || data === null || data.type !== "agw-extension/hello") return;
  if (!Number.isSafeInteger(data.manifestVersion)) return;
  helloSent = true;
  ipcRenderer.send("agw-extension:hello", { manifestVersion: data.manifestVersion });
});

ipcRenderer.once("agw-extension:port", (event) => {
  const [port] = event.ports;
  if (!port) return;
  const { port1, port2 } = new MessageChannel();
  const scheduler = new ExtensionRpcScheduler();
  const queuedRequests = new Map<number, AbortController>();
  // 原生端口留在隔离环境中。The native port stays in the isolated world.
  const host = createExtensionRpcPort(port, { onClose: () => port1.close() });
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
        host.close();
        port1.close();
      }
      return;
    }
    const requestId = data.kind === "request" ? id : null;
    if (requestId === null) {
      void scheduler.schedule("page", () => host.postMessage(data, [])).catch(() => host.close());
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
  port1.addEventListener(
    "close",
    () => {
      scheduler.cancelOwner("page");
      host.close();
    },
    { once: true },
  );
  host.start();
  window.postMessage({ type: "agw-extension/port" }, location.origin, [port2]);
});

// CSP 在请求发出前拒绝，主进程看不到这些请求；转交给主进程记录为被拦截的请求。
// CSP refuses requests before they are sent, so main never sees them; forward them as blocked requests.
document.addEventListener("securitypolicyviolation", (event) => {
  const now = performance.now();
  if (now < nextCspReport) return;
  nextCspReport = now + 250;
  ipcRenderer.send("agw-extension:csp-violation", {
    blockedUri: event.blockedURI.slice(0, 2048),
    directive: event.effectiveDirective.slice(0, 128),
  });
});
