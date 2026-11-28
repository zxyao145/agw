import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { HubConnectionBuilder, HubConnectionState, type IRetryPolicy } from "@microsoft/signalr";
import type { AiMessage } from "@agw/api";
import { createUserMessage } from "@agw/chat-core";
import type { ExecutionStatusEvent } from "@agw/execution-core";
import { replaceExecutionHub } from "@agw/test-harness";
import type { ExecutionReconnectState } from "./execution-hub";
import type { ExecutionSubmission } from "./execution-queue";
import type { SubmissionReturnedEvent } from "./execution-session-manager";

function createSubmission(text: string): ExecutionSubmission {
  return {
    target: { agentId: "agent", agentType: 0 },
    text,
    attachments: [],
    fileCommentCount: 0,
    createMessage: (value, messageId) => ({ ...createUserMessage(value, []), messageId }),
  };
}

test("missing execution provider capability fails configuration without dispatching settings", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const calls: string[] = [];
  let failures = 0;
  const connection = {
    state: HubConnectionState.Connected,
    on() {},
    onclose() {},
    onreconnecting() {},
    onreconnected() {},
    async start() {},
    async stop() {},
    async invoke(method: string) {
      calls.push(method);
      throw new Error("Unknown hub method GetExecutionProvider");
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const session = new ExecutionSession(
    {
      onMessage() {},
      onReconnectFailed() {
        failures++;
      },
    },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
  );
  try {
    await assert.rejects(
      session.configure({ projectId: "project", conversationId: "conversation" }),
      /Unknown hub method/,
    );
    assert.deepEqual(calls, ["GetExecutionProvider"]);
    assert.equal(failures, 1);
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
      if (method === "GetExecutionProvider") return "InProcess";
      if (method === "FindInProcessExecution") return null;
      if (method === "GetAgentflowCheckpoints") return [];
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const session = new ExecutionSession(
    { onMessage() {}, onReconnectFailed: (state) => failures.push(state) },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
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

test("Retry recovers a WebSocket-only Agentflow turn when SignalR has no connectionId", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let close!: (error: Error) => void;
  let active = false;
  let restored = 0;
  let stops = 0;
  let upperCloses = 0;
  let reconnectFailures = 0;
  const recoveryCalls: unknown[][] = [];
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
      stops++;
      connection.state = HubConnectionState.Disconnected;
    },
    async invoke(method: string, ...args: unknown[]) {
      if (method === "GetExecutionProvider") return "InProcess";
      if (method === "FindInProcessExecution") return active ? "original-connection" : null;
      if (method === "GetAgentflowNodeStatuses") return null;
      if (method === "RecoverInProcessExecution") {
        recoveryCalls.push(args);
        return active;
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
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    await session.execute({
      conversationId: "conversation",
      agentId: "flow",
      agentType: 1,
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
    assert.equal(stops, 0);
    assert.deepEqual(recoveryCalls, [["original-connection", false]]);
    assert.equal(session.hasRunningTurn(), true);
    await session.interrupt();
    assert.deepEqual(recoveryCalls.at(-1), ["original-connection", true]);

    // A later turn also has no negotiated ID; it may finish while disconnected.
    active = false;
    await session.interrupt();
    const restoredBeforeNextTurn = restored;
    await session.execute({
      conversationId: "conversation",
      agentId: "flow",
      agentType: 1,
      input: { messageId: "next-input", author: "$agw", contents: [] },
    });
    connection.state = HubConnectionState.Disconnected;
    close(new Error("Connection lost after completion"));
    await session.retryConnection();
    assert.equal(restored, restoredBeforeNextTurn + 1);
    assert.equal(session.hasRunningTurn(), false);
    assert.equal(stops, 0);
  } finally {
    await session.dispose();
  }
});

test("human response dispatch binds the nested response to the requested or active execution", async () => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const commands: unknown[] = [];
  const session = Object.assign(Object.create(ExecutionSession.prototype), {
    activeTurnId: "active-turn",
    dispatch: async (command: unknown) => {
      commands.push(command);
    },
  }) as InstanceType<typeof ExecutionSession>;
  const response = { kind: "user-input" as const, interactionId: "input-1", cancelled: true };

  await session.submitHumanResponse({ response, turnId: undefined });
  await session.submitHumanResponse({ response, turnId: "request-turn" });

  assert.deepEqual(commands, [
    { type: "HumanResponseCommand", turnId: "active-turn", response },
    { type: "HumanResponseCommand", turnId: "request-turn", response },
  ]);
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

test("buildSubscribeTurnCommand resumes a Redis stream cursor", async () => {
  const { buildSubscribeTurnCommand } = await import("./execution-hub" + ".ts");

  assert.deepEqual(buildSubscribeTurnCommand("turn-1", "3-9"), {
    type: "SubscribeTurnCommand",
    turnId: "turn-1",
    cursor: "3-9",
  });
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
        checkpointName: "Review saved",
      },
    }),
    {
      occurrenceId: "occurrence-1",
      nodeId: "checkpoint-node",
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
      methodName === "GetExecutionProvider"
        ? "InProcess"
        : methodName === "FindInProcessExecution"
          ? null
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
    attachmentStore: null,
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
    { baseUrl: "https://agw.example.test", token: null, attachmentStore: null },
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

test("durable attachment detection connects only for a valid persisted execution", async () => {
  const { getDurableExecutionStorageKey, hasPersistedDurableExecution } = await import(
    "./execution-hub" + ".ts"
  );
  const values = new Map<string, string>();
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  try {
    const runtime = { baseUrl: "https://agw.example.test", token: null };
    const setting = { projectId: "project-1", conversationId: "conversation-1" };
    assert.equal(hasPersistedDurableExecution(setting, runtime), false);

    const key = getDurableExecutionStorageKey(runtime, setting);
    values.set(key, JSON.stringify({ turnId: "", cursor: "1" }));
    assert.equal(hasPersistedDurableExecution(setting, runtime), false);

    values.set(key, JSON.stringify({ turnId: "turn-1", cursor: "9" }));
    assert.equal(hasPersistedDurableExecution(setting, runtime), true);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});

test("durable attachment migration moves the context record to the conversation key", async () => {
  const { getDurableExecutionStorageKey, migrateDurableExecutionAttachment } =
    await import("./execution-session.ts");
  const values = new Map<string, string>();
  const attachmentStore = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const runtime = { baseUrl: "https://agw.example.test/", token: null, attachmentStore };
  const conversation = {
    projectId: "project-1",
    conversationId: "conversation-1",
    contextId: "context-1",
  };
  const contextKey = `agw:durable-execution:v1:${JSON.stringify([
    "https://agw.example.test",
    "project-1",
    "context-1",
  ])}`;
  const conversationKey = getDurableExecutionStorageKey(runtime, conversation);

  // A context record moves with its turnId and cursor, and the old record is removed.
  values.set(contextKey, JSON.stringify({ turnId: "turn-1", cursor: "7" }));
  migrateDurableExecutionAttachment(conversation, runtime);
  assert.deepEqual(JSON.parse(values.get(conversationKey) ?? "null"), {
    turnId: "turn-1",
    cursor: "7",
  });
  assert.equal(values.has(contextKey), false);

  // A newer record under the conversation key wins; the old record is still removed.
  values.set(contextKey, JSON.stringify({ turnId: "turn-old", cursor: "1" }));
  migrateDurableExecutionAttachment(conversation, runtime);
  assert.equal(JSON.parse(values.get(conversationKey) ?? "null").turnId, "turn-1");
  assert.equal(values.has(contextKey), false);

  // A failed write keeps the old record for the next attempt.
  values.delete(conversationKey);
  values.set(contextKey, JSON.stringify({ turnId: "turn-2", cursor: null }));
  const failingRuntime = {
    ...runtime,
    attachmentStore: {
      ...attachmentStore,
      setItem: () => {
        throw new Error("quota exceeded");
      },
    },
  };
  assert.throws(() => migrateDurableExecutionAttachment(conversation, failingRuntime), /quota/);
  assert.equal(values.has(contextKey), true);

  // Mobile has no attachment store and nothing to migrate.
  migrateDurableExecutionAttachment(conversation, { ...runtime, attachmentStore: null });
  assert.equal(values.has(contextKey), true);
});

test("durable start reconciliation confirms rejection or subscribes from the confirmed cursor", async (t) => {
  const { ExecutionSession, ExecutionStartRejectedError } = await import("./execution-session.ts");
  let missing = true;
  const connections = replaceExecutionHub(t, {
    provider: "Distributed",
    onInvoke({ method, args }, connection) {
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
      if (command.type === "SubscribeTurnCommand" && missing)
        throw new Error("HubException: 4040011: Durable execution was not found.");
    },
  });
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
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
      connections[0]!.commands("SubscribeTurnCommand").map((command) => command.cursor),
      [undefined, "1"],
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

const recoverySetting = { projectId: "project-1", conversationId: "conversation-1" };

async function createDurableNodeRecoverySession(
  t: TestContext,
  cursor: string | null,
  snapshot: unknown,
) {
  const { ExecutionSession, getDurableExecutionStorageKey } =
    await import("./execution-session.ts");
  const events: (string | ExecutionStatusEvent)[] = [];
  const connections = replaceExecutionHub(t, {
    provider: "Distributed",
    onInvoke({ method, args }) {
      if (method === "GetAgentflowNodeStatuses") return snapshot;
      if (
        method === "DispatchCommand" &&
        (args[0] as { type: string }).type === "SubscribeTurnCommand"
      ) {
        events.push("SubscribeTurnCommand");
      }
    },
  });
  const runtime = { baseUrl: "https://agw.test", token: null };
  const values = new Map([
    [
      getDurableExecutionStorageKey(runtime, recoverySetting),
      JSON.stringify({ turnId: "turn-1", cursor }),
    ],
  ]);
  const session = new ExecutionSession(
    {
      onMessage() {},
      onStatus: (status) => events.push(status),
      onTurnRestoring: (turnId) => events.push(`TurnRestoring:${turnId}`),
    },
    {
      ...runtime,
      attachmentStore: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: (key) => values.delete(key),
      },
    },
  );
  t.after(() => session.dispose());
  return { session, connections, events };
}

test("durable restore with a cursor delivers the node snapshot before resubscribing", async (t) => {
  const { session, connections, events } = await createDurableNodeRecoverySession(
    t,
    "9",
    nodeStatusSnapshot,
  );

  await session.configure(recoverySetting);

  assert.deepEqual(events, ["TurnRestoring:turn-1", nodeSnapshotEvent, "SubscribeTurnCommand"]);
  const calls = connections[0]!.invocations;
  const snapshotIndex = calls.findIndex(({ method }) => method === "GetAgentflowNodeStatuses");
  assert.deepEqual(calls[snapshotIndex]?.args, ["project-1", "conversation-1", "turn-1"]);
  assert.ok(
    snapshotIndex <
      calls.findIndex(
        ({ method, args }) =>
          method === "DispatchCommand" &&
          (args[0] as { type: string }).type === "SubscribeTurnCommand",
      ),
  );
});

test("durable restore ignores a snapshot of another turn", async (t) => {
  const { session, connections, events } = await createDurableNodeRecoverySession(t, "9", {
    ...nodeStatusSnapshot,
    turnId: "another-turn",
  });

  await session.configure(recoverySetting);

  assert.ok(
    connections[0]!.invocations.some(({ method }) => method === "GetAgentflowNodeStatuses"),
  );
  assert.deepEqual(events, ["TurnRestoring:turn-1", "SubscribeTurnCommand"]);
});

test("durable restore without a cursor relies on replay for the turn start and node statuses", async (t) => {
  const { session, connections, events } = await createDurableNodeRecoverySession(
    t,
    null,
    nodeStatusSnapshot,
  );

  await session.configure(recoverySetting);

  assert.deepEqual(events, ["SubscribeTurnCommand"]);
  assert.equal(
    connections[0]!.invocations.some(({ method }) => method === "GetAgentflowNodeStatuses"),
    false,
  );
});

test("a malformed node snapshot fails the restore", async (t) => {
  const { session, events } = await createDurableNodeRecoverySession(t, "9", { turnId: "turn-1" });

  await assert.rejects(session.configure(recoverySetting), TypeError);
  assert.deepEqual(events, ["TurnRestoring:turn-1"]);
});

test("in-process recovery delivers a node snapshot on every active poll", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: ExecutionStatusEvent[] = [];
  const connections = replaceExecutionHub(t, {
    provider: "InProcess",
    onInvoke({ method }) {
      if (method === "FindInProcessExecution") return "original-connection";
      if (method === "RecoverInProcessExecution") return true;
      if (method === "GetAgentflowNodeStatuses") return nodeStatusSnapshot;
    },
  });
  const session = new ExecutionSession(
    { onMessage() {}, onStatus: (status) => events.push(status) },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
  );
  t.after(() => session.dispose());

  await session.configure(recoverySetting);
  assert.deepEqual(events, [nodeSnapshotEvent]);
  assert.deepEqual(
    connections[0]!.invocations.find(({ method }) => method === "GetAgentflowNodeStatuses")?.args,
    ["project-1", "conversation-1", null],
  );
  t.mock.timers.tick(1000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(events, [nodeSnapshotEvent, nodeSnapshotEvent]);

  await session.interrupt();
  assert.deepEqual(connections[0]!.invocations.at(-1), {
    method: "RecoverInProcessExecution",
    args: ["original-connection", true],
  });
  assert.equal(events.length, 2);
});

test("in-process recovery ignores a snapshot after another connection takes over the conversation", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const events: ExecutionStatusEvent[] = [];
  let activeConnection = "original-connection";
  replaceExecutionHub(t, {
    provider: "InProcess",
    onInvoke({ method }) {
      if (method === "FindInProcessExecution") return activeConnection;
      if (method === "RecoverInProcessExecution") return true;
      if (method === "GetAgentflowNodeStatuses") {
        activeConnection = "replacement-connection";
        return nodeStatusSnapshot;
      }
    },
  });
  const session = new ExecutionSession(
    { onMessage() {}, onStatus: (status) => events.push(status) },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
  );
  t.after(() => session.dispose());

  await session.configure(recoverySetting);

  assert.deepEqual(events, []);
});

test("durable configure resumes its cursor, clears 404, and preserves temporary failures", async () => {
  const { ExecutionHubClient, getDurableExecutionStorageKey, hasPersistedDurableExecution } =
    await import("./execution-hub" + ".ts");
  const values = new Map<string, string>();
  const originalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalBuild = HubConnectionBuilder.prototype.build;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });

  const runtime = { baseUrl: "https://agw.example.test", token: null };
  const setting = { projectId: "project-1", conversationId: "conversation-1" };
  const storageKey = getDurableExecutionStorageKey(runtime, setting);

  const createConnection = (
    subscribe: (
      command: { turnId: string; cursor?: string },
      emitMessage: (message: unknown) => void,
    ) => Promise<void>,
  ) => {
    const commands: Array<{ type: string; turnId?: string; cursor?: string }> = [];
    let receiveMessage: ((message: unknown) => void) | undefined;
    const connection = {
      state: HubConnectionState.Disconnected,
      on: (eventName: string, handler: (message: unknown) => void) => {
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
      invoke: async (
        methodName: string,
        command?: { type: string; turnId?: string; cursor?: string },
      ) => {
        if (methodName === "GetExecutionProvider") return "distributed";
        if (methodName === "GetAgentflowNodeStatuses") return null;
        if (command) commands.push(command);
        if (command?.type === "SubscribeTurnCommand" && command.turnId) {
          await subscribe({ turnId: command.turnId, cursor: command.cursor }, (message) =>
            receiveMessage?.(message),
          );
        }
      },
    };
    return { connection, commands };
  };

  try {
    values.set(storageKey, JSON.stringify({ turnId: "turn-1", cursor: "9" }));
    const resumed = createConnection(async () => undefined);
    HubConnectionBuilder.prototype.build = () => resumed.connection as never;
    const resumedClient = new ExecutionHubClient({ onMessage: () => undefined }, runtime);

    assert.deepEqual(await resumedClient.configure(setting), {
      restoredDurableExecution: true,
    });
    assert.deepEqual(resumed.commands.at(-1), {
      type: "SubscribeTurnCommand",
      turnId: "turn-1",
      cursor: "9",
    });
    await resumedClient.dispose();

    values.set(storageKey, JSON.stringify({ turnId: "turn-progress", cursor: "3" }));
    let progressed: string | undefined;
    const progress = createConnection(async (_command, emitMessage) => {
      emitMessage({
        messageId: "progress-4",
        role: "system",
        contents: [],
        additionalProperties: {
          type: "agentflow-node-status",
          nodeId: "input",
          status: "running",
          turnId: "turn-progress",
          turnSequence: 4,
        },
      });
      progressed = values.get(storageKey);
    });
    HubConnectionBuilder.prototype.build = () => progress.connection as never;
    const progressClient = new ExecutionHubClient(
      {
        onMessage: () => assert.fail("Node statuses do not enter the conversation message handler"),
      },
      runtime,
    );

    assert.deepEqual(await progressClient.configure(setting), {
      restoredDurableExecution: true,
    });
    assert.deepEqual(JSON.parse(progressed ?? "null"), {
      turnId: "turn-progress",
      cursor: "4",
    });
    await progressClient.dispose();

    values.set(storageKey, JSON.stringify({ turnId: "turn-terminal", cursor: "10" }));
    const terminal = createConnection(async (_command, emitMessage) => {
      emitMessage({
        messageId: "terminal-1",
        role: "system",
        author: "$agw",
        contents: [],
        additionalProperties: {
          type: "agw-turn-finished",
          status: "completed",
          turnId: "turn-terminal",
          turnSequence: 11,
        },
      });
    });
    HubConnectionBuilder.prototype.build = () => terminal.connection as never;
    const terminalClient = new ExecutionHubClient({ onMessage: () => undefined }, runtime);

    assert.deepEqual(await terminalClient.configure(setting), {
      restoredDurableExecution: false,
    });
    assert.equal(hasPersistedDurableExecution(setting, runtime), false);
    await terminalClient.dispose();

    values.set(storageKey, JSON.stringify({ turnId: "turn-2", cursor: "4" }));
    const missing = createConnection(async () => {
      throw new Error(
        "An unexpected error occurred invoking 'DispatchCommand' on the server. HubException: 4040011: Durable execution was not found.",
      );
    });
    HubConnectionBuilder.prototype.build = () => missing.connection as never;
    const missingClient = new ExecutionHubClient({ onMessage: () => undefined }, runtime);

    assert.deepEqual(await missingClient.configure(setting), {
      restoredDurableExecution: false,
    });
    assert.equal(hasPersistedDurableExecution(setting, runtime), false);
    await missingClient.dispose();

    values.set(storageKey, JSON.stringify({ turnId: "turn-3", cursor: "5" }));
    const temporary = createConnection(async () => {
      throw new Error("temporary transport failure");
    });
    HubConnectionBuilder.prototype.build = () => temporary.connection as never;
    let reconnectState: { status: string } | undefined;
    const temporaryClient = new ExecutionHubClient(
      {
        onMessage: () => undefined,
        onReconnectFailed: (state: ExecutionReconnectState) => {
          reconnectState = state;
        },
      },
      runtime,
    );

    await assert.rejects(temporaryClient.configure(setting), /temporary transport failure/);
    assert.equal(reconnectState?.status, "failed");
    assert.equal(hasPersistedDurableExecution(setting, runtime), true);
    await temporaryClient.dispose();
  } finally {
    HubConnectionBuilder.prototype.build = originalBuild;
    if (originalStorageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", originalStorageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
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

test("in-process reconnect keeps the old turn busy until the server confirms it has stopped", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const { ExecutionSessionManager } = await import("./execution-session-manager.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let receive!: (message: AiMessage) => void;
  let reconnect!: () => void;
  let reconnected!: () => void;
  let close!: (error?: Error) => void;
  let active = true;
  let dispatchError: Error | null = null;
  let recoveryError: Error | null = null;
  const recoveryCalls: unknown[][] = [];
  const execCommands: Array<{ turnId: string }> = [];
  const connection = {
    connectionId: "old-connection",
    state: HubConnectionState.Disconnected,
    on: (_event: string, handler: typeof receive) => {
      receive = handler;
    },
    onreconnecting: (handler: typeof reconnect) => {
      reconnect = handler;
    },
    onreconnected: (handler: typeof reconnected) => {
      reconnected = handler;
    },
    onclose: (handler: typeof close) => {
      close = handler;
    },
    start: async () => {
      connection.state = HubConnectionState.Connected;
    },
    stop: async () => {
      connection.state = HubConnectionState.Disconnected;
    },
    invoke: async (method: string, ...args: unknown[]) => {
      if (method === "GetExecutionProvider") return "InProcess";
      if (method === "FindInProcessExecution") return null;
      if (method === "GetAgentflowNodeStatuses") return null;
      if (method === "RecoverInProcessExecution") {
        recoveryCalls.push(args);
        if (recoveryError) throw recoveryError;
        return active;
      }
      if (method === "DispatchCommand" && (args[0] as { type: string }).type === "ExecCommand") {
        execCommands.push(args[0] as { turnId: string });
        if (dispatchError) throw dispatchError;
      }
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(handlers, {
        baseUrl: "https://agw.test",
        token: null,
        attachmentStore: null,
      }),
  );
  const key = { serverId: "server", projectId: "project", conversationId: "conversation" };
  const returned: SubmissionReturnedEvent[] = [];
  const handle = manager.attach(key, {
    onMessage: () => undefined,
    onSubmissionReturned: (event) => returned.push(event),
  });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  try {
    await handle.configure({ projectId: "project", conversationId: "conversation" });
    assert.equal(handle.submit(createSubmission("first")), "started");
    await settle();
    receive({
      messageId: "start",
      role: "system",
      contents: [],
      additionalProperties: {
        type: "agw-turn-start",
        conversationId: "conversation",
        turnId: execCommands[0]!.turnId,
        turnSequence: 1,
        agentId: "agent",
        agentType: "agent",
      },
    });
    receive({
      messageId: "error",
      role: "system",
      contents: [{ type: "ErrorContent", content: "Reconnecting... waiting for network" }],
    });
    assert.equal(handle.getStatus(), "running");
    connection.state = HubConnectionState.Reconnecting;
    reconnect();
    connection.connectionId = "new-connection";
    connection.state = HubConnectionState.Connected;
    reconnected();
    await settle();
    assert.equal(handle.getStatus(), "running");
    assert.deepEqual(recoveryCalls.at(-1), ["old-connection", false]);
    assert.equal(handle.submit(createSubmission("waits for the running turn")), "queued");
    handle.removeQueuedItem(handle.getQueue().items[0]!.id);
    assert.deepEqual(handle.getQueue().items, []);

    connection.state = HubConnectionState.Disconnected;
    close(new Error("network lost again"));
    assert.equal(handle.getReconnectState()?.status, "failed");
    connection.connectionId = "third-connection";
    await manager.retryConnection(key);
    assert.equal(handle.getStatus(), "running");
    assert.deepEqual(recoveryCalls.at(-1), ["old-connection", false]);
    await handle.interrupt();
    assert.deepEqual(recoveryCalls.at(-1), ["old-connection", true]);
    assert.equal(handle.getStatus(), "running");

    active = false;
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(handle.getStatus(), "idle");
    assert.equal(handle.getQueue().paused, false);
    active = true;
    dispatchError = new Error("Startup response lost");
    assert.equal(handle.submit(createSubmission("next")), "started");
    await settle();
    assert.equal(handle.getStatus(), "running");
    assert.deepEqual(recoveryCalls.at(-1), ["third-connection", false]);
    assert.equal(returned.length, 0);

    recoveryError = new Error("Recovery unavailable");
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(handle.getStatus(), "running");
    assert.equal(handle.getReconnectState()?.status, "failed");
    recoveryError = null;
    active = false;
    await manager.retryConnection(key);
    assert.equal(handle.getStatus(), "idle");
    // 服务端确认空闲，但无法确认刚才的发送是否执行：条目回到队首并锁定编辑，队列暂停。
    // The server is idle, but whether the send ran is unknown: the entry returns to the head locked, and the queue pauses.
    const uncertain = handle.getQueue().items[0]!;
    assert.equal(uncertain.uncertain, true);
    assert.equal(uncertain.turnId, execCommands.at(-1)?.turnId);
    assert.equal(handle.getQueue().paused, true);
    assert.equal(returned.length, 1);
    assert.throws(() => handle.updateQueuedItem(uncertain.id, "edited"), /cannot be edited/);

    dispatchError = new Error("HubException: 4000001: Invalid request");
    handle.resumeQueue();
    await settle();
    assert.equal(execCommands.at(-1)?.turnId, uncertain.turnId);
    assert.equal(handle.getStatus(), "idle");
    const rejected = handle.getQueue().items[0]!;
    assert.equal(rejected.id, uncertain.id);
    assert.equal(rejected.uncertain, false);
    assert.equal(handle.getQueue().paused, true);
    assert.match(returned.at(-1)?.error.message ?? "", /Invalid request/);
    assert.equal(returned.at(-1)?.error.name, "ExecutionStartRejectedError");
  } finally {
    await handle.dispose();
  }
});

test("a refused in-process stop keeps polling until the running turn ends", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let running = true;
  replaceExecutionHub(t, {
    provider: "InProcess",
    onInvoke({ method, args }) {
      if (method === "FindInProcessExecution") return running ? "original-connection" : null;
      if (method !== "RecoverInProcessExecution") return undefined;
      // 只读的 extension 会话停止宿主的 Turn 时，服务端拒绝。The server refuses a read-only extension session's stop of the host's turn.
      if (args[1] === true)
        throw new Error("HubException: 4030008: The conversation is read-only for this extension.");
      return running;
    },
  });
  const session = new ExecutionSession(
    { onMessage() {} },
    { baseUrl: "https://agw.test", token: null, attachmentStore: null },
  );
  try {
    await session.configure({ projectId: "project", conversationId: "conversation" });
    assert.equal(session.hasRunningTurn(), true);

    await assert.rejects(session.interrupt(), /4030008/u);
    running = false;
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    assert.equal(session.hasRunningTurn(), false);
  } finally {
    await session.dispose();
  }
});

test("a fresh client discovers an in-process turn without local attachment storage", async (t) => {
  const { ExecutionSession } = await import("./execution-session.ts");
  const { ExecutionSessionManager } = await import("./execution-session-manager.ts");
  const calls: { method: string; args: unknown[] }[] = [];
  let discoveryError = false;
  let active = true;
  const connection = {
    connectionId: "after-reload",
    state: HubConnectionState.Disconnected,
    on() {},
    onclose() {},
    onreconnecting() {},
    onreconnected() {},
    start: async () => {
      connection.state = HubConnectionState.Connected;
    },
    stop: async () => {
      connection.state = HubConnectionState.Disconnected;
    },
    invoke: async (method: string, ...args: unknown[]) => {
      calls.push({ method, args });
      if (method === "GetExecutionProvider") return "InProcess";
      if (method === "FindInProcessExecution") {
        if (discoveryError) throw new Error("State query unavailable");
        return active ? "before-reload" : null;
      }
      if (method === "GetAgentflowNodeStatuses") return null;
      if (method === "RecoverInProcessExecution") return active;
    },
  };
  t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
  const manager = new ExecutionSessionManager(
    (handlers) =>
      new ExecutionSession(handlers, {
        baseUrl: "https://agw.test",
        token: null,
        attachmentStore: null,
      }),
  );
  const key = { serverId: "server", projectId: "project", conversationId: "conversation" };
  const handle = manager.attach(key, { onMessage() {} });
  try {
    await handle.configure({ projectId: key.projectId, conversationId: key.conversationId });
    assert.equal(handle.getStatus(), "running");
    assert.deepEqual(calls.find((call) => call.method === "FindInProcessExecution")?.args, [
      "project",
      "conversation",
    ]);
    assert.equal(handle.submit(createSubmission("waits")), "queued");
    await handle.stop();
    assert.deepEqual(handle.getQueue().items, []);
    assert.equal(
      calls.some(
        (call) =>
          call.method === "DispatchCommand" &&
          (call.args[0] as { type: string }).type === "ExecCommand",
      ),
      false,
    );
    assert.deepEqual(calls.at(-1), {
      method: "RecoverInProcessExecution",
      args: ["before-reload", true],
    });
  } finally {
    await handle.dispose();
  }

  const fresh = manager.attach(key, { onMessage() {} });
  try {
    discoveryError = true;
    await assert.rejects(
      fresh.configure({ projectId: key.projectId, conversationId: key.conversationId }),
      /State query unavailable/,
    );
    assert.equal(fresh.getReconnectState()?.status, "failed");
    discoveryError = false;
    await manager.retryConnection(key);
    assert.equal(fresh.getStatus(), "running");
    active = false;
    await fresh.interrupt();
    assert.equal(fresh.getStatus(), "idle");
  } finally {
    await fresh.dispose();
  }
});

for (const disconnected of [false, true]) {
  test(`an unacknowledged WebSocket-only start stays busy until recovery confirms idle (disconnected: ${disconnected})`, async (t) => {
    const { ExecutionSession } = await import("./execution-session.ts");
    let serverActive = false;
    let reconnected!: () => void;
    const recoveryCalls: unknown[][] = [];
    const connection = {
      connectionId: null,
      state: HubConnectionState.Disconnected,
      on() {},
      onclose() {},
      onreconnecting() {},
      onreconnected(handler: typeof reconnected) {
        reconnected = handler;
      },
      async start() {
        connection.state = HubConnectionState.Connected;
      },
      async stop() {
        connection.state = HubConnectionState.Disconnected;
      },
      async invoke(method: string, ...args: unknown[]) {
        if (method === "GetExecutionProvider") return "InProcess";
        if (method === "FindInProcessExecution") return serverActive ? "original-connection" : null;
        if (method === "GetAgentflowNodeStatuses") return null;
        if (method === "RecoverInProcessExecution") {
          recoveryCalls.push(args);
          if (args[1] === true) serverActive = false;
          return serverActive;
        }
        if (method === "DispatchCommand" && (args[0] as { type: string }).type === "ExecCommand") {
          serverActive = true;
          if (disconnected) connection.state = HubConnectionState.Disconnected;
          throw new Error("Connection lost before the execution acknowledgement.");
        }
      },
    };
    t.mock.method(HubConnectionBuilder.prototype, "build", () => connection as never);
    const session = new ExecutionSession(
      { onMessage() {} },
      {
        baseUrl: "https://agw.test",
        token: null,
        attachmentStore: null,
      },
    );
    try {
      await session.configure({ projectId: "project", conversationId: "conversation" });
      await assert.rejects(
        session.execute({
          conversationId: "conversation",
          agentId: "agent",
          agentType: 0,
          input: { messageId: "input", author: "$agw", contents: [] },
        }),
        /acknowledgement/,
      );
      assert.equal(serverActive, true);
      assert.equal(session.hasRunningTurn(), true);
      if (disconnected) {
        connection.state = HubConnectionState.Connected;
        reconnected();
        for (let i = 0; i < 40; i++) await Promise.resolve();
      }
      assert.deepEqual(recoveryCalls, [["original-connection", false]]);
      await session.interrupt();
      assert.deepEqual(recoveryCalls.at(-1), ["original-connection", true]);
      assert.equal(serverActive, false);
      assert.equal(session.hasRunningTurn(), false);
    } finally {
      await session.dispose();
    }
  });
}

test("a Steer travels as a SteerCommand over the hub and a Hub rejection reaches onSteerRejected", async (t) => {
  // Arrange
  const { ExecutionSession } = await import("./execution-session.ts");
  const { ExecutionSessionManager } = await import("./execution-session-manager.ts");
  let rejectSteer = false;
  const hubs = replaceExecutionHub(t, {
    provider: "InProcess",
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
        attachmentStore: null,
      }),
  );
  const key = { serverId: "server", projectId: "project", conversationId: "conversation" };
  const rejected: string[] = [];
  const handle = manager.attach(key, {
    onMessage: () => undefined,
    onSteerRejected: (event) => rejected.push(`${event.submission.text}: ${event.error.message}`),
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
