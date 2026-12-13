import { EXTENSION_HOST_PORT_CHANNEL } from "@desktop/shared/extension-process";
import type { BrokerExtension, FrameConnectionInfo } from "./extension-bridge-broker";
import { ExtensionWorkbench } from "./extension-workbench";

const workbench = new ExtensionWorkbench(new Map());
window.addEventListener("message", (event) => {
  if (
    event.source === window &&
    event.origin === location.origin &&
    event.data?.type === EXTENSION_HOST_PORT_CHANNEL &&
    event.ports.length === 1
  )
    workbench.attach(event.ports[0]);
});
Object.assign(window, {
  async connectTestExtension(info: FrameConnectionInfo, extension: BrokerExtension) {
    await workbench.whenAttached();
    await workbench.request("connect", info, extension);
  },
});
