import assert from "node:assert/strict";
import test from "node:test";
import type { AiMessage } from "@agw/api";
import type { AgentExecutionStatusEvent, AgentflowNodeStatusEvent } from "@agw/execution-core";
import {
  applyAgentflowNodeMessage,
  applyAgentflowNodeStatus,
  decodeNodePathSegments,
  EMPTY_AGENTFLOW_NODE_RUN_STATE,
  finishAgentflowNodeRun,
  getAgentflowNodeStatus,
} from "./agentflow-node-run-state";

const empty = EMPTY_AGENTFLOW_NODE_RUN_STATE;

function message(additionalProperties: Record<string, unknown>): AiMessage {
  return { messageId: "message", contents: [], additionalProperties };
}

function start(agentType = "agentflow", superseded = false): AiMessage {
  return message({
    type: "agw-turn-start",
    conversationId: "conversation-1",
    turnId: "turn-1",
    agentId: "flow-1",
    agentType,
    agentflowRevision: 3,
    superseded,
  });
}

function status(
  status: AgentflowNodeStatusEvent["status"],
  nodeId: string,
  interactionId?: string,
): AgentflowNodeStatusEvent {
  return {
    type: "agentflow-node-status",
    status,
    nodeId,
    ...(interactionId === undefined ? {} : { interactionId }),
  };
}

function snapshot(
  statuses: AgentflowNodeStatusEvent[],
  turnId = "turn-2",
  executions?: AgentExecutionStatusEvent[],
) {
  return {
    type: "agentflow-node-snapshot" as const,
    turnId,
    agentflowId: "flow-2",
    agentflowRevision: 4,
    statuses,
    ...(executions === undefined ? {} : { executions }),
  };
}

function executionStatus(
  status: AgentExecutionStatusEvent["status"],
  interactionIds: string[] = [],
): AgentExecutionStatusEvent {
  return {
    type: "agent-execution-status",
    executionId: "execution-1",
    nodeId: "coding",
    nodePath: "coding",
    nodeName: "coding",
    activationIndex: 0,
    agentId: "agent-1",
    status,
    steerable: true,
    permissionMode: "fullAccess",
    interactionIds,
  };
}

test("an Agentflow turn start resets the state to that turn", () => {
  const previous = applyAgentflowNodeStatus(empty, snapshot([status("running", "a")]));
  assert.deepEqual(applyAgentflowNodeMessage(previous, start()), {
    ...empty,
    turnId: "turn-1",
    agentflowId: "flow-1",
    agentflowRevision: 3,
    turnActive: true,
  });
});

test("an Agent turn start keeps only the turn id", () => {
  const previous = applyAgentflowNodeMessage(empty, start());
  assert.deepEqual(applyAgentflowNodeMessage(previous, start("agent")), {
    ...empty,
    turnId: "turn-1",
  });
});

test("running then completed ends as completed", () => {
  const state = [status("running", "agent"), status("completed", "agent")].reduce(
    applyAgentflowNodeStatus,
    empty,
  );
  assert.equal(getAgentflowNodeStatus(state, "agent"), "completed");
});

test("a completed node that runs again shows running", () => {
  const state = [status("completed", "agent"), status("running", "agent")].reduce(
    applyAgentflowNodeStatus,
    empty,
  );
  assert.equal(getAgentflowNodeStatus(state, "agent"), "running");
});

test("group rounds restore from a snapshot and clear between activations", () => {
  const running = status("running", "group");
  const round1 = { ...running, round: 1 };
  const round2 = { ...running, round: 2 };
  const started = applyAgentflowNodeStatus(empty, snapshot([running, round1]));
  const restored = applyAgentflowNodeStatus(started, snapshot([running, round1, round2]));
  assert.deepEqual(restored.roundByNodeId, { group: 2 });
  assert.equal(applyAgentflowNodeStatus(restored, round2), restored);

  const waiting = applyAgentflowNodeStatus(restored, status("waiting", "group", "approval"));
  assert.equal(getAgentflowNodeStatus(waiting, "group"), "waiting");
  assert.deepEqual(waiting.roundByNodeId, { group: 2 });
  const resumed = applyAgentflowNodeStatus(waiting, status("running", "group", "approval"));
  assert.deepEqual(resumed.roundByNodeId, { group: 2 });
  assert.deepEqual(finishAgentflowNodeRun(resumed).roundByNodeId, {});

  const reactivated = [status("completed", "group"), running].reduce(
    applyAgentflowNodeStatus,
    resumed,
  );
  assert.deepEqual(reactivated.roundByNodeId, {});
  assert.deepEqual(applyAgentflowNodeStatus(reactivated, round1).roundByNodeId, { group: 1 });
});

test("GroupChat scheduling restores and switches the active member before output", () => {
  const running = status("running", "group");
  const coding = { ...running, round: 1, activeMemberId: "coding" };
  const review = { ...running, round: 2, activeMemberId: "review" };
  const restored = applyAgentflowNodeStatus(empty, snapshot([running, coding]));
  assert.equal(restored.activeMemberByNodeId.group?.memberId, "coding");

  const switched = applyAgentflowNodeStatus(restored, review);
  assert.equal(switched.activeMemberByNodeId.group?.memberId, "review");
  assert.deepEqual(
    switched,
    applyAgentflowNodeStatus(restored, snapshot([running, coding, review])),
  );
  assert.equal(applyAgentflowNodeStatus(switched, snapshot([running, coding, review])), switched);
  assert.equal(
    applyAgentflowNodeMessage(
      switched,
      message({ nodeId: "group", nodePath: "group/group.coding" }),
    ),
    switched,
  );
  assert.deepEqual(finishAgentflowNodeRun(switched).activeMemberByNodeId, {});

  const completed = applyAgentflowNodeStatus(switched, status("completed", "group"));
  const reactivated = applyAgentflowNodeStatus(completed, running);
  assert.deepEqual(reactivated.activeMemberByNodeId, {});
});

test("a GroupChat round without a scheduled member can still infer the member from output", () => {
  const round = { ...status("running", "group"), round: 1 };
  const running = applyAgentflowNodeStatus(empty, snapshot([round]));
  const output = message({ nodeId: "group", nodePath: "group/group.coding" });
  const withMember = applyAgentflowNodeMessage(running, output);
  assert.equal(withMember.activeMemberByNodeId.group?.memberId, "coding");
  const restored = applyAgentflowNodeStatus(
    withMember,
    snapshot([round, status("completed", "group"), round]),
  );
  assert.equal(restored, withMember);
});

test("waiting lasts until its own interaction is answered", () => {
  const waiting = [
    status("waiting", "gate", "i1"),
    status("waiting", "gate", "i2"),
    status("running", "gate", "i1"),
  ].reduce(applyAgentflowNodeStatus, empty);
  assert.equal(getAgentflowNodeStatus(waiting, "gate"), "waiting");
  assert.deepEqual(waiting.pendingInteractionIdsByNodeId, { gate: ["i2"] });

  const answered = applyAgentflowNodeStatus(waiting, status("completed", "gate", "i2"));
  assert.equal(getAgentflowNodeStatus(answered, "gate"), "completed");
  assert.deepEqual(answered.pendingInteractionIdsByNodeId, {});
});

test("Agent executions retain unanswered requests until a running update returns them", () => {
  const waiting = applyAgentflowNodeStatus(
    empty,
    executionStatus("waiting", ["interaction-1", "interaction-2"]),
  );
  assert.equal(getAgentflowNodeStatus(waiting, "coding"), "waiting");
  assert.deepEqual(waiting.agentExecutionById["execution-1"]?.interactionIds, [
    "interaction-1",
    "interaction-2",
  ]);

  const resumed = applyAgentflowNodeStatus(waiting, executionStatus("running", ["interaction-1"]));
  assert.equal(getAgentflowNodeStatus(resumed, "coding"), "waiting");
  assert.equal(resumed.agentExecutionById["execution-1"]?.status, "running");
  assert.deepEqual(resumed.agentExecutionById["execution-1"]?.interactionIds, ["interaction-2"]);
});

test("execution instances and unanswered interaction IDs restore from the snapshot", () => {
  const restored = applyAgentflowNodeStatus(
    empty,
    snapshot([], "turn-2", [executionStatus("waiting", ["interaction-1"])]),
  );

  assert.equal(restored.agentExecutionById["execution-1"]?.status, "waiting");
  assert.deepEqual(restored.agentExecutionById["execution-1"]?.interactionIds, ["interaction-1"]);
  assert.equal(getAgentflowNodeStatus(restored, "coding"), "waiting");
});

test("a snapshot of a new turn replaces the state", () => {
  const previous = applyAgentflowNodeStatus(
    applyAgentflowNodeMessage(empty, start()),
    status("running", "a"),
  );
  assert.deepEqual(applyAgentflowNodeStatus(previous, snapshot([status("running", "b")])), {
    ...empty,
    turnId: "turn-2",
    agentflowId: "flow-2",
    agentflowRevision: 4,
    turnActive: true,
    statusByNodeId: { b: "running" },
  });
});

test("a snapshot followed by the replayed suffix equals folding every event", () => {
  const events = [
    status("running", "a"),
    status("waiting", "a", "i2"),
    status("waiting", "a", "i1"),
    status("running", "a", "i1"),
    status("completed", "b"),
  ];
  const full = events.reduce(applyAgentflowNodeStatus, empty);
  const prefix = applyAgentflowNodeStatus(empty, snapshot(events.slice(0, 4)));
  const replay = events.slice(2).reduce(applyAgentflowNodeStatus, prefix);
  assert.deepEqual(replay.statusByNodeId, full.statusByNodeId);
  assert.deepEqual(replay.pendingInteractionIdsByNodeId, full.pendingInteractionIdsByNodeId);
});

test("a finish of another turn leaves the state unchanged", () => {
  const state = applyAgentflowNodeMessage(empty, start());
  const finished = message({ type: "agw-turn-finished", turnId: "turn-2" });
  assert.equal(applyAgentflowNodeMessage(state, finished), state);
});

test("a finish removes running and pending and keeps completed and failed", () => {
  const started = applyAgentflowNodeMessage(empty, start());
  const state = [
    status("running", "a"),
    status("completed", "b"),
    status("failed", "c"),
    status("waiting", "gate", "i1"),
  ].reduce(applyAgentflowNodeStatus, started);
  const withMember = applyAgentflowNodeMessage(
    state,
    message({ nodeId: "a", nodePath: "a/a.one" }),
  );
  const finished = applyAgentflowNodeMessage(
    withMember,
    message({
      type: "agw-turn-finished",
      turnId: "turn-1",
      conversationId: "conversation-1",
      status: "interrupted",
    }),
  );
  assert.deepEqual(finished, {
    ...started,
    turnActive: false,
    statusByNodeId: { b: "completed", c: "failed" },
  });
});

test("a superseded turn start leaves the state unchanged", () => {
  const state = applyAgentflowNodeStatus(empty, snapshot([status("running", "a")]));
  assert.equal(applyAgentflowNodeMessage(state, start("agentflow", true)), state);
});

test("member output marks the active member", () => {
  const output = message({ nodeId: "block", nodePath: "block/block.writer.manager" });
  assert.equal(
    applyAgentflowNodeMessage(empty, output).activeMemberByNodeId.block?.memberId,
    "writer",
  );
});

test("encoded path segments preserve block and member IDs containing slashes", () => {
  assert.deepEqual(decodeNodePathSegments("outer/review%2Fblock.writer%2Fmember%25a"), [
    "outer",
    "review/block.writer/member%a",
  ]);
  const output = message({
    nodeId: "review/block",
    nodePath: "outer/review%2Fblock.writer%2Fmember",
  });
  assert.equal(
    applyAgentflowNodeMessage(empty, output).activeMemberByNodeId["review/block"]?.memberId,
    "writer/member",
  );
});

test("unchanged inputs return the same object", () => {
  const completed = status("completed", "a");
  const waiting = status("waiting", "gate", "i1");
  const event = snapshot([status("running", "a"), completed, waiting]);
  const state = applyAgentflowNodeStatus(empty, event);
  assert.equal(applyAgentflowNodeStatus(state, event), state);
  assert.equal(applyAgentflowNodeStatus(state, completed), state);
  assert.equal(applyAgentflowNodeStatus(state, waiting), state);
  assert.equal(applyAgentflowNodeStatus(state, status("waiting", "a")), state);
  assert.equal(applyAgentflowNodeMessage(state, message({})), state);
  assert.equal(
    applyAgentflowNodeStatus(state, {
      type: "permission-status",
      activePermissionMode: "alwaysAsk",
      nextPermissionMode: "fullAccess",
      permissionChangePending: true,
    }),
    state,
  );
  const output = message({ nodeId: "block", nodePath: "block/block.writer" });
  const withMember = applyAgentflowNodeMessage(state, output);
  assert.equal(applyAgentflowNodeMessage(withMember, { ...output, messageId: "next" }), withMember);
  assert.equal(finishAgentflowNodeRun(empty), empty);
});
