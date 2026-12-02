import assert from "node:assert/strict";
import test from "node:test";
import { setupDomEnvironment } from "@agw/test-harness";
import type { AiMessage } from "@agw/api";
import { createUserMessage } from "@agw/chat-core";
import {
  ExecutionSessionManager,
  type ExecutionHubHandlers,
  type ExecutionRequest,
  type ExecutionSubmission,
  type ManagedExecutionHandle,
} from "@agw/chat-runtime";

const { React, act, fireEvent, render, screen } = await setupDomEnvironment();
const { ChatInputQueue } = await import("./chat-input-queue.tsx");
const { UserInput } = await import("./user-input.tsx");

const key = { serverId: "local", projectId: "project-1", conversationId: "conversation-1" };

function submission(text: string, fileCommentCount = 0, imageCount = 0): ExecutionSubmission {
  const attachments = Array.from({ length: imageCount }, (_, index) => ({
    id: `image-${index}`,
    name: `image-${index}.png`,
    mediaType: "image/png" as const,
    size: 1,
    dataUrl: "data:image/png;base64,AA==",
  }));
  return {
    target: { agentId: "agent-1", agentType: 0 },
    text,
    attachments,
    fileCommentCount,
    createMessage: (value, messageId) => ({ ...createUserMessage(value, attachments), messageId }),
  };
}

/**
 * 用真实的会话管理器队列渲染列表：组件回调直接操作队列，队列变化后重新渲染。
 * Renders the list over a real session manager queue: component callbacks act on the queue, and each change re-renders.
 */
async function renderQueue(withComposer = false) {
  let handlers!: ExecutionHubHandlers;
  let active = false;
  const executed: ExecutionRequest[] = [];
  const manager = new ExecutionSessionManager((value) => {
    handlers = value;
    return {
      configure: async () => ({ restoredDurableExecution: false }),
      hasRunningTurn: () => active,
      execute: async (request: ExecutionRequest) => {
        executed.push(request);
        active = true;
      },
      steer: async () => undefined,
      listAgentflowCheckpoints: async () => [],
      resumeCheckpoint: async () => "turn-resumed",
      setMode: async () => undefined,
      setNodeMode: async () => undefined,
      setPermissionMode: async () => undefined,
      setNodePermissionMode: async () => undefined,
      interrupt: async () => undefined,
      interruptAndWait: async () => undefined,
      submitHumanResponse: async () => undefined,
      retryConnection: async () => undefined,
      dispose: async () => undefined,
    };
  });
  const handle: ManagedExecutionHandle = manager.attach(key, { onMessage: () => undefined });
  await handle.configure({ projectId: key.projectId, conversationId: key.conversationId });

  function Harness() {
    React.useSyncExternalStore(manager.subscribeQueue, manager.getQueueVersion);
    const queue = React.createElement(ChatInputQueue, {
      queue: handle.getQueue(),
      onEditStart: (itemId: string) => {
        handle.setEditingQueuedItem(itemId);
        return true;
      },
      onEditCancel: () => handle.setEditingQueuedItem(null),
      onEditSave: (itemId: string, text: string) => {
        try {
          handle.updateQueuedItem(itemId, text);
          return true;
        } catch {
          return false;
        }
      },
      onRemove: (itemId: string) => handle.removeQueuedItem(itemId),
      onResume: () => handle.resumeQueue(),
    });
    return withComposer
      ? React.createElement(
          UserInput,
          { expandOverlay: true },
          React.createElement(UserInput.Queue, { children: queue }),
        )
      : queue;
  }
  render(React.createElement(Harness));
  const finish = (status: "completed" | "failed") =>
    act(() => {
      const request = executed.at(-1)!;
      active = false;
      handlers.onMessage({
        messageId: `finished-${request.turnId}`,
        role: "system",
        contents: [],
        additionalProperties: {
          type: "agw-turn-finished",
          status,
          conversationId: key.conversationId,
          turnId: request.turnId,
        },
      });
    });
  const text = (request: ExecutionRequest | undefined) =>
    request?.input.contents.find((content) => content.type === "TextContent")?.content;
  const emit = (message: AiMessage) => act(() => handlers.onMessage(message));
  return { handle, executed, finish, text, emit };
}

test("the queue lists entries in order with their attachments", async () => {
  const { handle } = await renderQueue();

  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("first queued", 2, 1));
    handle.submit(submission("", 1));
  });

  const rows = screen.getAllByRole("listitem");
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.textContent ?? "", /first queued/);
  assert.match(rows[0]!.textContent ?? "", /1 image/);
  assert.match(rows[0]!.textContent ?? "", /2 code comments/);
  assert.match(rows[1]!.textContent ?? "", /Code comments only/);
});

test("an inline edit keeps order and is sent after the running turn completes", async () => {
  const { handle, executed, finish, text } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("draft"));
    handle.submit(submission("after"));
  });

  fireEvent.click(screen.getByRole("button", { name: "Edit queued message 1" }));
  const editor = screen.getByRole("textbox", { name: "Edit queued message" });
  fireEvent.change(editor, { target: { value: "edited" } });
  // 队首正在编辑时，当前 Turn 完成也不发送。While the head is edited, a completed turn sends nothing.
  await finish("completed");
  assert.equal(executed.length, 1);
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });

  assert.deepEqual(executed.map(text), ["running", "edited"]);
  assert.equal(screen.getAllByRole("listitem").length, 1);
  assert.match(screen.getByRole("listitem").textContent ?? "", /after/);
});

test("saving blank text keeps the editor open and cancel restores the entry", async () => {
  const { handle } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("keep"));
  });

  fireEvent.click(screen.getByRole("button", { name: "Edit queued message 1" }));
  const editor = screen.getByRole("textbox", { name: "Edit queued message" });
  fireEvent.change(editor, { target: { value: "   " } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  assert.ok(screen.getByRole("textbox", { name: "Edit queued message" }));

  fireEvent.keyDown(editor, { key: "Escape" });
  assert.equal(screen.queryByRole("textbox", { name: "Edit queued message" }), null);
  assert.match(screen.getByRole("listitem").textContent ?? "", /keep/);
});

test("expanding and collapsing preserve an unsaved queue edit before sending it", async () => {
  const { handle, executed, finish, text } = await renderQueue(true);
  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("original"));
  });
  fireEvent.click(screen.getByRole("button", { name: "Edit queued message 1" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit queued message" }), {
    target: { value: "edited queue draft" },
  });

  for (const name of ["Expand input", "Collapse input"]) {
    fireEvent.click(screen.getByRole("button", { name }));
    assert.equal(
      (screen.getByRole("textbox", { name: "Edit queued message" }) as HTMLTextAreaElement).value,
      "edited queue draft",
    );
  }

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await finish("completed");
  });
  assert.deepEqual(executed.map(text), ["running", "edited queue draft"]);
});

test("removing an entry drops it from the list", async () => {
  const { handle } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("remove me"));
    handle.submit(submission("keep me"));
  });

  fireEvent.click(screen.getByRole("button", { name: "Remove queued message 1" }));

  const rows = screen.getAllByRole("listitem");
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.textContent ?? "", /keep me/);
});

test("a failed turn pauses the queue until Continue queue is pressed", async () => {
  const { handle, executed, finish, text } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
    handle.submit(submission("next"));
  });

  await finish("failed");
  assert.match(screen.getByRole("status").textContent ?? "", /failed/);
  assert.equal(executed.length, 1);
  fireEvent.click(screen.getByRole("button", { name: /Continue queue/ }));

  assert.deepEqual(executed.map(text), ["running", "next"]);
  assert.equal(screen.queryByRole("status"), null);
  assert.equal(screen.queryAllByRole("listitem").length, 0);
});

function steerControl(
  type: "steer-delivered" | "steer-returned",
  turnId: string,
  steerId: string,
): AiMessage {
  return {
    messageId: `${type}-${steerId}`,
    role: "system",
    contents: [{ type: "TextContent", content: "" }],
    additionalProperties: { type, turnId, steerId, conversationId: key.conversationId },
  };
}

test("a Steer waits in a Steering section above the queue without edit or remove actions", async () => {
  const { handle, executed } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
  });
  await act(async () => {
    handle.submit(submission("use the other file", 1, 2), "steer", {
      executionId: "execution-1",
      nodeName: "Writer",
      nodePath: "writer",
    });
    handle.submit(submission("queued after"));
  });

  const steering = screen.getByRole("region", { name: "Steering messages" });
  const steerRows = Array.from(steering.querySelectorAll("li"));
  assert.equal(steerRows.length, 1);
  assert.match(steerRows[0]!.textContent ?? "", /use the other file/);
  assert.match(steerRows[0]!.textContent ?? "", /→ Writer/);
  assert.match(steerRows[0]!.textContent ?? "", /2 images/);
  assert.match(steerRows[0]!.textContent ?? "", /1 code comment/);
  assert.match(steerRows[0]!.textContent ?? "", /Waiting for delivery/);
  assert.equal(steering.querySelectorAll("button").length, 0);
  // The queue section keeps its own list and actions.
  assert.ok(screen.getByRole("button", { name: "Edit queued message 1" }));
  assert.ok(screen.getByRole("button", { name: "Remove queued message 1" }));
  assert.equal(
    steering.compareDocumentPosition(screen.getByLabelText("Queued message 1")) &
      window.Node.DOCUMENT_POSITION_FOLLOWING,
    window.Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.equal(executed.length, 1);
});

test("a delivered Steer disappears from the Steering section", async () => {
  const { handle, executed, emit } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
  });
  await act(async () => {
    handle.submit(submission("use the other file"), "steer");
  });
  const steerId = handle.getQueue().steers[0]!.id;

  await emit(steerControl("steer-delivered", executed[0]!.turnId!, steerId));

  assert.equal(screen.queryByRole("region", { name: "Steering messages" }), null);
  assert.equal(screen.queryAllByRole("listitem").length, 0);
});

test("a returned Steer moves to the queue head with a notice that it was not delivered", async () => {
  const { handle, executed, emit } = await renderQueue();
  await act(async () => {
    handle.submit(submission("running"));
  });
  await act(async () => {
    handle.submit(submission("queued before"));
    handle.submit(submission("use the other file"), "steer");
  });
  const steerId = handle.getQueue().steers[0]!.id;

  await emit(steerControl("steer-returned", executed[0]!.turnId!, steerId));

  assert.equal(screen.queryByRole("region", { name: "Steering messages" }), null);
  const rows = screen.getAllByRole("listitem");
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.textContent ?? "", /use the other file/);
  assert.match(rows[0]!.textContent ?? "", /Not delivered, added to the queue/);
  assert.match(rows[1]!.textContent ?? "", /queued before/);
  assert.doesNotMatch(rows[1]!.textContent ?? "", /Not delivered/);
});
