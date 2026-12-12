import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { RpcEndpoint, type ExtensionWelcome, type HostContext } from "@agw/extension-sdk";
import type {
  BrokerExtension,
  FrameConnectionInfo,
} from "../../renderer/src/runtime/extensions/extension-bridge-broker";
import { createScratchDirectory } from "../main/scratch-directory.test-helper";
import { createExtensionRpcPort } from "../shared/extension-transport";
import { extensionHttpTransfer } from "./http-transfer";
import { ExtensionNativeServices } from "./native-services";
import { ExtensionPreviewStore } from "./preview-store";
import { UtilityExtensionBroker } from "./utility-broker";

test("workbench connects only live pages and relays complete context changes", async (t) => {
  const directory = await createScratchDirectory("utility-broker");
  const nativeChannel = new MessageChannel();
  const native = new RpcEndpoint(createExtensionRpcPort(nativeChannel.port1), {});
  const workbenchChannel = new MessageChannel();
  const workbench = new RpcEndpoint(createExtensionRpcPort(workbenchChannel.port1), {});
  const http = extensionHttpTransfer(native, directory.path);
  const broker = new UtilityExtensionBroker(
    native,
    createExtensionRpcPort(workbenchChannel.port2),
    "test-host",
    new ExtensionPreviewStore(directory.path),
    new ExtensionNativeServices(native),
    http.request,
    http.cancel,
  );
  const pageChannel = new MessageChannel();
  let receiveWelcome!: (welcome: ExtensionWelcome) => void;
  const welcome = new Promise<ExtensionWelcome>((resolve) => {
    receiveWelcome = resolve;
  });
  const contextChanges: HostContext[] = [];
  const page = new RpcEndpoint(createExtensionRpcPort(pageChannel.port1), {
    event: (name, data) => {
      if (name === "welcome") receiveWelcome(data as ExtensionWelcome);
      if (name === "context.changed") contextChanges.push(data as HostContext);
    },
    request: (method) => {
      assert.equal(method, "lifecycle.deactivate");
      return null;
    },
  });
  const info: FrameConnectionInfo = {
    instanceId: "sample",
    extensionId: "sample",
    frameId: "first-frame",
    pageId: "first-page",
    kind: "background",
    viewId: null,
    params: {},
    origin: null,
    releaseHash: null,
  };
  const extension: BrokerExtension = {
    manifest: { manifestVersion: 1, id: "sample", name: "Sample", version: "1.0.0" },
    permissions: ["context.project"],
    hostPermissions: [],
    storageUri: pathToFileURL(directory.path).href,
    origin: null,
    releaseHash: null,
    serverAvailable: true,
  };

  try {
    let connected = false;
    const connect = workbench.request("connect", [info, extension]).then(() => {
      connected = true;
    });
    await workbench.request("setTheme", [
      { theme: { id: "default", title: "Default", kind: "light", tokens: {} } },
    ]);
    assert.equal(connected, false);

    broker.attachPage(
      { ...info, type: "agw:extension-port" },
      createExtensionRpcPort(pageChannel.port2),
    );
    await connect;
    assert.equal((await welcome).frame.frameId, info.frameId);

    const closing = { ...info, frameId: "closing-frame", pageId: "closing-page" };
    const rejected = assert.rejects(workbench.request("connect", [closing, extension]), {
      code: "ERR_FRAME_CLOSING",
    });
    await workbench.request("setClosing", [closing.frameId]);
    await rejected;

    await t.test("one snapshot reaches the page when several context fields change", async () => {
      const identity = { profileId: "local", baseUrl: "http://localhost:30816", token: null };
      const initial = (await welcome).context;
      const context = {
        app: { ...initial.app, version: "0.5.0" },
        server: { id: "local", name: "Local", kind: "local" },
        workspace: { ...initial.workspace, activeMainViewId: "agw.chat" },
        user: null,
        project: { id: "project", name: "Project", description: null, directories: [] },
        conversation: { id: "conversation" },
        target: null,
      };
      await workbench.request("setContext", [identity, context, false]);
      await workbench.request("setContext", [identity, structuredClone(context), false]);
      await workbench.request("setClosing", [info.frameId]);
      await workbench.request("call", [info.frameId, "lifecycle.deactivate", {}]);

      assert.deepEqual(
        contextChanges.map(({ project }) => project?.id ?? null),
        ["project"],
      );
      assert.equal(contextChanges[0]?.workspace.activeMainViewId, "agw.chat");
      assert.equal(contextChanges[0]?.conversation?.id, "conversation");
    });
  } finally {
    page.close();
    broker.dispose();
    workbench.close();
    native.close();
    nativeChannel.port2.close();
    await directory.dispose();
  }
});

test("cancelled watcher installation leaves the page with no watchers", async () => {
  const directory = await createScratchDirectory("utility-watch");
  const { port1, port2 } = new MessageChannel();
  const native = new RpcEndpoint(createExtensionRpcPort(port1), {});
  const services = new ExtensionNativeServices(native);
  const controller = new AbortController();
  const owner = { extensionId: "sample", frameId: "frame", pageId: "page" };
  try {
    const pending = services.request(
      "extensionWatch",
      {
        context: {
          extensionId: owner.extensionId,
          storageDirectory: directory.path,
          grantedPermissions: [],
        },
        owner,
        request: { watchId: "watch", uri: pathToFileURL(directory.path).href, recursive: false },
      },
      controller.signal,
    );
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    const resources = await services.request(
      "extensionFrameResources",
      owner,
      new AbortController().signal,
    );
    assert.deepEqual(resources, { watchers: 0 });
  } finally {
    await services.request("extensionReleaseAll", {}, new AbortController().signal);
    native.close();
    port2.close();
    await directory.dispose();
  }
});
