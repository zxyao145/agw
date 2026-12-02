using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Execution.Agentflows.Checkpoints;

internal sealed class AgentflowCheckpointRestorePlanBuilder
{
    private const string WaitingAtCheckpointReason = "waiting-at-checkpoint";
    private const string HistoryAdvancedReason = "history-advanced-after-checkpoint";

    private readonly IAgentsDbContext _agents;
    private readonly AgentflowAgentNodeEnumerator _agentNodes;
    private readonly IAgentflowCheckpointPersistence _persistence;

    public AgentflowCheckpointRestorePlanBuilder(
        IAgentsDbContext agents,
        AgentflowAgentNodeEnumerator agentNodes,
        IAgentflowCheckpointPersistence persistence
    )
    {
        _agents = agents;
        _agentNodes = agentNodes;
        _persistence = persistence;
    }

    public async Task<AgentflowCheckpointRestorePlan> BuildAsync(
        Guid conversationId,
        AgentflowCheckpointSnapshot checkpoint,
        CancellationToken cancellationToken
    )
    {
        var recoveryPoints = checkpoint.Checkpoint.RecoveryPoints;
        var recoveryPointsByPath = recoveryPoints
            .GroupBy(point => point.NodePath, StringComparer.Ordinal)
            .ToDictionary(group => group.Key, group => group.ToArray(), StringComparer.Ordinal);
        var historyBoundaries = recoveryPoints
            .GroupBy(point => point.HistoryScope, StringComparer.Ordinal)
            .ToDictionary(
                group => group.Key,
                group => group.Min(point => point.HistoryBoundary),
                StringComparer.Ordinal
            );
        var agentNodes = await _agentNodes
            .EnumerateAsync(checkpoint.AgentflowId, checkpoint.RevisionSnapshot, cancellationToken)
            .ConfigureAwait(false);
        var agentIds = agentNodes.Select(node => node.AgentId).Distinct().ToArray();
        var agents = await _agents
            .Agents.AsNoTracking()
            .Where(agent => agentIds.Contains(agent.Id))
            .ToDictionaryAsync(agent => agent.Id, cancellationToken)
            .ConfigureAwait(false);
        if (agents.Count != agentIds.Length)
        {
            throw new AgwException(ErrorCodes.ResourceNotFound);
        }

        var affected = new List<AgentflowCheckpointAffectedNode>();
        foreach (var node in agentNodes)
        {
            var engine = EngineKinds.Resolve(agents[node.AgentId]);
            if (!UsesExternalSession(engine))
            {
                continue;
            }

            var sessionKey = AgentflowNodePathRules.SessionKey(checkpoint.AgentflowId, node.NodePath);
            var historyScope = AgentflowNodePathRules.HistoryScope(checkpoint.AgentflowId, node.NodePath);
            var hasRecoveryPoint = recoveryPointsByPath.TryGetValue(node.NodePath, out var nodeRecoveryPoints);
            var historyBoundary = hasRecoveryPoint
                ? nodeRecoveryPoints!.Min(point => point.HistoryBoundary)
                : checkpoint.BoundarySequence;
            var waitingAtCheckpoint = hasRecoveryPoint && nodeRecoveryPoints!.Any(point => point.FinalResponse is null);
            var reason = waitingAtCheckpoint ? WaitingAtCheckpointReason : HistoryAdvancedReason;
            if (
                !waitingAtCheckpoint
                && !await _persistence
                    .HasHistoryAfterAsync(conversationId, historyScope, checkpoint.BoundarySequence, cancellationToken)
                    .ConfigureAwait(false)
            )
            {
                continue;
            }

            affected.Add(
                new AgentflowCheckpointAffectedNode(
                    node.NodePath,
                    node.NodeName,
                    node.AgentId,
                    engine,
                    sessionKey,
                    historyScope,
                    historyBoundary,
                    reason
                )
            );
        }

        return new AgentflowCheckpointRestorePlan(historyBoundaries, affected);
    }

    private static bool UsesExternalSession(EngineKind engine) =>
        engine is EngineKind.A2A or EngineKind.ClaudeCode or EngineKind.Codex or EngineKind.Pi or EngineKind.ACP;
}
