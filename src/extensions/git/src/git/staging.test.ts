import type { RepositoryChange } from "@agw/extension-sdk";
import assert from "node:assert/strict";
import test from "node:test";
import { previewStaging, reconcileChanges, StagingQueue } from "./staging";

const stage = { repository: "agw", branch: "main", staged: true };
const modified: RepositoryChange = {
  path: "src/a",
  status: "modified",
  stagedStatus: null,
  unstagedStatus: "modified",
};

test("ReconcileChanges_Poll_ReusesOnlyUnchangedLists", () => {
  const previous = [modified];
  assert.equal(reconcileChanges(previous, [{ ...modified }]), previous);
  const partial = [{ ...modified, stagedStatus: "modified" as const }];
  assert.equal(reconcileChanges(previous, partial), partial);
  assert.deepEqual(reconcileChanges(previous, []), []);
});

test("PreviewStaging_OverlappingActions_AppliesInClickOrderWithoutChangingConfirmedState", () => {
  const changes: RepositoryChange[] = [
    { ...modified, stagedStatus: "modified" },
    { ...modified, path: "src/b", status: "untracked", unstagedStatus: "untracked" },
    { ...modified, path: "src2/c" },
  ];
  const directory = { ...stage, path: "src", directory: true };
  const preview = previewStaging(changes, [directory, { ...stage, staged: false, path: "src/a" }]);
  assert.deepEqual(preview[0], modified);
  assert.equal(preview[1].stagedStatus, "added");
  assert.equal(preview[1].unstagedStatus, null);
  assert.deepEqual(preview[2], changes[2]);
  assert.equal(changes[0].stagedStatus, "modified");
  assert.equal(changes[1].unstagedStatus, "untracked");
  assert.equal(
    previewStaging(preview, [{ ...stage, staged: false }])[1].unstagedStatus,
    "untracked",
  );
  assert.equal(previewStaging(changes, []), changes);
});

test("StagingQueue_ConcurrentActions_WaitsOnlyForMatchingWritesAndContinuesAfterFailure", async () => {
  const queue = new StagingQueue();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const events: string[] = [];
  const a = queue.enqueue({ ...stage, path: "src", directory: true }, async () => {
    events.push("a");
    await first.promise;
  });
  const b = queue.enqueue({ ...stage, path: "b" }, async () => {
    events.push("b");
    await second.promise;
  });
  const ready = queue.waitForPath("agw", "main", "src/a");
  assert.ok(ready);
  assert.equal(queue.waitForPath("agw", "other", "src/a"), undefined);
  assert.equal(queue.waitForPath("other", "main", "src/a"), undefined);
  assert.equal(queue.waitForPath("agw", "main", "src2/a"), undefined);
  await Promise.resolve();
  assert.deepEqual(events, ["a"]);
  first.reject(new Error("write failed"));
  await assert.rejects(a, /write failed/);
  await ready;
  assert.deepEqual(events, ["a", "b"]);
  assert.equal(queue.waitForPath("agw", "main", "src/a"), undefined);
  assert.ok(queue.waitForPath("agw", "main", "b"));
  second.resolve();
  await b;
  assert.equal(queue.waitForPath("agw", "main", "b"), undefined);
});
