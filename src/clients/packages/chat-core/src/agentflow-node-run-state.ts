import type { AiMessage } from "@agw/api";
import {
  getTurnFinishedStatus,
  getTurnIdentity,
  getTurnTarget,
  isSupersededTurnMessage,
  type AgentflowNodeStatus,
  type AgentflowNodeStatusEvent,
  type ExecutionStatusEvent,
} from "@agw/execution-core";

type ActiveMember = { memberId: string; source: "status" | "output" };

export type AgentflowNodeRunState = {
  turnId: string | null;
  agentflowId: string | null;
  agentflowRevision: number | null;
  turnActive: boolean;
  statusByNodeId: Readonly<Record<string, "running" | "completed" | "failed">>;
  roundByNodeId: Readonly<Record<string, number>>;
  pendingInteractionIdsByNodeId: Readonly<Record<string, readonly string[]>>;
  activeMemberByNodeId: Readonly<Record<string, ActiveMember>>;
};

export const EMPTY_AGENTFLOW_NODE_RUN_STATE: AgentflowNodeRunState = {
  turnId: null,
  agentflowId: null,
  agentflowRevision: null,
  turnActive: false,
  statusByNodeId: {},
  roundByNodeId: {},
  pendingInteractionIdsByNodeId: {},
  activeMemberByNodeId: {},
};

function getPendingInteractions(state: AgentflowNodeRunState, nodeId: string): readonly string[] {
  return Object.hasOwn(state.pendingInteractionIdsByNodeId, nodeId)
    ? state.pendingInteractionIdsByNodeId[nodeId]
    : [];
}

function applyNodeStatus(
  state: AgentflowNodeRunState,
  { nodeId, status, interactionId, round, activeMemberId }: AgentflowNodeStatusEvent,
): AgentflowNodeRunState {
  const pending = getPendingInteractions(state, nodeId);
  if (status === "waiting") {
    if (!interactionId || pending.includes(interactionId)) return state;
    return {
      ...state,
      pendingInteractionIdsByNodeId: {
        ...state.pendingInteractionIdsByNodeId,
        [nodeId]: [...pending, interactionId],
      },
    };
  }

  let pendingInteractionIdsByNodeId = state.pendingInteractionIdsByNodeId;
  if (interactionId && pending.includes(interactionId)) {
    const nextPending = { ...pendingInteractionIdsByNodeId };
    const remaining = pending.filter((id) => id !== interactionId);
    if (remaining.length > 0) nextPending[nodeId] = remaining;
    else delete nextPending[nodeId];
    pendingInteractionIdsByNodeId = nextPending;
  }

  const statusByNodeId =
    state.statusByNodeId[nodeId] === status
      ? state.statusByNodeId
      : { ...state.statusByNodeId, [nodeId]: status };
  let roundByNodeId = state.roundByNodeId;
  if (round !== undefined && roundByNodeId[nodeId] !== round) {
    roundByNodeId = { ...roundByNodeId, [nodeId]: round };
  } else if (status !== "running" && Object.hasOwn(roundByNodeId, nodeId)) {
    const remainingRounds = { ...roundByNodeId };
    delete remainingRounds[nodeId];
    roundByNodeId = remainingRounds;
  }
  let activeMemberByNodeId = state.activeMemberByNodeId;
  const member = activeMemberByNodeId[nodeId];
  if (activeMemberId !== undefined) {
    if (member?.memberId !== activeMemberId || member.source !== "status") {
      activeMemberByNodeId = {
        ...activeMemberByNodeId,
        [nodeId]: { memberId: activeMemberId, source: "status" },
      };
    }
  } else if (status !== "running" && member?.source === "status") {
    const remainingMembers = { ...activeMemberByNodeId };
    delete remainingMembers[nodeId];
    activeMemberByNodeId = remainingMembers;
  }
  if (
    statusByNodeId === state.statusByNodeId &&
    roundByNodeId === state.roundByNodeId &&
    activeMemberByNodeId === state.activeMemberByNodeId &&
    pendingInteractionIdsByNodeId === state.pendingInteractionIdsByNodeId
  ) {
    return state;
  }
  return {
    ...state,
    statusByNodeId,
    roundByNodeId,
    activeMemberByNodeId,
    pendingInteractionIdsByNodeId,
  };
}

function recordsEqual<T>(
  left: Readonly<Record<string, T>>,
  right: Readonly<Record<string, T>>,
  equal: (left: T, right: T) => boolean,
): boolean {
  if (left === right) return true;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]))
  );
}

/** 状态相同时返回原对象。Returns the original object when the state is unchanged. */
export function applyAgentflowNodeStatus(
  state: AgentflowNodeRunState,
  status: ExecutionStatusEvent,
): AgentflowNodeRunState {
  if (status.type === "agentflow-node-status") return applyNodeStatus(state, status);
  if (status.type !== "agentflow-node-snapshot") return state;

  const current =
    status.turnId === state.turnId
      ? state
      : {
          ...EMPTY_AGENTFLOW_NODE_RUN_STATE,
          turnId: status.turnId,
          agentflowId: status.agentflowId,
          agentflowRevision: status.agentflowRevision,
        };
  const next = status.statuses.reduce(
    applyNodeStatus,
    current.turnActive ? current : { ...current, turnActive: true },
  );
  if (
    current === state &&
    state.turnActive &&
    recordsEqual(state.statusByNodeId, next.statusByNodeId, (left, right) => left === right) &&
    recordsEqual(state.roundByNodeId, next.roundByNodeId, (left, right) => left === right) &&
    recordsEqual(
      state.activeMemberByNodeId,
      next.activeMemberByNodeId,
      (left, right) => left.memberId === right.memberId && left.source === right.source,
    ) &&
    recordsEqual(
      state.pendingInteractionIdsByNodeId,
      next.pendingInteractionIdsByNodeId,
      (left, right) => left.length === right.length && left.every((id) => right.includes(id)),
    )
  )
    return state;
  return next;
}

export function applyAgentflowNodeMessage(
  state: AgentflowNodeRunState,
  message: AiMessage,
): AgentflowNodeRunState {
  if (isSupersededTurnMessage(message)) return state;

  const target = getTurnTarget(message);
  if (target) {
    if (target.agentType === "agent") {
      return { ...EMPTY_AGENTFLOW_NODE_RUN_STATE, turnId: target.turnId };
    }
    return {
      ...EMPTY_AGENTFLOW_NODE_RUN_STATE,
      turnId: target.turnId,
      agentflowId: target.agentId,
      agentflowRevision: target.agentflowRevision,
      turnActive: true,
    };
  }

  if (getTurnFinishedStatus(message)) {
    const turnId = getTurnIdentity(message)?.turnId ?? message.additionalProperties?.turnId;
    if (typeof turnId === "string" && turnId.length > 0 && turnId !== state.turnId) return state;
    return finishAgentflowNodeRun(state);
  }

  const { nodeId, nodePath } = message.additionalProperties ?? {};
  if (typeof nodeId !== "string" || typeof nodePath !== "string") return state;
  const member = state.activeMemberByNodeId[nodeId];
  const status = state.statusByNodeId[nodeId];
  if (member?.source === "status" || status === "completed" || status === "failed") return state;
  const pathNodeId = nodePath.split("/").at(-1);
  const memberPrefix = `${nodeId}.`;
  if (!pathNodeId?.startsWith(memberPrefix)) return state;
  const memberId = pathNodeId.slice(memberPrefix.length).replace(/\.manager$/, "");
  if (!memberId || member?.memberId === memberId) return state;
  return {
    ...state,
    activeMemberByNodeId: {
      ...state.activeMemberByNodeId,
      [nodeId]: { memberId, source: "output" },
    },
  };
}

/** 结束节点运行状态。Finishes the node run state. */
export function finishAgentflowNodeRun(state: AgentflowNodeRunState): AgentflowNodeRunState {
  if (!state.turnActive) return state;
  return {
    ...state,
    turnActive: false,
    statusByNodeId: Object.fromEntries(
      Object.entries(state.statusByNodeId).filter(([, status]) => status !== "running"),
    ),
    roundByNodeId: {},
    pendingInteractionIdsByNodeId: {},
    activeMemberByNodeId: {},
  };
}

export function getAgentflowNodeStatus(
  state: AgentflowNodeRunState,
  nodeId: string,
): AgentflowNodeStatus | null {
  if (getPendingInteractions(state, nodeId).length > 0) return "waiting";
  return Object.hasOwn(state.statusByNodeId, nodeId) ? state.statusByNodeId[nodeId] : null;
}
