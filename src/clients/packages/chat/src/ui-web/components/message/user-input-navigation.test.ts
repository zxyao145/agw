import assert from "node:assert/strict";
import test from "node:test";

import type { AiMessage } from "@agw/api";
import type { ConversationRenderItem, PresentedContent, PresentedMessage } from "@agw/chat-core";

import {
  buildUserInputAnchors,
  getActiveUserInputMarkerKey,
  getUserInputRowIndex,
  truncateUserInputPreview,
  type UserInputAnchor,
} from "./user-input-navigation";

function messageItem(
  key: string,
  role: AiMessage["role"],
  contents: PresentedContent[],
): ConversationRenderItem {
  const alignment = role === "user" ? "right" : "left";
  const message: PresentedMessage = {
    source: { messageId: key, role, contents: [] },
    identity: key,
    alignment,
    width: "normal",
    meta: null,
    contents,
  };
  return { type: "message", key, alignment, width: "normal", message };
}

test("user input anchors keep visible user rows and normalize their previews", () => {
  const items: ConversationRenderItem[] = [
    messageItem("user-text", "user", [
      { type: "markdown", markdown: "  First line\n\nsecond   line  ", sourceType: "TextContent" },
      { type: "image", uri: "data:image/png;base64,a", name: "ignored.png" },
    ]),
    messageItem("assistant", "assistant", [
      { type: "markdown", markdown: "Assistant reply", sourceType: "TextContent" },
    ]),
    messageItem("user-image", "user", [
      { type: "image", uri: "data:image/png;base64,b", name: "diagram.png" },
      { type: "image", uri: "data:image/png;base64,c", name: "details.png" },
    ]),
    messageItem("user-unnamed-image", "user", [
      { type: "image", uri: "data:image/png;base64,d", name: null },
    ]),
    messageItem("user-empty", "user", []),
  ];

  assert.deepEqual(buildUserInputAnchors(items), [
    { key: "user-text", itemIndex: 0, preview: "First line second line" },
    { key: "user-image", itemIndex: 2, preview: "diagram.png, details.png" },
    { key: "user-unnamed-image", itemIndex: 3, preview: "Image input" },
    { key: "user-empty", itemIndex: 4, preview: "User input" },
  ]);
});

test("user input previews truncate by Unicode code point", () => {
  assert.equal(truncateUserInputPreview("  a\n b  ", 4), "a b");
  assert.equal(truncateUserInputPreview("😀😀😀", 2), "😀…");
  assert.equal(truncateUserInputPreview("😀😀", 2), "😀😀");
  assert.equal(truncateUserInputPreview("😀".repeat(5_000), 4), "😀😀😀…");
  assert.equal(truncateUserInputPreview("abcdef", 4), "abc…");
});

test("user input marker layout includes the history-loader row offset", () => {
  const anchors: UserInputAnchor[] = [
    { key: "first", itemIndex: 0, preview: "First" },
    { key: "second", itemIndex: 2, preview: "Second" },
  ];
  const rows = [{ start: 0 }, { start: 72 }, { start: 172 }, { start: 472 }];

  assert.equal(getUserInputRowIndex(anchors[0], 1), 1);
  assert.equal(getUserInputRowIndex(anchors[1], 1), 3);
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 0), "first");
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 50), "first");
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 439), "first");
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 440), "second");
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 0, true), "second");
});

test("marker layout keeps anchors whose virtual row is unavailable", () => {
  const missing = { key: "missing", itemIndex: 4, preview: "Missing" };

  assert.equal(getUserInputRowIndex(missing, 0), 4);
  assert.equal(getActiveUserInputMarkerKey([missing], [{ start: 0 }], 0, 0), null);
  assert.equal(getActiveUserInputMarkerKey([missing], [], 0, 0, true), "missing");
  assert.equal(getActiveUserInputMarkerKey([], [], 0, 0, true), null);
});

test("node handoff inputs do not create user turn anchors", () => {
  const input = messageItem("node-input", "user", [
    { type: "markdown", markdown: "Review result", sourceType: "TextContent" },
  ]);
  if (input.type !== "message") throw new Error("expected a message");
  input.message.source.additionalProperties = { agentflowInput: true, nodeName: "Review" };
  assert.deepEqual(buildUserInputAnchors([input]), []);
});

test("turn inputs include unloaded history and match loaded message IDs across GUID formats", () => {
  const messageId = "019966aa-1234-7000-8000-abcdef123456";
  const items = [
    messageItem(messageId.replaceAll("-", "").toUpperCase(), "user", [
      { type: "plain", text: "Loaded", sourceType: "TextContent" },
    ]),
    messageItem("pending", "user", [
      { type: "markdown", markdown: "New input", sourceType: "TextContent" },
    ]),
  ];
  const anchors = buildUserInputAnchors(items, [
    { inputMessageId: "older", inputSummary: "Older input" },
    { inputMessageId: messageId, inputSummary: "Saved summary" },
  ]);
  assert.deepEqual(
    anchors.map(({ key, itemIndex, preview }) => ({ key, itemIndex, preview })),
    [
      { key: "older", itemIndex: null, preview: "Older input" },
      { key: messageId.replaceAll("-", ""), itemIndex: 0, preview: "Saved summary" },
      { key: "pending", itemIndex: 1, preview: "New input" },
    ],
  );
  const rows = [{ start: 0 }, { start: 72 }, { start: 144 }];
  assert.equal(getUserInputRowIndex(anchors[0], 1), null);
  assert.equal(getActiveUserInputMarkerKey(anchors, rows, 1, 0), messageId.replaceAll("-", ""));
});
