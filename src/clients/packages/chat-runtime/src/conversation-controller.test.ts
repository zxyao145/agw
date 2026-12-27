import assert from "node:assert/strict";
import test from "node:test";

import type { AiMessage } from "@agw/api";
import { replaceExecutionHub } from "@agw/test-harness";
import { ExecutionSession, type ExecutionHubHandlers } from "./execution-session";
import {
  ConversationController,
  type ConversationControllerOptions,
} from "./conversation-controller";

test("an external answer removes only its question and replay cannot reopen the panel", async () => {
  const execution = { baseUrl: "https://agw.test", token: null };
  const controller = new ConversationController({
    adapter: { execution },
    projectId: "project",
    target: { id: "agentflow", type: "agentflow" },
    sessionSeed: { revision: 1, conversationId: "conversation", messages: [] },
  });
  const session = new ExecutionSession(
    { onMessage: (message) => controller["receive"](message) },
    execution,
  );
  const request = (id: string): AiMessage => ({
    messageId: id,
    role: "system",
    contents: [],
    additionalProperties: {
      turnId: "turn",
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        inputKind: "questions",
        interactionId: id,
        source: { toolName: "ask_user_question" },
        prompt: "Color?",
        payload: { questions: [{ header: "Color", question: "Color?", options: [] }] },
      },
    },
  });
  const pending = () =>
    controller.getSnapshot().pendingInteractions.map((item) => item.interactionId);
  session["receiveMessage"](request("first"));
  session["receiveMessage"](request("second"));
  assert.deepEqual(pending(), ["first", "second"]);
  for (const [interactionId, status] of [
    ["first", "answered"],
    ["second", "cancelled"],
  ] as const) {
    session["receiveMessage"]({
      messageId: status,
      role: "system",
      contents: [],
      additionalProperties: { type: "interaction-resolved", interactionId, status, turnId: "turn" },
    });
    session["receiveMessage"](request(interactionId));
    assert.deepEqual(pending(), interactionId === "first" ? ["second"] : []);
  }
  assert.equal(controller.getSnapshot().rawMessages.length, 0);
  await session.dispose();
  await controller.dispose();
});

test("history hydration merges reasoning fragments without joining different turns", () => {
  const messages: AiMessage[] = ["first", "second"].flatMap((turn) => [
    {
      messageId: `user-${turn}`,
      role: "user",
      contents: [{ type: "TextContent", content: turn }],
    },
    ...["The", " user", " wants", " me", " to", " fix"].map((content) => ({
      messageId: "thinking",
      role: "assistant",
      author: "claude-code",
      additionalProperties: { modelName: "deepseek-v4-pro" },
      contents: [{ type: "TextReasoningContent", content }],
    })),
    {
      messageId: `result-${turn}`,
      role: "assistant",
      additionalProperties: { type: "result" },
      contents: [{ type: "TextContent", content: "Done" }],
    },
  ]);
  const seed = { revision: 1, conversationId: "conversation", messages };
  const controller = new ConversationController({
    adapter: { execution: { baseUrl: "https://agw.test", token: null } },
    projectId: "project",
    target: { id: "agent", type: "agent" },
    sessionSeed: seed,
  });
  const checkHistory = () => {
    const snapshot = controller.getSnapshot();
    assert.equal(snapshot.rawMessages.length, 6);
    const summaries = snapshot.items.filter((item) => item.type === "work-summary");
    assert.equal(summaries.length, 2);
    for (const summary of summaries) {
      assert.equal(summary.items.length, 1);
      const item = summary.items[0];
      assert.equal(item.type, "message");
      if (item.type !== "message") return;
      assert.equal(item.message.contents.length, 1);
      assert.deepEqual(item.message.contents[0], {
        type: "reasoning",
        markdown: "The user wants me to fix",
        preview: "The user wants me to fix",
      });
    }
    assert.equal(messages.length, 16, "hydration must not mutate the persisted history");
    assert.equal(messages[1].contents[0].content, "The");
  };
  checkHistory();
  controller.hydrate({ ...seed, revision: 2 });
  checkHistory();
});

for (const status of ["completed", "failed", "interrupted", "recovered"]) {
  test(`a Result folds work before ${status} and survives history hydration`, async () => {
    let handlers!: ExecutionHubHandlers;
    let active = true;
    const controller = new ConversationController({
      adapter: {
        execution: { baseUrl: "https://agw.test", token: null },
        createSession: (value) => {
          handlers = value;
          return {
            configure: async () => ({ restoredDurableExecution: false }),
            execute: async () => undefined,
            hasRunningTurn: () => active,
            dispose: async () => undefined,
          } as unknown as ExecutionSession;
        },
      },
      projectId: "project",
      target: { id: "agent", type: "agent" },
      sessionSeed: {
        revision: 1,
        conversationId: "conversation",
        messages: [],
      },
    });
    const summaries = () =>
      controller.getSnapshot().items.filter((item) => item.type === "work-summary");
    await controller.send("Review changes", []);
    handlers.onMessage({
      messageId: "process",
      role: "assistant",
      contents: [{ type: "TextContent", content: "Reviewing" }],
    });
    handlers.onMessage({
      messageId: "result",
      role: "assistant",
      createdAt: new Date().toISOString(),
      additionalProperties: { type: "result" },
      contents: [{ type: "TextContent", content: "Done" }],
    });
    assert.equal(summaries().length, 1);
    handlers.onClose?.(new Error("Connection lost"));
    assert.equal(summaries().length, 1, "disconnect preserves completed work");
    if (status === "recovered") {
      handlers.onReconnecting?.({ status: "reconnecting", retryAttempt: 1, retryDelayMs: 1000 });
      assert.equal(summaries().length, 1);
      active = false;
      handlers.onReconnected?.();
    } else {
      handlers.onMessage({
        messageId: "finished",
        role: "system",
        contents: [],
        additionalProperties: { type: "agw-turn-finished", status },
      });
    }
    assert.equal(summaries().length, 1);
    const summary = summaries()[0];
    const messages = controller.getSnapshot().rawMessages;
    controller.hydrate({
      revision: 2,
      conversationId: "conversation",
      messages,
    });
    assert.equal(summaries()[0].key, summary.key);
    assert.equal(summaries()[0].durationMs, summary.durationMs);
    await controller.dispose();
  });
}

test("equivalent result format options preserve the snapshot and do not notify subscribers", () => {
  const options: ConversationControllerOptions = {
    adapter: { execution: { baseUrl: "https://agw.test", token: null } },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: { revision: 1, conversationId: null, messages: [] },
    agentResultFormats: [{ id: "agent-1", resultFormat: "json" }, { id: "agent-2" }],
  };
  const controller = new ConversationController(options);
  const snapshot = controller.getSnapshot();
  let notifications = 0;
  controller.subscribe(() => notifications++);

  for (let index = 0; index < 3; index++) {
    controller.updateOptions({
      ...options,
      agentResultFormats: [
        { id: "AGENT-2", resultFormat: "markdown" },
        { id: "AGENT-1", resultFormat: "json" },
      ],
    });
  }

  assert.equal(notifications, 0);
  assert.equal(controller.getSnapshot(), snapshot);
});

test("in-place result format changes update presentation and notify once", () => {
  const formats: import("@agw/chat-core").AgentResultFormat[] = [
    { id: "agent-1", resultFormat: "markdown" },
  ];
  const options: ConversationControllerOptions = {
    adapter: { execution: { baseUrl: "https://agw.test", token: null } },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    agentResultFormats: formats,
    sessionSeed: {
      revision: 1,
      conversationId: null,
      messages: [
        {
          messageId: "result",
          role: "assistant",
          additionalProperties: { type: "result" },
          contents: [{ type: "TextContent", content: '{"approved":true}' }],
        },
      ],
    },
  };
  const controller = new ConversationController(options);
  let notifications = 0;
  controller.subscribe(() => notifications++);

  formats[0].resultFormat = "json";
  controller.updateOptions(options);
  controller.updateOptions(options);

  assert.equal(notifications, 1);
  const result = controller.getSnapshot().items.find((item) => item.type === "result");
  assert.equal(result?.type === "result" && result.message.contents[0]?.type, "json");
});

test("schema configuration formats live Results and hydrated history, and updates after configuration loads", async () => {
  let handlers!: ExecutionHubHandlers;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const options: ConversationControllerOptions = {
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation-1",
      messages: [],
    },
  };
  const controller = new ConversationController(options);
  const result: AiMessage = {
    messageId: "result",
    role: "assistant",
    author: "codex",
    additionalProperties: { type: "result" },
    contents: [{ type: "TextContent", content: '{"approved":false}' }],
  };
  const content = () => {
    const item = controller.getSnapshot().items.find((item) => item.type === "result");
    return item?.type === "result" ? item.message.contents[0] : undefined;
  };
  await controller.send("Review", []);
  handlers.onMessage(result);
  assert.equal(content()?.type, "markdown");

  const configured: ConversationControllerOptions = {
    ...options,
    agentResultFormats: [{ id: "agent-1", resultFormat: "json" }],
  };
  controller.updateOptions(configured);
  assert.deepEqual(content(), { type: "json", text: '{\n  "approved": false\n}' });

  controller.hydrate({ ...options.sessionSeed, revision: 2, messages: [result] });
  assert.equal(content()?.type, "json");
  controller.updateOptions({
    ...configured,
    agentResultFormats: [{ id: "agent-1", resultFormat: "markdown" }],
  });
  assert.equal(content()?.type, "markdown");
  await controller.dispose();
});

test("controller completes parallel gates individually without server re-publication", async () => {
  let handlers!: ExecutionHubHandlers;
  const submissions: unknown[] = [];
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    submitHumanResponse: async (command: unknown) => {
      submissions.push(command);
    },
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project-1",
    target: { id: "flow-1", type: "agentflow" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation-1",
      messages: [],
    },
  });
  await controller.send("Hello", []);
  for (const interactionId of ["first", "second"])
    handlers.onMessage({
      messageId: interactionId,
      role: "system",
      contents: [],
      additionalProperties: {
        type: "interaction-request",
        turnId: "turn-1",
        interaction: {
          kind: "workflow-gate",
          interactionId,
          source: { nodeId: interactionId },
          prompt: "Continue?",
          choices: [{ choiceId: "continue", label: "Continue" }],
          allowResponseText: false,
        },
      },
    });
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "second");

  await controller.submitHumanResponse({
    kind: "workflow-gate",
    interactionId: "second",
    approved: true,
    choiceId: "continue",
  });
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "first");
  await controller.submitHumanResponse({
    kind: "workflow-gate",
    interactionId: "first",
    approved: true,
    choiceId: "continue",
  });

  assert.deepEqual(controller.getSnapshot().pendingInteractions, []);
  assert.deepEqual(
    submissions,
    ["second", "first"].map((interactionId) => ({
      turnId: "turn-1",
      response: { kind: "workflow-gate", interactionId, approved: true, choiceId: "continue" },
    })),
  );
  await controller.dispose();
});

for (const status of ["failed", "interrupted"] as const) {
  test(`turn-finished clears a pending tool approval after ${status}`, async (t) => {
    const hubs = replaceExecutionHub(t);
    const controller = new ConversationController({
      adapter: { execution: { baseUrl: "https://agw.test", token: null } },
      projectId: "project-1",
      target: { id: "agent-1", type: "agent" },
      sessionSeed: { revision: 1, conversationId: "conversation-1", messages: [] },
    });
    await controller.send("Run the requested operation", []);
    const turnId = hubs[0]!.commands("ExecCommand")[0]!.turnId as string;

    hubs[0]!.receive({
      messageId: "approval-request",
      role: "system",
      contents: [],
      additionalProperties: {
        type: "interaction-request",
        turnId,
        interaction: {
          kind: "tool-approval",
          interactionId: "approval-1",
          prompt: "Allow the requested operation?",
          source: { toolName: "shell", callId: "call-1" },
          arguments: { command: "list" },
        },
      },
    });
    assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "approval-1");

    hubs[0]!.receive({
      messageId: `turn-finished-${status}`,
      role: "system",
      contents: [],
      additionalProperties: { type: "agw-turn-finished", turnId, status },
    });

    assert.deepEqual(controller.getSnapshot().pendingInteractions, []);
    assert.equal(controller.getSnapshot().isExecuting, false);
    await controller.dispose();
  });
}

test("response identity rejects stale kinds and preserves a newer pending interaction", async () => {
  let handlers!: ExecutionHubHandlers;
  let finish!: () => void;
  const submissions: unknown[] = [];
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    submitHumanResponse: (command: unknown) => {
      submissions.push(command);
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation-1",
      messages: [],
    },
  });
  await controller.send("Hello", []);
  const request = (interactionId: string): AiMessage => ({
    messageId: interactionId,
    role: "system",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      turnId: "request-turn",
      interaction: {
        kind: "user-input",
        interactionId,
        prompt: "Confirm?",
        source: {},
        inputKind: "confirm",
        payload: {},
      },
    },
  });
  handlers.onMessage(request("first"));
  await controller.submitHumanResponse({
    kind: "tool-approval",
    interactionId: "first",
    approved: true,
    scope: "Once",
  });
  await controller.submitHumanResponse({
    kind: "user-input",
    interactionId: "stale",
    cancelled: true,
  });
  assert.deepEqual(submissions, []);

  const response = { kind: "user-input" as const, interactionId: "first", cancelled: true };
  const pending = controller.submitHumanResponse(response);
  handlers.onMessage(request("second"));
  finish();
  await pending;

  assert.deepEqual(submissions, [{ turnId: "request-turn", response }]);
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "second");
  await controller.dispose();
});

test("subscription sync removes answered prompts and keeps prompts from a later turn", async () => {
  let handlers!: ExecutionHubHandlers;
  let isRunning = true;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    hasRunningTurn: () => isRunning,
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation-1",
      messages: [],
    },
  });
  await controller.send("Hello", []);
  const request = (interactionId: string, turnId: string, turnSequence: number): AiMessage => ({
    messageId: interactionId,
    role: "system",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      turnId,
      turnSequence,
      interaction: {
        kind: "user-input",
        interactionId,
        prompt: "Confirm?",
        source: {},
        inputKind: "confirm",
        payload: {},
      },
    },
  });

  handlers.onMessage(request("answered", "turn-1", 3));
  handlers.onInteractionsSynced?.({
    activeTurnId: "turn-1",
    throughSequence: 3,
    pendingInteractionIds: [],
  });
  assert.deepEqual(controller.getSnapshot().pendingInteractions, []);

  const nextTurn = request("next-turn", "turn-2", 1);
  handlers.onMessage(nextTurn);
  handlers.onInteractionsSynced?.({
    activeTurnId: "turn-1",
    throughSequence: 9,
    pendingInteractionIds: [],
  });
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "next-turn");

  isRunning = false;
  handlers.onInteractionsSynced?.({
    activeTurnId: null,
    throughSequence: 0,
    pendingInteractionIds: [],
  });
  assert.deepEqual(controller.getSnapshot().pendingInteractions, []);
  await controller.dispose();
});

test("conversation controller owns raw messages, control state, usage, and render items", async () => {
  let handlers!: ExecutionHubHandlers;
  let announcedConversationId: string | null = null;
  const captured: { executionRequest: Parameters<ExecutionSession["execute"]>[0] | null } = {
    executionRequest: null,
  };
  const fakeSession = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async (request: Parameters<ExecutionSession["execute"]>[0]) => {
      captured.executionRequest = request;
    },
    interrupt: async () => undefined,
    setMode: async () => undefined,
    setPermissionMode: async () => undefined,
    submitHumanResponse: async () => undefined,
    resumeCheckpoint: async () => "turn-2",
    listAgentflowCheckpoints: async () => [],
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: "token" },
      createSession: (nextHandlers) => {
        handlers = nextHandlers;
        return fakeSession;
      },
      onConversationIdChange: (conversationId) => {
        announcedConversationId = conversationId;
      },
    },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: {
      revision: 1,
      conversationId: null,
      messages: [],
    },
  });

  await controller.send("hello", []);
  assert.match(controller.getSnapshot().conversationId ?? "", /^[0-9a-f-]{36}$/u);
  assert.equal(announcedConversationId, controller.getSnapshot().conversationId);
  assert.equal(captured.executionRequest?.conversationId, controller.getSnapshot().conversationId);
  assert.equal(controller.getSnapshot().isExecuting, true);
  assert.equal(controller.getSnapshot().items[0]?.alignment, "right");

  handlers.onMessage({
    messageId: "turn-start",
    role: "system",
    contents: [],
    additionalProperties: { type: "agw-turn-start", streamingScopeId: "user-scope" },
  });
  handlers.onMessage({
    messageId: "assistant-1",
    role: "assistant",
    author: "agent",
    contents: [
      { type: "TextContent", content: "done" },
      { type: "UsageContent", content: { totalTokenCount: 3 } },
    ],
  } as AiMessage);
  assert.equal(controller.getSnapshot().rawMessages.at(-1)?.streamingScopeId, "user-scope");
  assert.equal(controller.getSnapshot().usage.totalTokenCount, 3);
  assert.equal(controller.getSnapshot().items.at(-1)?.type, "message");

  handlers.onMessage({
    messageId: "question",
    role: "system",
    contents: [{ type: "TextContent", content: "Choose" }],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "user-input",
        interactionId: "request-1",
        source: {},
        prompt: "Choose",
        inputKind: "questions",
        payload: {
          questions: [
            {
              question: "Choice?",
              header: "Choice",
              multiSelect: false,
              options: [
                { label: "A", description: "A" },
                { label: "B", description: "B" },
              ],
            },
          ],
        },
      },
    },
  });
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "request-1");
  assert.equal(controller.getSnapshot().items.at(-1)?.type, "human-interaction");
});

test("command errors retain an active turn and block another send until recovery confirms idle", async () => {
  let handlers!: ExecutionHubHandlers;
  let active = true;
  let sends = 0;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    hasRunningTurn: () => active,
    execute: async () => {
      sends++;
      throw new Error("Startup response lost");
    },
    interrupt: async () => {
      throw new Error("Stop response lost");
    },
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project",
    target: { id: "agent", type: "agent" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation",
      messages: [],
    },
  });
  try {
    await controller.send("hello", []);
    assert.equal(controller.getSnapshot().isExecuting, true);
    await controller.stop();
    assert.equal(controller.getSnapshot().isExecuting, true);
    await controller.send("again", []);
    assert.equal(sends, 1);
    handlers.onReconnected?.();
    assert.equal(controller.getSnapshot().isExecuting, true);
    active = false;
    handlers.onReconnected?.();
    assert.equal(controller.getSnapshot().isExecuting, false);
    await controller.send("another message", []);
    assert.equal(sends, 2);
    assert.equal(controller.getSnapshot().isExecuting, false);
  } finally {
    await controller.dispose();
  }
});

test("selecting Full access preserves the current tool approval and consumes server status", async () => {
  let handlers!: ExecutionHubHandlers;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    setPermissionMode: async () =>
      handlers.onStatus?.({
        type: "permission-status",
        activePermissionMode: "alwaysAsk",
        nextPermissionMode: "fullAccess",
        permissionChangePending: true,
      }),
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project",
    target: { id: "agent", type: "agent" },
    permissionMode: "alwaysAsk",
    sessionSeed: {
      revision: 1,
      conversationId: "conversation",
      messages: [],
    },
  });
  await controller.send("Hello", []);
  handlers.onMessage({
    messageId: "pending",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      interaction: {
        kind: "tool-approval",
        interactionId: "tool",
        prompt: "Allow?",
        source: { toolName: "Bash" },
        arguments: { command: "test" },
      },
    },
  });
  await controller.setPermissionMode("fullAccess");
  assert.equal(controller.getSnapshot().pendingInteractions.at(-1)?.interactionId, "tool");
  assert.equal(controller.getSnapshot().activePermissionMode, "alwaysAsk");
  assert.equal(controller.getSnapshot().permissionMode, "fullAccess");
  assert.equal(controller.getSnapshot().permissionChangePending, true);
  await controller.dispose();
});

test("controller accepts live node inputs and deduplicates replay without creating another turn", async () => {
  let handlers!: ExecutionHubHandlers;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async () => undefined,
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: (value) => {
        handlers = value;
        return session;
      },
    },
    projectId: "project-1",
    target: { id: "flow-1", type: "agentflow" },
    sessionSeed: {
      revision: 1,
      conversationId: "conversation-1",
      messages: [],
    },
  });
  await controller.send("review", []);
  const user = controller.getSnapshot().rawMessages[0];
  const input: AiMessage = {
    messageId: "node-input",
    role: "user",
    author: "pi",
    contents: [{ type: "TextContent", content: "review result" }],
    additionalProperties: { agentflowInput: true, nodeName: "Review" },
  };
  handlers.onMessage(user);
  handlers.onMessage(input);
  handlers.onMessage(input);
  const messages = controller.getSnapshot().rawMessages;
  assert.equal(messages.length, 2);
  assert.equal(messages[1].streamingScopeId, messages[0].streamingScopeId);
  assert.equal(messages[1].contents[0].content, "review result");
  assert.equal(controller.getSnapshot().isExecuting, true);
  await controller.dispose();
});

test("controller scopes the sent user message by the turnId it sends as the turn", async () => {
  let executed: Parameters<ExecutionSession["execute"]>[0] | undefined;
  const session = {
    configure: async () => ({ restoredDurableExecution: false }),
    execute: async (request: Parameters<ExecutionSession["execute"]>[0]) => {
      executed = request;
    },
    dispose: async () => undefined,
  } as unknown as ExecutionSession;
  const controller = new ConversationController({
    adapter: {
      execution: { baseUrl: "https://agw.test", token: null },
      createSession: () => session,
    },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: { revision: 1, conversationId: "conversation-1", messages: [] },
  });
  await controller.send("hello", []);
  const user = controller.getSnapshot().rawMessages[0];
  assert.ok(executed?.turnId);
  assert.equal(user.streamingScopeId, executed.turnId);
  assert.notEqual(user.streamingScopeId, user.messageId);
  await controller.dispose();
});

test("an async question update received before a history page updates the original card", async () => {
  const controller = new ConversationController({
    adapter: { execution: { baseUrl: "https://agw.test", token: null } },
    projectId: "project-1",
    target: { id: "agent-1", type: "agent" },
    sessionSeed: { revision: 1, conversationId: "conversation-1", messages: [] },
  });
  const update: AiMessage = {
    messageId: "update-1",
    role: "system",
    contents: [],
    additionalProperties: {
      type: "async-question-update",
      conversationId: "conversation-1",
      asyncQuestion: {
        cardId: "card-1",
        sourceTurnId: "turn-1",
        questions: [{ title: "Color", options: ["Red", "Blue"] }],
        status: "answered",
        answers: ["Red"],
      },
    },
  };
  controller["receive"](update);
  controller.hydrate({
    revision: 2,
    conversationId: "conversation-1",
    messages: [
      {
        messageId: "card-message",
        role: "assistant",
        contents: [{ type: "TextContent", content: "Choose a color." }],
        additionalProperties: {
          type: "async-question",
          asyncQuestion: {
            cardId: "card-1",
            sourceTurnId: "turn-1",
            questions: [{ title: "Color", options: ["Red", "Blue"] }],
            status: "pending",
          },
        },
      },
    ],
  });

  const messages = controller.getSnapshot().rawMessages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageId, "card-message");
  assert.deepEqual(messages[0].additionalProperties?.asyncQuestion, {
    cardId: "card-1",
    sourceTurnId: "turn-1",
    questions: [{ title: "Color", options: ["Red", "Blue"] }],
    status: "answered",
    answers: ["Red"],
  });

  controller["receive"]({
    ...update,
    messageId: "stale-update",
    additionalProperties: {
      ...update.additionalProperties,
      asyncQuestion: {
        ...(update.additionalProperties?.asyncQuestion as object),
        status: "pending",
      },
    },
  });
  assert.equal(
    (
      controller.getSnapshot().rawMessages[0].additionalProperties?.asyncQuestion as
        | { status: string }
        | undefined
    )?.status,
    "answered",
  );
  await controller.dispose();
});
