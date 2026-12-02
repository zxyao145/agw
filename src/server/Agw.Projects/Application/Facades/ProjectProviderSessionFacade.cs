using Agw.Projects.Contracts.Execution;

namespace Agw.Projects.Application.Facades;

public sealed class ProjectProviderSessionFacade : IProjectProviderSessionFacade
{
    private readonly ITaskSessionBindingService _bindings;

    public ProjectProviderSessionFacade(ITaskSessionBindingService bindings)
    {
        _bindings = bindings;
    }

    public async Task<string?> GetProviderSessionIdAsync(
        ProjectProviderSessionReference reference,
        CancellationToken cancellationToken = default
    )
    {
        var binding = await _bindings
            .GetAsync(
                reference.ProjectId,
                reference.ContextId,
                reference.AgentId,
                reference.ExternalAgentName,
                cancellationToken,
                reference.Generation,
                reference.AgentflowNodeId
            )
            .ConfigureAwait(false);
        return binding?.ProviderSessionId;
    }

    public async Task<string> SaveProviderSessionIdAsync(
        ProjectProviderSessionReference reference,
        string providerSessionId,
        string ownerUserId,
        CancellationToken cancellationToken = default
    )
    {
        var binding = await _bindings
            .UpsertAsync(
                reference.ProjectId,
                reference.ContextId,
                reference.AgentId,
                reference.ExternalAgentName,
                providerSessionId,
                ownerUserId,
                cancellationToken,
                reference.Generation,
                reference.AgentflowNodeId
            )
            .ConfigureAwait(false);
        return binding.ProviderSessionId;
    }

    public Task AppendProviderTurnAsync(
        ProjectProviderSessionReference reference,
        string providerTurnId,
        Guid executionId,
        CancellationToken cancellationToken = default
    ) => _bindings.AppendProviderTurnAsync(reference, providerTurnId, executionId, cancellationToken);

    public Task<IReadOnlyList<ProjectProviderTurn>> ReadProviderTurnsAsync(
        ProjectProviderSessionReference reference,
        CancellationToken cancellationToken = default
    ) => _bindings.ReadProviderTurnsAsync(reference, cancellationToken);

    public Task ApplyCheckpointRebindAsync(
        Guid conversationId,
        ProjectProviderSessionRebind rebind,
        DateTimeOffset now,
        CancellationToken cancellationToken = default
    ) => _bindings.ApplyCheckpointRebindAsync(conversationId, rebind, now, cancellationToken);
}
