import { ipcRenderer } from "electron";
import type { ExtensionFrameMount, FloatingChatButtonDrag } from "../shared/contracts";
import { createExtensionIframePreload } from "./extension-iframe";

/** Chromium 跨进程 iframe 会干扰原生 CSS 拖动区域，由可信顶层捕获指针。Capture the pointer in the trusted top frame since out-of-process iframes interfere with native CSS drag regions. */
function installPopupDrag(grip: HTMLElement): void {
  let pointer: number | null = null;
  const send = (phase: FloatingChatButtonDrag["phase"], { screenX, screenY }: PointerEvent) =>
    ipcRenderer.send("agw:extension-popup-drag", { phase, screenX, screenY });
  grip.addEventListener("pointerdown", (event) => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0 || pointer !== null) return;
    event.preventDefault();
    pointer = event.pointerId;
    grip.setPointerCapture(pointer);
    send("start", event);
  });
  const events = {
    pointermove: "move",
    pointerup: "end",
    pointercancel: "cancel",
    lostpointercapture: "cancel",
  } as const;
  for (const type of Object.keys(events) as (keyof typeof events)[]) {
    grip.addEventListener(type, (event) => {
      if (!event.isTrusted || event.pointerId !== pointer) return;
      const phase = events[type];
      if (phase !== "move") pointer = null;
      send(phase, event);
    });
  }
}

if (process.isMainFrame) {
  const bridge = createExtensionIframePreload();
  window.addEventListener(
    "DOMContentLoaded",
    () => {
      void (async () => {
        const { frameId, mount } = (await ipcRenderer.invoke("agw:extension-popup-mount")) as {
          frameId: string;
          mount: ExtensionFrameMount;
        };
        const grip = document.getElementById("agw-extension-popup-drag");
        if (grip) {
          grip.hidden = false;
          installPopupDrag(grip);
        }
        const frame = document.createElement("iframe");
        frame.dataset.extensionIframe = frameId;
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
        document.body.append(frame);
        await bridge.mount(frameId, mount);
      })().catch((error: unknown) => console.error("The extension popup could not mount.", error));
    },
    { once: true },
  );
  ipcRenderer.on("agw:focus-extension-iframe", (_event, frameId: string) => bridge.focus(frameId));
}
