import type { ExtensionFrameKind } from "@agw/extension-sdk";
import type { MessagePortMain } from "electron";
import type { ExtensionPortMessage } from "./contracts";
import type { ExtensionNativePort } from "./extension-transport";

export const EXTENSION_HOST_PORT_CHANNEL = "agw:extension-host-port";
export const EXTENSION_HEARTBEAT_INTERVAL_MS = 5_000;
export const EXTENSION_HEARTBEAT_TIMEOUT_MS = 15_000;

export type ExtensionProcessPage = ExtensionPortMessage & {
  kind: ExtensionFrameKind;
  heartbeatPaused?: boolean;
};

export type ExtensionProcessMessage =
  | { type: "native"; previewDirectory: string }
  | { type: "workbench"; hostInstanceId: string }
  | { type: "page"; page: ExtensionProcessPage }
  | { type: "ping"; sequence: number };

export type ExtensionProcessPong = { type: "pong"; sequence: number };

export function extensionNativePort(port: MessagePortMain): ExtensionNativePort {
  return {
    postMessage: (message) => port.postMessage(message),
    addEventListener: (type, listener) => {
      if (type === "message") port.on(type, listener);
      else port.on(type, listener as () => void);
    },
    removeEventListener: (type, listener) => {
      if (type === "message") port.off(type, listener);
      else port.off(type, listener as () => void);
    },
    start: () => port.start(),
    close: () => port.close(),
  };
}
