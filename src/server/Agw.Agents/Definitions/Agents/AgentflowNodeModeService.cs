using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Contracts;
using Agw.Shared.Exceptions;
using Microsoft.EntityFrameworkCore;

namespace Agw.Agents.Definitions.Agents;

public sealed record AgentflowNodeModeDto(string NodePath, string Mode);

public sealed class AgentflowNodeModeService
{
    private readonly IAgentsDbContext _db;
    private readonly ExecutionInputService _input;

    public AgentflowNodeModeService(IAgentsDbContext db, ExecutionInputService input)
    {
        _db = db;
        _input = input;
    }

    public Task ValidateAsync(
        Guid agentflowId,
        int? agentflowRevision,
        string nodePath,
        Guid agentId,
        CancellationToken cancellationToken
    ) => ValidateAsync(agentflowId, agentflowRevision, nodePath, agentId, projectId: null, cancellationToken);

    public async Task ValidateAsync(
        Guid agentflowId,
        int? agentflowRevision,
        string nodePath,
        Guid agentId,
        Guid? projectId,
        CancellationToken cancellationToken
    )
    {
        if (
            agentflowId == Guid.Empty
            || string.IsNullOrWhiteSpace(nodePath)
            || agentId == Guid.Empty
            || agentflowRevision is <= 0
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        var capabilities = await _input
            .GetAsync(AgentRuntimeType.Agentflow, agentflowId, agentflowRevision, projectId, cancellationToken)
            .ConfigureAwait(false);
        var node = capabilities.AgentNodes.FirstOrDefault(candidate =>
            string.Equals(candidate.NodePath, nodePath, StringComparison.Ordinal)
        );
        if (node is null || node.AgentId != agentId || !node.SupportsMode)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
    }

    public async Task<IReadOnlyList<AgentflowNodeModeDto>> ListPendingAsync(
        Guid conversationId,
        Guid agentflowId,
        CancellationToken cancellationToken
    )
    {
        if (conversationId == Guid.Empty || agentflowId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        return await _db
            .AgentflowNodeModeRequests.AsNoTracking()
            .Where(request => request.ProjectConversationId == conversationId && request.AgentflowId == agentflowId)
            .OrderBy(request => request.NodePath)
            .Select(request => new AgentflowNodeModeDto(request.NodePath, request.Mode))
            .ToArrayAsync(cancellationToken)
            .ConfigureAwait(false);
    }
}
