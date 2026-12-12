import assert from "node:assert/strict";
import test from "node:test";

import { activeHeadingIndex, outlineLabel, sameOutline } from "./outline";

test("outlineLabel collapses runs of whitespace, newlines and tabs and trims", () => {
  assert.equal(outlineLabel("  Install\n\tthe   tool  "), "Install the tool");
  assert.equal(outlineLabel(" \n\t "), "");
});

test("sameOutline compares the level and label of every item", () => {
  const outline = [
    { level: 2, label: "A" },
    { level: 3, label: "B" },
  ] as const;
  assert.equal(
    sameOutline(outline, [
      { level: 2, label: "A" },
      { level: 3, label: "B" },
    ]),
    true,
  );
  assert.equal(
    sameOutline(outline, [
      { level: 2, label: "A" },
      { level: 4, label: "B" },
    ]),
    false,
  );
  assert.equal(
    sameOutline(outline, [
      { level: 2, label: "A" },
      { level: 3, label: "C" },
    ]),
    false,
  );
  assert.equal(sameOutline(outline, [{ level: 2, label: "A" }]), false);
});

test("activeHeadingIndex is null without headings and before the first heading", () => {
  assert.equal(
    activeHeadingIndex(0, () => assert.fail(), { height: 600, atBottom: false }),
    null,
  );
  assertHeading([25, 300], false, null);
});

test("activeHeadingIndex returns the last heading at or above 24px", () => {
  assertHeading([-400, -10, 24, 24, 25], false, 3);
  assertHeading([-400, 100], false, 0);
});

test("at the bottom activeHeadingIndex returns the last heading whose top is inside the visible part", () => {
  assertHeading([-400, 300, 599, 600], true, 2);
  assertHeading([700], true, null);
});

test("activeHeadingIndex reads at most 14 positions among 10000 headings", () => {
  let reads = 0;
  const index = activeHeadingIndex(
    10_000,
    (index) => {
      reads += 1;
      return index * 20 - 100_000;
    },
    { height: 600, atBottom: false },
  );
  assert.equal(index, 5001);
  assert.ok(reads <= 14);
});

function assertHeading(tops: readonly number[], atBottom: boolean, expected: number | null): void {
  assert.equal(
    activeHeadingIndex(tops.length, (index) => tops[index]!, { height: 600, atBottom }),
    expected,
  );
}
