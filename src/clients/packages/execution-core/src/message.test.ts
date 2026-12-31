import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionMessage } from "@agw/execution-types";
import {
  cloneMessage,
  getMessageStreamingScopeId,
  getMessageTextContent,
  mergeStreamingMessage,
  mergeStreamingMessages,
  isUserTurnMessage,
  resetTurnForReplay,
  replaceStreamingScope,
  scopeMessagesByUserTurn,
  scopeStreamingMessage,
} from "./message";

function textMessage({
  messageId,
  role,
  author,
  content,
  streamingScopeId,
  additionalProperties,
}: {
  messageId: string;
  role: string;
  author: string | null;
  content: string;
  streamingScopeId?: string;
  additionalProperties?: Record<string, unknown>;
}): ExecutionMessage {
  return {
    messageId,
    role,
    author,
    contents: [{ type: "TextContent", content }],
    streamingScopeId,
    additionalProperties,
  };
}

test("history assigns a reconstructable scope per user turn", () => {
  const history = scopeMessagesByUserTurn([
    textMessage({ messageId: "user-1", role: "user", author: "$agw", content: "one" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "codex", content: "1" }),
    textMessage({ messageId: "user-2", role: "user", author: "$agw", content: "two" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "codex", content: "2" }),
    textMessage({ messageId: "user-3", role: "user", author: "$agw", content: "three" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "codex", content: "3" }),
  ]);

  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    ["user-1", "user-1", "user-2", "user-2", "user-3", "user-3"],
  );
});

test("history keeps a persisted turn scope when earlier pages are prepended", () => {
  const process = textMessage({
    messageId: "process",
    role: "assistant",
    author: "agent",
    content: "working",
    additionalProperties: { turnId: "turn-1" },
  });
  const latest = scopeMessagesByUserTurn([process]);
  const withInput = scopeMessagesByUserTurn([
    textMessage({
      messageId: "input",
      role: "user",
      author: "$agw",
      content: "start",
      additionalProperties: { turnId: "turn-1" },
    }),
    process,
  ]);

  assert.equal(latest[0].streamingScopeId, "turn-1");
  assert.equal(withInput[1].streamingScopeId, latest[0].streamingScopeId);
});

test("history preserves explicit persisted scopes before inferring a user turn", () => {
  const history = scopeMessagesByUserTurn([
    textMessage({ messageId: "user-1", role: "user", author: "$agw", content: "one" }),
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "agent",
      content: "restored",
      additionalProperties: { streamingScopeId: "persisted-scope" },
    }),
  ]);

  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    ["user-1", "persisted-scope"],
  );
});

test("Claude tool results persisted as pseudo-user messages stay in the active user turn", () => {
  const history = scopeMessagesByUserTurn([
    textMessage({ messageId: "user-1", role: "user", author: "$agw", content: "run" }),
    {
      messageId: "call-1",
      role: "assistant",
      author: "agent",
      contents: [
        {
          type: "FunctionCallContent",
          content: "{}",
          additionalProperties: { callId: "Bash_0", toolName: "Bash" },
        },
      ],
    },
    {
      messageId: "result-1",
      role: "user",
      author: null,
      additionalProperties: { modelHistoryExcluded: true },
      contents: [
        {
          type: "FunctionResultContent",
          content: "{}",
          additionalProperties: { callId: "Bash_0" },
        },
      ],
    },
  ]);

  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    ["user-1", "user-1", "user-1"],
  );
});

test("repeated message ids remain independent across turns", () => {
  const history = scopeMessagesByUserTurn([
    textMessage({ messageId: "user-1", role: "user", author: "$agw", content: "one" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "codex", content: "1" }),
    textMessage({ messageId: "user-2", role: "user", author: "$agw", content: "two" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "codex", content: "2" }),
  ]);
  const messages = mergeStreamingMessage(
    [
      ...history,
      textMessage({
        messageId: "user-3",
        role: "user",
        author: "$agw",
        content: "three",
        streamingScopeId: "user-3",
      }),
    ],
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "codex",
      content: "3",
      streamingScopeId: "user-3",
    }),
  );

  assert.deepEqual(
    messages
      .filter((message) => message.messageId === "item_0")
      .map((message) => message.streamingScopeId),
    ["user-1", "user-2", "user-3"],
  );
});

test("text deltas merge only when scope, id, role, and author all match", () => {
  const first = textMessage({
    messageId: "item_0",
    role: "assistant",
    author: "agent-a",
    content: "hel",
    streamingScopeId: "user-1",
  });
  const merged = mergeStreamingMessage(
    [first],
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "agent-a",
      content: "lo",
      streamingScopeId: "user-1",
    }),
  );
  const differentRole = mergeStreamingMessage(
    merged,
    textMessage({
      messageId: "item_0",
      role: "tool",
      author: "agent-a",
      content: "tool",
      streamingScopeId: "user-1",
    }),
  );
  const differentAuthor = mergeStreamingMessage(
    differentRole,
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "agent-b",
      content: "other",
      streamingScopeId: "user-1",
    }),
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].contents[0].content, "hello");
  assert.equal(differentAuthor.length, 3);
});

test("reasoning deltas merge into one reasoning content", () => {
  const merged = mergeStreamingMessages(
    [
      {
        messageId: "reasoning-1",
        role: "assistant",
        author: "agent",
        streamingScopeId: "user-1",
        contents: [{ type: "TextReasoningContent", content: "The" }],
      },
    ],
    [
      {
        messageId: "reasoning-1",
        role: "assistant",
        author: "agent",
        streamingScopeId: "user-1",
        contents: [{ type: "TextReasoningContent", content: " user" }],
      },
    ],
  );

  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].contents, [
    { type: "TextReasoningContent", content: "The user", additionalProperties: undefined },
  ]);
});

test("adjacent reasoning contents in the first streamed message are normalized", () => {
  const merged = mergeStreamingMessages(
    [],
    [
      {
        messageId: "reasoning-1",
        role: "assistant",
        author: "agent",
        streamingScopeId: "user-1",
        contents: [
          { type: "TextReasoningContent", content: "Simple" },
          { type: "TextReasoningContent", content: " math" },
        ],
      },
    ],
  );

  assert.deepEqual(merged[0].contents, [
    { type: "TextReasoningContent", content: "Simple math", additionalProperties: undefined },
  ]);
});

test("a streaming batch builds one result while preserving untouched message references", () => {
  const untouched = textMessage({
    messageId: "untouched",
    role: "assistant",
    author: "agent",
    content: "stable",
    streamingScopeId: "user-1",
  });
  const active = textMessage({
    messageId: "active",
    role: "assistant",
    author: "agent",
    content: "a",
    streamingScopeId: "user-1",
  });
  const original = [untouched, active];
  const merged = mergeStreamingMessages(original, [
    textMessage({
      messageId: "active",
      role: "assistant",
      author: "agent",
      content: "b",
      streamingScopeId: "user-1",
    }),
    textMessage({
      messageId: "active",
      role: "assistant",
      author: "agent",
      content: "c",
      streamingScopeId: "user-1",
    }),
  ]);

  assert.equal(merged[0], untouched);
  assert.notEqual(merged[1], active);
  assert.equal(merged[1].contents[0].content, "abc");
  assert.equal(active.contents[0].content, "a");
});

test("a tail delta skips the full identity index", () => {
  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls += 1;
    return originalStringify(...args);
  }) as typeof JSON.stringify;

  try {
    const merged = mergeStreamingMessage(
      [
        textMessage({
          messageId: "active",
          role: "assistant",
          author: "agent",
          content: "a",
          streamingScopeId: "user-1",
        }),
      ],
      textMessage({
        messageId: "active",
        role: "assistant",
        author: "agent",
        content: "b",
        streamingScopeId: "user-1",
      }),
    );

    assert.equal(merged[0].contents[0].content, "ab");
    assert.equal(stringifyCalls, 0);
  } finally {
    JSON.stringify = originalStringify;
  }
});

test("a non-tail delta updates the matching message in place in the result order", () => {
  const merged = mergeStreamingMessage(
    [
      textMessage({
        messageId: "earlier",
        role: "assistant",
        author: "agent",
        content: "a",
        streamingScopeId: "user-1",
      }),
      textMessage({
        messageId: "tail",
        role: "assistant",
        author: "agent",
        content: "stable",
        streamingScopeId: "user-1",
      }),
    ],
    textMessage({
      messageId: "earlier",
      role: "assistant",
      author: "agent",
      content: "b",
      streamingScopeId: "user-1",
    }),
  );

  assert.equal(merged[0].contents[0].content, "ab");
  assert.equal(merged[1].contents[0].content, "stable");
});

test("a single delta targets the last matching producer and keeps other rows unchanged", () => {
  const earlier = textMessage({
    messageId: "shared",
    role: "assistant",
    author: "agent",
    content: "first",
    streamingScopeId: "stored",
    additionalProperties: { producerScopeId: "node-a" },
  });
  const latest = { ...earlier, contents: [{ type: "TextContent", content: "latest" }] };
  const other = { ...earlier, additionalProperties: { producerScopeId: "node-b" } };
  const delta = {
    ...earlier,
    streamingScopeId: "live",
    contents: [{ type: "TextContent", content: " delta" }],
  };
  const result = mergeStreamingMessage([earlier, latest, other], delta);
  assert.equal(result[0], earlier);
  assert.equal(result[1].contents[0].content, "latest delta");
  assert.equal(result[2], other);
  assert.equal(latest.contents[0].content, "latest");
});

test("a streaming batch keeps duplicate ids isolated by scope", () => {
  const merged = mergeStreamingMessages(
    [],
    [
      textMessage({
        messageId: "item_0",
        role: "assistant",
        author: "agent",
        content: "one",
        streamingScopeId: "user-1",
      }),
      textMessage({
        messageId: "item_0",
        role: "assistant",
        author: "agent",
        content: "two",
        streamingScopeId: "user-2",
      }),
    ],
  );

  assert.deepEqual(
    merged.map((message) => message.contents[0].content),
    ["one", "two"],
  );
});

test("a batch keeps newly appended rows searchable after updating earlier messages", () => {
  const part = (messageId: string, content: string) =>
    textMessage({ messageId, role: "assistant", author: "agent", content });
  const original = [part("a", "A"), part("b", "B")];
  const merged = mergeStreamingMessages(original, [
    part("c", "C"),
    part("a", "1"),
    part("d", "D"),
    part("c", "2"),
    part("b", "3"),
    part("d", "4"),
  ]);
  assert.deepEqual(merged.map(getMessageTextContent), ["A1", "B3", "C2", "D4"]);
  assert.deepEqual(original.map(getMessageTextContent), ["A", "B"]);
});

test("streaming contents preserve text and tool ordering", () => {
  const merged = mergeStreamingMessages(
    [
      textMessage({
        messageId: "item_0",
        role: "assistant",
        author: "agent",
        content: "before",
        streamingScopeId: "user-1",
      }),
    ],
    [
      {
        messageId: "item_0",
        role: "assistant",
        author: "agent",
        streamingScopeId: "user-1",
        contents: [{ type: "FunctionCallContent", callId: "call-1", name: "tool" }],
      },
      textMessage({
        messageId: "item_0",
        role: "assistant",
        author: "agent",
        content: "after",
        streamingScopeId: "user-1",
      }),
    ],
  );

  assert.deepEqual(
    merged[0].contents.map((content) => [
      content.type,
      "content" in content ? content.content : undefined,
    ]),
    [
      ["TextContent", "before"],
      ["FunctionCallContent", undefined],
      ["TextContent", "after"],
    ],
  );
});

test("messages before the first user receive independent fallback scopes", () => {
  const history = scopeMessagesByUserTurn([
    textMessage({ messageId: "item_0", role: "assistant", author: "agent", content: "a" }),
    textMessage({ messageId: "item_0", role: "assistant", author: "agent", content: "b" }),
    textMessage({ messageId: "user-1", role: "user", author: "$agw", content: "one" }),
  ]);

  assert.notEqual(history[0].streamingScopeId, history[1].streamingScopeId);
  assert.equal(history[2].streamingScopeId, "user-1");
});

test("the persisted streaming scope takes precedence over the top-level field", () => {
  const message = {
    messageId: "item_0",
    role: "assistant",
    author: "agent",
    streamingScopeId: "stale",
    contents: [],
    additionalProperties: { streamingScopeId: "persisted" },
  };

  assert.equal(getMessageStreamingScopeId(message), "persisted");
});

test("scopeStreamingMessage returns an independent copy", () => {
  const message = textMessage({
    messageId: "item_0",
    role: "assistant",
    author: "agent",
    content: "hello",
  });

  const scoped = scopeStreamingMessage(message, "user-1");

  assert.equal(scoped.streamingScopeId, "user-1");
  assert.notEqual(scoped, message);
  assert.equal(message.streamingScopeId, undefined);
});

test("getMessageTextContent joins only text content", () => {
  const message: ExecutionMessage = {
    messageId: "item_0",
    role: "assistant",
    author: "agent",
    contents: [
      { type: "TextContent", content: "hello" },
      { type: "FunctionCallContent", content: "{}" },
      { type: "text", content: " world" },
    ],
  };

  assert.equal(getMessageTextContent(message), "hello");
});

test("cloneMessage deep copies contents and additionalProperties", () => {
  const message: ExecutionMessage = {
    messageId: "item_0",
    role: "assistant",
    author: "agent",
    contents: [{ type: "TextContent", content: "hello", additionalProperties: { a: 1 } }],
    additionalProperties: { b: 2 },
  };

  const cloned = cloneMessage(message);

  assert.notEqual(cloned, message);
  assert.notEqual(cloned.contents, message.contents);
  assert.notEqual(cloned.contents[0], message.contents[0]);
  assert.notEqual(cloned.additionalProperties, message.additionalProperties);
  assert.deepEqual(cloned, message);
});

test("replaces one streaming scope without disturbing other turns", () => {
  const previousTurn = textMessage({
    messageId: "item_0",
    role: "assistant",
    author: "agent",
    content: "previous",
    streamingScopeId: "user-0",
  });
  const persistedUser = textMessage({
    messageId: "user-1",
    role: "user",
    author: "$agw",
    content: "run",
    streamingScopeId: "user-1",
  });
  const persistedOutput = textMessage({
    messageId: "item_0",
    role: "assistant",
    author: null,
    content: "persisted",
    streamingScopeId: "user-1",
  });
  const liveUser = textMessage({
    messageId: "user-1",
    role: "user",
    author: "$agw",
    content: "run",
    streamingScopeId: "user-1",
  });
  const liveOutput = textMessage({
    messageId: "live-item",
    role: "assistant",
    author: "agent",
    content: "live",
    streamingScopeId: "user-1",
  });
  const history = [previousTurn, persistedUser, persistedOutput];

  const replaced = replaceStreamingScope(history, [liveUser, liveOutput], "user-1");

  assert.deepEqual(
    replaced.map((message) => message.contents[0]?.content),
    ["previous", "run", "live"],
  );
  assert.deepEqual(
    history.map((message) => message.contents[0]?.content),
    ["previous", "run", "persisted"],
  );
});

test("async question updates merge into their original card and ignore stale statuses", () => {
  const card: ExecutionMessage = {
    messageId: "card-message",
    role: "assistant",
    contents: [{ type: "TextContent", content: "Choose a color." }],
    additionalProperties: {
      type: "async-question",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color", options: ["Red", "Blue"] }],
        status: "pending",
      },
    },
  };
  const update = (status: "pending" | "sending" | "answered" | "cancelled", answers?: string[]) =>
    ({
      messageId: `update-${status}`,
      role: "system",
      contents: [],
      additionalProperties: {
        type: "async-question-update",
        conversationId: "conversation-1",
        asyncQuestion: {
          cardId: "card-1",
          sourceTurnId: "turn-1",
          questions: [{ title: "Color", options: ["Red", "Blue"] }],
          status,
          ...(answers === undefined ? {} : { answers }),
        },
      },
    }) satisfies ExecutionMessage;

  const merged = mergeStreamingMessages(
    [card],
    [update("answered", ["Red"]), update("sending", ["Blue"]), update("pending")],
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].messageId, "card-message");
  assert.deepEqual(merged[0].additionalProperties?.asyncQuestion, {
    cardId: "card-1",
    sourceTurnId: "turn-1",
    questions: [{ title: "Color", options: ["Red", "Blue"] }],
    status: "answered",
    answers: ["Red"],
  });
});

test("async question history updates apply when the original card follows in the same page", () => {
  const card: ExecutionMessage = {
    messageId: "card-message",
    role: "assistant",
    contents: [],
    additionalProperties: {
      type: "async-question",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "pending",
      },
    },
  };
  const update: ExecutionMessage = {
    messageId: "update-message",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "async-question-update",
      conversationId: "conversation-1",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "cancelled",
      },
    },
  };

  const merged = mergeStreamingMessages([], [update, card]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0].messageId, "card-message");
  assert.equal(merged[0].additionalProperties?.asyncQuestion instanceof Object, true);
  assert.equal(
    (merged[0].additionalProperties?.asyncQuestion as { status: string } | undefined)?.status,
    "cancelled",
  );
});

test("a pending async question update can release an unaccepted answer", () => {
  const card: ExecutionMessage = {
    messageId: "card-message",
    role: "assistant",
    contents: [],
    additionalProperties: {
      type: "async-question",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "sending",
        answers: ["Red"],
      },
    },
  };
  const release: ExecutionMessage = {
    messageId: "release-message",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "async-question-update",
      conversationId: "conversation-1",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "pending",
      },
    },
  };

  const merged = mergeStreamingMessages([card], [release]);

  assert.equal(merged[0].messageId, "card-message");
  assert.deepEqual(merged[0].additionalProperties?.asyncQuestion, {
    cardId: "card-1",
    sourceTurnId: "turn-1",
    questions: [{ title: "Color" }],
    status: "pending",
  });
});

test("an async question card replaces streamed text and ignores later text replay", () => {
  const streamed = textMessage({
    messageId: "item-1",
    role: "assistant",
    author: "agent",
    content: "Choose a color.",
    streamingScopeId: "turn-1",
  });
  const card: ExecutionMessage = {
    messageId: "item-1",
    role: "assistant",
    author: "agent",
    streamingScopeId: "turn-1",
    contents: [],
    additionalProperties: {
      type: "async-question",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "pending",
      },
    },
  };
  const answer: ExecutionMessage = {
    messageId: "answer-update",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "async-question-update",
      conversationId: "conversation-1",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color" }],
        status: "answered",
        answers: ["Red"],
      },
    },
  };

  const cardMessages = mergeStreamingMessage([streamed], card);
  const answered = mergeStreamingMessage(cardMessages, answer);
  const replayedText = mergeStreamingMessage(
    answered,
    textMessage({
      messageId: "item-1",
      role: "assistant",
      author: "agent",
      content: "Choose a color.",
      streamingScopeId: "turn-1",
    }),
  );

  assert.equal(cardMessages.length, 1);
  assert.deepEqual(cardMessages[0].contents, []);
  assert.deepEqual(replayedText[0].contents, []);
  assert.equal(
    (replayedText[0].additionalProperties?.asyncQuestion as { status: string } | undefined)?.status,
    "answered",
  );
});

test("a linked async question input is excluded from user-turn messages", () => {
  const linkedInput = textMessage({
    messageId: "answer-input",
    role: "user",
    author: "$agw",
    content: "Red",
    additionalProperties: { asyncQuestionId: "card-1" },
  });

  assert.equal(isUserTurnMessage(linkedInput), false);
});

test("replaces only the requested scope when message ids repeat", () => {
  const messages = [
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "agent",
      content: "first",
      streamingScopeId: "user-1",
    }),
    textMessage({
      messageId: "item_0",
      role: "assistant",
      author: "agent",
      content: "second",
      streamingScopeId: "user-2",
    }),
  ];

  const replaced = replaceStreamingScope(
    messages,
    [
      textMessage({
        messageId: "item-1",
        role: "assistant",
        author: "agent",
        content: "updated",
        streamingScopeId: "user-1",
      }),
    ],
    "user-1",
  );

  assert.deepEqual(
    replaced.map((message) => message.contents[0]?.content),
    ["updated", "second"],
  );
});

test("node inputs stay in their user turn and repeated activations retain separate identities", () => {
  const user = textMessage({
    messageId: "user-1",
    role: "user",
    author: "$agw",
    content: "review",
  });
  const input = textMessage({
    messageId: "input-b",
    role: "user",
    author: "pi",
    content: "review result",
    additionalProperties: { agentflowInput: true, nodeName: "Review" },
  });
  const secondInput = { ...input, messageId: "input-c" };
  const history = scopeMessagesByUserTurn([user, input, secondInput]);
  const live = mergeStreamingMessages(
    [scopeStreamingMessage(user, "user-1")],
    [
      scopeStreamingMessage(input, "user-1"),
      scopeStreamingMessage(input, "user-1"),
      scopeStreamingMessage(secondInput, "user-1"),
    ],
  );
  assert.deepEqual(live, history);
  assert.deepEqual(
    history.map((message) => message.streamingScopeId),
    ["user-1", "user-1", "user-1"],
  );
  assert.equal(getMessageTextContent(live[1]), "review result");
});

test("a replayed Steer user message keeps its text instead of concatenating it", () => {
  const steer = textMessage({
    messageId: "steer-1",
    role: "user",
    author: null,
    content: "use the other file",
    additionalProperties: { steerId: "steer-1", turnId: "turn-1" },
  });
  const assistant = textMessage({
    messageId: "assistant-1",
    role: "assistant",
    author: "agent",
    content: "working",
  });

  const merged = mergeStreamingMessages(
    [],
    [
      scopeStreamingMessage(assistant, "turn-1"),
      scopeStreamingMessage(steer, "turn-1"),
      scopeStreamingMessage(steer, "turn-1"),
    ],
  );

  assert.deepEqual(
    merged.map((message) => [message.messageId, getMessageTextContent(message)]),
    [
      ["assistant-1", "working"],
      ["steer-1", "use the other file"],
    ],
  );
});

test("worker takeover replaces partial output even when the new answer differs", () => {
  const delta = (messageId: string, turnSequence: number, content: string) =>
    textMessage({
      messageId,
      role: "assistant",
      author: "agent",
      content,
      additionalProperties: { turnId: "t", turnSequence, stepIndex: 2 },
    });
  const discard = {
    messageId: "discard",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "agw-step-discarded",
      turnId: "t",
      turnSequence: 16,
      fromSequence: 6,
      completedSteps: 1,
    },
  };
  const partial = delta("old", 15, "WKR-001 ... WKR-036 | green");
  const replacement = delta("new", 22, "WKR-001 | revised");
  const live = mergeStreamingMessages([], [partial]);
  const resumed = mergeStreamingMessages(live, [discard, replacement]);
  assert.deepEqual(resumed.map(getMessageTextContent), ["WKR-001 | revised"]);
  assert.deepEqual(mergeStreamingMessages([], [partial, discard, replacement]), resumed);
  assert.deepEqual(mergeStreamingMessages(resumed, [discard]), resumed);
  assert.equal(getMessageTextContent(live[0]), "WKR-001 ... WKR-036 | green");
});

test("a discard is scoped to the unfinished output and resets batched merge indexes", () => {
  const row = (id: string, seq: number, role = "assistant", stepIndex = 2, turnId = "turn") =>
    textMessage({
      messageId: id,
      role,
      author: "agent",
      content: id,
      additionalProperties: { turnId, turnSequence: seq, stepIndex },
    });
  const kept = [
    row("other", 10, "assistant", 2, "other"),
    row("prior", 2),
    row("done", 7, "assistant", 1),
    row("input", 9, "user"),
  ];
  const discard = {
    messageId: "discard",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "agw-step-discarded",
      turnId: "turn",
      turnSequence: 16,
      fromSequence: 6,
      completedSteps: 1,
    },
  };
  const updated = mergeStreamingMessages(
    [...kept, row("old", 10)],
    [row("old", 11), row("reasoning", 12), discard, row("old", 17), row("new", 18), row("old", 19)],
  );
  assert.deepEqual(updated.slice(0, kept.length), kept);
  assert.deepEqual(updated.slice(kept.length).map(getMessageTextContent), ["oldold", "new"]);
});

test("resetTurnForReplay keeps input messages and clears the rest of that turn", () => {
  const input = scopeStreamingMessage(
    textMessage({
      messageId: "input-1",
      role: "user",
      author: "$agw",
      content: "review this change",
    }),
    "turn-1",
  );
  const assistant = scopeStreamingMessage(
    textMessage({
      messageId: "assistant-1",
      role: "assistant",
      author: "agent",
      content: "old output",
    }),
    "turn-1",
  );
  const steer = scopeStreamingMessage(
    textMessage({
      messageId: "steer-1",
      role: "user",
      author: null,
      content: "check the tests too",
      additionalProperties: { steerId: "steer-1" },
    }),
    "turn-1",
  );
  const otherTurn = scopeStreamingMessage(
    textMessage({
      messageId: "assistant-2",
      role: "assistant",
      author: "agent",
      content: "other turn",
    }),
    "turn-2",
  );

  assert.deepEqual(resetTurnForReplay([input, assistant, steer, otherTurn], "turn-1"), [
    input,
    otherTurn,
  ]);
});
