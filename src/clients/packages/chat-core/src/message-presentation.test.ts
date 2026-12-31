import assert from "node:assert/strict";
import test from "node:test";

import type { AiMessage } from "@agw/api";
import { markTurnMessage, replaceStreamingScope, scopeStreamingMessage } from "@agw/execution-core";
import { buildConversationRenderModel } from "./conversation-render-model.ts";
import {
  collapseConsecutiveSystemMessages,
  formatSystemMessageContent,
  getClaudeHookEventName,
  getClaudeSystemEventName,
  getMessageMeta,
  getMessagePreview,
  prepareClaudeHistory,
  prepareConversationHistory,
} from "./message-presentation.ts";

function systemMessage(messageId: string, content: string): AiMessage {
  return {
    messageId,
    role: "system",
    contents: [{ type: "TextContent", content }],
  };
}

test("history combines adjacent fragments while preserving content order and turn boundaries", () => {
  const messages: AiMessage[] = ["first", "second"].flatMap((turn) => [
    {
      messageId: turn,
      role: "user",
      contents: [{ type: "TextContent", content: turn }],
    },
    ...["The", " ", "user"].map((content) => ({
      messageId: "assistant",
      role: "assistant",
      author: "claude-code",
      contents: [{ type: "TextReasoningContent", content }],
    })),
    {
      messageId: "assistant",
      role: "assistant",
      author: "claude-code",
      contents: [
        { type: "TextContent", content: "Checking" },
        { type: "FunctionCallContent", additionalProperties: { callId: "call", toolName: "Bash" } },
      ],
    },
  ]);
  const history = prepareConversationHistory(messages).messages;

  assert.equal(history.length, 4);
  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    ["first", "first", "second", "second"],
  );
  assert.deepEqual(
    history[1].contents.map((content) => [content.type, content.content]),
    [
      ["TextReasoningContent", "The user"],
      ["TextContent", "Checking"],
      ["FunctionCallContent", undefined],
    ],
  );
  assert.equal(messages[1].contents[0].content, "The");
  assert.deepEqual(prepareConversationHistory(history).messages, history);
});

for (const boundary of ["id", "author", "role", "result", "missing-id", "tool-result"]) {
  test(`history does not merge across a ${boundary} boundary`, () => {
    const first: AiMessage = {
      messageId: boundary === "missing-id" ? "" : "assistant",
      role: "assistant",
      author: "claude-code",
      contents: [{ type: "TextContent", content: "before" }],
    };
    const second: AiMessage = { ...first, contents: [{ type: "TextContent", content: "after" }] };
    if (boundary === "id") second.messageId = "other";
    if (boundary === "author") second.author = "other-agent";
    if (boundary === "role") second.role = "tool";
    if (boundary === "result") second.contents[0].additionalProperties = { type: "result" };
    const messages: AiMessage[] = [
      { messageId: "user", role: "user", contents: [{ type: "TextContent", content: "Review" }] },
      first,
    ];
    if (boundary === "tool-result")
      messages.push({
        messageId: "tool-result",
        role: "user",
        contents: [
          {
            type: "FunctionResultContent",
            content: "output",
            additionalProperties: { callId: "call" },
          },
        ],
      });
    messages.push(second);
    const history = prepareConversationHistory(messages).messages;

    assert.equal(history.length, messages.length);
    assert.equal(history[1].contents[0].content, "before");
    assert.equal(history.at(-1)!.contents[0].content, "after");
  });
}

test("history keeps normalized standalone blocks and consumes replay control messages", () => {
  const message: AiMessage = {
    messageId: "only",
    role: "assistant",
    contents: [
      { type: "TextContent", content: "a", additionalProperties: { blockId: "text" } },
      { type: "TextContent", content: "b", additionalProperties: { blockId: "text" } },
    ],
    additionalProperties: { turnId: "one" },
  };
  const controls = ["agw-step-discarded", "async-question-update"].map((type) => ({
    ...systemMessage(type, ""),
    additionalProperties: { type },
  }));
  const { messages } = prepareConversationHistory([message, ...controls]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].streamingScopeId, "one");
  assert.equal(messages[0].contents.length, 1);
  assert.equal(messages[0].contents[0].content, "ab");
  assert.notEqual(messages[0].additionalProperties, message.additionalProperties);
  assert.notEqual(
    messages[0].contents[0].additionalProperties,
    message.contents[0].additionalProperties,
  );
  assert.equal(message.contents[0].content, "a");
});

test("collapses consecutive system messages with the same rules as Desktop", () => {
  const first = systemMessage("first", "first");
  const latest = systemMessage("latest", "latest");
  const turnStarted: AiMessage = {
    ...systemMessage("turn-started", "turn.started"),
    additionalProperties: { type: "turn.started" },
  };

  assert.deepEqual(collapseConsecutiveSystemMessages([first, latest, turnStarted]), [
    latest,
    turnStarted,
  ]);
});

test("system result cards form a boundary between ordinary system runs", () => {
  const first = systemMessage("first", "first");
  const result: AiMessage = {
    ...systemMessage("result", "done"),
    additionalProperties: { type: "result" },
  };
  const latest = systemMessage("latest", "latest");

  assert.deepEqual(collapseConsecutiveSystemMessages([first, result, latest]), [
    first,
    result,
    latest,
  ]);
});

test("formats a Claude Code hook event without exposing its JSON envelope", () => {
  const content = JSON.stringify({
    type: "system",
    hook_id: "hook-1",
    hook_name: "SessionStart:startup",
    hook_event: "SessionStart",
    session_id: "session-1",
  });

  assert.equal(formatSystemMessageContent(content), "SessionStart");
  assert.equal(getClaudeHookEventName(JSON.stringify(content)), "SessionStart");
  assert.equal(getClaudeSystemEventName(content), "SessionStart");
});

test("hook events support escaped property names inside nested JSON strings", () => {
  const content = '{"type":"system","hook_\\u0065vent":"SessionStart"}';
  assert.equal(getClaudeHookEventName(JSON.stringify({ content })), "SessionStart");
  assert.equal(getClaudeHookEventName("An ordinary hook_event example"), null);
});

test("extracts a hook event from concatenated historical JSON contents", () => {
  const first = JSON.stringify({
    type: "system",
    hook_id: "hook-1",
    hook_event: "SessionStart",
  });
  const second = JSON.stringify({
    type: "system",
    hook_id: "hook-2",
    hook_event: "SessionStart",
  });

  const content = `${first}${second}`;
  assert.equal(getClaudeHookEventName(content), "SessionStart");
  assert.equal(getClaudeSystemEventName(content), "SessionStart");
});

test("history removes Claude init metadata before system messages are collapsed", () => {
  const hook = systemMessage(
    "hook",
    JSON.stringify({ type: "system", hook_event: "SessionStart" }),
  );
  const init: AiMessage = {
    ...systemMessage("init", JSON.stringify({ slash_commands: ["compact"] })),
    additionalProperties: { subtype: "init" },
  };

  const history = prepareClaudeHistory([hook, init]);

  assert.deepEqual(history, { messages: [hook], commands: ["compact"] });
  assert.deepEqual(collapseConsecutiveSystemMessages(history.messages), [hook]);
  assert.deepEqual(collapseConsecutiveSystemMessages([hook, init]), [hook]);
});

test("history removes AI context provider messages before turn scoping", () => {
  const injected: AiMessage = {
    messageId: "tool-block-context",
    role: "user",
    contents: [{ type: "TextContent", content: "internal context" }],
    additionalProperties: {
      _attribution: {
        sourceType: { value: "AIContextProvider" },
        sourceId: "ProjectMemoryProvider",
      },
    },
  };
  const user: AiMessage = {
    messageId: "user",
    role: "user",
    contents: [{ type: "TextContent", content: "visible" }],
  };
  const skillSidecar: AiMessage = {
    messageId: "skill-sidecar",
    role: "user",
    contents: [{ type: "TextContent", content: "internal skill contents" }],
    additionalProperties: { modelHistoryExcluded: true },
  };
  const toolResult: AiMessage = {
    messageId: "tool-result",
    role: "user",
    contents: [
      {
        type: "FunctionResultContent",
        content: "result",
        additionalProperties: { callId: "call-1" },
      },
    ],
    additionalProperties: { modelHistoryExcluded: true },
  };

  assert.deepEqual(prepareClaudeHistory([injected, skillSidecar, toolResult, user]), {
    messages: [toolResult, user],
    commands: [],
  });
});

test("keeps the Desktop nested hook output format", () => {
  const content = JSON.stringify({
    output: JSON.stringify({
      hookSpecificOutput: JSON.stringify({ hookEventName: "SessionStart" }),
    }),
  });

  assert.equal(formatSystemMessageContent(content), "SessionStart");
  assert.equal(getClaudeSystemEventName(content), "SessionStart");
});

test("uses AuthorName as the canonical External Agent name", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      author: "pi",
      contents: [],
      additionalProperties: {
        modelName: "deepseek-v4-flash-vision-exp",
      },
    }),
    { name: "pi", author: null, model: "deepseek-v4-flash-vision-exp" },
  );
});

test("keeps legacy External Agent history that stored the model in AuthorName", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      author: "claude-sonnet",
      contents: [],
      additionalProperties: { agentName: "claude-code" },
    }),
    { name: "claude-code", author: "claude-sonnet", model: null },
  );
});

test("renders Agentflow node, canonical agent, and model independently", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      author: "pi",
      contents: [],
      additionalProperties: {
        nodeName: "Review Node",
        modelName: "deepseek-v4-flash-vision-exp",
      },
    }),
    { name: "Review Node", author: "pi", model: "deepseek-v4-flash-vision-exp" },
  );
});

test("prefers an explicit author over the persisted Agentflow agent name", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      author: "live-agent",
      contents: [],
      additionalProperties: { nodeName: "Review Node", agentName: "historical-agent" },
    }),
    { name: "Review Node", author: "live-agent", model: null },
  );
});

test("uses the persisted agent name when historical Agentflow messages have no author", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      contents: [],
      additionalProperties: { nodeName: "Review Node", agentName: "general-agent" },
    }),
    { name: "Review Node", author: "general-agent", model: null },
  );
});

test("does not duplicate a standalone agent name", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      contents: [],
      additionalProperties: { agentName: "general-agent" },
    }),
    { name: "general-agent", author: null, model: null },
  );
});

test("does not duplicate matching agent name and author", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "assistant",
      author: "PI",
      contents: [],
      additionalProperties: { agentName: "pi" },
    }),
    { name: "PI", author: null, model: null },
  );
});

test("does not add historical agent metadata to tool messages", () => {
  assert.deepEqual(
    getMessageMeta({
      messageId: "message-1",
      role: "tool",
      contents: [],
      additionalProperties: { nodeName: "Review Node", agentName: "general-agent" },
    }),
    { name: "Review Node", author: null, model: null },
  );
});

test("uses the first line for collapsed message previews", () => {
  assert.equal(getMessagePreview("Planning the change\nMore detail"), "Planning the change");
  assert.match(getMessagePreview("reasoning ".repeat(40).trim()), /…$/);
});

test("a turn-scoped active snapshot replaces the same turn loaded from history", () => {
  const messageId = "01a0e1de-8e83-737e-b788-938fedc88c59";
  const turnId = "01a0e1de-8e83-737e-b788-9405bedfb1df";
  const historyInput: AiMessage = {
    messageId,
    createdAt: "2026-09-27T07:57:34.263+00:00",
    author: "$agw",
    role: "user",
    contents: [{ type: "TextContent", content: "hello" }],
    additionalProperties: { turnId },
  };
  const history = prepareConversationHistory([historyInput]).messages;
  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    [turnId],
  );

  // 快照里的用户消息与队列发送时一样带有 turnId；助手消息由服务端打上 turnId 与 turnSequence。
  // The snapshot's user message carries turnId as the queue sends it; assistant messages are stamped with turnId and turnSequence by the server.
  const snapshot = prepareConversationHistory([
    scopeStreamingMessage(
      markTurnMessage(
        {
          messageId,
          createdAt: "2026-09-27T07:57:34.263Z",
          author: "$agw",
          role: "user",
          contents: [{ type: "TextContent", content: "hello" }],
        },
        turnId,
      ),
      turnId,
    ),
    scopeStreamingMessage(
      {
        messageId: "assistant-1",
        role: "assistant",
        author: "general-agent",
        contents: [{ type: "TextContent", content: "working" }],
        additionalProperties: { turnId, turnSequence: 2 },
      },
      turnId,
    ),
  ]).messages;
  const restored = replaceStreamingScope(history, snapshot, turnId);

  assert.deepEqual(
    restored.map((message) => [message.messageId, message.streamingScopeId]),
    [
      [messageId, turnId],
      ["assistant-1", turnId],
    ],
  );

  const items = buildConversationRenderModel(restored, {
    isCurrentTurnActive: true,
    historyTurns: [
      { turnId, status: "running", input: historyInput, results: [], hasProcessMessages: false },
    ],
  });
  assert.deepEqual(
    items.map((item) => (item.type === "message" ? item.message.source.messageId : item.type)),
    [messageId, "assistant-1"],
  );
});
