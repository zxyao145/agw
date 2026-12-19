import assert from "node:assert/strict";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import test from "node:test";

import type { RpcMessage, RpcPort } from "@agw/extension-sdk";
import {
  ExtensionRpcBulkBudget,
  createExtensionRpcPort,
  ExtensionRpcScheduler,
  MAX_EXTENSION_RPC_BULK_CHUNK_BYTES,
  MAX_EXTENSION_RPC_CONTROL_BYTES,
  MAX_EXTENSION_RPC_RUNNING,
  MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE,
  MAX_EXTENSION_RPC_WAITING,
  MAX_EXTENSION_RPC_WAITING_PER_INSTANCE,
  MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES,
  prepareExtensionRpcMessage,
  type ExtensionNativePort,
  validateExtensionRpcMessage,
} from "./extension-transport";

function invalidArgument(action: () => unknown): void {
  assert.throws(action, (error: NodeJS.ErrnoException) => error.code === "ERR_INVALID_ARGUMENT");
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function receiveOnce(port: RpcPort): Promise<unknown> {
  return new Promise((resolve) => {
    const listener = (event: { data: unknown }) => {
      port.removeEventListener("message", listener);
      resolve(event.data);
    };
    port.addEventListener("message", listener);
    port.start();
  });
}

function receiveNativeOnce(port: MessagePort): Promise<unknown> {
  return new Promise((resolve) => port.once("message", resolve));
}

function bulkControl(sequence: number, byteLength: number, kind = "bytes"): unknown {
  return {
    transport: "agw-extension-rpc",
    version: 2,
    kind: "control",
    sequence,
    message: { kind: "event", name: "bulk", data: { bytes: null } },
    transfers: [
      {
        kind,
        byteLength,
        chunkCount: Math.ceil(byteLength / MAX_EXTENSION_RPC_BULK_CHUNK_BYTES),
        path: ["data", "bytes"],
      },
    ],
  };
}

function acknowledgement(sequence: number, transferIndex: number, chunkIndex: number) {
  return {
    transport: "agw-extension-rpc",
    version: 2,
    kind: "ack",
    sequence,
    transferIndex,
    chunkIndex,
  };
}

test("prepareExtensionRpcMessage extracts bulk values and validates the control envelope", () => {
  const bytes = Uint8Array.from(
    { length: MAX_EXTENSION_RPC_BULK_CHUNK_BYTES + 3 },
    (_, index) => index % 251,
  );
  const message: RpcMessage = {
    kind: "event",
    name: "large-result",
    data: { bytes, text: "x".repeat(70_000) },
  };

  const prepared = prepareExtensionRpcMessage(message);

  assert.equal(prepared.transfers.length, 2);
  assert.ok(prepared.controlBytes <= MAX_EXTENSION_RPC_CONTROL_BYTES);
  assert.deepEqual(prepared.message, {
    kind: "event",
    name: "large-result",
    data: { bytes: null, text: null },
  });
  assert.equal(prepared.transfers[0]?.kind, "bytes");
  assert.equal(prepared.transfers[1]?.kind, "text");
  validateExtensionRpcMessage(message);
});

test("a catalog entry can carry multiple CSS themes within the extension theme limit", () => {
  const themes = Array.from({ length: 4 }, (_, index) => ({
    format: "css",
    id: `theme-${index}`,
    title: `Theme ${index}`,
    css: ":root { --radius: 4px; }".padEnd(60 * 1024),
  }));
  const message = { kind: "response", id: 1, ok: true, value: { themes } } satisfies RpcMessage;
  const prepared = prepareExtensionRpcMessage(message, MAX_TRUSTED_EXTENSION_RPC_BULK_BYTES);
  assert.ok(prepared.controlBytes <= MAX_EXTENSION_RPC_CONTROL_BYTES);
  assert.equal(prepared.transfers.length, themes.length);
  invalidArgument(() => prepareExtensionRpcMessage(message));
});

test("the transport rejects cycles and copies shared manifest fields by value", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  invalidArgument(() => validateExtensionRpcMessage({ kind: "event", name: "cycle", data: cycle }));

  const contributes = { commands: [{ id: "open", title: "Open" }] };
  const value = { manifest: { desktop: { contributes }, contributes } };
  const message = { kind: "response", id: 1, ok: true, value } satisfies RpcMessage;
  const prepared = prepareExtensionRpcMessage(message).message;
  assert.deepEqual(prepared, message);
  if (prepared.kind !== "response" || !prepared.ok) assert.fail("Expected a successful response.");
  const manifest = (prepared.value as typeof value).manifest;
  assert.notEqual(manifest.desktop.contributes, manifest.contributes);
  validateExtensionRpcMessage(prepared);
});

test("validateExtensionRpcMessage enforces depth, node, and workspace JSON limits", () => {
  let nested: unknown = null;
  for (let index = 0; index < 65; index++) nested = [nested];
  invalidArgument(() => validateExtensionRpcMessage({ kind: "event", name: "deep", data: nested }));
  invalidArgument(() =>
    validateExtensionRpcMessage({
      kind: "event",
      name: "wide",
      data: Array.from({ length: 4_100 }, () => 0),
    }),
  );

  invalidArgument(() =>
    validateExtensionRpcMessage({
      kind: "request",
      id: 1,
      method: "workspace.openMainView",
      params: {
        id: "view",
        params: { text: "x".repeat(MAX_EXTENSION_RPC_CONTROL_BYTES / 2) },
        options: {},
      },
    }),
  );
  validateExtensionRpcMessage({
    kind: "request",
    id: 1,
    method: "workspace.openMainView",
    params: { id: "view", params: { text: "x".repeat(65_510) }, options: {} },
  });
  invalidArgument(() =>
    validateExtensionRpcMessage({
      kind: "request",
      id: 1,
      method: "workspace.openMainView",
      params: { id: "view", params: { text: undefined }, options: {} },
    }),
  );
});

test(
  "createExtensionRpcPort preserves large bytes and exact string code units",
  { timeout: 5_000 },
  async () => {
    const channel = new MessageChannel();
    const sender = createExtensionRpcPort(channel.port1 as unknown as ExtensionNativePort);
    const receiver = createExtensionRpcPort(channel.port2 as unknown as ExtensionNativePort);
    const bytes = Uint8Array.from(
      { length: MAX_EXTENSION_RPC_BULK_CHUNK_BYTES + 17 },
      (_, index) => index % 239,
    );
    const text = "a".repeat(70_000) + "\ud800x\udfff";
    // 保留开头的 BOM，并让一个代理对跨越分块边界。
    // Keep the leading BOM and split a surrogate pair across a chunk boundary.
    const document = "\ufeff" + "文".repeat(MAX_EXTENSION_RPC_BULK_CHUNK_BYTES / 2 - 2) + "𠀀";
    const resultPromise = receiveOnce(receiver);
    const message: RpcMessage = { kind: "event", name: "bulk", data: { bytes, text, document } };

    sender.start();
    try {
      sender.postMessage(message, []);
      const result = (await resultPromise) as RpcMessage;

      assert.equal(result.kind, "event");
      if (result.kind !== "event") return;
      const data = result.data as { bytes: Uint8Array; text: string; document: string };
      assert.deepEqual(data.bytes, bytes);
      assert.equal(data.text, text);
      assert.equal(data.document, document);
    } finally {
      sender.close();
      receiver.close();
    }
  },
);

test(
  "text chunks must match the declared type, UTF-16 size and chunk limit",
  { timeout: 5_000 },
  async () => {
    for (const [kind, size, data] of [
      ["text", 70_000, new Uint8Array(70_000)],
      ["bytes", 70_000, "x".repeat(35_000)],
      ["text", 70_000, "文".repeat(35_001)],
      ["text", 70_000, "文".repeat(34_999)],
      [
        "text",
        MAX_EXTENSION_RPC_BULK_CHUNK_BYTES + 2,
        "x".repeat(MAX_EXTENSION_RPC_BULK_CHUNK_BYTES / 2 + 1),
      ],
    ] as const) {
      const channel = new MessageChannel();
      const closed = deferred<Error | null>();
      const budget = new ExtensionRpcBulkBudget(size);
      const port = createExtensionRpcPort(channel.port1 as unknown as ExtensionNativePort, {
        bulkBudget: budget,
        onClose: closed.resolve,
      });
      port.start();
      try {
        const accepted = receiveNativeOnce(channel.port2);
        channel.port2.postMessage(bulkControl(1, size, kind));
        await accepted;
        assert.equal(budget.reservedBytes, size);
        channel.port2.postMessage({
          ...acknowledgement(1, 0, 0),
          kind: "chunk",
          final: size <= MAX_EXTENSION_RPC_BULK_CHUNK_BYTES,
          data,
        });
        assert.equal(
          ((await closed.promise) as NodeJS.ErrnoException).code,
          "ERR_INVALID_ARGUMENT",
        );
        assert.equal(budget.reservedBytes, 0);
      } finally {
        port.close();
        channel.port2.close();
      }
    }
  },
);

test(
  "ExtensionRpcBulkBudget aggregates egress buffers across ports until chunk acknowledgement",
  { timeout: 5_000 },
  async () => {
    const budget = new ExtensionRpcBulkBudget(100_000);
    const firstChannel = new MessageChannel();
    const secondChannel = new MessageChannel();
    const first = createExtensionRpcPort(firstChannel.port1 as unknown as ExtensionNativePort, {
      maxBulkBytes: 100_000,
      bulkBudget: budget,
    });
    const second = createExtensionRpcPort(secondChannel.port1 as unknown as ExtensionNativePort, {
      maxBulkBytes: 100_000,
      bulkBudget: budget,
    });
    const message: RpcMessage = {
      kind: "event",
      name: "bulk",
      data: { bytes: new Uint8Array(70_000) },
    };

    first.start();
    second.start();
    try {
      const controlPromise = receiveNativeOnce(firstChannel.port2);
      first.postMessage(message, []);
      const control = (await controlPromise) as { sequence: number; kind: string };
      assert.equal(control.kind, "control");
      assert.equal(budget.reservedBytes, 70_000);

      assert.throws(
        () => second.postMessage(message, []),
        (error: NodeJS.ErrnoException) => error.code === "ERR_EXTENSION_BUSY",
      );

      first.postMessage({ kind: "event", name: "queued", data: null }, []);
      const chunkPromise = receiveNativeOnce(firstChannel.port2);
      firstChannel.port2.postMessage(acknowledgement(control.sequence, -1, 0));
      const chunk = (await chunkPromise) as {
        sequence: number;
        transferIndex: number;
        chunkIndex: number;
      };
      const queuedControlPromise = receiveNativeOnce(firstChannel.port2);
      firstChannel.port2.postMessage(
        acknowledgement(chunk.sequence, chunk.transferIndex, chunk.chunkIndex),
      );
      const queuedControl = (await queuedControlPromise) as { sequence: number; kind: string };
      assert.equal(queuedControl.kind, "control");
      assert.equal(budget.reservedBytes, 0);
      firstChannel.port2.postMessage(acknowledgement(queuedControl.sequence, -1, 0));

      const closeChannel = new MessageChannel();
      const closing = createExtensionRpcPort(closeChannel.port1 as unknown as ExtensionNativePort, {
        maxBulkBytes: 100_000,
        bulkBudget: budget,
      });
      closing.start();
      const closeControlPromise = receiveNativeOnce(closeChannel.port2);
      closing.postMessage(message, []);
      await closeControlPromise;
      assert.equal(budget.reservedBytes, 70_000);
      closing.close();
      assert.equal(budget.reservedBytes, 0);
      closeChannel.port2.close();
    } finally {
      first.close();
      second.close();
      firstChannel.port2.close();
      secondChannel.port2.close();
    }
  },
);

test(
  "ExtensionRpcBulkBudget aggregates ingress reassembly and releases on dispatch or close",
  { timeout: 5_000 },
  async () => {
    const budget = new ExtensionRpcBulkBudget(100_000);
    const firstChannel = new MessageChannel();
    const secondChannel = new MessageChannel();
    const closed = deferred<Error | null>();
    const dispatched = deferred<unknown>();
    const first = createExtensionRpcPort(firstChannel.port1 as unknown as ExtensionNativePort, {
      maxIncomingBulkBytes: 100_000,
      bulkBudget: budget,
    });
    const second = createExtensionRpcPort(secondChannel.port1 as unknown as ExtensionNativePort, {
      maxIncomingBulkBytes: 100_000,
      bulkBudget: budget,
      onClose: (error) => closed.resolve(error),
    });
    first.addEventListener("message", (event) => dispatched.resolve(event.data));
    first.start();
    second.start();

    try {
      const firstControlAck = receiveNativeOnce(firstChannel.port2);
      firstChannel.port2.postMessage(bulkControl(1, 70_000));
      await firstControlAck;
      assert.equal(budget.reservedBytes, 70_000);

      secondChannel.port2.postMessage(bulkControl(1, 70_000));
      const closeError = await closed.promise;
      assert.equal((closeError as NodeJS.ErrnoException | null)?.code, "ERR_EXTENSION_BUSY");
      assert.equal(budget.reservedBytes, 70_000);

      firstChannel.port2.postMessage({
        transport: "agw-extension-rpc",
        version: 2,
        kind: "chunk",
        sequence: 1,
        transferIndex: 0,
        chunkIndex: 0,
        final: true,
        data: new Uint8Array(70_000),
      });
      const received = (await dispatched.promise) as RpcMessage;
      assert.equal(received.kind, "event");
      assert.equal(budget.reservedBytes, 0);

      const closeChannel = new MessageChannel();
      const closing = createExtensionRpcPort(closeChannel.port1 as unknown as ExtensionNativePort, {
        maxIncomingBulkBytes: 100_000,
        bulkBudget: budget,
      });
      closing.start();
      const controlAck = receiveNativeOnce(closeChannel.port2);
      closeChannel.port2.postMessage(bulkControl(1, 70_000));
      await controlAck;
      assert.equal(budget.reservedBytes, 70_000);
      closing.close();
      assert.equal(budget.reservedBytes, 0);
      closeChannel.port2.close();
    } finally {
      first.close();
      second.close();
      firstChannel.port2.close();
      secondChannel.port2.close();
    }
  },
);

test("ExtensionRpcScheduler enforces per-instance and total waiting limits", async () => {
  const scheduler = new ExtensionRpcScheduler();
  const owners = Array.from(
    { length: MAX_EXTENSION_RPC_WAITING / MAX_EXTENSION_RPC_WAITING_PER_INSTANCE },
    (_, index) => `owner-${index}`,
  );
  const running = owners.flatMap((owner) =>
    Array.from({ length: MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE }, () =>
      scheduler.schedule(
        owner,
        (signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      ),
    ),
  );
  await Promise.resolve();

  const waiting = owners.flatMap((owner) =>
    Array.from({ length: MAX_EXTENSION_RPC_WAITING_PER_INSTANCE }, () =>
      scheduler.schedule(owner, () => undefined),
    ),
  );
  await assert.rejects(
    scheduler.schedule("overflow", () => undefined),
    (error: NodeJS.ErrnoException) => error.code === "ERR_EXTENSION_BUSY",
  );
  for (const owner of owners) {
    await assert.rejects(
      scheduler.schedule(owner, () => undefined),
      (error: NodeJS.ErrnoException) => error.code === "ERR_EXTENSION_BUSY",
    );
  }

  for (const owner of owners) scheduler.cancelOwner(owner);
  const canceled = await Promise.allSettled([...running, ...waiting]);
  assert.equal(canceled.length, MAX_EXTENSION_RPC_RUNNING + MAX_EXTENSION_RPC_WAITING);
  assert.ok(canceled.every((result) => result.status === "rejected"));
});

test("ExtensionRpcScheduler lets another instance run while one instance is at its limit", async () => {
  const scheduler = new ExtensionRpcScheduler();
  const release = deferred<void>();
  const blocked = Array.from({ length: MAX_EXTENSION_RPC_RUNNING_PER_INSTANCE }, () =>
    scheduler.schedule("busy-owner", () => release.promise),
  );
  await Promise.resolve();
  const other = await scheduler.schedule("other-owner", () => "started");
  assert.equal(other, "started");
  scheduler.cancelOwner("busy-owner");
  release.resolve();
  await Promise.allSettled(blocked);
});

test("ExtensionRpcScheduler allows the initial burst and refills at the configured rate", async () => {
  const scheduler = new ExtensionRpcScheduler();
  const started: number[] = [];
  const begin = performance.now();
  for (let index = 0; index < 33; index++) {
    await scheduler.schedule("rate-owner", () => {
      started.push(index);
      return undefined;
    });
  }
  assert.equal(started.length, 33);
  assert.ok(performance.now() - begin >= 20);
});
