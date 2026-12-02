using Agw.Agents.Definitions.Domain.Rules;

namespace Agw.Agents.Execution.Agents.Runtime;

public sealed record AgentflowNodeSessionKey(Guid RootAgentflowId, string NodePath, string NodeName)
{
    public string SessionKey => AgentflowNodePathRules.SessionKey(RootAgentflowId, NodePath);

    public string HistoryScope => AgentflowNodePathRules.HistoryScope(RootAgentflowId, NodePath);
}
