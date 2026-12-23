import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import {
  parseLocalServerRuntime,
  readLocalServerRuntime,
  watchLocalServerRuntime,
} from "./local-server-runtime";

test(
  "watchLocalServerRuntime_FirstStartup_FollowsDirectoryCreation",
  { timeout: 3_000 },
  async (t) => {
    await mkdir(".scratch", { recursive: true });
    const directory = await mkdtemp(resolve(".scratch/runtime-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const data = resolve(directory, "Agw");
    const runtime = resolve(data, "runtime");
    const events = new EventEmitter();
    const stop = watchLocalServerRuntime(() => events.emit("change"), data);
    try {
      const changed = once(events, "change", { signal: t.signal });
      await mkdir(runtime, { recursive: true });
      await changed;
      const ready = once(events, "change", { signal: t.signal });
      await writeFile(
        resolve(runtime, "server.json"),
        JSON.stringify({
          schemaVersion: 1,
          pid: 2_147_483_647,
          baseUrl: "http://127.0.0.1:43123",
          port: 43123,
          serverVersion: "1.0.0",
          apiMajorVersion: 1,
          startedAt: "2026-07-17T00:00:00Z",
        }),
      );
      await ready;
      assert.equal(await readLocalServerRuntime(data), null);
    } finally {
      stop();
    }
  },
);

test("parseLocalServerRuntime accepts the Server runtime descriptor", () => {
  assert.deepEqual(
    parseLocalServerRuntime(
      JSON.stringify({
        schemaVersion: 1,
        pid: 42,
        baseUrl: "http://127.0.0.1:43123",
        port: 43123,
        serverVersion: "1.0.0",
        apiMajorVersion: 1,
        startedAt: "2026-07-17T00:00:00Z",
      }),
    ),
    {
      schemaVersion: 1,
      pid: 42,
      baseUrl: "http://127.0.0.1:43123",
      port: 43123,
      serverVersion: "1.0.0",
      apiMajorVersion: 1,
      startedAt: "2026-07-17T00:00:00Z",
    },
  );
});

test("parseLocalServerRuntime rejects non-loopback and incompatible descriptors", () => {
  assert.equal(
    parseLocalServerRuntime(
      JSON.stringify({
        schemaVersion: 1,
        pid: 42,
        baseUrl: "http://example.com:30815",
        port: 30815,
        serverVersion: "1.0.0",
        apiMajorVersion: 1,
        startedAt: "2026-07-17T00:00:00Z",
      }),
    ),
    null,
  );
  assert.equal(parseLocalServerRuntime("{}"), null);
});
