import type { PermissionMode } from "./protocol";

export type AgentflowNodePermissionMode = {
  agentflowId: string;
  nodePath: string;
  agentId: string;
  permissionMode: PermissionMode;
};

export type PermissionStatus = {
  activePermissionMode: PermissionMode | null;
  nextPermissionMode: PermissionMode | null;
  permissionChangePending: boolean;
  activeNodePermissionModes?: AgentflowNodePermissionMode[];
  nextNodePermissionModes?: AgentflowNodePermissionMode[];
};
