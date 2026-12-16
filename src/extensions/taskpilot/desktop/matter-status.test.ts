import assert from "node:assert/strict";
import { test } from "node:test";

import { MATTER_STATE } from "./labels";
import { groupMatters, matterStatus } from "./matter-status";

const ROUND_ID = "019a4c17-5f00-7a80-8b3d-2b732f48a301";

function matter(change: Partial<Parameters<typeof matterStatus>[0]> & { id?: string } = {}) {
  return {
    id: "matter",
    state: MATTER_STATE.active,
    consecutiveFailures: 0,
    activeRoundId: null,
    queuedRounds: 0,
    ...change,
  };
}

test("matterStatus_EachState_ReturnsGroupLabelAndDescription", () => {
  const cases = [
    [matter({ state: MATTER_STATE.stopped, consecutiveFailures: 5 }), "attention", "Stopped"],
    [
      matter({ state: MATTER_STATE.waitingHuman, activeRoundId: ROUND_ID }),
      "attention",
      "Waiting for you",
    ],
    [matter({ state: MATTER_STATE.paused, queuedRounds: 2 }), "paused", "Paused"],
    [matter({ consecutiveFailures: 2, activeRoundId: ROUND_ID }), "attention", "Failing"],
    [matter({ activeRoundId: ROUND_ID, queuedRounds: 1 }), "working", "Running"],
    [matter({ queuedRounds: 2 }), "working", "Queued"],
    [matter(), "idle", "Idle"],
  ] as const;

  for (const [input, group, label] of cases) {
    const status = matterStatus(input);
    assert.equal(status.group, group, label);
    assert.equal(status.label, label);
  }
});

test("matterStatus_Counts_AreWrittenIntoTheDescription", () => {
  assert.equal(
    matterStatus(matter({ state: MATTER_STATE.stopped, consecutiveFailures: 5 })).description,
    "Stopped after 5 failed rounds in a row. Resume to try again.",
  );
  assert.equal(
    matterStatus(matter({ consecutiveFailures: 1 })).description,
    "The last 1 round failed. TaskPilot retries automatically.",
  );
  assert.equal(
    matterStatus(matter({ activeRoundId: ROUND_ID, queuedRounds: 1 })).description,
    "A round is running. 1 more round queued.",
  );
  assert.equal(matterStatus(matter({ queuedRounds: 3 })).description, "3 rounds waiting to run.");
});

test("groupMatters_MixedMatters_ReturnsNonEmptyGroupsInOrderKeepingInputOrder", () => {
  const groups = groupMatters([
    matter({ id: "idle-1" }),
    matter({ id: "waiting", state: MATTER_STATE.waitingHuman }),
    matter({ id: "running", activeRoundId: ROUND_ID }),
    matter({ id: "idle-2" }),
    matter({ id: "stopped", state: MATTER_STATE.stopped }),
  ]);

  assert.deepEqual(
    groups.map((group) => [group.id, group.matters.map((item) => item.id)]),
    [
      ["attention", ["waiting", "stopped"]],
      ["working", ["running"]],
      ["idle", ["idle-1", "idle-2"]],
    ],
  );
});
