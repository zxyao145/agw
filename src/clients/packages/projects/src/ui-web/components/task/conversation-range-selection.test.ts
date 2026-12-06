import assert from "node:assert/strict";
import test from "node:test";

import { retainDisplayedSelection, selectConversationRange } from "./conversation-range-selection";

const displayed = ["a", "b", "c", "d", "e"];

test("selects both endpoints in displayed order in either direction", () => {
  assert.deepEqual([...selectConversationRange(displayed, "b", "d").selectedIds], ["b", "c", "d"]);
  assert.deepEqual([...selectConversationRange(displayed, "d", "b").selectedIds], ["b", "c", "d"]);
  assert.deepEqual([...selectConversationRange(displayed, "c", "c").selectedIds], ["c"]);
});

test("keeps the anchor when Shift changes the endpoint", () => {
  const first = selectConversationRange(displayed, "c", "e");
  const next = selectConversationRange(displayed, first.anchorId, "b");
  assert.equal(next.anchorId, "c");
  assert.deepEqual([...next.selectedIds], ["b", "c"]);
});

test("uses the clicked row as the anchor when the prior anchor is unavailable", () => {
  for (const anchorId of [null, "missing"]) {
    const selection = selectConversationRange(displayed, anchorId, "d");
    assert.equal(selection.anchorId, "d");
    assert.deepEqual([...selection.selectedIds], ["d"]);
  }
});

test("uses the displayed order across loaded pages and a prepended current conversation", () => {
  const displayedIds = ["current", ...displayed.slice(0, 2), ...displayed.slice(2)];
  const selection = selectConversationRange(displayedIds, "current", "d");
  assert.deepEqual([...selection.selectedIds], ["current", "a", "b", "c", "d"]);
});

test("retains selected IDs across reordering and removes a missing anchor on refresh", () => {
  const selection = selectConversationRange(displayed, "b", "d");
  assert.equal(retainDisplayedSelection(selection, ["d", "e", "c", "b", "a", "new"]), selection);
  const refreshed = retainDisplayedSelection(selection, ["d", "e", "c", "a", "new"]);
  assert.equal(refreshed.anchorId, null);
  assert.deepEqual([...refreshed.selectedIds], ["c", "d"]);
});
