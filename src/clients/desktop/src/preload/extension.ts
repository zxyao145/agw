// extension frame 的 preload：不暴露任何方法，只转交握手消息与端口，并报告被 CSP 拦截的请求。
// The extension frame preload exposes nothing; it relays the handshake and the port and reports CSP-blocked requests.
import { ipcRenderer } from "electron";
import { relayExtensionPage } from "./extension-page-relay";

let helloSent = false;
let nextCspReport = 0;

window.addEventListener("message", (event: MessageEvent) => {
  if (
    helloSent ||
    event.source !== window ||
    event.origin !== location.origin ||
    event.ports.length !== 0
  )
    return;
  const data = event.data as { type?: unknown; manifestVersion?: unknown } | null;
  if (typeof data !== "object" || data === null || data.type !== "agw-extension/hello") return;
  if (!Number.isSafeInteger(data.manifestVersion)) return;
  helloSent = true;
  ipcRenderer.send("agw-extension:hello", { manifestVersion: data.manifestVersion });
});

ipcRenderer.once("agw-extension:port", (event) => {
  const [port] = event.ports;
  if (!port) return;
  const relay = relayExtensionPage(port);
  window.postMessage({ type: "agw-extension/port" }, location.origin, [relay.port]);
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
