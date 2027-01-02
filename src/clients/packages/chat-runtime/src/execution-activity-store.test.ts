import assert from "node:assert/strict";
import test from "node:test";

import { ExecutionActivityStore } from "./execution-activity-store.ts";

test("detaching a running project keeps it active and records unread completion", () => {
  const store = new ExecutionActivityStore();
  const key = { serverId: "local", projectId: "project-1", conversationId: "conversation-1" };

  store.attach(key);
  store.turnStarted(key);
  store.detach(key);
  assert.equal(store.getProjectStatus("local", "project-1"), "running");
  assert.equal(store.getActiveCount(), 1);

  store.turnFinished(key, "completed");
  assert.equal(store.getProjectStatus("local", "project-1"), "completed-unread");

  store.attach(key);
  assert.equal(store.getProjectStatus("local", "project-1"), "idle");
});

test("project aggregation prioritizes approval, failure, and running tasks", () => {
  const store = new ExecutionActivityStore();
  const first = { serverId: "local", projectId: "project-1", conversationId: "first" };
  const second = { serverId: "local", projectId: "project-1", conversationId: "second" };

  store.turnStarted(first);
  store.turnStarted(second);
  store.connectionClosed(first, new Error("connection lost"));
  assert.equal(store.getProjectStatus("local", "project-1"), "failed-unread");

  store.waitingForApproval(second);
  assert.equal(store.getProjectStatus("local", "project-1"), "waiting-approval");
});

test("conversation activity keeps separate rows across servers and within one project", () => {
  const store = new ExecutionActivityStore();
  const local = { serverId: "local", projectId: "p", conversationId: "first" };
  const remote = { ...local, serverId: "remote" };
  const second = { ...remote, conversationId: "second" };
  store.attach(local, { visible: true, projectName: "Local project", title: "Local chat" });
  store.attach(remote, { visible: true, projectName: "Remote project", title: "First chat" });
  store.turnStarted(local);
  store.turnStarted(remote);
  store.detach(remote);
  store.waitingForApproval(second);
  store.connectionClosed(local);

  const snapshot = store.getConversations();
  assert.deepEqual(
    snapshot.map(({ key, status }) => [key, status]),
    [
      [local, "detached"],
      [remote, "running"],
      [second, "waiting-approval"],
    ],
  );
  assert.equal(snapshot[1]?.projectName, "Remote project");
  assert.equal(snapshot[1]?.title, "First chat");
  assert.equal(store.getActiveCount(), 3);
  store.turnFinished(remote, "failed");
  assert.equal(store.getActiveCount(), 2);
  assert.equal(store.getConversations()[1]?.status, "failed-unread");
  assert.equal(snapshot[1]?.status, "running");
  store.remove(second);
  assert.equal(store.getConversations().length, 2);
});

test("a hidden mounted chat keeps its unread result until viewed", () => {
  const store = new ExecutionActivityStore();
  const key = { serverId: "server", projectId: "p", conversationId: "chat" };
  store.attach(key, { visible: true, title: "Original" });
  assert.deepEqual(store.getConversations(), []);
  store.turnStarted(key);
  const beforeRename = store.getSnapshot();
  store.attach(key, { visible: false, title: "Renamed" });
  assert.ok(store.getSnapshot() > beforeRename);
  store.turnFinished(key, "completed");
  store.attach(key, { visible: false });
  assert.equal(store.getConversations()[0]?.title, "Renamed");
  assert.equal(store.getConversations()[0]?.status, "completed-unread");
  assert.equal(store.getActiveCount(), 0);
  store.attach(key);
  assert.deepEqual(store.getConversations(), []);
});

test("a new conversation keeps a short first-line title if the user switches servers immediately", () => {
  const store = new ExecutionActivityStore();
  const key = { serverId: "remote", projectId: "p", conversationId: "new" };
  store.attach(key, { visible: true, projectName: "maf-sdk" });
  store.turnStarted(key, "  What is one plus one?\nShow your work.");
  store.detach(key);
  assert.equal(store.getConversations()[0]?.title, "What is one plus one?");
  store.attach(key, { visible: true, title: "Addition" });
  store.turnStarted(key, "Different input");
  assert.equal(store.getConversations()[0]?.title, "Addition");
});
