import assert from "node:assert/strict";
import test from "node:test";

import type { AiMessage } from "@agw/api";
import { replaceExecutionHub, type TestHubConnection } from "@agw/test-harness";
import { ExecutionSession, type ExecutionTrafficObserver } from "./execution-session";

const setting = { projectId: "project-1", conversationId: "conversation-1" };
const runtime = { baseUrl: "https://agw.test", token: null };
const idleSubscription = { activeTurnId: null, throughSequence: 0, pendingInteractionIds: [] };

function subscriptionRequests(hub: TestHubConnection) {
  return hub.invocations.filter(({ method }) => method === "SubscribeConversation");
}

function request(turnId: string) {
  return {
    conversationId: "conversation-1",
    agentId: "agent-1",
    agentType: 0,
    turnId,
    input: { messageId: `input-${turnId}`, author: "$agw", contents: [] },
  };
}

function turnMessage(turnId: string, turnSequence: number): AiMessage {
  return {
    messageId: `${turnId}-${turnSequence}`,
    role: "assistant",
    author: "agent",
    contents: [{ type: "TextContent", content: `part ${turnSequence}` }],
    additionalProperties: { turnId, turnSequence },
  };
}

function turnFinished(turnId: string, turnSequence: number): AiMessage {
  return {
    messageId: `${turnId}-finished`,
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: { type: "agw-turn-finished", status: "completed", turnId, turnSequence },
  };
}

function sequenceOf(message: AiMessage): number {
  return message.additionalProperties?.turnSequence as number;
}

/** 等待异步的重连恢复推进到断言成立。Waits for the asynchronous reconnect restore to make the assertion hold. */
async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(condition(), "the condition did not hold in time");
}

async function reconnect(hub: TestHubConnection) {
  const requestCount = subscriptionRequests(hub).length;
  hub.reconnect();
  await waitUntil(() => subscriptionRequests(hub).length > requestCount);
  return subscriptionRequests(hub).at(-1)?.args[0];
}

function replaceActiveHub(t: Parameters<typeof replaceExecutionHub>[0]) {
  return replaceExecutionHub(t, {
    onInvoke({ method, args }) {
      if (method !== "SubscribeConversation") return;
      const request = args[0] as { resume: { turnId: string } | null };
      if (request.resume) return { ...idleSubscription, activeTurnId: request.resume.turnId };
    },
  });
}

/** 只记录消息的观察者；failing 中的序号在报告时抛出。An observer that records messages; sequences in failing throw when reported. */
function createObserver(failing = new Set<number>()) {
  const delivered: number[] = [];
  const observer: ExecutionTrafficObserver = {
    request: () => () => undefined,
    message(message) {
      if (failing.has(sequenceOf(message))) throw new Error("subscriber failed");
      delivered.push(sequenceOf(message));
    },
  };
  return { observer, delivered, failing };
}

test("a session reports every hub call before sending it and its outcome after it returns", async (t) => {
  const failure = new Error("checkpoints unavailable");
  const hubs = replaceExecutionHub(t, {
    onInvoke: ({ method }) => {
      if (method === "GetAgentflowCheckpoints") throw failure;
    },
  });
  const events: unknown[] = [];
  const observer: ExecutionTrafficObserver = {
    request(method, args) {
      events.push({ request: method, args, sent: hubs[0]!.invocations.length });
      return (outcome) => events.push({ response: method, outcome });
    },
    message() {},
  };
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  try {
    await session.configure(setting);
    await assert.rejects(session.listAgentflowCheckpoints("flow-1"), (error) => error === failure);

    assert.deepEqual(events, [
      { request: "DispatchCommand", args: [hubs[0]!.invocations[0]!.args[0]], sent: 0 },
      { response: "DispatchCommand", outcome: { ok: true, value: undefined } },
      { request: "SubscribeConversation", args: [{ resume: null }], sent: 1 },
      { response: "SubscribeConversation", outcome: { ok: true, value: idleSubscription } },
      { request: "GetAgentflowCheckpoints", args: ["flow-1"], sent: 2 },
      { response: "GetAgentflowCheckpoints", outcome: { ok: false, error: failure } },
    ]);
    assert.equal((hubs[0]!.invocations[0]!.args[0] as { type: string }).type, "SettingCommand");
  } finally {
    await session.dispose();
  }
});

test("a throwing request observer keeps the hub call from being sent", async (t) => {
  const hubs = replaceExecutionHub(t);
  const rejection = new Error("observer failed");
  let rejectDispatch = false;
  const observer: ExecutionTrafficObserver = {
    request(method) {
      if (rejectDispatch && method === "DispatchCommand") throw rejection;
      return () => undefined;
    },
    message() {},
  };
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  try {
    await session.configure(setting);
    const sent = hubs[0]!.invocations.length;
    rejectDispatch = true;

    await assert.rejects(session.setMode("agent-1", "plan"), (error) => error === rejection);

    assert.equal(hubs[0]!.invocations.length, sent);
  } finally {
    await session.dispose();
  }
});

test("pushed messages reach the handlers first and the observer gets the server's message", async (t) => {
  const hubs = replaceExecutionHub(t);
  const order: string[] = [];
  const observed: AiMessage[] = [];
  const session = new ExecutionSession(
    { onMessage: (message) => order.push(`handler:${message.streamingScopeId}`) },
    runtime,
    {
      request: () => () => undefined,
      message(message) {
        order.push("observer");
        observed.push(message);
      },
    },
  );
  const message: AiMessage = {
    messageId: "text-1",
    role: "assistant",
    author: "agent",
    contents: [{ type: "TextContent", content: "hello" }],
  };
  await session.configure(setting);

  hubs[0]!.receive(message);
  await session.dispose();
  hubs[0]!.receive({ ...message, messageId: "after-dispose" });

  assert.deepEqual(order, ["handler:text-1", "observer"]);
  assert.equal(observed[0], message);
  assert.equal("streamingScopeId" in observed[0]!, false);
});

test("a processed position becomes the reconnect cursor with or without an observer", async (t) => {
  const hubs = replaceActiveHub(t);
  const seen: string[] = [];
  const session = new ExecutionSession({ onMessage: () => seen.push("handler") }, runtime, {
    request: () => () => undefined,
    message: () => seen.push("observer"),
  });
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));

    hubs[0]!.receive(turnMessage("turn-1", 1));

    assert.deepEqual(seen, ["handler", "observer"]);
    assert.deepEqual(await reconnect(hubs[0]!), { resume: { turnId: "turn-1", cursor: "1" } });

    // 没有观察者时，处理函数返回就确认这条消息。Without an observer, the handler returning confirms the message.
    const handlerOnly = new ExecutionSession({ onMessage() {} }, runtime);
    try {
      await handlerOnly.configure(setting);
      await handlerOnly.execute(request("turn-2"));
      hubs[1]!.receive(turnMessage("turn-2", 1));
      assert.deepEqual(await reconnect(hubs[1]!), { resume: { turnId: "turn-2", cursor: "1" } });
    } finally {
      await handlerOnly.dispose();
    }
  } finally {
    await session.dispose();
  }
});

test("a failed position holds its cursor and later positions until the replay succeeds", async (t) => {
  const hubs = replaceActiveHub(t);
  const { observer, delivered, failing } = createObserver(new Set([3]));
  const handled: number[] = [];
  const session = new ExecutionSession(
    { onMessage: (message) => handled.push(sequenceOf(message)) },
    runtime,
    observer,
  );
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));
    hub.receive(turnMessage("turn-1", 2));

    assert.throws(() => hub.receive(turnMessage("turn-1", 3)), /subscriber failed/);
    hub.receive(turnMessage("turn-1", 4));

    assert.deepEqual(handled, [1, 2, 3]);
    assert.deepEqual(delivered, [1, 2]);
    assert.equal(session.hasRunningTurn(), true);

    // 自动重连从已确认的位置恢复订阅。The automatic reconnect resubscribes from the confirmed position.
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });

    // 恢复期间再次失败，位置仍保持不变。Failing again during the replay keeps the position.
    assert.throws(() => hub.receive(turnMessage("turn-1", 3)), /subscriber failed/);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });

    failing.clear();
    hub.receive(turnMessage("turn-1", 3));
    hub.receive(turnMessage("turn-1", 4));

    assert.deepEqual(delivered, [1, 2, 3, 4]);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "4" } });
  } finally {
    await session.dispose();
  }
});

test("a manual reconnect resumes the confirmed position and a new session starts without a cursor", async (t) => {
  const hubs = replaceActiveHub(t);
  const { observer } = createObserver(new Set([2]));
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  const reloaded = new ExecutionSession({ onMessage() {} }, runtime);
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));
    assert.throws(() => hub.receive(turnMessage("turn-1", 2)), /subscriber failed/);

    hub.close(new Error("connection lost"));
    await session.retryConnection();
    await reloaded.configure(setting);

    assert.deepEqual(subscriptionRequests(hub).at(-1)?.args[0], {
      resume: { turnId: "turn-1", cursor: "1" },
    });
    assert.deepEqual(subscriptionRequests(hubs[1]!)[0]?.args[0], { resume: null });
  } finally {
    await session.dispose();
    await reloaded.dispose();
  }
});

test("a turn whose first message fails resubscribes without a cursor", async (t) => {
  const hubs = replaceActiveHub(t);
  const { observer } = createObserver(new Set([1]));
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;

    assert.throws(() => hub.receive(turnMessage("turn-1", 1)), /subscriber failed/);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: null } });
  } finally {
    await session.dispose();
  }
});

test("a handler failure keeps the message from the observer and the cursor in place", async (t) => {
  const hubs = replaceActiveHub(t);
  const { observer, delivered } = createObserver();
  let failHandler = true;
  const session = new ExecutionSession(
    {
      onMessage(message) {
        if (failHandler && sequenceOf(message) === 2) throw new Error("handler failed");
      },
    },
    runtime,
    observer,
  );
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));

    assert.throws(() => hub.receive(turnMessage("turn-1", 2)), /handler failed/);

    assert.deepEqual(delivered, [1]);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "1" } });
    failHandler = false;
    hub.receive(turnMessage("turn-1", 2));
    assert.deepEqual(delivered, [1, 2]);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });
  } finally {
    await session.dispose();
  }
});

test("a failed finish keeps the running turn and its waiters until the replay succeeds", async (t) => {
  const hubs = replaceActiveHub(t);
  const { observer, failing } = createObserver(new Set([3]));
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));
    hub.receive(turnMessage("turn-1", 2));

    assert.throws(() => hub.receive(turnFinished("turn-1", 3)), /subscriber failed/);
    let stopped = false;
    const stopping = session.interruptAndWait().then(() => {
      stopped = true;
    });
    await waitUntil(() => hub.commands("InterruptCommand").length === 1);
    // 不属于 Turn 的结束通知不能清除待恢复的 Turn。A finish notice outside any turn cannot clear the turn awaiting recovery.
    hub.receive({
      ...turnFinished("turn-1", 3),
      additionalProperties: { type: "agw-turn-finished" },
    });

    assert.equal(session.hasRunningTurn(), true);
    assert.equal(stopped, false);
    await assert.rejects(session.execute(request("turn-2")), /already has a running task/);

    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });
    assert.throws(() => hub.receive(turnFinished("turn-1", 3)), /subscriber failed/);

    failing.clear();
    hub.receive(turnFinished("turn-1", 3));
    await stopping;

    assert.equal(session.hasRunningTurn(), false);
    assert.equal(stopped, true);
  } finally {
    await session.dispose();
  }
});

test("a failed finish is cleared when the server confirms the execution no longer exists", async (t) => {
  const hubs = replaceExecutionHub(t);
  const { observer } = createObserver(new Set([2]));
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub: TestHubConnection = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));
    assert.throws(() => hub.receive(turnFinished("turn-1", 2)), /subscriber failed/);

    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "1" } });
    await waitUntil(() => !session.hasRunningTurn());
  } finally {
    await session.dispose();
  }
});

function questionRequest(interactionId: string, turnId?: string, turnSequence?: number): AiMessage {
  return {
    messageId: `request-${interactionId}`,
    role: "system",
    contents: [],
    additionalProperties: {
      type: "interaction-request",
      ...(turnId === undefined ? {} : { turnId }),
      ...(turnSequence === undefined ? {} : { turnSequence }),
      interaction: {
        kind: "user-input",
        interactionId,
        inputKind: "questions",
        prompt: "Answer the question",
        source: { callId: `call-${interactionId}`, executionId: "execution-1" },
        payload: {
          questions: [{ question: "Secret?", header: "Secret", options: [], secret: true }],
        },
      },
    },
  };
}

test("human responses reach the Hub unchanged and hide secret answers from traffic observers", async (t) => {
  const hubs = replaceExecutionHub(t);
  const observedCommands: Record<string, unknown>[] = [];
  const observer: ExecutionTrafficObserver = {
    request(method, args) {
      const command = args[0] as Record<string, unknown> | undefined;
      if (method === "DispatchCommand" && command?.type === "HumanResponseCommand") {
        observedCommands.push(command);
      }
      return () => undefined;
    },
    message() {},
  };
  const session = new ExecutionSession({ onMessage() {} }, runtime, observer);
  const response = {
    kind: "user-input" as const,
    interactionId: "interaction-1",
    cancelled: false,
    responseData: {
      answers: { "Secret?": "private answer" },
      annotations: { "Secret?": { notes: "private note", preview: "private preview" } },
    },
  };
  try {
    await session.configure(setting);
    hubs[0]!.receive(questionRequest("interaction-1"));
    await session.submitHumanResponse({ response });

    const hubCommand = hubs[0]!.commands("HumanResponseCommand")[0]!;
    assert.deepEqual(hubCommand.response, response);
    assert.deepEqual((observedCommands[0]!.response as { responseData: unknown }).responseData, {
      answers: { "Secret?": "******" },
      annotations: { "Secret?": { notes: "******", preview: "******" } },
    });
  } finally {
    await session.dispose();
  }
});

test("human response without a registered request masks its observer payload", async (t) => {
  const hubs = replaceExecutionHub(t);
  const observedCommands: Record<string, unknown>[] = [];
  const session = new ExecutionSession({ onMessage() {} }, runtime, {
    request(method, args) {
      const command = args[0] as Record<string, unknown> | undefined;
      if (method === "DispatchCommand" && command?.type === "HumanResponseCommand") {
        observedCommands.push(command);
      }
      return () => undefined;
    },
    message() {},
  });
  const response = {
    kind: "user-input" as const,
    interactionId: "missing-request",
    cancelled: false,
    responseData: {
      input: { messageId: "reply-1", contents: [{ type: "TextContent", content: "private" }] },
    },
  };
  try {
    await session.configure(setting);
    await session.submitHumanResponse({ response });

    assert.deepEqual(hubs[0]!.commands("HumanResponseCommand")[0]!.response, response);
    assert.deepEqual(
      (observedCommands[0]!.response as { responseData: unknown }).responseData,
      "******",
    );
  } finally {
    await session.dispose();
  }
});

test("replayed interaction requests with an old cursor are deduplicated by ID", async (t) => {
  const hubs = replaceActiveHub(t);
  const received: string[] = [];
  const observed: string[] = [];
  const session = new ExecutionSession(
    {
      onMessage(message) {
        const interaction = message.additionalProperties?.interaction as
          | { interactionId?: string }
          | undefined;
        if (interaction?.interactionId) received.push(interaction.interactionId);
      },
    },
    runtime,
    {
      request: () => () => undefined,
      message(message) {
        const interaction = message.additionalProperties?.interaction as
          | { interactionId?: string }
          | undefined;
        if (interaction?.interactionId) observed.push(interaction.interactionId);
      },
    },
  );
  try {
    await session.configure(setting);
    await session.execute(request("turn-1"));
    const hub = hubs[0]!;
    hub.receive(turnMessage("turn-1", 1));
    hub.receive(questionRequest("interaction-1", "turn-1", 2));
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });

    hub.receive(questionRequest("interaction-1", "turn-1", 2));
    hub.receive(questionRequest("interaction-2", "turn-1", 2));

    assert.deepEqual(received, ["interaction-1", "interaction-2"]);
    assert.deepEqual(observed, ["interaction-1", "interaction-2"]);
    assert.deepEqual(await reconnect(hub), { resume: { turnId: "turn-1", cursor: "2" } });
  } finally {
    await session.dispose();
  }
});
