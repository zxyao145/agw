import assert from "node:assert/strict";
import test from "node:test";
import { graphCommits } from "./graph";

test("GraphCommits_LinearHistory_KeepsOneColoredLane", () => {
  const result = graphCommits([
    { id: "c", parents: ["b"] },
    { id: "b", parents: ["a"] },
    { id: "a", parents: [] },
  ]);

  assert.deepEqual(
    result.rows.map(({ lane, color }) => [lane, color]),
    [
      [0, 0],
      [0, 0],
      [0, 0],
    ],
  );
  assert.deepEqual(result.state, { lanes: [], colors: [], nextColor: 1 });
});

test("GraphCommits_NewHead_UsesFirstEmptyLaneAndAllocatesColor", () => {
  const result = graphCommits([{ id: "new", parents: ["base"] }], {
    lanes: [null, "other"],
    colors: [null, 4],
    nextColor: 5,
  });

  assert.equal(result.rows[0].lane, 0);
  assert.equal(result.rows[0].color, 5);
  assert.deepEqual(result.state.lanes, ["base", "other"]);
  assert.deepEqual(result.state.colors, [5, 4]);
  assert.equal(result.state.nextColor, 6);
});

test("GraphCommits_MergeCommit_JoinsWaitingLanesAndAddsUnseenParent", () => {
  const result = graphCommits([{ id: "merge", parents: ["main", "feature"] }], {
    lanes: ["merge", "merge", null],
    colors: [2, 3, null],
    nextColor: 4,
  });

  assert.equal(result.rows[0].lane, 0);
  assert.equal(result.rows[0].isMerge, true);
  assert.deepEqual(
    result.rows[0].segments.filter(({ half }) => half === "top"),
    [
      { from: 0, to: 0, color: 2, half: "top" },
      { from: 1, to: 0, color: 3, half: "top" },
    ],
  );
  assert.deepEqual(
    result.rows[0].segments.filter(({ half }) => half === "bottom"),
    [
      { from: 0, to: 1, color: 4, half: "bottom" },
      { from: 0, to: 0, color: 2, half: "bottom" },
    ],
  );
  assert.deepEqual(result.state.lanes, ["main", "feature"]);
  assert.deepEqual(result.state.colors, [2, 4]);
  assert.equal(result.state.nextColor, 5);
});

test("GraphCommits_PageContinuation_MatchesCompleteHistory", () => {
  const commits = [
    { id: "merge", parents: ["main", "feature"] },
    { id: "main", parents: ["base"] },
    { id: "feature", parents: ["base"] },
    { id: "base", parents: [] },
  ];
  const complete = graphCommits(commits);
  const firstPage = graphCommits(commits.slice(0, 2));
  const secondPage = graphCommits(commits.slice(2), firstPage.state);

  assert.deepEqual([...firstPage.rows, ...secondPage.rows], complete.rows);
  assert.deepEqual(secondPage.state, complete.state);
});

test("GraphCommits_OctopusMerge_KeepsEveryParentOnItsOwnLane", () => {
  const result = graphCommits([{ id: "merge", parents: ["main", "first", "second", "third"] }]);

  assert.equal(result.rows[0].isMerge, true);
  assert.deepEqual(result.state.lanes, ["main", "first", "second", "third"]);
  assert.deepEqual(
    result.rows[0].segments.filter(({ half }) => half === "bottom"),
    [
      { from: 0, to: 1, color: 1, half: "bottom" },
      { from: 0, to: 2, color: 2, half: "bottom" },
      { from: 0, to: 3, color: 3, half: "bottom" },
      { from: 0, to: 0, color: 0, half: "bottom" },
    ],
  );
});
