import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer, request, type ServerResponse } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { configureApiRuntime } from "@agw/api";
import { RpcEndpoint } from "@agw/extension-sdk";
import {
  CloudAccessGrants,
  CloudFileSystem,
  formatCloudUri,
} from "../renderer/src/runtime/extensions/cloud-file-system";
import { ContextService } from "../renderer/src/runtime/extensions/context-service";
import { ExtensionWorkbench } from "../renderer/src/runtime/extensions/extension-workbench";
import { extensionHttpTransfer } from "../src/extension-host/http-transfer";
import { ExtensionNativeServices } from "../src/extension-host/native-services";
import { ExtensionPreviewStore } from "../src/extension-host/preview-store";
import { ProjectDocumentStore } from "../src/extension-host/project-document-store";
import { UtilityExtensionBroker } from "../src/extension-host/utility-broker";
import { createExtensionRpcPort } from "../src/shared/extension-transport";

const { hostUrl, projectId, projectDirectory, serverId, token } = JSON.parse(
  await readFile(process.argv[2], "utf8"),
);
let downloads = 0;
let writes = 0;
let disconnect = "";
let watch: ServerResponse | undefined;
let latency = 100;
// 两个方向各延迟 100 ms，断开连接时保留实际 Server 的写入结果。
// Delay both directions by 100 ms and interrupt the connection around a real Server write.
const proxy = createServer(async (incoming, outgoing) => {
  const url = new URL(incoming.url!, hostUrl);
  const write = url.pathname === "/api/files/write";
  if (url.pathname === "/api/files/download") downloads++;
  if (write) writes++;
  if (write && disconnect === "before") {
    incoming.resume();
    outgoing.destroy();
    return;
  }
  await delay(latency);
  const upstream = request(
    url,
    { method: incoming.method, headers: incoming.headers },
    async (response) => {
      if (url.pathname === "/api/files/watch") watch = outgoing;
      if (write && disconnect === "after") {
        response.resume();
        outgoing.destroy();
        return;
      }
      await delay(latency);
      if (outgoing.destroyed) return response.destroy();
      outgoing.writeHead(response.statusCode!, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.on("error", () => outgoing.destroy());
  outgoing.on("close", () => upstream.destroy());
  incoming.pipe(upstream);
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const address = proxy.address();
assert.ok(address && typeof address !== "string");
const identity = { profileId: "local", baseUrl: `http://127.0.0.1:${address.port}`, token };
configureApiRuntime({ baseUrl: identity.baseUrl, token, explicitAuth: true });
const context = new ContextService(
  { version: "0.5.0", platform: "darwin", architecture: "arm64" },
  { sidebarVisible: true, activeSidebarViewId: "agw.files", activeMainViewId: "agw.file" },
);
context.setConnection(identity, { id: "local", name: "Local", kind: "local" });
const uri = (path: string) =>
  formatCloudUri({ serverId: "local", projectId, directoryId: null, path });
context.setSelection(context.connectionKey!, {
  project: {
    id: projectId,
    name: "Project",
    description: null,
    directories: [{ directoryId: null, label: "main", uri: uri("") }],
  },
  conversation: null,
  target: null,
});
const access = { kind: "host" } as const;
const cloud = new CloudFileSystem(context, new CloudAccessGrants(), () => {});
const events: string[] = [];
const store = new ProjectDocumentStore(context, cloud, (change) => events.push(change.type));
const file = "shared.txt";
const read = (signal = AbortSignal.timeout(5000)) => store.read(access, { uri: uri(file) }, signal);

// 连接、选择 Project、首次读取连续发出。文件端口必须等控制端口应用 Project。
// Connect, select the project and read immediately. The document port must wait for the control port's project.
async function readDuringStartup() {
  const control = new MessageChannel();
  const documents = new MessageChannel();
  const nativeChannel = new MessageChannel();
  const native = new RpcEndpoint(createExtensionRpcPort(nativeChannel.port1), {});
  const http = extensionHttpTransfer(native, projectDirectory);
  const broker = new UtilityExtensionBroker(
    native,
    createExtensionRpcPort(control.port1),
    "documents-test",
    new ExtensionPreviewStore(projectDirectory),
    new ExtensionNativeServices(native),
    http.request,
    http.cancel,
    createExtensionRpcPort(documents.port1),
  );
  const workbench = new ExtensionWorkbench(new Map());
  workbench.attach(control.port2, documents.port2);
  try {
    const snapshot = context.snapshot();
    const [, , result] = await Promise.all([
      workbench.request("setContext", identity, { ...snapshot, project: null }, true),
      workbench.request("setContext", identity, snapshot, true),
      workbench.document<{ text: string }>(
        "documents.readCurrent",
        { uri: uri(file) },
        AbortSignal.timeout(5000),
      ),
    ]);
    assert.equal(result.text, "external");
    console.log("PASS first Source read waits for the project on the control port");
  } finally {
    workbench.close();
    broker.dispose();
    native.close();
    nativeChannel.port2.close();
  }
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for a file event");
    await delay(25);
  }
}
try {
  await writeFile(join(projectDirectory, file), "initial");
  store.observe("tree", uri(""));
  store.observe("visible", uri(file));
  await until(() => store.statistics.ready === 1);
  const controller = new AbortController();
  const canceled = read(controller.signal);
  const download = read();
  controller.abort();
  context.setServerId(context.connectionKey!, serverId);
  await assert.rejects(canceled);
  const initial = await download;
  assert.equal(initial?.text, "initial");
  assert.equal((await read())?.text, "initial");
  assert.equal(downloads, 1);
  await assert.rejects(
    store.read(
      { kind: "extension", extensionId: "restricted", permissions: [] },
      { uri: uri(file) },
      AbortSignal.timeout(3000),
    ),
    { code: "ERR_PERMISSION_DENIED" },
  );
  assert.equal(downloads, 1);
  let unconfirmed = 0;
  const save = (text: string) =>
    store.save(
      access,
      {
        uri: uri(file),
        encoding: "utf-8",
        bom: false,
        eol: "\n",
        text,
        expectedSha256: initial!.sha256,
      },
      () => unconfirmed++,
    );
  disconnect = "before";
  await assert.rejects(save("not submitted"), { code: "ERR_NETWORK" });
  assert.equal(await readFile(join(projectDirectory, file), "utf8"), "initial");
  disconnect = "after";
  const hash = await save("committed");
  assert.equal((await read())?.sha256, hash);
  assert.equal(unconfirmed, 2);
  assert.equal(writes, 2);
  disconnect = "";
  await assert.rejects(save("old baseline"), { code: "ERR_FILE_CHANGED" });
  assert.ok(watch);
  watch.destroy();
  await until(() => events.includes("offline"));
  await writeFile(join(projectDirectory, file), "external");
  await until(() => store.statistics.ready === 1);
  assert.equal((await read())?.text, "external");
  latency = 0;
  const files = Array.from({ length: 100 }, (_, index) => `budget-${index}.txt`);
  for (const name of files) {
    await writeFile(join(projectDirectory, name), name);
    const text = await store.read(access, { uri: uri(name) }, AbortSignal.timeout(5000));
    assert.equal(text?.text, name);
    assert.ok(store.statistics.files <= 64 && store.statistics.bytes <= 64 * 1024 * 1024);
  }
  assert.equal(store.statistics.files, 64);
  for (const path of [files[0], files[1], files[0], file]) store.observe("visible", uri(path));
  const suggest = (query: string) =>
    store.suggestFiles(access, uri(file), query, AbortSignal.timeout(5000));
  assert.deepEqual(await suggest(""), [files[0], files[1]]);
  assert.deepEqual(await suggest("budget-73.txt"), [files[73]]);
  assert.deepEqual(await suggest("shared.txt"), []);
  await assert.rejects(
    store.suggestFiles(
      { kind: "extension", extensionId: "restricted", permissions: [] },
      uri(file),
      "",
      AbortSignal.timeout(5000),
    ),
    { code: "ERR_PERMISSION_DENIED" },
  );
  const large = "x".repeat(1024 * 1024);
  for (const name of files.slice(0, 24)) {
    await writeFile(join(projectDirectory, name), large);
    const text = await store.read(
      access,
      { uri: uri(name), reload: true },
      AbortSignal.timeout(5000),
    );
    assert.equal(text?.text, large);
    assert.ok(store.statistics.bytes <= 64 * 1024 * 1024);
  }
  assert.equal(store.statistics.files, 21);
  console.log("PASS 100 files and 64 MiB eviction", store.statistics);
  store.observe("tree", null);
  store.observe("visible", null);
  assert.equal(store.statistics.subscriptions, 0);
  await readDuringStartup();
  latency = 100;
  const displaced = read();
  context.setServerId(context.connectionKey!, null);
  await assert.rejects(displaced, { code: "ERR_CONNECTION_CHANGED" });
  assert.equal(store.statistics.files, 0);
  assert.deepEqual(await suggest(""), []);
  console.log(
    "PASS resolving the Server ID keeps the first read, losing the known ID invalidates it",
  );
  const stale = read();
  context.setConnection(null, null);
  await assert.rejects(stale, { code: "ERR_CONNECTION_CHANGED" });
  assert.deepEqual(store.statistics, {
    files: 0,
    bytes: 0,
    reads: 0,
    writes: 0,
    subscriptions: 0,
    ready: 0,
  });
  console.log(
    "PASS document coalescing, permissions, 200 ms RTT, unconfirmed saves, SSE reconnect and identity change",
  );
} finally {
  store.dispose();
  proxy.closeAllConnections();
  proxy.close();
}
for (let i = 0; i < 100; i++) await unlink(join(projectDirectory, `budget-${i}.txt`));
await unlink(join(projectDirectory, file));
