import assert from "node:assert/strict";
import test from "node:test";
import { getConversationCreator } from "./conversation-creator";

test("timer conversations show Clock3 even when the server omits the creator", () => {
  for (const extensionId of ["host", null]) {
    assert.equal(getConversationCreator({ kind: "event:timer", extensionId })?.icon, "Clock3");
  }
});

test("other conversations keep their creator icons", () => {
  assert.equal(
    getConversationCreator({ kind: "event:webhook", extensionId: "host" })?.icon,
    "MessageCircleText",
  );
  assert.equal(getConversationCreator({ kind: "native", extensionId: "sample" })?.icon, "Puzzle");
  assert.equal(getConversationCreator({ kind: "native", extensionId: null }), null);
});
