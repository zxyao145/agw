import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionMessage } from "@agw/execution-types";
import { createMessageFragments, processMessages } from "./tool-group";

function toolMessage(type: string, scope: string, callId = "item_1"): ExecutionMessage {
  return toolContentsMessage(type, scope, [callId]);
}

function toolContentsMessage(type: string, scope: string, callIds: string[]): ExecutionMessage {
  return {
    messageId: `${type}-${scope}`,
    author: "agent",
    role: type === "FunctionCallContent" ? "assistant" : "tool",
    streamingScopeId: scope,
    contents: callIds.map((callId) => ({
      type,
      content: `${type}-${callId}`,
      additionalProperties: {
        callId,
        ...(type === "FunctionCallContent" ? { toolName: `tool-${callId}` } : {}),
      },
    })),
  };
}

test("processMessages reuses preprocessing for unchanged messages only", () => {
  const stableMessage: ExecutionMessage = {
    messageId: "stable-message",
    author: "agent",
    role: "assistant",
    streamingScopeId: "user-1",
    contents: [{ type: "TextContent", content: "stable" }],
  };
  const activeMessage: ExecutionMessage = {
    messageId: "active-message",
    author: "agent",
    role: "assistant",
    streamingScopeId: "user-1",
    contents: [{ type: "TextContent", content: "first" }],
  };
  const nextActiveMessage = {
    ...activeMessage,
    contents: [{ type: "TextContent", content: "second" }],
  };

  const first = processMessages([stableMessage, activeMessage]);
  const second = processMessages([stableMessage, nextActiveMessage]);

  const [firstStable, firstActive] = first;
  const [secondStable, secondActive] = second;
  if (firstStable.type !== "normal" || secondStable.type !== "normal") {
    assert.fail("the stable message must stay a normal item");
  }
  if (firstActive.type !== "normal" || secondActive.type !== "normal") {
    assert.fail("the active message must stay a normal item");
  }
  assert.equal(firstStable.message, secondStable.message);
  assert.notEqual(firstActive.message, secondActive.message);
});

test("processMessages restores persisted authorless assistant and tool messages", () => {
  const items = processMessages([
    {
      messageId: "assistant-1",
      author: null,
      role: "assistant",
      streamingScopeId: "user-1",
      contents: [
        { type: "TextReasoningContent", content: "Planning the task" },
        {
          type: "FunctionCallContent",
          content: "{}",
          additionalProperties: { callId: "call-1", toolName: "todos_add" },
        },
      ],
    },
    {
      messageId: "",
      author: null,
      role: "tool",
      streamingScopeId: "user-1",
      contents: [
        {
          type: "FunctionResultContent",
          content: "[]",
          additionalProperties: { callId: "call-1" },
        },
      ],
    },
  ]);

  assert.deepEqual(
    items.map((item) => item.type),
    ["normal", "accordion"],
  );
});

test("duplicate call ids produce one tool group per turn", () => {
  const items = processMessages([
    toolMessage("FunctionCallContent", "user-1"),
    toolMessage("FunctionResultContent", "user-1"),
    toolMessage("FunctionCallContent", "user-2"),
    toolMessage("FunctionResultContent", "user-2"),
  ]);

  assert.equal(items.length, 2);
  assert.deepEqual(
    items.map((item) => item.type),
    ["accordion", "accordion"],
  );
  assert.deepEqual(
    items.map((item) =>
      item.type === "accordion" ? item.messages.map((message) => message.streamingScopeId) : [],
    ),
    [
      ["user-1", "user-1"],
      ["user-2", "user-2"],
    ],
  );
});

test("concurrent tool calls pair with out-of-order results in call order", () => {
  const items = processMessages([
    toolContentsMessage("FunctionCallContent", "user-1", ["call-1", "call-2", "call-3"]),
    toolContentsMessage("FunctionResultContent", "user-1", ["call-3", "call-1", "call-2"]),
  ]);

  assert.deepEqual(
    items.map((item) => item.type),
    ["accordion", "accordion", "accordion"],
  );
  assert.deepEqual(
    items.map((item) => (item.type === "accordion" ? item.toolName : "")),
    ["tool-call-1", "tool-call-2", "tool-call-3"],
  );
  assert.deepEqual(
    items.map((item) =>
      item.type === "accordion"
        ? item.messages.map((message) => message.contents[0].additionalProperties?.callId)
        : [],
    ),
    [
      ["call-1", "call-1"],
      ["call-2", "call-2"],
      ["call-3", "call-3"],
    ],
  );
});

test("concurrent tool calls pair by call id when replayed result scopes differ", () => {
  const items = processMessages([
    toolContentsMessage("FunctionCallContent", "user-1", ["call-1", "call-2", "call-3"]),
    toolContentsMessage("FunctionResultContent", "replayed-scope", ["call-3", "call-1", "call-2"]),
  ]);

  assert.deepEqual(
    items.map((item) => item.type),
    ["accordion", "accordion", "accordion"],
  );
  assert.deepEqual(
    items.map((item) => (item.type === "accordion" ? item.toolName : "")),
    ["tool-call-1", "tool-call-2", "tool-call-3"],
  );
  assert.deepEqual(
    items.map((item) =>
      item.type === "accordion"
        ? item.messages.map((message) => message.contents[0].additionalProperties?.callId)
        : [],
    ),
    [
      ["call-1", "call-1"],
      ["call-2", "call-2"],
      ["call-3", "call-3"],
    ],
  );
});

test("final result messages keep their result classification", () => {
  const finalResult: ExecutionMessage = {
    messageId: "final-result",
    author: "agent",
    role: "assistant",
    contents: [{ type: "TextContent", content: "done" }],
    additionalProperties: { type: "result" },
  };

  const items = processMessages([finalResult]);

  assert.deepEqual(items, [{ type: "result", message: finalResult }]);
});

test("mixed ordinary and unmatched tool contents preserve content order", () => {
  const message: ExecutionMessage = {
    messageId: "mixed-message",
    author: "agent",
    role: "assistant",
    streamingScopeId: "user-1",
    contents: [
      { type: "TextContent", content: "before" },
      {
        type: "FunctionCallContent",
        content: "call",
        additionalProperties: { callId: "call-without-result", toolName: "orphan-call" },
      },
      { type: "TextContent", content: "after" },
      {
        type: "FunctionResultContent",
        content: "result",
        additionalProperties: { callId: "result-without-call" },
      },
    ],
  };

  const items = processMessages([message]);

  assert.deepEqual(
    items.map((item) => item.type),
    ["normal", "normal", "normal", "normal"],
  );
  assert.deepEqual(
    items.map((item) =>
      item.type === "normal" ? item.message.contents.map((content) => content.type) : [],
    ),
    [["TextContent"], ["FunctionCallContent"], ["TextContent"], ["FunctionResultContent"]],
  );
});

test("processMessages falls back to call id when a result scope differs", () => {
  const call = toolMessage("FunctionCallContent", "user-1", "call-1");
  const result = toolMessage("FunctionResultContent", "user-2", "call-1");

  const items = processMessages([call, result]);

  assert.equal(items.length, 1);
  assert.equal(items[0].type, "accordion");
  assert.deepEqual(
    items[0].type === "accordion"
      ? items[0].messages.map((message) => message.contents[0].additionalProperties?.callId)
      : [],
    ["call-1", "call-1"],
  );
});

test("a tool group keeps one message per source message when a message repeats a call id", () => {
  const items = processMessages([
    toolContentsMessage("FunctionCallContent", "user-1", ["call-1", "call-1"]),
    toolContentsMessage("FunctionResultContent", "user-1", ["call-1", "call-1"]),
  ]);

  assert.equal(items.length, 1);
  const [item] = items;
  if (item.type !== "accordion") assert.fail("the tool contents must form one accordion");
  assert.deepEqual(
    item.messages.map((message) => message.messageId),
    ["FunctionCallContent-user-1", "FunctionResultContent-user-1"],
  );
  assert.deepEqual(
    item.messages.map((message) => message.contents.map((content) => content.type)),
    [
      ["FunctionCallContent", "FunctionCallContent"],
      ["FunctionResultContent", "FunctionResultContent"],
    ],
  );
});

test("createMessageFragments returns stable fragment references for the same message", () => {
  const message = toolMessage("FunctionCallContent", "user-1", "call-1");

  const first = createMessageFragments(message);
  const second = createMessageFragments(message);

  assert.equal(first, second);
});

test("replayed results use the nearest first call unless their own scope matches", () => {
  const items = processMessages([
    toolMessage("FunctionResultContent", "early"),
    toolMessage("FunctionResultContent", "second"),
    toolMessage("FunctionCallContent", "first"),
    toolMessage("FunctionResultContent", "middle"),
    toolMessage("FunctionCallContent", "second"),
    toolMessage("FunctionCallContent", "first"),
    toolMessage("FunctionResultContent", "late"),
    toolMessage("FunctionResultContent", "first"),
  ]);

  assert.deepEqual(
    items.map((item) =>
      item.type === "accordion" ? item.messages.map((message) => message.streamingScopeId) : [],
    ),
    [
      ["first", "early", "middle", "first"],
      ["second", "second", "late"],
    ],
  );
});

test("coalescing repeated tool results never appends to cached fragments", () => {
  const call = toolMessage("FunctionCallContent", "first");
  const result = toolContentsMessage("FunctionResultContent", "first", Array(128).fill("item_1"));
  for (const [index, content] of result.contents.entries()) content.content = String(index);
  const fragments = createMessageFragments(result);
  for (let pass = 0; pass < 2; pass++) {
    const [group] = processMessages([call, result]);
    if (group.type !== "accordion") assert.fail("expected grouped results");
    assert.deepEqual(group.messages[1].contents, result.contents);
    assert.ok(fragments.every((fragment) => fragment.message.contents.length === 1));
  }
});

test("processMessages renders authorless user messages unless presentation filtering hides them", () => {
  const userMessage: ExecutionMessage = {
    messageId: "user-1",
    role: "user",
    contents: [{ type: "TextContent", content: "visible" }],
  };
  const items = processMessages([userMessage]);

  assert.deepEqual(items, [{ type: "normal", message: userMessage }]);
});

test("processMessages renders authorless system messages instead of skipping all system messages", () => {
  const systemMessage: ExecutionMessage = {
    messageId: "system-1",
    role: "system",
    author: "agent",
    contents: [{ type: "TextContent", content: "visible system" }],
  };
  const items = processMessages([systemMessage]);

  assert.deepEqual(
    items.map((item) => item.type),
    ["normal"],
  );
});
