import { test } from "node:test";
import assert from "node:assert/strict";
import { createBearerApiClient } from "@agw/api";
import { ChatHttpClient, ExecutionSessionManager } from "@agw/chat-runtime";
import { createSubmission } from "./managed-session";
import { NativeConversation, mergeRecentPage } from "./native-conversation";

test("refreshing recent messages preserves already loaded pages and newer live content", () => {
  const row = (messageId: string, value = messageId) => ({
    messageId,
    role: "assistant",
    streamingScopeId: "active",
    contents: [{ type: "TextContent", content: value }],
  });
  const result = mergeRecentPage(
    [row("first"), row("second"), row("third", "live")],
    [row("second"), row("third", "partial"), row("fourth")],
    "active",
  );
  assert.deepEqual(
    result.map((m) => m.contents[0].content),
    ["first", "second", "live", "fourth"],
  );
});

function createWorkspace() {
  const identity = () => ({ baseUrl: "https://localhost", token: "unit-test" });
  const client = new ChatHttpClient({
    api: createBearerApiClient(identity()),
    identity,
    execution: identity,
  });
  const manager = new ExecutionSessionManager((handlers, key) =>
    client.createExecutionSession(key, handlers),
  );
  return (project: string, id: string | null = null) =>
    new NativeConversation(
      "local",
      project,
      id,
      manager,
      client,
      () => {},
      () => {},
      () => {},
    );
}

test("new conversations isolate unsent text and comments before acceptance", () => {
  const open = createWorkspace();
  const a = open("one");
  const b = open("one");
  const c = open("two");
  a.draft.text = "Check the original row";
  a.draft.comments.push({
    id: "cc",
    side: "original",
    lineNumber: 41,
    filePath: "notes.md",
    content: "review",
  });
  assert.notEqual(a.key.conversationId, b.key.conversationId);
  assert.equal(a.saved, false);
  assert.equal(b.draft.text, "");
  assert.deepEqual(c.draft.comments, []);
  const submission = createSubmission({
    conversationId: a.key.conversationId,
    target: { type: "agent", id: "a", label: "A" },
    text: a.draft.text,
    comments: a.draft.comments,
    attachments: [],
    mode: "queue",
  });
  a.draft.comments[0].content = "later edit";
  a.draft.comments.length = 0;
  const message = submission.createMessage("Updated input", "input-1");
  assert.equal(message.messageId, "input-1");
  assert.match(String(message.contents[0].content), /^Updated input/);
  assert.match(String(message.contents[0].content), /before_change/);
  assert.match(String(message.contents[0].content), /"lineNumber": 41/);
  assert.equal(submission.fileComments[0].content, "review");
  assert.equal(b.queue.items.length, 0);
});

test("recovery uses persisted target and mode and preserves a partial history cursor", () => {
  const conversation = createWorkspace()("project", "existing");
  assert.equal(conversation.hydrated, false);
  conversation.hydrate(
    {
      conversationId: "existing",
      projectId: "project",
      contextId: "context",
      title: "Existing",
      kind: "chat",
      executionCount: 2,
      messageCount: 80,
      createTime: "2027-01-01T00:00:00Z",
      extensionId: null,
      openToExtensions: false,
      resumeState: { targetType: "agentflow", targetId: "workflow", agentMode: "plan" },
    },
    { items: [], turns: [], hasMore: true, nextCursor: "older" },
  );
  assert.equal(conversation.hydrated, true);
  assert.equal(conversation.target, "agentflow:workflow");
  assert.equal(conversation.mode, "plan");
  assert.equal(conversation.hasOlder, true);
});
