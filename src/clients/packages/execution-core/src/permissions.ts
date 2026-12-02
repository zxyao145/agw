import type {
  AgentflowNodePermissionMode,
  ExecutionMessage,
  PermissionMode,
  PermissionStatus,
} from "@agw/execution-types";

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  fullAccess: "Full access",
  alwaysAsk: "Always ask",
  allowSameArguments: "Allow same arguments",
};

export function updateNodePermissionModes(
  current: readonly AgentflowNodePermissionMode[] | null | undefined,
  target: Pick<AgentflowNodePermissionMode, "agentflowId" | "nodePath" | "agentId">,
  permissionMode: PermissionMode | null,
): AgentflowNodePermissionMode[] {
  const next = (current ?? []).filter(
    (entry) => entry.agentflowId !== target.agentflowId || entry.nodePath !== target.nodePath,
  );
  if (permissionMode !== null) next.push({ ...target, permissionMode });
  return next;
}

function readMode(value: unknown): PermissionMode | null {
  return value === "fullAccess" || value === "alwaysAsk" || value === "allowSameArguments"
    ? value
    : null;
}

export function getPermissionStatus(message: ExecutionMessage): PermissionStatus | null {
  const properties = message.additionalProperties;
  if (properties?.type !== "permission-status") return null;
  const activeNodePermissionModes = readNodePermissionModes(properties.activeNodePermissionModes);
  const nextNodePermissionModes = readNodePermissionModes(properties.nextNodePermissionModes);
  if (activeNodePermissionModes === null || nextNodePermissionModes === null) return null;
  return {
    activePermissionMode: readMode(properties.activePermissionMode),
    nextPermissionMode: readMode(properties.nextPermissionMode),
    permissionChangePending: properties.permissionChangePending === true,
    ...(activeNodePermissionModes === undefined ? {} : { activeNodePermissionModes }),
    ...(nextNodePermissionModes === undefined ? {} : { nextNodePermissionModes }),
  };
}

function readNodePermissionModes(value: unknown): AgentflowNodePermissionMode[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const modes: AgentflowNodePermissionMode[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") return null;
    const { agentflowId, nodePath, agentId, permissionMode } = entry as Record<string, unknown>;
    const mode = readMode(permissionMode);
    if (
      typeof agentflowId !== "string" ||
      agentflowId.length === 0 ||
      typeof nodePath !== "string" ||
      nodePath.length === 0 ||
      typeof agentId !== "string" ||
      agentId.length === 0 ||
      mode === null
    ) {
      return null;
    }
    modes.push({ agentflowId, nodePath, agentId, permissionMode: mode });
  }
  return modes;
}
