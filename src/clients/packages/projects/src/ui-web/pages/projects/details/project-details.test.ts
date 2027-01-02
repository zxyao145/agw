import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCreateTaskJobRequest,
  createDefaultTaskJobName,
  createQuickTaskAt,
} from "./project-details";

test("default task names use the local calendar date on both sides of midnight", () => {
  assert.equal(createDefaultTaskJobName(new Date(2027, 0, 1, 0, 5), 7), "Job-20270101-0007");
  assert.equal(createDefaultTaskJobName(new Date(2026, 11, 31, 23, 55), 7), "Job-20261231-0007");
});

test("buildCreateTaskJobRequest builds a one-time job", () => {
  const now = new Date("2026-11-12T08:00:00Z");
  assert.deepEqual(
    buildCreateTaskJobRequest({
      projectId: "p",
      targetValue: "agent:a",
      jobName: " task ",
      prompt: " run ",
      now,
    }),
    {
      name: "task",
      enabled: true,
      projectId: "p",
      targetKind: 0,
      agentId: "a",
      instructions: "run",
      schedule: { kind: "Once", at: "2026-11-12T08:00:10.000Z" },
    },
  );
});

test("createQuickTaskAt is ten seconds after the current time", () => {
  assert.equal(createQuickTaskAt(new Date("2026-11-12T08:00:00Z")), "2026-11-12T08:00:10.000Z");
});
