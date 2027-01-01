import assert from "node:assert/strict";
import test from "node:test";
import { repositoryRequestBody, RepositoryStore } from "./repository-store";

test("stage-lines rejects malformed selections before forwarding them to the Server", () => {
  for (const lines of [undefined, "[", "null", "{}", "[1.5]", '["1"]', "[[1]]"]) {
    assert.throws(() => repositoryRequestBody("stage-lines", { lines }), {
      code: "ERR_INVALID_ARGUMENT",
    });
  }
});

test("watching a second project keeps the first stream and cache alive", async (t) => {
  const store = new RepositoryStore();
  const subscribe = async (projectId: string) => {
    const ready = Promise.withResolvers<void>();
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const controller = new AbortController();
    const done = store.watch(
      projectId,
      controller.signal,
      (event) => {
        if (event === "ready") ready.resolve();
      },
      async (signal) => {
        signal.addEventListener("abort", () => void writer.close());
        return new Response(stream.readable, { headers: { "Content-Type": "text/event-stream" } });
      },
    );
    t.after(() => controller.abort());
    await writer.write(new TextEncoder().encode("data: ready\n\n"));
    await ready.promise;
    return { controller, done };
  };
  const first = await subscribe("one");
  const read = () => store.read("changes", { projectId: "one" }, async () => []);
  const cached = read();
  const second = await subscribe("two");
  assert.equal(read(), cached);
  second.controller.abort();
  await second.done;
  assert.equal(read(), cached);
  store.reset();
  await first.done;
  assert.notEqual(read(), cached);
});
