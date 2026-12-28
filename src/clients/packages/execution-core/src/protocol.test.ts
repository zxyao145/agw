import assert from "node:assert/strict";
import test from "node:test";
import type { InteractionResponse } from "@agw/execution-types";

import {
  buildHumanResponseCommand,
  buildAnswerAsyncQuestionCommand,
  buildSetModeCommand,
  buildSetPermissionModeCommand,
  buildExecCommand,
  buildInterruptCommand,
  buildResumeCheckpointCommand,
  buildSettingCommand,
  buildSteerCommand,
  DEFAULT_AGENT_MODE,
  executionReconnectDelaysMs,
  getAgentMode,
  getExecutionReconnectDelay,
  getLatestAgentMode,
  getSteerDelivered,
  getSteerReturned,
  getTurnFinishedStatus,
  getTurnIdentity,
  getTurnPosition,
  getTurnTarget,
  isSteerUserMessage,
  isSupersededTurnMessage,
  isTurnStartMessage,
  TURN_FINISHED_MESSAGE_TYPE,
  TURN_START_MESSAGE_TYPE,
} from "./protocol";

test("async question answers preserve the conversation-scoped command protocol", () => {
  assert.deepEqual(
    buildAnswerAsyncQuestionCommand({
      conversationId: "conversation-1",
      sourceTurnId: "turn-1",
      cardId: "card-1",
      requestId: "request-1",
      answers: ["first", "second"],
      cancelled: false,
    }),
    {
      type: "AnswerAsyncQuestionCommand",
      conversationId: "conversation-1",
      sourceTurnId: "turn-1",
      cardId: "card-1",
      requestId: "request-1",
      answers: ["first", "second"],
      cancelled: false,
    },
  );
});

const flowTurnStart = {
  messageId: "start",
  contents: [],
  additionalProperties: {
    type: TURN_START_MESSAGE_TYPE,
    turnId: "turn-1",
    agentId: "flow-1",
    agentType: "agentflow",
    agentflowRevision: 3,
  },
};

test("getTurnTarget reads an Agentflow turn start", () => {
  assert.deepEqual(getTurnTarget(flowTurnStart), {
    turnId: "turn-1",
    agentId: "flow-1",
    agentType: "agentflow",
    agentflowRevision: 3,
  });
});

test("getTurnTarget reads an Agent turn start", () => {
  assert.deepEqual(
    getTurnTarget({
      ...flowTurnStart,
      additionalProperties: { ...flowTurnStart.additionalProperties, agentType: "agent" },
    }),
    { turnId: "turn-1", agentId: "flow-1", agentType: "agent", agentflowRevision: null },
  );
});

test("getTurnTarget returns null for a finish message", () => {
  assert.equal(
    getTurnTarget({ ...flowTurnStart, additionalProperties: { type: TURN_FINISHED_MESSAGE_TYPE } }),
    null,
  );
});

test("getTurnTarget throws when an Agentflow turn start lacks agentflowRevision", () => {
  for (const agentflowRevision of [undefined, 0, 1.5, "3"]) {
    assert.throws(
      () =>
        getTurnTarget({
          ...flowTurnStart,
          additionalProperties: { ...flowTurnStart.additionalProperties, agentflowRevision },
        }),
      TypeError,
    );
  }
});

test("getTurnTarget throws when a turn start lacks agentId", () => {
  for (const invalid of [{ agentId: undefined }, { turnId: "" }, { agentType: "workflow" }]) {
    assert.throws(
      () =>
        getTurnTarget({
          ...flowTurnStart,
          additionalProperties: { ...flowTurnStart.additionalProperties, ...invalid },
        }),
      TypeError,
    );
  }
});

const interactionResponses: InteractionResponse[] = [
  ...(["Once", "AlwaysTool", "AlwaysArguments"] as const).map((scope) => ({
    kind: "tool-approval" as const,
    interactionId: "tool-1",
    approved: true,
    scope,
  })),
  { kind: "tool-approval", interactionId: "tool-1", approved: false, scope: "Once" },
  {
    kind: "workflow-gate",
    interactionId: "gate-1",
    approved: true,
    choiceId: "continue",
    responseText: "Continue",
  },
  { kind: "workflow-gate", interactionId: "gate-1", approved: false },
  {
    kind: "user-input",
    interactionId: "input-1",
    cancelled: false,
    responseData: { confirmed: false },
  },
  { kind: "user-input", interactionId: "input-1", cancelled: false, responseData: { value: "" } },
  { kind: "user-input", interactionId: "input-1", cancelled: true },
];

for (const [index, response] of interactionResponses.entries()) {
  test(`human response ${index} preserves its discriminated nested wire shape`, () => {
    assert.deepEqual(buildHumanResponseCommand({ turnId: "turn-1", response }), {
      type: "HumanResponseCommand",
      turnId: "turn-1",
      response,
    });
    assert.deepEqual(buildHumanResponseCommand({ response }), {
      type: "HumanResponseCommand",
      response,
    });
  });
}

test("buildExecCommand carries a positive Agentflow revision", () => {
  const request = { conversationId: "conversation", agentId: "flow", agentType: 1, input: {} };
  assert.equal(buildExecCommand({ ...request, agentflowRevision: 3 }).agentflowRevision, 3);
  assert.equal(
    "agentflowRevision" in buildExecCommand({ ...request, agentflowRevision: 0 }),
    false,
  );
  assert.equal("agentflowRevision" in buildExecCommand(request), false);
});

test("shared execution commands match the server contract", () => {
  const input = { messageId: "message-1", author: "$agw", contents: [] };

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
  assert.deepEqual(
    buildSettingCommand({
      projectId: "project-1",
      conversationId: "conversation-1",
      resultOnly: true,
    }),
    {
      type: "SettingCommand",
      projectId: "project-1",
      conversationId: "conversation-1",
      resultOnly: true,
    },
  );
  assert.deepEqual(
    buildSettingCommand({
      projectId: "project-1",
      conversationId: "conversation-1",
      nodePermissionModes: [
        {
          agentflowId: "flow-1",
          nodePath: "review/coding",
          agentId: "agent-1",
          permissionMode: "alwaysAsk",
        },
      ],
    }),
    {
      type: "SettingCommand",
      projectId: "project-1",
      conversationId: "conversation-1",
      nodePermissionModes: [
        {
          agentflowId: "flow-1",
          nodePath: "review/coding",
          agentId: "agent-1",
          permissionMode: "alwaysAsk",
        },
      ],
    },
  );
  assert.deepEqual(
    buildSettingCommand({ projectId: "project-1", conversationId: "conversation-1" }),
    {
      type: "SettingCommand",
      projectId: "project-1",
      conversationId: "conversation-1",
    },
  );
  assert.deepEqual(
    buildExecCommand({
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      turnId: "turn-1",
      input,
    }),
    {
      type: "ExecCommand",
      conversationId: "conversation-1",
      agentId: "agent-1",
      agentType: 0,
      turnId: "turn-1",
      stream: true,
      input,
    },
  );
  assert.deepEqual(buildInterruptCommand("turn-1", "stop"), {
    type: "InterruptCommand",
    turnId: "turn-1",
    reason: "stop",
  });
  assert.deepEqual(buildSetModeCommand("agent-1", "plan"), {
    type: "SetModeCommand",
    agentId: "agent-1",
    mode: "plan",
  });
  assert.deepEqual(
    buildSetModeCommand("agent-1", "plan", {
      nodePath: "review/coding",
      agentflowId: "flow-1",
      agentflowRevision: 3,
    }),
    {
      type: "SetModeCommand",
      agentId: "agent-1",
      mode: "plan",
      nodePath: "review/coding",
      agentflowId: "flow-1",
      agentflowRevision: 3,
    },
  );
  assert.deepEqual(buildSetPermissionModeCommand("alwaysAsk"), {
    type: "SetPermissionModeCommand",
    permissionMode: "alwaysAsk",
  });
  assert.deepEqual(
    buildSetPermissionModeCommand("alwaysAsk", {
      agentflowId: "flow-1",
      nodePath: "review/coding",
      agentId: "agent-1",
    }),
    {
      type: "SetPermissionModeCommand",
      permissionMode: "alwaysAsk",
      agentflowId: "flow-1",
      nodePath: "review/coding",
      agentId: "agent-1",
    },
  );
  assert.deepEqual(
    buildHumanResponseCommand({
      turnId: "turn-1",
      response: {
        kind: "user-input",
        interactionId: "request-1",
        cancelled: false,
        responseData: { answers: { Choice: "A" } },
      },
    }),
    {
      type: "HumanResponseCommand",
      turnId: "turn-1",
      response: {
        kind: "user-input",
        interactionId: "request-1",
        cancelled: false,
        responseData: { answers: { Choice: "A" } },
      },
    },
  );
  assert.deepEqual(
    buildResumeCheckpointCommand({
      checkpointOccurrenceId: "checkpoint-1",
      resumeTurnId: "turn-2",
      agentflowId: "agentflow-1",
    }),
    {
      type: "ResumeCheckpointCommand",
      checkpointOccurrenceId: "checkpoint-1",
      resumeTurnId: "turn-2",
      agentflowId: "agentflow-1",
    },
  );
});

test("setting commands carry the extension identity only when it is given", () => {
  assert.deepEqual(
    buildSettingCommand({
      projectId: "project-1",
      conversationId: "conversation-1",
      extensionId: "sample",
    }),
    {
      type: "SettingCommand",
      projectId: "project-1",
      conversationId: "conversation-1",
      extensionId: "sample",
    },
  );
  assert.equal(
    "extensionId" in
      buildSettingCommand({ projectId: "project-1", conversationId: "conversation-1" }),
    false,
  );
});

test("shared agent mode helpers read live and persisted status messages", () => {
  const directStatus = {
    messageId: "mode-1",
    role: "system",
    contents: [],
    additionalProperties: { type: "mode-status", mode: "plan" },
  };
  const persistedStatus = {
    ...directStatus,
    messageId: "mode-2",
    additionalProperties: { type: "tool-mode-status", mode: "execute" },
  };

  assert.equal(getAgentMode(directStatus), "plan");
  assert.equal(getAgentMode(persistedStatus), "execute");
  assert.equal(getLatestAgentMode([directStatus, persistedStatus]), "execute");
  assert.equal(getLatestAgentMode([]), DEFAULT_AGENT_MODE);
});

test("turn-finished is message-level and accepts only server statuses", () => {
  const message = {
    messageId: "message-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: { type: TURN_FINISHED_MESSAGE_TYPE, status: "failed" },
  };

  assert.equal(TURN_FINISHED_MESSAGE_TYPE, "agw-turn-finished");
  assert.equal(getTurnFinishedStatus(message), "failed");
  assert.equal(
    getTurnFinishedStatus({
      ...message,
      additionalProperties: undefined,
      contents: [
        { type: "TextContent", additionalProperties: { type: TURN_FINISHED_MESSAGE_TYPE } },
      ],
    }),
    null,
  );
  assert.equal(
    getTurnFinishedStatus({
      ...message,
      additionalProperties: { type: TURN_FINISHED_MESSAGE_TYPE, status: "cancelled" },
    }),
    "completed",
  );
  assert.equal(
    getTurnFinishedStatus({
      ...message,
      additionalProperties: { type: "turn-finished", status: "failed" },
    }),
    null,
  );
});

test("turn position reads the server turnId and positive in-turn sequence", () => {
  const message = {
    messageId: "message-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: { type: TURN_START_MESSAGE_TYPE, turnId: "turn-1", turnSequence: 1 },
  };

  assert.equal(TURN_START_MESSAGE_TYPE, "agw-turn-start");
  assert.equal(isTurnStartMessage(message), true);
  assert.deepEqual(getTurnPosition(message), { turnId: "turn-1", turnSequence: 1 });
  assert.equal(getTurnPosition({ ...message, additionalProperties: { turnId: "turn-1" } }), null);
  assert.equal(
    getTurnPosition({ ...message, additionalProperties: { turnId: "turn-1", turnSequence: 0 } }),
    null,
  );
  assert.equal(
    getTurnPosition({ ...message, additionalProperties: { turnId: "", turnSequence: 2 } }),
    null,
  );
});

test("turn lifecycle messages expose their conversation and turn only when both are present", () => {
  const message = {
    messageId: "message-1",
    role: "system",
    author: "$agw",
    contents: [],
    additionalProperties: {
      type: TURN_FINISHED_MESSAGE_TYPE,
      status: "failed",
      conversationId: "conversation-1",
      turnId: "turn-1",
    },
  };

  assert.deepEqual(getTurnIdentity(message), {
    conversationId: "conversation-1",
    turnId: "turn-1",
  });
  assert.equal(
    getTurnIdentity({
      ...message,
      additionalProperties: { type: TURN_FINISHED_MESSAGE_TYPE, status: "interrupted" },
    }),
    null,
  );
  assert.equal(
    getTurnIdentity({
      ...message,
      additionalProperties: { ...message.additionalProperties, conversationId: "" },
    }),
    null,
  );
  assert.equal(isSupersededTurnMessage(message), false);
  assert.equal(
    isSupersededTurnMessage({
      ...message,
      additionalProperties: { ...message.additionalProperties, superseded: true },
    }),
    true,
  );
});

test("shared reconnect delays stop after ten attempts and add independent jitter", (t) => {
  const random = t.mock.method(Math, "random", () => 0);
  assert.deepEqual(
    [...executionReconnectDelaysMs],
    [1_000, 2_000, 3_000, 5_000, 8_000, 13_000, 21_000, 34_000, 55_000, 60_000],
  );
  for (const [index, baseMs] of executionReconnectDelaysMs.entries()) {
    random.mock.mockImplementation(() => 0);
    assert.equal(getExecutionReconnectDelay(index), baseMs);
    random.mock.mockImplementation(() => 0.5);
    assert.equal(getExecutionReconnectDelay(index), Math.round(baseMs * 1.1));
    random.mock.mockImplementation(() => 1 - Number.EPSILON);
    assert.equal(getExecutionReconnectDelay(index), Math.round(baseMs * 1.2));
  }
  assert.equal(random.mock.callCount(), 30);
  assert.equal(getExecutionReconnectDelay(executionReconnectDelaysMs.length), null);
  assert.equal(random.mock.callCount(), 30, "exhaustion does not sample jitter");
});

test("SteerCommand carries the conversation, turn, steer ID and input", () => {
  const input = { messageId: "steer-1", contents: [{ type: "TextContent", content: "go left" }] };
  assert.deepEqual(
    buildSteerCommand({
      conversationId: "conversation-1",
      turnId: "turn-1",
      steerId: "steer-1",
      executionId: "execution-1",
      input,
    }),
    {
      type: "SteerCommand",
      conversationId: "conversation-1",
      turnId: "turn-1",
      steerId: "steer-1",
      executionId: "execution-1",
      input,
    },
  );
});

test("steer control messages are read from their additional properties", () => {
  const control = (properties: Record<string, unknown>) => ({
    messageId: "control-1",
    role: "system",
    contents: [],
    additionalProperties: properties,
  });

  assert.deepEqual(
    getSteerDelivered(
      control({ type: "steer-delivered", turnId: "turn-1", steerId: "steer-1", stepIndex: 3 }),
    ),
    { steerId: "steer-1", turnId: "turn-1", stepIndex: 3 },
  );
  assert.equal(
    getSteerDelivered(control({ type: "steer-delivered", turnId: "turn-1", steerId: "steer-1" }))
      ?.stepIndex,
    null,
  );
  assert.equal(getSteerDelivered(control({ type: "steer-delivered", turnId: "turn-1" })), null);
  assert.deepEqual(
    getSteerReturned(
      control({
        type: "steer-returned",
        turnId: "turn-1",
        steerId: "steer-1",
        reason: "turn-completed",
        executionId: "execution-1",
        nodePath: "review/coding",
      }),
    ),
    {
      steerId: "steer-1",
      turnId: "turn-1",
      reason: "turn-completed",
      executionId: "execution-1",
      nodePath: "review/coding",
    },
  );
  assert.equal(
    getSteerReturned(control({ type: "steer-delivered", turnId: "turn-1", steerId: "steer-1" })),
    null,
  );
});

test("only a user message carrying a steerId is a Steer user message", () => {
  const message = (role: string, properties: Record<string, unknown>) => ({
    messageId: "steer-1",
    role,
    contents: [],
    additionalProperties: properties,
  });

  assert.equal(isSteerUserMessage(message("user", { steerId: "steer-1" })), true);
  assert.equal(isSteerUserMessage(message("user", {})), false);
  assert.equal(isSteerUserMessage(message("system", { steerId: "steer-1" })), false);
});
