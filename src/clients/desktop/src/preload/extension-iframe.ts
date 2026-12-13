import { ipcRenderer, webFrame } from "electron";
import type { ExtensionFrameMount } from "../shared/contracts";
import { relayExtensionPage } from "./extension-page-relay";

type MountedPage = {
  frame: HTMLIFrameElement;
  mountId: string;
  origin: string;
  hello: boolean;
  disconnect?: () => void;
};

export function createExtensionIframePreload() {
  const pages = new Map<string, MountedPage>();
  const remove = (frameId: string, page: MountedPage) => {
    pages.delete(frameId);
    page.disconnect?.();
    page.frame.remove();
    if (pages.size === 0) observer.disconnect();
  };
  const observer = new MutationObserver(() => {
    for (const [frameId, page] of pages) {
      if (!page.frame.isConnected) {
        remove(frameId, page);
        ipcRenderer.send("agw:extension-iframe-removed", frameId, page.mountId);
      }
    }
  });
  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    const data = event.data as Record<string, unknown> | null;
    if (
      data?.type !== "agw-extension/hello" ||
      data.apiVersion !== 2 ||
      Object.keys(data).length !== 2 ||
      event.ports.length !== 0
    )
      return;
    for (const [frameId, page] of pages) {
      if (
        page.hello ||
        !page.frame.isConnected ||
        event.origin !== page.origin ||
        event.source !== page.frame.contentWindow
      )
        continue;
      page.hello = true;
      void ipcRenderer.invoke("agw:extension-iframe-hello", frameId, page.mountId).catch(() => {
        if (pages.get(frameId) === page) {
          remove(frameId, page);
          ipcRenderer.send("agw:extension-iframe-removed", frameId, page.mountId);
        }
      });
      break;
    }
  });
  ipcRenderer.on("agw:extension-iframe-port", (event, { frameId, mountId }) => {
    const page = pages.get(frameId);
    const target = page?.frame.contentWindow;
    if (
      !page ||
      page.mountId !== mountId ||
      !page.hello ||
      page.disconnect ||
      !page.frame.isConnected ||
      !target ||
      event.ports.length !== 1
    ) {
      for (const port of event.ports) port.close();
      return;
    }
    const relay = relayExtensionPage(event.ports[0]);
    page.disconnect = relay.close;
    target.postMessage({ type: "agw-extension/port" }, page.origin, [relay.port]);
  });
  ipcRenderer.on("agw:remove-extension-iframe", (_event, frameId: string, mountId: string) => {
    const page = pages.get(frameId);
    if (page?.mountId === mountId) remove(frameId, page);
  });
  window.addEventListener(
    "pagehide",
    () => {
      for (const [frameId, page] of pages) remove(frameId, page);
    },
    { once: true },
  );

  return {
    focus(frameId: string) {
      const frame = pages.get(frameId)?.frame;
      if (frame?.isConnected && !frame.inert) frame.focus();
    },
    async mount(frameId: string, mount: ExtensionFrameMount) {
      const selector = `iframe[data-extension-iframe="${CSS.escape(frameId)}"]`;
      const frame = document.querySelector<HTMLIFrameElement>(selector);
      const url = new URL(mount.url);
      if (
        pages.has(frameId) ||
        !frame?.isConnected ||
        frame.hasAttribute("src") ||
        frame.hasAttribute("srcdoc") ||
        url.protocol !== "agw-extension:" ||
        url.username ||
        url.password ||
        url.port
      )
        throw new Error("The iframe mount is invalid.");
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
      frame.title = mount.title;
      frame.allow = mount.allow;
      const page = {
        frame,
        mountId: mount.mountId,
        origin: `${url.protocol}//${url.host}`,
        hello: false,
      };
      pages.set(frameId, page);
      observer.observe(document, { childList: true, subtree: true });
      try {
        const token = webFrame.getFrameForSelector(selector)?.frameToken;
        if (!token) throw new Error("The initial iframe token is unavailable.");
        await ipcRenderer.invoke("agw:bind-extension-iframe", mount.mountId, token);
        if (pages.get(frameId) !== page || !frame.isConnected)
          throw new Error("The iframe was removed.");
        frame.src = url.href;
      } catch (error) {
        if (pages.get(frameId) === page) remove(frameId, page);
        ipcRenderer.send("agw:extension-iframe-removed", frameId, mount.mountId);
        throw error;
      }
    },
  };
}
