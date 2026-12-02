import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { HubConnectionBuilder, HubConnectionState, type IRetryPolicy } from "@microsoft/signalr";
import type { AiMessage } from "@agw/api";
import { createUserMessage } from "@agw/chat-core";
import type { ExecutionStatusEvent } from "@agw/execution-core";
import { replaceExecutionHub } from "@agw/test-harness";
import type { ExecutionReconnectState } from "./execution-hub";
import type { ExecutionSubmission } from "./execution-queue";

function createSubmission(text: string): ExecutionSubmission {
  return {
    target: { agentId: "agent", agentType: 0 },
    text,
    attachments: [],
    fileCommentCount: 0,
    createMessage: (value, messageId) => ({ ...createUserMessage(value, []), messageId }),
  };
}

test("configuration sends settings then subscribes to the conversation", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const calls: { method: string; args: unknown[] }[] = [];
  const connection = {
    state: HubConnectionState.Connected,
    on() {},
    onclose() {},
    onreconnecting() {},
    onreconnected() {},
    async start() {},
    async stop() {},
    async invoke(method: string, ...args: unknown[]) {
      calls.push({ method, args });
      if (method === "SubscribeConversation") {
        return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
      }
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const session = new ExecutionSession(
    {
      onMessage() {},
    },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    assert.deepEqual(calls, [
      {
        method: "DispatchCommand",
        args: [{ type: "SettingCommand", projectId: "project", conversationId: "conversation" }],
      },
      { method: "SubscribeConversation", args: [{ resume: null }] },
    ]);
  } finally {
    await session.dispose();
  }
});

test("concurrent Agentflow initialization and checkpoint queries share the connecting hub", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const connected = Promise.withResolvers<void>();
  let starts = 0;
  const failures: unknown[] = [];
  const connection = {
    state: HubConnectionState.Disconnected,
    on() {},
    onclose() {},
    onreconnecting() {},
    onreconnected() {},
    async start() {
      starts++;
      connection.state = HubConnectionState.Connecting;
      await connected.promise;
      connection.state = HubConnectionState.Connected;
    },
    async stop() {
      connection.state = HubConnectionState.Disconnected;
    },
    async invoke(method: string) {
      if (method === "SubscribeConversation")
        return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
      if (method === "GetAgentflowCheckpoints") return [];
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const session = new ExecutionSession(
    { onMessage() {}, onReconnectFailed: (state) => failures.push(state) },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    const setting = { projectId: "project", conversationId: "conversation" };
    const results = Promise.allSettled([
      session.configure(setting),
      session.configure(setting),
      session.listAgentflowCheckpoints("flow"),
    ]);
    connected.resolve();
    assert.deepEqual(
      (await results).map((result) => result.status),
      ["fulfilled", "fulfilled", "fulfilled"],
    );
    assert.equal(starts, 1);
    assert.deepEqual(failures, []);
  } finally {
    await session.dispose();
  }
});

test("Retry subscribes to the tracked conversation turn", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let close!: (error: Error) => void;
  let active = false;
  let restored = 0;
  let upperCloses = 0;
  let reconnectFailures = 0;
  const calls: { method: string; args: unknown[] }[] = [];
  const connection = {
    connectionId: null,
    state: HubConnectionState.Disconnected,
    on() {},
    onreconnecting() {},
    onreconnected() {},
    onclose(handler: typeof close) {
      close = handler;
    },
    async start() {
      connection.state = HubConnectionState.Connected;
    },
    async stop() {
      connection.state = HubConnectionState.Disconnected;
    },
    async invoke(method: string, ...args: unknown[]) {
      calls.push({ method, args });
      if (method === "SubscribeConversation") {
        return {
          activeTurnId: active ? "turn-1" : null,
          throughSequence: 0,
          pendingInteractionIds: [],
        };
      }
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const session = new ExecutionSession(
    {
      onMessage() {},
      onClose() {
        upperCloses++;
      },
      onReconnectFailed() {
        reconnectFailures++;
      },
      onReconnected() {
        restored++;
      },
    },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "flow",
      agentType: 1,
      turnId: "turn-1",
      input: { messageId: "input", author: "$agw", contents: [] },
    });
    active = true;
    connection.state = HubConnectionState.Disconnected;
    close(new Error("Connection lost"));
    assert.equal(session.hasRunningTurn(), true);
    assert.equal(upperCloses, 0, "an active transport close must not reach the UI onClose handler");
    assert.equal(reconnectFailures, 1);
    void session.retryConnection();
    for (let i = 0; i < 40; i++) await Promise.resolve();
    assert.equal(restored, 1);
    assert.deepEqual(
      calls.filter((call) => call.method === "SubscribeConversation").map((call) => call.args[0]),
      [{ resume: null }, { resume: { turnId: "turn-1", cursor: null } }],
    );
    assert.equal(session.hasRunningTurn(), true);
    await session.interrupt();
    assert.deepEqual(calls.at(-1), {
      method: "DispatchCommand",
      args: [{ type: "InterruptCommand", turnId: "turn-1" }],
    });
  } finally {
    await session.dispose();
  }
});

test("human response dispatch binds the nested response to the requested or active execution", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const hubs = replaceExecutionHub(t);
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null },
  );
  const response = { kind: "user-input" as const, interactionId: "input-1", cancelled: true };
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "agent",
      agentType: 0,
      turnId: "active-turn",
      input: { messageId: "input", author: "$agw", contents: [] },
    });
    await session.submitHumanResponse({ response, turnId: undefined });
    await session.submitHumanResponse({ response, turnId: "request-turn" });

    assert.deepEqual(
      hubs[0]!.commands("HumanResponseCommand").map((command) => ({
        type: command.type,
        turnId: command.turnId,
        response: command.response,
      })),
      [
        { type: "HumanResponseCommand", turnId: "active-turn", response },
        { type: "HumanResponseCommand", turnId: "request-turn", response },
      ],
    );
  } finally {
    await session.dispose();
  }
});

test("buildSettingCommand keeps target data out of settings", async () => {
  const { buildSettingCommand } = await import("./execution-hub" + ".ts");

  assert.deepEqual(
    buildSettingCommand({
      projectId: "project-1",
      conversationId: "conversation-1",
      environmentVariables: { TOKEN: "value" },
      permissionMode: "fullAccess",
    }),
    {
      type: "SettingCommand",
      projectId: "project-1",
      conversationId: "conversation-1",
      environmentVariables: { TOKEN: "value" },
      permissionMode: "fullAccess",
    },
  );
});

test("buildSetModeCommand uses the direct execution command protocol", async () => {
  const { buildSetModeCommand } = await import("./execution-hub" + ".ts");

  assert.deepEqual(buildSetModeCommand("agent-1", "execute"), {
    type: "SetModeCommand",
    agentId: "agent-1",
    mode: "execute",
  });
});

test("buildSetPermissionModeCommand uses the dynamic permission protocol", async () => {
  const { buildSetPermissionModeCommand } = await import("./execution-hub" + ".ts");

  assert.deepEqual(buildSetPermissionModeCommand("allowSameArguments"), {
    type: "SetPermissionModeCommand",
    permissionMode: "allowSameArguments",
  });
});

test("getAgentMode reads direct and tool mode status messages", async () => {
  const { getAgentMode } = await import("./execution-hub" + ".ts");
  const directStatus = {
    messageId: "mode-1",
    role: "system" as const,
    author: "$agw",
    contents: [],
    additionalProperties: { type: "mode-status", mode: "plan" },
  };

  assert.equal(getAgentMode(directStatus), "plan");
  assert.equal(
    getAgentMode({
      ...directStatus,
      additionalProperties: { type: "tool-mode-status", mode: "execute" },
    }),
    "execute",
  );
});

test("buildExecCommand includes target and streaming mode", async () => {
  const { buildExecCommand } = await import("./execution-hub" + ".ts");
  const input = { messageId: "message-1", author: "$agw", contents: [] };

  assert.deepEqual(
    buildExecCommand({
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      stream: false,
      input,
    }),
    {
      type: "ExecCommand",
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      stream: false,
      input,
    },
  );
});

test("buildExecCommand includes a durable execution identity when supplied", async () => {
  const { buildExecCommand } = await import("./execution-hub" + ".ts");
  const input = { messageId: "message-1", author: "$agw", contents: [] };

  assert.deepEqual(
    buildExecCommand({
      conversationId: "conversation-1",
      turnId: "turn-1",
      agentId: "agent-1",
      agentType: 0,
      input,
    }),
    {
      type: "ExecCommand",
      conversationId: "conversation-1",
      turnId: "turn-1",
      agentId: "agent-1",
      agentType: 0,
      stream: true,
      input,
    },
  );
});

test("checkpoint commands preserve the exact occurrence identity", async () => {
  const { buildResumeCheckpointCommand, getAgentflowCheckpointMessage } = await import(
    "./execution-hub" + ".ts"
  );

  assert.deepEqual(
    buildResumeCheckpointCommand({
      checkpointOccurrenceId: "occurrence-1",
      resumeTurnId: "turn-2",
      agentflowId: "agentflow-1",
    }),
    {
      type: "ResumeCheckpointCommand",
      checkpointOccurrenceId: "occurrence-1",
      resumeTurnId: "turn-2",
      agentflowId: "agentflow-1",
    },
  );
  assert.deepEqual(
    getAgentflowCheckpointMessage({
      messageId: "checkpoint-message-1",
      author: "Agw",
      role: "assistant",
      contents: [{ type: "TextContent", content: "Review saved" }],
      additionalProperties: {
        type: "agentflow-checkpoint",
        checkpointOccurrenceId: "occurrence-1",
        nodeId: "checkpoint-node",
        nodePath: "nested/checkpoint-node",
        checkpointName: "Review saved",
      },
    }),
    {
      occurrenceId: "occurrence-1",
      nodeId: "checkpoint-node",
      nodePath: "nested/checkpoint-node",
      name: "Review saved",
    },
  );
});

test("execution session keeps tool rendering scope across handler replacement and terminal turns", async () => {
  const { ExecutionHubClient } = await import("./execution-hub" + ".ts");
  const { buildConversationRenderModel } = await import("@agw/chat-core");
  const originalBuild = HubConnectionBuilder.prototype.build;
  let receiveMessage: ((message: AiMessage) => void) | undefined;
  const connection = {
    state: HubConnectionState.Disconnected,
    on: (eventName: string, handler: (message: AiMessage) => void) => {
      if (eventName === "ReceiveMessage") receiveMessage = handler;
    },
    onreconnecting: () => undefined,
    onclose: () => undefined,
    onreconnected: () => undefined,
    start: async () => {
      connection.state = HubConnectionState.Connected;
    },
    stop: async () => {
      connection.state = HubConnectionState.Disconnected;
    },
    invoke: async (methodName: string) =>
      methodName === "SubscribeConversation"
        ? { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] }
        : undefined,
  };
  HubConnectionBuilder.prototype.build = () => connection as never;

  const transportMessages: AiMessage[] = [];
  const attachHandler = () => ({
    onMessage: (message: AiMessage) => transportMessages.push(message),
  });
  const emit = (message: AiMessage) => {
    assert.ok(receiveMessage);
    receiveMessage(message);
  };
  const toolCall = (messageId: string, callId: string, toolName: string) => ({
    messageId,
    role: "assistant",
    author: "agent",
    contents: [
      {
        type: "FunctionCallContent",
        content: "{}",
        additionalProperties: { callId, toolName },
      },
    ],
  });
  const toolResult = (messageId: string, callId: string) => ({
    messageId,
    role: "tool",
    author: "agent",
    contents: [
      {
        type: "FunctionResultContent",
        content: "done",
        additionalProperties: { callId },
      },
    ],
  });
  const turnState = (
    messageId: string,
    type: "agw-turn-start" | "agw-turn-finished",
    additionalProperties: Record<string, unknown> = {},
  ) => ({
    messageId,
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type,
      ...(type === "agw-turn-finished" ? { status: "completed" } : {}),
      ...additionalProperties,
    },
  });

  const client = new ExecutionHubClient(attachHandler(), {
    baseUrl: "https://agw.example.test",
    token: null,
  });

  try {
    await client.configure({ projectId: "project-1", conversationId: "conversation-1" });
    await client.execute({
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      turnId: "turn-1",
      input: { messageId: "user-1", author: "$agw", contents: [] },
    });
    emit(turnState("start-1", "agw-turn-start"));
    emit(toolCall("call-read-1", "Read_1", "Read"));
    emit(toolCall("call-bash-1", "Bash_1", "Bash"));

    client.setHandlers(attachHandler());
    emit(toolResult("result-bash-1", "Bash_1"));
    emit(toolResult("result-read-1", "Read_1"));
    emit(turnState("finished-1", "agw-turn-finished"));

    assert.deepEqual(
      transportMessages.slice(0, 6).map((message) => message.streamingScopeId),
      Array(6).fill("turn-1"),
    );
    assert.deepEqual(
      buildConversationRenderModel(transportMessages).map((item) =>
        item.type === "tool-accordion" ? item.toolName : item.type,
      ),
      ["Read", "Bash"],
    );

    emit({
      messageId: "late-message",
      role: "assistant",
      author: "agent",
      contents: [{ type: "TextContent", content: "late" }],
    });
    assert.equal(transportMessages.at(-1)?.streamingScopeId, "late-message");

    await client.execute({
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      input: { messageId: "user-2", author: "$agw", contents: [] },
    });
    emit(
      turnState("start-2", "agw-turn-start", {
        streamingScopeId: "server-user-2",
      }),
    );
    emit(toolCall("call-read-2", "Read_1", "Read"));
    emit(toolResult("result-read-2", "Read_1"));
    emit(turnState("finished-2", "agw-turn-finished"));

    assert.deepEqual(
      transportMessages.slice(-4).map((message) => message.streamingScopeId),
      Array(4).fill("server-user-2"),
    );
    assert.deepEqual(
      buildConversationRenderModel(transportMessages)
        .filter((item) => item.type === "tool-accordion")
        .map((item) => item.toolName),
      ["Read", "Bash", "Read"],
    );
  } finally {
    await client.dispose();
    HubConnectionBuilder.prototype.build = originalBuild;
  }
});

test("manual reconnect consumes the current attempt and waits on the next after failure", async (t) => {
  const random = t.mock.method(Math, "random", () => 0.5);
  const { ExecutionHubClient } = await import("./execution-hub" + ".ts");
  const originalBuild = HubConnectionBuilder.prototype.build;
  let reconnectPolicy: IRetryPolicy | undefined;
  let reconnectingCallback: (() => void) | undefined;
  let closeCallback: (() => void) | undefined;
  let startCount = 0;
  const connection: {
    state: HubConnectionState;
    on: () => void;
    onreconnecting: (callback: () => void) => void;
    onclose: (callback: () => void) => void;
    onreconnected: () => void;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    invoke: () => Promise<undefined>;
  } = {
    state: HubConnectionState.Disconnected,
    on: () => undefined,
    onreconnecting: (callback) => {
      reconnectingCallback = callback;
    },
    onclose: (callback) => {
      closeCallback = callback;
    },
    onreconnected: () => undefined,
    start: async () => {
      startCount += 1;
      if ([1, 3, 4].includes(startCount)) {
        connection.state = HubConnectionState.Disconnected;
        throw new Error("still offline");
      }
      connection.state = HubConnectionState.Connected;
    },
    stop: async () => {
      connection.state = HubConnectionState.Disconnected;
      closeCallback?.();
    },
    invoke: async () => undefined,
  };
  HubConnectionBuilder.prototype.build = function () {
    reconnectPolicy = (this as unknown as { reconnectPolicy?: IRetryPolicy }).reconnectPolicy;
    return connection as never;
  };

  const reconnectStates: Array<{
    status: "reconnecting" | "failed";
    retryAttempt: number;
    retryDelayMs: number;
  }> = [];
  let reconnectedCount = 0;
  const client = new ExecutionHubClient(
    {
      onMessage: () => undefined,
      onReconnecting: (state: ExecutionReconnectState) => reconnectStates.push(state),
      onReconnectFailed: (state: ExecutionReconnectState) => reconnectStates.push(state),
      onReconnected: () => {
        reconnectedCount += 1;
      },
    },
    { baseUrl: "https://agw.example.test", token: null },
  );

  try {
    assert.ok(reconnectPolicy);
    const scheduledDelayMs = reconnectPolicy.nextRetryDelayInMilliseconds({
      previousRetryCount: 2,
      elapsedMilliseconds: 7_000,
      retryReason: new Error("offline"),
    });
    assert.equal(scheduledDelayMs, 3_300);
    assert.equal(random.mock.callCount(), 1, "schedule samples jitter once");
    connection.state = HubConnectionState.Reconnecting;
    reconnectingCallback?.();
    assert.deepEqual(reconnectStates.at(-1), {
      status: "reconnecting",
      retryAttempt: 3,
      retryDelayMs: 3_300,
    });

    assert.equal(
      reconnectStates.at(-1)?.retryDelayMs,
      scheduledDelayMs,
      "UI uses the actual scheduled delay",
    );
    const reconnectCycle = client.retryConnection();
    for (let index = 0; index < 20; index += 1) {
      if (reconnectStates.at(-1)?.retryAttempt === 4) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    assert.equal(startCount, 1);
    assert.deepEqual(reconnectStates.slice(-2), [
      { status: "reconnecting", retryAttempt: 3, retryDelayMs: 0 },
      { status: "reconnecting", retryAttempt: 4, retryDelayMs: 5_500 },
    ]);

    const continuedCycle = client.retryConnection();
    await Promise.all([reconnectCycle, continuedCycle]);

    assert.equal(startCount, 2);
    assert.deepEqual(reconnectStates.at(-1), {
      status: "reconnecting",
      retryAttempt: 4,
      retryDelayMs: 0,
    });
    assert.equal(reconnectedCount, 1);

    reconnectPolicy.nextRetryDelayInMilliseconds({
      previousRetryCount: 9,
      elapsedMilliseconds: 44_000,
      retryReason: new Error("offline again"),
    });
    connection.state = HubConnectionState.Reconnecting;
    reconnectingCallback?.();
    const lastAttempt = client.retryConnection();
    await lastAttempt;

    assert.equal(startCount, 3);
    assert.deepEqual(reconnectStates.at(-1), {
      status: "failed",
      retryAttempt: 10,
      retryDelayMs: 0,
    });

    const restartedCycle = client.retryConnection();
    for (let index = 0; index < 20; index += 1) {
      if (reconnectStates.at(-1)?.retryAttempt === 2) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    assert.equal(startCount, 4);
    assert.deepEqual(reconnectStates.slice(-2), [
      { status: "reconnecting", retryAttempt: 1, retryDelayMs: 0 },
      { status: "reconnecting", retryAttempt: 2, retryDelayMs: 2_200 },
    ]);

    const restartedAndContinuedCycle = client.retryConnection();
    await Promise.all([restartedCycle, restartedAndContinuedCycle]);
    assert.equal(startCount, 5);
    assert.equal(reconnectedCount, 2);
  } finally {
    await client.dispose();
    HubConnectionBuilder.prototype.build = originalBuild;
  }
});

test("start reconciliation rejects a hub refusal and resumes an accepted turn", async (t) => {
  const { ExecutionSession, ExecutionStartRejectedError } = await import("./execution-session.ts");
  let missing = true;
  const connections = replaceExecutionHub(t, {
    onInvoke({ method, args }, connection) {
      if (method === "SubscribeConversation") {
        const request = args[0] as { resume: { turnId: string; cursor: string | null } | null };
        return {
          activeTurnId: request.resume?.turnId ?? null,
          throughSequence: 1,
          pendingInteractionIds: [],
        };
      }
      if (method !== "DispatchCommand") return;
      const command = args[0] as { type: string; turnId: string };
      if (command.type === "ExecCommand") {
        if (missing) throw new Error("HubException: 4090021: busy");
        connection.receive({
          messageId: "turn-start",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-start",
            turnId: command.turnId,
            turnSequence: 1,
            streamingScopeId: command.turnId,
          },
        });
        throw new Error("start acknowledgement lost");
      }
    },
  });
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null },
  );
  const request = {
    conversationId: "conversation",
    agentId: "agent",
    agentType: 0,
    turnId: "turn-1",
    input: { messageId: "input", author: "$agw", contents: [] },
  };
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await assert.rejects(session.execute(request), ExecutionStartRejectedError);
    assert.equal(session.hasRunningTurn(), false);

    missing = false;
    await session.execute({ ...request, turnId: "turn-2" });
    assert.equal(session.hasRunningTurn(), true);
    assert.deepEqual(
      connections[0]!.invocations
        .filter(({ method }) => method === "SubscribeConversation")
        .map(({ args }) => args[0]),
      [{ resume: null }, { resume: { turnId: "turn-2", cursor: "1" } }],
    );
  } finally {
    await session.dispose();
  }
});

const nodeStatusSnapshot = {
  turnId: "turn-1",
  agentflowId: "flow",
  agentflowRevision: 3,
  statuses: [{ nodeId: "a", status: "running", interactionId: null }],
};

const nodeSnapshotEvent = {
  type: "agentflow-node-snapshot",
  turnId: "turn-1",
  agentflowId: "flow",
  agentflowRevision: 3,
  statuses: [{ type: "agentflow-node-status", nodeId: "a", status: "running" }],
};

const subscriptionSetting = { projectId: "project-1", conversationId: "conversation-1" };

async function createConversationResubscriptionSession(
  t: TestContext,
  cursor: string | null,
  snapshot: unknown,
) {
  const { ExecutionSession } = await import("./execution-session.ts");
  const events: (string | ExecutionStatusEvent)[] = [];
  const connections = replaceExecutionHub(t, {
    onInvoke({ method, args }) {
      if (method === "GetAgentflowNodeStatuses") return snapshot;
      if (method === "SubscribeConversation") {
        const request = args[0] as { resume: { turnId: string } | null };
        events.push("SubscribeConversation");
        return {
          activeTurnId: request.resume?.turnId ?? null,
          throughSequence: Number(cursor ?? 0),
          pendingInteractionIds: [],
        };
      }
    },
  });
  const session = new ExecutionSession(
    {
      onMessage() {},
      onStatus: (status) => events.push(status),
      onTurnRestoring: (turnId) => events.push(`TurnRestoring:${turnId}`),
      onReconnectFailed: () => events.push("ReconnectFailed"),
    },
    { baseUrl: "https://agw.test", token: null },
  );
  t.after(() => session.dispose());
  await session.configure(subscriptionSetting);
  await session.execute({
    conversationId: subscriptionSetting.conversationId,
    agentId: "flow",
    agentType: 1,
    turnId: "turn-1",
    input: { messageId: "input", author: "$agw", contents: [] },
  });
  if (cursor !== null) {
    for (let turnSequence = 1; turnSequence <= Number(cursor); turnSequence++) {
      connections[0]!.receive({
        messageId: `position-${turnSequence}`,
        role: "assistant",
        contents: [],
        additionalProperties: { turnId: "turn-1", turnSequence },
      });
    }
  }
  events.length = 0;
  connections[0]!.reconnect();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (events.includes("SubscribeConversation") || events.includes("ReconnectFailed")) break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { session, connections, events };
}

test("a reconnect with a cursor reads the node snapshot before resubscribing", async (t) => {
  const { connections, events } = await createConversationResubscriptionSession(
    t,
    "9",
    nodeStatusSnapshot,
  );

  assert.deepEqual(events, ["TurnRestoring:turn-1", nodeSnapshotEvent, "SubscribeConversation"]);
  const calls = connections[0]!.invocations;
  const snapshotIndex = calls.findIndex(({ method }) => method === "GetAgentflowNodeStatuses");
  assert.deepEqual(calls[snapshotIndex]?.args, ["project-1", "conversation-1", "turn-1"]);
  assert.ok(
    snapshotIndex <
      calls.findIndex(
        ({ method, args }) =>
          method === "SubscribeConversation" && (args[0] as { resume: unknown }).resume !== null,
      ),
  );
  assert.deepEqual(
    calls.find(
      ({ method, args }) =>
        method === "SubscribeConversation" && (args[0] as { resume: unknown }).resume !== null,
    )?.args,
    [{ resume: { turnId: "turn-1", cursor: "9" } }],
  );
});

test("a reconnect ignores a node snapshot for another turn", async (t) => {
  const { connections, events } = await createConversationResubscriptionSession(t, "9", {
    ...nodeStatusSnapshot,
    turnId: "another-turn",
  });

  assert.ok(
    connections[0]!.invocations.some(({ method }) => method === "GetAgentflowNodeStatuses"),
  );
  assert.deepEqual(events, ["TurnRestoring:turn-1", "SubscribeConversation"]);
});

test("a new subscription relies on replay without a cursor", async (t) => {
  const { connections, events } = await createConversationResubscriptionSession(
    t,
    null,
    nodeStatusSnapshot,
  );

  assert.deepEqual(events, ["SubscribeConversation"]);
  assert.equal(
    connections[0]!.invocations.some(({ method }) => method === "GetAgentflowNodeStatuses"),
    false,
  );
});

test("a malformed node snapshot fails conversation resubscription", async (t) => {
  const { connections, events } = await createConversationResubscriptionSession(t, "9", {
    turnId: "turn-1",
  });

  assert.deepEqual(events, ["TurnRestoring:turn-1", "ReconnectFailed"]);
  assert.deepEqual(
    connections[0]!.invocations
      .filter(({ method }) => method === "SubscribeConversation")
      .map(({ args }) => args[0]),
    [{ resume: null }],
  );
});

test("getTurnFinishedStatus reads terminal AgwMessage", async () => {
  const { getTurnFinishedStatus } = await import("./execution-hub" + ".ts");

  assert.equal(
    getTurnFinishedStatus({
      messageId: "message-1",
      role: "system",
      author: "$agw",
      contents: [],
      additionalProperties: { type: "agw-turn-finished", status: "interrupted" },
    }),
    "interrupted",
  );
  assert.equal(
    getTurnFinishedStatus({
      messageId: "message-2",
      role: "assistant",
      author: "agent",
      contents: [],
    }),
    null,
  );
});

test("getPendingInteraction parses a structured question interaction", async () => {
  const { getPendingInteraction } = await import("./execution-hub" + ".ts");

  const request = getPendingInteraction({
    messageId: "interaction-message-1",
    role: "system",
    author: "Agw",
    contents: [{ type: "TextContent", content: "Input needed" }],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        interactionId: "interaction-1",
        source: { toolName: "ask_user_question", callId: "call-1" },
        prompt: "Choose before continuing.",
        inputKind: "questions",
        payload: {
          questions: [
            {
              question: "Which database?",
              header: "Database",
              multiSelect: false,
              options: [
                { label: "PostgreSQL", description: "Use the production database." },
                { label: "SQLite", description: "Use a local database." },
              ],
            },
          ],
        },
      },
      streamingScopeId: "user-message-1",
    },
  });

  assert.deepEqual(request, {
    kind: "user-input",
    interactionId: "interaction-1",
    source: { toolName: "ask_user_question", callId: "call-1" },
    prompt: "Choose before continuing.",
    inputKind: "questions",
    payload: {
      questions: [
        {
          question: "Which database?",
          header: "Database",
          multiSelect: false,
          options: [
            { label: "PostgreSQL", description: "Use the production database." },
            { label: "SQLite", description: "Use a local database." },
          ],
        },
      ],
    },
    questions: [
      {
        question: "Which database?",
        header: "Database",
        multiSelect: false,
        allowOther: true,
        secret: false,
        options: [
          { label: "PostgreSQL", description: "Use the production database." },
          { label: "SQLite", description: "Use a local database." },
        ],
      },
    ],
    streamingScopeId: "user-message-1",
  });
});

test("getMessageStreamingScopeId keeps a restored turn bound to its original user message", async () => {
  const { getMessageStreamingScopeId } = await import("./execution-hub" + ".ts");

  assert.equal(
    getMessageStreamingScopeId({
      messageId: "server-b-turn-start",
      role: "system",
      author: "$agw-server",
      contents: [],
      additionalProperties: {
        type: "agw-turn-start",
        turnId: "turn-1",
        turnSequence: 1,
        streamingScopeId: "user-message-1",
      },
    }),
    "user-message-1",
  );
});

test("getPendingInteraction parses a mode change interaction", async () => {
  const { getPendingInteraction } = await import("./execution-hub" + ".ts");

  const request = getPendingInteraction({
    messageId: "mode-interaction-message-1",
    role: "system",
    author: "Agw",
    contents: [{ type: "TextContent", content: "Confirm mode change" }],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        interactionId: "mode-interaction-1",
        source: { toolName: "mode_set", callId: "mode-call-1" },
        prompt: "The agent wants to switch to Execute mode.",
        inputKind: "mode-change",
        payload: { mode: "execute" },
      },
    },
  });

  assert.deepEqual(request, {
    kind: "user-input",
    interactionId: "mode-interaction-1",
    source: { toolName: "mode_set", callId: "mode-call-1" },
    prompt: "The agent wants to switch to Execute mode.",
    inputKind: "mode-change",
    payload: { mode: "execute" },
    modeChange: { mode: "execute" },
  });
});

test("waitForExecutionTerminal times out when execution never emits a terminal message", async () => {
  const { waitForExecutionTerminal } = await import("./execution-hub" + ".ts");

  await assert.rejects(
    waitForExecutionTerminal(Promise.resolve(), new Promise<void>(() => undefined), 5),
    /Timed out waiting for execution to stop/,
  );
});

test("buildExecutionHubOptions uses the selected desktop Server and token", async () => {
  const { buildExecutionHubOptions } = await import("./execution-hub" + ".ts");

  const result = buildExecutionHubOptions({
    baseUrl: "https://agw.example.test/",
    token: "agw_remote-token",
  });

  assert.equal(result.url, "https://agw.example.test/api/hubs/exec");
  assert.equal(await result.options.accessTokenFactory?.(), "agw_remote-token");
  assert.equal(result.options.skipNegotiation, true);
  assert.equal(result.options.withCredentials, false);
});

test("execution reconnect uses the configured retry schedule and then stops", async (t) => {
  t.mock.method(Math, "random", () => 0);
  const { executionReconnectDelaysMs, getExecutionReconnectDelay, isExecutionReconnectExhausted } =
    await import("./execution-hub" + ".ts");

  assert.deepEqual(
    [...executionReconnectDelaysMs],
    [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 34_000, 55_000, 60_000],
  );
  assert.deepEqual(
    Array.from({ length: executionReconnectDelaysMs.length + 1 }, (_, retryCount) =>
      getExecutionReconnectDelay(retryCount),
    ),
    [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 34_000, 55_000, 60_000, null],
  );
  assert.equal(
    isExecutionReconnectExhausted({
      status: "reconnecting",
      retryAttempt: executionReconnectDelaysMs.length,
      retryDelayMs: 0,
    }),
    true,
  );
  assert.equal(
    isExecutionReconnectExhausted({
      status: "failed",
      retryAttempt: executionReconnectDelaysMs.length,
      retryDelayMs: 0,
    }),
    false,
  );
});

test("subscription results preserve non-superseded lifecycle messages received during the call", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const syncResults: { activeTurnId: string | null }[] = [];
  let reconnected = false;
  const connections = replaceExecutionHub(t, {
    onInvoke({ method, args }, connection) {
      if (method !== "SubscribeConversation") return undefined;
      const request = args[0] as { resume: { turnId: string } | null };
      if (request.resume) {
        connection.receive({
          messageId: "turn-start",
          role: "system",
          contents: [],
          additionalProperties: { type: "agw-turn-start", turnId: "turn-1", turnSequence: 1 },
        });
        connection.receive({
          messageId: "turn-finished",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-finished",
            status: "completed",
            turnId: "turn-1",
            turnSequence: 2,
          },
        });
        return { activeTurnId: "turn-1", throughSequence: 2, pendingInteractionIds: [] };
      }
      return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
    },
  });
  const session = new ExecutionSession(
    {
      onMessage() {},
      onInteractionsSynced: (result) => syncResults.push(result),
      onReconnected: () => {
        reconnected = true;
      },
    },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "agent",
      agentType: 0,
      turnId: "turn-1",
      input: { messageId: "input", author: "$agw", contents: [] },
    });
    connections[0]!.reconnect();
    for (let attempt = 0; attempt < 50 && !reconnected; attempt++) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    assert.equal(reconnected, true);
    assert.equal(session.hasRunningTurn(), false);
    assert.deepEqual(syncResults.at(-1), {
      activeTurnId: "turn-1",
      throughSequence: 2,
      pendingInteractionIds: [],
    });
  } finally {
    await session.dispose();
  }
});

test("superseded lifecycle replay leaves the returned active turn authoritative", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  let subscriptions = 0;
  replaceExecutionHub(t, {
    onInvoke({ method }, connection) {
      if (method !== "SubscribeConversation") return undefined;
      subscriptions++;
      if (subscriptions === 1) {
        return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
      }
      connection.receive({
        messageId: "old-turn-start",
        role: "system",
        contents: [],
        additionalProperties: {
          type: "agw-turn-start",
          turnId: "old-turn",
          turnSequence: 1,
          superseded: true,
        },
      });
      connection.receive({
        messageId: "old-turn-finished",
        role: "system",
        contents: [],
        additionalProperties: {
          type: "agw-turn-finished",
          status: "completed",
          turnId: "old-turn",
          turnSequence: 2,
          superseded: true,
        },
      });
      return { activeTurnId: "new-turn", throughSequence: 1, pendingInteractionIds: [] };
    },
  });
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    const setting = { projectId: "project", conversationId: "conversation" };
    await session.configure(setting);
    await session.configure(setting);

    assert.equal(session.hasRunningTurn(), true);
    assert.equal(subscriptions, 2);
  } finally {
    await session.dispose();
  }
});

test("a finish for the requested turn remains recognized after another turn finishes", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  let subscriptions = 0;
  replaceExecutionHub(t, {
    onInvoke({ method, args }, connection) {
      if (method === "SubscribeConversation") {
        subscriptions++;
        if (subscriptions === 1) {
          return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
        }
        connection.receive({
          messageId: "requested-turn-finished",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-finished",
            status: "completed",
            turnId: "requested-turn",
            turnSequence: 2,
          },
        });
        connection.receive({
          messageId: "other-turn-start",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-start",
            turnId: "other-turn",
            turnSequence: 1,
          },
        });
        connection.receive({
          messageId: "other-turn-finished",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-finished",
            status: "completed",
            turnId: "other-turn",
            turnSequence: 2,
          },
        });
        return { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };
      }
      if (method === "DispatchCommand" && (args[0] as { type?: string }).type === "ExecCommand") {
        connection.receive({
          messageId: "requested-turn-start",
          role: "system",
          contents: [],
          additionalProperties: {
            type: "agw-turn-start",
            turnId: "requested-turn",
            turnSequence: 1,
          },
        });
        throw new Error("start acknowledgement lost");
      }
      return undefined;
    },
  });
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "agent",
      agentType: 0,
      turnId: "requested-turn",
      input: { messageId: "input", author: "$agw", contents: [] },
    });

    assert.equal(session.hasRunningTurn(), false);
    assert.equal(subscriptions, 2);
  } finally {
    await session.dispose();
  }
});

test("messages at or before the confirmed turn cursor are dropped", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const connections = replaceExecutionHub(t);
  const received: string[] = [];
  const session = new ExecutionSession(
    { onMessage: (message) => received.push(message.messageId) },
    { baseUrl: "https://agw.test", token: null },
  );
  const message = (turnSequence: number) => ({
    messageId: `message-${turnSequence}`,
    role: "assistant",
    contents: [],
    additionalProperties: { turnId: "turn-1", turnSequence },
  });
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "agent",
      agentType: 0,
      turnId: "turn-1",
      input: { messageId: "input", author: "$agw", contents: [] },
    });
    connections[0]!.receive(message(1));
    connections[0]!.receive(message(2));
    connections[0]!.receive(message(2));

    assert.deepEqual(received, ["message-1", "message-2"]);
  } finally {
    await session.dispose();
  }
});

test("a Steer travels as a SteerCommand over the hub and a Hub rejection reaches onSteerRejected", async (t) => {
  // Arrange
  const { ExecutionSession } = await import("./execution-session.ts");
  const { ExecutionSessionManager } = await import("./execution-session-manager.ts");
  let rejectSteer = false;
  const hubs = replaceExecutionHub(t, {
    onInvoke({ method, args }) {
      if (method === "DispatchCommand" && (args[0] as { type: string }).type === "SteerCommand") {
        if (rejectSteer)
          throw new Error(
            "An unexpected error occurred invoking 'DispatchCommand' on the server. HubException: 4000079: Steering is not supported.",
          );
      }
      return undefined;
    },
  });
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(handlers, {
        baseUrl: "https://agw.test",
        token: null,
      }),
  );
  const key = { serverId: "server", projectId: "project", conversationId: "conversation" };
  const rejected: string[] = [];
  const handle = manager.attach(key, {
    onMessage: () => undefined,
    onSteerRejected: (event) =>
      rejected.push(
        "input" in event ? event.input.text : `${event.submission.text}: ${event.error.message}`,
      ),
  });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  try {
    await handle.configure({ projectId: "project", conversationId: "conversation" });
    assert.equal(handle.submit(createSubmission("first")), "started");
    await settle();
    const hub = hubs[0]!;
    const turnId = hub.commands("ExecCommand")[0]!.turnId as string;
    hub.receive({
      messageId: "start",
      role: "system",
      contents: [],
      additionalProperties: {
        type: "agw-turn-start",
        conversationId: "conversation",
        turnId,
        agentId: "agent",
        agentType: "agent",
      },
    });

    // Act
    assert.equal(handle.submit(createSubmission("go left"), "steer"), "steering");
    await settle();

    // Assert: the wire shape, then the accepted record.
    const [command] = hub.commands("SteerCommand");
    assert.ok(command);
    assert.equal(command.conversationId, "conversation");
    assert.equal(command.turnId, turnId);
    const steerId = command.steerId as string;
    assert.equal((command.input as { messageId: string }).messageId, steerId);
    assert.equal(handle.getQueue().steers[0]?.status, "accepted");

    hub.receive({
      messageId: "delivered",
      role: "system",
      contents: [],
      additionalProperties: { type: "steer-delivered", turnId, steerId, stepIndex: 1 },
    });
    assert.deepEqual(handle.getQueue().steers, []);

    rejectSteer = true;
    handle.submit(createSubmission("rejected"), "steer");
    await settle();
    assert.equal(rejected.length, 1);
    assert.match(rejected[0]!, /^rejected: .*HubException: 4000079/u);
    assert.deepEqual(handle.getQueue().steers, []);
    assert.deepEqual(handle.getQueue().items, []);
  } finally {
    await handle.dispose();
  }
});
