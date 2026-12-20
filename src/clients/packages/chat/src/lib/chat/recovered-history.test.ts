import assert from "node:assert/strict";
import test from "node:test";
import type { AiMessage } from "@agw/api";
import { createConversationRenderModelBuilder } from "@agw/chat-core";
import { liveMessageScope, mergeOlderHistory, mergeRecoveredHistory } from "./recovered-history";

function message(
  role: string,
  messageId: string,
  content: string,
  streamingScopeId = "first",
): AiMessage {
  return { role, messageId, streamingScopeId, contents: [{ type: "TextContent", content }] };
}

test("server history restores the user's input and all messages beyond the detached replay limit", () => {
  const input = message("user", "input", "first question");
  const answers = Array.from({ length: 220 }, (_, n) => message("assistant", String(n), String(n)));
  const tail = answers.slice(-200);
  const replay = {
    ...tail[0],
    streamingScopeId: undefined,
    additionalProperties: { turnId: "first" },
  };
  tail[0] = message(
    "assistant",
    tail[0].messageId!,
    "partial replay",
    liveMessageScope(replay, null),
  );
  assert.deepEqual(mergeRecoveredHistory([input, ...answers], tail, new Set()), [
    input,
    ...answers,
  ]);
});

test("a replayed turn keeps its input when history arrives after its live messages", () => {
  const earlier = message("assistant", "previous", "previous turn", "previous");
  const input = message("user", "input", "question");
  const recorded = message("assistant", "answer", "part");
  const reply = message("assistant", "answer", "part two");
  const next = message("user", "second-input", "next question", "second");
  const history = [earlier, input, recorded];
  assert.deepEqual(mergeRecoveredHistory(history, [reply, next], new Set(["first", "second"])), [
    earlier,
    input,
    reply,
    next,
  ]);
});

for (const [toolName, inputKind] of [
  ["mode_set", "mode-change"],
  ["ask_user_question", "questions"],
] as const) {
  test(`restoring a pending ${toolName} keeps its card after the input and preceding work`, () => {
    const input = message("user", "input", "Proceed");
    const work = message("assistant", "work", "Checking the project");
    const call = (callId: string): AiMessage => ({
      ...message("assistant", callId, ""),
      contents: [
        { type: "FunctionCallContent", content: "{}", additionalProperties: { callId, toolName } },
      ],
    });
    const result: AiMessage = {
      ...message("tool", "result", ""),
      contents: [
        { type: "FunctionResultContent", content: "OK", additionalProperties: { callId: "done" } },
      ],
    };
    const messages = mergeRecoveredHistory(
      [input, call("done"), result, work, call("pending")],
      [input, result, work],
      new Set(["first"]),
    );
    const { items } = createConversationRenderModelBuilder()(messages, {
      collapseToolRuns: true,
      pendingInteractions: [
        {
          kind: "user-input",
          interactionId: "request",
          streamingScopeId: "first",
          source: { callId: "pending", toolName },
          prompt: "Confirm",
          inputKind,
          payload: {},
        },
      ],
    });

    assert.deepEqual(
      items.map((item) => (item.type === "message" ? item.message.source.messageId : item.type)),
      ["input", "tool-accordion", "work", "human-interaction"],
    );
    assert.ok(items[3]?.type === "human-interaction" && items[3].embedded);
  });
}

test("recovery preserves saved positions and inserts live updates between shared messages", () => {
  const input = message("user", "input", "Begin");
  const saved = message("assistant", "saved", "Only in history");
  const partial = message("assistant", "reply", "Part");
  const reply = message("assistant", "reply", "Part two");
  const update = message("system", "update", "Live status");
  const end = message("assistant", "end", "Finished");
  const tail = message("assistant", "tail", "New message");
  const next = message("user", "input", "Continue", "second");

  assert.deepEqual(
    mergeRecoveredHistory(
      [input, saved, partial, end, next],
      [input, reply, update, end, tail],
      new Set(["first"]),
    ),
    [input, saved, reply, update, end, tail, next],
  );
});

test("a page starting mid-turn keeps the earlier live input before history-only messages", () => {
  const input = message("user", "input", "Begin");
  const earlier = message("assistant", "earlier", "Earlier work");
  const saved = message("assistant", "saved", "Only in history");
  const end = message("assistant", "end", "Finished");

  const restored = mergeRecoveredHistory([saved, end], [input, earlier, end], new Set(["first"]));
  assert.deepEqual(restored, [input, earlier, saved, end]);
});

test("loading an older page after recovery keeps overlapping messages in their turn", () => {
  const previous = message("assistant", "reply", "Previous turn", "previous");
  const input = message("user", "input", "Begin");
  const saved = message("assistant", "saved", "Only in history");
  const partial = message("assistant", "reply", "Part");
  const reply = message("assistant", "reply", "Part two");
  const end = message("assistant", "end", "Finished");

  assert.deepEqual(mergeOlderHistory([previous, input, saved, partial], [input, reply, end]), [
    previous,
    input,
    saved,
    reply,
    end,
  ]);
});

test("a partial replay keeps the full saved content and the positions of live-only updates", () => {
  const input = message("user", "input", "Begin");
  const answer = message("assistant", "answer", "Full answer");
  const update = message("system", "update", "Live status");
  const partial = message("assistant", "answer", "answer");

  assert.deepEqual(mergeRecoveredHistory([input, answer], [update, partial], new Set()), [
    input,
    update,
    answer,
  ]);
});

test("restoring a turn leaves interleaved messages and other turns in server order", () => {
  const input = message("user", "input", "Begin");
  const notice = message("system", "notice", "Status", "notification");
  const answer = message("assistant", "answer", "Answer");
  const next = message("user", "input", "Continue", "second");
  const history = [input, notice, answer, next];

  assert.deepEqual(mergeRecoveredHistory(history, [input, answer], new Set(["first"])), history);
});

test("a saved Result outside the page stays after the work it summarizes", () => {
  const turnId = "first";
  const input = {
    ...message("user", "input", "Begin"),
    additionalProperties: { turnId, conversationSequence: 1 },
  };
  const work = { ...message("assistant", "work", "Working"), additionalProperties: { turnId } };
  const result = {
    ...message("assistant", "result", "Finished"),
    additionalProperties: { turnId, type: "result", conversationSequence: 3 },
  };
  const restored = mergeRecoveredHistory(
    [input, { ...work, additionalProperties: { turnId, conversationSequence: 2 } }],
    [input, work],
    new Set([turnId]),
  );
  const { items } = createConversationRenderModelBuilder()(restored, {
    historyTurns: [
      { turnId, input, results: [result], status: "running", hasProcessMessages: true },
    ],
  });
  assert.deepEqual(
    items.map((item) => item.type),
    ["message", "work-summary", "result"],
  );
});
