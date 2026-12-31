import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { ConversationSummary } from "@agw/projects-core";

import { createConversationMetaFormatter } from "./conversation-meta";

test("formatConversationMeta retains the count and falls back for invalid dates", () => {
  const conversation = {
    conversationId: "conversation-1",
    title: "Build notes",
    createTime: "not-a-date",
    updateTime: null,
    messageCount: 4,
  } as ConversationSummary;

  assert.equal(createConversationMetaFormatter()(conversation), "not-a-date · 4 messages");
});

test("formatConversationMeta uses update time when available", () => {
  const conversation = {
    conversationId: "conversation-2",
    title: "Build notes",
    createTime: "2026-12-01T00:00:00Z",
    updateTime: "2026-12-02T00:00:00Z",
    messageCount: 7,
  } as ConversationSummary;

  const formatConversationMeta = createConversationMetaFormatter();
  const updatedDate = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(conversation.updateTime!));
  assert.equal(formatConversationMeta(conversation), `${updatedDate} · 7 messages`);
});
