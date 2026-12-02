using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Agents;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Agents.Execution.Agentflows.Checkpoints.Durable;
using Agw.Agents.Execution.Agents.ExternalAgents;
using Agw.Agents.Execution.Agents.ExternalAgents.Codex;
using Agw.Projects.Contracts.Execution;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agentflows.Checkpoints;

internal static class AgentflowCodexCheckpointPlanner
{
    internal static async Task<IReadOnlyDictionary<string, int>> CaptureCountsAsync(
        IServiceProvider services,
        Guid agentflowId,
        AgentflowRevisionSnapshot snapshot,
        Guid projectId,
        string contextId,
        int generation,
        CancellationToken cancellationToken
    )
    {
        var nodes = await services
            .GetRequiredService<AgentflowAgentNodeEnumerator>()
            .EnumerateAsync(agentflowId, snapshot, cancellationToken)
            .ConfigureAwait(false);
        var agents = services.GetRequiredService<AgentAppService>();
        var providerSessions = services.GetRequiredService<IProjectProviderSessionFacade>();
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var node in nodes)
        {
            var agent =
                await agents.GetAgentForCurrentUserAsync(node.AgentId).ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.ResourceNotFound, $"Agent at '{node.NodePath}' is unavailable.");
            if (EngineKinds.Resolve(agent) != EngineKind.Codex)
                continue;
            var key = AgentflowNodePathRules.SessionKey(agentflowId, node.NodePath);
            var reference = CreateReference(projectId, contextId, generation, agent, key);
            var turns = await providerSessions
                .ReadProviderTurnsAsync(reference, cancellationToken)
                .ConfigureAwait(false);
            counts.Add(key, turns.Count);
        }
        return counts;
    }

    internal static async Task<IReadOnlyList<AgentflowCheckpointProviderRebind>> PrepareForksAsync(
        IServiceProvider services,
        DurableAgentflowCheckpoint checkpoint,
        AgentflowCheckpointRestorePlan plan,
        Guid projectId,
        string contextId,
        int generation,
        CancellationToken cancellationToken
    )
    {
        var affected = plan.AffectedExternalNodes.Where(node => node.Engine == EngineKind.Codex).ToArray();
        if (affected.Length == 0)
            return [];
        var agents = services.GetRequiredService<AgentAppService>();
        var providerSessions = services.GetRequiredService<IProjectProviderSessionFacade>();
        var forks = new List<AgentflowCheckpointProviderRebind>();
        foreach (var node in affected)
        {
            var agent =
                await agents.GetAgentForCurrentUserAsync(node.AgentId).ConfigureAwait(false)
                ?? throw new AgwException(ErrorCodes.ResourceNotFound, $"Agent at '{node.NodePath}' is unavailable.");
            var reference = CreateReference(projectId, contextId, generation, agent, node.SessionKey);
            var turns = await providerSessions
                .ReadProviderTurnsAsync(reference, cancellationToken)
                .ConfigureAwait(false);
            var unfinished = checkpoint
                .RecoveryPoints.Where(point => point.NodePath == node.NodePath && point.FinalResponse == null)
                .Select(point => point.ExecutionId)
                .ToHashSet();
            var boundary = checkpoint.CodexProviderTurnCounts.GetValueOrDefault(node.SessionKey);
            var keep = 0;
            while (keep < turns.Count && keep < boundary && !unfinished.Contains(turns[keep].ExecutionId))
                keep++;
            if (keep == turns.Count)
                continue;
            var threadId =
                await providerSessions.GetProviderSessionIdAsync(reference, cancellationToken).ConfigureAwait(false)
                ?? throw new AgwException(
                    ErrorCodes.AgentExecutionFailed,
                    $"Codex thread at '{node.NodePath}' is unavailable."
                );
            var fork = await new CodexThreadFork(node.NodePath, services.GetRequiredService<ILogger<CodexThreadFork>>())
                .ForkBeforeTurnAsync(agent, threadId, turns[keep].ProviderTurnId, cancellationToken)
                .ConfigureAwait(false);
            forks.Add(new AgentflowCheckpointProviderRebind(agent.Id, node.SessionKey, threadId, fork, keep));
        }
        return forks;
    }

    private static ProjectProviderSessionReference CreateReference(
        Guid projectId,
        string contextId,
        int generation,
        Agent agent,
        string sessionKey
    ) => new(projectId, contextId, agent.Id, agent.Name, generation) { AgentflowNodeId = sessionKey };
}
