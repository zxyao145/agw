// extension 网络限制的集成测试：真实的 Extension session、出站代理与 WebContentsView。
// Integration test for extension network limits with a real Extension session, egress proxy and WebContentsView.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, createServer as createTcpServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { pipeline } from "node:stream/promises";
import type { ExtensionPermission } from "@agw/extension-sdk";
import { app, BrowserWindow, protocol, session, webContents } from "electron";
import { WebSocketServer } from "ws";
import yazl from "yazl";

import type { ExtensionEvent } from "../shared/contracts";
import { parseHostPermissions } from "../shared/extension-host-permissions";
import type { StorageInventory } from "../shared/extension-storage";
import { answerConfirmation } from "./confirmation/confirmation.integration-helper";
import { CONFIRMATION_SCHEME_PRIVILEGES } from "./confirmation/confirmation-protocol";
import { ConfirmationService } from "./confirmation/confirmation-service";
import {
  createConfirmationWindowFactory,
  prepareConfirmationSession,
  registerConfirmationIpc,
} from "./confirmation/confirmation-window";
import { registerExtensionIpc } from "./extensions/extension-ipc";
import { EXTENSION_SCHEME_PRIVILEGES } from "./extensions/extension-protocol";
import { ExtensionRuntime } from "./extensions/extension-runtime";
import { extensionPartition } from "./extensions/extension-session";
import { extensionInstanceId } from "./extensions/extension-instance";
import { DesktopSettingsStore } from "./settings/settings-store";

const serverExtension = process.argv.includes("--server-extension");
const iframe = process.argv.includes("--iframe");
const interruptStorage = process.argv.includes("--interrupt-storage");
const resumeStorage = process.argv.includes("--resume-storage");
const directory = resolve(
  ".scratch/extension-network",
  iframe ? "iframe" : "native",
  interruptStorage || resumeStorage ? "storage-recovery" : serverExtension ? "server" : "local",
);
const userData = join(directory, "user-data");
const HOST = "host-network-test";
const EXTENSION = "01a173c2-a2d2-7731-8616-73338f39b8b2";
const PEER = "01a173c2-a2d2-7731-8616-73338f39b8b4";
const ORIGIN = { serverId: "01a173c2-a2d2-7731-8616-73338f39b8b3", userId: "network-test" };
const INSTANCE = serverExtension ? extensionInstanceId(ORIGIN, EXTENSION) : EXTENSION;

protocol.registerSchemesAsPrivileged([
  {
    scheme: "agw",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  EXTENSION_SCHEME_PRIVILEGES,
  CONFIRMATION_SCHEME_PRIVILEGES,
]);
app.setPath("userData", userData);
app.setName("Agw extension network tests");
app.on("web-contents-created", (_event, contents) => {
  contents.on("preload-error", (_preloadEvent, _path, error) => console.error(error));
});

type RecordedRequest = { url: string; headers: IncomingMessage["headers"] };

async function listen(server: Server | ReturnType<typeof createTcpServer>): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No address.");
  return address.port;
}

/** 允许访问的 HTTP 服务，同时提供 Service Worker 与 Worker 页面。The allowed HTTP service with Service Worker and worker pages. */
async function startAllowedHttp(redirectPort: number) {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    requests.push({ url: request.url ?? "", headers: request.headers });
    const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
    const path = new URL(request.url ?? "/", "http://local").pathname;
    if (path === "/ping" || path === "/worker-ping") {
      response.writeHead(200, { ...headers, "Content-Type": "text/plain" }).end("ok");
    } else if (path === "/redirect-out") {
      response
        .writeHead(302, { ...headers, Location: `http://127.0.0.1:${redirectPort}/elsewhere` })
        .end();
    } else if (path === "/sw.js") {
      response
        .writeHead(200, { ...headers, "Content-Type": "text/javascript" })
        .end("self.addEventListener('fetch', () => {});");
    } else if (path === "/worker.js") {
      response
        .writeHead(200, { ...headers, "Content-Type": "text/javascript" })
        .end(
          "postMessage('dedicated-ready'); setInterval(() => fetch('/worker-ping?from=dedicated'), 150);",
        );
    } else if (path === "/shared-worker.js") {
      response
        .writeHead(200, { ...headers, "Content-Type": "text/javascript" })
        .end(
          "onconnect = (event) => { event.ports[0].postMessage('shared-ready'); }; setInterval(() => fetch('/worker-ping?from=shared'), 150);",
        );
    } else if (path === "/sw-page.html") {
      response.writeHead(200, { ...headers, "Content-Type": "text/html" })
        .end(`<!doctype html><script>
        const report = (key, value) => parent.postMessage({ key, value }, "*");
        navigator.serviceWorker.register("/sw.js").then(() => report("sw", "registered"), (error) => report("sw", "failed:" + error.message));
        const dedicated = new Worker("/worker.js");
        dedicated.onmessage = (event) => report("dedicated", event.data);
        const shared = new SharedWorker("/shared-worker.js");
        shared.port.onmessage = (event) => report("shared", event.data);
        shared.port.start();
      </script>`);
    } else {
      response.writeHead(404, headers).end();
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return { server, requests, port: await listen(server) };
}

/** 未声明的服务：只记录收到的连接。An undeclared service that records connections. */
async function startCounter() {
  let connections = 0;
  const server = createTcpServer((socket) => {
    connections += 1;
    socket.on("error", () => undefined);
    socket.end();
  });
  return { server, port: await listen(server), connections: () => connections };
}

async function startTcpTarget() {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  });
  return { server, sockets, port: await listen(server), connections: () => connections };
}

async function startUpstreamProxy() {
  const tunnels: string[] = [];
  const server = createServer();
  server.on("connect", (request, client: Socket, head: Buffer) => {
    tunnels.push(request.url ?? "");
    const [host, port] = (request.url ?? "").split(":");
    const target = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) target.write(head);
      target.pipe(client);
      client.pipe(target);
    });
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
  });
  return { server, tunnels, port: await listen(server) };
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(50);
  }
  throw new Error(`Timed out: ${message}`);
}

async function run(): Promise<void> {
  if (!resumeStorage) await rm(directory, { recursive: true, force: true });
  await mkdir(userData, { recursive: true });
  await app.whenReady();

  const deniedHttp = await startCounter();
  const allowedHttp = await startAllowedHttp(deniedHttp.port);
  const wsServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wsServer, "listening");
  const allowedWsPort = (wsServer.address() as { port: number }).port;
  const openWsClients = new Set<import("ws").WebSocket>();
  let socketConnections = 0;
  wsServer.on("connection", (client) => {
    socketConnections++;
    openWsClients.add(client);
    client.on("close", () => openWsClients.delete(client));
  });
  const deniedWs = await startCounter();
  const allowedTcp = await startTcpTarget();
  const deniedTcp = await startCounter();
  const udpPackets: Buffer[] = [];
  const udp = createSocket("udp4");
  udp.on("message", (message) => udpPackets.push(message));
  udp.bind(0, "127.0.0.1");
  await once(udp, "listening");
  const udpPort = udp.address().port;
  const upstream = await startUpstreamProxy();

  const hostPermissions = [
    `http://127.0.0.1:${allowedHttp.port}`,
    `ws://127.0.0.1:${allowedWsPort}`,
    `https://127.0.0.1:${allowedTcp.port}`,
  ];
  const root = serverExtension
    ? join(directory, "server-source", EXTENSION)
    : join(userData, "extensions", "packages", EXTENSION);
  await mkdir(root, { recursive: true });
  const popupFixture = iframe && !serverExtension;
  const resources = {
    "index.html": '<!doctype html><script type="module" src="./main.js"></script>',
    "main.js":
      'import { connect } from "/__agw/sdk.js";\ndocument.body.dataset.module = "loaded";\nconnect().then(api => window.extensionApi = api);\n',
    "worker.js": 'postMessage("running");',
    ...(popupFixture && {
      "background.js":
        'import { connect } from "/__agw/sdk.js"; connect().then(api => window.extensionApi = api);',
    }),
  };
  const contributes = {
    mainViews: [{ id: "app", title: "App", icon: "Box", entry: "index.html" }],
  };
  const apiVersion = iframe ? 2 : 1;
  const desktop = {
    apiVersion,
    contributes,
    hostPermissions,
    ...(popupFixture && {
      background: "background.js",
      permissions: ["ui.floatingButton", "clipboard.write"] satisfies ExtensionPermission[],
    }),
  };
  const manifest =
    serverExtension || iframe
      ? {
          manifestVersion: 2,
          id: EXTENSION,
          name: "network-test",
          displayName: "Network test",
          version: "1.0.0",
          targets: 2,
          desktop,
          files: Object.fromEntries(
            Object.entries(resources).map(([path, content]) => [
              path,
              createHash("sha256").update(content).digest("hex"),
            ]),
          ),
        }
      : {
          manifestVersion: 1,
          id: EXTENSION,
          name: "Network test",
          version: "1.0.0",
          contributes,
          hostPermissions,
        };
  const manifestBytes = JSON.stringify(manifest);
  const releaseHash = serverExtension
    ? createHash("sha256").update(manifestBytes).digest("hex")
    : null;
  if (!resumeStorage) {
    await writeFile(join(root, "manifest.json"), manifestBytes);
    for (const [path, content] of Object.entries(resources))
      await writeFile(join(root, path), content);
    if (iframe) {
      const peerPath = join(userData, "extensions", "packages", PEER);
      await mkdir(peerPath, { recursive: true });
      await writeFile(
        join(peerPath, "manifest.json"),
        JSON.stringify({
          ...manifest,
          id: PEER,
          name: "network-peer",
          displayName: "Network peer",
        }),
      );
      for (const [path, content] of Object.entries(resources))
        await writeFile(join(peerPath, path), content);
    }
  }

  // 宿主窗口用生产 preload 收集推送事件。The host window collects pushed events through the production preload.
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: resolve("dist/preload/index.js"),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (iframe) {
    const [script, container] = await Promise.all([
      readFile(join(__dirname, "..", "workbench.js"), "utf8"),
      readFile(resolve("renderer/public/extension-container.html"), "utf8"),
    ]);
    session.defaultSession.protocol.handle("agw", (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/workbench.js")
        return new Response(script, { headers: { "Content-Type": "text/javascript" } });
      return new Response(
        path === "/extension-container.html"
          ? container
          : '<!doctype html><body><script src="/workbench.js"></script></body>',
        { headers: { "Content-Type": "text/html" } },
      );
    });
  }
  await window.loadURL(iframe ? "agw://app/" : `http://127.0.0.1:${allowedHttp.port}/ping`);
  await window.webContents.executeJavaScript(
    "window.__events = []; window.agwDesktop.onExtensionEvent((event) => window.__events.push(event)); true",
  );
  const events = async (): Promise<ExtensionEvent[]> =>
    (await window.webContents.executeJavaScript("window.__events")) as ExtensionEvent[];

  const settings = new DesktopSettingsStore(userData, "client", {
    encrypt: (value) => Buffer.from(value, "utf8"),
    decrypt: (value) => value.toString("utf8"),
  });
  const confirmations = new ConfirmationService({
    openWindow: createConfirmationWindowFactory({
      parent: () => window,
      preloadPath: resolve("dist/preload/confirmation.js"),
      session: prepareConfirmationSession(resolve("dist/confirmation")),
    }),
  });
  registerConfirmationIpc(confirmations);
  const runtime = new ExtensionRuntime({
    userDataDirectory: userData,
    appVersion: "0.5.0",
    sdkDirectory: resolve("resources/extension-sdk"),
    // 这个测试只使用临时目录中的 extension。This test uses only the extension in its scratch directory.
    bundledExtensionsDirectory: join(directory, "bundled-extensions"),
    extensionPreloadPath: resolve("dist/preload/extension.js"),
    ...(iframe && {
      iframeHost: {
        hostOrigin: "agw://app",
        containerUrl: "agw://app/extension-container.html",
        popupPreloadPath: resolve("dist/preload/extension-popup.js"),
        storagePreloadPath: resolve("dist/preload/extension-storage.js"),
      },
    }),
    floatingButtonPage: {
      preloadPath: resolve("dist/preload/floating-chat.js"),
      pageDirectory: resolve("dist/floating-chat"),
    },
    settings,
    confirmations,
    getMainWindow: () => window,
    onSettingsChanged: async () => undefined,
    log: (message) => console.info(message),
  });
  if (iframe) runtime.configureWorkbenchSession(window.webContents.session);
  await runtime.initialize();
  // 与 index.ts 相同地注册 extension 通道；测试窗口是唯一的宿主。Register the channels as index.ts does; the test window is the only host.
  registerExtensionIpc({
    runtime,
    confirmations,
    assertTrusted: (event) => {
      assert.equal(event.sender, window.webContents);
      assert.equal(event.senderFrame, window.webContents.mainFrame);
    },
    runtimeState: async () => {
      throw new Error("The runtime state is not used by this test.");
    },
  });
  await runtime.attachHost(HOST);
  const syncRelease = async (
    version: string,
    hosts: string[],
    revision: number,
    origin = ORIGIN,
  ): Promise<string> => {
    const nextManifest = {
      ...manifest,
      version,
      desktop: { ...desktop, hostPermissions: hosts },
    };
    const bytesManifest = JSON.stringify(nextManifest);
    const nextReleaseHash = createHash("sha256").update(bytesManifest).digest("hex");
    await writeFile(join(root, "manifest.json"), bytesManifest);
    const archivePath = join(directory, `server-package-${version}.zip`);
    const archive = new yazl.ZipFile();
    for (const file of ["manifest.json", ...Object.keys(resources)])
      archive.addFile(join(root, file), file);
    archive.end();
    await pipeline(archive.outputStream, createWriteStream(archivePath));
    const bytes = await readFile(archivePath);
    await runtime.syncServerExtensionCatalog(HOST, {
      origin,
      catalog: {
        serverId: origin.serverId,
        revision,
        extensions: [
          {
            id: EXTENSION,
            name: "network-test",
            displayName: "Network test",
            version,
            releaseHash: nextReleaseHash,
            packageHash: createHash("sha256").update(bytes).digest("hex"),
            manifest: nextManifest,
          },
        ],
      },
      archives: [{ extensionId: EXTENSION, releaseHash: nextReleaseHash, bytes }],
    });
    return nextReleaseHash;
  };
  if (serverExtension) assert.equal(await syncRelease("1.0.0", hostPermissions, 1), releaseHash);
  const bytes = new Uint8Array([0, 3, 255]);
  const record = {
    name: "first",
    bytes,
    view: new DataView(bytes.buffer, 1),
    metadata: new Map([["values", new Set([4n, new Date(0)])]]),
  };
  const assertStored = async (area: "legacy" | "workbench", value: string) => {
    await runtime.storageDocuments!.use(INSTANCE, area, async (port) => {
      const state = await port.request<StorageInventory>("inventory", null);
      assert.deepEqual(state.localStorage, [["preference", value]]);
      assert.equal(state.databases[0]?.version, 3);
      assert.equal(state.databases[0]?.stores[0]?.indexes[0]?.name, "by-name");
      const records = await port.request<Array<{ key: unknown; value: typeof record }>>("read", {
        name: "test",
        store: "items",
      });
      assert.deepEqual(records, [{ key: [4, "sample"], value: record }]);
      assert.equal(records[0]!.value.bytes.buffer, records[0]!.value.view.buffer);
    });
  };
  const journal = async () =>
    JSON.parse(
      await readFile(
        join(
          userData,
          "extensions",
          "ui-storage",
          createHash("sha256").update("agw://app").digest("hex"),
          `${INSTANCE}.json`,
        ),
        "utf8",
      ),
    ) as { phase: string; current?: { area: string } };
  if (resumeStorage) {
    assert.equal((await journal()).phase, "copying");
    await runtime.beginActivation(HOST, INSTANCE);
    runtime.endActivation(HOST, INSTANCE);
    await assertStored("legacy", "latest");
    await assertStored("workbench", "latest");
    const recovered = await journal();
    assert.equal(recovered.phase, "complete");
    assert.equal(recovered.current?.area, "legacy");
    console.log("PASS restarting Electron resumes an interrupted storage migration");
    return;
  }
  // 启用的权限由确认窗口批准。The confirmation window approves the permissions for enabling.
  const enabled = runtime.setEnabled(INSTANCE, true);
  const approval = await answerConfirmation("Enable");
  assert.ok(approval.includes(hostPermissions[0]), approval);
  assert.equal(await enabled, true);
  if (iframe) {
    await runtime.storageDocuments!.use(INSTANCE, "legacy", async (port) => {
      await port.request("initialize", {
        localStorage: [["preference", "legacy"]],
        databases: [
          {
            name: "test",
            version: 3,
            stores: [
              {
                name: "items",
                keyPath: null,
                autoIncrement: false,
                indexes: [{ name: "by-name", keyPath: "name", unique: true, multiEntry: false }],
              },
            ],
          },
        ],
      });
      await port.request("write", {
        name: "test",
        store: "items",
        rows: [{ key: [4, "sample"], value: record }],
      });
    });
  }
  const activation = await runtime.beginActivation(HOST, INSTANCE);
  const activateVersion = async (version: string, apiVersion: 1 | 2) => {
    await writeFile(
      join(root, "manifest.json"),
      JSON.stringify({ ...manifest, version, desktop: { ...desktop, apiVersion } }),
    );
    await runtime.listExtensions();
    await runtime.beginActivation(HOST, INSTANCE);
    runtime.endActivation(HOST, INSTANCE);
  };
  if (interruptStorage) {
    runtime.endActivation(HOST, INSTANCE);
    await runtime.releaseResources(HOST, INSTANCE);
    const documents = runtime.storageDocuments!;
    await documents.use(INSTANCE, "workbench", (port) =>
      port.request("initialize", { localStorage: [["preference", "latest"]], databases: [] }),
    );
    // 保持旧库连接打开，让真正的浏览器操作中断回退。Keep the old database open so Chromium interrupts the downgrade.
    const created = once(app, "web-contents-created", { signal: AbortSignal.timeout(15_000) });
    await documents.use(INSTANCE, "legacy", async () => {
      const [, contents] = (await created) as [Electron.Event, Electron.WebContents];
      assert.equal(contents.mainFrame.origin, `agw-extension://${INSTANCE}`);
      await contents.executeJavaScript(`new Promise((resolve, reject) => {
        const request = indexedDB.open("test");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          window.testDatabase = request.result;
          window.testDatabase.onversionchange = () => { window.deleteRequested = true; };
          resolve();
        };
      })`);
      await assert.rejects(activateVersion("0.9.0", 1), /workbench extension storage document/);
      assert.equal(await contents.executeJavaScript("window.deleteRequested"), true);
      assert.equal(await contents.executeJavaScript('localStorage.getItem("preference")'), null);
      assert.equal((await journal()).phase, "copying");
    });
    await assertStored("workbench", "latest");
    console.log("PASS a blocked IndexedDB deletion leaves the source and recovery journal intact");
    return;
  }
  const extensionSession = session.fromPartition(extensionPartition(INSTANCE));
  if (iframe) {
    await assertStored("workbench", "legacy");
    console.log(
      "PASS the workbench partition reopens migrated localStorage and typed IndexedDB records",
    );
  }
  let swRegistrations = 0;
  extensionSession.serviceWorkers.on("registration-completed", () => (swRegistrations += 1));
  const mount = runtime.createFrame(HOST, {
    instanceId: INSTANCE,
    extensionId: EXTENSION,
    origin: serverExtension ? ORIGIN : null,
    releaseHash,
    frameId: "frame-1",
    kind: "mainView",
    viewId: "app",
    entry: "index.html",
    backgroundColor: "#ffffff",
  });
  if (iframe) {
    assert.ok(mount);
    const mountFrame = (frameId: string, instructions: typeof mount) =>
      window.webContents.executeJavaScript(`(async () => {
      const frame = document.createElement("iframe");
      frame.dataset.extensionIframe = ${JSON.stringify(frameId)};
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
      document.body.append(frame);
      await window.agwDesktop.mountExtensionFrame(${JSON.stringify(frameId)}, ${JSON.stringify(instructions)});
    })()`);
    await mountFrame("frame-1", mount);
    try {
      await waitFor(() => runtime.iframes!.isCurrentPage("frame-1"), "the registered iframe port");
    } catch (error) {
      console.error(await events(), runtime.registry.get("frame-1"));
      throw error;
    }
    const registered = runtime.registry.get("frame-1")!;
    const child = window.webContents.mainFrame.frames.find(
      (frame) => frame.frameTreeNodeId === registered.frameTreeNodeId,
    );
    assert.ok(child);
    assert.equal(child.origin, `agw-extension://${INSTANCE}`);
    assert.equal(await child.executeJavaScript("document.body.dataset.module"), "loaded");
    assert.equal(await child.executeJavaScript('localStorage.getItem("preference")'), "legacy");
    assert.equal(await child.executeJavaScript("typeof window.agwDesktop"), "undefined");
    await assert.rejects(mountFrame("duplicate", mount), /mount is unavailable/u);
    assert.equal(
      await window.webContents.executeJavaScript(
        `fetch("http://127.0.0.1:${allowedHttp.port}/ping").then((r) => r.text())`,
      ),
      "ok",
    );
    const received = allowedHttp.requests.length;
    assert.equal(
      await child.executeJavaScript(
        `fetch("http://127.0.0.1:${allowedHttp.port}/ping").then(() => "allowed", () => "blocked")`,
      ),
      "blocked",
    );
    assert.equal(allowedHttp.requests.length, received);
    assert.equal(
      await child.executeJavaScript(`new Promise((resolve) => {
      const socket = new WebSocket("ws://127.0.0.1:${allowedWsPort}");
      socket.onopen = () => resolve("allowed");
      socket.onerror = () => resolve("blocked");
    })`),
      "blocked",
    );
    assert.equal(socketConnections, 0);
    const collect = (servers: string) => `(async () => {
      const pc = new RTCPeerConnection({ iceServers: ${servers} });
      try {
        pc.createDataChannel("probe");
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((resolve) => {
          pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve();
          setTimeout(resolve, 3000);
        });
      } finally { pc.close(); }
      return true;
    })()`;
    const ice = `[
      { urls: "stun:127.0.0.1:${udpPort}" },
      { urls: ["turn:127.0.0.1:${allowedTcp.port}?transport=tcp", "turn:127.0.0.1:${udpPort}?transport=udp"], username: "user", credential: "secret" }
    ]`;
    await window.webContents.executeJavaScript(collect(ice));
    assert.ok(
      udpPackets.length > 0 && allowedTcp.connections() > 0,
      "The control page reaches UDP and TCP.",
    );
    const rtcBefore = [udpPackets.length, allowedTcp.connections()];
    await child.executeJavaScript(collect(ice));
    await delay(400);
    assert.deepEqual([udpPackets.length, allowedTcp.connections()], rtcBefore);
    assert.equal(
      await child.executeJavaScript(`new Promise((resolve) => {
      try {
        const worker = new Worker("./worker.js", { type: "module" });
        worker.onmessage = () => { worker.terminate(); resolve("running"); };
        worker.onerror = () => { worker.terminate(); resolve("blocked"); };
      } catch { resolve("blocked"); }
    })`),
      "blocked",
    );
    assert.equal(await child.executeJavaScript('window.open("about:blank") === null'), true);
    const connectPage = async (
      frame: typeof registered,
      storageDirectory: string,
      document = window.webContents.mainFrame.frames.find(
        (item) => item.frameTreeNodeId === frame.frameTreeNodeId,
      ),
    ) => {
      const installed = (await runtime.listExtensions()).find(
        (item) => item.instanceId === frame.instanceId,
      );
      assert.ok(installed?.manifest && frame.pageId);
      const info = {
        frameId: frame.frameId,
        pageId: frame.pageId,
        instanceId: frame.instanceId,
        extensionId: frame.extensionId,
        origin: frame.origin,
        releaseHash: frame.releaseHash,
        viewId: frame.viewId,
        kind: frame.kind,
        params: {},
      };
      const extension = {
        manifest: installed.manifest,
        permissions: installed.grantedPermissions,
        hostPermissions: parseHostPermissions(installed.grantedHostPermissions),
        storageUri: pathToFileURL(storageDirectory).href,
        origin: frame.origin,
        releaseHash: frame.releaseHash,
        serverAvailable: true,
      };
      await window.webContents.executeJavaScript(
        `window.connectTestExtension(${JSON.stringify(info)}, ${JSON.stringify(extension)})`,
      );
      assert.ok(document);
      await waitFor(
        () => document.executeJavaScript("Boolean(window.extensionApi)") as Promise<boolean>,
        "the SDK welcome",
      );
      return document;
    };
    const enablingPeer = runtime.setEnabled(PEER, true);
    await answerConfirmation("Enable");
    assert.equal(await enablingPeer, true);
    const peerActivate = await runtime.beginActivation(HOST, PEER);
    const peerMount = runtime.createFrame(HOST, {
      instanceId: PEER,
      extensionId: PEER,
      origin: null,
      releaseHash: null,
      frameId: "peer",
      kind: "mainView",
      viewId: "app",
      entry: "index.html",
      backgroundColor: "#ffffff",
    });
    assert.ok(peerMount);
    await mountFrame("peer", peerMount);
    await waitFor(() => runtime.iframes!.isCurrentPage("peer"), "the second iframe port");
    const peer = await connectPage(runtime.registry.get("peer")!, peerActivate.storageDirectory);
    await connectPage(registered, activation.storageDirectory);
    const target = `http://127.0.0.1:${allowedHttp.port}/ping`;
    const send = (document: typeof child, caller: string) =>
      document.executeJavaScript(
        `window.extensionApi.http.request({url:${JSON.stringify(`${target}?caller=${caller}`)}}).then((r) => r.text())`,
      );
    assert.deepEqual(await Promise.all([send(child, "first"), send(peer, "peer")]), ["ok", "ok"]);
    assert.ok(allowedHttp.requests.some(({ url }) => url === "/ping?caller=first"));
    assert.ok(allowedHttp.requests.some(({ url }) => url === "/ping?caller=peer"));
    const proxies = await Promise.all(
      [INSTANCE, PEER].map((id) =>
        session.fromPartition(extensionPartition(id)).resolveProxy(target),
      ),
    );
    assert.equal(new Set(proxies).size, 2);
    assert.ok(proxies.every((proxy) => /^PROXY 127\.0\.0\.1:\d+$/u.test(proxy)));
    assert.equal(await peer.executeJavaScript('localStorage.getItem("preference")'), null);
    await peer.executeJavaScript('localStorage.setItem("preference", "peer"); true');
    await window.webContents.executeJavaScript(
      'localStorage.setItem("workbench", "retained"); true',
    );
    assert.equal(
      await child.executeJavaScript(`window.extensionApi.http.request({
      url:${JSON.stringify(`http://127.0.0.1:${allowedHttp.port}/redirect-out`)}
    }).then(() => "allowed", (error) => error.code)`),
      "ERR_HOST_NOT_PERMITTED",
    );
    assert.equal(deniedHttp.connections(), 0);
    assert.equal(
      await child.executeJavaScript(`window.extensionApi.http.request({
        url: ${JSON.stringify(`${target}?cancelled`)}, signal: AbortSignal.abort()
      }).then(() => false, () => true)`),
      true,
    );
    assert.equal(
      allowedHttp.requests.some(({ url }) => url === "/ping?cancelled"),
      false,
    );
    await child.executeJavaScript('localStorage.setItem("preference", "latest"); true');
    if (popupFixture) {
      const frameRequest = {
        instanceId: INSTANCE,
        extensionId: EXTENSION,
        origin: null,
        releaseHash: null,
        backgroundColor: "#ffffff",
      } as const;
      runtime.createFrame(HOST, {
        ...frameRequest,
        frameId: "background",
        kind: "background",
        viewId: null,
        entry: null,
      });
      await waitFor(() => !!runtime.registry.get("background")?.pageId, "the background page");
      const background = await connectPage(
        runtime.registry.get("background")!,
        activation.storageDirectory,
        runtime.views.get("background")!.view.webContents.mainFrame,
      );
      await background.executeJavaScript(`(async () => {
        window.testButton = await window.extensionApi.ui.createFloatingButton({ label: "Storage popup", popup: { view: "app" } });
        return true;
      })()`);
      const button = BrowserWindow.getAllWindows().find((candidate) => {
        const url = candidate.webContents.getURL();
        return URL.canParse(url) && new URL(url).searchParams.get("label") === "Storage popup";
      });
      assert.ok(button);
      const popupRequest = {
        ...frameRequest,
        frameId: "popup",
        kind: "floatingPopup",
        viewId: "app",
        entry: "index.html",
      } as const;
      assert.throws(
        () => runtime.createFrame(HOST, { ...popupRequest, floatingButtonId: window.id }),
        /live button/u,
      );
      runtime.createFrame(HOST, { ...popupRequest, floatingButtonId: button.id });
      await waitFor(() => runtime.iframes!.isCurrentPage("popup"), "the popup iframe port");
      const popupInfo = runtime.registry.get("popup")!;
      const owner = webContents.fromId(popupInfo.webContentsId)!;
      assert.equal(owner.session, window.webContents.session);
      const popup = await connectPage(
        popupInfo,
        activation.storageDirectory,
        owner.mainFrame.frames.find((item) => item.frameTreeNodeId === popupInfo.frameTreeNodeId),
      );
      assert.equal(await popup.executeJavaScript('localStorage.getItem("preference")'), "latest");
      assert.deepEqual(
        await popup.executeJavaScript(`[
        document.featurePolicy.allowsFeature("clipboard-write"),
        document.featurePolicy.allowsFeature("clipboard-read")
      ]`),
        [true, false],
      );
      assert.equal(
        await owner.executeJavaScript(
          `(() => {
            const strip = document.getElementById("agw-extension-popup-drag").getBoundingClientRect();
            return strip.height > 0 && strip.bottom === document.querySelector("iframe").getBoundingClientRect().top;
          })()`,
        ),
        true,
      );
      await popup.executeJavaScript(
        "void window.extensionApi.ui.closeFloatingPopup().catch(() => {}); true",
      );
      await waitFor(
        () => !runtime.registry.get("popup") && owner.isDestroyed(),
        "the popup to close",
      );
      await background.executeJavaScript("window.testButton.dispose()");
      console.log(
        "PASS the floating popup shares the workbench storage and receives only its granted clipboard feature",
      );
    }
    const nextRelease = serverExtension ? await syncRelease("1.0.1", hostPermissions, 2) : null;
    const nextServerFrame = nextRelease && {
      instanceId: INSTANCE,
      extensionId: EXTENSION,
      origin: ORIGIN,
      releaseHash: nextRelease,
      frameId: "next-server-release",
      kind: "mainView" as const,
      viewId: "app",
      entry: "index.html",
      backgroundColor: "#ffffff",
    };
    if (nextServerFrame) {
      assert.throws(() => runtime.createFrame(HOST, nextServerFrame), /active extension release/u);
      assert.equal(await child.executeJavaScript('fetch("./main.js").then((r) => r.ok)'), true);
    }
    await runtime.destroyFrame(HOST, registered.frameId);
    assert.equal(runtime.registry.get("frame-1"), undefined);
    await runtime.releaseResources(HOST, INSTANCE);
    if (nextServerFrame) {
      const nextActivation = await runtime.beginActivation(HOST, INSTANCE);
      const next = runtime.createFrame(HOST, nextServerFrame);
      assert.ok(next);
      await mountFrame(nextServerFrame.frameId, next);
      await waitFor(
        () => runtime.iframes!.isCurrentPage(nextServerFrame.frameId),
        "the updated Server iframe",
      );
      const updated = await connectPage(
        runtime.registry.get(nextServerFrame.frameId)!,
        nextActivation.storageDirectory,
      );
      assert.equal(updated.origin, `agw-extension://${INSTANCE}`);
      assert.equal(await updated.executeJavaScript('localStorage.getItem("preference")'), "latest");
      await runtime.releaseResources(HOST, INSTANCE);
      console.log(
        "PASS the outgoing iframe retains its release and the new release keeps its origin data",
      );

      const otherOrigin = { ...ORIGIN, userId: "network-test-second-user" };
      const otherInstance = extensionInstanceId(otherOrigin, EXTENSION);
      assert.equal(
        await syncRelease("1.0.1", hostPermissions, 2, otherOrigin),
        nextServerFrame.releaseHash,
      );
      await assert.rejects(runtime.beginActivation(HOST, INSTANCE), /not enabled/u);
      await assert.rejects(runtime.beginActivation(HOST, otherInstance), /not enabled/u);
      const approveOther = runtime.setEnabled(otherInstance, true);
      await answerConfirmation("Enable");
      assert.equal(await approveOther, true);
      const otherActivation = await runtime.beginActivation(HOST, otherInstance);
      assert.notEqual(otherActivation.storageDirectory, nextActivation.storageDirectory);
      const otherFrame = "same-release-other-account";
      const otherMount = runtime.createFrame(HOST, {
        ...nextServerFrame,
        frameId: otherFrame,
        origin: otherOrigin,
        instanceId: otherInstance,
      });
      assert.ok(otherMount);
      await mountFrame(otherFrame, otherMount);
      await waitFor(() => runtime.iframes!.isCurrentPage(otherFrame), "the other account's iframe");
      const otherPage = await connectPage(
        runtime.registry.get(otherFrame)!,
        otherActivation.storageDirectory,
      );
      assert.equal(otherPage.origin, `agw-extension://${otherInstance}`);
      assert.equal(await otherPage.executeJavaScript('localStorage.getItem("preference")'), null);
      await otherPage.executeJavaScript('localStorage.setItem("preference", "second"); true');

      // 卸载同 ID 的本地包时，两位 Server 用户的数据均应保留。Uninstalling a local package with the same ID preserves both Server accounts' data.
      await runtime.releaseResources(HOST, otherInstance);
      await runtime.markServerExtensionsUnavailable(HOST);
      const localPackage = join(userData, "extensions", "packages", EXTENSION);
      await cp(root, localPackage, { recursive: true });
      assert.ok(
        (await runtime.listExtensions()).some(({ instanceId }) => instanceId === EXTENSION),
      );
      await runtime.storageDocuments!.use(EXTENSION, "workbench", (port) =>
        port.request("initialize", { localStorage: [["preference", "local"]], databases: [] }),
      );
      await runtime.uninstall(EXTENSION, true);
      await runtime.storageDocuments!.use(EXTENSION, "workbench", async (port) => {
        const state = await port.request<StorageInventory>("inventory", null);
        assert.deepEqual(state.localStorage, []);
      });
      await assertStored("workbench", "latest");
      await runtime.storageDocuments!.use(otherInstance, "workbench", async (port) => {
        const state = await port.request<StorageInventory>("inventory", null);
        assert.deepEqual(state.localStorage, [["preference", "second"]]);
      });
      console.log("PASS same-ID Server accounts stay isolated when a local instance is removed");
    }
    if (!serverExtension) {
      await activateVersion("0.9.0", 1);
      await assertStored("legacy", "latest");
      await runtime.releaseResources(HOST, INSTANCE);
      await activateVersion("1.0.1", 2);
      await assertStored("workbench", "latest");
      console.log("PASS downgrade and subsequent upgrade preserve the latest UI data");

      const nextFrame = "frame-after-rollback";
      const nextMount = runtime.createFrame(HOST, {
        instanceId: INSTANCE,
        extensionId: EXTENSION,
        origin: null,
        releaseHash: null,
        frameId: nextFrame,
        kind: "mainView",
        viewId: "app",
        entry: "index.html",
        backgroundColor: "#ffffff",
      });
      assert.ok(nextMount);
      await mountFrame(nextFrame, nextMount);
      await waitFor(() => runtime.iframes!.isCurrentPage(nextFrame), "the recreated iframe port");
      const latestFrame = runtime.registry.get(nextFrame)!;
      const latest = window.webContents.mainFrame.frames.find(
        (frame) => frame.frameTreeNodeId === latestFrame.frameTreeNodeId,
      );
      assert.ok(latest);
      assert.equal(
        await latest.executeJavaScript(`(async () => {
        await caches.open("example-cache");
        const root = await navigator.storage.getDirectory();
        const directory = await root.getDirectoryHandle("example-files", { create: true });
        const file = await directory.getFileHandle("value.txt", { create: true });
        const stream = await file.createWritable();
        await stream.write("extension data");
        await stream.close();
        return (await file.getFile()).text();
      })()`),
        "extension data",
      );
      await runtime.destroyFrame(HOST, nextFrame);
      await runtime.storageDocuments!.use(INSTANCE, "workbench", async (port) => {
        const state = await port.request<StorageInventory>("inventory", null);
        assert.deepEqual(state.caches, ["example-cache"]);
        assert.deepEqual(state.files, ["example-files"]);
      });
      const privateFile = join(runtime.dataDirectory, INSTANCE, "private.txt");
      await writeFile(privateFile, "extension data");
      const savedManifest = await readFile(join(root, "manifest.json"));
      await runtime.uninstall(INSTANCE, false);
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "manifest.json"), savedManifest);
      for (const [path, content] of Object.entries(resources))
        await writeFile(join(root, path), content);
      await runtime.listExtensions();
      const enableAgain = runtime.setEnabled(INSTANCE, true);
      await answerConfirmation("Enable");
      assert.equal(await enableAgain, true);
      await runtime.beginActivation(HOST, INSTANCE);
      runtime.endActivation(HOST, INSTANCE);
      await assertStored("workbench", "latest");
      assert.equal(await readFile(privateFile, "utf8"), "extension data");
      console.log(
        "PASS reinstalling after keeping data preserves browser storage and private files",
      );
      await runtime.uninstall(INSTANCE, true);
      for (const area of ["workbench", "legacy"] as const) {
        await runtime.storageDocuments!.use(INSTANCE, area, async (port) => {
          const state = await port.request<StorageInventory>("inventory", null);
          assert.deepEqual(state, { localStorage: [], databases: [], caches: [], files: [] });
        });
      }
      await assert.rejects(readFile(privateFile), { code: "ENOENT" });
      assert.equal(await peer.executeJavaScript('localStorage.getItem("preference")'), "peer");
      assert.equal(
        await window.webContents.executeJavaScript('localStorage.getItem("workbench")'),
        "retained",
      );
      console.log("PASS uninstall clears and reopens the same partition without old website data");
    }
    await runtime.setEnabled(PEER, false);
    assert.equal(runtime.registry.get("peer"), undefined);
    assert.equal(
      await window.webContents.executeJavaScript(
        `fetch(${JSON.stringify(target)}).then((r) => r.text())`,
      ),
      "ok",
    );
    window.destroy();
    console.log("PASS scoped iframe bootstrap, local SDK and modules, and instance HTTP relay");
    return;
  }
  await waitFor(
    () => runtime.registry.get("frame-1")?.pageId != null,
    "the extension page handshake",
  );
  const contents = runtime.views.get("frame-1")!.view.webContents;
  assert.equal(contents.session, extensionSession);
  assert.equal(new URL(contents.getURL()).host, INSTANCE);
  assert.match(
    await extensionSession.resolveProxy(`http://127.0.0.1:${allowedHttp.port}/ping`),
    /^PROXY 127\.0\.0\.1:/u,
  );
  const page = <T>(code: string) => contents.executeJavaScript(code, true) as Promise<T>;
  const caller = () => ({
    hostInstanceId: HOST,
    instanceId: INSTANCE,
    extensionId: EXTENSION,
    frameId: "frame-1",
    pageId: runtime.registry.get("frame-1")!.pageId!,
  });

  // fetch 与 WebSocket。fetch and WebSocket.
  assert.equal(
    await page(`fetch("http://127.0.0.1:${allowedHttp.port}/ping").then((r) => r.text())`),
    "ok",
  );
  console.log("PASS fetch to an approved host succeeds");
  assert.equal(
    await page(
      `fetch("http://127.0.0.1:${deniedHttp.port}/x").then(() => "loaded", () => "failed")`,
    ),
    "failed",
  );
  assert.equal(
    await page(
      `fetch("http://localhost:${allowedHttp.port}/ping").then(() => "loaded", () => "failed")`,
    ),
    "failed",
  );
  assert.equal(deniedHttp.connections(), 0);
  await waitFor(
    async () =>
      (await events()).some(
        (event) => event.type === "request-blocked" && event.url.includes(`:${deniedHttp.port}`),
      ),
    "a request-blocked event for the undeclared service",
  );
  console.log(
    "PASS fetch to undeclared hosts, including loopback names, fails without reaching them",
  );

  const socketResult = (port: number) =>
    page<string>(`new Promise((resolve) => {
      const socket = new WebSocket("ws://127.0.0.1:${port}");
      socket.onopen = () => resolve("open");
      socket.onerror = () => resolve("error");
    })`);
  assert.equal(await socketResult(allowedWsPort), "open");
  assert.equal(await socketResult(deniedWs.port), "error");
  assert.equal(deniedWs.connections(), 0);
  console.log("PASS WebSocket only connects to the approved origin");

  // WebRTC：TCP 经出站代理，UDP 被禁止。WebRTC: TCP goes through the egress proxy, UDP is blocked.
  const gatherIce = (servers: string) =>
    page(`(async () => {
      const connection = new RTCPeerConnection({ iceServers: ${servers}, iceTransportPolicy: "relay" });
      connection.createDataChannel("probe");
      await connection.setLocalDescription(await connection.createOffer());
      await new Promise((resolve) => {
        connection.onicegatheringstatechange = () => connection.iceGatheringState === "complete" && resolve();
        setTimeout(resolve, 6000);
      });
      connection.close();
      return true;
    })()`);
  await gatherIce(
    `[{ urls: "turn:127.0.0.1:${deniedTcp.port}?transport=tcp", username: "user", credential: "secret" }]`,
  );
  assert.equal(deniedTcp.connections(), 0);
  assert.ok(
    (await events()).some(
      (event) =>
        event.type === "request-blocked" &&
        event.resourceType === "connect" &&
        event.url === `127.0.0.1:${deniedTcp.port}`,
    ),
    "the egress proxy refused the TURN/TCP CONNECT",
  );
  console.log("PASS WebRTC TURN over TCP to an undeclared port is refused by the egress proxy");
  await gatherIce(
    `[{ urls: "turn:127.0.0.1:${allowedTcp.port}?transport=tcp", username: "user", credential: "secret" }]`,
  );
  assert.ok(
    allowedTcp.connections() > 0,
    "the declared TURN/TCP target received a proxied connection",
  );
  console.log("PASS WebRTC TURN over TCP to a declared port goes through the egress proxy");
  await gatherIce(
    `[{ urls: "stun:127.0.0.1:${udpPort}" }, { urls: "turn:127.0.0.1:${udpPort}?transport=udp", username: "user", credential: "secret" }]`,
  );
  await delay(500);
  assert.equal(udpPackets.length, 0);
  console.log("PASS WebRTC sends no UDP packets");

  // http.request。
  const response = await runtime.httpRequest(caller(), {
    requestId: "request-1",
    url: `http://127.0.0.1:${allowedHttp.port}/ping`,
  });
  assert.equal(response.status, 200);
  assert.equal(new TextDecoder().decode(response.body), "ok");
  await assert.rejects(
    runtime.httpRequest(caller(), {
      requestId: "request-2",
      url: `http://127.0.0.1:${allowedHttp.port}/redirect-out`,
    }),
    { code: "ERR_HOST_NOT_PERMITTED" },
  );

  if (serverExtension) {
    await page('localStorage.setItem("generation-test", "retained"); true');
    const updatedHosts = [...hostPermissions, `http://127.0.0.1:${deniedHttp.port}`];
    const updatedReleaseHash = await syncRelease("2.0.0", updatedHosts, 2);
    assert.equal(
      (await runtime.listExtensions()).find((entry) => entry.instanceId === INSTANCE)?.enabled,
      false,
    );
    const savedPath = join(runtime.dataDirectory, INSTANCE, "retained.txt");
    await runtime.fileSystem(caller(), {
      operation: "writeFile",
      uri: pathToFileURL(savedPath).toString(),
      data: new TextEncoder().encode("saved"),
      overwrite: false,
      createParents: true,
    });
    assert.equal(await readFile(savedPath, "utf8"), "saved");
    assert.equal(
      (
        await runtime.httpRequest(caller(), {
          requestId: "retained-request",
          url: `http://127.0.0.1:${allowedHttp.port}/ping`,
        })
      ).status,
      200,
    );
    assert.match(
      await page<string>(
        'fetch(new URL("./index.html", location.href)).then(response => response.text())',
      ),
      /doctype/u,
    );
    const updatedEnablement = runtime.setEnabled(INSTANCE, true);
    await answerConfirmation("Enable");
    assert.equal(await updatedEnablement, true);
    await assert.rejects(
      runtime.httpRequest(caller(), {
        requestId: "retained-denied",
        url: `http://127.0.0.1:${deniedHttp.port}/x`,
      }),
      { code: "ERR_HOST_NOT_PERMITTED" },
    );
    runtime.createFrame(HOST, {
      instanceId: INSTANCE,
      extensionId: EXTENSION,
      origin: ORIGIN,
      releaseHash: updatedReleaseHash,
      frameId: "updated-frame",
      kind: "mainView",
      viewId: "app",
      entry: "index.html",
      backgroundColor: "#ffffff",
    });
    await waitFor(
      () => runtime.registry.get("updated-frame")?.pageId != null,
      "the updated frame handshake",
    );
    const updatedContents = runtime.views.get("updated-frame")!.view.webContents;
    assert.equal(updatedContents.session, contents.session);
    assert.equal(new URL(updatedContents.getURL()).host, INSTANCE);
    assert.equal(new URL(updatedContents.getURL()).protocol, "agw-extension:");
    assert.equal(
      await updatedContents.executeJavaScript('localStorage.getItem("generation-test")'),
      "retained",
    );
    await runtime.destroyFrame(HOST, "updated-frame");
    console.log(
      "PASS retained Server frame permissions, local export, resources, and stable origin storage",
    );
  }
  console.log("PASS http.request reaches approved hosts and refuses redirects to undeclared hosts");

  // 上游代理。Upstream proxies.
  await session.defaultSession.setProxy({
    proxyRules: `http://127.0.0.1:${upstream.port}`,
    proxyBypassRules: "<-loopback>",
  });
  assert.equal(
    await page(
      `fetch("http://127.0.0.1:${allowedHttp.port}/ping?via=upstream").then((r) => r.text())`,
    ),
    "ok",
  );
  await runtime.httpRequest(caller(), {
    requestId: "request-3",
    url: `http://127.0.0.1:${allowedHttp.port}/ping?via=http`,
  });
  assert.ok(
    upstream.tunnels.includes(`127.0.0.1:${allowedHttp.port}`),
    "the egress proxy tunneled through the upstream proxy",
  );
  await session.defaultSession.setProxy({
    proxyRules: "socks5://127.0.0.1:1080",
    proxyBypassRules: "<-loopback>",
  });
  assert.equal(
    await page(
      `fetch("http://127.0.0.1:${allowedHttp.port}/ping?via=socks").then(() => "loaded", () => "failed")`,
    ),
    "failed",
  );
  await waitFor(
    async () =>
      (await events()).some(
        (event) =>
          event.type === "request-blocked" && event.reason === "upstream-proxy-unsupported",
      ),
    "an upstream-proxy-unsupported event",
  );
  await session.defaultSession.setProxy({ mode: "direct" });
  console.log("PASS forwarded connections follow the system upstream proxy and refuse SOCKS");

  // Service Worker 被禁止，Dedicated 与 Shared Worker 正常。Service Workers are blocked; dedicated and shared workers work.
  const workerReports = await page<Record<string, string>>(`new Promise((resolve) => {
    const reports = {};
    window.addEventListener("message", (event) => {
      reports[event.data.key] = event.data.value;
      if (reports.sw && reports.dedicated && reports.shared) resolve(reports);
    });
    const frame = document.createElement("iframe");
    frame.src = "http://127.0.0.1:${allowedHttp.port}/sw-page.html";
    document.body.append(frame);
    setTimeout(() => resolve(reports), 8000);
  })`);
  assert.match(workerReports.sw ?? "", /^failed:/u);
  assert.equal(workerReports.dedicated, "dedicated-ready");
  assert.equal(workerReports.shared, "shared-ready");
  assert.equal(
    allowedHttp.requests.some(
      (request) => String(request.headers["service-worker"] ?? "").toLowerCase() === "script",
    ),
    false,
  );
  assert.ok(
    (await events()).some(
      (event) => event.type === "request-blocked" && event.reason === "service-worker-blocked",
    ),
  );
  assert.deepEqual(Object.keys(extensionSession.serviceWorkers.getAllRunning()), []);
  assert.equal(swRegistrations, 0);
  console.log("PASS Service Worker registration is blocked while dedicated and shared workers run");

  // Inspect：DevTools 前端在被检查页面的 session 中加载，不能被 extension 的域名限制拦截。
  // Inspect: the DevTools frontend loads in the inspected page's session and must not be blocked by host rules.
  const blockedCount = async () =>
    (await events()).filter((event) => event.type === "request-blocked").length;
  const blockedBeforeDevTools = await blockedCount();
  runtime.openFrameDevTools(HOST, "frame-1");
  await waitFor(() => contents.devToolsWebContents !== null, "DevTools to be created");
  const devTools = contents.devToolsWebContents!;
  await waitFor(
    async () =>
      contents.isDevToolsOpened() &&
      !devTools.isLoading() &&
      (await devTools.executeJavaScript("document.readyState")) === "complete",
    "the DevTools frontend to load",
  );
  assert.match(devTools.getURL(), /^devtools:\/\/devtools\/bundled\//u);
  assert.equal(await devTools.executeJavaScript("document.body.childElementCount > 0"), true);
  await delay(1000);
  assert.equal(await blockedCount(), blockedBeforeDevTools, "DevTools adds no blocked requests");
  contents.closeDevTools();
  console.log("PASS Inspect opens DevTools for the extension page");

  // 销毁 frame 后不再有请求；释放后代理关闭。After destroying the frame no requests remain; release closes the proxy.
  await page(
    `new Promise((resolve) => { window.__socket = new WebSocket("ws://127.0.0.1:${allowedWsPort}"); window.__socket.onopen = resolve; })`,
  );
  await waitFor(() => openWsClients.size > 0, "an open WebSocket tunnel");
  await runtime.destroyFrame(HOST, "frame-1");
  if (serverExtension) {
    await assert.rejects(
      readFile(join(userData, "extensions", "server-packages", releaseHash!, "release.json")),
      { code: "ENOENT" },
    );
    assert.equal(
      await readFile(join(runtime.dataDirectory, INSTANCE, "retained.txt"), "utf8"),
      "saved",
    );
  }
  await delay(500);
  const afterDestroy = allowedHttp.requests.length;
  await delay(1000);
  assert.equal(
    allowedHttp.requests.length,
    afterDestroy,
    "no requests after the frame is destroyed",
  );
  console.log("PASS destroying the frame stops the page and its workers");

  const proxyPort = Number(
    (await extensionSession.resolveProxy(`http://127.0.0.1:${allowedHttp.port}/`)).match(
      /:(\d+)/u,
    )?.[1],
  );
  await runtime.releaseResources(HOST, INSTANCE);
  await waitFor(() => openWsClients.size === 0, "tunnels closed after release");
  await assert.rejects(
    new Promise((resolvePromise, reject) => {
      const socket = connect(proxyPort, "127.0.0.1", () => resolvePromise(socket));
      socket.on("error", reject);
    }),
  );
  console.log("PASS releasing the extension closes its egress proxy and tunnels");

  window.destroy();
  for (const server of [
    allowedHttp.server,
    deniedHttp.server,
    deniedWs.server,
    allowedTcp.server,
    deniedTcp.server,
    upstream.server,
  ]) {
    server.close();
  }
  wsServer.close();
  udp.close();
}

void run().then(
  () => app.exit(0),
  (error: unknown) => {
    console.error(error);
    app.exit(1);
  },
);
