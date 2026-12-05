import type {
  AgentMode,
  ExecutionMessage,
  PermissionMode,
  PermissionStatus,
} from "@agw/execution-types";
import { getMessageTextContent } from "./message";
import { getPermissionStatus } from "./permissions";
import { getAgentMode, isPositiveSafeInteger, readNonEmptyString } from "./protocol";

export type AgentflowNodeStatus = "running" | "waiting" | "completed" | "failed";

export type AgentflowNodeStatusEvent = {
  type: "agentflow-node-status";
  nodeId: string;
  status: AgentflowNodeStatus;
  interactionId?: string;
  round?: number;
  activeMemberId?: string;
};

export type AgentExecutionStatusEvent = {
  type: "agent-execution-status";
  executionId: string;
  nodeId: string;
  nodePath: string;
  nodeName: string;
  activationIndex: number;
  agentId: string;
  status: AgentflowNodeStatus;
  steerable: boolean;
  permissionMode: PermissionMode | null;
  interactionIds: string[];
};

export type AgentflowNodeSnapshotEvent = {
  type: "agentflow-node-snapshot";
  turnId: string;
  agentflowId: string;
  agentflowRevision: number;
  statuses: AgentflowNodeStatusEvent[];
  executions?: AgentExecutionStatusEvent[];
  todo?: AgentflowTodoSnapshot;
};

export type ExecutionTodoItem = {
  id: string | number;
  title: string;
  description?: string | null;
  isComplete: boolean;
};

export type AgentflowTodoSource = { nodeId: string; nodePath: string };

export type AgentflowTodoRun = {
  runId: string;
  source: AgentflowTodoSource;
  items: ExecutionTodoItem[];
};

export type AgentflowTodoSnapshot = { throughSequence: number; activeRuns: AgentflowTodoRun[] };

export type AgentflowTodoEvent = {
  type: "agentflow-todo";
  turnId: string;
  turnSequence: number;
  phase: "started" | "updated" | "ended" | "reset";
  runId?: string;
  source?: AgentflowTodoSource;
  items?: ExecutionTodoItem[];
};

export type ExecutionStatusEvent =
  | AgentflowNodeStatusEvent
  | AgentExecutionStatusEvent
  | AgentflowNodeSnapshotEvent
  | AgentflowTodoEvent
  | ({ type: "permission-status" } & PermissionStatus)
  | { type: "mode-status"; agentId: string; mode: AgentMode; nodePath?: string; pending?: boolean }
  | { type: "mode-change-failed"; agentId: string; mode: string; message: string | null };

function readAgentExecutionStatus(properties: Record<string, unknown>): AgentExecutionStatusEvent {
  const executionId = readNonEmptyString(properties.executionId);
  const nodeId = readNonEmptyString(properties.nodeId);
  const nodePath = readNonEmptyString(properties.nodePath);
  const nodeName = readNonEmptyString(properties.nodeName);
  const agentId = readNonEmptyString(properties.agentId);
  const { activationIndex, status, steerable, permissionMode, interactionIds } = properties;
  if (
    executionId === null ||
    nodeId === null ||
    nodePath === null ||
    nodeName === null ||
    agentId === null ||
    typeof activationIndex !== "number" ||
    !Number.isSafeInteger(activationIndex) ||
    activationIndex < 0 ||
    (status !== "running" &&
      status !== "waiting" &&
      status !== "completed" &&
      status !== "failed") ||
    typeof steerable !== "boolean" ||
    (permissionMode !== null && !isPermissionMode(permissionMode)) ||
    !Array.isArray(interactionIds) ||
    !interactionIds.every(
      (interactionId) => typeof interactionId === "string" && interactionId.length > 0,
    )
  ) {
    throw new TypeError("Invalid agent-execution-status message.");
  }
  return {
    type: "agent-execution-status",
    executionId,
    nodeId,
    nodePath,
    nodeName,
    activationIndex,
    agentId,
    status,
    steerable,
    permissionMode,
    interactionIds: [...interactionIds],
  };
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "fullAccess" || value === "alwaysAsk" || value === "allowSameArguments";
}

function readAgentflowNodeStatus({
  nodeId: nodeIdValue,
  status,
  interactionId,
  round,
  activeMemberId: activeMemberIdValue,
}: Record<string, unknown>): AgentflowNodeStatusEvent {
  const nodeId = readNonEmptyString(nodeIdValue);
  if (
    nodeId === null ||
    (status !== "running" && status !== "waiting" && status !== "completed" && status !== "failed")
  ) {
    throw new TypeError("Invalid agentflow-node-status message.");
  }
  if (round != null && (status !== "running" || !isPositiveSafeInteger(round))) {
    throw new TypeError("Invalid agentflow-node-status round.");
  }
  const activeMemberId = readNonEmptyString(activeMemberIdValue);
  if (activeMemberIdValue != null && (round == null || activeMemberId === null)) {
    throw new TypeError("Invalid agentflow-node-status active member ID.");
  }
  return {
    type: "agentflow-node-status",
    nodeId,
    status,
    ...(typeof interactionId === "string" ? { interactionId } : {}),
    ...(round == null ? {} : { round }),
    ...(activeMemberId === null ? {} : { activeMemberId }),
  };
}

function readTodoSource(value: unknown): AgentflowTodoSource {
  if (value === null || typeof value !== "object")
    throw new TypeError("Invalid Agentflow Todo source.");
  const { nodeId, nodePath } = value as Record<string, unknown>;
  if (readNonEmptyString(nodeId) === null || readNonEmptyString(nodePath) === null)
    throw new TypeError("Invalid Agentflow Todo source.");
  return { nodeId: nodeId as string, nodePath: nodePath as string };
}

function readTodoItems(value: unknown): ExecutionTodoItem[] {
  if (!Array.isArray(value)) throw new TypeError("Invalid Agentflow Todo items.");
  return value.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object")
      throw new TypeError("Invalid Agentflow Todo item.");
    const { id, title, description, isComplete } = entry as Record<string, unknown>;
    if (
      (typeof id !== "string" && typeof id !== "number") ||
      typeof title !== "string" ||
      typeof isComplete !== "boolean" ||
      (description != null && typeof description !== "string")
    )
      throw new TypeError("Invalid Agentflow Todo item.");
    return { id, title, ...(description == null ? {} : { description }), isComplete };
  });
}

function readAgentflowTodoSnapshot(value: unknown): AgentflowTodoSnapshot {
  if (value === null || typeof value !== "object")
    throw new TypeError("Invalid Agentflow Todo snapshot.");
  const { throughSequence, activeRuns } = value as Record<string, unknown>;
  if (!isPositiveSafeInteger(throughSequence) || !Array.isArray(activeRuns))
    throw new TypeError("Invalid Agentflow Todo snapshot.");
  return {
    throughSequence,
    activeRuns: activeRuns.map((entry: unknown) => {
      if (entry === null || typeof entry !== "object")
        throw new TypeError("Invalid Agentflow Todo run.");
      const { runId, source, items } = entry as Record<string, unknown>;
      if (readNonEmptyString(runId) === null) throw new TypeError("Invalid Agentflow Todo run.");
      return {
        runId: runId as string,
        source: readTodoSource(source),
        items: readTodoItems(items),
      };
    }),
  };
}

function readAgentflowTodoEvent(properties: Record<string, unknown>): AgentflowTodoEvent {
  const turnId = readNonEmptyString(properties.turnId);
  const { turnSequence, phase, runId, source, items } = properties;
  if (
    turnId === null ||
    !isPositiveSafeInteger(turnSequence) ||
    (phase !== "started" && phase !== "updated" && phase !== "ended" && phase !== "reset")
  )
    throw new TypeError("Invalid Agentflow Todo event.");
  if (phase === "reset") return { type: "agentflow-todo", turnId, turnSequence, phase };
  if (readNonEmptyString(runId) === null || source == null)
    throw new TypeError("Invalid Agentflow Todo event.");
  if (phase === "updated" && items === undefined)
    throw new TypeError("Invalid Agentflow Todo event.");
  return {
    type: "agentflow-todo",
    turnId,
    turnSequence,
    phase,
    runId: runId as string,
    source: readTodoSource(source),
    ...(phase === "updated" ? { items: readTodoItems(items) } : {}),
  };
}

/** 校验 Hub 返回的节点状态快照。Validates the node status snapshot returned by the Hub. */
export function parseAgentflowNodeSnapshot(value: unknown): AgentflowNodeSnapshotEvent {
  if (value === null || typeof value !== "object") {
    throw new TypeError("Invalid Agentflow node status snapshot.");
  }
  const properties = value as Record<string, unknown>;
  const turnId = readNonEmptyString(properties.turnId);
  const agentflowId = readNonEmptyString(properties.agentflowId);
  const { agentflowRevision, statuses, executions } = properties;
  if (
    turnId === null ||
    agentflowId === null ||
    !isPositiveSafeInteger(agentflowRevision) ||
    !Array.isArray(statuses)
  ) {
    throw new TypeError("Invalid Agentflow node status snapshot.");
  }

  return {
    type: "agentflow-node-snapshot",
    turnId,
    agentflowId,
    agentflowRevision,
    statuses: Array.from(statuses, (entry: unknown) => {
      if (entry === null || typeof entry !== "object") {
        throw new TypeError("Invalid Agentflow node status snapshot entry.");
      }
      const properties = entry as Record<string, unknown>;
      const { interactionId } = properties;
      if (interactionId != null && typeof interactionId !== "string") {
        throw new TypeError("Invalid Agentflow node status snapshot interactionId.");
      }
      return readAgentflowNodeStatus(properties);
    }),
    ...(executions === undefined
      ? {}
      : {
          executions: (() => {
            if (!Array.isArray(executions)) {
              throw new TypeError("Invalid Agentflow execution snapshot.");
            }
            return executions.map((entry: unknown) => {
              if (entry === null || typeof entry !== "object") {
                throw new TypeError("Invalid Agentflow execution snapshot entry.");
              }
              const execution = entry as Record<string, unknown>;
              if (execution.type !== undefined && execution.type !== "agent-execution-status") {
                throw new TypeError("Invalid Agentflow execution snapshot entry.");
              }
              return readAgentExecutionStatus(execution);
            });
          })(),
        }),
    ...(properties.todo === undefined ? {} : { todo: readAgentflowTodoSnapshot(properties.todo) }),
  };
}

export function parseAgentExecutionStatus(
  message: ExecutionMessage,
): AgentExecutionStatusEvent | null {
  const properties = message.additionalProperties;
  if (properties?.type !== "agent-execution-status") return null;
  return readAgentExecutionStatus(properties);
}

/** 读取状态消息；对话消息返回 null。Reads a status message; conversation messages give null. */
export function getExecutionStatus(message: ExecutionMessage): ExecutionStatusEvent | null {
  const properties = message.additionalProperties;
  switch (properties?.type) {
    case "agentflow-todo":
      return readAgentflowTodoEvent(properties);
    case "agentflow-node-status":
      return readAgentflowNodeStatus(properties);
    case "agent-execution-status":
      return parseAgentExecutionStatus(message);
    case "permission-status": {
      const status = getPermissionStatus(message);
      return status ? { type: "permission-status", ...status } : null;
    }
    case "mode-status": {
      const mode = getAgentMode(message);
      if (!mode || typeof properties.agentId !== "string") return null;
      if (properties.nodePath != null && readNonEmptyString(properties.nodePath) === null) {
        throw new TypeError("Invalid mode-status node path.");
      }
      if (properties.pending != null && typeof properties.pending !== "boolean") {
        throw new TypeError("Invalid mode-status pending state.");
      }
      return {
        type: "mode-status",
        agentId: properties.agentId,
        mode,
        ...(typeof properties.nodePath === "string" ? { nodePath: properties.nodePath } : {}),
        ...(typeof properties.pending === "boolean" ? { pending: properties.pending } : {}),
      };
    }
    case "mode-change-failed":
      return typeof properties.agentId === "string" && typeof properties.mode === "string"
        ? {
            type: "mode-change-failed",
            agentId: properties.agentId,
            mode: properties.mode,
            message: getMessageTextContent(message).trim() || null,
          }
        : null;
    default:
      return null;
  }
}
