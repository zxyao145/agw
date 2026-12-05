export type AgentflowRevisionTarget = {
  id: string;
  type: "agent" | "agentflow";
  agentflowRevision?: number;
} | null;

export type ActiveAgentflowRevision = {
  agentflowId: string | null;
  agentflowRevision: number | null;
};

export function getAgentflowRevisionForTarget(
  target: AgentflowRevisionTarget,
  activeAgentflow: ActiveAgentflowRevision,
): number | undefined {
  if (target?.type !== "agentflow" || target.id !== activeAgentflow.agentflowId) {
    return target?.agentflowRevision;
  }

  return activeAgentflow.agentflowRevision ?? target.agentflowRevision;
}
