import assert from "node:assert/strict";
import test, { afterEach, before } from "node:test";

import type { ExecutionSessionKey } from "@agw/chat-runtime";

let environment: Awaited<ReturnType<typeof import("@agw/test-harness").setupDomEnvironment>>;
let menu: typeof import("./background-conversations");
let runtime: typeof import("@agw/chat-runtime");

before(async () => {
  const { setupDomEnvironment } = await import("@agw/test-harness");
  environment = await setupDomEnvironment();
  Object.defineProperty(globalThis, "DOMRect", {
    configurable: true,
    value: environment.window.DOMRect,
  });
  menu = await import("./background-conversations");
  runtime = await import("@agw/chat-runtime");
});
afterEach(() => environment.cleanup());

const profiles = [
  { id: "local", name: "Local" },
  { id: "remote", name: "sl.agw-ai" },
];
const remote = { serverId: "remote", projectId: "p", conversationId: "first" };

async function renderMenu(store: InstanceType<typeof runtime.ExecutionActivityStore>) {
  const { createElement: h } = environment.React;
  const opened: ExecutionSessionKey[] = [];
  const content = () =>
    h(menu.BackgroundConversations, {
      activeCount: store.getActiveCount(),
      conversations: store.getConversations(),
      serverId: "local",
      profiles,
      onOpen: (key) => opened.push(key),
    });
  const result = environment.render(content());
  const trigger = environment.screen.getByRole("button", { name: /Conversations/ });
  await environment.act(async () => {
    environment.clickWithPointer(trigger, 1);
  });
  const refresh = async () => {
    await environment.act(async () => {
      result.rerender(content());
    });
  };
  return { opened, trigger, refresh };
}

test("Local shows both remote conversations without any local activity", async () => {
  const store = new runtime.ExecutionActivityStore();
  const second = { ...remote, conversationId: "second" };
  store.attach(remote, { visible: false, title: "1+1=?", projectName: "maf-sdk" });
  store.turnStarted(remote);
  store.attach(second, { visible: false, title: "Check dependencies", projectName: "maf-sdk" });
  store.waitingForApproval(second);
  const { opened, trigger } = await renderMenu(store);
  const { screen, fireEvent, act } = environment;
  await screen.findByText("sl.agw-ai");
  assert.equal(trigger.querySelector(".agw-task-count")?.textContent, "2");
  assert.equal(screen.queryByText("Local"), null);
  assert.equal(screen.queryByText("No background conversations"), null);
  assert.equal(screen.getAllByRole("menuitem").length, store.getActiveCount());
  assert.equal(screen.getAllByText("maf-sdk").length, 2);
  assert.ok(screen.getByText("Running"));
  assert.ok(screen.getByText("Waiting for approval"));
  await act(async () => {
    fireEvent.click(screen.getByText("Check dependencies"));
  });
  assert.deepEqual(opened, [second]);
});

test("the current server comes first and unread results retain their server until read", async () => {
  const store = new runtime.ExecutionActivityStore();
  const local = { ...remote, serverId: "local" };
  store.attach(remote, { visible: false, title: "Remote task", projectName: "maf-sdk" });
  store.turnStarted(remote);
  store.attach(local, { visible: true, title: "Local task", projectName: "agw" });
  store.turnStarted(local);
  const { refresh, trigger } = await renderMenu(store);
  const { screen } = environment;
  await screen.findByText("Current");
  assert.match(screen.getAllByRole("menuitem")[0]!.textContent!, /Local task/);
  store.turnFinished(remote, "failed");
  store.turnFinished(local, "completed");
  await refresh();
  assert.equal(store.getActiveCount(), 0);
  assert.equal(trigger.querySelector(".agw-task-count"), null);
  assert.ok(screen.getByText("Unread"));
  assert.ok(screen.getByText("sl.agw-ai · maf-sdk"));
  assert.ok(screen.getByText("Failed"));
  store.attach(remote);
  await refresh();
  assert.ok(screen.getByText("No background conversations"));
});
