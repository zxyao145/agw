using Agw.Agents.Application.Persistence;
using Agw.Agents.Definitions.Domain.Rules;
using Agw.Auth.Contracts;
using Agw.Shared.Data.Entities.Agents;
using Agw.Shared.Exceptions;
using Agw.Shared.Tooling;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace Agw.Agents.Execution.Agents.Sessions;

public sealed class AgentflowNodeModeRequestStore : IAgentflowNodeModeRequestStore
{
    private readonly IAgentsDbContext _db;
    private readonly ILogger<AgentflowNodeModeRequestStore> _logger;

    public AgentflowNodeModeRequestStore(IAgentsDbContext db, ILogger<AgentflowNodeModeRequestStore> logger)
    {
        _db = db;
        _logger = logger;
    }

    public async Task SaveAsync(
        Guid conversationId,
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        string mode,
        CancellationToken cancellationToken
    )
    {
        var ownerUserId = UserInfoUtil.RequiredUserId;
        ValidateRequest(conversationId, agentflowId, nodePath, agentId, mode);
        var sessionKey = AgentflowNodePathRules.SessionKey(agentflowId, nodePath);
        var request = await _db
            .AgentflowNodeModeRequests.SingleOrDefaultAsync(
                item => item.ProjectConversationId == conversationId && item.AgentflowNodeId == sessionKey,
                cancellationToken
            )
            .ConfigureAwait(false);
        if (request is null)
        {
            request = new AgentflowNodeModeRequest
            {
                ProjectConversationId = conversationId,
                AgentflowNodeId = sessionKey,
                AgentflowId = agentflowId,
                NodePath = nodePath,
                AgentId = agentId,
                Mode = mode,
                CreateBy = ownerUserId,
            };
            _db.AgentflowNodeModeRequests.Add(request);
        }
        else
        {
            request.AgentflowId = agentflowId;
            request.NodePath = nodePath;
            request.AgentId = agentId;
            request.Mode = mode;
        }

        await _db.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
    }

    public async Task<string?> TakeAsync(
        Guid conversationId,
        string sessionKey,
        Guid currentAgentId,
        CancellationToken cancellationToken
    )
    {
        _ = UserInfoUtil.RequiredUserId;
        if (conversationId == Guid.Empty || string.IsNullOrWhiteSpace(sessionKey) || currentAgentId == Guid.Empty)
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }

        var request = await _db
            .AgentflowNodeModeRequests.SingleOrDefaultAsync(
                item => item.ProjectConversationId == conversationId && item.AgentflowNodeId == sessionKey,
                cancellationToken
            )
            .ConfigureAwait(false);
        if (request is null)
        {
            return null;
        }

        _db.AgentflowNodeModeRequests.Remove(request);
        await _db.SaveChangesAsync(cancellationToken).ConfigureAwait(false);
        if (request.AgentId != currentAgentId)
        {
            _logger.LogInformation(
                "Agentflow node mode request was discarded because the node now references a different agent. "
                    + "Conversation {ConversationId}, Agentflow {AgentflowId}, node {NodePath}, requested agent {RequestedAgentId}, current agent {CurrentAgentId}.",
                conversationId,
                request.AgentflowId,
                request.NodePath,
                request.AgentId,
                currentAgentId
            );
            return null;
        }

        return request.Mode;
    }

    private static void ValidateRequest(
        Guid conversationId,
        Guid agentflowId,
        string nodePath,
        Guid agentId,
        string mode
    )
    {
        if (
            conversationId == Guid.Empty
            || agentflowId == Guid.Empty
            || string.IsNullOrWhiteSpace(nodePath)
            || agentId == Guid.Empty
            || mode is not (ModeToolBlockDefinition.PlanModeName or ModeToolBlockDefinition.ExecuteModeName)
        )
        {
            throw new AgwException(ErrorCodes.InvalidParam);
        }
    }
}
