import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";

import {
  readLocalServerRuntime,
  watchLocalServerRuntime,
} from "../../../src/main/runtime/local-server-runtime";
import type { DesktopRuntimeState } from "./runtime-model";
import { connectServer } from "./server-connection";

async function fixture(t: test.TestContext, kind: "local" | "remote" = "local") {
  await mkdir(".scratch", { recursive: true });
  const directory = await mkdtemp(resolve(".scratch/connection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((done) => server.close(() => done()));
  const state: DesktopRuntimeState = {
    isDesktop: true,
    platform: "darwin",
    architecture: "arm64",
    appVersion: "1.0.0",
    packageFlavor: "full",
    activeToken: null,
    localServerRuntime: null,
    extensionSafeMode: null,
    settings: {
      schemaVersion: 1,
      packageFlavor: "full",
      closeBehavior: "minimize-to-tray",
      activeServerId: "server",
      projectTabsByServer: {},
      extensions: {},
      removedBundledExtensions: [],
      fileViewerDefaults: {},
      appearance: { baseFontSize: 16, chatFontSize: null, codeFontSize: null, theme: "default" },
      profiles: [
        {
          id: "server",
          kind,
          name: "Server",
          baseUrl: `http://127.0.0.1:${address.port}`,
          apiMajorVersion: 1,
          allowInsecureHttp: true,
        },
      ],
    },
  };
  const file = resolve(directory, "state.json");
  await writeFile(file, JSON.stringify(state));
  const readState = async () => JSON.parse(await readFile(file, "utf8")) as DesktopRuntimeState;
  return { state, runtime: { getRuntimeState: readState }, server, port: address.port, directory };
}

test("connectServer_RuntimeReplacedDuringProbe_ImmediatelyProbesNewPort", async (t) => {
  const { state, directory, server, port } = await fixture(t);
  const next = createServer();
  for (const socketServer of [server, next]) {
    socketServer.on("connection", (socket) => {
      socket.resume();
      t.after(() => {
        socket.destroy();
      });
    });
    t.after(() => {
      socketServer.close();
    });
  }
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  await new Promise<void>((done) => next.listen(0, "127.0.0.1", done));
  const address = next.address();
  assert.ok(address && typeof address !== "string");
  const runtime = resolve(directory, "runtime");
  await mkdir(runtime);
  const replace = async (port: number) => {
    const file = resolve(runtime, "server.new");
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        serverVersion: "1.0.0",
        apiMajorVersion: 1,
        startedAt: "2026-07-17T00:00:00Z",
      }),
    );
    await rename(file, resolve(runtime, "server.json"));
  };
  await replace(port);
  const controller = new AbortController();
  let subscribed = false;
  let probes = 0;
  const first = once(server, "connection", { signal: AbortSignal.timeout(2_000) });
  const pending = connectServer(
    state,
    {
      getRuntimeState: async () => ({
        ...state,
        localServerRuntime: await readLocalServerRuntime(directory),
      }),
      onLocalServerRuntimeChanged(listener) {
        subscribed = true;
        const stop = watchLocalServerRuntime(() => {
          listener();
          listener();
        }, directory);
        return () => {
          subscribed = false;
          stop();
        };
      },
      markStartup(stage) {
        if (stage === "probe-start") probes++;
      },
    },
    controller.signal,
  );
  try {
    await first;
    assert.ok(subscribed);
    const second = once(next, "connection", { signal: AbortSignal.timeout(900) });
    await replace(address.port);
    await second;
    assert.equal(probes, 2);
  } finally {
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(subscribed, false);
  }
});

test("connectServer_CancelledDuringDaemonPreparation_SkipsRuntimeRead", async (t) => {
  const { state, runtime, server } = await fixture(t);
  const controller = new AbortController();
  let reads = 0;
  const pending = connectServer(
    state,
    {
      waitForLocalDaemon: async () => {
        await once(server, "listening");
      },
      getRuntimeState: () => {
        reads++;
        return runtime.getRuntimeState();
      },
    },
    controller.signal,
  );
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(reads, 0);
});

test("connectServer_LocalUnavailable_WaitsForStartupDeadline", async (t) => {
  const { state, runtime } = await fixture(t);
  const started = performance.now();
  await assert.rejects(connectServer(state, runtime, new AbortController().signal), /120 seconds/);
  assert.ok(performance.now() - started >= 119_900);
  assert.ok(performance.now() - started < 123_000);
});

test("connectServer_RemoteUnavailable_RetriesWithoutLocalDaemon", async (t) => {
  const { state, runtime, server, port } = await fixture(t, "remote");
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    server.close();
  });
  const pending = connectServer(
    state,
    {
      ...runtime,
      waitForLocalDaemon: async () => {
        await once(server, "listening");
      },
    },
    controller.signal,
  );
  await Promise.race([pending, new Promise((done) => setTimeout(done, 250))]);
  assert.equal(server.listenerCount("listening"), 0);
  const retry = once(server, "connection", { signal: AbortSignal.timeout(3_000) });
  server.listen(port, "127.0.0.1");
  const [socket] = await retry;
  controller.abort();
  socket.destroy();
  await assert.rejects(pending, { name: "AbortError" });
});

test("connectServer_CancelledDuringRetry_StopsWaiting", async (t) => {
  const { state, runtime } = await fixture(t);
  const controller = new AbortController();
  const pending = connectServer(state, runtime, controller.signal);
  const timer = setTimeout(() => controller.abort(), 100);
  t.after(() => clearTimeout(timer));
  await assert.rejects(pending, { name: "AbortError" });
});

test("connectServer_UnresponsiveSocket_RetriesAndCancels", async (t) => {
  const { state, runtime, server, port } = await fixture(t);
  let connections = 0;
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const controller = new AbortController();
  const pending = connectServer(state, runtime, controller.signal);
  const timer = setTimeout(() => controller.abort(), 4_500);
  t.after(() => clearTimeout(timer));
  await assert.rejects(pending, { name: "AbortError" });
  assert.ok(connections >= 2);
});

test("connectServer_ResponseConnectionReset_RetriesUntilCancelled", async (t) => {
  const { state, runtime, port } = await fixture(t);
  let requests = 0;
  const server = createHttpServer((_request, response) => {
    requests++;
    response.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    response.flushHeaders();
    setTimeout(() => response.destroy(), 20);
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1_500);
  t.after(() => clearTimeout(timer));
  await assert.rejects(connectServer(state, runtime, controller.signal), { name: "AbortError" });
  assert.ok(requests >= 2);
});

test("connectServer_ServiceUnavailable_RetriesBeforeParsingGatewayResponse", async (t) => {
  const { state, runtime, port } = await fixture(t);
  let requests = 0;
  const server = createHttpServer((_request, response) => {
    requests++;
    response.writeHead(503).end("Service unavailable");
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  t.after(() => {
    server.close();
  });
  await assert.rejects(connectServer(state, runtime, AbortSignal.timeout(1_800)), {
    name: "TimeoutError",
  });
  assert.ok(requests >= 2);
});

for (const scenario of [
  {
    name: "HttpFailure",
    status: 403,
    body: JSON.stringify({ title: "Access denied" }),
    error: /Access denied/,
  },
  { name: "MalformedJson", status: 200, body: "invalid JSON", error: SyntaxError },
]) {
  test(`connectServer_${scenario.name}_FailsImmediately`, async (t) => {
    const { state, runtime, port } = await fixture(t);
    let requests = 0;
    const server = createHttpServer((_request, response) => {
      requests++;
      response.writeHead(scenario.status, { "content-type": "application/json" });
      response.end(scenario.body);
    });
    await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    });
    await assert.rejects(
      connectServer(state, runtime, new AbortController().signal),
      scenario.error,
    );
    assert.equal(requests, 1);
  });
}
