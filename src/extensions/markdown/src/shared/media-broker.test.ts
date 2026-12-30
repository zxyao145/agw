import assert from "node:assert/strict";
import test from "node:test";

import { MediaRequestBroker } from "./media-broker";

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "Timed out waiting for media requests");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("media requests run four at a time and start queued work in order", async () => {
  const broker = new MediaRequestBroker();
  const releases: Array<() => void> = [];
  let running = 0;
  let maximum = 0;
  const requests = Array.from({ length: 6 }, () =>
    broker.run(new AbortController().signal, () => {
      running += 1;
      maximum = Math.max(maximum, running);
      return new Promise<void>((resolve) => {
        releases.push(() => {
          running -= 1;
          resolve();
        });
      });
    }),
  );

  await until(() => broker.activeCount === 4 && broker.queuedCount === 2);
  assert.equal(releases.length, 4);
  for (const release of releases.slice(0, 4)) release();
  await until(() => releases.length === 6);
  for (const release of releases.slice(4)) release();
  await Promise.all(requests);
  assert.equal(maximum, 4);
  assert.equal(broker.activeCount, 0);
  assert.equal(broker.queuedCount, 0);
});

test("a queued media request is removed when its signal is aborted", async () => {
  const broker = new MediaRequestBroker();
  const releases: Array<() => void> = [];
  const active = Array.from({ length: 4 }, () =>
    broker.run(
      new AbortController().signal,
      () => new Promise<void>((resolve) => releases.push(resolve)),
    ),
  );
  await until(() => broker.activeCount === 4);

  const controller = new AbortController();
  const queued = broker.run(controller.signal, async () => {
    assert.fail("An aborted request must not start");
  });
  await until(() => broker.queuedCount === 1);
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  assert.equal(broker.queuedCount, 0);
  for (const release of releases) release();
  await Promise.all(active);
});
