import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { createHmac } from "node:crypto";
import { dirname, resolve } from "node:path";
import { json, text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createWebhookPayload } from "../../server/feishu-webhook.mjs";

test("worker keeps its generation session alive and rejects private webhook URLs", async (context) => {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const bundledWorkerPath = resolve(packageRoot, "dist/server/feishu-worker.mjs");
  const workerPath = existsSync(bundledWorkerPath)
    ? bundledWorkerPath
    : resolve(packageRoot, "server/feishu-worker.mjs");
  const worker = spawn(process.execPath, [workerPath], {
    cwd: packageRoot,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: worker.stdout });
  const output = lines[Symbol.asyncIterator]();
  context.after(() => {
    lines.close();
    if (worker.exitCode === null) worker.kill();
  });

  worker.stdin.write(`${JSON.stringify({ operation: "startDaemon" })}\n`);
  assert.deepEqual(JSON.parse((await output.next()).value!), { type: "ready" });

  const command = {
    operation: "webhook",
    payload: {
      webhookUrl: "https://127.0.0.1/open-apis/bot/v2/hook/private",
      webhookSecret: "",
      message: { content: {} },
      dispatchKey: "test",
    },
  };
  worker.stdin.write(`${JSON.stringify({ ...command, requestId: "first" })}\n`);
  const first = JSON.parse((await output.next()).value!);
  assert.equal(first.requestId, "first");
  assert.equal(first.ok, false);

  worker.stdin.write(`${JSON.stringify({ ...command, requestId: "second" })}\n`);
  const second = JSON.parse((await output.next()).value!);
  assert.equal(second.requestId, "second");
  assert.equal(second.ok, false);
  assert.equal(worker.exitCode, null);
});

test("worker keeps its WebSocket process alive after announcing readiness", async (context) => {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const bundledWorkerPath = resolve(packageRoot, "dist/server/feishu-worker.mjs");
  const workerPath = existsSync(bundledWorkerPath)
    ? bundledWorkerPath
    : resolve(packageRoot, "server/feishu-worker.mjs");
  const worker = spawn(process.execPath, [workerPath], {
    cwd: packageRoot,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: worker.stdout });
  const output = lines[Symbol.asyncIterator]();
  context.after(() => {
    lines.close();
    if (worker.exitCode === null) worker.kill();
  });

  worker.stdin.write(
    `${JSON.stringify({
      operation: "startWs",
      appRecordId: "019a4c17-5f00-7a80-8b3d-2b732f48f112",
      app: {
        appId: "cli_0123456789abcdef",
        appSecret: "local-test-secret",
        openDomain: "http://127.0.0.1:1",
      },
    })}\n`,
  );
  const states: string[] = [];
  let ready = false;
  while (!ready) {
    const message = JSON.parse((await output.next()).value!);
    if (message.type === "status") states.push(message.state);
    if (message.type === "error")
      assert.fail("The local WS worker failed before startup readiness.");
    ready = message.type === "ready";
  }
  assert.ok(states.includes("connecting"));
  assert.ok(!states.includes("connected"));
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  assert.equal(worker.exitCode, null);
});

test("worker reports a real SDK failure from a local WebSocket endpoint", async (context) => {
  const appSecret = 'test+"secret&value';
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        code: 10003,
        msg: `invalid local endpoint\n${appSecret} ${encodeURIComponent(appSecret)} ${JSON.stringify(appSecret)}`,
        data: {},
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const bundledWorkerPath = resolve(packageRoot, "dist/server/feishu-worker.mjs");
  const workerPath = existsSync(bundledWorkerPath)
    ? bundledWorkerPath
    : resolve(packageRoot, "server/feishu-worker.mjs");
  const worker = spawn(process.execPath, [workerPath], {
    cwd: packageRoot,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: worker.stdout });
  const output = lines[Symbol.asyncIterator]();
  const errorOutput = text(worker.stderr);
  context.after(async () => {
    lines.close();
    if (worker.exitCode === null) worker.kill();
    await new Promise<void>((resolveClose, rejectClose) => {
      server.close((error) => (error ? rejectClose(error) : resolveClose()));
    });
  });

  worker.stdin.write(
    `${JSON.stringify({
      operation: "startWs",
      appRecordId: "019a4c17-5f00-7a80-8b3d-2b732f48f112",
      app: {
        appId: "cli_0123456789abcdef",
        appSecret,
        openDomain: `http://127.0.0.1:${address.port}`,
      },
    })}\n`,
  );

  const states: string[] = [];
  let ready = false;
  let failed = false;
  while (!failed) {
    const line = await output.next();
    assert.ok(!line.done);
    assert.doesNotMatch(line.value, /secret|invalid local endpoint/iu);
    const message = JSON.parse(line.value);
    if (message.type === "status") states.push(message.state);
    ready ||= message.type === "ready";
    failed = message.type === "error";
  }

  assert.equal(ready, true);
  assert.ok(requests.some((path) => path.endsWith("/callback/ws/endpoint")));
  assert.ok(states.includes("connecting"));
  assert.ok(states.includes("failed"));
  assert.ok(!states.includes("connected"));
  worker.kill();
  const stderr = await errorOutput;
  assert.match(stderr, /\[ws\].*10003.*invalid local endpoint/u);
  assert.doesNotMatch(stderr, /secret/iu);
  assert.equal(stderr.trim().split("\n").length, 1);
});

test("worker logs Feishu API errors once without request or response credentials", async (context) => {
  const appSecret = "local-test-secret";
  let failureStatus = 403;
  const server = createServer((request, response) => {
    const isAuth = request.url?.endsWith("/tenant_access_token/internal");
    response.writeHead(isAuth ? 200 : failureStatus, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        isAuth
          ? { code: 0, tenant_access_token: "private-token", expire: 7200 }
          : { code: 99991672, msg: `permission denied for ${appSecret}`, data: "private-body" },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const command = {
    operation: "discover",
    payload: {
      app: {
        appId: "cli_0123456789abcdef",
        appSecret,
        openDomain: `http://127.0.0.1:${address.port}`,
      },
    },
  };

  for (const status of [403, 200]) {
    failureStatus = status;
    const worker = spawn(process.execPath, [
      fileURLToPath(new URL("../../server/feishu-worker.mjs", import.meta.url)),
    ]);
    worker.stdin.end(`${JSON.stringify(command)}\n`);
    const [output, stderr] = await Promise.all([json(worker.stdout), text(worker.stderr)]);
    assert.deepEqual(output, { ok: false, error: "Feishu operation failed." });
    if (status === 403) assert.match(stderr, /"status":403/u);
    assert.match(stderr, /99991672.*permission denied/u);
    assert.doesNotMatch(stderr, /local-test-secret|private-token|private-body|Authorization/iu);
    assert.equal(stderr.trim().split("\n").length, 1);
  }
});

test("webhook payload signs the serialized Feishu message without mutating it", () => {
  const message = {
    msg_type: "interactive",
    card: { elements: [{ tag: "div", text: { content: "Agw message" } }] },
  };
  const timestamp = "1700000000";
  const webhookSecret = "test-signing-secret";
  const sign = createHmac("sha256", `${timestamp}\n${webhookSecret}`).update("").digest("base64");

  assert.deepEqual(createWebhookPayload(message, webhookSecret, 1_700_000_000_000), {
    ...message,
    timestamp,
    sign,
  });
  assert.deepEqual(message, {
    msg_type: "interactive",
    card: { elements: [{ tag: "div", text: { content: "Agw message" } }] },
  });
});
