import assert from "node:assert/strict";
import test from "node:test";
import { DraftEdits } from "./draft-session";

test("DraftEdits_ViewerSwitch_PreservesIndividualEditingGroups", () => {
  const edits = new DraftEdits<string>();
  edits.append(1, "# T");
  edits.append(1, "# Title");
  edits.append(2, "# Title\n\nFirst");
  edits.append(3, "# Title\n\nFirst\n\nSecond");
  const boundary = edits.capture();
  assert.deepEqual(
    [...edits.through(boundary)],
    ["# Title", "# Title\n\nFirst", "# Title\n\nFirst\n\nSecond"],
  );
  assert.equal(edits.pending, false);
  assert.deepEqual([...edits.through(boundary)], []);
});

test("DraftEdits_InputDuringSave_StaysPendingEvenInTheSameTypingGroup", () => {
  const edits = new DraftEdits<string>();
  edits.append(1, "A");
  const save = edits.capture();
  edits.append(1, "AB");
  assert.deepEqual([...edits.through(save)], ["A"]);
  assert.equal(edits.pending, true);
  assert.deepEqual([...edits.through(edits.capture())], ["AB"]);
});

test("DraftEdits_InterruptedTransfer_RetriesOnlyUnconfirmedEdits", () => {
  const edits = new DraftEdits<string>();
  edits.append(1, "A");
  edits.append(2, "B");
  for (const snapshot of edits.through(edits.capture())) {
    if (snapshot === "B") break;
  }
  assert.deepEqual([...edits.through(edits.capture())], ["B"]);
  assert.equal(edits.pending, false);
});
