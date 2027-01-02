import assert from "node:assert/strict";
import test from "node:test";

import { normalizeProjectTabs } from "@agw/projects";
import {
  buildConversationHref,
  buildSettingsHref,
  getDesktopChatReturnHref,
  getLinkedConversationId,
} from "./app-shell-routing.ts";

test("a conversation link waits for the authenticated server and the matching project", () => {
  const key = { serverId: "remote & 1", projectId: "p", conversationId: "chat/123" };
  const url = new URL(buildConversationHref(key), "https://desktop.agw.local");
  const query = url.searchParams;
  assert.equal(url.pathname, "/desktop/chat/");
  assert.deepEqual(Object.fromEntries(query), key);
  assert.equal(getLinkedConversationId(query, null, "ready"), null);
  assert.equal(getLinkedConversationId(query, { ...key, serverId: "local" }, "ready"), null);
  assert.equal(getLinkedConversationId(query, { ...key, projectId: "other" }, "ready"), null);
  assert.equal(getLinkedConversationId(query, key, "loading"), null);
  assert.equal(getLinkedConversationId(query, key, "authentication-required"), null);
  assert.equal(getLinkedConversationId(query, key, "unreachable"), null);
  assert.equal(getLinkedConversationId(query, key, "ready"), key.conversationId);
  const tabs = normalizeProjectTabs([], [key.projectId], query.get("projectId"));
  assert.ok(tabs.includes(key.projectId));
});

test("existing chat links can still open a conversation in the current project", () => {
  const scope = { serverId: "local", projectId: "p" };
  const query = new URLSearchParams({ conversationId: "chat" });
  assert.equal(getLinkedConversationId(query, scope, "ready"), "chat");
});

test("Desktop Settings preserves the selected Chat project", () => {
  const chatHref = "/desktop/chat/?projectId=project-2&conversationId=conversation-3";

  assert.equal(
    buildSettingsHref("/dashboard/", chatHref),
    "/dashboard/?returnTo=%2Fdesktop%2Fchat%2F%3FprojectId%3Dproject-2",
  );
  assert.equal(
    buildSettingsHref("/settings/#window", chatHref),
    "/settings/?returnTo=%2Fdesktop%2Fchat%2F%3FprojectId%3Dproject-2#window",
  );
});

test("Desktop Settings accepts only the dedicated Chat route as a return target", () => {
  assert.equal(
    getDesktopChatReturnHref("/desktop/chat/?projectId=project-2&conversationId=conversation-3"),
    "/desktop/chat/?projectId=project-2",
  );
  assert.equal(getDesktopChatReturnHref("https://example.com/desktop/chat/"), "/desktop/chat/");
  assert.equal(getDesktopChatReturnHref("/projects/"), "/desktop/chat/");
  assert.equal(getDesktopChatReturnHref(null), "/desktop/chat/");
});
