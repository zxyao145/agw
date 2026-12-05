using Agw.Shared.Runtime;

namespace Agw.Agents.Execution.Agentflows.Checkpoints;

internal sealed record AgentflowCheckpointAffectedNode(
    string NodePath,
    string NodeName,
    Guid AgentId,
    EngineKind Engine,
    string SessionKey,
    string HistoryScope,
    long HistoryBoundary,
    string Reason
);

internal sealed record AgentflowCheckpointRestorePlan(
    IReadOnlyDictionary<string, long> ScopedHistoryBoundaries,
    IReadOnlyList<AgentflowCheckpointAffectedNode> AffectedExternalNodes
)
{
    public IReadOnlyList<string> ProviderBindingSessionKeysToDelete =>
        AffectedExternalNodes
            .Where(node => node.Engine is EngineKind.ClaudeCode or EngineKind.Pi or EngineKind.ACP)
            .Select(node => node.SessionKey)
            .Distinct(StringComparer.Ordinal)
            .ToArray();

    public IReadOnlyList<string> AgentSessionKeysToDelete =>
        AffectedExternalNodes
            .Where(node => node.Engine == EngineKind.A2A)
            .Select(node => node.SessionKey)
            .Distinct(StringComparer.Ordinal)
            .ToArray();

    public IReadOnlyList<string> RetainedRuntimeSessionKeysToRelease =>
        AffectedExternalNodes.Select(node => node.SessionKey).Distinct(StringComparer.Ordinal).ToArray();
}
