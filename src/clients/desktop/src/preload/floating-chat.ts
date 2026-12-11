import { contextBridge, ipcRenderer } from "electron";

import {
  type AgwFloatingChatButtonBridge,
  EXTENSION_FLOATING_BUTTON_CHANNEL,
  EXTENSION_FLOATING_BUTTON_SWITCH,
} from "../shared/contracts/floating-chat";

const channel = process.argv.includes(EXTENSION_FLOATING_BUTTON_SWITCH)
  ? EXTENSION_FLOATING_BUTTON_CHANNEL
  : "agw:floating-chat-button";

const bridge: AgwFloatingChatButtonBridge = {
  getState: () => ipcRenderer.invoke(`${channel}:get-state`),
  ready: () => ipcRenderer.send(`${channel}:ready`),
  drag: (drag) => ipcRenderer.send(`${channel}:drag`, drag),
  open: () => ipcRenderer.send(`${channel}:open`),
  onState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) =>
      listener(state);
    ipcRenderer.on(`${channel}:state`, handler);
    return () => ipcRenderer.off(`${channel}:state`, handler);
  },
};

contextBridge.exposeInMainWorld("agwFloatingChatButton", bridge);
