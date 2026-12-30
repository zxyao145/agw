import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildExecutionHubOptions,
  getExecutionReconnectProgress,
  type ExecutionReconnectState,
} from "./execution-session";

test("only the first two reconnect attempts abort a stalled WebSocket upgrade", async (t) => {
  const peers = new Set<Socket>();
  const server = createServer((peer) => {
    peers.add(peer);
    peer.resume();
  });
  t.after(() => {
    for (const peer of peers) peer.destroy();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let state: ExecutionReconnectState | null = null;
  const { options } = buildExecutionHubOptions(
    { baseUrl: "", token: null, webSocket: WebSocket },
    () => state,
  );
  const SessionSocket = options.WebSocket!;
  const connect = (attempt: number) => {
    state = attempt ? { status: "reconnecting", retryAttempt: attempt, retryDelayMs: 0 } : null;
    return new SessionSocket(`ws://127.0.0.1:${address.port}`);
  };
  const sockets = [0, 1, 2, 3, 0].map(connect);
  await delay(1_250);
  assert.equal(peers.size, sockets.length);
  assert.deepEqual(
    sockets.map((socket) => socket.readyState === WebSocket.CONNECTING),
    [true, false, false, true, true],
  );
});

test("reconnect presentation hides the silent attempts without changing internal counts", () => {
  assert.equal(getExecutionReconnectProgress(null), null);
  for (let retryAttempt = 1; retryAttempt <= 10; retryAttempt += 1) {
    const state = { status: "reconnecting" as const, retryAttempt, retryDelayMs: 1_000 };
    assert.deepEqual(
      getExecutionReconnectProgress(state),
      retryAttempt <= 5 ? null : { attempt: retryAttempt - 5, total: 5 },
    );
    assert.equal(state.retryAttempt, retryAttempt);
  }
  assert.deepEqual(
    getExecutionReconnectProgress({ status: "failed", retryAttempt: 10, retryDelayMs: 0 }),
    { attempt: 5, total: 5 },
  );
  assert.equal(
    getExecutionReconnectProgress({ status: "reconnecting", retryAttempt: 1, retryDelayMs: 0 }),
    null,
  );
});
