import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { isLocalServerHealthy } from "./daemon-manager";

test("isLocalServerHealthy_Response_RequiresDirectSuccess", async (t) => {
  let status = 200;
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    if (status === 0) return;
    response.writeHead(status, status === 302 ? { Location: "/other" } : {});
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  assert.equal(await isLocalServerHealthy(baseUrl), true);
  status = 503;
  assert.equal(await isLocalServerHealthy(baseUrl), false);
  status = 302;
  assert.equal(await isLocalServerHealthy(baseUrl), false);
  assert.deepEqual(paths, ["/api/health/live", "/api/health/live", "/api/health/live"]);
  assert.equal(await isLocalServerHealthy(`http://user@127.0.0.1:${address.port}`), false);
  status = 0;
  assert.equal(await isLocalServerHealthy(baseUrl), false);
});
