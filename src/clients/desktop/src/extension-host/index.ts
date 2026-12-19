import { RpcEndpoint } from "@agw/extension-sdk";
import type { MessagePortMain } from "electron";
import { extensionNativePort, type ExtensionProcessMessage } from "../shared/extension-process";
import {
  ExtensionRpcBulkBudget,
  createExtensionRpcPort,
  MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
} from "../shared/extension-transport";
import { ExtensionNativeServices } from "./native-services";
import { extensionHttpTransfer } from "./http-transfer";
import { ExtensionPreviewStore } from "./preview-store";
import { UtilityExtensionBroker } from "./utility-broker";

const parent = process.parentPort;
const pageBulkBudget = new ExtensionRpcBulkBudget(MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES);
let native: RpcEndpoint | undefined;
let previews: ExtensionPreviewStore | undefined;
let httpRequest: ReturnType<typeof extensionHttpTransfer> | undefined;
let services: ExtensionNativeServices | undefined;
let workbench: UtilityExtensionBroker | undefined;

parent.on(
  "message",
  ({ data, ports }: { data: ExtensionProcessMessage; ports: MessagePortMain[] }) => {
    if (data.type === "ping") {
      parent.postMessage({ type: "pong", sequence: data.sequence });
      return;
    }
    const [port] = ports;
    if (!port) return;
    if (data.type === "native") {
      native = new RpcEndpoint(
        createExtensionRpcPort(extensionNativePort(port), {
          maxBulkBytes: MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
          onClose: (error) => {
            if (error) {
              native?.close("ERR_CONNECTION_CLOSED", error.message);
              process.exit(1);
            }
          },
        }),
        {
          request: (method, args, signal) => services!.request(method, args, signal),
          event: (name, value) => {
            if (name === "dropPage") {
              const { frameId, pageId } = value as { frameId: string; pageId: string | undefined };
              workbench?.disconnectPage(frameId, pageId);
            } else if (name === "dropWorkbench") {
              workbench?.dispose();
              workbench = undefined;
            } else if (name === "pausePageHeartbeat") {
              const { frameId, pageId, paused } = value as {
                frameId: string;
                pageId: string;
                paused: boolean;
              };
              workbench?.pauseHeartbeat(frameId, pageId, paused);
            } else if (name === "setSleeping") {
              workbench?.setSleeping(value === true);
            }
          },
        },
      );
      services = new ExtensionNativeServices(native, (event) => {
        workbench?.fileChanged(event);
      });
      previews = new ExtensionPreviewStore(data.previewDirectory);
      httpRequest = extensionHttpTransfer(native, data.previewDirectory);
      return;
    }
    if (data.type === "workbench" && native && previews && services && httpRequest) {
      workbench?.dispose();
      const attached = new UtilityExtensionBroker(
        native,
        createExtensionRpcPort(extensionNativePort(port), {
          maxBulkBytes: 0,
          maxIncomingBulkBytes: 0,
        }),
        data.hostInstanceId,
        previews,
        services,
        httpRequest.request,
        httpRequest.cancel,
        createExtensionRpcPort(extensionNativePort(ports[1]), {
          maxBulkBytes: MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
        }),
      );
      workbench = attached;
      port.once("close", () => {
        if (workbench !== attached) return;
        attached.dispose();
        workbench = undefined;
      });
      return;
    }
    if (data.type === "page" && workbench) {
      const attached = workbench;
      const { page } = data;
      attached.attachPage(
        page,
        createExtensionRpcPort(extensionNativePort(port), { bulkBudget: pageBulkBudget }),
      );
      port.once("close", () => attached.disconnectPage(page.frameId, page.pageId));
      return;
    }
    port.close();
  },
);
