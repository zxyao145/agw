import assert from "node:assert/strict";
import test from "node:test";

import type { AiMessage } from "@agw/api";
import { createUserMessage, EMPTY_AGENTFLOW_NODE_RUN_STATE } from "@agw/chat-core";
import {
  getTurnFinishedStatus,
  type ChatEvent,
  type ExecutionStatusEvent,
} from "@agw/execution-core";
import { replaceExecutionHub } from "@agw/test-harness";
import { chatHttpClient } from "./chat-http-client";
import type { ExecutionHubHandlers, ExecutionReconnectState } from "./execution-hub";
import type { ExecutionSubmission } from "./execution-queue";
import {
  configureExecutionRuntime,
  ExecutionSession,
  ExecutionStartRejectedError,
  getExecutionRuntime,
  type ExecutionRequest,
  type ExecutionSetting,
  type ExecutionSteerRequest,
} from "./execution-session";
import { ExecutionSessionManager } from "./execution-session-manager";

const sessionKey = {
  serverId: "server-a",
  projectId: "project-1",
  conversationId: "conversation-1",
};

test("retiring a server removes only its sessions across projects", async () => {
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(handlers, { ...getExecutionRuntime(), baseUrl: "http://127.0.0.1" }),
  );
  const otherProject = { ...sessionKey, projectId: "project-2" };
  const otherServer = { ...sessionKey, serverId: "server-b" };
  for (const key of [sessionKey, otherProject, otherServer]) {
    manager.attach(key, { onMessage: () => undefined });
  }
  await manager.discardServer(sessionKey.serverId);
  assert.equal(manager.has(sessionKey), false);
  assert.equal(manager.has(otherProject), false);
  assert.equal(manager.has(otherServer), true);
  await manager.discardServer(otherServer.serverId);
});

function createSubmission(
  text: string,
  options: {
    attachments?: ExecutionSubmission["attachments"];
    fileCommentCount?: number;
    target?: ExecutionSubmission["target"];
  } = {},
): ExecutionSubmission {
  return {
    target: options.target ?? { agentId: "agent-1", agentType: 0 },
    text,
    attachments: options.attachments ?? [],
    fileCommentCount: options.fileCommentCount ?? 0,
    createMessage: (value, messageId) => ({
      ...createUserMessage(value, options.attachments ?? []),
      messageId,
    }),
  };
}

/** 创建满足会话管理器测试所需的最小执行客户端。 */
function createExecutionClient() {
  return {
    configure: async () => ({ restoredDurableExecution: false }),
    hasRunningTurn: () => false,
    execute: async () => undefined,
    steer: async () => undefined,
    listAgentflowCheckpoints: async () => [],
    resumeCheckpoint: async () => "turn-resumed",
    setMode: async () => undefined,
    setPermissionMode: async () => undefined,
    setNodePermissionMode: async () => undefined,
    interrupt: async () => undefined,
    interruptAndWait: async () => undefined,
    submitHumanResponse: async () => undefined,
    retryConnection: async () => undefined,
    dispose: async () => undefined,
  };
}

function createQuestionInteraction(interactionId = "interaction-1"): AiMessage {
  return {
    messageId: `message-${interactionId}`,
    role: "system",
    author: "$agw",
    contents: [{ type: "TextContent", content: "Choose before continuing." }],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        interactionId,
        inputKind: "questions",
        source: { toolName: "ask_user_question", callId: "call-1" },
        prompt: "Choose before continuing.",
        payload: {
          questions: [
            {
              question: "What should happen next?",
              header: "Next step",
              multiSelect: false,
              options: [
                { label: "Continue", description: "Keep running the workflow." },
                { label: "Stop", description: "Stop the workflow." },
              ],
            },
          ],
        },
      },
    },
  };
}

function createGateInteraction(interactionId: string): AiMessage {
  return {
    messageId: `message-${interactionId}`,
    role: "system",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "workflow-gate",
        interactionId,
        prompt: "Continue?",
        choices: [{ choiceId: "continue", label: "Continue" }],
        allowResponseText: false,
        source: { nodeId: `node-${interactionId}`, nodePath: `node-${interactionId}` },
      },
    },
  };
}

for (const detachedDuringPublication of [false, true]) {
  test(`parallel gates survive detach and replay once (published detached: ${detachedDuringPublication})`, async () => {
    let handlers!: ExecutionHubHandlers;
    const manager = new ExecutionSessionManager((value) => {
      handlers = value;
      return createExecutionClient();
    });
    const handle = manager.attach(sessionKey, { onMessage: () => undefined });
    if (detachedDuringPublication) handle.detach();
    const first = createGateInteraction("first");
    const second = createGateInteraction("second");
    handlers.onMessage(first);
    handlers.onMessage(second);
    handlers.onMessage(first);
    handle.detach();

    const replayed: AiMessage[] = [];
    manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
    await Promise.resolve();

    assert.deepEqual(replayed, [first, second]);
  });
}

test("completing the visible parallel gate surfaces and retains the other gate", async () => {
  let handlers!: ExecutionHubHandlers;
  const manager = new ExecutionSessionManager((value) => {
    handlers = value;
    return createExecutionClient();
  });
  const visible: AiMessage[] = [];
  const handle = manager.attach(sessionKey, { onMessage: (message) => visible.push(message) });
  const first = createGateInteraction("first");
  const second = createGateInteraction("second");
  handlers.onMessage(first);
  handlers.onMessage(second);
  visible.length = 0;

  await handle.submitHumanResponse({
    response: {
      kind: "workflow-gate",
      interactionId: "second",
      approved: true,
      choiceId: "continue",
    },
  });

  assert.deepEqual(visible, [first]);
  assert.equal(handle.getStatus(), "waiting-approval");
  handle.detach();
  const replayed: AiMessage[] = [];
  const reattached = manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();
  assert.deepEqual(replayed, [first]);
  await reattached.submitHumanResponse({
    response: {
      kind: "workflow-gate",
      interactionId: "first",
      approved: true,
      choiceId: "continue",
    },
  });
  reattached.detach();
  const afterCompletion: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => afterCompletion.push(message) });
  await Promise.resolve();
  assert.deepEqual(afterCompletion, []);
});

test("a terminal message invalidates parallel gates already scheduled for replay", async () => {
  let handlers!: ExecutionHubHandlers;
  const manager = new ExecutionSessionManager((value) => {
    handlers = value;
    return createExecutionClient();
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  handlers.onMessage(createGateInteraction("first"));
  handlers.onMessage(createGateInteraction("second"));
  handle.detach();
  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  const terminal = createTurnFinishedMessage();
  handlers.onMessage(terminal);
  await Promise.resolve();
  assert.deepEqual(replayed, [terminal]);
});

test("submission completion does not clear the next queued interaction during replay", async () => {
  let handlers!: ExecutionHubHandlers;
  let finish!: () => void;
  const manager = new ExecutionSessionManager((value) => {
    handlers = value;
    return {
      ...createExecutionClient(),
      submitHumanResponse: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    };
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  handlers.onMessage(createQuestionInteraction("first"));
  const submitting = handle.submitHumanResponse({
    response: { kind: "user-input", interactionId: "first", cancelled: true },
  });
  const next = createQuestionInteraction("second");
  handlers.onMessage(next);
  finish();
  await submitting;
  handle.detach();
  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();
  assert.deepEqual(replayed, [next]);
});

function createTurnFinishedMessage(): AiMessage {
  return {
    messageId: "turn-finished-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: { type: "agw-turn-finished", status: "completed" },
  };
}

const runningNodeStatus = {
  type: "agentflow-node-status",
  nodeId: "a",
  status: "running",
} as const;

function attachNodeRun() {
  let clientHandlers!: ExecutionHubHandlers;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const handle = manager.attach(sessionKey, { onMessage() {} });
  return { manager, handle, clientHandlers };
}

function startNodeRun(clientHandlers: ExecutionHubHandlers): void {
  clientHandlers.onMessage({
    messageId: "flow-turn-start",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "agw-turn-start",
      turnId: "flow-turn",
      agentId: "flow",
      agentType: "agentflow",
      agentflowRevision: 3,
    },
  });
}

test("node run state keeps updating while no Chat is attached", () => {
  const { manager, handle, clientHandlers } = attachNodeRun();
  startNodeRun(clientHandlers);
  handle.detach();
  const versions: number[] = [];
  const unsubscribe = manager.subscribeAgentflowNodeRuns(() => {
    versions.push(manager.getAgentflowNodeRunVersion());
  });
  const version = manager.getAgentflowNodeRunVersion();
  clientHandlers.onStatus?.(runningNodeStatus);

  const run = manager.getAgentflowNodeRun(sessionKey);
  assert.equal(run.agentflowRevision, 3);
  assert.deepEqual(run.statusByNodeId, { a: "running" });
  assert.deepEqual(versions, [version + 1]);
  unsubscribe();
});

test("streaming deltas do not bump the node run version", () => {
  const { manager, clientHandlers } = attachNodeRun();
  startNodeRun(clientHandlers);
  const version = manager.getAgentflowNodeRunVersion();

  for (let index = 0; index < 250; index++) {
    clientHandlers.onMessage({
      messageId: "assistant",
      role: "assistant",
      contents: [{ type: "TextContent", content: String(index) }],
    });
  }

  assert.equal(manager.getAgentflowNodeRunVersion(), version);
});

for (const [event, description] of [
  ["onReconnected", "a reconnect without a running turn"],
  ["onClose", "a connection close"],
] as const) {
  test(`${description} finishes the node run`, () => {
    const { manager, clientHandlers } = attachNodeRun();
    startNodeRun(clientHandlers);
    clientHandlers.onStatus?.(runningNodeStatus);

    clientHandlers[event]?.();

    const run = manager.getAgentflowNodeRun(sessionKey);
    assert.equal(run.turnActive, false);
    assert.deepEqual(run.statusByNodeId, {});
  });
}

test("a snapshot status sets the turn when no turn start was seen", () => {
  const { manager, clientHandlers } = attachNodeRun();
  clientHandlers.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "flow-turn",
    agentflowId: "flow",
    agentflowRevision: 3,
    statuses: [runningNodeStatus],
  });

  const run = manager.getAgentflowNodeRun(sessionKey);
  assert.equal(run.turnId, "flow-turn");
  assert.equal(run.agentflowId, "flow");
  assert.equal(run.agentflowRevision, 3);
  assert.equal(run.turnActive, true);
  assert.deepEqual(run.statusByNodeId, { a: "running" });
});

test("an active Turn retains only the latest cumulative node snapshot", async () => {
  const { manager, clientHandlers } = attachNodeRun();
  let turnId = "";
  const handle = manager.attach(sessionKey, {
    onMessage() {},
    onSubmissionStarted: ({ item }) => {
      turnId = item.turnId;
    },
  });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  assert.equal(handle.submit(createSubmission("run")), "started");
  assert.ok(turnId);

  const prior: ExecutionStatusEvent = {
    type: "agentflow-node-snapshot",
    turnId,
    agentflowId: "flow",
    agentflowRevision: 3,
    statuses: [runningNodeStatus],
  };
  const live: ExecutionStatusEvent = {
    type: "mode-change-failed",
    agentId: "agent",
    mode: "review",
    message: null,
  };
  const latest: ExecutionStatusEvent = {
    ...prior,
    statuses: [runningNodeStatus, { ...runningNodeStatus, status: "completed" }],
  };
  clientHandlers.onStatus?.(prior);
  clientHandlers.onStatus?.(live);
  clientHandlers.onStatus?.(latest);
  clientHandlers.onStatus?.(latest);

  assert.deepEqual(handle.getActiveTurnSnapshot()?.statuses, [live, latest]);
});

test("discard removes the node run state", async () => {
  const { manager, clientHandlers } = attachNodeRun();
  startNodeRun(clientHandlers);
  const version = manager.getAgentflowNodeRunVersion();

  await manager.discard(sessionKey);

  assert.equal(manager.getAgentflowNodeRun(sessionKey), EMPTY_AGENTFLOW_NODE_RUN_STATE);
  assert.equal(manager.getAgentflowNodeRunVersion(), version + 1);
});

test("manager marks a restored durable execution active", async () => {
  const manager = new ExecutionSessionManager(() => ({
    ...createExecutionClient(),
    configure: async () => ({ restoredDurableExecution: true }),
    hasRunningTurn: () => true,
  }));
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });

  const result = await handle.configure({
    projectId: "project-1",
    conversationId: "conversation-1",
  });

  assert.deepEqual(result, { restoredDurableExecution: true });
  assert.equal(handle.getStatus(), "running");
});

test("manager creates independent clients for different conversation execution keys", () => {
  let createdClientCount = 0;
  const manager = new ExecutionSessionManager(() => {
    createdClientCount += 1;
    return createExecutionClient();
  });
  const otherSessionKey = { ...sessionKey, conversationId: "conversation-2" };
  const first = manager.attach(sessionKey, { onMessage: () => undefined });
  const second = manager.attach(otherSessionKey, { onMessage: () => undefined });

  assert.equal(createdClientCount, 2);
  assert.equal(first.matchesKey(sessionKey), true);
  assert.equal(first.matchesKey(otherSessionKey), false);
  assert.equal(second.matchesKey(otherSessionKey), true);
});

test("manager restores the complete active turn instead of replaying capped deltas", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  let userMessageId = "";
  let turnId = "";
  const first = manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSubmissionStarted: (event) => {
      userMessageId = event.message.messageId;
      turnId = event.item.turnId;
    },
  });

  await first.configure({ projectId: "project-1", conversationId: "conversation-1" });
  assert.equal(first.submit(createSubmission("run")), "started");
  assert.notEqual(turnId, userMessageId);
  clientHandlers?.onTurnRestoring?.(turnId);
  clientHandlers?.onMessage({
    messageId: "turn-start-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: "agw-turn-start",
      turnId,
      streamingScopeId: turnId,
      agentId: "agent-1",
      agentType: "agent",
    },
  });

  const deltas = Array.from({ length: 250 }, (_, index) => String(index % 10));
  for (const content of deltas) {
    clientHandlers?.onMessage({
      messageId: "assistant-1",
      role: "assistant",
      author: "general-agent",
      contents: [{ type: "TextContent", content }],
      additionalProperties: { turnId },
    });
  }
  const interaction = createQuestionInteraction("active-interaction");
  clientHandlers?.onMessage(interaction);
  const waiting: ExecutionStatusEvent = {
    type: "agentflow-node-status",
    nodeId: "gate",
    status: "waiting",
    interactionId: "active-interaction",
  };
  clientHandlers?.onStatus?.(waiting);

  first.detach();
  const replayed: AiMessage[] = [];
  const second = manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [interaction]);
  const snapshot = second.getActiveTurnSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.streamingScopeId, turnId);
  assert.deepEqual(snapshot.statuses, [waiting]);
  assert.equal(
    snapshot.messages.some((message) => message.additionalProperties?.type === waiting.type),
    false,
  );
  assert.equal(snapshot.messages[0]?.role, "user");
  assert.equal(snapshot.messages[0]?.messageId, userMessageId);
  assert.equal(snapshot.messages[0]?.additionalProperties?.turnId, turnId);
  assert.deepEqual(
    snapshot.messages.map((message) => message.streamingScopeId),
    snapshot.messages.map(() => turnId),
  );
  assert.equal(
    snapshot.messages.find((message) => message.messageId === "assistant-1")?.contents[0]?.content,
    deltas.join(""),
  );

  clientHandlers?.onMessage({
    messageId: "turn-finished-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: { type: "agw-turn-finished", status: "completed", turnId },
  });
  assert.equal(second.getActiveTurnSnapshot(), null);
});

test("manager preserves active recovery state when durable subscribe temporarily fails", async () => {
  const failedState: ExecutionReconnectState = {
    status: "failed",
    retryAttempt: 7,
    retryDelayMs: 0,
  };
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return {
      ...createExecutionClient(),
      configure: async () => {
        clientHandlers?.onReconnectFailed?.(failedState);
        throw new Error("temporary subscribe failure");
      },
      hasRunningTurn: () => true,
    };
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });

  await assert.rejects(
    handle.configure({ projectId: "project-1", conversationId: "conversation-1" }),
    /temporary subscribe failure/,
  );

  assert.equal(handle.getStatus(), "running");
  assert.equal(handle.getReconnectState(), failedState);
});

test("manager preserves reconnect state while a conversation is detached", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const receivedStates: ExecutionReconnectState[] = [];
  const firstHandle = manager.attach(sessionKey, {
    onMessage: () => undefined,
    onReconnecting: (state) => receivedStates.push(state),
  });
  const reconnectState: ExecutionReconnectState = {
    status: "reconnecting",
    retryAttempt: 3,
    retryDelayMs: 5_000,
  };

  clientHandlers?.onReconnecting?.(reconnectState);

  assert.equal(firstHandle.getReconnectState(), reconnectState);
  assert.deepEqual(receivedStates, [reconnectState]);

  firstHandle.detach();
  const secondHandle = manager.attach(sessionKey, { onMessage: () => undefined });
  assert.equal(secondHandle.getReconnectState(), reconnectState);

  clientHandlers?.onReconnected?.();
  assert.equal(secondHandle.getReconnectState(), null);
});

test("manager keeps reconnect state until the manual retry succeeds", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  let retryCount = 0;
  const retryingState: ExecutionReconnectState = {
    status: "reconnecting",
    retryAttempt: 1,
    retryDelayMs: 0,
  };
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return {
      ...createExecutionClient(),
      retryConnection: async () => {
        retryCount += 1;
        clientHandlers?.onReconnecting?.(retryingState);
      },
    };
  });
  const failedState: ExecutionReconnectState = {
    status: "failed",
    retryAttempt: 7,
    retryDelayMs: 0,
  };
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });

  clientHandlers?.onReconnectFailed?.(failedState);

  assert.equal(handle.getReconnectState(), failedState);
  await manager.retryConnection(sessionKey);
  assert.equal(retryCount, 1);
  assert.equal(handle.getReconnectState(), retryingState);

  clientHandlers?.onReconnectFailed?.(failedState);
  assert.equal(handle.getReconnectState(), failedState);

  clientHandlers?.onReconnected?.();
  assert.equal(handle.getReconnectState(), null);
});

test("manager clears a stale active status when reconnect finds no execution", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  let activeTurn = true;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return {
      ...createExecutionClient(),
      configure: async () => {
        handlers.onTurnRestoring?.("restored-turn");
        return { restoredDurableExecution: true };
      },
      hasRunningTurn: () => activeTurn,
    };
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });

  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  assert.equal(handle.getStatus(), "running");
  clientHandlers?.onMessage({
    messageId: "restored-todo",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: "tool-todo-snapshot",
      turnId: "restored-turn",
      toolName: "todos_add",
      callId: "restored-call",
      items: [{ id: 1, title: "Restored task", isComplete: false }],
    },
  });
  assert.deepEqual(manager.getStandaloneTodoItems(sessionKey), [
    { id: 1, title: "Restored task", isComplete: false },
  ]);

  activeTurn = false;
  clientHandlers?.onReconnected?.();

  assert.equal(handle.getStatus(), "idle");
  assert.deepEqual(manager.getStandaloneTodoItems(sessionKey), []);
});

test("manager replays an unresolved question interaction when chat reattaches", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const interaction = createQuestionInteraction();
  const initiallyReceived: AiMessage[] = [];
  const firstHandle = manager.attach(sessionKey, {
    onMessage: (message) => initiallyReceived.push(message),
  });

  clientHandlers?.onMessage(interaction);
  assert.deepEqual(initiallyReceived, [interaction]);

  firstHandle.detach();
  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [interaction]);
});

test("manager syncs pending interactions through the server sequence", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const received: AiMessage[] = [];
  const syncResults: unknown[] = [];
  const handle = manager.attach(sessionKey, {
    onMessage: (message) => received.push(message),
    onInteractionsSynced: (result) => syncResults.push(result),
  });
  const withPosition = (message: AiMessage, turnSequence: number): AiMessage => ({
    ...message,
    additionalProperties: { ...message.additionalProperties, turnId: "turn-1", turnSequence },
  });
  const answered = withPosition(createQuestionInteraction("answered"), 2);
  const pending = withPosition(createQuestionInteraction("pending"), 6);

  clientHandlers?.onMessage(answered);
  clientHandlers?.onMessage(pending);
  clientHandlers?.onInteractionsSynced?.({
    activeTurnId: "turn-1",
    throughSequence: 4,
    pendingInteractionIds: ["pending"],
  });

  assert.equal(received.at(-1), pending);
  assert.equal(handle.getStatus(), "waiting-approval");
  assert.deepEqual(syncResults, [
    { activeTurnId: "turn-1", throughSequence: 4, pendingInteractionIds: ["pending"] },
  ]);

  handle.detach();
  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [pending]);
});

test("manager preserves a next-turn interaction while syncing the prior turn", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  const pending: AiMessage = {
    ...createQuestionInteraction("next-turn-interaction"),
    additionalProperties: {
      ...createQuestionInteraction("next-turn-interaction").additionalProperties,
      turnId: "next-turn",
      turnSequence: 1,
    },
  };
  clientHandlers?.onMessage({
    messageId: "next-turn-start",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "agw-turn-start",
      turnId: "next-turn",
      turnSequence: 1,
      agentId: "agent-1",
      agentType: "agent",
    },
  });
  clientHandlers?.onMessage(pending);
  clientHandlers?.onInteractionsSynced?.({
    activeTurnId: "prior-turn",
    throughSequence: 9,
    pendingInteractionIds: [],
  });

  handle.detach();
  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [pending]);
});

test("manager clears the replayed question interaction after a response is submitted", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const interaction = createQuestionInteraction();
  const firstHandle = manager.attach(sessionKey, { onMessage: () => undefined });

  clientHandlers?.onMessage(interaction);
  await firstHandle.submitHumanResponse({
    response: {
      kind: "user-input",
      interactionId: "interaction-1",
      cancelled: false,
      responseData: { answers: {} },
    },
  });
  firstHandle.detach();

  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, []);
});

test("manager keeps the question interaction when response submission fails", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return {
      ...createExecutionClient(),
      submitHumanResponse: async () => {
        throw new Error("response failed");
      },
    };
  });
  const interaction = createQuestionInteraction();
  const firstHandle = manager.attach(sessionKey, { onMessage: () => undefined });

  clientHandlers?.onMessage(interaction);
  await assert.rejects(
    firstHandle.submitHumanResponse({
      response: {
        kind: "user-input",
        interactionId: "interaction-1",
        cancelled: false,
        responseData: { answers: {} },
      },
    }),
    /response failed/,
  );
  firstHandle.detach();

  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [interaction]);
});

test("manager drops a buffered question interaction when the turn finishes", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  const firstHandle = manager.attach(sessionKey, { onMessage: () => undefined });
  firstHandle.detach();

  clientHandlers?.onMessage(createQuestionInteraction());
  const turnFinished = createTurnFinishedMessage();
  clientHandlers?.onMessage(turnFinished);

  const replayed: AiMessage[] = [];
  manager.attach(sessionKey, { onMessage: (message) => replayed.push(message) });
  await Promise.resolve();

  assert.deepEqual(replayed, [turnFinished]);
});

function createTurnStartMessage(): AiMessage {
  return {
    messageId: "turn-start-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: "agw-turn-start",
      turnId: "turn-1",
      agentId: "agent-1",
      agentType: "agent",
    },
  };
}

test("manager notifies once when an active turn finishes", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { key: typeof sessionKey; status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  clientHandlers?.onMessage(createTurnStartMessage());
  clientHandlers?.onMessage(createTurnFinishedMessage());
  clientHandlers?.onMessage(createTurnFinishedMessage());

  assert.equal(events.length, 1);
  assert.deepEqual(events[0]?.key, sessionKey);
  assert.equal(events[0]?.status, "completed");
});

test("manager notifies with the failed status", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  clientHandlers?.onMessage(createTurnStartMessage());
  clientHandlers?.onMessage({
    ...createTurnFinishedMessage(),
    additionalProperties: { type: "agw-turn-finished", status: "failed" },
  });

  assert.deepEqual(events, [{ key: sessionKey, status: "failed" }]);
});

test("manager does not notify for a terminal message without an active turn", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  clientHandlers?.onMessage(createTurnFinishedMessage());

  assert.equal(events.length, 0);
});

test("manager notifies again when a new turn finishes", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  clientHandlers?.onMessage(createTurnStartMessage());
  clientHandlers?.onMessage(createTurnFinishedMessage());
  clientHandlers?.onMessage(createTurnStartMessage());
  clientHandlers?.onMessage(createTurnFinishedMessage());

  assert.equal(events.length, 2);
});

test("manager stops notifying after the turn finished listener unsubscribes", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { status: string }[] = [];
  const unsubscribe = manager.subscribeTurnFinished((event) => events.push(event));
  unsubscribe();

  clientHandlers?.onMessage(createTurnStartMessage());
  clientHandlers?.onMessage(createTurnFinishedMessage());

  assert.equal(events.length, 0);
});

test("manager notifies when reconnect finds the execution finished", async () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  let activeTurn = true;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return {
      ...createExecutionClient(),
      configure: async () => ({ restoredDurableExecution: true }),
      hasRunningTurn: () => activeTurn,
    };
  });
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  const events: { status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  activeTurn = false;
  clientHandlers?.onReconnected?.();

  assert.deepEqual(events, [{ key: sessionKey, status: "completed" }]);
});

function createTurnLifecycleMessage(
  type: "agw-turn-start" | "agw-turn-finished",
  turnId: string,
  status?: string,
): AiMessage {
  return {
    messageId: `${type}-${turnId}`,
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type,
      turnId,
      conversationId: "conversation-1",
      ...(type === "agw-turn-start" ? { agentId: "agent-1", agentType: "agent" } : {}),
      ...(status ? { status } : {}),
    },
  };
}

test("manager records turn statuses of a background conversation after detach", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined }).detach();
  const statuses = () => manager.conversationStatuses.getStatuses(sessionKey).get("conversation-1");

  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-start", "turn-1"));
  const running = statuses();
  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-finished", "turn-1", "failed"));

  assert.equal(running, "running");
  assert.equal(statuses(), "failed");
  assert.equal(
    manager.conversationStatuses.getStatuses({ serverId: "server-a", projectId: "project-2" }).size,
    0,
  );
});

test("manager ignores a finish message that carries only status", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-start", "turn-1"));
  const before = manager.conversationStatuses.getStatuses(sessionKey);

  clientHandlers?.onMessage({
    ...createTurnFinishedMessage(),
    additionalProperties: { type: "agw-turn-finished", status: "interrupted" },
  });

  assert.equal(manager.conversationStatuses.getStatuses(sessionKey), before);
  assert.equal(before.get("conversation-1"), "running");
});

function markSuperseded(message: AiMessage): AiMessage {
  return {
    ...message,
    additionalProperties: { ...message.additionalProperties, superseded: true },
  };
}

test("manager keeps snapshot statuses when superseded turn messages are replayed", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const store = manager.conversationStatuses;
  const status = () => store.getStatuses(sessionKey).get("conversation-1");
  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-start", "turn-a"));

  // B 在另一个客户端成功结束，快照不再包含这个会话；随后回放 A 的结束消息。
  // B completed on another client so the snapshot omits the conversation; A's finish is replayed afterwards.
  store.applySnapshot(sessionKey, store.beginSnapshot(sessionKey), []);
  clientHandlers?.onMessage(
    markSuperseded(createTurnLifecycleMessage("agw-turn-finished", "turn-a", "failed")),
  );
  const afterOldFinish = status();

  // B 仍在运行时，回放 A 的开始与结束消息。A's start and finish are replayed while B is still running.
  store.applySnapshot(sessionKey, store.beginSnapshot(sessionKey), [
    { conversationId: "conversation-1", turnId: "turn-b", status: "running" },
  ]);
  clientHandlers?.onMessage(markSuperseded(createTurnLifecycleMessage("agw-turn-start", "turn-a")));
  clientHandlers?.onMessage(
    markSuperseded(createTurnLifecycleMessage("agw-turn-finished", "turn-a", "interrupted")),
  );

  assert.equal(afterOldFinish, "idle");
  assert.equal(status(), "running");
  assert.equal(store.get(sessionKey, "conversation-1")?.turnId, "turn-b");
});

test("manager notifies subscribers of superseded lifecycle messages with the session key", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const notified: (typeof sessionKey)[] = [];
  const unsubscribe = manager.subscribeSupersededTurn((key) => notified.push(key));

  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-start", "turn-a"));
  clientHandlers?.onMessage(
    markSuperseded(createTurnLifecycleMessage("agw-turn-finished", "turn-a", "failed")),
  );
  unsubscribe();
  clientHandlers?.onMessage(markSuperseded(createTurnLifecycleMessage("agw-turn-start", "turn-a")));

  assert.deepEqual(notified, [sessionKey]);
});

test("manager notifies reconnect subscribers after any connection reconnects", () => {
  const handlers: ExecutionHubHandlers[] = [];
  const manager = new ExecutionSessionManager((value) => {
    handlers.push(value);
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  manager.attach(
    { ...sessionKey, conversationId: "conversation-2" },
    { onMessage: () => undefined },
  );
  let reconnects = 0;
  const unsubscribe = manager.subscribeReconnected(() => {
    reconnects += 1;
  });

  for (const handler of handlers) handler.onReconnected?.();
  unsubscribe();
  handlers[0]?.onReconnected?.();

  assert.equal(reconnects, 2);
});

test("manager does not notify when the execute command fails", async () => {
  const manager = new ExecutionSessionManager(() => ({
    ...createExecutionClient(),
    execute: async () => {
      throw new Error("dispatch failed");
    },
  }));
  const returned: string[] = [];
  const handle = manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSubmissionReturned: (event) => returned.push(event.error.message),
  });
  const events: { status: string }[] = [];
  manager.subscribeTurnFinished((event) => events.push(event));

  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  assert.equal(handle.submit(createSubmission("run")), "started");
  await settle();

  assert.deepEqual(returned, ["dispatch failed"]);
  assert.equal(events.length, 0);
});

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

/**
 * 可控的队列测试环境：execute 记录请求并进入执行，测试按请求写出开始与结束消息。
 * A controllable queue environment: execute records the request and becomes active, and the test writes start and finish messages per request.
 */
function createQueueHarness(
  options: {
    execute?: (request: ExecutionRequest) => Promise<void>;
    configure?: (setting: ExecutionSetting) => Promise<void>;
    steer?: (request: ExecutionSteerRequest) => Promise<void>;
  } = {},
) {
  let handlers!: ExecutionHubHandlers;
  let active = false;
  const executed: ExecutionRequest[] = [];
  const steered: ExecutionSteerRequest[] = [];
  const configured: ExecutionSetting[] = [];
  // 配置与发送按发生顺序记录。Configurations and sends are recorded in the order they happen.
  const commands: string[] = [];
  const interrupts: Array<string | undefined> = [];
  const text = (request: ExecutionRequest | undefined) =>
    request?.input.contents.find((content) => content.type === "TextContent")?.content;
  const manager = new ExecutionSessionManager((value) => {
    handlers = value;
    return {
      ...createExecutionClient(),
      configure: async (setting: ExecutionSetting) => {
        configured.push(setting);
        commands.push(`configure:${JSON.stringify(setting.environmentVariables ?? {})}`);
        await options.configure?.(setting);
        return { restoredDurableExecution: false };
      },
      hasRunningTurn: () => active,
      execute: async (request: ExecutionRequest) => {
        executed.push(request);
        commands.push(`execute:${text(request)}`);
        active = true;
        if (options.execute) {
          try {
            await options.execute(request);
          } catch (error) {
            active = false;
            throw error;
          }
        }
      },
      steer: async (request: ExecutionSteerRequest) => {
        steered.push(request);
        commands.push(`steer:${request.steerId}`);
        await options.steer?.(request);
      },
      interrupt: async (reason?: string) => {
        interrupts.push(reason);
      },
    };
  });
  return {
    manager,
    executed,
    steered,
    configured,
    commands,
    interrupts,
    text,
    get handlers() {
      return handlers;
    },
    setActive(value: boolean) {
      active = value;
    },
    start(request: ExecutionRequest) {
      handlers.onMessage(createTurnLifecycleMessage("agw-turn-start", request.turnId!));
    },
    finish(
      request: ExecutionRequest,
      status: "completed" | "failed" | "interrupted" = "completed",
    ) {
      active = false;
      handlers.onMessage(createTurnLifecycleMessage("agw-turn-finished", request.turnId!, status));
    },
  };
}

test("queue sends one entry after each completed turn in submission order", async () => {
  // Arrange
  const harness = createQueueHarness();
  const started: string[] = [];
  const handle = harness.manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSubmissionStarted: (event) => started.push(event.item.text),
  });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });

  // Act
  assert.equal(handle.submit(createSubmission("first")), "started");
  assert.equal(handle.submit(createSubmission("second")), "queued");
  assert.equal(handle.submit(createSubmission("third")), "queued");
  harness.start(harness.executed[0]!);
  harness.finish(harness.executed[0]!);
  await settle();

  // Assert: exactly one entry follows each completion.
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["third"],
  );
  harness.start(harness.executed[1]!);
  harness.finish(harness.executed[1]!);
  await settle();
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second", "third"]);
  assert.deepEqual(started, ["first", "second", "third"]);
  assert.deepEqual(handle.getQueue().items, []);
  assert.equal(new Set(harness.executed.map((request) => request.conversationId)).size, 1);
});

test("queue keeps sending in the background after the conversation is detached", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("first"));
  handle.submit(createSubmission("second"));

  // Act
  handle.detach();
  harness.start(harness.executed[0]!);
  harness.finish(harness.executed[0]!);
  await settle();

  // Assert: the background entry started and the reattached chat restores its active turn.
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
  const reattached = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  const snapshot = reattached.getActiveTurnSnapshot();
  assert.equal(snapshot?.messages[0]?.messageId, harness.executed[1]!.input.messageId);
  assert.equal(reattached.getStatus(), "running");
});

test("queue waits for configuration before sending the first entry", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });

  assert.equal(handle.submit(createSubmission("draft")), "queued");
  assert.deepEqual(harness.executed, []);
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });

  assert.deepEqual(harness.executed.map(harness.text), ["draft"]);
});

test("queue accepts and edits image-only input, accepts code comments, and rejects empty input", (t) => {
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(handlers, { ...getExecutionRuntime(), baseUrl: "http://127.0.0.1" }),
  );
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  t.after(() => handle.dispose());
  const image = {
    id: "image-1",
    name: "a.png",
    mediaType: "image/png" as const,
    size: 1,
    dataUrl: "data:image/png;base64,AA==",
  };

  assert.throws(() => handle.submit(createSubmission("   ")), /Enter a prompt/);
  assert.equal(handle.submit(createSubmission("", { attachments: [image] })), "queued");
  assert.equal(handle.submit(createSubmission("", { fileCommentCount: 1 })), "queued");
  const item = handle.getQueue().items[0]!;
  handle.updateQueuedItem(item.id, "look");
  handle.updateQueuedItem(item.id, "");
  assert.deepEqual(
    handle.getQueue().items.map(({ text, attachments, fileCommentCount }) => ({
      text,
      attachments,
      fileCommentCount,
    })),
    [
      { text: "", attachments: [image], fileCommentCount: 0 },
      { text: "", attachments: [], fileCommentCount: 1 },
    ],
  );
});

test("queue edits keep order, images and comments, and wait while the head is edited", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  handle.submit(createSubmission("head", { fileCommentCount: 2 }));
  handle.submit(createSubmission("tail"));
  const [head, tail] = handle.getQueue().items;

  // Act: the head is being edited when the running turn completes.
  handle.setEditingQueuedItem(head!.id);
  harness.finish(harness.executed[0]!);
  await settle();

  // Assert
  assert.equal(harness.executed.length, 1);
  assert.throws(() => handle.updateQueuedItem(tail!.id, "  "), /Enter a prompt/);
  handle.updateQueuedItem(head!.id, "");
  assert.equal(harness.text(harness.executed[1]), undefined);
  assert.equal(harness.executed.length, 2);
  assert.equal(harness.executed[1]!.input.messageId, head!.id);
  assert.equal(harness.executed[1]!.turnId, head!.turnId);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.id),
    [tail!.id],
  );
});

test("queue removal drops the entry and cancelling an edit lets the head send", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  handle.submit(createSubmission("removed"));
  handle.submit(createSubmission("kept"));
  const [removed, kept] = handle.getQueue().items;

  handle.removeQueuedItem(removed!.id);
  handle.setEditingQueuedItem(kept!.id);
  harness.finish(harness.executed[0]!);
  await settle();
  assert.equal(harness.executed.length, 1);
  handle.setEditingQueuedItem(null);

  assert.deepEqual(harness.executed.map(harness.text), ["running", "kept"]);
});

test("switching conversations cancels an unsaved edit so the head can send", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  handle.submit(createSubmission("edited"));
  handle.setEditingQueuedItem(handle.getQueue().items[0]!.id);
  harness.finish(harness.executed[0]!);
  await settle();

  handle.detach();

  assert.equal(handle.getQueue().editingItemId, null);
  assert.deepEqual(harness.executed.map(harness.text), ["running", "edited"]);
});

for (const status of ["failed", "interrupted"] as const) {
  test(`queue pauses after a ${status} turn, appends new entries, and resumes on request`, async () => {
    // Arrange
    const harness = createQueueHarness();
    const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
    await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
    handle.submit(createSubmission("first"));
    handle.submit(createSubmission("second"));

    // Act
    harness.start(harness.executed[0]!);
    harness.finish(harness.executed[0]!, status);
    await settle();
    assert.equal(handle.submit(createSubmission("third")), "queued");

    // Assert
    assert.equal(harness.executed.length, 1);
    assert.equal(handle.getQueue().paused, true);
    assert.deepEqual(
      handle.getQueue().items.map((item) => item.text),
      ["second", "third"],
    );
    handle.resumeQueue();
    assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
    assert.equal(handle.getQueue().paused, false);
  });
}

test("a confirmed start rejection keeps the entry editable at the head and pauses", async () => {
  // Arrange
  let reject = true;
  const harness = createQueueHarness({
    execute: async (request) => {
      if (reject) {
        harness.handlers.onTurnRestoring?.(request.turnId!);
        throw new ExecutionStartRejectedError(new Error("HubException: 4090021: busy"));
      }
    },
  });
  const returned: string[] = [];
  const removedMessages: string[] = [];
  const handle = harness.manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSubmissionReturned: (event) => {
      returned.push(event.item.text);
      removedMessages.push(event.item.id);
    },
  });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });

  // Act
  handle.submit(createSubmission("first"));
  handle.submit(createSubmission("second"));
  await settle();

  // Assert
  const head = handle.getQueue().items[0]!;
  assert.equal(head.text, "first");
  assert.equal(head.uncertain, false);
  assert.equal(handle.getQueue().paused, true);
  assert.deepEqual(returned, ["first"]);
  assert.deepEqual(removedMessages, [head.id]);
  await handle.configure({
    projectId: "project-1",
    conversationId: "conversation-1",
    resultOnly: true,
  });
  handle.updateQueuedItem(head.id, "first, edited");
  reject = false;
  handle.resumeQueue();
  const retry = harness.executed.at(-1)!;
  assert.equal(harness.text(retry), "first, edited");
  assert.equal(retry.turnId, head.turnId);
  harness.start(retry);
  assert.equal(
    harness.manager.conversationStatuses.getStatuses(sessionKey).get(sessionKey.conversationId),
    "running",
  );
});

test("stop clears the queue before interrupting and rejects new entries until the turn ends", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  handle.submit(createSubmission("pending"));
  harness.start(harness.executed[0]!);

  // Act
  await handle.stop("Stop requested by user.");

  // Assert
  assert.deepEqual(handle.getQueue().items, []);
  assert.equal(handle.getQueue().stopping, true);
  assert.deepEqual(harness.interrupts, ["Stop requested by user."]);
  assert.throws(
    () => handle.submit(createSubmission("too early")),
    /wait for the current execution/,
  );
  harness.finish(harness.executed[0]!, "interrupted");
  await settle();
  assert.equal(handle.getQueue().stopping, false);
  assert.equal(handle.getQueue().paused, false);
  assert.deepEqual(harness.executed.map(harness.text), ["running"]);
  assert.equal(handle.submit(createSubmission("after stop")), "started");
});

test("stop during a send that has not started cancels the queue and interrupts that send", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("dispatching"));
  handle.submit(createSubmission("pending"));

  await handle.stop();
  harness.start(harness.executed[0]!);
  harness.finish(harness.executed[0]!, "interrupted");
  await settle();

  assert.deepEqual(harness.executed.map(harness.text), ["dispatching"]);
  assert.equal(harness.interrupts.length, 1);
  assert.deepEqual(handle.getQueue().items, []);
});

test("duplicate and foreign finish messages do not send extra entries", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("first"));
  handle.submit(createSubmission("second"));
  handle.submit(createSubmission("third"));
  harness.start(harness.executed[0]!);

  // Act: a finish message of another turn arrives while the first one runs, then the first finishes twice.
  harness.handlers.onMessage(
    createTurnLifecycleMessage("agw-turn-finished", "other-turn", "completed"),
  );
  await settle();
  assert.equal(harness.executed.length, 1);
  harness.finish(harness.executed[0]!);
  await settle();
  harness.handlers.onMessage(
    createTurnLifecycleMessage("agw-turn-finished", harness.executed[0]!.turnId!, "completed"),
  );
  await settle();

  // Assert
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["third"],
  );
});

test("a reconnect without an active execution pauses instead of sending the next entry", async () => {
  // Arrange
  const harness = createQueueHarness();
  const returned: boolean[] = [];
  const handle = harness.manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSubmissionReturned: (event) => returned.push(event.item.uncertain),
  });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("unconfirmed"));
  handle.submit(createSubmission("waiting"));

  // Act: the start message never arrived and the reconnected server reports no active execution.
  harness.setActive(false);
  harness.handlers.onReconnected?.();
  await settle();

  // Assert: the unconfirmed entry returns locked, keeps its execution ID, and nothing else is sent.
  assert.equal(harness.executed.length, 1);
  const [head, next] = handle.getQueue().items;
  assert.equal(head!.text, "unconfirmed");
  assert.equal(head!.uncertain, true);
  assert.equal(head!.turnId, harness.executed[0]!.turnId);
  assert.equal(next!.text, "waiting");
  assert.equal(handle.getQueue().paused, true);
  assert.deepEqual(returned, [true]);
  assert.throws(() => handle.setEditingQueuedItem(head!.id), /cannot be edited/);
});

test("a started turn whose outcome is lost is consumed and the rest of the queue pauses", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("started"));
  handle.submit(createSubmission("waiting"));
  harness.start(harness.executed[0]!);

  harness.setActive(false);
  harness.handlers.onClose?.(new Error("connection lost"));
  await settle();

  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["waiting"],
  );
  assert.equal(handle.getQueue().paused, true);
  assert.equal(harness.executed.length, 1);
});

test("disposing a conversation clears its queue", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  handle.submit(createSubmission("pending"));
  const version = harness.manager.getQueueVersion();

  await harness.manager.discard(sessionKey);

  assert.deepEqual(harness.manager.getQueue(sessionKey).items, []);
  assert.ok(harness.manager.getQueueVersion() > version);
  assert.equal(harness.manager.has(sessionKey), false);
});

test("a superseded finish of the in-flight entry ends its wait and pauses the rest", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("first"));
  handle.submit(createSubmission("second"));
  handle.submit(createSubmission("third"));
  harness.start(harness.executed[0]!);

  // Act: another client started a newer turn, so the first entry's only finish message is superseded.
  harness.setActive(false);
  harness.handlers.onMessage(
    markSuperseded(
      createTurnLifecycleMessage("agw-turn-finished", harness.executed[0]!.turnId!, "completed"),
    ),
  );
  await settle();

  // Assert
  assert.equal(harness.executed.length, 1);
  assert.equal(handle.getQueue().paused, true);
  assert.match(handle.getQueue().pauseReason ?? "", /newer message/);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["second", "third"],
  );
  handle.resumeQueue();
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
});

test("a superseded finish that arrives after reconnecting lets the next submission start", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);

  // Act: the connection reconnects while the execution is still active, then the replayed finish is superseded.
  harness.handlers.onReconnected?.();
  await settle();
  harness.setActive(false);
  harness.handlers.onMessage(
    markSuperseded(
      createTurnLifecycleMessage("agw-turn-finished", harness.executed[0]!.turnId!, "completed"),
    ),
  );
  await settle();

  // Assert
  assert.equal(handle.getQueue().paused, false);
  assert.equal(handle.submit(createSubmission("second")), "started");
  assert.deepEqual(harness.executed.map(harness.text), ["first", "second"]);
});

test("a superseded finish after a stop ends the stop so new entries are accepted", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("running"));
  harness.start(harness.executed[0]!);
  await handle.stop();

  harness.setActive(false);
  harness.handlers.onMessage(
    markSuperseded(
      createTurnLifecycleMessage("agw-turn-finished", harness.executed[0]!.turnId!, "interrupted"),
    ),
  );
  await settle();

  assert.equal(handle.getQueue().stopping, false);
  assert.equal(handle.submit(createSubmission("after stop")), "started");
});

const baseSetting: ExecutionSetting = {
  projectId: "project-1",
  conversationId: "conversation-1",
  environmentVariables: { MODE: "old" },
  permissionMode: "fullAccess",
  resultOnly: false,
};

test("a settings change during a running turn applies after it ends and before the next entry", async () => {
  // Arrange
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);

  // Act: the environment variables change while the first turn runs, then the next entry is submitted.
  const changed = { ...baseSetting, environmentVariables: { MODE: "new" } };
  const result = await handle.configure(changed);
  assert.equal(handle.submit(createSubmission("second")), "queued");
  assert.deepEqual(harness.configured, [baseSetting]);
  harness.finish(harness.executed[0]!);
  await settle();

  // Assert: the new settings were sent only after the turn ended, and before the next entry.
  assert.deepEqual(result, { restoredDurableExecution: false });
  assert.deepEqual(harness.configured, [baseSetting, changed]);
  assert.deepEqual(harness.commands, [
    'configure:{"MODE":"old"}',
    "execute:first",
    'configure:{"MODE":"new"}',
    "execute:second",
  ]);
});

test("a resultOnly change during a running turn also waits for the turn to end", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);

  await handle.configure({ ...baseSetting, resultOnly: true });
  handle.submit(createSubmission("second"));
  harness.finish(harness.executed[0]!);
  await settle();

  assert.deepEqual(
    harness.configured.map((setting) => setting.resultOnly),
    [false, true],
  );
  assert.deepEqual(harness.commands, [
    'configure:{"MODE":"old"}',
    "execute:first",
    'configure:{"MODE":"old"}',
    "execute:second",
  ]);
});

test("unchanged settings during a running turn are sent at once", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);

  await handle.configure({ ...baseSetting, environmentVariables: { MODE: "old" } });

  assert.equal(harness.configured.length, 2);
  assert.equal(handle.getStatus(), "running");
});

test("the queue waits while settings are being applied", async () => {
  // Arrange
  let finishConfigure!: () => void;
  let pending = false;
  const harness = createQueueHarness({
    configure: async () => {
      if (!pending) return;
      await new Promise<void>((resolve) => {
        finishConfigure = resolve;
      });
    },
  });
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);

  // Act: the connection is idle and a new configuration is still in progress when the entry is submitted.
  pending = true;
  const configuring = handle.configure({ ...baseSetting, environmentVariables: { MODE: "new" } });
  const result = handle.submit(createSubmission("waits"));
  await settle();

  // Assert
  assert.equal(result, "queued");
  assert.deepEqual(harness.executed, []);
  finishConfigure();
  await configuring;
  assert.deepEqual(harness.commands, [
    'configure:{"MODE":"old"}',
    'configure:{"MODE":"new"}',
    "execute:waits",
  ]);
});

test("a failed settings change keeps the queue waiting until it is resumed", async () => {
  // Arrange
  let failures = 0;
  const harness = createQueueHarness({
    configure: async (setting) => {
      if (setting.environmentVariables?.MODE === "new" && failures < 1) {
        failures += 1;
        throw new Error("HubException: 4000001: Invalid params.");
      }
    },
  });
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);
  await handle.configure({ ...baseSetting, environmentVariables: { MODE: "new" } });
  handle.submit(createSubmission("second"));

  // Act: applying the new settings after the turn fails.
  harness.finish(harness.executed[0]!);
  await settle();

  // Assert: nothing is sent with the previous settings until the queue is resumed.
  assert.deepEqual(harness.executed.map(harness.text), ["first"]);
  assert.equal(handle.getQueue().paused, true);
  assert.match(handle.getQueue().pauseReason ?? "", /Invalid params/);
  handle.resumeQueue();
  await settle();
  assert.deepEqual(harness.commands.slice(-2), ['configure:{"MODE":"new"}', "execute:second"]);
});

test("a failed finish keeps the next entry queued until its replayed finish succeeds", async (t) => {
  // Arrange: a real durable session whose subscriber fails on the first finish message.
  // 准备：真实的 durable 会话，订阅方处理第一条结束消息时失败。
  let failFinish = true;
  let replayFinish: (() => void) | null = null;
  const hubs = replaceExecutionHub(t, {
    onInvoke: ({ method, args }) => {
      // 服务端在恢复订阅时补发结束消息。The server replays the finish message while resubscribing.
      const request = args[0] as { resume?: { turnId: string } | null } | undefined;
      if (method === "SubscribeConversation" && request?.resume?.turnId) replayFinish?.();
    },
  });
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(
        handlers,
        { baseUrl: "https://agw.test", token: null },
        {
          request: () => () => undefined,
          message(message) {
            if (failFinish && getTurnFinishedStatus(message)) throw new Error("subscriber failed");
          },
        },
      ),
  );
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  assert.equal(handle.submit(createSubmission("first")), "started");
  assert.equal(handle.submit(createSubmission("second")), "queued");
  await settle();
  const hub = hubs[0]!;
  const firstTurnId = hub.commands("ExecCommand")[0]!.turnId as string;
  const withSequence = (message: AiMessage, turnSequence: number): AiMessage => ({
    ...message,
    additionalProperties: { ...message.additionalProperties, turnSequence },
  });
  const finished = withSequence(
    createTurnLifecycleMessage("agw-turn-finished", firstTurnId, "completed"),
    2,
  );
  hub.receive(withSequence(createTurnLifecycleMessage("agw-turn-start", firstTurnId), 1));

  // Act: the finish fails, then the reconnect replays it.
  // 执行：结束消息处理失败，之后重连补发它。
  assert.throws(() => hub.receive(finished), /subscriber failed/);
  await settle();
  const sendsAfterFailure = hub.commands("ExecCommand").length;
  const queueAfterFailure = handle.getQueue().items.map((item) => item.text);
  failFinish = false;
  replayFinish = () => hub.receive(finished);
  hub.reconnect();
  for (let attempt = 0; attempt < 50 && hub.commands("ExecCommand").length < 2; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();

  // Assert
  assert.equal(sendsAfterFailure, 1);
  assert.deepEqual(queueAfterFailure, ["second"]);
  assert.equal(hub.commands("ExecCommand").length, 2);
  assert.deepEqual(handle.getQueue().items, []);
});

test("the default factory creates each session through chatHttpClient with the session key as scope", async (t) => {
  replaceExecutionHub(t);
  const previousRuntime = getExecutionRuntime();
  configureExecutionRuntime({ baseUrl: "https://agw.test", token: null });
  const events: ChatEvent[] = [];
  const unsubscribe = chatHttpClient.subscribe({ channels: ["execution"] }, (event) =>
    events.push(event),
  );
  const manager = new ExecutionSessionManager();
  const handle = manager.attach(sessionKey, { onMessage: () => undefined });
  try {
    await handle.configure(baseSetting);

    assert.ok(events.some((event) => event.kind === "request"));
    assert.deepEqual(
      new Set(events.map((event) => JSON.stringify(event.scope))),
      new Set([JSON.stringify(sessionKey)]),
    );
  } finally {
    unsubscribe();
    await handle.dispose();
    configureExecutionRuntime(previousRuntime);
  }
});

test("a permission mode change keeps the recorded settings in step with the server", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure(baseSetting);
  handle.submit(createSubmission("first"));
  harness.start(harness.executed[0]!);

  // The permission mode changes during the turn, then the same settings arrive with it.
  await handle.setPermissionMode("alwaysAsk");
  await handle.configure({ ...baseSetting, permissionMode: "alwaysAsk" });

  assert.deepEqual(
    harness.configured.map((setting) => setting.permissionMode),
    ["fullAccess", "alwaysAsk"],
  );
});

function createSteerControl(
  type: "steer-delivered" | "steer-returned",
  turnId: string,
  steerId: string,
  text = "",
  target?: { executionId: string; nodePath: string },
): AiMessage {
  return {
    messageId: `${type}-${steerId}`,
    role: "system",
    author: "$agw",
    contents: [{ type: "TextContent", content: text }],
    additionalProperties: {
      type,
      turnId,
      steerId,
      conversationId: "conversation-1",
      streamingScopeId: turnId,
      ...target,
      ...(type === "steer-returned" ? { reason: "turn-completed" } : { stepIndex: 1 }),
    },
  };
}

/** 一个正在运行的 Turn，Steer 的命令记录在 harness.steered。A running turn; Steer commands are recorded in harness.steered. */
async function startRunningTurn(options: Parameters<typeof createQueueHarness>[0] = {}) {
  const harness = createQueueHarness(options);
  const rejected: Array<{
    text: string;
    message: string;
    nodePath?: string;
    nodeName?: string;
  }> = [];
  const handle = harness.manager.attach(sessionKey, {
    onMessage: () => undefined,
    onSteerRejected: (event) => {
      rejected.push(
        "input" in event
          ? {
              text: event.input.text,
              message: "",
              nodePath: event.nodePath,
              nodeName: event.nodeName,
            }
          : { text: event.submission.text, message: event.error.message },
      );
    },
  });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  assert.equal(handle.submit(createSubmission("running")), "started");
  harness.start(harness.executed[0]!);
  return { harness, handle, rejected, turnId: harness.executed[0]!.turnId! };
}

test("a Steer submitted during a running turn is sent as a SteerCommand and waits as sending, then accepted", async () => {
  // Arrange
  let accept!: () => void;
  const { harness, handle, turnId } = await startRunningTurn({
    steer: () =>
      new Promise<void>((resolve) => {
        accept = resolve;
      }),
  });

  // Act
  const result = handle.submit(createSubmission("use the other file"), "steer");
  await settle();

  // Assert: the command carries the running turn, and the record waits unanswered.
  assert.equal(result, "steering");
  assert.equal(harness.steered.length, 1);
  const request = harness.steered[0]!;
  assert.equal(request.turnId, turnId);
  assert.equal(request.conversationId, "conversation-1");
  assert.equal(request.input.messageId, request.steerId);
  assert.equal(
    request.input.contents.find((content) => content.type === "TextContent")?.content,
    "use the other file",
  );
  assert.deepEqual(handle.getQueue().items, []);
  assert.deepEqual(
    handle.getQueue().steers.map((steer) => [steer.id, steer.turnId, steer.status]),
    [[request.steerId, turnId, "sending"]],
  );
  assert.equal(harness.executed.length, 1);

  accept();
  await settle();
  assert.equal(handle.getQueue().steers[0]?.status, "accepted");
});

test("a delivered Steer leaves the record and never joins the queue", async () => {
  const { harness, handle, turnId } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();
  const steerId = harness.steered[0]!.steerId;

  harness.handlers.onMessage(createSteerControl("steer-delivered", turnId, steerId));
  harness.finish(harness.executed[0]!);
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(handle.getQueue().items, []);
  assert.equal(handle.getQueue().paused, false);
  assert.equal(harness.executed.length, 1);
});

test("a delivered message arriving before the command returns still removes the record", async () => {
  let accept!: () => void;
  const { harness, handle, turnId } = await startRunningTurn({
    steer: () =>
      new Promise<void>((resolve) => {
        accept = resolve;
      }),
  });
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();

  harness.handlers.onMessage(
    createSteerControl("steer-delivered", turnId, harness.steered[0]!.steerId),
  );
  accept();
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
});

test("a returned Agent Steer becomes the queue head with a new turnId and does not pause the queue", async () => {
  // Arrange
  const { harness, handle, turnId } = await startRunningTurn();
  handle.submit(createSubmission("later"));
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();
  const steerId = harness.steered[0]!.steerId;

  // Act
  harness.handlers.onMessage(
    createSteerControl("steer-returned", turnId, steerId, "use the other file"),
  );

  // Assert
  const [head, next] = handle.getQueue().items;
  assert.equal(head!.text, "use the other file");
  assert.equal(head!.uncertain, false);
  assert.equal(head!.steerReturned, true);
  assert.notEqual(head!.turnId, turnId);
  assert.equal(next!.text, "later");
  assert.deepEqual(handle.getQueue().steers, []);
  assert.equal(handle.getQueue().paused, false);

  harness.finish(harness.executed[0]!);
  await settle();
  assert.deepEqual(harness.executed.map(harness.text), ["running", "use the other file"]);
});

test("a returned Steer followed by a failed turn pauses the queue with the Steer at its head", async () => {
  const { harness, handle, turnId } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();

  harness.handlers.onMessage(
    createSteerControl("steer-returned", turnId, harness.steered[0]!.steerId),
  );
  harness.finish(harness.executed[0]!, "failed");
  await settle();

  assert.equal(handle.getQueue().paused, true);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["use the other file"],
  );
  assert.equal(harness.executed.length, 1);
});

test("a returned Agentflow Steer restores its input with the original node target", async () => {
  const { harness, handle, rejected, turnId } = await startRunningTurn();
  const target = { executionId: "execution-1", nodeName: "coding", nodePath: "review/coding" };
  handle.submit(
    createSubmission("use the other file", { target: { agentId: "flow-1", agentType: 1 } }),
    "steer",
    target,
  );
  await settle();
  const steer = harness.steered[0]!;

  harness.handlers.onMessage(
    createSteerControl("steer-returned", turnId, steer.steerId, "use the other file", target),
  );

  assert.deepEqual(rejected, [
    {
      text: "use the other file",
      message: "",
      nodePath: "review/coding",
      nodeName: "coding",
    },
  ]);
  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(handle.getQueue().items, []);
});

test("4090036 means the turn just ended, so the input is queued as a plain submission", async () => {
  const { harness, handle, rejected } = await startRunningTurn({
    steer: async () => {
      throw new Error(
        "Invocation failed. HubException: 4090036: The turn to steer is not running.",
      );
    },
  });
  handle.submit(createSubmission("queued behind the turn"), "steer");
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(
    handle.getQueue().items.map((item) => [item.text, item.uncertain, item.steerReturned]),
    [["queued behind the turn", false, undefined]],
  );
  assert.deepEqual(rejected, []);

  harness.finish(harness.executed[0]!);
  await settle();
  assert.deepEqual(harness.executed.map(harness.text), ["running", "queued behind the turn"]);
});

test("SteerNoActiveTurn returns an Agentflow input with its original node target", async () => {
  const target = { executionId: "execution-1", nodeName: "coding", nodePath: "review/coding" };
  const { harness, handle, rejected } = await startRunningTurn({
    steer: async () => {
      throw new Error("Invocation failed. HubException: 4090036: rejected");
    },
  });
  handle.submit(
    createSubmission("use the other file", { target: { agentId: "flow-1", agentType: 1 } }),
    "steer",
    target,
  );
  await settle();

  assert.deepEqual(rejected, [
    {
      text: "use the other file",
      message: "",
      nodePath: "review/coding",
      nodeName: "coding",
    },
  ]);
  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(handle.getQueue().items, []);
  assert.equal(harness.executed.length, 1);
});

for (const code of ["4000079", "4090037", "4000001", "4030008"]) {
  test(`HubException ${code} hands the text back through onSteerRejected`, async () => {
    const { harness, handle, rejected } = await startRunningTurn({
      steer: async () => {
        throw new Error(`Invocation failed. HubException: ${code}: rejected`);
      },
    });

    handle.submit(createSubmission("not accepted"), "steer");
    await settle();

    assert.deepEqual(rejected, [
      { text: "not accepted", message: `Invocation failed. HubException: ${code}: rejected` },
    ]);
    assert.deepEqual(handle.getQueue().steers, []);
    assert.deepEqual(handle.getQueue().items, []);
    assert.equal(harness.executed.length, 1);
  });
}

test("a lost connection keeps the Steer and a reconnect with the turn still running resends the same steerId", async () => {
  // Arrange
  let attempts = 0;
  const { harness, handle, rejected } = await startRunningTurn({
    steer: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Connection disconnected.");
    },
  });
  handle.submit(
    createSubmission("use the other file", { target: { agentId: "flow-1", agentType: 1 } }),
    "steer",
    { executionId: "execution-1", nodeName: "coding", nodePath: "review/coding" },
  );
  await settle();
  assert.equal(handle.getQueue().steers[0]?.status, "sending");

  // Act
  harness.handlers.onReconnected?.();
  await settle();

  // Assert
  assert.equal(harness.steered.length, 2);
  assert.equal(harness.steered[1]!.steerId, harness.steered[0]!.steerId);
  assert.equal(harness.steered[0]!.executionId, "execution-1");
  assert.equal(harness.steered[1]!.executionId, "execution-1");
  assert.equal(handle.getQueue().steers[0]?.nodePath, "review/coding");
  assert.equal(handle.getQueue().steers[0]?.status, "accepted");
  assert.equal(handle.getQueue().paused, false);
  assert.deepEqual(rejected, []);
});

test("a reconnect without an active execution returns the Steer to the head, locked, and pauses the queue", async () => {
  const { harness, handle } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  handle.submit(createSubmission("later"));
  await settle();

  harness.setActive(false);
  harness.handlers.onReconnected?.();
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
  const [head, next] = handle.getQueue().items;
  assert.equal(head!.text, "use the other file");
  assert.equal(head!.uncertain, true);
  assert.equal(next!.text, "later");
  assert.equal(handle.getQueue().paused, true);
  assert.throws(() => handle.setEditingQueuedItem(head!.id), /cannot be edited/);
  assert.equal(harness.executed.length, 1);
});

test("a closed connection returns the Steer to the head as an uncertain entry and pauses", async () => {
  const { harness, handle } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();

  harness.setActive(false);
  harness.handlers.onClose?.(new Error("connection lost"));
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(
    handle.getQueue().items.map((item) => [item.text, item.uncertain]),
    [["use the other file", true]],
  );
  assert.equal(handle.getQueue().paused, true);
});

test("stop drops the Steer records before interrupting and ignores a Steer returned afterwards", async () => {
  // Arrange
  const { harness, handle, turnId } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();
  const steerId = harness.steered[0]!.steerId;

  // Act
  await handle.stop("Stop requested by user.");
  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(harness.interrupts, ["Stop requested by user."]);
  harness.handlers.onMessage(
    createSteerControl("steer-returned", turnId, steerId, "use the other file"),
  );
  harness.finish(harness.executed[0]!, "interrupted");
  await settle();

  // Assert
  assert.deepEqual(handle.getQueue().items, []);
  assert.equal(handle.getQueue().paused, false);
  assert.equal(harness.executed.length, 1);
});

test("a Steer that ends neither delivered nor returned when the turn finishes returns locked and pauses", async () => {
  const { harness, handle } = await startRunningTurn();
  handle.submit(createSubmission("use the other file"), "steer");
  await settle();

  harness.finish(harness.executed[0]!);
  await settle();

  assert.deepEqual(handle.getQueue().steers, []);
  assert.deepEqual(
    handle.getQueue().items.map((item) => [item.text, item.uncertain]),
    [["use the other file", true]],
  );
  assert.equal(handle.getQueue().paused, true);
  assert.equal(harness.executed.length, 1);
});

test("steer mode queues input when recovery has not replayed a turn start", async () => {
  // Arrange: a restored execution runs but no start message or queue entry names its turn.
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  harness.setActive(true);
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  harness.handlers.onTurnRestoring?.("restored-turn");

  // Act
  const result = handle.submit(createSubmission("no turn known"), "steer");

  // Assert
  assert.equal(result, "queued");
  assert.deepEqual(harness.steered, []);
  assert.deepEqual(
    handle.getQueue().items.map((item) => item.text),
    ["no turn known"],
  );
});

test("steer mode uses the turnId of the turn start message when no queue entry is in flight", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  harness.setActive(true);
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  harness.handlers.onMessage(createTurnLifecycleMessage("agw-turn-start", "restored-turn"));

  const result = handle.submit(createSubmission("steer the restored turn"), "steer");
  await settle();

  assert.equal(result, "steering");
  assert.equal(harness.steered[0]?.turnId, "restored-turn");
});

test("steer mode uses the in-flight entry's turnId before its start message arrives", async () => {
  const harness = createQueueHarness();
  const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
  await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });
  handle.submit(createSubmission("dispatching"));

  const result = handle.submit(createSubmission("steer early"), "steer");
  await settle();

  assert.equal(result, "steering");
  assert.equal(harness.steered[0]?.turnId, harness.executed[0]!.turnId);
});

for (const mode of ["queue", "steer"] as const) {
  test(`${mode} mode sends at once when the conversation is idle`, async () => {
    const harness = createQueueHarness();
    const handle = harness.manager.attach(sessionKey, { onMessage: () => undefined });
    await handle.configure({ projectId: "project-1", conversationId: "conversation-1" });

    const result = handle.submit(createSubmission("idle"), mode);
    await settle();

    assert.equal(result, "started");
    assert.deepEqual(harness.executed.map(harness.text), ["idle"]);
    assert.deepEqual(harness.steered, []);
    assert.deepEqual(handle.getQueue().steers, []);
  });
}

test("a stopping conversation rejects a Steer like any other submission", async () => {
  const { handle } = await startRunningTurn();
  await handle.stop();

  assert.throws(
    () => handle.submit(createSubmission("too early"), "steer"),
    /wait for the current/,
  );
});

test("manager tracks the newest active Agentflow Todo run and ignores replayed events", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const state = () => manager.getAgentflowTodoState(sessionKey);
  const item = (title: string) => ({ id: 1, title, isComplete: false });
  const event = (
    turnSequence: number,
    phase: "started" | "updated" | "ended" | "reset",
    runId?: string,
    title?: string,
  ): ExecutionStatusEvent => ({
    type: "agentflow-todo",
    turnId: "turn-1",
    turnSequence,
    phase,
    ...(phase === "reset"
      ? {}
      : {
          runId,
          source: { nodeId: runId === "run-a" ? "node-a" : "node-b", nodePath: runId ?? "" },
          ...(phase === "updated" ? { items: [item(title ?? "")] } : {}),
        }),
  });

  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-1",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
    todo: {
      throughSequence: 3,
      activeRuns: [
        {
          runId: "run-a",
          source: { nodeId: "node-a", nodePath: "node-a" },
          items: [item("A task")],
        },
      ],
    },
  });
  const initialSnapshot = state();

  clientHandlers?.onStatus?.(event(4, "started", "run-b"));
  const afterSecondRunStarted = state();
  clientHandlers?.onStatus?.(event(5, "updated", "run-a", "A updated"));
  clientHandlers?.onStatus?.(event(6, "updated", "run-b", "B task"));
  const latestRunUpdated = state();
  clientHandlers?.onStatus?.(event(6, "updated", "run-a", "stale replay"));
  const supersededStart = createTurnLifecycleMessage("agw-turn-start", "previous-turn");
  clientHandlers?.onMessage({
    ...supersededStart,
    additionalProperties: { ...supersededStart.additionalProperties, superseded: true },
  });
  const afterReplay = state();
  clientHandlers?.onStatus?.(event(7, "ended", "run-b"));
  const afterLatestRunEnded = state();

  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-finished", "turn-1", "completed"));
  const afterTurnFinished = state();
  clientHandlers?.onStatus?.(event(8, "updated", "run-a", "late"));

  assert.deepEqual(
    initialSnapshot?.activeRuns.map((run) => run.runId),
    ["run-a"],
  );
  assert.deepEqual(
    afterSecondRunStarted?.activeRuns.map((run) => [run.runId, run.items]),
    [
      ["run-a", [item("A task")]],
      ["run-b", []],
    ],
  );
  assert.deepEqual(latestRunUpdated?.activeRuns[1]?.items, [item("B task")]);
  assert.equal(afterReplay, latestRunUpdated);
  assert.deepEqual(afterLatestRunEnded?.activeRuns, [
    {
      runId: "run-a",
      source: { nodeId: "node-a", nodePath: "node-a" },
      items: [item("A updated")],
    },
  ]);
  assert.equal(afterTurnFinished, null);
  assert.equal(state(), null);
});

test("manager applies a Todo reset and preserves a newer live state over an older recovery snapshot", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const state = () => manager.getAgentflowTodoState(sessionKey);

  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-2",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
  });
  clientHandlers?.onStatus?.({
    type: "agentflow-todo",
    turnId: "turn-2",
    turnSequence: 8,
    phase: "started",
    runId: "run-1",
    source: { nodeId: "node-1", nodePath: "node-1" },
  });
  clientHandlers?.onStatus?.({
    type: "agentflow-todo",
    turnId: "turn-2",
    turnSequence: 9,
    phase: "reset",
  });
  const resetState = state();
  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-2",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
    todo: {
      throughSequence: 8,
      activeRuns: [
        {
          runId: "run-1",
          source: { nodeId: "node-1", nodePath: "node-1" },
          items: [],
        },
      ],
    },
  });

  assert.deepEqual(resetState?.activeRuns, []);
  assert.equal(resetState?.throughSequence, 9);
  assert.equal(state(), resetState);
});

test("manager preserves live Todo when a recovery snapshot has no Todo sequence", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-legacy",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
    todo: {
      throughSequence: 4,
      activeRuns: [
        {
          runId: "run-1",
          source: { nodeId: "node-1", nodePath: "node-1" },
          items: [{ id: 1, title: "Current task", isComplete: false }],
        },
      ],
    },
  });
  const withTodo = manager.getAgentflowTodoState(sessionKey);
  assert.ok(withTodo);

  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-legacy",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
  });

  assert.equal(manager.getAgentflowTodoState(sessionKey), withTodo);
});

test("manager keeps restored Todo across a duplicate turn start and rejects a late finished-turn snapshot", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  const turnStart: AiMessage = {
    ...createTurnLifecycleMessage("agw-turn-start", "turn-3"),
    additionalProperties: {
      type: "agw-turn-start",
      turnId: "turn-3",
      conversationId: "conversation-1",
      agentId: "flow-1",
      agentType: "agentflow",
      agentflowRevision: 1,
    },
  };
  clientHandlers?.onMessage(turnStart);
  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-3",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [],
    todo: {
      throughSequence: 4,
      activeRuns: [
        {
          runId: "run-1",
          source: { nodeId: "node-1", nodePath: "node-1" },
          items: [{ id: 1, title: "Restored task", isComplete: false }],
        },
      ],
    },
  });
  const restored = manager.getAgentflowTodoState(sessionKey);

  clientHandlers?.onMessage(turnStart);
  const afterDuplicateStart = manager.getAgentflowTodoState(sessionKey);
  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-finished", "turn-3", "completed"));
  clientHandlers?.onStatus?.({
    type: "agentflow-node-snapshot",
    turnId: "turn-3",
    agentflowId: "flow-1",
    agentflowRevision: 1,
    statuses: [{ type: "agentflow-node-status", nodeId: "node-1", status: "running" }],
    todo: {
      throughSequence: 5,
      activeRuns: [
        {
          runId: "run-1",
          source: { nodeId: "node-1", nodePath: "node-1" },
          items: [{ id: 1, title: "Late task", isComplete: false }],
        },
      ],
    },
  });

  assert.equal(afterDuplicateStart, restored);
  assert.equal(manager.getAgentflowTodoState(sessionKey), null);
  assert.equal(manager.getAgentflowNodeRun(sessionKey).turnActive, false);
});

test("manager selects standalone Todo from live messages in the observed turn", () => {
  let clientHandlers: ExecutionHubHandlers | undefined;
  const manager = new ExecutionSessionManager((handlers) => {
    clientHandlers = handlers;
    return createExecutionClient();
  });
  manager.attach(sessionKey, { onMessage: () => undefined });
  let notifications = 0;
  manager.subscribeTodoStateChanges(() => notifications++);
  const turnId = "standalone-turn";
  clientHandlers?.onMessage({
    messageId: "turn-start",
    role: "system",
    author: "$agw",
    contents: [],
    streamingScopeId: turnId,
    additionalProperties: {
      type: "agw-turn-start",
      turnId,
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: "agent",
    },
  });
  const afterStart = notifications;
  clientHandlers?.onMessage({
    messageId: "assistant-delta",
    role: "assistant",
    author: "agent-1",
    contents: [{ type: "TextContent", content: "Working" }],
    additionalProperties: { turnId },
  });
  const afterText = notifications;
  clientHandlers?.onMessage({
    messageId: "todo-snapshot",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: "tool-todo-snapshot",
      turnId,
      toolName: "todos_add",
      callId: "call-1",
      items: [{ id: 1, title: "Current turn", isComplete: false }],
    },
  });
  const todoItems = manager.getStandaloneTodoItems(sessionKey);
  const afterTodo = notifications;

  clientHandlers?.onMessage({
    messageId: "old-todo-snapshot",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: "tool-todo-snapshot",
      turnId: "old-turn",
      toolName: "todos_add",
      callId: "call-old",
      items: [{ id: 2, title: "Old turn", isComplete: false }],
    },
  });

  assert.equal(afterStart, 1);
  assert.equal(afterText, afterStart);
  assert.deepEqual(todoItems, [{ id: 1, title: "Current turn", isComplete: false }]);
  assert.equal(afterTodo, afterStart + 1);
  assert.deepEqual(manager.getStandaloneTodoItems(sessionKey), todoItems);
  assert.equal(notifications, afterTodo);

  clientHandlers?.onMessage(createTurnLifecycleMessage("agw-turn-finished", turnId, "completed"));
  assert.deepEqual(manager.getStandaloneTodoItems(sessionKey), []);
});
